import type { AdvisorRule, ValidationIssue } from '@records-fhir/validation-types';
import { createHash } from 'node:crypto';
import { createReadStream, mkdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { convertFirelyQCRules, convertGematikRules, type FirelyQCRule, type GematikPluginYaml } from './advisor/advisor-rule-matcher.js';
import { applyAdvisorRules } from './advisor/advisor-rules.js';
import { severityOf } from './cli-renderer.js';
import type { CliOptions, CliValidationIssue, FileResult } from './cli-worker-pool.js';
import { inferCodeBasedProfiles } from './core/code-inferred-profiles.js';
import { getPrimaryDeclaredProfile } from './core/validation-utils.js';
import type { recordsValidator } from './index.js';
import { getResourceRawFormat } from './input/fhir-xml-node-converter.js';
import type { FhirInputDiagnostic, FhirInputLimits } from './input/fhir-xml-schema-cursor.js';
import { attachSourceLocationsToIssues, parseJsonWithNumberSources, type IssueSourceMap } from './input/issue-source-location.js';
import { isSafePackageId, isSafePackageVersion } from './package/package-artifact-policy.js';
import { profileCanonicalMetadata } from './utils/sensitive-logging-metadata.js';
import { parseCompiledValidationPack, type CompiledValidationPack } from './validation-pack/compiled-validation-pack-schema.js';
import { materializePackPackageView, storePackageArchive } from './validation-pack/content-addressed-package-store.js';
import { extractZipEntries } from './validation-pack/minimal-zip-reader.js';
import { applyValidationPackIssuePolicies, checkAcceptedEncoding, evaluateSupportedProfilePolicy, formatOutsideValidityMessage, resolveCandidateDependencyLists } from './validation-pack/validation-pack-routing.js';
import { extractCompliesWithClaims, type ComplianceStatus } from './validators/complies-with-slicing.js';

const MAX_CONFIG_JSON_BYTES = 32 * 1024 * 1024;
const MAX_PACK_ARCHIVE_BYTES = 128 * 1024 * 1024;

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

/**
 * Extract `<packageId> -> <version>` pins from a `.records-lock.json` file.
 * Supports `{ packages: [{ id, version }] }`, `{ packages: { id: version } }`,
 * and canonical lockfile entries carrying `{ packageId, packageVersion }`.
 */
export function loadLockfilePackagePins(lockfilePath: string): Record<string, string> {
  const parsed = readJsonFile(lockfilePath, 'lockfile');
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Lockfile '${lockfilePath}' must be a JSON object`);
  }
  const record = parsed as Record<string, unknown>;
  const pins: Record<string, string> = {};

  const registerPin = (id: unknown, version: unknown) => {
    if (typeof id !== 'string' || typeof version !== 'string') return;
    if (!isSafePackageId(id) || !isSafePackageVersion(version)) {
      throw new Error(`Unsafe package pin '${id}#${version}' in lockfile '${lockfilePath}'`);
    }
    pins[id] = version;
  };

  if (Array.isArray(record.packages)) {
    for (const entry of record.packages) {
      if (entry && typeof entry === 'object') {
        const item = entry as Record<string, unknown>;
        registerPin(item.id ?? item.packageId, item.version ?? item.packageVersion);
      }
    }
  } else if (record.packages && typeof record.packages === 'object') {
    for (const [id, version] of Object.entries(record.packages as Record<string, unknown>)) {
      registerPin(id, version);
    }
  }

  if (record.canonicals && typeof record.canonicals === 'object') {
    for (const entry of Object.values(record.canonicals as Record<string, unknown>)) {
      if (entry && typeof entry === 'object') {
        const item = entry as Record<string, unknown>;
        registerPin(item.packageId, item.packageVersion);
      }
    }
  }

  if (Object.keys(pins).length === 0) {
    throw new Error(`Lockfile '${lockfilePath}' did not contain any valid package pins`);
  }
  return pins;
}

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

/**
 * Load advisor rules from native AdvisorRule JSON, HL7 `advisor.json`
 * (`{ suppress: [...] }`), Firely QC rule arrays, or gematik plugin JSON.
 */
export function loadAdvisorRulesFromFile(advisorPath: string): AdvisorRule[] {
  const parsed = readJsonFile(advisorPath, 'advisor file');

  if (Array.isArray(parsed)) {
    if (parsed.every(isAdvisorRuleLike)) return parsed;
    if (parsed.every(isFirelyQCRuleLike)) return convertFirelyQCRules(parsed);
    throw new Error(`Advisor file '${advisorPath}' array entries must be AdvisorRule or FirelyQCRule objects`);
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`Advisor file '${advisorPath}' must be a JSON object or array`);
  }

  const record = parsed as Record<string, unknown>;
  if (Array.isArray(record.rules)) {
    if (record.rules.every(isAdvisorRuleLike)) return record.rules;
    if (record.rules.every(isFirelyQCRuleLike)) return convertFirelyQCRules(record.rules);
  }

  if (Array.isArray(record.validationMessageTransformations)
    || (record.validationOptions && typeof record.validationOptions === 'object')) {
    return convertGematikRules(record as GematikPluginYaml);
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
  const parsed = readJsonFile(packPath, 'validation pack');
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

/**
 * Load either a `.json` `CompiledValidationPack` or a `.zip` archive containing
 * `pack.json` / `manifest.json` and optional embedded `package/*.tgz` tarballs
 * materialized into a local CAS view.
 */
export async function loadCompiledPackArchive(
  packPath: string,
  cacheRoot?: string,
): Promise<LoadedCliPackArchive> {
  if (!packPath.toLowerCase().endsWith('.zip')) {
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
    name === 'pack.json' || name === 'manifest.json' || isRootPackageTarball(name),
  );
  const manifestBytes = entries.get('pack.json') ?? entries.get('manifest.json');
  if (!manifestBytes) {
    throw new Error(`Validation pack archive '${packPath}' is missing pack.json or manifest.json`);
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

  const defaultCasBase = path.join(
    tmpdir(),
    `records-cli-pack-cas-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`,
  );
  if (!cacheRoot) {
    mkdirSync(defaultCasBase, { recursive: true, mode: 0o700 });
  }
  const storeRoot = path.join(
    cacheRoot ?? defaultCasBase,
    createHash('sha256').update(zipBytes).digest('hex').slice(0, 16),
  );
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

export interface FhirResourceLike {
  resourceType: string;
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
  limits: FhirInputLimits = {},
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
      if (typeof resource.resourceType !== 'string' || !resource.resourceType.trim()) {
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
  const requestedProfileUrl = options.profileUrl;
  const profileUrl =
    requestedProfileUrl
    ?? getPrimaryDeclaredProfile(resource)
    ?? inferCodeBasedProfiles(resource)[0]
    ?? `http://hl7.org/fhir/StructureDefinition/${resource.resourceType}`;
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
      profileUrl,
      options,
      executionContext,
      inputDiagnostics,
      issues,
      claims,
      assessments,
    });
    const governedIssues = packPolicy;
    const issueList = attachSourceLocationsToIssues(
      governedIssues,
      resource.resourceType,
      sourceMap,
      lineOffset,
    );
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
        resourceType: resource.resourceType,
        profileUrl,
        issues: issueList,
        ...complianceResult(),
      },
      errors: errorCount,
      warnings: warningCount,
      issues: issueList.length,
    };
  } catch (err) {
    return {
      result: {
        file: resultFile,
        resourceType: resource.resourceType,
        profileUrl,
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
  profileUrl: string;
  options: CliOptions;
  executionContext?: CliRecordExecutionContext;
  inputDiagnostics: FhirInputDiagnostic[];
  issues: unknown;
  claims: Map<string, string>;
  assessments: Map<string, ComplianceStatus>;
}): CliValidationIssue[] {
  const { resource, profileUrl, options, executionContext, inputDiagnostics, issues, claims, assessments } = params;
  const pack = executionContext?.compiledPack;
  const applyLocalPackPolicy = Boolean(pack && !executionContext?.packExecutorHandledPolicy);
  const localRouting = applyLocalPackPolicy && pack
    ? resolveCandidateDependencyLists(pack, resource, { validationDateOverride: options.validationDate })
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
    ? checkAcceptedEncoding(getResourceRawFormat(resource), packPolicyConfig, resource.resourceType)
    : null;
  const packPolicyIssue = applyLocalPackPolicy
    ? evaluateSupportedProfilePolicy(resource, profileUrl, packPolicyConfig)
    : null;
  const outsideValidityIssue = localRouting?.status === 'outside-validity' && options.validationDate && pack ? {
    severity: 'error',
    aspect: 'profile',
    code: 'validation-pack-outside-validity',
    path: `${resource.resourceType}.meta.profile`,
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
