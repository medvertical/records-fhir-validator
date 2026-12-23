import { readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { loadAdvisorRulesFromFile, loadCompiledPackArchive, loadCompiledPackFromFile, type CliRecordExecutionContext, type CliValidateRequest } from './cli-config-loaders.js';
import type { CliOptions } from './cli-worker-pool.js';
import { RecordsValidator } from './core/validator-engine.js';
import type { PublicFhirVersion } from './index.js';
import { isSafePackageId, isSafePackageVersion } from './package/package-artifact-policy.js';
import { buildRecordsConfigFromPack, createOutsideValidityIssue, createPackRoutingRejectionIssue, resolveCandidateDependencyLists, type CompiledDependencyList, type CompiledValidationPack } from './validation-pack/minimal-zip-reader.js';
import { isCalendarDate } from './validators/fhirpath-sandbox.js';
import { probeAndApplyServerCapabilities } from './validators/terminology-server-capabilities-probe.js';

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
  --tx-server <url>         FHIR terminology server base URL for local-first lookups.
  --package-cache <path>    Use this cache for all packages, including FHIR core.
  --ig <id#version>         Pin an installed IG package. Repeatable.
  --lockfile <file>         Load pinned IG package versions from a .records-lock.json file.
  --advisor <file>          Apply advisor/suppression rules (AdvisorRule, HL7 advisor.json, Firely QC, gematik JSON).
  --pack <file>             Apply a CompiledValidationPack (.json or .zip) with full policy, pins, and OR-routing.
  --validation-date <date>  Simulate validation at YYYY-MM-DD for dated pack dependencyLists (time-travel QA).
  --stdin                   Read a single FHIR JSON or XML resource from stdin (same as passing '-').
  --offline                Disable package downloads and remote terminology.
  --persist-terminology-index  Write the terminology index into the package cache.
  --workers <n>             Number of worker threads for multi-file validation (1-16). Default: 1.
  --fhir-version <version>  R4, R4B, R5, or R6. Default: R4.
  --fail-on <level>         error, warning, or none. Default: error.
  --format <format>         text, json, sarif, or operation-outcome. Default: text.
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
    if (!['text', 'json', 'sarif', 'operation-outcome'].includes(value || '')) {
      throw new Error('--format must be one of: text, json, sarif, operation-outcome');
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
  if (arg.startsWith('--include')) {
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
    if (arg === '--persist-terminology-index') {
      options.persistTerminologyIndex = true;
      continue;
    }
    if (arg === '--summary-only') {
      options.summaryOnly = true;
      continue;
    }
    const nextIndex = parseValueOption(args, i, options) ?? parseOutputAndFilterOption(args, i, options);
    if (nextIndex !== null) {
      i = nextIndex;
      continue;
    }
    if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
    options.paths.push(arg);
  }

  if (options.offline && options.txServer) throw new Error('--offline and --tx-server cannot be combined');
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

function createCliTerminologyConfigurator(options: CliOptions): (validator: RecordsValidator) => Promise<void> {
  if (!options.txServer && !options.offline) return async () => undefined;
  let probedServer: Promise<Awaited<ReturnType<typeof probeAndApplyServerCapabilities>> | undefined> | undefined;
  return async validator => {
    probedServer ??= options.txServer && !options.offline
      ? probeAndApplyServerCapabilities({ id: 'cli-tx-server', url: options.txServer, enabled: true, fhirVersions: [] })
      : Promise.resolve(undefined);
    const server = await probedServer;
    await validator.configureTerminologyResolution({
      strategy: options.offline ? 'local-only' : 'local-first',
      serverUrl: options.txServer,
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
  const configureTerminology = createCliTerminologyConfigurator(options);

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
      // Every dependencyList validator needs the CLI terminology settings, not only the first one built.
      const created = new RecordsValidator(baseConfig);
      validator = configureTerminology(created).then(() => created);
      validators.set(dep.id, validator);
    }
    return validator;
  };

  return async request => {
    const resolution = resolveCandidateDependencyLists(pack, request.resource, {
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
