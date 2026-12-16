import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import type { Constraint, ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';

const IMPOSE_PROFILE_EXT = 'http://hl7.org/fhir/StructureDefinition/structuredefinition-imposeProfile';

interface InheritedConstraint {
  expression: string;
  location: string;
  source?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripVersion(url: string): string {
  return url.split('|')[0] ?? url;
}

function versionedLocation(sd: StructureDefinition): string {
  return typeof sd.version === 'string' && sd.version.length > 0 ? `${sd.url}|${sd.version}` : sd.url;
}

async function loadSdCached(
  sdLoader: StructureDefinitionLoader,
  url: string,
  referencingSd: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
  cache: Map<string, StructureDefinition | null>,
): Promise<StructureDefinition | null> {
  if (cache.has(url)) return cache.get(url) ?? null;
  let loaded: StructureDefinition | null = null;
  try {
    loaded = typeof sdLoader.loadReferencedProfile === 'function'
      ? await sdLoader.loadReferencedProfile(url, referencingSd, fhirVersion)
      : await sdLoader.loadProfile(url, fhirVersion);
  } catch {
    loaded = null;
  }
  cache.set(url, loaded);
  return loaded;
}

function collectImposedProfileMap(sd: StructureDefinition): Map<string, string> {
  const map = new Map<string, string>();
  if (!Array.isArray(sd.extension)) return map;
  for (const ext of sd.extension) {
    if (isRecord(ext) && ext.url === IMPOSE_PROFILE_EXT && typeof ext.valueCanonical === 'string' && ext.valueCanonical) {
      map.set(stripVersion(ext.valueCanonical), ext.valueCanonical);
    }
  }
  return map;
}

function findConstraintInElements(
  elements: readonly ElementDefinition[] | undefined,
  key: string,
  targetPath?: string,
): Constraint | undefined {
  if (!Array.isArray(elements)) return undefined;
  for (const el of elements) {
    if (!isRecord(el) || !Array.isArray(el.constraint)) continue;
    if (targetPath !== undefined && el.path !== targetPath) continue;
    for (const rule of el.constraint) {
      if (rule && typeof rule === 'object' && rule.key === key && typeof rule.expression === 'string') {
        return rule;
      }
    }
  }
  return undefined;
}

async function findInheritedConstraint(
  key: string,
  elemPath: string,
  elem: ElementDefinition,
  baseSd: StructureDefinition | null,
  referencingSd: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
  sdCache: Map<string, StructureDefinition | null>,
): Promise<InheritedConstraint | null> {
  const typeCodes = new Set<string>();
  const collectTypes = (candidate: ElementDefinition | undefined): void => {
    if (!Array.isArray(candidate?.type)) return;
    for (const typeSpec of candidate.type) {
      if (isRecord(typeSpec) && typeof typeSpec.code === 'string' && typeSpec.code.trim()) {
        typeCodes.add(typeSpec.code.trim());
      }
    }
  };

  if (baseSd) {
    const baseElements = [...(baseSd.snapshot?.element ?? []), ...(baseSd.differential?.element ?? [])];
    const matchingBase = baseElements.filter(el => isRecord(el) && el.path === elemPath);
    for (const baseEl of matchingBase) {
      collectTypes(baseEl);
    }
    const baseRule = findConstraintInElements(matchingBase, key);
    if (baseRule?.expression) {
      return { expression: baseRule.expression, location: versionedLocation(baseSd), source: baseRule.source };
    }
  }

  collectTypes(elem);
  for (const typeCode of typeCodes) {
    if (typeCode.startsWith('http://hl7.org/fhirpath/System.')) continue;
    const typeUrl = /^https?:\/\//.test(typeCode)
      ? typeCode
      : `http://hl7.org/fhir/StructureDefinition/${typeCode}`;
    const typeSd = await loadSdCached(sdLoader, typeUrl, referencingSd, fhirVersion, sdCache);
    if (!typeSd) continue;
    const rootEl = typeSd.snapshot?.element?.[0] ?? typeSd.differential?.element?.[0];
    const typeRule = findConstraintInElements(rootEl ? [rootEl] : undefined, key);
    if (typeRule?.expression) {
      return { expression: typeRule.expression, location: versionedLocation(typeSd), source: typeRule.source };
    }
  }
  return null;
}

async function checkImposedSource(
  constraint: Constraint,
  constraintPath: string,
  expr: string,
  selfCanon: string,
  sourceCanon: string,
  inherited: InheritedConstraint | null,
  imposedMap: ReadonlyMap<string, string>,
  sd: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
  sdCache: Map<string, StructureDefinition | null>,
): Promise<ValidationIssue | null> {
  const rawSource = constraint.source!;
  if (sourceCanon === selfCanon) return null;
  if (inherited && inherited.expression.trim() === expr && (
    stripVersion(inherited.location) === sourceCanon
    || (typeof inherited.source === 'string' && stripVersion(inherited.source) === sourceCanon)
  )) {
    return null;
  }

  const imposedCanonical = imposedMap.get(sourceCanon);
  if (!imposedCanonical) {
    return createValidationIssue({
      code: 'sd-constraint-source-invalid',
      path: constraintPath,
      resourceType: 'StructureDefinition',
      customMessage:
        `The invariant ${constraint.key} defined in the differential must have no source, or the source ` +
        `must be this profile, or a profile that this profile imposes (${rawSource} vs ${selfCanon})`,
      severityOverride: 'error',
    });
  }

  const imposedSd = await loadSdCached(sdLoader, imposedCanonical, sd, fhirVersion, sdCache);
  if (!imposedSd) {
    return createValidationIssue({
      code: 'sd-constraint-impose-source-not-found',
      path: constraintPath,
      resourceType: 'StructureDefinition',
      customMessage:
        `The invariant ${constraint.key} has the source '${rawSource}', which this profile imposes, ` +
        'but that profile could not be found, so the invariant could not be checked',
      severityOverride: 'warning',
    });
  }

  const found = findConstraintInElements(
    [...(imposedSd.snapshot?.element ?? []), ...(imposedSd.differential?.element ?? [])],
    constraint.key,
  );
  if (!found) {
    return createValidationIssue({
      code: 'sd-constraint-impose-source-mismatch',
      path: constraintPath,
      resourceType: 'StructureDefinition',
      customMessage:
        `The invariant ${constraint.key} has the source '${rawSource}', which this profile imposes, ` +
        `but no invariant with key '${constraint.key}' was found in that profile`,
      severityOverride: 'error',
    });
  }
  if (typeof found.expression === 'string' && expr && found.expression.trim() !== expr) {
    return createValidationIssue({
      code: 'sd-constraint-impose-source-mismatch',
      path: constraintPath,
      resourceType: 'StructureDefinition',
      customMessage:
        `The invariant ${constraint.key} has the source '${rawSource}', which this profile imposes, ` +
        `but the invariant ${constraint.key} in that profile has a different expression ('${found.expression}' vs '${constraint.expression}')`,
      severityOverride: 'error',
    });
  }
  return null;
}

/**
 * Validate StructureDefinition differential constraint keys and sources:
 * - Conflicting constraint keys reusing an inherited or earlier differential key with a different expression.
 * - Invalid `constraint.source` declarations on differential invariants (`inv-impose-source`).
 */
export async function validateSdConstraints(
  sd: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<ValidationIssue[]> {
  const elements = sd.differential?.element;
  if (!Array.isArray(elements) || elements.length === 0) return [];

  const sdCache = new Map<string, StructureDefinition | null>();
  const baseSd = typeof sd.baseDefinition === 'string' && sd.baseDefinition
    ? await loadSdCached(sdLoader, sd.baseDefinition, sd, fhirVersion, sdCache)
    : null;
  const imposedMap = collectImposedProfileMap(sd);
  const selfCanon = typeof sd.url === 'string' ? stripVersion(sd.url) : '';
  const isConstraintProfile = sd.derivation === 'constraint';
  const seenDiffByKey = new Map<string, { expression: string; path: string }>();
  const issues: ValidationIssue[] = [];

  for (let i = 0; i < elements.length; i++) {
    const elem = elements[i];
    if (!isRecord(elem) || !Array.isArray(elem.constraint)) continue;
    const elemPath = typeof elem.path === 'string' ? elem.path : '';

    for (let cIndex = 0; cIndex < elem.constraint.length; cIndex++) {
      const rule = elem.constraint[cIndex];
      if (!rule || typeof rule !== 'object' || typeof rule.key !== 'string' || !rule.key) continue;

      const constraintPath = `StructureDefinition.differential.element[${i}].constraint[${cIndex}]`;
      const expr = typeof rule.expression === 'string' ? rule.expression.trim() : '';
      const inherited = expr.length > 0 || (isConstraintProfile && typeof rule.source === 'string' && rule.source.length > 0)
        ? await findInheritedConstraint(rule.key, elemPath, elem, baseSd, sd, fhirVersion, sdLoader, sdCache)
        : null;

      if (expr.length > 0) {
        if (inherited) {
          if (inherited.expression.trim() !== expr) {
            issues.push(createValidationIssue({
              code: 'sd-constraint-key-conflict',
              path: constraintPath,
              resourceType: 'StructureDefinition',
              customMessage: `The constraint key '${rule.key}' already exists at the location '${inherited.location}' with a different expression ('${inherited.expression}')`,
              severityOverride: 'error',
            }));
          }
        } else {
          const prev = seenDiffByKey.get(rule.key);
          if (prev && prev.expression.trim() !== expr) {
            issues.push(createValidationIssue({
              code: 'sd-constraint-key-conflict',
              path: constraintPath,
              resourceType: 'StructureDefinition',
              customMessage: `The constraint key '${rule.key}' already exists at the location '${prev.path}' with a different expression ('${prev.expression}')`,
              severityOverride: 'error',
            }));
          } else if (!prev) {
            seenDiffByKey.set(rule.key, { expression: expr, path: elemPath });
          }
        }
      }

      if (isConstraintProfile && typeof rule.source === 'string' && rule.source.length > 0) {
        const sourceIssue = await checkImposedSource(
          rule,
          constraintPath,
          expr,
          selfCanon,
          stripVersion(rule.source),
          inherited,
          imposedMap,
          sd,
          fhirVersion,
          sdLoader,
          sdCache,
        );
        if (sourceIssue) issues.push(sourceIssue);
      }
    }
  }

  return issues;
}
