import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AdvisorRule } from '@records-fhir/validation-types';
import {
  convertFirelyQCRules,
  convertGematikRules,
  type FirelyQCRule,
  type GematikPluginYaml,
} from './advisor/advisor-rule-importers.js';
import {
  parseCompiledValidationPack,
  type CompiledValidationPack,
} from './validation-pack/compiled-validation-pack-schema.js';
import {
  materializePackPackageView,
  storePackageArchive,
} from './validation-pack/content-addressed-package-store.js';
import { extractZipEntries } from './validation-pack/minimal-zip-reader.js';
import { isSafePackageId, isSafePackageVersion } from './package/package-artifact-policy.js';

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

function isAdvisorRuleLike(value: unknown): value is AdvisorRule {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.action === 'string' && typeof candidate.match === 'object' && candidate.match !== null;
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
  if (tgzEntries.length === 0) {
    return { pack };
  }

  const storeRoot = path.join(
    cacheRoot ?? path.join(tmpdir(), 'records-cli-pack-cas'),
    createHash('sha256').update(zipBytes).digest('hex').slice(0, 16),
  );
  const materializedPackages: Array<{ id: string; version: string; sha256: string }> = [];
  for (const [entryName, tgzBytes] of tgzEntries) {
    const filename = path.posix.basename(entryName);
    const parsed = parseTgzIdentity(filename);
    const ref = pack.packageRefs.find(candidate => candidate.filename === filename)
      ?? (parsed ? pack.packageRefs.find(candidate => candidate.id === parsed.id && candidate.version === parsed.version) : undefined);
    const id = ref?.id ?? parsed?.id;
    const version = ref?.version ?? parsed?.version;
    if (!id || !version) continue;
    const stored = await storePackageArchive({
      storeRoot,
      id,
      version,
      tgzBytes,
      expectedSha256: ref?.sha256,
    });
    materializedPackages.push({ id: stored.id, version: stored.version, sha256: stored.sha256 });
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
