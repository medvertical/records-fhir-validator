import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import type { ElementDefinition } from '../core/structure-definition-types.js';

export const REGEX_EXTENSION_URL = 'http://hl7.org/fhir/StructureDefinition/regex';

interface WalkNode {
  value: unknown;
  sidecar?: Record<string, unknown>;
  relPath: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function extractRegexConstraint(elementDef: ElementDefinition): string | undefined {
  const extensions = Array.isArray(elementDef.extension) ? elementDef.extension : [];
  for (const ext of extensions) {
    if (!isRecord(ext) || ext.url !== REGEX_EXTENSION_URL) continue;
    if (typeof ext.valueString === 'string' && ext.valueString.length > 0) {
      return ext.valueString;
    }
  }
  return undefined;
}

export function validateElementStringRegex(
  value: string,
  regex: string,
  path: string,
  resourceType: string,
  profileUrl?: string,
): ValidationIssue | null {
  let compiled: RegExp;
  try {
    compiled = new RegExp(`^(?:${regex})$`, 'u');
  } catch {
    try {
      compiled = new RegExp(`^(?:${regex})$`);
    } catch {
      return null;
    }
  }
  if (compiled.test(value)) return null;
  return createValidationIssue({
    code: 'profile-regex-mismatch',
    path,
    resourceType,
    profile: profileUrl,
    customMessage: `Element value '${value}' does not meet regex '${regex}'`,
    severityOverride: 'error',
  });
}

export function validateElementStringMaxLength(
  value: string,
  maxLength: number,
  path: string,
  resourceType: string,
  profileUrl?: string,
): ValidationIssue | null {
  if (value.length <= maxLength) return null;
  return createValidationIssue({
    code: 'profile-max-length',
    path,
    resourceType,
    profile: profileUrl,
    customMessage: `value is longer than permitted maximum length of ${maxLength}`,
    severityOverride: 'error',
  });
}

function appendRel(base: string, seg: string): string {
  return base ? `${base}.${seg}` : seg;
}

function resolveExtensionSliceUrl(
  defIdPrefix: string,
  sliceName: string,
  elements: readonly ElementDefinition[],
): string {
  const sliceElem = elements.find((e) => e.id === defIdPrefix);
  if (sliceElem && Array.isArray(sliceElem.type)) {
    for (const typeSpec of sliceElem.type) {
      if (typeSpec?.code === 'Extension' && Array.isArray(typeSpec.profile) && typeof typeSpec.profile[0] === 'string' && typeSpec.profile[0]) {
        return typeSpec.profile[0];
      }
    }
  }
  const urlElem = elements.find((e) => e.id === `${defIdPrefix}.url`);
  const fixedUrl = urlElem?.fixedUri ?? urlElem?.fixedString;
  if (typeof fixedUrl === 'string' && fixedUrl.length > 0) {
    return fixedUrl;
  }
  return sliceName;
}

function stepNamedProperty(node: WalkNode, prop: string): WalkNode[] {
  if (!isRecord(node.value)) return [];
  const childVal = node.value[prop];
  if (childVal === undefined || childVal === null) return [];
  const rawSidecar = node.value[`_${prop}`];

  if (Array.isArray(childVal)) {
    const sidecarArr = Array.isArray(rawSidecar) ? rawSidecar : [];
    const next: WalkNode[] = [];
    for (let i = 0; i < childVal.length; i++) {
      const item = childVal[i];
      if (item === undefined || item === null) continue;
      next.push({
        value: item,
        sidecar: isRecord(sidecarArr[i]) ? sidecarArr[i] : undefined,
        relPath: appendRel(node.relPath, `${prop}[${i}]`),
      });
    }
    return next;
  }

  return [{
    value: childVal,
    sidecar: isRecord(rawSidecar) ? rawSidecar : undefined,
    relPath: appendRel(node.relPath, prop),
  }];
}

function stepSegment(
  nodes: WalkNode[],
  segment: string,
  defIdPrefix: string,
  elements: readonly ElementDefinition[],
): WalkNode[] {
  const colonIndex = segment.indexOf(':');
  const prop = colonIndex === -1 ? segment : segment.slice(0, colonIndex);
  const sliceName = colonIndex === -1 ? undefined : segment.slice(colonIndex + 1);

  if ((prop === 'extension' || prop === 'modifierExtension') && sliceName) {
    const expectedUrl = resolveExtensionSliceUrl(defIdPrefix, sliceName, elements);
    const next: WalkNode[] = [];
    for (const node of nodes) {
      const extArray = node.sidecar?.[prop] ?? (isRecord(node.value) ? node.value[prop] : undefined);
      if (!Array.isArray(extArray)) continue;
      for (let i = 0; i < extArray.length; i++) {
        const ext = extArray[i];
        if (isRecord(ext) && ext.url === expectedUrl) {
          next.push({ value: ext, relPath: appendRel(node.relPath, `${prop}[${i}]`) });
        }
      }
    }
    return next;
  }

  if (sliceName !== undefined) {
    const targetProp = prop.endsWith('[x]') && sliceName.startsWith(prop.slice(0, -3))
      ? sliceName
      : sliceName === prop
        ? prop
        : null;
    if (!targetProp) return [];
    return nodes.flatMap((node) => stepNamedProperty(node, targetProp));
  }

  if (prop.endsWith('[x]')) {
    const stem = prop.slice(0, -3);
    const next: WalkNode[] = [];
    for (const node of nodes) {
      if (!isRecord(node.value)) continue;
      for (const key of Object.keys(node.value)) {
        if (key.startsWith('_')) continue;
        if (key.startsWith(stem) && key.length > stem.length && /^[A-Z]/.test(key[stem.length])) {
          next.push(...stepNamedProperty(node, key));
        }
      }
    }
    return next;
  }

  return nodes.flatMap((node) => stepNamedProperty(node, prop));
}

function getSliceRelativeId(elementDef: ElementDefinition, slicePrefix: string): string | null {
  if (typeof elementDef.id === 'string' && elementDef.id.startsWith(`${slicePrefix}.`)) {
    return elementDef.id.slice(slicePrefix.length + 1);
  }
  if (typeof elementDef.path === 'string' && elementDef.path.startsWith(`${slicePrefix}.`)) {
    return elementDef.path.slice(slicePrefix.length + 1);
  }
  return null;
}

/**
 * Validates `maxLength` and `http://hl7.org/fhir/StructureDefinition/regex` constraints on
 * elements inside a slice, including primitive values with nested `_value` extension slices.
 */
export function validateSliceElementStringConstraints(
  element: unknown,
  slicePrefix: string,
  elementPath: string,
  elements: readonly ElementDefinition[],
  profileUrl?: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const seen = new Set<string>();
  const resourceType = elementPath.split('.')[0] || 'Unknown';

  for (const elementDef of elements) {
    const relId = getSliceRelativeId(elementDef, slicePrefix);
    if (!relId) continue;

    const regex = extractRegexConstraint(elementDef);
    const maxLength = typeof elementDef.maxLength === 'number' ? elementDef.maxLength : undefined;
    if (regex === undefined && maxLength === undefined) continue;

    let current: WalkNode[] = [{ value: element, relPath: '' }];
    let defPrefix = slicePrefix;
    for (const seg of relId.split('.')) {
      defPrefix = `${defPrefix}.${seg}`;
      current = stepSegment(current, seg, defPrefix, elements);
      if (current.length === 0) break;
    }

    for (const match of current) {
      if (typeof match.value !== 'string') continue;
      const fullPath = match.relPath ? `${elementPath}.${match.relPath}` : elementPath;
      if (regex !== undefined) {
        const regexIssue = validateElementStringRegex(match.value, regex, fullPath, resourceType, profileUrl);
        if (regexIssue) {
          const key = `${regexIssue.code}|${regexIssue.path}|${regexIssue.message}`;
          if (!seen.has(key)) { seen.add(key); issues.push(regexIssue); }
        }
      }
      if (maxLength !== undefined) {
        const maxLenIssue = validateElementStringMaxLength(match.value, maxLength, fullPath, resourceType, profileUrl);
        if (maxLenIssue) {
          const key = `${maxLenIssue.code}|${maxLenIssue.path}|${maxLenIssue.message}`;
          if (!seen.has(key)) { seen.add(key); issues.push(maxLenIssue); }
        }
      }
    }
  }

  return issues;
}
