import type { ValidationIssue } from '@records-fhir/validation-types';
import { getValidationTargets } from '../../business-rules/index.js';
import type { StructuralPlainElementMeta } from '../compiled-profile-plan.js';
import { resolveFhirSegmentValue } from '../fhir-primitive-sidecar.js';
import type { ElementDefinition } from '../structure-definition-types.js';
import { getResourceRawFormat } from '../../input/fhir-xml-node-converter.js';
import { createValidationIssue } from '../../issues/index.js';
import { findIllegalXmlCharacters, formatIllegalXmlCharacterMessage, isWhitespaceOnlyString } from '../../validators/primitive-string-format-validator.js';

type ObjectRecord = Record<string, unknown>;

export function validateNoEmptyArrays(resource: unknown, resourceType: string): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  findEmptyArrays(resource, resourceType, issues, new WeakSet());
  return issues;
}

/**
 * FHIR JSON prohibits `null` property values and `null` array entries except
 * as positional placeholders paired with a non-null counterpart in a primitive
 * / `_primitive` sidecar array pair.
 */
export function validateNoNullValues(resource: unknown, resourceType: string): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const visited = new WeakSet<object>();
  const walk = (node: unknown, path: string): void => {
    if (!isObjectRecord(node) || visited.has(node)) return;
    visited.add(node);
    for (const [key, value] of Object.entries(node)) {
      const childPath = `${path}.${key}`;
      if (value === null) {
        issues.push(createValidationIssue({
          code: 'structural-empty-value',
          path: childPath,
          resourceType,
          customMessage: `Property '${key}' cannot be null in FHIR JSON — omit the property instead`,
          severityOverride: 'error',
        }));
        continue;
      }
      if (Array.isArray(value)) {
        const isSidecar = key.startsWith('_');
        const counterpart = isSidecar ? node[key.slice(1)] : node[`_${key}`];
        const counterpartArray = Array.isArray(counterpart) ? counterpart : null;
        for (let i = 0; i < value.length; i++) {
          const item = value[i];
          if (item === null) {
            const paired = counterpartArray !== null && i < counterpartArray.length && counterpartArray[i] !== null && counterpartArray[i] !== undefined;
            // Sidecar entries past the value array are already reported by
            // validatePrimitiveSidecarArrayAlignment (fhir-test-cases: patient-hs-1).
            const excessSidecarEntry = isSidecar && counterpartArray !== null && i >= counterpartArray.length;
            if (!paired && !excessSidecarEntry) {
              issues.push(createValidationIssue({
                code: 'structural-empty-value',
                path: `${childPath}[${i}]`,
                resourceType,
                customMessage: `Array element at '${childPath}[${i}]' cannot be null in FHIR JSON`,
                severityOverride: 'error',
              }));
            }
          } else if (typeof item === 'object') {
            walk(item, `${childPath}[${i}]`);
          }
        }
      } else if (typeof value === 'object') {
        walk(value, childPath);
      }
    }
  };
  walk(resource, resourceType);
  return issues;
}

export function validateWhitespaceOnlyPrimitives(resource: unknown, resourceType: string): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const isXml = isObjectRecord(resource) && getResourceRawFormat(resource) === 'xml';
  walkStringPrimitives(resource, resourceType, (value, path) => {
    if (!isWhitespaceOnlyString(value)) return;
    // Standard XML whitespace (` `, `\t`, `\r`, `\n`) is informational on JSON
    // (R4 ws-json, R5 primitive-good-ws-json), warning on XML (R4 ws-xml);
    // exotic Unicode / control whitespace remains a warning (R5 params-ws).
    const isSimpleAsciiWhitespace = /^[ \t\r\n]+$/.test(value);
    const severity = isSimpleAsciiWhitespace && !isXml ? 'information' : 'warning';
    issues.push(whitespaceIssue(path, resourceType, severity, isSimpleAsciiWhitespace, isXml));
  });
  return issues;
}

/**
 * A primitive written as "" has no value, which only extensions in its
 * sidecar can make up for; the reference validator reports it as
 * "value cannot be empty" besides ele-1.
 */
export function validateEmptyPrimitives(resource: unknown, resourceType: string): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const visited = new WeakSet<object>();
  const walk = (node: unknown, path: string): void => {
    if (!isObjectRecord(node) || visited.has(node)) return;
    visited.add(node);
    for (const [key, value] of Object.entries(node)) {
      if (key.startsWith('_') || key === 'div') continue;
      const childPath = `${path}.${key}`;
      const sidecars = [node[`_${key}`]].flat();
      if (value === '' && !carriesExtensions(sidecars[0])) issues.push(emptyValueIssue(childPath, resourceType));
      if (!Array.isArray(value)) {
        walk(value, childPath);
        continue;
      }
      value.forEach((item, index) => {
        if (item === '' && !carriesExtensions(sidecars[index])) issues.push(emptyValueIssue(`${childPath}[${index}]`, resourceType));
        walk(item, `${childPath}[${index}]`);
      });
    }
  };
  walk(resource, resourceType);
  return issues;
}

function carriesExtensions(sidecar: unknown): boolean {
  return isObjectRecord(sidecar) && Array.isArray(sidecar.extension) && sidecar.extension.length > 0;
}

function emptyValueIssue(path: string, resourceType: string): ValidationIssue {
  return createValidationIssue({
    code: 'structural-empty-value',
    path,
    resourceType,
    customMessage: 'value cannot be empty',
    severityOverride: 'error',
  });
}

export function validateIllegalXmlCharacterPrimitives(
  resource: unknown,
  resourceType: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  walkStringPrimitives(resource, resourceType, (value, path) => {
    const hexes = findIllegalXmlCharacters(value);
    if (hexes.length === 0) return;
    issues.push(createValidationIssue({
      code: 'string-illegal-xml-chars',
      path,
      resourceType,
      customMessage: formatIllegalXmlCharacterMessage(hexes),
      severityOverride: 'warning',
      details: { illegalCharacterHexValues: hexes },
    }));
  });
  return issues;
}

function walkStringPrimitives(
  resource: unknown,
  resourceType: string,
  onString: (value: string, path: string) => void,
): void {
  const visited = new WeakSet<object>();
  const walk = (obj: unknown, path: string) => {
    if (typeof obj !== 'object' || obj === null || visited.has(obj)) return;
    visited.add(obj);
    for (const [key, value] of Object.entries(obj)) {
      if (key === 'resourceType' || key === 'div' || key.startsWith('_')) continue;
      const childPath = path ? `${path}.${key}` : key;
      if (typeof value === 'string' && value.length > 0) {
        onString(value, childPath);
      } else if (Array.isArray(value)) {
        value.forEach((item, index) => {
          if (typeof item === 'string' && item.length > 0) {
            onString(item, `${childPath}[${index}]`);
          } else if (item && typeof item === 'object') {
            walk(item, `${childPath}[${index}]`);
          }
        });
      } else if (typeof value === 'object') {
        walk(value, childPath);
      }
    }
  };
  walk(resource, resourceType);
}

export function validateOrphanPrimitiveSidecars(resource: unknown, resourceType: string): ValidationIssue[] {
  if (!isObjectRecord(resource)) return [];
  const issues: ValidationIssue[] = [];
  for (const key of Object.keys(resource)) {
    if (!key.startsWith('_') || key.length < 2) continue;
    const primitiveKey = key.slice(1);
    if (Object.hasOwn(resource, primitiveKey)) continue;
    // FHIR JSON allows a primitive with no value to be represented by the
    // `_element` sidecar alone as long as it carries an id or extensions —
    // any extension, not just data-absent-reason (e.g. US Core's
    // questionnaire-uri extension on a QuestionnaireResponse without a
    // resolvable canonical). Only a sidecar with nothing to represent is broken.
    if (sidecarCarriesContent(resource[key])) continue;
    issues.push(createValidationIssue({
      code: 'structural-orphan-primitive-extension',
      path: `${resourceType}.${primitiveKey}`,
      resourceType,
      customMessage:
        `The property '${primitiveKey}' is invalid: primitive-extension sidecar '${key}' is present without a matching '${primitiveKey}' value. ` +
        'Sidecar-only form is valid only when it carries an id or at least one extension.',
      severityOverride: 'error',
      details: { orphanKey: key, expectedKey: primitiveKey },
    }));
  }
  return issues;
}

function sidecarCarriesContent(sidecar: unknown): boolean {
  if (Array.isArray(sidecar)) return sidecar.some(entry => sidecarCarriesContent(entry));
  if (!isObjectRecord(sidecar)) return false;
  if (typeof sidecar.id === 'string' && sidecar.id.length > 0) return true;
  return Array.isArray(sidecar.extension) && sidecar.extension.length > 0;
}

export function validatePrimitiveSidecarArrayAlignment(resource: unknown, resourceType: string): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const visited = new WeakSet<object>();
  const walk = (node: unknown, path: string): void => {
    if (!isObjectRecord(node) || visited.has(node)) return;
    visited.add(node);
    for (const [key, sidecar] of Object.entries(node)) {
      if (!key.startsWith('_') || !Array.isArray(sidecar)) continue;
      const primitiveKey = key.slice(1);
      const values = Object.hasOwn(node, primitiveKey) ? node[primitiveKey] : undefined;
      if (!Array.isArray(values) || sidecar.length <= values.length) continue;
      issues.push(createValidationIssue({
        code: 'structural-primitive-array-alignment',
        path: `${path}.${primitiveKey}`,
        resourceType,
        customMessage: `The primitive extension array '${key}' has entries beyond the '${primitiveKey}' value array`,
        severityOverride: 'error',
      }));
    }
    for (const [key, value] of Object.entries(node)) {
      if (key.startsWith('_')) continue;
      const childPath = `${path}.${key}`;
      if (Array.isArray(value)) {
        value.forEach((item, index) => {
          if (item && typeof item === 'object') walk(item, `${childPath}[${index}]`);
        });
      } else if (value && typeof value === 'object') {
        walk(value, childPath);
      }
    }
  };
  walk(resource, resourceType);
  return issues;
}

function whitespaceIssue(
  path: string,
  resourceType: string,
  severity: 'warning' | 'information' = 'warning',
  isSimpleAsciiWhitespace = false,
  isXml = false,
): ValidationIssue {
  return createValidationIssue({
    code: 'string-whitespace-only',
    path,
    resourceType,
    customMessage: isSimpleAsciiWhitespace
      ? `This value contains only whitespace. Handling whitespace is tricky ${isXml ? 'in XML/RDF' : 'if this resource is represented in XML/RDF'} due to schema rules about whitespace, so this is not an error, but it is not recommended if it can be avoided`
      : 'Primitive types should not only be whitespace',
    severityOverride: severity,
  });
}

function findEmptyArrays(
  obj: unknown,
  path: string,
  issues: ValidationIssue[],
  visited: WeakSet<object>,
): void {
  if (!isObjectRecord(obj) || visited.has(obj)) return;
  visited.add(obj);
  for (const key of Object.keys(obj)) {
    const value = obj[key];
    const currentPath = `${path}.${key}`;
    if (Array.isArray(value)) {
      if (value.length === 0) {
        // When both `foo: []` and its sidecar `_foo: []` are empty, report one
        // empty-array error on `foo` rather than doubling on `_foo`
        // (fhir-test-cases: json-empty-primitive-array-both).
        if (key.startsWith('_') && Array.isArray(obj[key.slice(1)]) && (obj[key.slice(1)] as unknown[]).length === 0) {
          continue;
        }
        const reportedPath = key.startsWith('_') && key.length > 1
          ? `${path}.${key.slice(1)}`
          : currentPath;
        issues.push(createValidationIssue({
          code: 'structural-empty-array',
          path: reportedPath,
          resourceType: path.split('.')[0],
          customMessage: 'Array cannot be empty - omit the property instead',
          severityOverride: 'error',
        }));
      } else {
        value.forEach((item, index) => {
          if (!item || typeof item !== 'object' || Array.isArray(item)) return;
          if (Object.keys(item).length === 0) {
            issues.push(createValidationIssue({
              code: 'structural-empty-object',
              path: `${currentPath}[${index}]`,
              resourceType: path.split('.')[0],
              customMessage: 'Element must have some content',
              severityOverride: 'error',
            }));
          } else {
            findEmptyArrays(item, `${currentPath}[${index}]`, issues, visited);
          }
        });
      }
    } else if (value && typeof value === 'object') {
      findEmptyArrays(value, currentPath, issues, visited);
    }
  }
}

function isObjectRecord(value: unknown): value is ObjectRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ============================================================================
// Primitive Type Checking
// ============================================================================

/**
 * Set of all FHIR primitive types
 */
const PRIMITIVE_TYPES = new Set([
    'boolean', 'integer', 'string', 'decimal', 'uri', 'url', 'canonical',
    'base64Binary', 'instant', 'date', 'dateTime', 'time', 'code',
    'oid', 'id', 'markdown', 'unsignedInt', 'positiveInt',
    'uuid', 'xhtml', 'integer64'
]);

/**
 * Check if a type code represents a primitive type
 */
export function isPrimitiveType(typeCode: string): boolean {
    return PRIMITIVE_TYPES.has(typeCode);
}

// ============================================================================
// Value Access Utilities
// ============================================================================

/**
 * Get direct value from resource using simple path (for fallback checking)
 */
export function getDirectValue(resource: unknown, path: string): unknown {
    const parts = path.split('.');

    // Remove resource type prefix
    if (parts[0] === resolveFhirSegmentValue(resource, 'resourceType')) {
        parts.shift();
    }

    let current: unknown = resource;
    for (const part of parts) {
        if (current === undefined || current === null) {
            return undefined;
        }
        if (Array.isArray(current)) {
            const index = Number.parseInt(part, 10);
            if (Number.isInteger(index) && index >= 0 && index < current.length) {
                current = current[index];
                continue;
            }

            const values = current
                .map(item => resolveFhirSegmentValue(item, part))
                .filter(value => value !== undefined);
            current = values.length > 0 ? values : undefined;
            continue;
        }
        const value = resolveFhirSegmentValue(current, part);
        current = value;
        if (current === undefined) {
            return undefined;
        }
    }

    return current;
}

/**
 * Get nested value from object using dot notation
 * Handles simple property access (e.g., "system" from { system: "..." })
 */
export function getNestedValue(obj: unknown, path: string): unknown {
    if (!path || path === '.') {
        return obj;
    }

    // If path is empty after filtering, return the object
    const parts = path.split('.').filter(p => p.length > 0);
    if (parts.length === 0) {
        return obj;
    }

    let current: unknown = obj;

    for (const part of parts) {
        // If current is null/undefined, we can't continue
        if (current === null || current === undefined) {
            return undefined;
        }

        // If current is not an object (and not an array), we can't access properties
        // But allow arrays to be accessed by index if part is a number
        if (typeof current !== 'object') {
            return undefined;
        }

        // Handle array access if part is a numeric index
        if (Array.isArray(current)) {
            const index = parseInt(part, 10);
            if (!isNaN(index) && index >= 0 && index < current.length) {
                current = current[index];
            } else {
                // Not a valid array index, try as property name
                // This handles cases where we might have an array but are looking for a property
                return undefined;
            }
        } else {
            // Regular object property access
            const value = resolveFhirSegmentValue(current, part);
            current = value;
        }

        // If we got undefined at any step, return undefined
        if (current === undefined) {
            return undefined;
        }
    }

    return current;
}

// ============================================================================
// Value Checking Utilities
// ============================================================================

/**
 * Check if a value is empty (missing or has no meaningful content)
 */
export function isValueEmpty(value: unknown): boolean {
    // Undefined or null is empty
    if (value === undefined || value === null) {
        return true;
    }

    // Empty array is empty
    if (Array.isArray(value)) {
        return value.length === 0;
    }

    // Empty object is empty (but objects with keys are not empty)
    if (typeof value === 'object') {
        // Check if it's a plain object (not Date, etc.)
        if (value.constructor === Object) {
            return Object.keys(value).length === 0;
        }
        // Non-plain objects (Date, etc.) are not empty if they exist
        return false;
    }

    // Primitives (string, number, boolean) are not empty if they exist
    // Empty string is considered empty
    if (typeof value === 'string') {
        return value.trim().length === 0;
    }

    // Numbers and booleans are never empty if they exist
    return false;
}

// ============================================================================
// Element Definition Utilities
// ============================================================================

/**
 * Merge profile-specific element constraints into base element definition
 * Profile constraints override base constraints (e.g., stricter cardinality)
 */
export function mergeElementConstraints(
    baseElement: ElementDefinition,
    profileElement: ElementDefinition
): ElementDefinition {
    const merged = { ...baseElement };

    // Profile can tighten cardinality (increase min, decrease max)
    if (profileElement.min !== undefined) {
        merged.min = Math.max(baseElement.min || 0, profileElement.min);
    }

    if (profileElement.max !== undefined) {
        // Restrict max cardinality
        const baseMax = baseElement.max === '*' ? 999999 : parseInt(baseElement.max || '1', 10);
        const profileMax = profileElement.max === '*' ? 999999 : parseInt(profileElement.max, 10);
        merged.max = Math.min(baseMax, profileMax).toString();
        if (merged.max === '999999') merged.max = '*';
    }

    // Profile can restrict types
    if (profileElement.type && profileElement.type.length > 0) {
        merged.type = profileElement.type;
    }

    // Profile can add constraints
    if (profileElement.constraint) {
        merged.constraint = [
            ...(baseElement.constraint || []),
            ...profileElement.constraint
        ];
    }

    // Profile can add mustSupport
    if (profileElement.mustSupport !== undefined) {
        merged.mustSupport = profileElement.mustSupport;
    }

    if (profileElement.binding !== undefined) {
        merged.binding = { ...baseElement.binding, ...profileElement.binding };
    }

    return merged;
}

const PLAIN_FHIR_PATH = /^[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z][A-Za-z0-9]*)+$/;

/** Plain named snapshot paths whose parent or optional value is absent from the instance need no target walk. */
export function shouldSkipAbsentPlainElement(
  elementDef: ElementDefinition,
  resourceType: string,
  present: ReadonlySet<string>,
  meta?: StructuralPlainElementMeta,
): boolean {
  if (meta) {
    if (meta.rootType !== resourceType) return false;
    if (meta.parentPath !== resourceType && !present.has(meta.parentPath)) return true;
    return meta.isOptionalPlain && !present.has(elementDef.path);
  }
  const path = elementDef.path;
  if (!path.startsWith(`${resourceType}.`) || !PLAIN_FHIR_PATH.test(path)) return false;
  const parent = path.slice(0, path.lastIndexOf('.'));
  if (parent !== resourceType && !present.has(parent)) return true;
  return (elementDef.min ?? 0) === 0
    && !elementDef.mustSupport
    && (elementDef.max === undefined || elementDef.max === '*' || /^\d+$/.test(elementDef.max))
    && !present.has(path);
}

type FhirResource = Record<string, unknown>;
type ValidationTarget = ReturnType<typeof getValidationTargets>[number];
type ValueAtPath = (resource: FhirResource, path: string) => unknown;

export function groupTargetsByContext(
  validationTargets: ValidationTarget[],
): Map<string, ValidationTarget[]> {
  const targetsByContext = new Map<string, ValidationTarget[]>();
  for (const target of validationTargets) {
    const key = target.contextPath || '';
    const group = targetsByContext.get(key) || [];
    group.push(target);
    targetsByContext.set(key, group);
  }
  return targetsByContext;
}

export function retargetIssuePath(
  issue: ValidationIssue,
  sourcePath: string,
  targetPath: string,
): ValidationIssue {
  const replacePath = (value: unknown): unknown => (
    typeof value === 'string' ? value.split(sourcePath).join(targetPath) : value
  );
  const details = issue.details && typeof issue.details === 'object'
    ? Object.fromEntries(
      Object.entries(issue.details).map(([key, value]) => [key, replacePath(value)]),
    )
    : issue.details;
  return {
    ...issue,
    path: targetPath,
    message: replacePath(issue.message) as string,
    humanReadable: replacePath(issue.humanReadable) as string | undefined,
    details,
  };
}

export function elementActuallyExists(
  resource: FhirResource,
  path: string,
  getValueAtPath: ValueAtPath,
): boolean {
  const validationTargets = getValidationTargets(resource, path);
  if (validationTargets.some(target => !isValueEmpty(target.value))) return true;

  const directValue = getDirectValue(resource, path);
  if (!isValueEmpty(directValue)) return true;

  try {
    return !isValueEmpty(getValueAtPath(resource, path));
  } catch {
    return false;
  }
}
