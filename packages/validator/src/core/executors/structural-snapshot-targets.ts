import { getValidationTargets } from '../../business-rules/index.js';
import type { ElementDefinition } from '../structure-definition-types.js';
import type { StructuralPlainElementMeta } from '../compiled-profile-plan.js';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { getDirectValue, isValueEmpty } from './structural-executor-helpers.js';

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
