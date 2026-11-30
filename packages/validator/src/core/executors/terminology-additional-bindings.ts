import type { Binding, ElementDefinition } from '../structure-definition-types.js';
import type { TerminologyUsageContext } from '../../validators/valueset-types.js';

const ADDITIONAL_BINDING_URLS = new Set([
  'http://hl7.org/fhir/tools/StructureDefinition/additional-binding',
  'http://hl7.org/fhir/5.0/StructureDefinition/extension-ElementDefinition.binding.additional',
]);

const PURPOSE_TO_STRENGTH: Record<string, Binding['strength'] | undefined> = {
  required: 'required',
  extensible: 'extensible',
  preferred: 'preferred',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function childValue(
  extensions: unknown,
  url: string,
  valueKey: 'valueCode' | 'valueCanonical',
): string | undefined {
  if (!Array.isArray(extensions)) return undefined;
  for (const extension of extensions) {
    if (!isRecord(extension) || extension.url !== url) continue;
    const value = extension[valueKey];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

/**
 * Extract executable additional conformance bindings from ElementDefinition:
 *  - R4 `tools/StructureDefinition/additional-binding` extensions
 *  - R5 native `ElementDefinition.binding.additional[]` (filtered by `usage[]`
 *    against the caller's declared `usageContexts`)
 */
export function additionalBindingsForElement(
  elementDef: ElementDefinition,
  activeUsageContexts?: readonly TerminologyUsageContext[],
  resource?: unknown,
): Binding[] {
  const seen = new Set<string>();
  const bindings: Binding[] = [];
  const push = (strength: Binding['strength'] | undefined, valueSet: string | undefined) => {
    if (!strength || !valueSet) return;
    const key = `${strength}|${valueSet}`;
    if (seen.has(key)) return;
    seen.add(key);
    bindings.push({ strength, valueSet });
  };

  const extensions = elementDef.binding?.extension;
  if (Array.isArray(extensions)) {
    for (const extension of extensions) {
      if (!isRecord(extension) || typeof extension.url !== 'string' || !ADDITIONAL_BINDING_URLS.has(extension.url)) continue;
      const purpose = childValue(extension.extension, 'purpose', 'valueCode');
      const valueSet = childValue(extension.extension, 'valueSet', 'valueCanonical');
      const usageExts = Array.isArray(extension.extension)
        ? extension.extension.filter(sub => isRecord(sub) && sub.url === 'usage' && isRecord(sub.valueUsageContext))
            .map(sub => (sub as Record<string, unknown>).valueUsageContext)
        : [];
      if (usageExts.length > 0 && !usageListMatches(usageExts, activeUsageContexts, resource)) continue;
      push(purpose ? PURPOSE_TO_STRENGTH[purpose] : undefined, valueSet);
    }
  }

  const nativeAdditional = elementDef.binding?.additional;
  if (Array.isArray(nativeAdditional)) {
    for (const entry of nativeAdditional) {
      if (!isRecord(entry)) continue;
      const purpose = typeof entry.purpose === 'string' ? entry.purpose : undefined;
      const valueSet = typeof entry.valueSet === 'string' ? entry.valueSet : undefined;
      const usageList = Array.isArray(entry.usage) ? entry.usage : [];
      if (usageList.length > 0 && !usageListMatches(usageList, activeUsageContexts, resource)) continue;
      push(purpose ? PURPOSE_TO_STRENGTH[purpose] : undefined, valueSet);
    }
  }

  return bindings;
}

function usageListMatches(
  requiredUsages: readonly unknown[],
  activeContexts: readonly TerminologyUsageContext[] | undefined,
  resource?: unknown,
): boolean {
  return requiredUsages.some(rawRequired => {
    if (!isRecord(rawRequired) || !isRecord(rawRequired.code)) return false;
    const rawCode = typeof rawRequired.code.code === 'string' ? rawRequired.code.code : '';
    const reqCode = rawCode.toLowerCase();
    const reqSystem = typeof rawRequired.code.system === 'string' ? rawRequired.code.system : undefined;
    if (!reqCode) return false;
    const reqValues = extractConceptCodings(rawRequired.valueCodeableConcept);

    if (resource && rawCode.includes('.') && resourceElementMatchesUsage(resource, rawCode, reqValues)) {
      return true;
    }

    if (!activeContexts || activeContexts.length === 0) return false;
    return activeContexts.some(active => {
      if (active.code.code.toLowerCase() !== reqCode) return false;
      if (reqSystem && active.code.system && active.code.system !== reqSystem) return false;
      if (reqValues.length === 0) return true;
      const activeValues = extractConceptCodings(active.valueCodeableConcept);
      return reqValues.some(rv => activeValues.some(av =>
        av.code.toLowerCase() === rv.code.toLowerCase()
        && (!rv.system || !av.system || av.system === rv.system),
      ));
    });
  });
}

function resourceElementMatchesUsage(
  resource: unknown,
  elementPath: string,
  reqValues: ReadonlyArray<{ system?: string; code: string }>,
): boolean {
  if (!isRecord(resource) || typeof resource.resourceType !== 'string') return false;
  const segments = elementPath.split('.');
  if (segments.length < 2 || segments[0] !== resource.resourceType) return false;
  let current: unknown[] = [resource];
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
    const next: unknown[] = [];
    for (const item of current) {
      if (!isRecord(item)) continue;
      const val = item[seg];
      if (Array.isArray(val)) next.push(...val);
      else if (val !== undefined && val !== null) next.push(val);
    }
    current = next;
    if (current.length === 0) return false;
  }
  if (reqValues.length === 0) return true;
  const actualCodings: Array<{ system?: string; code: string }> = [];
  for (const item of current) {
    if (typeof item === 'string') actualCodings.push({ code: item });
    else if (isRecord(item) && typeof item.code === 'string') {
      actualCodings.push({ ...(typeof item.system === 'string' ? { system: item.system } : {}), code: item.code });
    } else {
      actualCodings.push(...extractConceptCodings(item));
    }
  }
  return reqValues.some(rv => actualCodings.some(av =>
    av.code.toLowerCase() === rv.code.toLowerCase()
    && (!rv.system || !av.system || av.system === rv.system),
  ));
}

function extractConceptCodings(value: unknown): Array<{ system?: string; code: string }> {
  if (!isRecord(value) || !Array.isArray(value.coding)) return [];
  const out: Array<{ system?: string; code: string }> = [];
  for (const c of value.coding) {
    if (isRecord(c) && typeof c.code === 'string' && c.code.length > 0) {
      out.push({ ...(typeof c.system === 'string' ? { system: c.system } : {}), code: c.code });
    }
  }
  return out;
}
