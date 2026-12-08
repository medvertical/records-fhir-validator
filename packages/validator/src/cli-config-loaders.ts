import { readFileSync } from 'node:fs';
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
import { isSafePackageId, isSafePackageVersion } from './package/package-artifact-policy.js';

function readJsonFile(filePath: string, label: string): unknown {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`Could not read ${label} '${filePath}': ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch (err) {
    throw new Error(`Invalid JSON in ${label} '${filePath}': ${err instanceof Error ? err.message : String(err)}`);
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
