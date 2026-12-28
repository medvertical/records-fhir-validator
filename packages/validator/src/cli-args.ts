import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { applyCliProfileFilesToValidator, loadAdvisorRulesFromFile, loadCliProfileFiles, loadCompiledPackArchive, loadCompiledPackFromFile, type CliRecordExecutionContext, type CliValidateRequest } from './cli-config-loaders.js';
import { parseEhdsCliOption, validateEhdsCliOptionCombinations } from './cli-ehds-options.js';
import { parseReleaseCliOption, resolveCliPackCutoverCandidates, validateReleaseCliOptionCombinations } from './cli-release-options.js';
import type { CliOptions } from './cli-worker-pool.js';
import { createValidatorInstanceDiContext, runWithValidatorInstanceDi } from './core/validator-engine-config.js';
import { RecordsValidator } from './core/validator-engine.js';
import type { PublicFhirVersion } from './index.js';
import { isSafePackageId, isSafePackageVersion } from './package/package-artifact-policy.js';
import { PackageDownloader, type DownloadResult } from './package/package-downloader.js';
import { PackageInstallationStore } from './package/package-installation-store.js';
import { buildRecordsConfigFromPack, createOutsideValidityIssue, createPackRoutingRejectionIssue, resolveCandidateDependencyLists, type CompiledDependencyList, type CompiledValidationPack } from './validation-pack/minimal-zip-reader.js';
import { isCalendarDate } from './validators/fhirpath-sandbox.js';
import { getTerminologyHttpTransport, type TerminologyHttpRequestConfig, type TerminologyHttpTransport } from './validators/terminology-http-transport.js';
import { probeAndApplyServerCapabilities } from './validators/terminology-server-capabilities-probe.js';
import type { TerminologyApiAuthConfig, TerminologyServerDescriptor } from './validators/valueset-types.js';

export interface CliFileFilterOptions {
  include: string[];
  exclude: string[];
}

export function splitPatterns(value: string): string[] {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

const FHIR_INPUT_EXTENSIONS = [".json", ".xml", ".ndjson"] as const;
const MAX_WALK_DEPTH = 64;

export function* walkFhirInput(
  path: string,
  visited: Set<string> = new Set(),
  depth = 0,
): Generator<string> {
  if (depth > MAX_WALK_DEPTH) return;
  const resolved = resolve(path);
  const stats = statSync(resolved);
  if (stats.isFile()) {
    if (FHIR_INPUT_EXTENSIONS.some((extension) => resolved.endsWith(extension)))
      yield resolved;
    return;
  }
  if (!stats.isDirectory()) return;
  const dirKey = `${stats.dev}:${stats.ino}`;
  if (visited.has(dirKey)) return;
  visited.add(dirKey);
  try {
    for (const entry of readdirSync(resolved)) {
      yield* walkFhirInput(join(resolved, entry), visited, depth + 1);
    }
  } finally {
    visited.delete(dirKey);
  }
}

function normalizePathForGlob(path: string): string {
  const normalized = path.split(sep).join("/");
  return normalized.startsWith("./") ? normalized.slice(2) : normalized;
}

function escapeRegExp(value: string): string {
  return value.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
}

function collapseGlobWildcards(pattern: string): string {
  return pattern
    .replace(/\*{3,}/g, "**")
    .replace(/(?:\*\*\/)+/g, "**/");
}

export function globToRegExp(glob: string): RegExp {
  const normalized = collapseGlobWildcards(normalizePathForGlob(glob));
  let source = "";
  for (let i = 0; i < normalized.length; i++) {
    const char = normalized[i];
    const next = normalized[i + 1];
    if (char === "*" && next === "*") {
      i++;
      if (normalized[i + 1] === "/") {
        source += "(?:.*/)?";
        i++;
      } else {
        source += ".*";
      }
      continue;
    }
    if (char === "*") {
      source += "[^/]*";
      continue;
    }
    if (char === "?") {
      source += "[^/]";
      continue;
    }
    source += escapeRegExp(char);
  }
  return new RegExp(`^${source}$`);
}

/** Linear-time glob matcher (no catastrophic regex backtracking). */
export function matchesGlob(value: string, glob: string): boolean {
  const text = normalizePathForGlob(value);
  const pattern = collapseGlobWildcards(normalizePathForGlob(glob));
  const memo = new Map<number, boolean>();
  const stride = text.length + 1;

  const matchFrom = (pi: number, ti: number): boolean => {
    const key = pi * stride + ti;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    let matched = false;
    if (pi === pattern.length) {
      matched = ti === text.length;
    } else if (pattern[pi] === "*" && pattern[pi + 1] === "*") {
      if (pattern[pi + 2] === "/") {
        // `**/` matches zero or more directory prefixes ending in `/`.
        matched = matchFrom(pi + 3, ti);
        if (!matched) {
          let slash = text.indexOf("/", ti);
          while (slash !== -1 && !matched) {
            matched = matchFrom(pi + 3, slash + 1);
            slash = text.indexOf("/", slash + 1);
          }
        }
      } else {
        // `**` matches any sequence including `/`.
        matched = matchFrom(pi + 2, ti) || (ti < text.length && matchFrom(pi, ti + 1));
      }
    } else if (pattern[pi] === "*") {
      matched = matchFrom(pi + 1, ti) || (ti < text.length && text[ti] !== "/" && matchFrom(pi, ti + 1));
    } else if (pattern[pi] === "?") {
      matched = ti < text.length && text[ti] !== "/" && matchFrom(pi + 1, ti + 1);
    } else {
      matched = ti < text.length && pattern[pi] === text[ti] && matchFrom(pi + 1, ti + 1);
    }

    memo.set(key, matched);
    return matched;
  };

  return matchFrom(0, 0);
}

function matchesAny(path: string, patterns: string[]): boolean {
  const normalized = normalizePathForGlob(path);
  return patterns.some((pattern) => matchesGlob(normalized, pattern));
}

export function shouldIncludeFile(
  file: string,
  options: CliFileFilterOptions,
): boolean {
  const relativePath = normalizePathForGlob(relative(process.cwd(), file));
  const absolutePath = normalizePathForGlob(file);
  const includePatterns =
    options.include.length > 0
      ? options.include
      : ["**/*.json", "**/*.xml", "**/*.ndjson"];
  const include =
    matchesAny(relativePath, includePatterns) ||
    matchesAny(absolutePath, includePatterns);
  if (!include) return false;
  return !(
    matchesAny(relativePath, options.exclude) ||
    matchesAny(absolutePath, options.exclude)
  );
}

export function usage(): string {
  return `Usage:
  records-fhir-validator <file-or-folder... | -> [options]

Options:
  --profile-url <url>       Validate every resource against this canonical profile.
  --profile-file <path>     Load loose FHIR JSON/XML StructureDefinition, ValueSet, CodeSystem,
                            Questionnaire, or Bundle files (or folder). Repeatable.
  --tx-server <url>         FHIR terminology server base URL for local-first lookups.
  --tx-header <Name: Value> Add an HTTP header for terminology server requests (also honors
                            FHIR_TX_BEARER_TOKEN). Repeatable.
  --package-cache <path>    Use this cache for all packages, including FHIR core.
  --ig <id#version>         Pin an IG package (auto-installs when online; fails in --offline). Repeatable.
  --lockfile <file>         Load pinned IG package versions from a .records-lock.json file.
  --write-lockfile <file>   Write resolved transitive IG dependency closure to a .records-lock.json file.
  --advisor <file|@preset>  Apply advisor rules (AdvisorRule, HL7 advisor.json, Firely QC, gematik YAML/JSON, or @mii-kds).
  --pack <file[#module]>    Apply a CompiledValidationPack (.json/.zip) or gematik RefV .zip/.jar#<module>.
  --validation-date <date>  Simulate validation at YYYY-MM-DD for dated pack dependencyLists (time-travel QA).
  --at-date <YYYY-MM-DD>    Route dated validation-pack cutover rules using an explicit business date.
  --must-support            Enable opt-in US Core MustSupport & USCDI choice-group readiness checks.
  --must-support-severity <level>  Severity for MustSupport findings: info, warning, or error. Default: info.
  --cross-resource          Run cross-resource consistency checks across Bundle / Parameters entries.
  --compare-baseline <file> Compare current run against a prior --format=json baseline report.
  --compare-ig <id#ver>     Baseline IG package for IG upgrade delta comparison (requires --to-ig).
  --to-ig <id#ver>          Candidate IG package for IG upgrade delta comparison (requires --compare-ig).
  --include-fix-hints       Include deterministic/guided remediationHints in --format=json output.
  --actor <role|canonical>  Enforce FHIR Actor Obligations (producer, consumer, all, or ActorDefinition canonical/name).
  --actor-severity <level>  Severity for actor obligation findings: error, warning, or info. Default: warning.
  --logical-model <spec>    Validate logical JSON/XML instances against a kind=logical StructureDefinition file or canonical.
  --tx-log <file>           Write deterministic terminology audit log JSON snapshot to a file.
  --include-tx-log          Embed the terminology audit log (txLog) in --format=json output.
  --stdin                   Read a single FHIR JSON or XML resource from stdin (same as passing '-').
  --offline                 Disable package downloads and remote terminology.
  --for-publication         Enforce HL7 publication checks (reject example.org URLs).
  --persist-terminology-index  Write the terminology index into the package cache.
  --workers <n>             Number of worker threads for multi-file validation (1-16). Default: 1.
  --fhir-version <version>  R4, R4B, R5, or R6. Default: R4.
  --fail-on <level>         error, warning, or none. Default: error.
  --format <format>         text, json, sarif, operation-outcome, or junit. Default: text.
  --output <file>           Write validation output to a file instead of stdout.
  --summary-only            Print only aggregate counts; omit per-issue output.
  --include <glob>          Include matching FHIR inputs. Repeatable.
                            Default: **/*.json, **/*.xml, **/*.ndjson.
  --exclude <glob>          Exclude matching FHIR inputs. Repeatable.
  -h, --help                Show this help.

Exit codes:
  0  Validation completed and did not meet the fail threshold.
  1  Validation completed and met --fail-on threshold.
  2  Invalid CLI input, unreadable paths, no matched FHIR inputs, or output write failure.

Examples:
  npx -p @records-fhir/validator records-fhir-validator ./patient.json
  npx -p @records-fhir/validator records-fhir-validator ./patient.xml
  npx -p @records-fhir/validator records-fhir-validator ./fixtures --format=sarif --output results.sarif
  cat ./patient.json | npx -p @records-fhir/validator records-fhir-validator --stdin`;
}

function readOption(args: string[], index: number): [string | undefined, number] {
  const current = args[index];
  const eq = current.indexOf('=');
  if (eq >= 0) return [current.slice(eq + 1), index];
  return [args[index + 1], index + 1];
}

function parseTxServerValue(value: string): string {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (!url || !/^https?:\/\//i.test(value) || url.username || url.password || /[?#]/.test(value)) {
    throw new Error('--tx-server requires an HTTP(S) base URL without credentials, query or fragment');
  }
  return url.href.replace(/\/+$/, '');
}

const SAFE_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FORBIDDEN_HEADER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const HEADER_CONTROL_CHAR_RE = /[\r\n\0]/;

function assertSafeHeaderValue(value: string, sourceLabel: string): string {
  if (HEADER_CONTROL_CHAR_RE.test(value)) {
    throw new Error(`${sourceLabel} must not contain CR, LF, or NUL control characters`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${sourceLabel} requires a non-empty value`);
  }
  return trimmed;
}

function parseTxHeaderEntry(
  rawValue: string | undefined,
  existing?: Record<string, string>,
): Record<string, string> {
  if (rawValue === undefined || rawValue.length === 0) {
    throw new Error('--tx-header requires "Name: Value" format');
  }
  if (HEADER_CONTROL_CHAR_RE.test(rawValue)) {
    throw new Error('--tx-header must not contain CR, LF, or NUL control characters');
  }
  const colonIndex = rawValue.indexOf(':');
  if (colonIndex <= 0) {
    throw new Error('--tx-header requires "Name: Value" format');
  }
  const name = rawValue.slice(0, colonIndex).trim();
  const value = assertSafeHeaderValue(rawValue.slice(colonIndex + 1), '--tx-header');
  if (!SAFE_HEADER_NAME_PATTERN.test(name) || FORBIDDEN_HEADER_KEYS.has(name.toLowerCase())) {
    throw new Error('--tx-header contains an invalid HTTP header name');
  }
  const next: Record<string, string> = {};
  const lowerName = name.toLowerCase();
  if (existing) {
    for (const [k, v] of Object.entries(existing)) {
      if (k.toLowerCase() !== lowerName) {
        Object.defineProperty(next, k, { value: v, enumerable: true, writable: true, configurable: true });
      }
    }
  }
  Object.defineProperty(next, name, { value, enumerable: true, writable: true, configurable: true });
  return next;
}

function parseIgEntry(value: string, existing?: Record<string, string>): Record<string, string> {
  const [id, version, extra] = value.split('#');
  if (!id || !version || extra !== undefined || !isSafePackageId(id) || !isSafePackageVersion(version)) {
    throw new Error('--ig requires an installed package in <id#version> form');
  }
  const installedVersion = existing && Object.hasOwn(existing, id) ? existing[id] : undefined;
  if (installedVersion && installedVersion !== version) throw new Error(`Conflicting --ig versions for ${id}`);
  return { ...existing, [id]: version };
}

function parseWorkersValue(value: string | undefined): number {
  if (!value || !/^\d+$/.test(value)) {
    throw new Error('--workers must be an integer between 1 and 16');
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 16) {
    throw new Error('--workers must be an integer between 1 and 16');
  }
  return parsed;
}

function readRequiredPathOption(args: string[], index: number, flag: string, label = 'a file path'): [string, number] {
  const [value, nextIndex] = readOption(args, index);
  if (!value || value.startsWith('--')) throw new Error(`${flag} requires ${label}`);
  return [value, nextIndex];
}

function parseValueOption(args: string[], index: number, options: CliOptions): number | null {
  const arg = args[index];
  if (arg === '--profile-file' || arg.startsWith('--profile-file=')) {
    const [value, nextIndex] = readRequiredPathOption(args, index, '--profile-file', 'a file or directory path');
    (options.profileFiles ??= []).push(value);
    return nextIndex;
  }
  if (arg.startsWith('--profile-url')) {
    const [value, nextIndex] = readOption(args, index);
    if (!value) throw new Error('--profile-url requires a value');
    options.profileUrl = value;
    return nextIndex;
  }
  if (arg === '--tx-server' || arg.startsWith('--tx-server=')) {
    const [value = '', nextIndex] = readOption(args, index);
    options.txServer = parseTxServerValue(value);
    return nextIndex;
  }
  if (arg === '--tx-header' || arg.startsWith('--tx-header=')) {
    const [value, nextIndex] = readOption(args, index);
    options.txHeaders = parseTxHeaderEntry(value, options.txHeaders);
    return nextIndex;
  }
  if (arg === '--package-cache' || arg.startsWith('--package-cache=')) {
    const [value, nextIndex] = readRequiredPathOption(args, index, '--package-cache', 'a path');
    options.packageCache = value;
    return nextIndex;
  }
  if (arg === '--ig' || arg.startsWith('--ig=')) {
    const [value = '', nextIndex] = readOption(args, index);
    options.igs = parseIgEntry(value, options.igs);
    return nextIndex;
  }
  if (arg === '--lockfile' || arg.startsWith('--lockfile=')) {
    const [value, nextIndex] = readRequiredPathOption(args, index, '--lockfile');
    options.lockfile = value;
    return nextIndex;
  }
  if (arg === '--write-lockfile' || arg.startsWith('--write-lockfile=')) {
    const [value, nextIndex] = readRequiredPathOption(args, index, '--write-lockfile');
    if (value.includes('\0')) {
      throw new Error('--write-lockfile must not contain NUL characters');
    }
    options.writeLockfile = value;
    return nextIndex;
  }
  if (arg === '--advisor' || arg.startsWith('--advisor=')) {
    const [value, nextIndex] = readRequiredPathOption(args, index, '--advisor');
    options.advisor = value;
    return nextIndex;
  }
  if (arg === '--pack' || arg.startsWith('--pack=')) {
    const [value, nextIndex] = readRequiredPathOption(args, index, '--pack');
    options.pack = value;
    return nextIndex;
  }
  if (arg === '--validation-date' || arg.startsWith('--validation-date=')) {
    const [value, nextIndex] = readOption(args, index);
    if (!value || !isCalendarDate(value)) {
      throw new Error('--validation-date requires a valid YYYY-MM-DD calendar date');
    }
    options.validationDate = value;
    return nextIndex;
  }
  if (arg === '--workers' || arg.startsWith('--workers=')) {
    const [value, nextIndex] = readOption(args, index);
    options.workers = parseWorkersValue(value);
    return nextIndex;
  }
  return null;
}

function parseOutputAndFilterOption(args: string[], index: number, options: CliOptions): number | null {
  const arg = args[index];
  if (arg.startsWith('--fhir-version')) {
    const [value, nextIndex] = readOption(args, index);
    if (!['R4', 'R4B', 'R5', 'R6'].includes(value || '')) {
      throw new Error('--fhir-version must be one of: R4, R4B, R5, R6');
    }
    options.fhirVersion = value as PublicFhirVersion;
    return nextIndex;
  }
  if (arg.startsWith('--fail-on')) {
    const [value, nextIndex] = readOption(args, index);
    if (!['error', 'warning', 'none'].includes(value || '')) {
      throw new Error('--fail-on must be one of: error, warning, none');
    }
    options.failOn = value as CliOptions['failOn'];
    return nextIndex;
  }
  if (arg.startsWith('--format')) {
    const [value, nextIndex] = readOption(args, index);
    if (!['text', 'json', 'sarif', 'operation-outcome', 'junit'].includes(value || '')) {
      throw new Error('--format must be one of: text, json, sarif, operation-outcome, junit');
    }
    options.format = value as CliOptions['format'];
    return nextIndex;
  }
  if (arg.startsWith('--output')) {
    const [value, nextIndex] = readOption(args, index);
    if (!value) throw new Error('--output requires a value');
    options.output = value;
    return nextIndex;
  }
  if (arg === '--include' || arg.startsWith('--include=')) {
    const [value, nextIndex] = readOption(args, index);
    if (!value) throw new Error('--include requires a value');
    options.include.push(...splitPatterns(value));
    return nextIndex;
  }
  if (arg.startsWith('--exclude')) {
    const [value, nextIndex] = readOption(args, index);
    if (!value) throw new Error('--exclude requires a value');
    options.exclude.push(...splitPatterns(value));
    return nextIndex;
  }
  return null;
}

export function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = {
    paths: [],
    fhirVersion: 'R4',
    failOn: 'error',
    format: 'text',
    summaryOnly: false,
    include: [],
    exclude: [],
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-h' || arg === '--help') {
      console.log(usage());
      process.exit(0);
    }
    if (arg === '--stdin' || arg === '-') {
      options.stdin = true;
      continue;
    }
    if (arg === '--offline') {
      options.offline = true;
      continue;
    }
    if (arg === '--for-publication') {
      options.forPublication = true;
      continue;
    }
    if (arg === '--persist-terminology-index') {
      options.persistTerminologyIndex = true;
      continue;
    }
    if (arg === '--summary-only') {
      options.summaryOnly = true;
      continue;
    }
    if (arg === '--include-tx-log') {
      options.includeTxLog = true;
      continue;
    }
    const nextIndex = parseValueOption(args, i, options)
      ?? parseOutputAndFilterOption(args, i, options)
      ?? parseEhdsCliOption(args, i, options, readOption)
      ?? parseReleaseCliOption(args, i, options, readOption);
    if (nextIndex !== null) {
      i = nextIndex;
      continue;
    }
    if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
    options.paths.push(arg);
  }

  if (options.offline && options.txServer) throw new Error('--offline and --tx-server cannot be combined');
  const hasTxHeaders = Boolean(options.txHeaders && Object.keys(options.txHeaders).length > 0);
  if (options.offline && hasTxHeaders) throw new Error('--offline and --tx-header cannot be combined');
  if (hasTxHeaders && !options.txServer) throw new Error('--tx-header requires --tx-server');
  validateEhdsCliOptionCombinations(options);
  validateReleaseCliOptionCombinations(options);
  if (options.paths.length === 0 && !options.stdin) throw new Error('At least one file or folder path is required');
  return options;
}

export { createOutsideValidityIssue };

export function resolveCliExecutionContext(options: CliOptions): CliRecordExecutionContext | undefined {
  const compiledPack = options.pack ? loadCompiledPackFromFile(options.pack) : undefined;
  // Pack messageTransforms run scoped to the matched dependencyList inside pack policy governance;
  // never flatten all dependencyLists into global advisorRules (would double-apply and leak transforms).
  const advisorRules = options.advisor ? loadAdvisorRulesFromFile(options.advisor) : [];
  if (!compiledPack && advisorRules.length === 0) return undefined;
  return {
    ...(compiledPack ? { compiledPack } : {}),
    ...(advisorRules.length > 0 ? { advisorRules } : {}),
  };
}

export async function prepareCliExecutionContext(options: CliOptions): Promise<CliRecordExecutionContext | undefined> {
  const loadedPack = options.pack
    ? await loadCompiledPackArchive(options.pack, options.packageCache)
    : undefined;
  const advisorRules = options.advisor ? loadAdvisorRulesFromFile(options.advisor) : [];
  if (!loadedPack && advisorRules.length === 0) return undefined;
  return {
    ...(loadedPack ? { compiledPack: loadedPack.pack, packageViewDir: loadedPack.packageViewDir } : {}),
    ...(advisorRules.length > 0 ? { advisorRules } : {}),
  };
}

export function resolveRunnerValidator(
  options: CliOptions,
  validateRequest: CliValidateRequest | undefined,
  executionContext: CliRecordExecutionContext | undefined,
  createDefault: (opts: CliOptions) => CliValidateRequest,
): CliValidateRequest {
  if (validateRequest) return validateRequest;
  if (executionContext?.compiledPack) {
    executionContext.packExecutorHandledPolicy = true;
    return createCliPackValidateRequest(options, executionContext.compiledPack, executionContext.packageViewDir);
  }
  return createDefault(options);
}

export interface CliTxRuntimeConfig {
  auth?: TerminologyApiAuthConfig;
  transport?: TerminologyHttpTransport;
}

function mergeRequestHeaders(
  baseHeaders: Record<string, string> | undefined,
  overrideHeaders: Readonly<Record<string, string>>,
): Record<string, string> {
  const overrideLower = new Set(Object.keys(overrideHeaders).map(key => key.toLowerCase()));
  const merged: Record<string, string> = {};
  if (baseHeaders) {
    for (const [key, value] of Object.entries(baseHeaders)) {
      if (!overrideLower.has(key.toLowerCase())) {
        merged[key] = value;
      }
    }
  }
  for (const [key, value] of Object.entries(overrideHeaders)) {
    merged[key] = value;
  }
  return merged;
}

function createHeaderInjectingTerminologyTransport(
  headers: Readonly<Record<string, string>>,
  allowedOrigin: string,
): TerminologyHttpTransport {
  // Capture the underlying transport at creation time (not inside an already-bound instance DI scope)
  // so every CLI terminology request injects configured headers only for the configured TX origin.
  const delegate = getTerminologyHttpTransport();
  const withHeaders = (url: string, config?: TerminologyHttpRequestConfig): TerminologyHttpRequestConfig | undefined => {
    const targetOrigin = URL.canParse(url) ? new URL(url).origin : undefined;
    if (targetOrigin !== allowedOrigin) {
      return config;
    }
    return {
      ...config,
      headers: mergeRequestHeaders(config?.headers, headers),
    };
  };
  return {
    async get<T = unknown>(url: string, config?: TerminologyHttpRequestConfig) {
      const response = await delegate.get<T>(url, withHeaders(url, config));
      const { config: _omittedConfig, ...safeResponse } = response;
      return safeResponse;
    },
    async post<T = unknown>(url: string, data?: unknown, config?: TerminologyHttpRequestConfig) {
      const response = await delegate.post<T>(url, data, withHeaders(url, config));
      const { config: _omittedConfig, ...safeResponse } = response;
      return safeResponse;
    },
  };
}

/**
 * Resolve CLI terminology authentication & custom headers from `--tx-header`
 * and `FHIR_TX_BEARER_TOKEN`. Never prints or includes header/token values in
 * errors and blocks CR/LF/NUL header injection.
 */
export function resolveCliTxRuntimeConfig(
  options: Pick<CliOptions, 'txServer' | 'txHeaders' | 'offline'>,
): CliTxRuntimeConfig | undefined {
  if (options.offline || !options.txServer) return undefined;

  const resolvedHeaders: Record<string, string> = {};
  if (options.txHeaders) {
    for (const [rawName, rawVal] of Object.entries(options.txHeaders)) {
      const name = rawName.trim();
      if (!SAFE_HEADER_NAME_PATTERN.test(name) || FORBIDDEN_HEADER_KEYS.has(name.toLowerCase())) {
        throw new Error('--tx-header contains an invalid HTTP header name');
      }
      const value = assertSafeHeaderValue(rawVal, '--tx-header');
      Object.defineProperty(resolvedHeaders, name, { value, enumerable: true, writable: true, configurable: true });
    }
  }

  let auth: TerminologyApiAuthConfig | undefined;
  const authKey = Object.keys(resolvedHeaders).find(key => key.toLowerCase() === 'authorization');
  const rawEnvToken = process.env.FHIR_TX_BEARER_TOKEN;
  if (rawEnvToken !== undefined && rawEnvToken.length > 0) {
    const token = assertSafeHeaderValue(rawEnvToken, 'FHIR_TX_BEARER_TOKEN');
    if (!authKey) {
      resolvedHeaders.Authorization = `Bearer ${token}`;
      auth = { type: 'bearer', token };
    }
  }
  if (!auth && authKey) {
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(resolvedHeaders[authKey]);
    if (bearerMatch?.[1]) {
      auth = { type: 'bearer', token: bearerMatch[1].trim() };
    }
  }

  if (Object.keys(resolvedHeaders).length === 0) return undefined;
  const allowedOrigin = new URL(options.txServer).origin;
  return {
    ...(auth ? { auth } : {}),
    transport: createHeaderInjectingTerminologyTransport(resolvedHeaders, allowedOrigin),
  };
}

export async function probeCliTerminologyServer(
  options: Pick<CliOptions, 'txServer' | 'offline'>,
  txRuntime?: CliTxRuntimeConfig,
): Promise<TerminologyServerDescriptor | undefined> {
  if (!options.txServer || options.offline) return undefined;
  const descriptor: TerminologyServerDescriptor = {
    id: 'cli-tx-server',
    url: options.txServer,
    enabled: true,
    fhirVersions: [],
    ...(txRuntime?.auth ? { authConfig: txRuntime.auth } : {}),
  };
  const diContext = txRuntime?.transport
    ? createValidatorInstanceDiContext({ terminologyHttpTransport: txRuntime.transport })
    : undefined;
  return runWithValidatorInstanceDi(diContext, () => probeAndApplyServerCapabilities(descriptor));
}

function createCliTerminologyConfigurator(
  options: CliOptions,
  txRuntime?: CliTxRuntimeConfig,
): (validator: RecordsValidator) => Promise<void> {
  if (!options.txServer && !options.offline) return async () => undefined;
  let probedServer: Promise<TerminologyServerDescriptor | undefined> | undefined;
  return async validator => {
    probedServer ??= probeCliTerminologyServer(options, txRuntime);
    const server = await probedServer;
    await validator.configureTerminologyResolution({
      strategy: options.offline ? 'local-only' : 'local-first',
      serverUrl: options.txServer,
      ...(txRuntime?.auth ? { auth: txRuntime.auth } : {}),
      ...(server ? { servers: [server] } : {}),
      reportUnverifiedBindings: true,
      strictUnverifiedRequiredBindings: true,
    });
  };
}

/**
 * Create a full `CompiledValidationPack` request executor for the CLI:
 * - routes each resource via `resolveCandidateDependencyLists` (including `--validation-date`),
 * - constructs/caches one `RecordsValidator` per `dependencyList` backed by the pack's CAS view,
 * - evaluates overlapping `dependencyLists` with gematik RefV OR-semantics.
 */
export function createCliPackValidateRequest(
  options: CliOptions,
  pack: CompiledValidationPack,
  packageViewDir?: string,
): CliValidateRequest {
  const validators = new Map<string, Promise<RecordsValidator>>();
  const txRuntime = resolveCliTxRuntimeConfig(options);
  const loadedProfileFiles = options.profileFiles?.length
    ? loadCliProfileFiles(options.profileFiles, options.fhirVersion)
    : undefined;
  const configureTerminology = createCliTerminologyConfigurator(options, txRuntime);

  const getValidator = (dep: CompiledDependencyList): Promise<RecordsValidator> => {
    let validator = validators.get(dep.id);
    if (!validator) {
      const baseConfig = buildRecordsConfigFromPack(pack, {
        dependencyListId: dep.id,
        packageViewDir,
        ...(options.packageCache ? { bundledProfilesPath: null } : {}),
      });
      if (!packageViewDir && options.packageCache) {
        baseConfig.packageCachePath = options.packageCache;
        baseConfig.terminologyPackageDirectories = [options.packageCache];
      }
      if (options.offline) {
        baseConfig.autoDownload = false;
      }
      if (txRuntime?.transport) {
        baseConfig.terminologyHttpTransport = txRuntime.transport;
      }
      // Every dependencyList validator needs the CLI terminology settings, not only the first one built.
      const created = new RecordsValidator(baseConfig);
      if (loadedProfileFiles) {
        applyCliProfileFilesToValidator(created, loadedProfileFiles, pack.fhirVersion);
      }
      validator = configureTerminology(created).then(() => created);
      validators.set(dep.id, validator);
    }
    return validator;
  };

  return async request => {
    const resolution = options.atDate
      ? resolveCliPackCutoverCandidates(pack, request.resource, options.atDate)
      : resolveCandidateDependencyLists(pack, request.resource, {
        validationDateOverride: options.validationDate,
      });
    if (resolution.status === 'outside-validity' || resolution.status === 'unsupported') {
      return [createPackRoutingRejectionIssue(resolution.status, request.resource, pack, {
        businessDate: resolution.businessDate,
        profileUrl: request.profileUrl,
      })];
    }

    const candidates = resolution.dependencyLists;
    if (candidates.length === 0) {
      return [createOutsideValidityIssue(request.resource, pack, resolution.businessDate)];
    }
    const fhirVersion: 'R4' | 'R5' | 'R6' =
      request.fhirVersion === 'R4' || request.fhirVersion === 'R5' || request.fhirVersion === 'R6'
        ? request.fhirVersion
        : pack.fhirVersion;
    let firstIssues: Awaited<ReturnType<RecordsValidator['validate']>> | undefined;

    for (const dep of candidates) {
      const validator = await getValidator(dep);
      const issues = await validator.validate(
        request.resource,
        request.profileUrl,
        fhirVersion,
      );
      if (!firstIssues) firstIssues = issues;
      if (!issues.some(issue => issue.severity === 'error' || issue.severity === 'fatal')) {
        return issues;
      }
    }
    return firstIssues ?? [];
  };
}

const MAX_AUTO_INSTALL_PACKAGES = 128;
const FLOATING_DEPENDENCY_VERSIONS = new Set(['current', 'dev', 'latest']);

export interface IgPackageStoreLike {
  findInstalledPackage(packageId: string, version?: string): Promise<{ packageId: string; version: string; path: string } | null>;
}

export interface IgPackageDownloaderLike {
  downloadAndInstall(packageId: string, version?: string): Promise<DownloadResult>;
}

function readPackageManifestDependencies(packageDir: string): Array<[string, string]> {
  for (const manifestPath of [join(packageDir, 'package', 'package.json'), join(packageDir, 'package.json')]) {
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { dependencies?: unknown };
      if (!parsed.dependencies || typeof parsed.dependencies !== 'object' || Array.isArray(parsed.dependencies)) {
        return [];
      }
      return Object.entries(parsed.dependencies as Record<string, unknown>)
        .filter((entry): entry is [string, string] =>
          typeof entry[0] === 'string'
          && typeof entry[1] === 'string'
          && !FLOATING_DEPENDENCY_VERSIONS.has(entry[1].trim().toLowerCase())
          && isSafePackageId(entry[0])
          && isSafePackageVersion(entry[1]),
        );
    } catch {
      /* try alternate package.json layout */
    }
  }
  return [];
}

function findBundledPackageDir(
  bundledDirs: readonly string[],
  id: string,
  version: string,
): string | undefined {
  const dirName = `${id}#${version}`;
  for (const dir of bundledDirs) {
    const candidate = join(dir, dirName);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Ensure every pinned `--ig <id#version>` is installed locally.
 * - In `--offline` mode, throws an actionable error (CLI exit 2) when missing.
 * - Online, auto-installs missing pinned packages and transitive `package.json`
 *   dependencies (BFS capped at `maxPackages`) into `cacheRoot` via
 *   `PackageDownloader.downloadAndInstall`, writing progress to stderr only.
 */
export async function ensureInstalledIgPackages(
  igs: Readonly<Record<string, string>>,
  options: {
    offline?: boolean;
    cacheRoot: string;
    bundledDirs?: readonly string[];
    maxPackages?: number;
  },
  deps?: {
    store?: IgPackageStoreLike;
    downloader?: IgPackageDownloaderLike;
    logStderr?: (line: string) => void;
  },
): Promise<{ installed: string[] }> {
  const store = deps?.store ?? new PackageInstallationStore(options.cacheRoot);
  const bundledDirs = options.bundledDirs ?? [];
  const logStderr = deps?.logStderr ?? (line => console.error(line));
  const maxPackages = options.maxPackages ?? MAX_AUTO_INSTALL_PACKAGES;

  if (options.offline) {
    for (const [id, version] of Object.entries(igs)) {
      const found = await store.findInstalledPackage(id, version);
      if (!found && !findBundledPackageDir(bundledDirs, id, version)) {
        throw new Error(
          `IG package is not installed: ${id}#${version}. Re-run without --offline to auto-install into '${options.cacheRoot}', or install it into your package cache first.`,
        );
      }
    }
    return { installed: [] };
  }

  let downloader = deps?.downloader;
  const getDownloader = (): IgPackageDownloaderLike => {
    downloader ??= new PackageDownloader(options.cacheRoot);
    return downloader;
  };

  const visited = new Set<string>();
  const installed: string[] = [];
  const queue: Array<{ id: string; version: string }> = Object.entries(igs).map(([id, version]) => ({ id, version }));

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (!isSafePackageId(current.id) || !isSafePackageVersion(current.version)) continue;
    const key = `${current.id}#${current.version}`;
    if (visited.has(key)) continue;
    if (visited.size >= maxPackages) {
      logStderr(`Stopped transitive IG dependency expansion after reaching safety cap (${maxPackages} packages).`);
      break;
    }
    visited.add(key);

    let packagePath = (await store.findInstalledPackage(current.id, current.version))?.path
      ?? findBundledPackageDir(bundledDirs, current.id, current.version);

    if (!packagePath) {
      logStderr(`Installing FHIR IG package ${key} into ${options.cacheRoot}...`);
      const download = await getDownloader().downloadAndInstall(current.id, current.version);
      if (!download.success) {
        throw new Error(`Failed to auto-install IG package ${key}: ${download.error ?? 'download failed'}`);
      }
      if (!download.alreadyInstalled) {
        installed.push(`${download.packageId}#${download.version}`);
        logStderr(`Installed ${download.packageId}#${download.version}`);
      }
      packagePath = download.path ?? (await store.findInstalledPackage(current.id, current.version))?.path;
    }

    if (packagePath) {
      for (const [depId, depVersion] of readPackageManifestDependencies(packagePath)) {
        if (!visited.has(`${depId}#${depVersion}`)) {
          queue.push({ id: depId, version: depVersion });
        }
      }
    }
  }

  return { installed };
}
