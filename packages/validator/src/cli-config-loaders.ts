import type { AdvisorRule, ValidationIssue } from '@records-fhir/validation-types';
import { createHash } from 'node:crypto';
import { createReadStream, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { convertFirelyQCRules, convertGematikRules, type FirelyQCRule, type GematikPluginYaml } from './advisor/advisor-rule-matcher.js';
import { applyAdvisorRules } from './advisor/advisor-rules.js';
import { BUILT_IN_ADVISOR_PRESET_NAMES, resolveBuiltInAdvisorPreset } from './advisor/presets/mii-kds.js';
import { appendCrossResourceIssues, computeFileRemediationHints } from './cli-release-options.js';
import { severityOf } from './cli-renderer.js';
import type { CliOptions, CliValidationIssue, FileResult, ResolvedCliPackage } from './cli-worker-pool.js';
import { inferCodeBasedProfiles } from './core/code-inferred-profiles.js';
import type { StructureDefinition } from './core/structure-definition-types.js';
import { getPrimaryDeclaredProfile } from './core/validation-utils.js';
import type { RecordsValidator } from './core/validator-engine.js';
import type { PublicFhirVersion, recordsValidator } from './index.js';
import { getResourceRawFormat } from './input/fhir-xml-node-converter.js';
import type { FhirInputDiagnostic, FhirInputLimits } from './input/fhir-xml-schema-cursor.js';
import { parseFhirXml } from './input/index.js';
import { attachSourceLocationsToIssues, parseJsonWithNumberSources, type IssueSourceMap } from './input/issue-source-location.js';
import { MAX_PACKAGE_CLOSURE_SIZE, resolveTransitivePackageClosure, writePackageClosureLockfile, type PackageClosureLockfile, type PackageDependencyClosureResult } from './package-resolver/package-closure-lock.js';
import { isSafePackageId, isSafePackageVersion } from './package/package-artifact-policy.js';
import { profileCanonicalMetadata } from './utils/sensitive-logging-metadata.js';
import { parseCompiledValidationPack, type CompiledValidationPack } from './validation-pack/compiled-validation-pack-schema.js';
import { materializePackPackageView, storePackageArchive } from './validation-pack/content-addressed-package-store.js';
import { compileGematikJarModuleToPack, compileGematikValidationPackEntries, parsePackArchiveSpecifier, parseStrictYamlSubset } from './validation-pack/gematik-refv-archive-compiler.js';
import { extractZipEntries } from './validation-pack/minimal-zip-reader.js';
import { applyValidationPackIssuePolicies, checkAcceptedEncoding, evaluateSupportedProfilePolicy, formatOutsideValidityMessage, resolveCandidateDependencyLists } from './validation-pack/validation-pack-routing.js';
import { extractCompliesWithClaims, type ComplianceStatus } from './validators/complies-with-slicing.js';

const MAX_CONFIG_JSON_BYTES = 32 * 1024 * 1024;
const MAX_CONFIG_YAML_BYTES = 4 * 1024 * 1024;
const MAX_PACK_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MAX_JAR_PACK_ARCHIVE_BYTES = 512 * 1024 * 1024;
const MAX_PROFILE_FILE_BYTES = 20 * 1024 * 1024;
const MAX_PROFILE_FILES = 1_000;
const MAX_PROFILE_WALK_DEPTH = 32;
const MAX_BUNDLE_UNWRAP_DEPTH = 4;

function isYamlConfigPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith('.yaml') || lower.endsWith('.yml');
}

function readJsonFile(filePath: string, label: string): unknown {
  let raw: string;
  try {
    const stats = statSync(filePath);
    if (stats.size > MAX_CONFIG_JSON_BYTES) {
      throw new Error(`${label} exceeds ${MAX_CONFIG_JSON_BYTES} byte limit`);
    }
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`Could not read ${label} '${filePath}': ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    // V8's SyntaxError message quotes excerpts of the input; omit it in case a clinical file was passed by mistake.
    throw new Error(`Invalid JSON syntax in ${label}`);
  }
}

function readStructuredConfigFile(filePath: string, label: string): unknown {
  if (!isYamlConfigPath(filePath)) {
    return readJsonFile(filePath, label);
  }
  let raw: string;
  try {
    const stats = statSync(filePath);
    if (stats.size > MAX_CONFIG_YAML_BYTES) {
      throw new Error(`${label} exceeds ${MAX_CONFIG_YAML_BYTES} byte limit`);
    }
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`Could not read ${label} '${filePath}': ${err instanceof Error ? err.message : String(err)}`);
  }
  return parseStrictYamlSubset(raw, { label, maxBytes: MAX_CONFIG_YAML_BYTES });
}

const FORBIDDEN_LOCK_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
let cachedCliValidatorVersion: string | undefined;

export function getCliValidatorVersion(): string {
  if (cachedCliValidatorVersion) return cachedCliValidatorVersion;
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === 'string' && isSafePackageVersion(parsed.version)) {
      cachedCliValidatorVersion = parsed.version;
      return cachedCliValidatorVersion;
    }
  } catch { /* fallback when executed outside standard package layout */ }
  cachedCliValidatorVersion = '0.17.0';
  return cachedCliValidatorVersion;
}

/**
 * Extract `<packageId> -> <version>` pins from a `.records-lock.json` file.
 * Supports `{ packages: [{ id, version }] }`, `{ packages: ["id#version"] }`,
 * `{ packages: { id: version } }`, and canonical entries (`canonicals` / `pinnedCanonicals`).
 */
export function loadLockfilePackagePins(lockfilePath: string): Record<string, string> {
  const parsed = readJsonFile(lockfilePath, 'lockfile');
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Lockfile '${lockfilePath}' must be a JSON object`);
  }
  const record = parsed as Record<string, unknown>;
  const pins: Record<string, string> = {};
  const directIds = new Set<string>();

  const registerPin = (id: unknown, version: unknown, direct = false) => {
    if (typeof id !== 'string' || typeof version !== 'string') return;
    if (FORBIDDEN_LOCK_KEYS.has(id) || !isSafePackageId(id) || !isSafePackageVersion(version)) {
      throw new Error(`Unsafe package pin '${id}#${version}' in lockfile '${lockfilePath}'`);
    }
    if (!direct && directIds.has(id)) return;
    if (direct) directIds.add(id);
    Object.defineProperty(pins, id, { value: version, enumerable: true, writable: true, configurable: true });
  };

  if (Array.isArray(record.packages)) {
    for (const entry of record.packages) {
      if (typeof entry === 'string') {
        const [id, version, extra] = entry.split('#');
        if (id && version && extra === undefined) registerPin(id, version);
      } else if (entry && typeof entry === 'object') {
        const item = entry as Record<string, unknown>;
        registerPin(item.id ?? item.packageId, item.version ?? item.packageVersion, item.direct === true);
      }
    }
  } else if (record.packages && typeof record.packages === 'object') {
    for (const [id, version] of Object.entries(record.packages as Record<string, unknown>)) {
      registerPin(id, version);
    }
  }

  for (const canonicalSection of [record.canonicals, record.pinnedCanonicals]) {
    if (canonicalSection && typeof canonicalSection === 'object' && !Array.isArray(canonicalSection)) {
      for (const entry of Object.values(canonicalSection as Record<string, unknown>)) {
        if (entry && typeof entry === 'object') {
          const item = entry as Record<string, unknown>;
          if (typeof item.sourcePackage === 'string') {
            const [id, version, extra] = item.sourcePackage.split('#');
            if (id && version && extra === undefined) registerPin(id, version);
          } else {
            registerPin(item.packageId, item.packageVersion);
          }
        }
      }
    }
  }

  if (Object.keys(pins).length === 0) {
    throw new Error(`Lockfile '${lockfilePath}' did not contain any valid package pins`);
  }
  return pins;
}

export type CliPackageLockfile = PackageClosureLockfile<PublicFhirVersion>;

export interface CliResolvedClosure extends PackageDependencyClosureResult {
  resolvedPackages: ResolvedCliPackage[];
}

export function resolveCliPackageDependencyClosure(
  rootPins: Readonly<Record<string, string>>,
  options: {
    searchDirs: readonly string[];
    maxPackages?: number;
    packPackageRefs?: ReadonlyArray<{ id: string; version: string; sha256?: string }>;
  },
): CliResolvedClosure {
  const tarballDigests: Record<string, string> = {};
  for (const ref of options.packPackageRefs ?? []) {
    if (isSafePackageId(ref.id) && isSafePackageVersion(ref.version) && typeof ref.sha256 === 'string') {
      Object.defineProperty(tarballDigests, `${ref.id}#${ref.version}`, {
        value: ref.sha256,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  const closure = resolveTransitivePackageClosure(rootPins, {
    searchPaths: options.searchDirs,
    maxPackages: options.maxPackages ?? MAX_PACKAGE_CLOSURE_SIZE,
    tarballDigests,
  });
  const resolvedPackages: ResolvedCliPackage[] = closure.packages.map(({ id, version, pin, manifestSha256 }) => ({
    id,
    version,
    pin,
    ...(manifestSha256 ? { manifestSha256 } : {}),
  }));
  return { ...closure, resolvedPackages };
}

export const writeCliLockfile: typeof writePackageClosureLockfile<PublicFhirVersion> = writePackageClosureLockfile;

const VALID_ADVISOR_ACTIONS = new Set(['suppress', 'override-severity', 'override-message']);

function isAdvisorRuleLike(value: unknown): value is AdvisorRule {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.id === 'string'
    && candidate.id.trim().length > 0
    && typeof candidate.action === 'string'
    && VALID_ADVISOR_ACTIONS.has(candidate.action)
    && typeof candidate.match === 'object'
    && candidate.match !== null
    && !Array.isArray(candidate.match);
}

function isFirelyQCRuleLike(value: unknown): value is FirelyQCRule {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (candidate.action === 'suppress' || candidate.action === 'error')
    && candidate.match === undefined;
}

function extractGematikTransformsFromConfig(record: Record<string, unknown>): GematikPluginYaml | null {
  const hasDirectGematikFields = Array.isArray(record.validationMessageTransformations)
    || (record.validationOptions !== null && typeof record.validationOptions === 'object' && !Array.isArray(record.validationOptions));
  const validationSection = record.validation !== null && typeof record.validation === 'object' && !Array.isArray(record.validation)
    ? (record.validation as Record<string, unknown>)
    : null;
  const dependencyLists = Array.isArray(validationSection?.dependencyLists)
    ? validationSection.dependencyLists
    : Array.isArray(record.dependencyLists)
      ? record.dependencyLists
      : null;

  if (!hasDirectGematikFields && !validationSection && !dependencyLists) {
    return null;
  }

  const collected: NonNullable<GematikPluginYaml['validationMessageTransformations']> = [];
  const pushList = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        collected.push(item as NonNullable<GematikPluginYaml['validationMessageTransformations']>[number]);
      }
    }
  };

  pushList(record.validationMessageTransformations);
  if (record.validationOptions && typeof record.validationOptions === 'object' && !Array.isArray(record.validationOptions)) {
    pushList((record.validationOptions as Record<string, unknown>).messageTransformations);
  }
  if (validationSection) {
    pushList(validationSection.validationMessageTransformations);
    pushList(validationSection.messageTransformations);
    if (validationSection.validationOptions && typeof validationSection.validationOptions === 'object' && !Array.isArray(validationSection.validationOptions)) {
      pushList((validationSection.validationOptions as Record<string, unknown>).messageTransformations);
    }
  }
  if (dependencyLists) {
    for (const dep of dependencyLists) {
      if (dep && typeof dep === 'object' && !Array.isArray(dep)) {
        const depRecord = dep as Record<string, unknown>;
        pushList(depRecord.validationMessageTransformations);
        pushList(depRecord.messageTransformations);
      }
    }
  }

  return {
    ...(typeof record.configSpecVersion === 'string' ? { configSpecVersion: record.configSpecVersion } : {}),
    validationMessageTransformations: collected,
  };
}

/**
 * Load advisor rules from a built-in preset (e.g. `@mii-kds`), native
 * AdvisorRule JSON/YAML, HL7 `advisor.json` (`{ suppress: [...] }`), Firely QC
 * rule arrays, or gematik plugin JSON/YAML.
 */
export function loadAdvisorRulesFromFile(advisorPath: string): AdvisorRule[] {
  const builtIn = resolveBuiltInAdvisorPreset(advisorPath);
  if (builtIn) {
    return builtIn.rules;
  }
  if (advisorPath.trim().startsWith('@')) {
    throw new Error(
      `Unknown built-in advisor preset '${advisorPath.trim()}'. Available presets: ${BUILT_IN_ADVISOR_PRESET_NAMES.join(', ')}`,
    );
  }
  const parsed = readStructuredConfigFile(advisorPath, 'advisor file');

  if (Array.isArray(parsed)) {
    if (parsed.every(isAdvisorRuleLike)) return parsed;
    if (parsed.every(isFirelyQCRuleLike)) return convertFirelyQCRules(parsed);
    throw new Error(`Advisor file '${advisorPath}' array entries must be AdvisorRule or FirelyQCRule objects`);
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`Advisor file '${advisorPath}' must be a JSON or YAML object or array`);
  }

  const record = parsed as Record<string, unknown>;
  if (Array.isArray(record.rules)) {
    if (record.rules.every(isAdvisorRuleLike)) return record.rules;
    if (record.rules.every(isFirelyQCRuleLike)) return convertFirelyQCRules(record.rules);
  }

  const gematikConfig = extractGematikTransformsFromConfig(record);
  if (gematikConfig) {
    return convertGematikRules(gematikConfig);
  }

  // HL7 validator advisor.json format: { suppress: ["message or code pattern", ...] }
  if (Array.isArray(record.suppress)) {
    return record.suppress
      .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      .map((pattern, index) => ({
        id: `hl7-advisor-${index + 1}`,
        action: 'suppress' as const,
        match: { message: pattern },
        reason: `Suppressed via HL7 advisor.json rule ${index + 1}`,
        enabled: true,
      }));
  }

  throw new Error(`Unrecognized advisor format in '${advisorPath}'`);
}

export function loadCompiledPackFromFile(packPath: string): CompiledValidationPack {
  const parsed = readStructuredConfigFile(packPath, 'validation pack');
  return parseCompiledValidationPack(parsed);
}

export interface LoadedCliPackArchive {
  pack: CompiledValidationPack;
  packageViewDir?: string;
}

function parseTgzIdentity(filename: string): { id: string; version: string } | null {
  const base = path.posix.basename(filename).replace(/\.tgz$/i, '');
  const match = /^([A-Za-z0-9][A-Za-z0-9._-]*?)-(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?)$/.exec(base);
  return match ? { id: match[1], version: match[2] } : null;
}

function resolveCliPackCasBaseDir(cacheRoot?: string): string {
  if (cacheRoot) return cacheRoot;
  const defaultCasBase = path.join(
    tmpdir(),
    `records-cli-pack-cas-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`,
  );
  mkdirSync(defaultCasBase, { recursive: true, mode: 0o700 });
  return defaultCasBase;
}

function resolveCliPackCasStoreRoot(zipBytes: Uint8Array, cacheRoot?: string): string {
  return path.join(
    resolveCliPackCasBaseDir(cacheRoot),
    createHash('sha256').update(zipBytes).digest('hex').slice(0, 16),
  );
}

/**
 * Load a `.json`/`.yaml` `CompiledValidationPack`, a compiled `.zip` archive
 * (`pack.json` / `manifest.json` + optional `package/*.tgz`), an unmodified
 * gematik Reference Validator plugin `.zip` (`config.yaml` + `package/*.tgz`),
 * or a gematik `referencevalidator-cli.jar#<module>` archive materialized into
 * a local CAS view.
 */
export async function loadCompiledPackArchive(
  packSpec: string,
  cacheRoot?: string,
): Promise<LoadedCliPackArchive> {
  const { archivePath, moduleName } = parsePackArchiveSpecifier(packSpec);
  const lowerArchive = archivePath.toLowerCase();

  if (moduleName) {
    const archiveStats = statSync(archivePath);
    if (archiveStats.size > MAX_JAR_PACK_ARCHIVE_BYTES) {
      throw new Error(`Validation pack archive exceeds ${MAX_JAR_PACK_ARCHIVE_BYTES} byte limit`);
    }
    const storeRoot = resolveCliPackCasBaseDir(cacheRoot);
    const compiled = await compileGematikJarModuleToPack({
      archivePath,
      moduleName,
      storeRoot,
      materializeView: true,
    });
    return { pack: compiled.pack, packageViewDir: compiled.view?.viewDir };
  }

  if (lowerArchive.endsWith('.jar')) {
    throw new Error(
      `JAR validation pack '${archivePath}' requires a #<module> specifier (for example: ${path.basename(archivePath)}#erp)`,
    );
  }

  const packPath = archivePath;
  if (!lowerArchive.endsWith('.zip')) {
    return { pack: loadCompiledPackFromFile(packPath) };
  }
  const archiveStats = statSync(packPath);
  if (archiveStats.size > MAX_PACK_ARCHIVE_BYTES) {
    throw new Error(`Validation pack archive exceeds ${MAX_PACK_ARCHIVE_BYTES} byte limit`);
  }
  const zipBytes = readFileSync(packPath);
  const isRootPackageTarball = (name: string) =>
    name.startsWith('package/') && name.endsWith('.tgz') && !name.slice('package/'.length).includes('/');
  const entries = extractZipEntries(zipBytes, name =>
    name === 'pack.json' || name === 'manifest.json' || name === 'config.yaml' || isRootPackageTarball(name),
  );
  const manifestBytes = entries.get('pack.json') ?? entries.get('manifest.json');
  if (!manifestBytes) {
    if (entries.has('config.yaml')) {
      const storeRoot = resolveCliPackCasStoreRoot(zipBytes, cacheRoot);
      const compiled = await compileGematikValidationPackEntries({
        archiveBytes: zipBytes,
        entries,
        storeRoot,
        archiveLabel: packPath,
        fallbackId: path.basename(packPath, path.extname(packPath)),
      });
      return { pack: compiled.pack, packageViewDir: compiled.view?.viewDir };
    }
    throw new Error(`Validation pack archive '${packPath}' is missing pack.json, manifest.json, or config.yaml`);
  }
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(Buffer.from(manifestBytes).toString('utf8')) as unknown;
  } catch {
    throw new Error('Invalid JSON syntax in validation pack archive manifest');
  }
  const pack = parseCompiledValidationPack(rawManifest);
  const tgzEntries = [...entries.entries()].filter(([name]) => isRootPackageTarball(name));
  const embeddedRefs = pack.packageRefs.filter(ref => ref.source === 'embedded-tgz');
  if (tgzEntries.length === 0) {
    if (embeddedRefs.length > 0) {
      throw new Error(`Validation pack archive '${packPath}' is missing embedded package '${embeddedRefs[0].id}#${embeddedRefs[0].version}'`);
    }
    return { pack };
  }

  const storeRoot = resolveCliPackCasStoreRoot(zipBytes, cacheRoot);
  const materializedPackages: Array<{ id: string; version: string; sha256: string }> = [];
  const matchedRefKeys = new Set<string>();
  for (const [entryName, tgzBytes] of tgzEntries) {
    const filename = path.posix.basename(entryName);
    const parsed = parseTgzIdentity(filename);
    const ref = pack.packageRefs.find(candidate => candidate.filename === filename)
      ?? (parsed ? pack.packageRefs.find(candidate => candidate.id === parsed.id && candidate.version === parsed.version) : undefined);
    if (!ref) {
      throw new Error(`Validation pack archive '${packPath}' contains undeclared package tarball '${filename}'`);
    }
    matchedRefKeys.add(`${ref.id}#${ref.version}`);
    const stored = await storePackageArchive({
      storeRoot,
      id: ref.id,
      version: ref.version,
      tgzBytes,
      expectedSha256: ref.sha256,
    });
    materializedPackages.push({ id: stored.id, version: stored.version, sha256: stored.sha256 });
  }
  for (const ref of embeddedRefs) {
    if (!matchedRefKeys.has(`${ref.id}#${ref.version}`)) {
      throw new Error(`Validation pack archive '${packPath}' is missing embedded package '${ref.id}#${ref.version}'`);
    }
  }
  if (materializedPackages.length === 0) {
    return { pack };
  }
  const view = await materializePackPackageView({
    storeRoot,
    packId: pack.id,
    packages: materializedPackages,
    fhirVersion: pack.fhirVersion,
  });
  return { pack, packageViewDir: view.viewDir };
}

export function extractPackPackagePins(pack: CompiledValidationPack): Record<string, string> {
  const pins: Record<string, string> = {};
  for (const ref of pack.packageRefs) {
    if (isSafePackageId(ref.id) && isSafePackageVersion(ref.version)) {
      pins[ref.id] = ref.version;
    }
  }
  return pins;
}

export function extractPackAdvisorRules(pack: CompiledValidationPack): AdvisorRule[] {
  const transforms = [
    ...pack.policy.messageTransforms,
    ...pack.dependencyLists.flatMap(list => list.messageTransforms),
  ];
  if (transforms.length === 0) return [];
  return convertGematikRules({ validationMessageTransformations: transforms });
}

export interface LoadedCliProfileFiles {
  structureDefinitions: StructureDefinition[];
  codeSystems: Record<string, unknown>[];
  valueSets: Record<string, unknown>[];
  questionnaires: Record<string, unknown>[];
  profileUrls: Set<string>;
}

function walkProfileDefinitionFiles(
  targetPath: string,
  collected: Array<{ filePath: string; explicit: boolean }>,
  visitedDirs: Set<string>,
  depth = 0,
): void {
  if (depth > MAX_PROFILE_WALK_DEPTH) return;
  const resolved = path.resolve(targetPath);
  const stats = statSync(resolved);
  if (stats.isFile()) {
    if (collected.length >= MAX_PROFILE_FILES) {
      throw new Error(`--profile-file exceeded maximum limit of ${MAX_PROFILE_FILES} files`);
    }
    collected.push({ filePath: resolved, explicit: depth === 0 });
    return;
  }
  if (!stats.isDirectory()) {
    throw new Error(`--profile-file target '${targetPath}' is neither a file nor a directory`);
  }
  const dirKey = `${stats.dev}:${stats.ino}`;
  if (visitedDirs.has(dirKey)) return;
  visitedDirs.add(dirKey);
  try {
    for (const entry of readdirSync(resolved).sort()) {
      const child = path.join(resolved, entry);
      const childStats = statSync(child);
      if (childStats.isDirectory()) {
        walkProfileDefinitionFiles(child, collected, visitedDirs, depth + 1);
      } else if (childStats.isFile()) {
        const lower = entry.toLowerCase();
        if (lower.endsWith('.json') || lower.endsWith('.xml')) {
          if (collected.length >= MAX_PROFILE_FILES) {
            throw new Error(`--profile-file exceeded maximum limit of ${MAX_PROFILE_FILES} files`);
          }
          collected.push({ filePath: child, explicit: false });
        }
      }
    }
  } finally {
    visitedDirs.delete(dirKey);
  }
}

function collectProfileFileResource(
  resource: unknown,
  target: LoadedCliProfileFiles,
  depth = 0,
): number {
  if (!resource || typeof resource !== 'object' || Array.isArray(resource)) return 0;
  const record = resource as Record<string, unknown>;
  const resourceType = record.resourceType;
  if (resourceType === 'StructureDefinition') {
    if (typeof record.url !== 'string' || !record.url.trim()) return 0;
    target.structureDefinitions.push(record as unknown as StructureDefinition);
    target.profileUrls.add(record.url.trim());
    return 1;
  }
  if (resourceType === 'CodeSystem') {
    if (typeof record.url !== 'string' || !record.url.trim()) return 0;
    target.codeSystems.push(record);
    return 1;
  }
  if (resourceType === 'ValueSet') {
    if (typeof record.url !== 'string' || !record.url.trim()) return 0;
    target.valueSets.push(record);
    return 1;
  }
  if (resourceType === 'Questionnaire') {
    target.questionnaires.push(record);
    return 1;
  }
  if (resourceType === 'Bundle' && depth < MAX_BUNDLE_UNWRAP_DEPTH && Array.isArray(record.entry)) {
    let added = 0;
    for (const entry of record.entry) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        added += collectProfileFileResource((entry as { resource?: unknown }).resource, target, depth + 1);
      }
    }
    return added;
  }
  return 0;
}

function parseProfileDefinitionFile(filePath: string, fhirVersion?: string): unknown[] {
  const stats = statSync(filePath);
  if (stats.size > MAX_PROFILE_FILE_BYTES) {
    throw new Error(`Profile file '${filePath}' exceeds ${MAX_PROFILE_FILE_BYTES} byte limit`);
  }
  const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  const trimmed = raw.trimStart();
  const isXml = filePath.toLowerCase().endsWith('.xml') || trimmed.startsWith('<');
  if (isXml) {
    const parsed = parseFhirXml(raw, {}, { fhirVersion });
    return parsed.resources;
  }
  try {
    return [JSON.parse(raw) as unknown];
  } catch {
    throw new Error(`Invalid JSON syntax in profile file '${filePath}'`);
  }
}

/**
 * Load loose FHIR JSON/XML `StructureDefinition`, `ValueSet`, `CodeSystem`,
 * `Questionnaire`, and FHIR `Bundle` files (including offline terminology
 * expansion bundles) from `--profile-file` paths without package cache setup.
 */
export function loadCliProfileFiles(
  profilePaths: readonly string[],
  fhirVersion?: string,
): LoadedCliProfileFiles {
  const loaded: LoadedCliProfileFiles = {
    structureDefinitions: [],
    codeSystems: [],
    valueSets: [],
    questionnaires: [],
    profileUrls: new Set<string>(),
  };
  const discovered: Array<{ filePath: string; explicit: boolean }> = [];
  const visitedDirs = new Set<string>();
  for (const targetPath of profilePaths) {
    try {
      walkProfileDefinitionFiles(targetPath, discovered, visitedDirs);
    } catch (err) {
      throw new Error(`Could not read --profile-file '${targetPath}': ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (discovered.length === 0) {
    throw new Error('--profile-file did not match any FHIR JSON or XML files');
  }
  for (const { filePath, explicit } of discovered) {
    const resources = parseProfileDefinitionFile(filePath, fhirVersion);
    let added = 0;
    for (const resource of resources) {
      added += collectProfileFileResource(resource, loaded);
    }
    if (explicit && added === 0) {
      throw new Error(
        `Profile file '${filePath}' did not contain a supported StructureDefinition, ValueSet, CodeSystem, Questionnaire, or Bundle of those resources`,
      );
    }
  }
  const totalLoaded =
    loaded.structureDefinitions.length
    + loaded.codeSystems.length
    + loaded.valueSets.length
    + loaded.questionnaires.length;
  if (totalLoaded === 0) {
    throw new Error(
      '--profile-file did not contain any StructureDefinition, ValueSet, CodeSystem, or Questionnaire resources',
    );
  }
  return loaded;
}

export function applyCliProfileFilesToValidator(
  validator: RecordsValidator,
  loaded: LoadedCliProfileFiles,
  fhirVersion: 'R4' | 'R5' | 'R6',
): void {
  // Register CodeSystems before ValueSets so local ValueSet expansion can resolve them.
  for (const codeSystem of loaded.codeSystems) {
    validator.registerTerminologyResource(codeSystem, fhirVersion);
  }
  for (const valueSet of loaded.valueSets) {
    validator.registerTerminologyResource(valueSet, fhirVersion);
  }
  const sdLoader = validator.getSdLoader();
  for (const structureDefinition of loaded.structureDefinitions) {
    sdLoader.registerExternalProfile(structureDefinition, fhirVersion);
  }
  for (const questionnaire of loaded.questionnaires) {
    validator.registerQuestionnaire(questionnaire);
  }
}

export interface FhirResourceLike {
  resourceType?: string;
  [key: string]: unknown;
}

export interface StreamedNdjsonRecord {
  resource: FhirResourceLike;
  lineNumber: number;
  recordIndex: number;
  rawLine: string;
}

const DEFAULT_MAX_LINE_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_RECORDS = 100_000;

function positiveLimit(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && (value ?? 0) > 0 ? (value as number) : fallback;
}

export async function* streamFhirNdjsonFile(
  file: string,
  limits: FhirInputLimits & { allowMissingResourceType?: boolean } = {},
): AsyncGenerator<StreamedNdjsonRecord> {
  const maxLineBytes = positiveLimit(limits.maxLineBytes, DEFAULT_MAX_LINE_BYTES);
  const maxRecords = positiveLimit(limits.maxRecords, DEFAULT_MAX_RECORDS);
  const maxBytes = Number.isSafeInteger(limits.maxBytes) && (limits.maxBytes ?? 0) > 0
    ? (limits.maxBytes as number)
    : undefined;

  const stream = createReadStream(file, 'utf8');
  const rl = createInterface({ input: stream, crlfDelay: Infinity });

  let lineNumber = 0;
  let recordCount = 0;
  let totalBytes = 0;

  try {
    for await (const rawLine of rl) {
      lineNumber++;
      const line = lineNumber === 1 ? rawLine.replace(/^\uFEFF/, '') : rawLine;
      const lineBytes = Buffer.byteLength(line, 'utf8');
      if (maxBytes !== undefined) {
        totalBytes += lineBytes + (lineNumber > 1 ? 1 : 0);
        if (totalBytes > maxBytes) {
          throw new Error('FHIR NDJSON input exceeded byte limit');
        }
      }
      if (!line.trim()) {
        throw new Error(`FHIR NDJSON line ${lineNumber} is empty`);
      }
      if (lineBytes > maxLineBytes) {
        throw new Error(`FHIR NDJSON line ${lineNumber} exceeded byte limit`);
      }
      if (recordCount >= maxRecords) {
        throw new Error('FHIR NDJSON input exceeded record limit');
      }
      let parsed: unknown;
      try {
        parsed = parseJsonWithNumberSources(line);
      } catch {
        throw new Error(`FHIR NDJSON line ${lineNumber} is not valid JSON`);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`FHIR NDJSON line ${lineNumber} must contain a JSON object`);
      }
      const resource = parsed as Record<string, unknown>;
      if (!limits.allowMissingResourceType && (typeof resource.resourceType !== 'string' || !resource.resourceType.trim())) {
        throw new Error(`FHIR NDJSON line ${lineNumber} is missing resourceType`);
      }
      const recordIndex = recordCount++;
      yield {
        resource: resource as unknown as FhirResourceLike,
        lineNumber,
        recordIndex,
        rawLine: line,
      };
    }

    if (recordCount === 0) {
      throw new Error('FHIR NDJSON input contains no resources');
    }
  } finally {
    rl.close();
    stream.destroy();
  }
}

export interface CliRecordExecutionContext {
  advisorRules?: AdvisorRule[];
  compiledPack?: CompiledValidationPack;
  packageViewDir?: string;
  /** True when `cli-pack-executor` already executed pack policy governance inside the engine. */
  packExecutorHandledPolicy?: boolean;
}

export type CliValidateRequest = typeof recordsValidator.validateRequest;

export interface RecordValidationOutcome {
  result: FileResult;
  errors: number;
  warnings: number;
  issues: number;
}

export async function validateResourceRecord(
  resource: FhirResourceLike,
  resultFile: string,
  options: CliOptions,
  validateRequest: CliValidateRequest,
  inputDiagnostics: FhirInputDiagnostic[],
  sourceMap?: IssueSourceMap,
  lineOffset = 0,
  executionContext?: CliRecordExecutionContext,
): Promise<RecordValidationOutcome> {
  // Naming the base StructureDefinition here is not the same as naming
  // nothing: the engine treats an explicit profile as the reader's
  // instruction and stops looking, so the base canonical silently
  // outranked the resource's own meta.profile and the profiles the
  // specification implies from its code. Only --profile-url is an
  // instruction; otherwise let the engine decide and report what it chose.
  const requestedProfileUrl = options.logicalModelCanonical ?? options.profileUrl;
  const resourceType = typeof resource.resourceType === 'string' && resource.resourceType.length > 0
    ? resource.resourceType
    : options.logicalModelRootName;
  const profileUrl =
    requestedProfileUrl
    ?? getPrimaryDeclaredProfile(resource)
    ?? inferCodeBasedProfiles(resource)[0]
    ?? (resourceType ? `http://hl7.org/fhir/StructureDefinition/${resourceType}` : undefined);
  const claims = new Map(
    extractCompliesWithClaims(resource).map(canonical => [profileCanonicalMetadata(canonical).profileRef, canonical]),
  );
  const assessments = new Map<string, ComplianceStatus>();
  const complianceResult = () => claims.size ? {
    profileCompliance: [...claims.values()].map(claimedCanonical => ({
      claimedCanonical,
      status: assessments.get(claimedCanonical) ?? 'unknown' as const,
    })),
  } : {};

  try {
    const issues = await validateRequest({
      resource,
      ...(requestedProfileUrl ? { profileUrl: requestedProfileUrl } : {}),
      fhirVersion: options.fhirVersion,
    });
    const packPolicy = applyPackPolicyOnIssues({
      resource,
      resourceType,
      profileUrl: profileUrl ?? '',
      options,
      executionContext,
      inputDiagnostics,
      issues,
      claims,
      assessments,
    });
    const governedIssues = appendCrossResourceIssues(resource, packPolicy, options);
    const issueList = attachSourceLocationsToIssues(
      governedIssues,
      resourceType ?? '',
      sourceMap,
      lineOffset,
    );
    const remediationHints = computeFileRemediationHints(resource, issueList, options);
    let errorCount = 0;
    let warningCount = 0;
    for (const issue of issueList) {
      const severity = severityOf(issue);
      if (severity === 'error' || severity === 'fatal') errorCount++;
      else if (severity === 'warning') warningCount++;
    }
    return {
      result: {
        file: resultFile,
        ...(resourceType ? { resourceType } : {}),
        ...(profileUrl ? { profileUrl } : {}),
        issues: issueList,
        ...complianceResult(),
        ...(remediationHints ? { remediationHints } : {}),
      },
      errors: errorCount,
      warnings: warningCount,
      issues: issueList.length,
    };
  } catch (err) {
    return {
      result: {
        file: resultFile,
        ...(resourceType ? { resourceType } : {}),
        ...(profileUrl ? { profileUrl } : {}),
        error: `Validator failed: ${err instanceof Error ? err.message : String(err)}`,
        issues: [],
        ...complianceResult(),
      },
      errors: 1,
      warnings: 0,
      issues: 0,
    };
  }
}

function applyPackPolicyOnIssues(params: {
  resource: FhirResourceLike;
  resourceType?: string;
  profileUrl: string;
  options: CliOptions;
  executionContext?: CliRecordExecutionContext;
  inputDiagnostics: FhirInputDiagnostic[];
  issues: unknown;
  claims: Map<string, string>;
  assessments: Map<string, ComplianceStatus>;
}): CliValidationIssue[] {
  const { resource, resourceType, profileUrl, options, executionContext, inputDiagnostics, issues, claims, assessments } = params;
  const pack = executionContext?.compiledPack;
  const applyLocalPackPolicy = Boolean(pack && !executionContext?.packExecutorHandledPolicy);
  const effectiveValidationDate = options.atDate ?? options.validationDate;
  const localRouting = applyLocalPackPolicy && pack
    ? resolveCandidateDependencyLists(pack, resource, { validationDateOverride: effectiveValidationDate })
    : null;
  const packPolicyConfig = pack ? {
    packId: pack.id,
    packVersion: pack.version,
    fhirVersion: pack.fhirVersion,
    policy: pack.policy,
    supportedProfiles: pack.supportedProfiles,
    dependencyListTransforms: localRouting?.status === 'matched'
      ? (localRouting.dependencyLists[0]?.messageTransforms ?? [])
      : [],
  } : undefined;

  const encodingIssue = applyLocalPackPolicy
    ? checkAcceptedEncoding(getResourceRawFormat(resource), packPolicyConfig, resourceType ?? '')
    : null;
  const packPolicyIssue = applyLocalPackPolicy
    ? evaluateSupportedProfilePolicy(resource, profileUrl, packPolicyConfig)
    : null;
  const outsideValidityIssue = localRouting?.status === 'outside-validity' && effectiveValidationDate && pack ? {
    severity: 'error',
    aspect: 'profile',
    code: 'validation-pack-outside-validity',
    path: `${resourceType ?? 'Resource'}.meta.profile`,
    message: formatOutsideValidityMessage(pack, localRouting.businessDate),
  } : null;

  const xmlEmptyPaths = new Set(
    inputDiagnostics.filter(d => d.code === 'xml-element-empty' && d.path).map(d => d.path),
  );
  const filteredIssues = Array.isArray(issues) && xmlEmptyPaths.size > 0
    ? issues.filter(i => !(i.code === 'structural-empty-object' && i.path && xmlEmptyPaths.has(i.path)))
    : issues;
  const rawIssueList: CliValidationIssue[] = [
    ...(encodingIssue ? [encodingIssue as unknown as CliValidationIssue] : []),
    ...(packPolicyIssue ? [packPolicyIssue as unknown as CliValidationIssue] : []),
    ...(outsideValidityIssue ? [outsideValidityIssue as unknown as CliValidationIssue] : []),
    ...inputDiagnostics.map((diagnostic) => ({
      severity: 'error',
      code: diagnostic.code === 'xml-text-not-allowed'
        ? 'structural-xml-text-not-allowed'
        : diagnostic.code === 'xml-attribute-empty'
          ? 'structural-xml-attribute-empty'
          : diagnostic.code === 'xml-element-undefined'
            ? 'structural-unknown-element'
            : diagnostic.code === 'xml-element-out-of-order'
              ? 'structural-xml-element-out-of-order'
              : diagnostic.code === 'xml-element-empty'
                ? 'structural-xml-element-empty'
                : 'structural-xml-attribute-undefined',
      message: diagnostic.message,
      path: diagnostic.path,
      ...(diagnostic.location ? { sourceLocation: { line: diagnostic.location.line, column: diagnostic.location.column } } : {}),
    } as unknown as CliValidationIssue)),
    ...(Array.isArray(filteredIssues) ? filteredIssues.map(issue => {
      const details = issue.details;
      if (typeof details !== 'object' || details === null || !('complianceStatus' in details)
        || !('profileRef' in details) || typeof details.profileRef !== 'string') return issue;
      const claimedCanonical = claims.get(details.profileRef);
      if (!claimedCanonical) return issue;
      const status = details.complianceStatus;
      if (status === 'fail' || status === 'unresolved' || status === 'unknown' || status === 'pass') {
        assessments.set(claimedCanonical, status);
      }
      return { ...issue, claimedCanonical };
    }) : []),
  ];
  const packGovernedIssues: CliValidationIssue[] = applyLocalPackPolicy && packPolicyConfig
    ? applyValidationPackIssuePolicies(
      rawIssueList as unknown as ValidationIssue[],
      packPolicyConfig,
    ).resultIssues as unknown as CliValidationIssue[]
    : rawIssueList;
  return executionContext?.advisorRules?.length
    ? applyAdvisorRules(packGovernedIssues as unknown as ValidationIssue[], executionContext.advisorRules).resultIssues as unknown as CliValidationIssue[]
    : packGovernedIssues;
}
