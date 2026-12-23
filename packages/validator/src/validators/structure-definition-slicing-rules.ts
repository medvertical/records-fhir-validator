import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';

interface SlicingDiscriminator { type?: string; path?: string; }
interface SlicingDef { discriminator?: SlicingDiscriminator[]; ordered?: boolean; rules?: string; }

const FHIR_SD_PREFIX = 'http://hl7.org/fhir/StructureDefinition/';

/**
 * Validates StructureDefinition slicing meta-rules against the base definition:
 * 1. Detects when a slice element tries to redefine an already-defined slicing
 *    on its parent element in the same differential.
 * 2. Verifies that slicing discriminator paths refer to valid child elements
 *    of the sliced element (and its resolved FHIR datatype/profile).
 */
export async function validateSdSlicingRules(
  sd: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<ValidationIssue[]> {
  const diffElements = getDifferentialElements(sd);
  if (diffElements.length === 0) return [];
  return [
    ...validateSlicingRedefinitions(diffElements),
    ...await validateDiscriminatorPaths(sd, diffElements, fhirVersion, sdLoader),
  ];
}

function validateSlicingRedefinitions(diffElements: ElementDefinition[]): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const baseSlicings = new Map<string, SlicingDef>();

  for (const element of diffElements) {
    if (!isRecord(element.slicing)) continue;
    const slicing = element.slicing as SlicingDef;
    const id = typeof element.id === 'string' && element.id ? element.id : element.path;
    if (!id) continue;

    const sliceRootId = getSlicingRootId(element);
    if (!sliceRootId) {
      baseSlicings.set(id, slicing);
      continue;
    }
    const parentSlicing = baseSlicings.get(sliceRootId);
    if (!parentSlicing || areSlicingsEquivalent(parentSlicing, slicing)) continue;

    issues.push(createValidationIssue({
      code: 'sd-slicing-redefined',
      path: 'StructureDefinition',
      resourceType: 'StructureDefinition',
      customMessage:
        `The element at ${sliceRootId} defines the slicing ${formatSlicing(parentSlicing)} ` +
        `but then an element in the slicing ${id} tries to redefine the slicing to ${formatSlicing(slicing)}`,
      severityOverride: 'error',
    }));
  }
  return issues;
}

async function validateDiscriminatorPaths(
  sd: StructureDefinition,
  diffElements: ElementDefinition[],
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<ValidationIssue[]> {
  const slicedEntries = diffElements
    .map((element, index) => ({ element, index }))
    .filter(({ element }) => isRecord(element.slicing) && Array.isArray((element.slicing as SlicingDef).discriminator));
  if (slicedEntries.length === 0) return [];

  const sdCache = new Map<string, StructureDefinition | null>();
  const loadSd = async (url: string): Promise<StructureDefinition | null> => {
    if (sdCache.has(url)) return sdCache.get(url) ?? null;
    const loaded = await (
      typeof sdLoader.loadReferencedProfile === 'function'
        ? sdLoader.loadReferencedProfile(url, sd, fhirVersion)
        : sdLoader.loadProfile(url, fhirVersion)
    ).catch(() => null);
    sdCache.set(url, loaded);
    return loaded;
  };

  const baseUrl = typeof sd.baseDefinition === 'string' && sd.baseDefinition
    ? sd.baseDefinition
    : typeof sd.type === 'string' && sd.type ? `${FHIR_SD_PREFIX}${sd.type}` : null;
  const baseSd = baseUrl ? await loadSd(baseUrl) : null;

  const issues: ValidationIssue[] = [];
  for (const { element, index } of slicedEntries) {
    if (typeof element.path !== 'string' || !element.path) continue;
    const discriminators = ((element.slicing as SlicingDef).discriminator ?? []).filter(isRecord) as SlicingDiscriminator[];
    if (discriminators.length === 0) continue;

    const children = await resolveElementChildren(element, baseSd, loadSd);
    if (children.size === 0) continue;

    for (let d = 0; d < discriminators.length; d++) {
      const discPath = typeof discriminators[d].path === 'string' ? discriminators[d].path!.trim() : '';
      if (!discPath) continue;
      if (!await isDiscriminatorPathValid(discPath, element.path, children, baseSd, loadSd)) {
        issues.push(createValidationIssue({
          code: 'sd-slicing-discriminator-invalid-path',
          path: `StructureDefinition.differential.element[${index}].slicing.discriminator[${d}]`,
          resourceType: 'StructureDefinition',
          customMessage:
            `The discriminator path '${discPath}' does not appear to be valid ` +
            `for the element that is being sliced '${element.path}'`,
          severityOverride: 'error',
        }));
      }
    }
  }
  return issues;
}

async function resolveElementChildren(
  element: ElementDefinition,
  baseSd: StructureDefinition | null,
  loadSd: (url: string) => Promise<StructureDefinition | null>,
): Promise<Map<string, string[]>> {
  const children = new Map<string, string[]>();
  const typeCodes = new Set<string>();
  const profileUrls = new Set<string>();
  collectTypesFromElement(element, typeCodes, profileUrls);

  if (baseSd) {
    collectDirectChildrenFromSd(baseSd, element.path, children);
    const baseMatch = findSnapshotElement(baseSd, element.path);
    if (baseMatch) {
      collectTypesFromElement(baseMatch, typeCodes, profileUrls);
    } else if (children.size === 0 && typeCodes.size === 0) {
      for (const code of await walkNestedPathTypes(baseSd, element.path, loadSd)) typeCodes.add(code);
    }
  }

  await collectTypeChildren(typeCodes, loadSd, children);
  for (const profileUrl of profileUrls) {
    const profileSd = await loadSd(profileUrl);
    if (profileSd && typeof profileSd.type === 'string') {
      collectDirectChildrenFromSd(profileSd, profileSd.type, children);
    }
  }
  return children;
}

async function isDiscriminatorPathValid(
  discPath: string,
  slicedElementPath: string,
  initialChildren: Map<string, string[]>,
  baseSd: StructureDefinition | null,
  loadSd: (url: string) => Promise<StructureDefinition | null>,
): Promise<boolean> {
  if (discPath === '$this') return true;
  const steps = splitSimplePathSteps(discPath);
  if (!steps) return true;

  let currentChildren = initialChildren;
  let currentPath = slicedElementPath;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step === '$this' || step === 'resolve()') return true;
    const ofTypeMatch = step.match(/^ofType\(([A-Za-z0-9_]+)\)$/);
    if (ofTypeMatch) {
      const next = await loadTypeChildrenMap(ofTypeMatch[1], loadSd);
      if (next.size === 0) return true;
      currentChildren = next;
      currentPath = '';
      continue;
    }
    if (step.startsWith('extension(')) {
      if (!currentChildren.has('extension')) return false;
      const next = await loadTypeChildrenMap('Extension', loadSd);
      if (next.size === 0) return true;
      currentChildren = next;
      currentPath = '';
      continue;
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(step)) return true;

    const matched = matchChildInSchema(step, currentChildren);
    if (!matched) return false;
    if (i === steps.length - 1) return true;

    const nextChildren = new Map<string, string[]>();
    const nextPath = currentPath ? `${currentPath}.${matched.key}` : '';
    if (baseSd && nextPath) collectDirectChildrenFromSd(baseSd, nextPath, nextChildren);
    await collectTypeChildren(matched.types, loadSd, nextChildren);
    if (nextChildren.size === 0) return true;
    currentChildren = nextChildren;
    currentPath = nextPath;
  }
  return true;
}

async function loadTypeChildrenMap(
  typeCode: string,
  loadSd: (url: string) => Promise<StructureDefinition | null>,
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const typeSd = await loadSd(typeCode.includes('://') ? typeCode : `${FHIR_SD_PREFIX}${typeCode}`);
  if (typeSd) collectDirectChildrenFromSd(typeSd, typeSd.type || typeCode, out);
  return out;
}

async function collectTypeChildren(
  typeCodes: Iterable<string>,
  loadSd: (url: string) => Promise<StructureDefinition | null>,
  out: Map<string, string[]>,
): Promise<void> {
  for (const code of typeCodes) {
    if (code === 'BackboneElement' || code === 'Element') continue;
    const typeSd = await loadSd(code.includes('://') ? code : `${FHIR_SD_PREFIX}${code}`);
    if (typeSd) collectDirectChildrenFromSd(typeSd, typeSd.type || code, out);
  }
}

function matchChildInSchema(step: string, children: Map<string, string[]>): { key: string; types: string[] } | null {
  if (children.has(step)) return { key: step, types: children.get(step)! };
  if (children.has(`${step}[x]`)) return { key: `${step}[x]`, types: children.get(`${step}[x]`)! };
  for (const [key, types] of children.entries()) {
    if (!key.endsWith('[x]')) continue;
    const prefix = key.slice(0, -3);
    if (step.length > prefix.length && step.startsWith(prefix)) {
      const nextChar = step[prefix.length];
      if (nextChar >= 'A' && nextChar <= 'Z') return { key, types: [step.slice(prefix.length), ...types] };
    }
  }
  return null;
}

async function walkNestedPathTypes(
  baseSd: StructureDefinition,
  targetPath: string,
  loadSd: (url: string) => Promise<StructureDefinition | null>,
): Promise<string[]> {
  const parts = targetPath.split('.');
  for (let split = parts.length - 1; split >= 1; split--) {
    const baseEl = findSnapshotElement(baseSd, parts.slice(0, split).join('.'));
    if (!baseEl) continue;
    const currentTypes = new Set<string>();
    collectTypesFromElement(baseEl, currentTypes, new Set());
    let activeTypes = Array.from(currentTypes);
    for (let segIdx = split; segIdx < parts.length && activeTypes.length > 0; segIdx++) {
      const nextTypes = new Set<string>();
      for (const typeCode of activeTypes) {
        const match = matchChildInSchema(parts[segIdx], await loadTypeChildrenMap(typeCode, loadSd));
        if (match) match.types.forEach(t => nextTypes.add(t));
      }
      activeTypes = Array.from(nextTypes);
    }
    if (activeTypes.length > 0) return activeTypes;
  }
  return [];
}

function collectDirectChildrenFromSd(sd: StructureDefinition, parentPath: string, out: Map<string, string[]>): void {
  const elements = [
    ...(Array.isArray(sd.snapshot?.element) ? sd.snapshot.element : []),
    ...(Array.isArray(sd.differential?.element) ? sd.differential.element : []),
  ];
  const prefix = `${parentPath}.`;
  for (const el of elements) {
    if (!isRecord(el) || typeof el.path !== 'string' || !el.path.startsWith(prefix)) continue;
    const remainder = el.path.slice(prefix.length);
    if (!remainder || remainder.includes('.')) continue;
    const types = out.get(remainder) ?? [];
    if (Array.isArray(el.type)) {
      for (const t of el.type) {
        if (isRecord(t) && typeof t.code === 'string' && !types.includes(t.code)) types.push(t.code);
      }
    }
    out.set(remainder, types);
  }
}

function findSnapshotElement(sd: StructureDefinition, targetPath: string): ElementDefinition | undefined {
  return Array.isArray(sd.snapshot?.element) ? sd.snapshot.element.find(el => isRecord(el) && el.path === targetPath) : undefined;
}

function collectTypesFromElement(element: ElementDefinition, typeCodes: Set<string>, profileUrls: Set<string>): void {
  if (!Array.isArray(element.type)) return;
  for (const t of element.type) {
    if (!isRecord(t)) continue;
    if (typeof t.code === 'string' && t.code) typeCodes.add(t.code);
    if (Array.isArray(t.profile)) for (const p of t.profile) if (typeof p === 'string' && p) profileUrls.add(p);
  }
}

function splitSimplePathSteps(path: string): string[] | null {
  const steps: string[] = [];
  let current = '';
  let depth = 0;
  for (const ch of path) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    if (depth < 0) return null;
    if (ch === '.' && depth === 0) {
      if (!current) return null;
      steps.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (depth !== 0 || !current) return null;
  steps.push(current);
  return steps;
}

function getSlicingRootId(element: ElementDefinition): string | null {
  const id = typeof element.id === 'string' ? element.id : '';
  const lastDot = id.lastIndexOf('.');
  const lastSegment = lastDot >= 0 ? id.slice(lastDot + 1) : id;
  const colonIdx = lastSegment.indexOf(':');
  if (colonIdx > 0) return lastDot >= 0 ? `${id.slice(0, lastDot + 1)}${lastSegment.slice(0, colonIdx)}` : lastSegment.slice(0, colonIdx);
  return typeof element.sliceName === 'string' && element.sliceName ? element.path : null;
}

function areSlicingsEquivalent(a: SlicingDef, b: SlicingDef): boolean {
  if ((a.ordered ?? null) !== (b.ordered ?? null) || (a.rules ?? '') !== (b.rules ?? '')) return false;
  const discA = (a.discriminator ?? []).map(d => `${d.type ?? ''}=${d.path ?? ''}`).join(',');
  const discB = (b.discriminator ?? []).map(d => `${d.type ?? ''}=${d.path ?? ''}`).join(',');
  return discA === discB;
}

function formatSlicing(slicing: SlicingDef): string {
  const ordered = slicing.ordered === true ? 'ordered' : slicing.ordered === false ? 'unordered' : '??';
  const discs = (slicing.discriminator ?? []).filter(isRecord).map(d => `${d.type ?? '?'}=${d.path ?? '?'}`).join(', ');
  return `${ordered}/${slicing.rules || '??'} [${discs}]`;
}

function getDifferentialElements(sd: StructureDefinition): ElementDefinition[] {
  return isRecord(sd.differential) && Array.isArray(sd.differential.element)
    ? sd.differential.element.filter(isRecord) as ElementDefinition[] : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
