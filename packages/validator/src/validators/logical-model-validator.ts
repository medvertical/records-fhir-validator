import type { ValidationIssue } from '@records-fhir/validation-types';
import type { ElementDefinition, ElementType, FhirVersionFamily, StructureDefinition } from '../core/structure-definition-types.js';
import { getResourceRawFormat } from '../input/fhir-xml-node-converter.js';
import { createValidationIssue } from '../issues/index.js';
import {
  isFhirPrimitiveType,
  validateLogicalBinding,
  validateLogicalFixedAndPattern,
  validateLogicalPrimitiveShadow,
  validateLogicalPrimitiveValue,
} from './logical-model-primitives.js';
import {
  evaluateLogicalConstraints,
  validateLogicalElementSlicing,
} from './logical-model-slicing-constraints.js';
import {
  ABSTRACT_LOGICAL_CONTAINER_TYPES,
  buildLogicalElementTree,
  extractSimpleTypeName,
  isLogicalModelStructureDefinition,
  isPlainObject,
  MAX_LOGICAL_MODEL_DEPTH,
  normalizeLogicalTypeCode,
  resolveLogicalModelElements,
  resolveLogicalModelRootIdentity,
  type LogicalElementNode,
  type LogicalElementTree,
  type LogicalModelRootIdentity,
  type LogicalModelValidationOptions,
  type LogicalModelValidationResult,
  type LogicalSliceNode,
} from './logical-model-types.js';
import { matchesComplexType } from './type-matching-helpers.js';

export {
  isLogicalModelStructureDefinition,
  MAX_LOGICAL_MODEL_DEPTH,
  resolveLogicalModelRootIdentity,
  type LogicalModelRootIdentity,
  type LogicalModelValidationOptions,
  type LogicalModelValidationResult,
};

interface WalkContext {
  rootInstance: Record<string, unknown>;
  rootType: string;
  profileUrl: string;
  fhirVersion: FhirVersionFamily;
  isXmlInput: boolean;
  maxDepth: number;
  options: LogicalModelValidationOptions;
  activeCycles: Set<string>;
  objectIdentityIds: WeakMap<object, number>;
  nextObjectId: number;
}

/**
 * Validate a JSON or XML-converted logical instance against a FHIR
 * `StructureDefinition` where `kind === 'logical'`.
 */
export async function validateLogicalModel(
  instance: unknown,
  structureDef: StructureDefinition,
  options: LogicalModelValidationOptions = {},
): Promise<LogicalModelValidationResult> {
  const profileUrl = options.profileUrl || structureDef.url;
  const identity = resolveLogicalModelRootIdentity(structureDef);
  const rootType = identity.rootPath;

  if (!isLogicalModelStructureDefinition(structureDef)) {
    const issue = createValidationIssue({
      code: 'logical-model-invalid-definition',
      path: rootType,
      resourceType: rootType,
      profile: profileUrl,
      aspectOverride: 'profile',
      severityOverride: 'error',
      customMessage: `StructureDefinition '${structureDef.url}' has kind '${structureDef.kind}', expected 'logical'`,
    });
    return { isValid: false, issues: [issue], rootType, profileUrl };
  }

  if (!isPlainObject(instance)) {
    const issue = createValidationIssue({
      code: 'logical-model-invalid-instance',
      path: rootType,
      resourceType: rootType,
      profile: profileUrl,
      aspectOverride: 'structural',
      severityOverride: 'error',
      customMessage: `Logical model instance for '${rootType}' must be a JSON object`,
    });
    return { isValid: false, issues: [issue], rootType, profileUrl };
  }

  const issues: ValidationIssue[] = [];
  const rawResourceType = instance.resourceType;
  if (rawResourceType !== undefined) {
    if (typeof rawResourceType !== 'string' || !identity.allowedRootNames.has(rawResourceType)) {
      issues.push(createValidationIssue({
        code: 'logical-model-root-type-mismatch',
        path: `${rootType}.resourceType`,
        resourceType: rootType,
        profile: profileUrl,
        aspectOverride: 'structural',
        severityOverride: 'error',
        customMessage: `Instance resourceType '${String(rawResourceType)}' does not match logical model '${identity.typeCanonical ?? identity.rootPath}'`,
        details: {
          actualResourceType: rawResourceType,
          expectedTypes: [...identity.allowedRootNames],
        },
      }));
    }
  }

  const elements = await resolveLogicalModelElements(structureDef, options);
  const tree = buildLogicalElementTree(elements, rootType);

  const walkContext: WalkContext = {
    rootInstance: instance,
    rootType,
    profileUrl,
    fhirVersion: options.fhirVersion ?? 'R4',
    isXmlInput: getResourceRawFormat(instance) === 'xml',
    maxDepth: Math.max(1, options.maxDepth ?? MAX_LOGICAL_MODEL_DEPTH),
    options,
    activeCycles: new Set<string>(),
    objectIdentityIds: new WeakMap<object, number>(),
    nextObjectId: 1,
  };

  await validateObjectAgainstNode(
    instance,
    tree.root,
    tree,
    structureDef,
    rootType,
    0,
    true,
    identity.canBeTarget,
    walkContext,
    issues,
  );

  const isValid = issues.every(issue => issue.severity !== 'error' && issue.severity !== 'fatal');
  return { isValid, issues, rootType, profileUrl };
}

export async function validateLogicalModelIssues(
  instance: unknown,
  structureDef: StructureDefinition,
  options: LogicalModelValidationOptions = {},
): Promise<ValidationIssue[]> {
  return (await validateLogicalModel(instance, structureDef, options)).issues;
}

export class LogicalModelValidator {
  async validate(
    instance: unknown,
    structureDef: StructureDefinition,
    options: LogicalModelValidationOptions = {},
  ): Promise<LogicalModelValidationResult> {
    return validateLogicalModel(instance, structureDef, options);
  }

  async validateIssues(
    instance: unknown,
    structureDef: StructureDefinition,
    options: LogicalModelValidationOptions = {},
  ): Promise<ValidationIssue[]> {
    return validateLogicalModelIssues(instance, structureDef, options);
  }
}

async function validateObjectAgainstNode(
  obj: Record<string, unknown>,
  rawNode: LogicalElementNode,
  tree: LogicalElementTree,
  currentSd: StructureDefinition,
  currentPath: string,
  depth: number,
  isRoot: boolean,
  canBeTarget: boolean,
  ctx: WalkContext,
  issues: ValidationIssue[],
): Promise<void> {
  if (depth > ctx.maxDepth) {
    issues.push(createValidationIssue({
      code: 'logical-model-max-depth',
      path: currentPath,
      resourceType: ctx.rootType,
      profile: ctx.profileUrl,
      aspectOverride: 'structural',
      severityOverride: 'warning',
      customMessage: `Logical model recursion depth exceeded maximum (${ctx.maxDepth}) at ${currentPath}`,
      details: { maxDepth: ctx.maxDepth },
    }));
    return;
  }

  const node = resolveContentReferenceNode(rawNode, tree);
  const cycleKey = `${currentSd.url}|${node.id}|${getObjectIdentity(obj, ctx)}`;
  if (ctx.activeCycles.has(cycleKey)) {
    return;
  }
  ctx.activeCycles.add(cycleKey);

  try {
    const childLookup = buildChildPropertyIndex(node, isRoot, canBeTarget);
    checkUnknownProperties(obj, childLookup, currentPath, ctx, issues);

    for (const childNode of node.children) {
      await validateChildElement(obj, childNode, tree, currentSd, currentPath, depth, ctx, issues);
    }

    issues.push(...evaluateLogicalConstraints(
      obj,
      ctx.rootInstance,
      node.element.constraint,
      currentPath,
      ctx.rootType,
      ctx.profileUrl,
      ctx.fhirVersion,
    ));
  } finally {
    ctx.activeCycles.delete(cycleKey);
  }
}

interface ChildPropertyIndex {
  allowedNames: Set<string>;
  primitiveNames: Set<string>;
  choiceGroups: Map<string, { node: LogicalElementNode; allowedConcreteNames: Set<string> }>;
}

function buildChildPropertyIndex(
  node: LogicalElementNode,
  isRoot: boolean,
  canBeTarget: boolean,
): ChildPropertyIndex {
  const allowedNames = new Set<string>();
  const primitiveNames = new Set<string>();
  const choiceGroups = new Map<string, { node: LogicalElementNode; allowedConcreteNames: Set<string> }>();

  if (isRoot) {
    allowedNames.add('resourceType');
    if (canBeTarget) {
      allowedNames.add('id');
      allowedNames.add('meta');
    }
  }

  for (const child of node.children) {
    if (child.isChoice && child.choiceBase) {
      const allowedConcreteNames = new Set<string>();
      for (const typeEntry of child.element.type ?? []) {
        const simple = extractSimpleTypeName(typeEntry.code);
        const concreteName = `${child.choiceBase}${capitalize(simple)}`;
        allowedConcreteNames.add(concreteName);
        allowedNames.add(concreteName);
        if (isFhirPrimitiveType(typeEntry.code)) {
          primitiveNames.add(concreteName);
        }
      }
      if (child.xmlName) allowedNames.add(child.xmlName);
      choiceGroups.set(child.choiceBase, { node: child, allowedConcreteNames });
      continue;
    }

    allowedNames.add(child.segment);
    if (child.xmlName) allowedNames.add(child.xmlName);
    if (child.element.type?.some(t => isFhirPrimitiveType(t.code))) {
      primitiveNames.add(child.segment);
      if (child.xmlName) primitiveNames.add(child.xmlName);
    }
  }

  return { allowedNames, primitiveNames, choiceGroups };
}

function checkUnknownProperties(
  obj: Record<string, unknown>,
  index: ChildPropertyIndex,
  currentPath: string,
  ctx: WalkContext,
  issues: ValidationIssue[],
): void {
  for (const key of Object.keys(obj)) {
    if (index.allowedNames.has(key)) continue;

    if (key.startsWith('_')) {
      const baseKey = key.slice(1);
      if (index.primitiveNames.has(baseKey)) {
        issues.push(...validateLogicalPrimitiveShadow(
          obj[key],
          `${currentPath}.${key}`,
          ctx.rootType,
          ctx.profileUrl,
        ));
        continue;
      }
    }

    const matchedChoiceBase = findInvalidChoiceProperty(key, index);
    if (matchedChoiceBase) {
      issues.push(createValidationIssue({
        code: 'logical-model-choice-invalid-type',
        path: `${currentPath}.${key}`,
        resourceType: ctx.rootType,
        profile: ctx.profileUrl,
        aspectOverride: 'structural',
        severityOverride: 'error',
        customMessage: `Property '${key}' uses a type not permitted for choice element '${matchedChoiceBase}[x]'`,
        details: {
          property: key,
          choiceBase: matchedChoiceBase,
          allowedProperties: [...(index.choiceGroups.get(matchedChoiceBase)?.allowedConcreteNames ?? [])],
        },
      }));
      continue;
    }

    issues.push(createValidationIssue({
      code: 'logical-model-unknown-element',
      path: `${currentPath}.${key}`,
      resourceType: ctx.rootType,
      profile: ctx.profileUrl,
      aspectOverride: 'structural',
      severityOverride: 'error',
      customMessage: `Unknown element '${key}' is not defined in logical model at '${currentPath}'`,
      details: { property: key },
    }));
  }
}

function findInvalidChoiceProperty(key: string, index: ChildPropertyIndex): string | undefined {
  for (const choiceBase of index.choiceGroups.keys()) {
    if (key.length > choiceBase.length && key.startsWith(choiceBase)) {
      const suffixFirstChar = key[choiceBase.length];
      if (suffixFirstChar >= 'A' && suffixFirstChar <= 'Z') {
        return choiceBase;
      }
    }
  }
  return undefined;
}

async function validateChildElement(
  parentObj: Record<string, unknown>,
  childNode: LogicalElementNode,
  tree: LogicalElementTree,
  currentSd: StructureDefinition,
  parentPath: string,
  depth: number,
  ctx: WalkContext,
  issues: ValidationIssue[],
): Promise<void> {
  if (childNode.isChoice && childNode.choiceBase) {
    await validateChoiceChildElement(parentObj, childNode, tree, currentSd, parentPath, depth, ctx, issues);
    return;
  }

  const hasPrimary = Object.prototype.hasOwnProperty.call(parentObj, childNode.segment);
  const useXmlAlias = !hasPrimary && Boolean(childNode.xmlName)
    && Object.prototype.hasOwnProperty.call(parentObj, childNode.xmlName!);
  const propName = useXmlAlias ? childNode.xmlName! : childNode.segment;
  const hasShadow = Object.prototype.hasOwnProperty.call(parentObj, `_${propName}`);
  const rawValue = Object.prototype.hasOwnProperty.call(parentObj, propName) ? parentObj[propName] : undefined;
  const childPath = `${parentPath}.${propName}`;

  const isRepeating = isElementRepeating(childNode.element);
  const { items, presentCount } = normalizeAndCheckCardinality(
    rawValue,
    hasShadow,
    childNode.element,
    isRepeating,
    childPath,
    ctx,
    issues,
  );
  if (presentCount === 0) return;

  for (let i = 0; i < items.length; i++) {
    const itemPath = isRepeating ? `${childPath}[${i}]` : childPath;
    await validateElementItem(items[i], childNode, childNode.element.type, tree, currentSd, itemPath, depth, ctx, issues);
  }

  if (isRepeating && childNode.slices.length > 0 && childNode.element.slicing) {
    const slicingIssues = await validateLogicalElementSlicing(
      items,
      childNode,
      childPath,
      ctx.rootType,
      ctx.profileUrl,
      (item, slice, itemPath) => validateSliceItemChildren(item, slice, tree, currentSd, itemPath, depth, ctx),
    );
    issues.push(...slicingIssues);
  }
}

async function validateChoiceChildElement(
  parentObj: Record<string, unknown>,
  childNode: LogicalElementNode,
  tree: LogicalElementTree,
  currentSd: StructureDefinition,
  parentPath: string,
  depth: number,
  ctx: WalkContext,
  issues: ValidationIssue[],
): Promise<void> {
  const base = childNode.choiceBase!;
  const matches: Array<{ propName: string; typeEntry: ElementType; value: unknown }> = [];

  for (const typeEntry of childNode.element.type ?? []) {
    const concreteName = `${base}${capitalize(extractSimpleTypeName(typeEntry.code))}`;
    if (Object.prototype.hasOwnProperty.call(parentObj, concreteName) && parentObj[concreteName] !== undefined) {
      matches.push({ propName: concreteName, typeEntry, value: parentObj[concreteName] });
    }
  }

  const min = childNode.element.min ?? 0;
  const max = childNode.element.max;
  const basePath = `${parentPath}.${childNode.segment}`;

  if (matches.length === 0) {
    if (min > 0) {
      issues.push(createValidationIssue({
        code: 'logical-model-cardinality-min',
        path: basePath,
        resourceType: ctx.rootType,
        profile: ctx.profileUrl,
        aspectOverride: 'structural',
        severityOverride: 'error',
        customMessage: `Missing required choice element '${base}[x]' (min=${min})`,
        details: { min, actual: 0 },
      }));
    }
    return;
  }

  if (max === '0') {
    issues.push(createValidationIssue({
      code: 'logical-model-cardinality-max',
      path: `${parentPath}.${matches[0].propName}`,
      resourceType: ctx.rootType,
      profile: ctx.profileUrl,
      aspectOverride: 'structural',
      severityOverride: 'error',
      customMessage: `Choice element '${base}[x]' is prohibited (max=0)`,
      details: { max: 0, actual: matches.length },
    }));
    return;
  }

  const isRepeating = isElementRepeating(childNode.element);
  if (!isRepeating && matches.length > 1) {
    issues.push(createValidationIssue({
      code: 'logical-model-choice-multiple',
      path: basePath,
      resourceType: ctx.rootType,
      profile: ctx.profileUrl,
      aspectOverride: 'structural',
      severityOverride: 'error',
      customMessage: `Multiple choice variants present for '${base}[x]': ${matches.map(m => m.propName).join(', ')}`,
      details: { variants: matches.map(m => m.propName) },
    }));
  }

  for (const match of matches) {
    const concretePath = `${parentPath}.${match.propName}`;
    const { items } = normalizeAndCheckCardinality(
      match.value,
      false,
      { ...childNode.element, min: 0 },
      isRepeating,
      concretePath,
      ctx,
      issues,
    );
    for (let i = 0; i < items.length; i++) {
      const itemPath = isRepeating ? `${concretePath}[${i}]` : concretePath;
      await validateElementItem(items[i], childNode, [match.typeEntry], tree, currentSd, itemPath, depth, ctx, issues);
    }
  }
}

function normalizeAndCheckCardinality(
  rawValue: unknown,
  hasShadow: boolean,
  elementDef: ElementDefinition,
  isRepeating: boolean,
  path: string,
  ctx: WalkContext,
  issues: ValidationIssue[],
): { items: unknown[]; presentCount: number } {
  const min = elementDef.min ?? 0;
  const max = elementDef.max;

  if (rawValue === undefined || rawValue === null) {
    if (hasShadow && rawValue === undefined) {
      return { items: [], presentCount: 1 };
    }
    if (min > 0) {
      issues.push(createValidationIssue({
        code: 'logical-model-cardinality-min',
        path,
        resourceType: ctx.rootType,
        profile: ctx.profileUrl,
        aspectOverride: 'structural',
        severityOverride: 'error',
        customMessage: `Missing required element '${path}' (min=${min})`,
        details: { min, actual: 0 },
      }));
    }
    return { items: [], presentCount: 0 };
  }

  let items: unknown[];
  if (isRepeating) {
    if (Array.isArray(rawValue)) {
      items = rawValue;
    } else if (ctx.isXmlInput) {
      items = [rawValue];
    } else {
      issues.push(createValidationIssue({
        code: 'logical-model-array-expected',
        path,
        resourceType: ctx.rootType,
        profile: ctx.profileUrl,
        aspectOverride: 'structural',
        severityOverride: 'error',
        customMessage: `Element '${path}' has max='${max ?? '*'}' and must be a JSON array`,
        details: { max: max ?? '*' },
      }));
      items = [rawValue];
    }
  } else {
    if (Array.isArray(rawValue)) {
      issues.push(createValidationIssue({
        code: 'logical-model-array-not-allowed',
        path,
        resourceType: ctx.rootType,
        profile: ctx.profileUrl,
        aspectOverride: 'structural',
        severityOverride: 'error',
        customMessage: `Element '${path}' has max='${max ?? '1'}' and must not be an array`,
        details: { max: max ?? '1' },
      }));
      items = rawValue;
    } else {
      items = [rawValue];
    }
  }

  const count = items.length;
  if (count < min) {
    issues.push(createValidationIssue({
      code: 'logical-model-cardinality-min',
      path,
      resourceType: ctx.rootType,
      profile: ctx.profileUrl,
      aspectOverride: 'structural',
      severityOverride: 'error',
      customMessage: `Element '${path}' requires at least ${min} item(s), found ${count}`,
      details: { min, actual: count },
    }));
  }

  if (max !== undefined && max !== '*') {
    const maxNum = Number.parseInt(max, 10);
    if (Number.isFinite(maxNum) && count > maxNum) {
      issues.push(createValidationIssue({
        code: 'logical-model-cardinality-max',
        path,
        resourceType: ctx.rootType,
        profile: ctx.profileUrl,
        aspectOverride: 'structural',
        severityOverride: 'error',
        customMessage: maxNum === 0
          ? `Element '${path}' is prohibited (max=0)`
          : `Element '${path}' allows at most ${maxNum} item(s), found ${count}`,
        details: { max: maxNum, actual: count },
      }));
    }
  }

  return { items, presentCount: count };
}

async function validateElementItem(
  item: unknown,
  node: LogicalElementNode,
  types: readonly ElementType[] | undefined,
  tree: LogicalElementTree,
  currentSd: StructureDefinition,
  itemPath: string,
  depth: number,
  ctx: WalkContext,
  issues: ValidationIssue[],
): Promise<void> {
  issues.push(...validateLogicalFixedAndPattern(item, node.element, itemPath, ctx.rootType, ctx.profileUrl));
  issues.push(...await validateLogicalBinding(item, node.element, itemPath, ctx.rootType, ctx.profileUrl, ctx.options));

  const resolvedNode = resolveContentReferenceNode(node, tree);
  const hasInlineChildren = resolvedNode.children.length > 0;
  const declaredTypes = types ?? [];
  const selectedType = selectMatchingElementType(item, declaredTypes);
  const typeCode = selectedType?.code;

  if (typeCode && isFhirPrimitiveType(typeCode)) {
    issues.push(...validateLogicalPrimitiveValue(
      item,
      typeCode,
      node.element,
      itemPath,
      ctx.rootType,
      ctx.profileUrl,
      ctx.fhirVersion,
      ctx.isXmlInput,
    ));
    issues.push(...evaluateLogicalConstraints(
      item,
      ctx.rootInstance,
      node.element.constraint,
      itemPath,
      ctx.rootType,
      ctx.profileUrl,
      ctx.fhirVersion,
    ));
    return;
  }

  // An untyped element with no inline children (e.g. type-sliced logical element)
  // delegates type enforcement to its slices rather than assuming a complex object.
  if (!hasInlineChildren && declaredTypes.length === 0) {
    issues.push(...evaluateLogicalConstraints(
      item,
      ctx.rootInstance,
      node.element.constraint,
      itemPath,
      ctx.rootType,
      ctx.profileUrl,
      ctx.fhirVersion,
    ));
    return;
  }

  if (!isPlainObject(item)) {
    issues.push(createValidationIssue({
      code: 'logical-model-object-expected',
      path: itemPath,
      resourceType: ctx.rootType,
      profile: ctx.profileUrl,
      aspectOverride: 'structural',
      severityOverride: 'error',
      customMessage: `Expected complex object for '${typeCode ?? node.segment}' at ${itemPath}, got ${Array.isArray(item) ? 'array' : typeof item}`,
      details: { expectedType: typeCode ?? 'object', actualType: Array.isArray(item) ? 'array' : typeof item },
    }));
    return;
  }

  if (hasInlineChildren) {
    await validateObjectAgainstNode(
      item,
      resolvedNode,
      tree,
      currentSd,
      itemPath,
      depth + 1,
      false,
      false,
      ctx,
      issues,
    );
    return;
  }

  if (typeCode) {
    const normalized = normalizeLogicalTypeCode(typeCode);
    if (!ABSTRACT_LOGICAL_CONTAINER_TYPES.has(normalized)) {
      const targetUrl = selectedType?.profile?.[0] ?? resolveTypeReferenceUrl(typeCode);
      const referencedSd = await loadReferencedTypeDefinition(targetUrl, currentSd, ctx);
      if (referencedSd) {
        const refElements = await resolveLogicalModelElements(referencedSd, ctx.options);
        if (refElements.length > 0) {
          const refIdentity = resolveLogicalModelRootIdentity(referencedSd);
          const refTree = buildLogicalElementTree(refElements, refIdentity.rootPath);
          await validateObjectAgainstNode(
            item,
            refTree.root,
            refTree,
            referencedSd,
            itemPath,
            depth + 1,
            false,
            refIdentity.canBeTarget,
            ctx,
            issues,
          );
          issues.push(...evaluateLogicalConstraints(
            item,
            ctx.rootInstance,
            node.element.constraint,
            itemPath,
            ctx.rootType,
            ctx.profileUrl,
            ctx.fhirVersion,
          ));
          return;
        }
      } else if (!typeCode.includes('://') && !matchesComplexType(item, normalized)) {
        issues.push(createValidationIssue({
          code: 'logical-model-complex-type',
          path: itemPath,
          resourceType: ctx.rootType,
          profile: ctx.profileUrl,
          aspectOverride: 'structural',
          severityOverride: 'error',
          customMessage: `Value at ${itemPath} does not match expected complex type '${normalized}'`,
          details: { expectedType: normalized },
        }));
      }
    }
  }

  issues.push(...evaluateLogicalConstraints(
    item,
    ctx.rootInstance,
    node.element.constraint,
    itemPath,
    ctx.rootType,
    ctx.profileUrl,
    ctx.fhirVersion,
  ));
}

async function validateSliceItemChildren(
  item: unknown,
  slice: LogicalSliceNode,
  tree: LogicalElementTree,
  currentSd: StructureDefinition,
  itemPath: string,
  depth: number,
  ctx: WalkContext,
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  issues.push(...validateLogicalFixedAndPattern(item, slice.element, itemPath, ctx.rootType, ctx.profileUrl));
  issues.push(...await validateLogicalBinding(item, slice.element, itemPath, ctx.rootType, ctx.profileUrl, ctx.options));

  const sliceType = selectMatchingElementType(item, slice.element.type ?? []);
  if (sliceType && isFhirPrimitiveType(sliceType.code)) {
    issues.push(...validateLogicalPrimitiveValue(
      item,
      sliceType.code,
      slice.element,
      itemPath,
      ctx.rootType,
      ctx.profileUrl,
      ctx.fhirVersion,
      ctx.isXmlInput,
    ));
  }

  if (isPlainObject(item)) {
    for (const child of slice.children) {
      await validateChildElement(item, child, tree, currentSd, itemPath, depth + 1, ctx, issues);
    }
  }

  issues.push(...evaluateLogicalConstraints(
    item,
    ctx.rootInstance,
    slice.element.constraint,
    itemPath,
    ctx.rootType,
    ctx.profileUrl,
    ctx.fhirVersion,
  ));
  return issues;
}

function selectMatchingElementType(
  item: unknown,
  types: readonly ElementType[],
): ElementType | undefined {
  if (types.length <= 1) return types[0];
  const isObj = isPlainObject(item);
  if (!isObj) {
    const primitive = types.find(t => isFhirPrimitiveType(t.code));
    if (primitive) return primitive;
  } else {
    const complex = types.find(t => !isFhirPrimitiveType(t.code));
    if (complex) return complex;
  }
  return types[0];
}

async function loadReferencedTypeDefinition(
  url: string,
  referencingSd: StructureDefinition,
  ctx: WalkContext,
): Promise<StructureDefinition | null> {
  if (!ctx.options.sdLoader || !url) return null;
  try {
    return await ctx.options.sdLoader.loadReferencedProfile(url, referencingSd, ctx.fhirVersion);
  } catch {
    return null;
  }
}

function resolveTypeReferenceUrl(typeCode: string): string {
  if (typeCode.includes('://')) return typeCode;
  return `http://hl7.org/fhir/StructureDefinition/${typeCode}`;
}

function resolveContentReferenceNode(
  node: LogicalElementNode,
  tree: LogicalElementTree,
): LogicalElementNode {
  const ref = node.element.contentReference;
  if (!ref || !ref.startsWith('#')) return node;
  const target = ref.slice(1);
  return tree.nodesById.get(target) ?? tree.nodesByPath.get(target) ?? node;
}

function isElementRepeating(element: ElementDefinition): boolean {
  if (element.max === '*') return true;
  if (typeof element.max === 'string') {
    const parsed = Number.parseInt(element.max, 10);
    return Number.isFinite(parsed) && parsed > 1;
  }
  return false;
}

function capitalize(value: string): string {
  return value.length > 0 ? `${value[0].toUpperCase()}${value.slice(1)}` : value;
}

function getObjectIdentity(obj: object, ctx: WalkContext): number {
  let id = ctx.objectIdentityIds.get(obj);
  if (id === undefined) {
    id = ctx.nextObjectId++;
    ctx.objectIdentityIds.set(obj, id);
  }
  return id;
}
