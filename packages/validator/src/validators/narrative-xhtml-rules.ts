import type { ValidationIssue } from '@records-fhir/validation-types';
import fhirpath from 'fhirpath';
import { getFhirPathModel } from '../core/fhirpath-context.js';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { assertDecimalSourceAvailable } from './fhirpath-as-operator-rewrite.js';
import { unwrapFhirPathValue } from './fhirpath-document-functions.js';
import { findDisallowedNarrativeElements, findDisallowedNarrativeLinkSchemes, findDuplicateNarrativeIds, findForbiddenNarrativePatterns, findIllegalXhtmlEntities, findInvalidNarrativeAttributes, findInvalidNarrativeUrls, findXmlSpaceAttributes, findXxeDeclarations, hasNonWhitespaceNarrativeContent, hasValidNarrativeRoot, isNarrativeXhtmlWellformed } from './narrative-xhtml-scanner.js';

/**
 * Where XHTML elements may stand, as the reference validator (6.10's
 * XhtmlValidator) checks it: a list item belongs in a list, a row in a table,
 * a paragraph holds no blocks. CQF Measures' narratives put `<li>` straight
 * into table cells.
 */

interface XhtmlElement {
  name: string;
  children: XhtmlElement[];
  text: boolean;
}

const PARAGRAPHS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'address', 'span', 'caption', 'dd', 'dt']);
const INLINE_ONLY_PARAGRAPHS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'address', 'span', 'caption', 'dt']);
const PHRASES = new Set(['a', 'b', 'em', 'i', 'strong', 'small', 'big', 'sub', 'sup', 'code', 'tt', 'dfn', 'q', 'var',
  'abbr', 'acronym', 'cite', 'bdo', 'kbd', 'samp']);
const EMPTY = new Set(['br', 'img', 'hr', 'area']);
const BLOCKS = new Set(['div', 'pre', 'table', 'ul', 'ol']);
const INLINE_FORBIDDEN_BLOCKS = new Set([...BLOCKS, 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'dl', 'hr', 'address']);
const PARENTS: Record<string, string[]> = {
  tr: ['table', 'thead', 'tfoot', 'tbody'], tbody: ['table'], thead: ['table'], tfoot: ['table'], caption: ['table'],
  colgroup: ['table'], col: ['colgroup', 'table'], th: ['tr', 'thead', 'tfoot'], td: ['tr', 'thead', 'tfoot'],
  li: ['ul', 'ol'], dd: ['dl'], dt: ['dl'],
};
const CHILDREN: Record<string, string[]> = {
  table: ['tbody', 'tr', 'caption', 'thead', 'tfoot', 'col', 'colgroup'], tr: ['td', 'th'], tbody: ['tr'], thead: ['tr'],
  tfoot: ['tr'], ul: ['li'], ol: ['li'], dl: ['dd', 'dt'], map: ['area'],
};

const MAX_XHTML_NESTING_DEPTH = 200;
const MAX_NESTING_VIOLATIONS = 200;
const MAX_DESCENDANT_PATHS_PER_CHECK = 32;

/** The reference validator's messages for each misplaced element of a well-formed narrative div. */
export function findXhtmlNestingViolations(div: string): string[] {
  const parsed = parseXhtmlTree(div);
  const violations: string[] = [];
  if (parsed.depthExceeded) {
    violations.push(`Narrative XHTML nesting depth exceeds maximum allowed depth (${MAX_XHTML_NESTING_DEPTH})`);
  }
  if (parsed.root) {
    violations.push(...checkChildrenIteratively(parsed.root, 'div', MAX_NESTING_VIOLATIONS - violations.length));
  }
  return violations;
}

function checkChildrenIteratively(root: XhtmlElement, rootPath: string, limit: number): string[] {
  if (limit <= 0) return [];
  const found: string[] = [];
  const stack: Array<{ parent: XhtmlElement; element: XhtmlElement; path: string }> = [];
  for (let i = root.children.length - 1; i >= 0; i--) {
    const child = root.children[i];
    stack.push({ parent: root, element: child, path: `${rootPath}/${child.name}` });
  }

  while (stack.length > 0 && found.length < limit) {
    const { parent, element, path: elementPath } = stack.pop()!;
    if (INLINE_ONLY_PARAGRAPHS.has(element.name) || PHRASES.has(element.name)) {
      const blocks = collectDescendantsIteratively(element, element.name, INLINE_FORBIDDEN_BLOCKS);
      if (blocks.length > 0) found.push(`Found block structures inside a paragraph/text element ${element.name} at ${elementPath}: ${blocks.join(',')}`);
    } else if (PARAGRAPHS.has(element.name)) {
      const blocks = collectDescendantsIteratively(element, element.name, BLOCKS);
      if (blocks.length > 0) found.push(`Found block structures inside a paragraph/text element ${element.name} at ${elementPath}: ${blocks.join(',')}`);
    }
    if (PHRASES.has(element.name)) {
      const nested = collectDescendantsIteratively(element, element.name, new Set([element.name]));
      if (nested.length > 0) found.push(`Elements of type ${element.name} at ${elementPath} cannot contain nested ${element.name} at ${nested.join(',')}`);
    }
    if (EMPTY.has(element.name) && (element.children.length > 0 || element.text)) {
      found.push(`Elements of type ${element.name} cannot have children`);
    }
    const parents = PARENTS[element.name];
    if (parents && !parents.includes(parent.name)) {
      found.push(`Elements of type ${element.name} must be in a ${parents.join('|')}, not a ${parent.name} at ${elementPath}`);
    }
    const allowed = CHILDREN[element.name];
    const illegal = allowed
      ? [...(element.text ? ['@text'] : []), ...element.children.map(child => child.name).filter(name => !allowed.includes(name))]
      : [];
    if (illegal.length > 0) found.push(`Elements of type ${element.name} at ${elementPath} cannot have the following children: ${illegal.join(',')}`);

    for (let i = element.children.length - 1; i >= 0; i--) {
      const child = element.children[i];
      stack.push({ parent: element, element: child, path: `${elementPath}/${child.name}` });
    }
  }
  return found.slice(0, limit);
}

function collectDescendantsIteratively(
  element: XhtmlElement,
  rootName: string,
  names: ReadonlySet<string>,
): string[] {
  const matches: string[] = [];
  const stack: Array<{ node: XhtmlElement; path: string }> = [];
  for (let i = element.children.length - 1; i >= 0; i--) {
    const child = element.children[i];
    stack.push({ node: child, path: `${rootName}/${child.name}` });
  }
  while (stack.length > 0 && matches.length < MAX_DESCENDANT_PATHS_PER_CHECK) {
    const { node, path } = stack.pop()!;
    if (names.has(node.name)) {
      matches.push(path);
      if (matches.length >= MAX_DESCENDANT_PATHS_PER_CHECK) break;
    }
    for (let i = node.children.length - 1; i >= 0; i--) {
      const child = node.children[i];
      stack.push({ node: child, path: `${path}/${child.name}` });
    }
  }
  return matches;
}

function parseXhtmlTree(div: string): { root: XhtmlElement | null; depthExceeded: boolean } {
  const scannable = div.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '').replace(/<!--[\s\S]*?-->/g, '').replace(/<[?!][^>]*>/g, '');
  const top: XhtmlElement = { name: '', children: [], text: false };
  const open = [top];
  let depthExceeded = false;
  let skippedDepth = 0;
  for (const [, closing, name, , selfClosing, text] of scannable.matchAll(/<(\/?)(?:[\w-]+:)?([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|([^<]+)/g)) {
    const current = open[open.length - 1];
    if (text !== undefined) {
      if (skippedDepth === 0 && hasContent(text)) current.text = true;
    } else if (closing) {
      if (skippedDepth > 0) skippedDepth--;
      else if (open.length > 1) open.pop();
    } else if (skippedDepth > 0 || open.length > MAX_XHTML_NESTING_DEPTH) {
      depthExceeded = true;
      if (!selfClosing) skippedDepth++;
    } else {
      const element: XhtmlElement = { name, children: [], text: false };
      current.children.push(element);
      if (!selfClosing) open.push(element);
    }
  }
  return { root: top.children[0] ?? null, depthExceeded };
}

/** Text beyond XML whitespace, character references decoded: US Core indents its lists with `&#9;`. */
function hasContent(text: string): boolean {
  const decoded = text.replace(/&#(x[0-9a-fA-F]+|\d+);/g, (_, code: string) => {
    const point = code.startsWith('x') ? parseInt(code.slice(1), 16) : Number(code);
    return point <= 0x10FFFF ? String.fromCodePoint(point) : '?';
  });
  return /[^ \t\r\n]/.test(decoded);
}

/**
 * htmlChecks() on non-narrative xhtml (e.g. the rendering-xhtml extension's
 * valueString, constrained by xhtml-ext-1) validates an XHTML *fragment*:
 * well-formedness and the content policy apply, but the Narrative-only
 * root-div and txt-2 rules do not — `<img src="..."/>` alone is legal there.
 */
export function validateXhtmlFragment(
    fragment: string,
    path: string,
    resourceType: string,
): ValidationIssue[] {
    const issues = checkXxeDeclarations(fragment, path, resourceType);

    if (!isNarrativeXhtmlWellformed(fragment)) {
        issues.push(createValidationIssue({
            code: 'narrative-malformed-xhtml',
            path,
            resourceType,
            severityOverride: 'error',
            customMessage: 'Error parsing XHTML: Malformed XHTML content',
        }));
        return issues;
    }

    issues.push(...forbiddenContentIssues(fragment, path, resourceType, 'XHTML'));
    for (const element of findDisallowedNarrativeElements(fragment)) {
        issues.push(createValidationIssue({
            code: 'narrative-invalid-element',
            path,
            resourceType,
            customMessage: `XHTML contains disallowed element: <${element}>`,
            details: { element },
        }));
    }
    for (const { element, attribute } of findInvalidNarrativeAttributes(fragment)) {
        issues.push(createValidationIssue({
            code: 'narrative-invalid-attribute',
            path,
            resourceType,
            customMessage: `XHTML contains disallowed attribute '${attribute}' on <${element}>`,
            details: { element, attribute },
        }));
    }
    return issues;
}

export function validateNarrativeDiv(div: unknown, basePath: string, resourceType: string): ValidationIssue[] {
    const issues: ValidationIssue[] = [];

    if (typeof div !== 'string') {
        return [createValidationIssue({
            code: 'structural-primitive-type-mismatch',
            path: `${basePath}.div`,
            resourceType,
            customMessage: `Element ${basePath}.div has invalid type: expected xhtml, found ${Array.isArray(div) ? 'array' : typeof div}`,
            severityOverride: 'error',
            details: {
                expectedType: 'xhtml',
                actualType: Array.isArray(div) ? 'array' : typeof div,
            },
        })];
    }

    const xxeIssues = checkXxeDeclarations(div, `${basePath}.div`, resourceType);
    issues.push(...xxeIssues);

    if (!isNarrativeXhtmlWellformed(div)) {
        issues.push(createValidationIssue({
            code: 'narrative-malformed-xhtml',
            path: `${basePath}.div`,
            resourceType,
            severityOverride: 'error',
            customMessage: 'Error parsing XHTML: Malformed XHTML content in narrative div',
        }));
        issues.push(createValidationIssue({
            code: 'narrative-content-syntax-error',
            path: `${basePath}.div`,
            resourceType,
            severityOverride: 'error',
            customMessage:
                'Narrative content invalid: XHTML parse error — the div is not well-formed XML and cannot be validated further.',
        }));
        return issues;
    }

    if (!hasValidNarrativeRoot(div)) {
        issues.push(createValidationIssue({
            code: 'narrative-invalid-root',
            path: `${basePath}.div`,
            resourceType,
            severityOverride: 'error',
            customMessage: 'Narrative div must be <div xmlns="http://www.w3.org/1999/xhtml">',
        }));
    }

    if (!hasNonWhitespaceNarrativeContent(div)) {
        issues.push({
            ...createValidationIssue({
                code: 'narrative-txt2-violation',
                path: `${basePath}.div`,
                resourceType,
                severityOverride: 'error',
                customMessage:
                    `Constraint failed: txt-2: 'The narrative SHALL have some non-whitespace content' ` +
                    `(defined in http://hl7.org/fhir/StructureDefinition/Narrative)`,
            }),
            // The defining Narrative rule is independent of the resource's applied profile.
            definitionProfile: 'http://hl7.org/fhir/StructureDefinition/Narrative',
        });
    }

    issues.push(...illegalEntityIssues(div, `${basePath}.div`, resourceType));
    issues.push(...nestingIssues(div, `${basePath}.div`, resourceType));
    const disallowedElements = findDisallowedNarrativeElements(div);
    issues.push(...forbiddenContentIssues(div, `${basePath}.div`, resourceType, 'Narrative', disallowedElements));

    for (const element of disallowedElements) {
        issues.push(createValidationIssue({
            code: 'narrative-invalid-element',
            path: `${basePath}.div`,
            resourceType,
            customMessage: `Narrative contains disallowed element: <${element}>`,
            details: { element },
        }));
    }

    const invalidAttributes = findInvalidNarrativeAttributes(div);
    for (const { element, attribute } of invalidAttributes) {
        issues.push(createValidationIssue({
            code: 'narrative-invalid-attribute',
            path: `${basePath}.div`,
            resourceType,
            customMessage: `Narrative contains disallowed attribute '${attribute}' on <${element}>`,
            details: { element, attribute },
        }));
    }

    for (const { element, value } of findXmlSpaceAttributes(div)) {
        if (value === 'preserve') {
            issues.push(createValidationIssue({
                code: 'narrative-invalid-attribute',
                path: `${basePath}.div`,
                resourceType,
                severityOverride: 'information',
                customMessage:
                    "The attribute 'xml:space' is legal but has a fixed value of 'preserve'. Its use is discouraged",
                details: { element, attribute: 'xml:space', value },
            }));
        } else {
            issues.push(createValidationIssue({
                code: 'narrative-invalid-attribute',
                path: `${basePath}.div`,
                resourceType,
                severityOverride: 'error',
                customMessage:
                    `The attribute 'xml:space' has a fixed value of 'preserve' (found '${value}')`,
                details: { element, attribute: 'xml:space', value },
            }));
        }
    }

    if (disallowedElements.length > 0 || invalidAttributes.length > 0) {
        issues.push(createValidationIssue({
            code: 'narrative-txt1-violation',
            path: `${basePath}.div`,
            resourceType,
            customMessage:
                `Constraint failed: txt-1: 'The narrative SHALL contain only the basic html ` +
                `formatting elements and attributes described in chapters 7-11 (except section 4 of chapter 9) ` +
                `and 15 of the HTML 4.0 standard, <a> elements (either name or href), images and internally ` +
                `contained style attributes' (defined in http://hl7.org/fhir/StructureDefinition/Narrative)`,
            severityOverride: 'error',
        }));
    }

    const duplicateIds = findDuplicateNarrativeIds(div);
    if (duplicateIds.length > 0) {
        issues.push(createValidationIssue({
            code: 'narrative-duplicate-ids',
            path: `${basePath}.div`,
            resourceType,
            severityOverride: 'warning',
            customMessage:
                'The XHTML in the resource contains more than one node for each of the following node ids ' +
                `and anchor names: ${duplicateIds.map(({ id, count }) => `${id} (${count}x)`).join(', ')}`,
            details: { duplicateIds },
        }));
    }

    issues.push(...invalidNarrativeUrlIssues(div, `${basePath}.div`, resourceType));

    return issues;
}

function forbiddenContentIssues(
    xhtml: string,
    path: string,
    resourceType: string,
    label: 'Narrative' | 'XHTML',
    disallowedElements: readonly string[] = [],
): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const hasDisallowedScriptElement = disallowedElements.some(element => element.toLowerCase() === 'script');
    if (!hasDisallowedScriptElement) {
        for (const pattern of findForbiddenNarrativePatterns(xhtml)) {
            issues.push(createValidationIssue({
                code: 'narrative-forbidden-content',
                path,
                resourceType,
                customMessage: `${label} contains forbidden content: ${pattern}`,
                details: { pattern },
            }));
        }
    }
    for (const link of findDisallowedNarrativeLinkSchemes(xhtml)) {
        const reason = link.kind === 'active-content'
            ? 'has active content, which is a security risk and not allowed'
            : 'is not a valid hyperlinkable scheme';
        issues.push(createValidationIssue({
            code: 'narrative-forbidden-content',
            path,
            resourceType,
            customMessage: `Hyperlink scheme '${link.scheme}' in '${link.url}' ${reason}`,
            details: { scheme: link.scheme, url: link.url, occurrenceIndex: link.index },
        }));
    }
    return issues;
}

function nestingIssues(div: string, path: string, resourceType: string): ValidationIssue[] {
    return findXhtmlNestingViolations(div).map(message => createValidationIssue({
        code: 'narrative-invalid-nesting',
        path,
        resourceType,
        severityOverride: 'error',
        customMessage: message,
    }));
}

function invalidNarrativeUrlIssues(div: string, path: string, resourceType: string): ValidationIssue[] {
    return findInvalidNarrativeUrls(div).map(({ url, invalid }, occurrenceIndex) => {
        const characters = [...new Set(invalid)].sort();
        const reason = invalid.length === 0
            ? 'URL is empty'
            : `URL contains ${invalid.length === 1 ? 'Invalid Character' : `${invalid.length} Invalid Characters`}: `
                + characters.map(ch => `'${ch}'`).join(',');
        return createValidationIssue({
            code: 'narrative-url-invalid',
            path,
            resourceType,
            severityOverride: 'error',
            customMessage: `The URL is not valid because '(${reason})': ${url}`,
            details: { url, invalidCharacters: characters, occurrenceIndex },
        });
    });
}

function checkXxeDeclarations(
    div: string,
    issuePath: string,
    resourceType: string,
): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const declarations = findXxeDeclarations(div);
    if (declarations.includes('doctype')) {
        issues.push(createValidationIssue({
            code: 'narrative-malformed-xhtml',
            path: issuePath,
            resourceType,
            severityOverride: 'error',
            customMessage:
                'Malformed XHTML: Found a DocType declaration, and these are not allowed (XXE security vulnerability protection)',
            details: { violation: 'doctype-declaration' },
        }));
        issues.push(createValidationIssue({
            code: 'narrative-content-xxe-doctype',
            path: issuePath,
            resourceType,
            severityOverride: 'error',
            customMessage:
                'Narrative content invalid: DocType declarations are not allowed in FHIR XHTML (XXE security).',
            details: { violation: 'doctype-declaration' },
        }));
    }

    if (declarations.includes('entity')) {
        issues.push(createValidationIssue({
            code: 'narrative-malformed-xhtml',
            path: issuePath,
            resourceType,
            severityOverride: 'error',
            customMessage:
                'Malformed XHTML: Found an Entity declaration, and these are not allowed (XXE security vulnerability protection)',
            details: { violation: 'entity-declaration' },
        }));
        issues.push(createValidationIssue({
            code: 'narrative-content-xxe-entity',
            path: issuePath,
            resourceType,
            severityOverride: 'error',
            customMessage:
                'Narrative content invalid: Entity declarations are not allowed in FHIR XHTML (XXE security).',
            details: { violation: 'entity-declaration' },
        }));
    }

    return issues;
}

function illegalEntityIssues(xhtml: string, path: string, resourceType: string): ValidationIssue[] {
    return findIllegalXhtmlEntities(xhtml).map(entity => createValidationIssue({
        code: 'narrative-invalid-entity',
        path,
        resourceType,
        severityOverride: 'error',
        customMessage: `Invalid entity in the XHTML ('${entity}')`,
        details: { entity },
    }));
}

type ObjectRecord = Record<string, unknown>;
type BoundaryFunctionName = 'lowBoundary' | 'highBoundary';
type FhirVersion = 'R4' | 'R5' | 'R6';
type BuiltinCompiled = ReturnType<typeof fhirpath.compile<{ async: false; resolveInternalTypes: false }>>;
type BuiltinResolvedCompiled = ReturnType<typeof fhirpath.compile<{ async: false }>>;
type InvocationEntry = NonNullable<NonNullable<Parameters<typeof fhirpath.compile>[2]>['userInvocationTable']>[string];

const QUANTITY_DATA_TYPES = new Set([
    'Quantity',
    'SimpleQuantity',
    'Age',
    'Count',
    'Distance',
    'Duration',
    'MoneyQuantity',
]);

const builtinBoundaryCache = new Map<string, BuiltinCompiled>();
const resolvedBoundaryCache = new Map<string, BuiltinResolvedCompiled>();

function isObjectRecord(value: unknown): value is ObjectRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invokeBuiltinBoundary(
    name: BoundaryFunctionName,
    inputs: unknown[],
    version: FhirVersion,
    precision?: unknown,
): unknown[] {
    const key = `${version}:${name}:${precision === undefined ? '0' : '1'}`;
    let compiled = builtinBoundaryCache.get(key);
    if (!compiled) {
        compiled = fhirpath.compile(
            `${name}(${precision === undefined ? '' : '%precision'})`,
            getFhirPathModel(version),
            { async: false, preciseMath: true, resolveInternalTypes: false },
        );
        builtinBoundaryCache.set(key, compiled);
    }
    const result = compiled(inputs, precision === undefined ? {} : { precision }, { traceFn: () => {} });
    return Array.isArray(result) ? result : [];
}

function invokeResolvedBoundary(
    name: BoundaryFunctionName,
    value: unknown,
    version: FhirVersion,
    precision?: unknown,
): unknown[] {
    const key = `${version}:${name}:${precision === undefined ? '0' : '1'}`;
    let compiled = resolvedBoundaryCache.get(key);
    if (!compiled) {
        compiled = fhirpath.compile(
            `${name}(${precision === undefined ? '' : '%precision'})`,
            getFhirPathModel(version),
            { async: false, preciseMath: true },
        );
        resolvedBoundaryCache.set(key, compiled);
    }
    const result = compiled([value], precision === undefined ? {} : { precision }, { traceFn: () => {} });
    return Array.isArray(result) ? result : [];
}

function isFhirPathQuantityLiteral(item: unknown): item is ObjectRecord & { value: unknown; unit: string } {
    return isObjectRecord(item)
        && item.constructor?.name === 'FP_Quantity'
        && 'value' in item
        && typeof item.unit === 'string';
}

function isQuantityResourceNode(item: unknown): item is ObjectRecord & { fhirNodeDataType: string; data: ObjectRecord } {
    return isObjectRecord(item)
        && typeof item.fhirNodeDataType === 'string'
        && QUANTITY_DATA_TYPES.has(item.fhirNodeDataType)
        && isObjectRecord(item.data);
}

function isPlainQuantityObject(item: unknown): item is ObjectRecord {
    return isObjectRecord(item)
        && !('fhirNodeDataType' in item)
        && 'value' in item
        && ('unit' in item || 'code' in item || 'system' in item || 'comparator' in item);
}

function cloneWithProps<T extends object>(source: T, overrides: Record<string, unknown>): T {
    const clone = Object.create(Object.getPrototypeOf(source)) as T;
    return Object.assign(clone, source, overrides);
}

function formatBoundaryDecimal(value: unknown): string {
    if (isObjectRecord(value) && typeof value.asStr === 'string') return value.asStr;
    return String(value);
}

/**
 * Spec-accurate `lowBoundary([precision])` / `highBoundary([precision])` with
 * Quantity support (fhirpath.js rejects Quantity inputs on its built-in).
 * Enforces decimal source availability and delegates non-Quantity inputs to
 * fhirpath.js's built-in implementation.
 */
export function createBoundaryFunction(
    name: BoundaryFunctionName,
    fhirVersion: FhirVersion = 'R5',
): InvocationEntry {
    return {
        fn: (inputs: unknown[], precision?: unknown): unknown[] => {
            assertDecimalSourceAvailable(inputs);
            if (inputs.length === 0) return [];
            if (inputs.length === 1) {
                const item = inputs[0];
                if (isFhirPathQuantityLiteral(item)) {
                    const bound = invokeBuiltinBoundary(name, [item.value], fhirVersion, precision);
                    if (bound.length !== 1) return [];
                    return [cloneWithProps(item, {
                        value: bound[0],
                        asStr: `${formatBoundaryDecimal(bound[0])} ${item.unit}`,
                    })];
                }
                if (isQuantityResourceNode(item)) {
                    const rawValue = item.data.value;
                    if (rawValue === undefined || rawValue === null) return [];
                    const bound = invokeResolvedBoundary(name, rawValue, fhirVersion, precision);
                    if (bound.length !== 1) return [];
                    return [cloneWithProps(item, {
                        data: { ...item.data, value: bound[0] },
                    })];
                }
                if (isPlainQuantityObject(item)) {
                    const rawValue = item.value;
                    if (rawValue === undefined || rawValue === null) return [];
                    const bound = invokeResolvedBoundary(name, rawValue, fhirVersion, precision);
                    if (bound.length !== 1) return [];
                    return [{ ...item, value: bound[0] }];
                }
            }
            return invokeBuiltinBoundary(name, inputs, fhirVersion, precision);
        },
        arity: { 0: [], 1: ['Integer'] },
        internalStructures: true,
    };
}

export const lowBoundaryFunction = createBoundaryFunction('lowBoundary');
export const highBoundaryFunction = createBoundaryFunction('highBoundary');

function isNarrativeDivNode(node: unknown): boolean {
    if (!isObjectRecord(node)) return false;
    if (node.fhirNodeDataType === 'xhtml') return true;
    const propName = node.propName;
    return propName === 'div' || (typeof propName === 'string' && propName.endsWith('.div'));
}

/**
 * Evaluates FHIR's `htmlChecks()` function inside FHIRPath expressions
 * (fhirpath.js throws "Not implemented: htmlChecks").
 */
export const htmlChecksFunction: InvocationEntry = {
    fn: (inputs: unknown[]): unknown[] => {
        if (inputs.length !== 1) return [];
        const raw = unwrapFhirPathValue(inputs[0]);
        if (typeof raw === 'string') {
            const issues = isNarrativeDivNode(inputs[0])
                ? validateNarrativeDiv(raw, 'Narrative', 'Narrative')
                : validateXhtmlFragment(raw, 'xhtml', 'Element');
            return [!issues.some(issue => issue.severity === 'error')];
        }
        if (isObjectRecord(raw) && typeof raw.div === 'string') {
            const issues = validateNarrativeDiv(raw.div, 'Narrative', 'Narrative');
            return [!issues.some(issue => issue.severity === 'error')];
        }
        return [];
    },
    arity: { 0: [] },
    internalStructures: true,
};

const NARRATIVE_LANGUAGE_CONTROL_EXT =
  'http://hl7.org/fhir/StructureDefinition/narrative-language-control';
const NARRATIVE_SOURCE_CONTROL_EXT =
  'http://hl7.org/fhir/StructureDefinition/narrative-source-control';
const VALID_SOURCE_CLASSES = new Set(['boilerplate', 'generated', 'original']);

interface DivStackFrame {
  tagName: string;
  hasSourceClass: boolean;
}

interface NarrativeDivInspection {
  langSections: string[];
  hasUnsectionedContent: boolean;
  unclassedTextNodes: number[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readAttr(attrs: string, name: string): string | undefined {
  const escaped = name.replace(/:/g, '\\:');
  const re = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const match = attrs.match(re);
  const val = match ? (match[1] ?? match[2] ?? '').trim() : '';
  return val.length > 0 ? val : undefined;
}

function hasValidSourceClass(attrs: string): boolean {
  const cls = readAttr(attrs, 'class');
  if (!cls) return false;
  return cls.split(/\s+/).some(token => VALID_SOURCE_CLASSES.has(token.toLowerCase()));
}

function extractExtensionCode(extensions: unknown, url: string): string | undefined {
  if (!Array.isArray(extensions)) return undefined;
  for (const ext of extensions) {
    if (!isRecord(ext) || ext.url !== url) continue;
    const code = typeof ext.valueCode === 'string'
      ? ext.valueCode
      : (typeof ext.valueString === 'string' ? ext.valueString : undefined);
    if (code && code.trim().length > 0) return code.trim();
  }
  return undefined;
}

function findNarrativeTextElement(
  structureDef: StructureDefinition,
  resourceType: string,
): ElementDefinition | undefined {
  const path = `${resourceType}.text`;
  return structureDef.snapshot?.element?.find(el => el.path === path)
    ?? structureDef.differential?.element?.find(el => el.path === path);
}

function inspectNarrativeRootDiv(rawDiv: string): NarrativeDivInspection {
  const sanitized = rawDiv
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  const rootOpen = sanitized.match(/<div\b[^>]*>/i);
  if (!rootOpen || rootOpen.index === undefined) {
    return { langSections: [], hasUnsectionedContent: false, unclassedTextNodes: [] };
  }

  let cursor = rootOpen.index + rootOpen[0].length;
  const stack: DivStackFrame[] = [];
  const langSections: string[] = [];
  const unclassedTextNodes: number[] = [];
  let hasUnsectionedContent = false;
  const tagRe = /<(\/?)([A-Za-z][A-Za-z0-9:_-]*)([^<>]*?)(\/?)>/g;
  tagRe.lastIndex = cursor;

  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(sanitized)) !== null) {
    if (match.index > cursor) {
      const text = sanitized.slice(cursor, match.index).trim();
      if (text.length > 0) {
        if (stack.length === 0) hasUnsectionedContent = true;
        const inheritedSource = stack.length > 0 && stack[stack.length - 1].hasSourceClass;
        if (!inheritedSource) unclassedTextNodes.push(text.length);
      }
    }
    cursor = match.index + match[0].length;

    const isClose = match[1] === '/';
    const tagName = match[2].toLowerCase();
    const attrs = match[3] ?? '';
    const isSelfClose = match[4] === '/';

    if (isClose) {
      if (tagName === 'div' && stack.length === 0) break;
      const idx = stack.map(f => f.tagName).lastIndexOf(tagName);
      if (idx >= 0) stack.splice(idx);
      continue;
    }

    const tagLang = readAttr(attrs, 'xml:lang') ?? readAttr(attrs, 'lang');
    const parentHasSource = stack.length > 0 && stack[stack.length - 1].hasSourceClass;
    const tagHasSourceClass = parentHasSource || hasValidSourceClass(attrs);

    if (stack.length === 0) {
      if (tagLang) langSections.push(tagLang);
      else hasUnsectionedContent = true;
    }
    if (!isSelfClose) {
      stack.push({ tagName, hasSourceClass: tagHasSourceClass });
    }
  }

  return { langSections, hasUnsectionedContent, unclassedTextNodes };
}

export function validateNarrativeMixedLanguageSections(
  div: string,
  divPath: string,
  resourceType: string,
): ValidationIssue[] {
  const { langSections, hasUnsectionedContent } = inspectNarrativeRootDiv(div);
  if (langSections.length === 0 || !hasUnsectionedContent) return [];
  const langs = [...new Set(langSections)].sort().join(', ');
  return [createValidationIssue({
    code: 'narrative-mixed-language-sections',
    path: divPath,
    resourceType,
    customMessage: `The xhtml has some language sections (${langs}), and also has content that is not in a language section`,
    severityOverride: 'warning',
  })];
}

export function validateNarrativeProfileControls(
  resource: Record<string, unknown>,
  structureDef: StructureDefinition,
  resourceType: string,
): ValidationIssue[] {
  if (!isRecord(resource.text) || typeof resource.text.div !== 'string' || resource.text.div.length === 0) {
    return [];
  }
  const textEl = findNarrativeTextElement(structureDef, resourceType);
  const languageControl = extractExtensionCode(textEl?.extension, NARRATIVE_LANGUAGE_CONTROL_EXT);
  const sourceControl = extractExtensionCode(textEl?.extension, NARRATIVE_SOURCE_CONTROL_EXT);
  if (!languageControl && !sourceControl) return [];

  const { langSections, unclassedTextNodes } = inspectNarrativeRootDiv(resource.text.div);
  const textPath = `${resourceType}.text`;
  const profileUrl = structureDef.url ?? '';
  const uniqueLangs = [...new Set(langSections)].sort();
  const lowerLangs = new Set(langSections.map(l => l.toLowerCase()));
  const issues: ValidationIssue[] = [];

  if (languageControl === '_yes') {
    if (langSections.length === 0) {
      issues.push(createValidationIssue({
        code: 'narrative-language-sections-required',
        path: textPath,
        resourceType,
        profile: profileUrl,
        customMessage:
          `The xhtml has no language sections, but language sections are required in this context ` +
          `by the profile StructureDefinition[${profileUrl}]`,
        severityOverride: 'error',
      }));
    }
  } else if (languageControl === '_no') {
    if (langSections.length > 0) {
      issues.push(createValidationIssue({
        code: 'narrative-language-sections-prohibited',
        path: textPath,
        resourceType,
        profile: profileUrl,
        customMessage:
          `The xhtml has some language sections (${uniqueLangs.join(', ')}), but language sections ` +
          `are prohibited in this context by the profile StructureDefinition[${profileUrl}]`,
        severityOverride: 'error',
      }));
    }
  } else if (languageControl === '_resource') {
    const resLang = typeof resource.language === 'string' && resource.language.length > 0 ? resource.language : undefined;
    if (resLang && !lowerLangs.has(resLang.toLowerCase())) {
      issues.push(createValidationIssue({
        code: 'narrative-language-section-missing',
        path: textPath,
        resourceType,
        profile: profileUrl,
        customMessage:
          `The profile StructureDefinition[${profileUrl}] requires a section in the narrative ` +
          `for the resource language (${resLang})`,
        severityOverride: 'error',
      }));
    }
  } else if (languageControl && !lowerLangs.has(languageControl.toLowerCase())) {
    issues.push(createValidationIssue({
      code: 'narrative-language-section-missing',
      path: textPath,
      resourceType,
      profile: profileUrl,
      customMessage:
        `The profile StructureDefinition[${profileUrl}] requires a section in the narrative ` +
        `for the language (${languageControl})`,
      severityOverride: 'error',
    }));
  }

  if (sourceControl) {
    unclassedTextNodes.forEach((textLength, occurrenceIndex) => {
      issues.push(createValidationIssue({
        code: 'narrative-source-class-missing',
        path: textPath,
        resourceType,
        profile: profileUrl,
        customMessage:
          `The xhtml text node #${occurrenceIndex + 1} does not have a class attribute to indicate its source ` +
          '(boilerplate, generated, or original) and this is required by the profile',
        details: { occurrenceIndex, textLength },
        severityOverride: 'error',
      }));
    });
  }

  return issues;
}
