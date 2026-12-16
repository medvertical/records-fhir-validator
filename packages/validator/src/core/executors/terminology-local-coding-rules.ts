import type { ValidationIssue } from '@records-fhir/validation-types';
import { validateLocalCodeSystemCoding } from './terminology-external-code-system-rules.js';
import type { ProfileSourceContext } from '../../persistence/index.js';
import { isKnownCodeSystemConcept } from './terminology-display-rules.js';
import { metaCodingSystemIssues, relativeCodingSystemIssue } from './terminology-core-code-system-rules.js';
import {
  CodeSystemReferenceLookupCache,
  validateCodeSystemReference,
} from './terminology-code-system-reference-rules.js';
import { ValueSetCache } from '../../validators/valueset-cache.js';
import type { TerminologyLocalCodeSystemValidationPort } from './terminology-validation-port.js';
import { isDeepCodingPath, isMetadataCodingPath } from './terminology-coding-paths.js';

/**
 * The reference validator checks a Quantity's system and code as it checks a
 * Coding, without its unit as display. A Coding never carries a value, unit
 * or comparator, so those tell the two apart wherever the Quantity sits.
 * UCUM has its own rules.
 */
function quantityCoding(value: Record<string, unknown>): Record<string, unknown> | null {
  if (typeof value.system !== 'string' || typeof value.code !== 'string') return null;
  if (value.system === 'http://unitsofmeasure.org') return null;
  const isQuantity = typeof value.value === 'number' || typeof value.unit === 'string' || 'comparator' in value;
  return isQuantity ? { system: value.system, code: value.code } : null;
}

/**
 * Validate Coding instances below complex datatypes (for example
 * Identifier.type.coding). Core resource snapshots often stop at the
 * datatype boundary, so the StructureDefinition-driven terminology pass
 * cannot see these children.
 */
export async function validateDeepLocalCodings(
  resource: unknown,
  existingIssues: ValidationIssue[],
  valuesetValidator: TerminologyLocalCodeSystemValidationPort,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sourceContext?: ProfileSourceContext,
  ucumVersion?: string,
  valueSetCache: ValueSetCache = new ValueSetCache(),
  lookupCache: CodeSystemReferenceLookupCache = new CodeSystemReferenceLookupCache(),
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  const seen = new Set(existingIssues.map((issue) => `${issue.code}|${issue.path}`));
  const canonicalMismatchPaths = new Set(
    existingIssues
      .filter((issue) => issue.code === 'terminology-code-system-canonical-mismatch' && typeof issue.path === 'string')
      .map((issue) => issue.path),
  );
  const root = resourceTypeOf(resource);
  const visited = new WeakSet<object>();

  const visit = async (value: unknown, path: string, rootOwned: boolean, displayLanguage?: string): Promise<void> => {
    if (value === null || typeof value !== 'object') return;
    if (visited.has(value)) return;
    visited.add(value);

    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        await visit(value[index], `${path}[${index}]`, rootOwned, displayLanguage);
      }
      return;
    }
    if (!isRecord(value)) return;
    // Embedded resources have their own profile/source scope even with the same language.
    const ownsEvidence = rootOwned && (value === resource || typeof value.resourceType !== 'string');
    if (typeof value.resourceType === 'string') {
      displayLanguage = typeof value.language === 'string' && value.language ? value.language : undefined;
    }

    // Codings below nested items and datatypes escape the definition-driven
    // pass; their system syntax is checked here.
    const systemIssues = isMetadataCodingPath(path)
      ? await metaCodingSystemIssues(value, path, fhirVersion, valuesetValidator.getDefinitionLookup?.())
      : isDeepCodingPath(path) ? [relativeCodingSystemIssue(value, path)].filter(issue => issue !== null) : [];
    for (const issue of systemIssues) {
      if (issue.code === 'terminology-codesystem-undefined' && canonicalMismatchPaths.has(issue.path)) continue;
      const key = `${issue.code}|${issue.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      issues.push({ ...issue, resourceType: root });
    }
    const coding = isDeepCodingPath(path) ? value : quantityCoding(value);
    if (coding) {
      let localIssues = await validateLocalCodeSystemCoding(coding, path, valuesetValidator, fhirVersion, sourceContext,
        { displayLanguage, rootOwned: ownsEvidence, ucumVersion, delegateMissing: true });
      const definitionLookup = valuesetValidator.getDefinitionLookup?.();
      if (
        definitionLookup
        && isDeepCodingPath(path)
        && /\.extension\[\d+\]\./.test(path)
        && localIssues.some((issue) => issue.code === 'terminology-codesystem-unverified')
        && !isKnownCodeSystemConcept(value.system, value.code)
        && typeof value.system === 'string'
        && typeof value.code === 'string'
      ) {
        const refIssues = await validateCodeSystemReference(
          coding,
          path,
          0,
          false,
          'not-found',
          fhirVersion,
          sourceContext,
          valueSetCache,
          lookupCache,
          definitionLookup,
        );
        localIssues = [
          ...localIssues,
          ...refIssues.filter((issue) => issue.code === 'terminology-codesystem-unresolvable'),
        ];
      }
      if (isKnownCodeSystemConcept(value.system, value.code)) {
        localIssues = localIssues.filter((issue) => issue.code !== 'terminology-codesystem-unresolvable');
      }
      for (const issue of localIssues) {
        if (issue.code === 'terminology-codesystem-undefined' && canonicalMismatchPaths.has(issue.path)) continue;
        const key = `${issue.code}|${issue.path}`;
        if (seen.has(key)) continue;
        seen.add(key);
        issues.push({ ...issue, resourceType: root });
      }
    }

    for (const [key, child] of Object.entries(value)) {
      // Bundle entries are validated as their own resources by the recursive
      // batch path; do not duplicate their terminology findings on Bundle.
      if (root === 'Bundle' && key === 'resource' && /^Bundle\.entry\[\d+\]$/.test(path)) continue;
      await visit(child, `${path}.${key}`, ownsEvidence, displayLanguage);
    }
  };

  await visit(resource, root, true);
  return issues;
}

function resourceTypeOf(value: unknown): string {
  return isRecord(value) && typeof value.resourceType === 'string' ? value.resourceType : 'Resource';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
