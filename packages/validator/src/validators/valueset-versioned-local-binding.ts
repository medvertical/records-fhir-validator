import { findImportedInventoryConcept, isImportedNamedCodeRejection } from './imported-terminology-inventory.js';
import type { CodeSystemValidationResult } from './terminology-api-types.js';
import type { FhirVersion } from './valueset-expansion-cache-key.js';
import type { ValueSetPackageLoader } from './valueset-package-loader.js';
import type { CodeBindingOutcome, ValueSetComposeInclude } from './valueset-types.js';
import { normalizeKnownCodeSystemCanonical } from './code-system-canonical-aliases.js';
import { codeSystemCodesEquivalent, fhirVersionToPackageMajor, isAssertableCodeSystem } from './valueset-code-system-rules.js';
import { assessLocalCodeSystemAuthority } from './local-code-system-authority.js';
import { qualifiedExpansionMembership } from './qualified-expansion-membership.js';
import { isV2YesNoSystemEquivalent } from './v2-special-concepts.js';
import { findConceptInCodeSystem, isConceptInactive } from './valueset-concept-utils.js';

import { createConceptFilterEvaluator, hasUnknownTerminologyModifiers, type ConceptMembership } from './valueset-concept-filter-membership.js';

type Membership = ConceptMembership;
type Loader = Pick<ValueSetPackageLoader, 'loadCodeSystem' | 'loadValueSetResource'>;
export type LocalCodeSystemLookup = (code: string, system: string, fhirVersion?: FhirVersion, requestedVersion?: string) => Promise<CodeSystemValidationResult | null>;

/**
 * Versionless expansion caches cannot establish membership for Coding.version.
 * Without the exact release, an include that pins its release and lists its
 * concepts still vouches for them (KBV pins SNOMED CT and LOINC releases no
 * terminology server still serves); a list without a release does not speak
 * for the version the coding claims. A code missing from the lists stays
 * unverified: the value set version this lookup found may not be the one the
 * profile was built on (eu base 2.0.0 dropped a laterality its ballot listed).
 * An absent code in a qualified complete exact CodeSystem is a separate
 * negative witness; edition alternatives cannot make that code exist.
 * A Coding.version that differs from the include's is reported on its own.
 */
export async function resolveVersionedLocalBinding(
  loader: Loader, code: string, system: string | undefined, version: string,
  valueSetUrl: string, fhirVersion?: FhirVersion, validateLocalCodeSystem?: LocalCodeSystemLookup,
): Promise<CodeBindingOutcome> {
  if (!system) return 'unverified';
  const evaluateFilter = createConceptFilterEvaluator();
  const canonical = normalizeKnownCodeSystemCanonical(system);
  const codeSystem = await loader.loadCodeSystem(canonical, fhirVersionToPackageMajor(fhirVersion), version);
  const exact = Boolean(codeSystem && normalizeKnownCodeSystemCanonical(codeSystem.url) === canonical
    && codeSystem.version === version && isAssertableCodeSystem(codeSystem) && !hasUnknownTerminologyModifiers(codeSystem));
  let namedRejected = false;
  let completeRejected = false;
  if (exact) {
    const imported = findImportedInventoryConcept(codeSystem!, code);
    const assessment = imported === undefined ? assessLocalCodeSystemAuthority(codeSystem!, code) : null;
    if (assessment?.kind === 'unverified') return 'unverified';
    if (assessment?.kind === 'present') code = assessment.concept.code;
    completeRejected = assessment?.kind === 'absent' && assessment.complete;
    if (!(imported === undefined ? assessment?.kind === 'present' : imported)) {
      if (!completeRejected) {
        const result = await validateLocalCodeSystem?.(code, canonical, fhirVersion, version);
        namedRejected = Boolean(result && isImportedNamedCodeRejection(result, code, canonical, fhirVersion, version));
      }
      if (!namedRejected && !completeRejected) return 'unverified';
    }
  }

  let explicitlyExcluded = false;
  const membership = await matchesValueSet(valueSetUrl, new Set(), true);
  if (explicitlyExcluded) return 'invalid';
  if (membership === null) return 'unverified';
  return membership ? 'valid' : exact || hasVersionedCanonical(valueSetUrl) ? 'invalid' : 'unverified';

  async function matchesValueSet(reference: string, visited: Set<string>, isRoot = false): Promise<Membership> {
    if (visited.has(reference) || visited.size >= 20) return null;
    const valueSet = await loader.loadValueSetResource(reference, fhirVersion);
    const [url, requestedVersion] = reference.split('|');
    const pinnedValueSet = Boolean(requestedVersion);
    if (!valueSet || valueSet.url !== url || (requestedVersion && valueSet.version !== requestedVersion)
      || hasUnknownTerminologyModifiers(valueSet as unknown as Record<string, unknown>)
      || hasUnknownTerminologyModifiers(valueSet.compose as unknown as Record<string, unknown>)) return null;
    if (!valueSet.compose?.include?.length) return null;
    if (valueSet.compose.inactive === false && codeSystem) {
      const concept = findConceptInCodeSystem(codeSystem.concept, code);
      if (concept && isConceptInactive(concept, codeSystem)) return false;
    }
    // Named-code absence closes simple compose clauses, not unresolved filters or edition alternatives.
    if (namedRejected && [...valueSet.compose.include, ...(valueSet.compose.exclude ?? [])].some(entry => {
      const pinned = entry.version ?? entry.system?.split('|')[1];
      return hasUnknownTerminologyModifiers(entry) || entry.filter?.length || entry.valueSet?.length
        || pinned && pinned !== version;
    })) return null;
    const next = new Set(visited).add(reference);
    const included = union(await Promise.all(valueSet.compose.include.map(entry => matchesEntry(entry, next, pinnedValueSet, false))));
    if (included === false) return exact || pinnedValueSet ? false : null;
    const excluded = union(await Promise.all((valueSet.compose.exclude ?? []).map(entry => matchesEntry(entry, next, pinnedValueSet, true))));
    if (excluded === true) {
      if (isRoot) explicitlyExcluded = true;
      return false;
    }
    if (included === true && excluded === false) return true;
    return exact && codeSystem ? qualifiedExpansionMembership(valueSet, codeSystem, code, version) : null;
  }

  async function matchesEntry(
    entry: ValueSetComposeInclude,
    visited: Set<string>,
    pinnedValueSet: boolean,
    isExclude: boolean,
  ): Promise<Membership> {
    if (hasUnknownTerminologyModifiers(entry)) return null;
    const piped = entry.system?.split('|')[1];
    if (piped && entry.version && piped !== entry.version) return null;
    const constraints: Membership[] = [];
    if (entry.system) {
      const [entrySystem, pipedVersion] = entry.system.split('|');
      const directSystemMatch = normalizeKnownCodeSystemCanonical(entrySystem) === canonical;
      const v2BridgeMatch = !directSystemMatch && isV2YesNoSystemEquivalent(entrySystem, canonical, code, fhirVersion);
      constraints.push(directSystemMatch || v2BridgeMatch);
      if (namedRejected || completeRejected) constraints.push(false);
      if ((exact || isExclude) && directSystemMatch && (entry.version || pipedVersion)) {
        const entryVersion = entry.version ?? pipedVersion;
        if (entryVersion === '*') constraints.push(true);
        else if (version !== undefined) constraints.push(entryVersion === version);
        else constraints.push(exact ? false : null);
      }
      const listed = entry.concept?.length ? entry.concept.some(concept =>
        codeSystemCodesEquivalent(concept.code, code, exact && codeSystem ? codeSystem.caseSensitive : true, canonical)) : undefined;
      if (listed !== undefined && (exact || entry.version || pipedVersion || (isExclude && listed))) constraints.push(listed);
      else if (listed === false && pinnedValueSet && !entry.concept!.some(concept =>
        codeSystemCodesEquivalent(concept.code, code, false, canonical))) constraints.push(false);
      else if (!exact) constraints.push(null);
    } else if (entry.concept?.length || entry.version) {
      return null;
    }
    if (constraints.includes(false)) return false;
    for (const filter of entry.filter ?? []) constraints.push(entry.system && exact && codeSystem
      ? evaluateFilter(codeSystem, code, filter) : null);
    for (const nested of entry.valueSet ?? []) constraints.push(await matchesValueSet(nested, visited, false));
    if (constraints.includes(false)) return false;
    return !constraints.length || constraints.includes(null) ? null : true;
  }
}

function hasVersionedCanonical(reference: string): boolean {
  const pipe = reference.indexOf('|');
  return pipe > 0 && pipe < reference.length - 1;
}

function union(values: Membership[]): Membership {
  if (values.includes(true)) return true;
  return values.includes(null) ? null : false;
}
