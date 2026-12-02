import { findConcreteChoiceProperty } from '../core/fhir-choice-property.js';
import { isRecord } from '../core/fhir-resource.js';
import { validateNarrativeDiv } from './narrative-xhtml-rules.js';
import { hasNonWhitespaceNarrativeContent, isNarrativeXhtmlWellformed } from './narrative-xhtml-scanner.js';

const PRIMITIVE_CHOICE_TYPES = new Set([
  'base64Binary', 'boolean', 'canonical', 'code', 'date', 'dateTime', 'decimal',
  'id', 'instant', 'integer', 'integer64', 'markdown', 'oid', 'positiveInt',
  'string', 'time', 'unsignedInt', 'uri', 'url', 'uuid', 'xhtml',
]);

export interface PathSegmentSpec {
  name: string;
  isChoice: boolean;
  choicePrefix?: string;
  allowedTypes?: string[];
}

export interface ConstraintTarget {
  value: unknown;
  path: string;
  /** Concrete FHIR base type/path when traversal crossed a `[x]` choice segment. */
  resolvedBase?: string;
}

/**
 * NarrativeValidator already validates top-level `<ResourceType>.text` and
 * `Composition.section[*].text` (emitting txt-1 / txt-2 with XHTML details).
 * Skip txt-1 / txt-2 on those paths to avoid double-reporting, while still
 * evaluating other nested Narratives (e.g. R5 EvidenceReport.section.text).
 */
export function isOwnedByNarrativeValidator(constraintKey: string, basePath: string): boolean {
  if (constraintKey !== 'txt-1' && constraintKey !== 'txt-2') return false;
  return /^[A-Z][A-Za-z0-9]*\.text$/.test(basePath)
    || /^Composition(?:\.section(?:\[\d+\])?)+\.text$/.test(basePath);
}

export function isNarrativeDivHtmlCheckViolated(constraintKey: string, value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (constraintKey === 'txt-2') {
    return isNarrativeXhtmlWellformed(value) && !hasNonWhitespaceNarrativeContent(value);
  }
  const issues = validateNarrativeDiv(value, 'Narrative', 'Narrative');
  if (constraintKey === 'txt-1') {
    return issues.some(issue => issue.severity === 'error' && issue.code !== 'narrative-txt2-violation');
  }
  return issues.some(issue => issue.severity === 'error');
}

export function buildPathSegmentSpecs(
  rootPath: string,
  rawSegments: string[],
  choiceTypesByPath: Map<string, string[]>,
): PathSegmentSpec[] {
  const specs: PathSegmentSpec[] = [];
  let currentPath = rootPath;
  for (const segment of rawSegments) {
    currentPath = `${currentPath}.${segment}`;
    if (segment.endsWith('[x]')) {
      specs.push({
        name: segment,
        isChoice: true,
        choicePrefix: segment.slice(0, -3),
        allowedTypes: choiceTypesByPath.get(currentPath),
      });
    } else {
      specs.push({ name: segment, isChoice: false });
    }
  }
  return specs;
}

function resolveConcreteChoice(
  record: Record<string, unknown>,
  choicePrefix: string,
  allowedTypes?: string[],
): { concreteKey: string; typeName: string } | null {
  if (allowedTypes && allowedTypes.length > 0) {
    for (const typeCode of allowedTypes) {
      const candidateKey = `${choicePrefix}${typeCode.charAt(0).toUpperCase()}${typeCode.slice(1)}`;
      if (candidateKey in record && record[candidateKey] !== undefined && record[candidateKey] !== null) {
        return { concreteKey: candidateKey, typeName: typeCode };
      }
    }
  }
  const concreteKey = findConcreteChoiceProperty(record, choicePrefix);
  if (!concreteKey) return null;
  const suffix = concreteKey.slice(choicePrefix.length);
  if (!suffix) return null;
  const lowerFirst = `${suffix.charAt(0).toLowerCase()}${suffix.slice(1)}`;
  const typeName = PRIMITIVE_CHOICE_TYPES.has(lowerFirst) ? lowerFirst : suffix;
  return { concreteKey, typeName };
}

export function resolveConstraintTargets(
  value: Record<string, unknown>,
  basePath: string,
  segments: PathSegmentSpec[],
): ConstraintTarget[] {
  let targets: ConstraintTarget[] = [{ value, path: basePath }];
  for (const segment of segments) {
    const next: ConstraintTarget[] = [];
    for (const target of targets) {
      if (!isRecord(target.value)) continue;
      let propertyKey: string;
      let nextBase: string | undefined;
      if (segment.isChoice) {
        const resolved = resolveConcreteChoice(target.value, segment.choicePrefix!, segment.allowedTypes);
        if (!resolved) continue;
        propertyKey = resolved.concreteKey;
        nextBase = resolved.typeName;
      } else {
        propertyKey = segment.name;
        nextBase = target.resolvedBase ? `${target.resolvedBase}.${segment.name}` : undefined;
      }

      const child = target.value[propertyKey];
      if (child === undefined || child === null) continue;
      if (Array.isArray(child)) {
        child.forEach((item, index) => {
          if (item !== undefined && item !== null) {
            next.push({
              value: item,
              path: `${target.path}.${propertyKey}[${index}]`,
              resolvedBase: nextBase,
            });
          }
        });
      } else {
        next.push({
          value: child,
          path: `${target.path}.${propertyKey}`,
          resolvedBase: nextBase,
        });
      }
    }
    targets = next;
    if (targets.length === 0) break;
  }
  return targets;
}
