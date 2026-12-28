import type { ValidationIssue } from '@records-fhir/validation-types';
import fhirpath from 'fhirpath';
import { createRequire } from 'node:module';
import { getValidationTargets } from '../business-rules/element-validation-targets.js';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { copyFhirPrimitiveContext } from '../core/fhir-primitive-sidecar.js';
import { getFhirPathModel } from '../core/fhirpath-context.js';
import type { ProfileReferenceSource } from '../core/structure-definition-loader.js';
import type { ElementDefinition } from '../core/structure-definition-types.js';
import { copyNumberSources, numberSource } from '../input/fhir-xml-node-converter.js';
import { createSchemaCursor, resolveChild, type SchemaCursor } from '../input/fhir-xml-schema-cursor.js';
import { isSafeRegexPattern, normalizeSubstringMatchRegex } from '../utils/safe-regex.js';
import { unwrapFhirPathValue } from './fhirpath-document-functions.js';

const requireFhirPathInternal = createRequire(import.meta.url);

const FHIRPATH_UNIT_ESCAPE_MAP: Record<string, string> = {
  r: '\r',
  n: '\n',
  t: '\t',
  f: '\f',
  '\\': '\\',
  "'": "'",
  '"': '"',
  '`': '`',
  '/': '/',
};

/**
 * Per FHIRPath spec clarification, accessing `.unit` on a Quantity literal
 * (`(3 'mg').unit`) yields the unquoted UCUM unit string (`'mg'`), whereas
 * `.toString()` retains `'3 \'mg\''` and calendar units (`(1 year).unit`)
 * remain `'year'`.
 */
export function unquoteFhirPathQuantityUnit(rawUnit: string): string {
  if (rawUnit.length < 2 || !rawUnit.startsWith("'") || !rawUnit.endsWith("'")) {
    return rawUnit;
  }
  return rawUnit.slice(1, -1).replace(
    /\\(?:u([0-9a-fA-F]{4})|(.))/g,
    (_match, hex: string | undefined, ch: string | undefined) => {
      if (hex !== undefined) return String.fromCharCode(Number.parseInt(hex, 16));
      if (ch !== undefined && Object.hasOwn(FHIRPATH_UNIT_ESCAPE_MAP, ch)) return FHIRPATH_UNIT_ESCAPE_MAP[ch];
      return ch ?? '';
    },
  );
}

interface FhirPathParentResNode {
  data?: unknown;
  _data?: unknown;
  path?: string | null;
}

type MakeChildResNodesFn = (
  ctx: unknown,
  parentResNode: FhirPathParentResNode,
  childProperty: string,
  model: unknown,
) => unknown[];

interface FhirPathUtilitiesModule {
  makeChildResNodes?: MakeChildResNodesFn;
  recordsQuantityUnitFix?: true;
}

type FhirPathMatchesFn = (coll: unknown[], regex?: unknown, flags?: unknown) => unknown;

interface FhirPathStringsModule {
  matches?: FhirPathMatchesFn;
  recordsSubstringMatchesFix?: true;
}

interface FhirPathRuntimeModule {
  compile: typeof fhirpath.compile;
  evaluate: typeof fhirpath.evaluate;
  recordsSafeMatchesWrapped?: true;
}

let safeNormalizedMatchesFn: FhirPathMatchesFn | null = null;

function normalizeSafeFhirPathMatchesRegex(regex: unknown, flags: unknown): unknown {
  if (typeof regex !== 'string' || isSafeRegexPattern(regex)) return regex;
  const dotAll = typeof flags !== 'string' || !flags.includes('m');
  const normalized = normalizeSubstringMatchRegex(regex, { dotAll });
  return isSafeRegexPattern(normalized) ? normalized : regex;
}

function installFhirPathQuantityUnitFix(): void {
  const utilities = requireFhirPathInternal('fhirpath/src/utilities.js') as FhirPathUtilitiesModule;
  const types = requireFhirPathInternal('fhirpath/src/types.js') as { FP_Quantity?: new (...args: never[]) => { unit?: unknown } };
  const original = utilities.makeChildResNodes;
  const FPQuantity = types.FP_Quantity;
  if (typeof original === 'function' && FPQuantity && !utilities.recordsQuantityUnitFix) {
    utilities.makeChildResNodes = function unquotedQuantityUnitChildResNodes(
      this: unknown,
      ctx: unknown,
      parentResNode: FhirPathParentResNode,
      childProperty: string,
      model: unknown,
    ): unknown[] {
      if (
        childProperty === 'unit'
        && !parentResNode?.path
        && parentResNode?.data instanceof FPQuantity
        && typeof parentResNode.data.unit === 'string'
      ) {
        const unquoted = unquoteFhirPathQuantityUnit(parentResNode.data.unit);
        if (unquoted !== parentResNode.data.unit) {
          const projectedParent = Object.assign(
            Object.create(Object.getPrototypeOf(parentResNode) as object) as FhirPathParentResNode,
            parentResNode,
            { data: { unit: unquoted } },
          );
          return original.call(this, ctx, projectedParent, childProperty, model);
        }
      }
      return original.call(this, ctx, parentResNode, childProperty, model);
    };
    utilities.recordsQuantityUnitFix = true;
  }

  const strings = requireFhirPathInternal('fhirpath/src/strings.js') as FhirPathStringsModule;
  const originalMatches = strings.matches;
  if (typeof originalMatches === 'function' && !strings.recordsSubstringMatchesFix) {
    const wrappedMatches: FhirPathMatchesFn = function normalizedSubstringMatches(
      this: unknown,
      coll: unknown[],
      regex?: unknown,
      flags?: unknown,
    ): unknown {
      return originalMatches.call(this, coll, normalizeSafeFhirPathMatchesRegex(regex, flags), flags);
    };
    strings.matches = wrappedMatches;
    strings.recordsSubstringMatchesFix = true;
    safeNormalizedMatchesFn = wrappedMatches;
  } else if (typeof strings.matches === 'function') {
    safeNormalizedMatchesFn = strings.matches;
  }

  // `fhirpath/src/fhirpath.js` snapshots `strings.matches` into its internal
  // `engine.invocationTable` at module load; inject the normalized `matches`
  // entry as the default in `compile()` and `evaluate()` as well.
  const runtime = requireFhirPathInternal('fhirpath') as FhirPathRuntimeModule;
  if (safeNormalizedMatchesFn && !runtime.recordsSafeMatchesWrapped) {
    const matchesEntry = {
      fn: safeNormalizedMatchesFn,
      arity: { 1: ['String'], 2: ['String', 'String'] },
      internalStructures: true,
    };
    const origCompile = runtime.compile;
    const origEvaluate = runtime.evaluate;
    type CompileOpts = Parameters<typeof origCompile>[2];
    type EvalOpts = Parameters<typeof origEvaluate>[4];
    const withMatchesOption = (opts: { userInvocationTable?: Record<string, unknown> } | undefined): Record<string, unknown> => {
      if (opts?.userInvocationTable && Object.hasOwn(opts.userInvocationTable, 'matches')) {
        return opts as Record<string, unknown>;
      }
      return {
        ...(opts ?? {}),
        userInvocationTable: { matches: matchesEntry, ...(opts?.userInvocationTable ?? {}) },
      };
    };
    runtime.compile = ((...args: Parameters<typeof origCompile>) => {
      const compiled = origCompile(args[0], args[1], withMatchesOption(args[2]) as CompileOpts);
      return ((data: unknown, env?: unknown, additional?: { userInvocationTable?: Record<string, unknown> }) =>
        Reflect.apply(compiled as (...callArgs: unknown[]) => unknown, undefined, [
          data,
          env,
          additional?.userInvocationTable ? withMatchesOption(additional) : additional,
        ])) as ReturnType<typeof origCompile>;
    }) as typeof origCompile;
    runtime.evaluate = ((...args: Parameters<typeof origEvaluate>) =>
      origEvaluate(args[0], args[1], args[2], args[3], withMatchesOption(args[4]) as EvalOpts)) as typeof origEvaluate;
    runtime.recordsSafeMatchesWrapped = true;
  }
}

installFhirPathQuantityUnitFix();

interface AstNode { type?: string; text?: string; start?: { line: number; column: number }; length?: number; children?: AstNode[] }
type Span = { start: number; end: number };
const primitiveTypes = new Set(['boolean', 'string', 'uri', 'url', 'canonical', 'code', 'oid', 'id', 'uuid',
  'markdown', 'base64Binary', 'integer', 'unsignedInt', 'positiveInt', 'integer64', 'decimal', 'date', 'dateTime', 'instant', 'time']);
const pureLiteralTypes = new Set(['QuantityLiteral', 'StringLiteral', 'NumberLiteral', 'BooleanLiteral', 'DateLiteral', 'DateTimeLiteral', 'TimeLiteral', 'NullLiteral']);
const QUANTITY_SOURCE_RE = /^[+-]?\d+(?:\.\d+)?\s*(?:'(?:[^'\\]|\\.)*'|[A-Za-z]+)/;
const EXTERNAL_CONSTANT_SOURCE_RE = /^%(?:'(?:[^'\\]|\\.)*'|`[^`]*`|[A-Za-z_][A-Za-z0-9_-]*)/;

function isPureLiteralOperand(node: AstNode): boolean {
  let current: AstNode | undefined = node;
  while (current && (current.type === 'TermExpression' || current.type === 'LiteralTerm') && current.children?.length === 1) {
    current = current.children[0];
  }
  return Boolean(current?.type && pureLiteralTypes.has(current.type));
}

/** FHIR primitives compare their system values; sibling metadata remains navigable elsewhere. */
export function comparisonValues(inputs: readonly unknown[]): unknown[] {
  return inputs.flatMap(value => {
    if (!value || typeof value !== 'object') return [value];
    const typeInfo = Reflect.get(value, 'getTypeInfo'), convert = Reflect.get(value, 'convertData');
    if (typeof typeInfo !== 'function' || typeof convert !== 'function') return [value];
    const type: unknown = Reflect.apply(typeInfo, value, []);
    if (!type || typeof type !== 'object' || Reflect.get(type, 'namespace') !== 'FHIR'
      || !primitiveTypes.has(String(Reflect.get(type, 'name')))) return [value];
    const scalar: unknown = Reflect.apply(convert, value, []);
    return scalar === null || scalar === undefined ? [] : [scalar];
  });
}

/** Use parser locations rather than rewriting equality-looking text inside literals or comments. */
export function rewritePrimitiveComparisons(expression: string): string {
  if (!expression.includes('=')) return expression;
  const offsets = [0];for (let i = 0; i < expression.length; i++) if (expression[i] === '\n') offsets.push(i + 1);
  const ast: unknown = fhirpath.parse(expression);
  const parentheses = parenthesisPairs(expression);
  const edits = new Map<number, string[]>();
  const insert = (at: number, text: string) => edits.set(at, [...edits.get(at) ?? [], text]);
  const bounds = (node: AstNode, depth = 0): Span | undefined => {
    if (depth > 200) throw new Error('FHIRPath comparison exceeded depth limit');
    const spans = (node.children ?? []).flatMap(child => { const span = bounds(child, depth + 1);return span ? [span] : []; });
    if (node.start && typeof node.length === 'number') {
      const start = offsets[node.start.line - 1] + node.start.column - 1;
      let length = node.length;
      if (Number.isSafeInteger(start) && start >= 0) {
        if (node.type === 'QuantityLiteral') {
          const match = QUANTITY_SOURCE_RE.exec(expression.slice(start));
          if (match) length = match[0].length;
        } else if (node.type === 'ExternalConstantTerm') {
          const match = EXTERNAL_CONSTANT_SOURCE_RE.exec(expression.slice(start));
          if (match) length = match[0].length;
        }
        if (start + length <= expression.length) spans.push({ start, end: start + length });
      }
    }
    if (!spans.length) return undefined;
    const span = { start: Math.min(...spans.map(value => value.start)), end: Math.max(...spans.map(value => value.end)) };
    if (node.type === 'FunctionInvocation' && node.start && typeof node.length === 'number') {
      const nameEnd = offsets[node.start.line - 1] + node.start.column - 1 + node.length;
      const pair = parentheses.find(pair => pair.start >= nameEnd);
      if (!pair) throw new Error('Cannot locate FHIRPath function parentheses');
      span.end = pair.end + 1;
    } else if (node.type === 'ParenthesizedTerm') {
      const pair = parentheses.filter(pair => pair.start < span.start && pair.end >= span.end).at(-1);
      if (!pair) throw new Error('Cannot locate FHIRPath grouping parentheses');
      span.start = pair.start;span.end = pair.end + 1;
    }
    return span;
  };
  const visit = (value: unknown, depth = 0): void => {
    if (depth > 200) throw new Error('FHIRPath comparison exceeded depth limit');
    if (!value || typeof value !== 'object') return;
    const node = value as AstNode;
    if (node.type === 'EqualityExpression' && (node.text === '=' || node.text === '!=')) {
      for (const child of node.children ?? []) {
        if (isPureLiteralOperand(child)) continue;
        const span = bounds(child);
        if (!span) throw new Error('Cannot locate a FHIRPath comparison operand');
        insert(span.start, '(');insert(span.end, ').recordsComparisonValue()');
      }
    }
    for (const child of node.children ?? []) visit(child, depth + 1);
  };
  visit(ast);
  let output = expression;
  for (const at of [...edits.keys()].sort((a, b) => b - a)) output = output.slice(0, at) + edits.get(at)!.join('') + output.slice(at);
  return output;
}

function parenthesisPairs(source: string): Span[] {
  const stack: number[] = [], pairs: Span[] = [];
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (char === "'" || char === '`') {
      const quote = char;
      while (++i < source.length) {
        if (source[i] === '\\') i++;
        else if (source[i] === quote) break;
      }
    } else if (source.startsWith('//', i)) {
      while (i < source.length && source[i] !== '\n') i++;
    } else if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2);i = end < 0 ? source.length : end + 1;
    } else if (char === '(') stack.push(i);
    else if (char === ')') {
      const start = stack.pop();if (start !== undefined) pairs.push({ start, end: i });
    }
  }
  return pairs.sort((a, b) => a.start - b.start);
}

/**
 * FHIRPath collection-unsafe type-operator rewrite
 * -------------------------------------------------
 *
 * fhirpath.js (with a FHIR model loaded) throws
 *   "Expected singleton on left side of 'as'" / "...of 'is'"
 * whenever the `as` / `is` type operators are applied to a collection — e.g.
 * `component.value as Quantity`, where `component` repeats. The throw lands in
 * the constraint executor's catch block, so the constraint is silently skipped
 * (reported only as an informational evaluation-error). This is gap P-4:
 * `as`/`is` on non-singleton collections.
 *
 * Both operators have collection-safe equivalents that are identical for the
 * singleton case the operators were designed for:
 *
 * - `X as T`  →  `X.ofType(T)`          — filter to items of the type. For a
 *   singleton this returns the item if it matches (else empty), exactly like
 *   `as`.
 * - `X is T`  →  `X.select($this is T)` — type-test each item. For a singleton
 *   this is exactly `X is T`; for a collection every item is tested instead of
 *   a throw. Crucially, empty input stays EMPTY: `is` on empty is empty per
 *   spec, and an `.all()` rewrite would turn it vacuously true — flipping
 *   `who.exists(resolve() is Practitioner) implies ...` constraints into false
 *   positives whenever `resolve()` cannot dereference an external reference.
 *
 * `.type()` is left alone — it already works on collections.
 */

// Operand immediately preceding ` as ` / ` is `: `$this`, a closing paren of a
// grouped expression, or a dotted path. The path alternative carries a
// negative lookbehind so it starts at a token boundary — without it the path
// would match `this` inside `$this`. Type specifier: a simple FHIR type name
// (namespaced `System.String` forms are intentionally left alone).
const PATH = String.raw`(?<![\w$.])[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*`;
const TYPE = String.raw`([A-Za-z][A-Za-z0-9]*)\b(?!\s*\.)`;

const AS_OPERATOR = new RegExp(`(\\$this|\\)|${PATH})\\s+as\\s+${TYPE}`, 'g');
// `is` excludes a `$this` operand: a bare `$this is T` only occurs inside an
// already-singleton context (`.all(...)`, `.where(...)`, or a choice-element
// constraint handled upstream), so wrapping it would be redundant noise.
const IS_OPERATOR = new RegExp(`(\\)|${PATH})\\s+is\\s+${TYPE}`, 'g');
const RESERVED_MEMBER_NAMES = ['div'];
const SYSTEM_PRIMITIVE_TYPE_NAMES = new Set([
    'String', 'Boolean', 'Integer', 'Decimal', 'Date', 'DateTime', 'Time',
]);

export function rewriteCollectionTypeOperators(expression: string): string {
    if (!expression) return expression;
    const source = rewriteReservedMemberNames(expression);
    let rewritten = '';
    let codeStart = 0;
    for (let index = 0; index < source.length; index++) {
        const char = source[index];
        if (char !== "'" && char !== '`') continue;
        const quoted = readQuotedSegment(source, index, char);
        rewritten += rewriteUnquotedTypeOperators(source.slice(codeStart, index)) + quoted.value;
        index = quoted.endIndex;
        codeStart = index + 1;
    }
    return rewritten + rewriteUnquotedTypeOperators(source.slice(codeStart));
}

function rewriteUnquotedTypeOperators(expression: string): string {
    let rewritten = expression;
    if (/\bas\b/.test(rewritten)) {
        rewritten = rewritten.replace(AS_OPERATOR, (match, operand: string, type: string) =>
            SYSTEM_PRIMITIVE_TYPE_NAMES.has(type) ? match : `${operand}.ofType(${type})`,
        );
    }
    if (/\bis\b/.test(rewritten)) {
        rewritten = rewritten.replace(IS_OPERATOR, (_m, operand: string, type: string) =>
            `${operand}.select($this is ${type})`,
        );
    }
    return rewritten;
}

function rewriteReservedMemberNames(expression: string): string {
    let rewritten = '';
    for (let index = 0; index < expression.length; index++) {
        const char = expression[index];

        if (char === "'" || char === '`') {
            const { value, endIndex } = readQuotedSegment(expression, index, char);
            rewritten += value;
            index = endIndex;
            continue;
        }

        if (char === '.') {
            const replacement = RESERVED_MEMBER_NAMES.find(name =>
                expression.startsWith(name, index + 1) &&
                !isIdentifierCharacter(expression[index + name.length + 1])
            );
            if (replacement) {
                rewritten += `.\`${replacement}\``;
                index += replacement.length;
                continue;
            }
        }

        rewritten += char;
    }
    return rewritten;
}

function readQuotedSegment(
    expression: string,
    startIndex: number,
    quote: "'" | '`',
): { value: string; endIndex: number } {
    let value = quote;
    for (let index = startIndex + 1; index < expression.length; index++) {
        const char = expression[index];
        value += char;
        if (char === '\\') {
            index++;
            if (index < expression.length) value += expression[index];
            continue;
        }
        if (char === quote) {
            return { value, endIndex: index };
        }
    }
    return { value, endIndex: expression.length - 1 };
}

function isIdentifierCharacter(char: string | undefined): boolean {
    return !!char && /[A-Za-z0-9_]/.test(char);
}

/** R6 csd-6 as published; the only core invariant that writes `.%resource`. */
export const R6_CSD_6 = "defineVariable('sc', code).property.all((code = 'alternateCode') implies "
  + "defineVariable('ac', value).%resource.repeat(concept).where(code = %ac)"
  + ".exists(property.where(code = 'alternateCode').value = %sc))";

/**
 * csd-6 as fhirpath.js can run it. It cannot parse `.%resource`, and evaluates
 * both sides of `implies`, which would search the whole CodeSystem for every
 * property. Filtering first keeps the result: `implies` evaluates its right
 * side when the left is true or empty, and `allTrue()` keeps exactly those.
 */
const CSD_6_COMPILED = "defineVariable('sc', code).property.where((code = 'alternateCode').allTrue())"
  + ".all(defineVariable('ac', value).select(%resource).repeat(concept).where(code = %ac)"
  + ".exists(property.where(code = 'alternateCode').value = %sc))";

/**
 * R5/R6 sdf-24 and sdf-25 as published, and as fhirpath.js can run them
 * quickly. It evaluates both sides of `and`, so each element would rebuild the
 * list of CodeableReference paths. Splitting `where(A and B)` into
 * `where(A).where(B)` selects the same elements and builds it only for those
 * that pass A.
 */
const SPLIT_WHERE = new Map([
  ["element.where(type.where(code='Reference').exists() and path.endsWith('.reference') and type.targetProfile.exists()"
    + " and (path.substring(0,$this.path.length()-10) in %context.element.where(type.where(code='CodeableReference').exists()).path))"
    + ".exists().not()",
  "element.where(type.where(code='Reference').exists() and path.endsWith('.reference') and type.targetProfile.exists())"
    + ".where(path.substring(0,$this.path.length()-10) in %context.element.where(type.where(code='CodeableReference').exists()).path)"
    + ".exists().not()"],
  ["element.where(type.where(code='CodeableConcept').exists() and path.endsWith('.concept') and binding.exists()"
    + " and (path.substring(0,$this.path.length()-8) in %context.element.where(type.where(code='CodeableReference').exists()).path))"
    + ".exists().not()",
  "element.where(type.where(code='CodeableConcept').exists() and path.endsWith('.concept') and binding.exists())"
    + ".where(path.substring(0,$this.path.length()-8) in %context.element.where(type.where(code='CodeableReference').exists()).path)"
    + ".exists().not()"],
]);

/**
 * The input both invariant caches give fhirpath.compile. csd-6 also resolves
 * `property.value[x]` only when fhirpath.js knows the element type.
 */
export function invariantCompileInput(expression: string, fhirVersion: string) {
  const csd6 = fhirVersion === 'R6' && expression === R6_CSD_6;
  const parseable = csd6 ? CSD_6_COMPILED : SPLIT_WHERE.get(expression) ?? expression;
  const rewritten = rewritePrimitiveComparisons(rewriteCollectionTypeOperators(parseable));
  return csd6 ? { base: 'CodeSystem.concept', expression: rewritten } : rewritten;
}

export type ProfileConformanceLookup = (resource: object, profileUrl: string) => boolean | undefined;

export class ProfileConformanceUnavailableError extends Error {
    constructor(message = 'The requested profile conformance could not be established') {
        super(message);
        this.name = 'ProfileConformanceUnavailableError';
    }
}

/** Both evaluator adapters use the same evidence and singleton contract. */
export function createConformsToFunction(established?: ProfileConformanceLookup) {
    return {
        fn: (inputs: unknown[], args: unknown) => conformsTo(inputs, args, established),
        arity: { 1: ['String'] },
    };
}

export const conformsToFunction = createConformsToFunction();

export function conformsTo(inputs: unknown[], args: unknown, established?: ProfileConformanceLookup): boolean[] {
    // Empty input propagates to empty (vacuously satisfied constraint),
    // matching the HL7 validator, instead of asserting non-conformance.
    if (inputs.length === 0) return [];
    if (inputs.length !== 1) throw new Error('conformsTo() requires a single input element');

    const resource = unwrapFhirPathValue(inputs[0]);
    if (!isObjectRecord(resource)) throw new ProfileConformanceUnavailableError();

    const profileUrl = Array.isArray(args) ? args[0] : args;
    if (typeof profileUrl !== 'string' || profileUrl.length === 0) throw new ProfileConformanceUnavailableError();
    const verdict = established?.(resource, profileUrl);
    if (verdict === undefined) throw new ProfileConformanceUnavailableError();
    return [verdict];
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type ProfileConformanceVerdict = boolean | undefined | 'not-applicable';

/** Undefined means unavailable evidence; not-applicable identifies a different resource type. */
export type ProfileConformanceCheck = ((
  resource: Record<string, unknown>,
  profileUrl: string,
  referencingProfile?: ProfileReferenceSource,
) => Promise<ProfileConformanceVerdict>) & {
  failureIssues?(resource: Record<string, unknown>, profileUrl: string, referencingProfile?: ProfileReferenceSource): ValidationIssue[] | undefined;
  isApplicableTo?: (resourceType: string, profileUrl: string) => Promise<boolean | undefined>;
  isActiveInCycle?: (resource: Record<string, unknown>, profileUrl: string) => boolean;
};


const CONFORMS_TO = /conformsTo\(\s*'([^']+)'\s*\)/g;
const PURE_CONFORMS_TO_DISJUNCTION =
  /^\s*\(?\s*\(?\s*conformsTo\(\s*'[^']+'\s*\)\s*\)?(?:\s+or\s+\(?\s*conformsTo\(\s*'[^']+'\s*\)\s*\)?)+\s*\)?\s*$/;
const MAX_CAPTURE_NODES = 10_000;
const MAX_CACHED_EXPRESSION_LENGTH = 8_192;
const profileReferencesByExpression = new BoundedLruCache<string, readonly string[]>(512);

/**
 * FHIRPath evaluates invariants synchronously, so the profiles they ask
 * conformsTo() about are checked beforehand: for the validated resource and
 * the resources it holds (Bundle entries, contained, Parameters). Pure
 * top-level `conformsTo(A) or conformsTo(B) ...` disjunctions short-circuit
 * once any branch succeeds, avoiding exponential recursion when derived
 * profiles inherit an ancestor's template-union invariant (e.g. CH-EPR PPQM).
 */
export async function precomputeProfileConformance(
  elements: ElementDefinition[],
  resource: unknown,
  check: ProfileConformanceCheck,
  options: { strictUnknown?: boolean } = {},
): Promise<ProfileConformanceLookup | undefined> {
  const eagerUrls = new Set<string>();
  const disjunctionGroups: Array<readonly string[]> = [];
  const seenDisjunctionKeys = new Set<string>();
  const datatypeTargets: { path: string; type: string; references: ReadonlySet<string> }[] = [];
  for (const element of elements) {
    const collected = collectElementProfileReferences(element);
    if (!collected) continue;
    for (const url of collected.eagerUrls) eagerUrls.add(url);
    for (const group of collected.disjunctionGroups) {
      const groupKey = group.join('\0');
      if (!seenDisjunctionKeys.has(groupKey)) {
        seenDisjunctionKeys.add(groupKey);
        disjunctionGroups.push(group);
      }
    }
    const types = [...new Set((element.type ?? []).map(type => type.code))];
    if (types.length === 1 && types[0]) datatypeTargets.push({ path: element.path, type: types[0], references: collected.allUrls });
  }
  if (!eagerUrls.size && !disjunctionGroups.length) return undefined;

  const verdicts = new WeakMap<object, Map<string, boolean | undefined>>();
  const datatypes = new WeakSet<object>();
  const applicability = new Map<string, Map<string, boolean | undefined>>();
  const isApplicableTo = check.isApplicableTo?.bind(check);
  const captured = heldResources(resource);

  const evaluateOne = async (
    held: Record<string, unknown>,
    type: string,
    byProfile: Map<string, boolean | undefined> | undefined,
    url: string,
    evaluated: Map<string, boolean | undefined>,
  ): Promise<boolean | undefined> => {
    if (evaluated.has(url)) return evaluated.get(url);
    if (isApplicableTo && byProfile && !byProfile.has(url)) byProfile.set(url, await isApplicableTo(type, url));
    const conforms = byProfile?.get(url) === false ? 'not-applicable' : await check(held, url);
    const verdict = conforms === undefined ? undefined : conforms === true;
    evaluated.set(url, verdict);
    return verdict;
  };

  for (const held of captured.resources) {
    let byProfile: Map<string, boolean | undefined> | undefined;
    const type = String(held.resourceType);
    if (isApplicableTo) {
      byProfile = applicability.get(type);
      if (!byProfile) { byProfile = new Map(); applicability.set(type, byProfile); }
    }
    const evaluated = new Map<string, boolean | undefined>();
    const shortCircuited = new Set<string>();
    for (const url of eagerUrls) {
      await evaluateOne(held, type, byProfile, url, evaluated);
    }
    for (const group of disjunctionGroups) {
      const ordered = orderDisjunctionCandidates(held, group, check);
      let satisfied = false;
      for (const url of ordered) {
        const verdict = await evaluateOne(held, type, byProfile, url, evaluated);
        if (verdict === true) {
          satisfied = true;
          break;
        }
      }
      if (satisfied) {
        for (const url of group) {
          if (!evaluated.has(url) && !eagerUrls.has(url)) shortCircuited.add(url);
        }
      }
    }
    for (const url of shortCircuited) {
      if (!evaluated.has(url)) evaluated.set(url, false);
    }
    if (evaluated.size > 0) verdicts.set(held, evaluated);
  }
  if (isRecord(resource)) for (const { path, type, references } of datatypeTargets) {
    for (const target of getValidationTargets(resource, path)) {
      const value = target.value;
      if (!isRecord(value) || typeof value.resourceType === 'string') continue;
      datatypes.add(value);
      const typed = copyNumberSources(value, { ...value, resourceType: type });
      for (const url of references) {
        const conforms = await check(typed, url);
        verdicts.set(value, (verdicts.get(value) ?? new Map()).set(url,
          conforms === undefined ? undefined : conforms === true));
      }
    }
  }
  return (node, url) => {
    const known = verdicts.get(node);
    if (captured.truncated && !known?.has(url)) throw new ProfileConformanceUnavailableError(
      'Profile conformance preparation reached its input capture limit',
    );
    if ((options.strictUnknown || datatypes.has(node)) && known?.has(url) && known.get(url) === undefined) throw new ProfileConformanceUnavailableError();
    return known?.get(url);
  };
}

function orderDisjunctionCandidates(
  held: Record<string, unknown>,
  group: readonly string[],
  check: ProfileConformanceCheck,
): string[] {
  const declared = new Set<string>();
  const meta = isRecord(held.meta) ? held.meta : undefined;
  if (Array.isArray(meta?.profile)) {
    for (const entry of meta.profile) {
      if (typeof entry === 'string' && entry.length > 0) declared.add(entry.split('|')[0]);
    }
  }
  const activeFirst: string[] = [];
  const declaredNext: string[] = [];
  const rest: string[] = [];
  for (const url of group) {
    if (check.isActiveInCycle?.(held, url)) activeFirst.push(url);
    else if (declared.has(url.split('|')[0])) declaredNext.push(url);
    else rest.push(url);
  }
  return [...activeFirst, ...declaredNext, ...rest];
}

function collectElementProfileReferences(element: ElementDefinition): {
  eagerUrls: Set<string>;
  disjunctionGroups: Array<readonly string[]>;
  allUrls: Set<string>;
} | undefined {
  let eagerUrls: Set<string> | undefined;
  let disjunctionGroups: Array<readonly string[]> | undefined;
  let allUrls: Set<string> | undefined;
  for (const constraint of element.constraint ?? []) {
    const expression = constraint.expression;
    if (!expression?.includes('conformsTo')) continue;
    let references = profileReferencesByExpression.get(expression);
    if (!references) {
      references = Array.from(expression.matchAll(CONFORMS_TO), match => match[1]);
      if (expression.length <= MAX_CACHED_EXPRESSION_LENGTH) profileReferencesByExpression.set(expression, references);
    }
    if (references.length === 0) continue;
    allUrls ??= new Set();
    for (const url of references) allUrls.add(url);
    if (references.length >= 2 && PURE_CONFORMS_TO_DISJUNCTION.test(expression)) {
      const uniqueGroup = [...new Set(references)];
      if (uniqueGroup.length >= 2) {
        (disjunctionGroups ??= []).push(uniqueGroup);
        continue;
      }
    }
    eagerUrls ??= new Set();
    for (const url of references) eagerUrls.add(url);
  }
  if (!allUrls) return undefined;
  return {
    eagerUrls: eagerUrls ?? new Set(),
    disjunctionGroups: disjunctionGroups ?? [],
    allUrls,
  };
}

/** The qualification operator captures exactly the literal profile requests the evaluator will prepare. */
export function conformanceProfileReferences(elements: ElementDefinition[]): string[] {
  const urls = new Set<string>();
  for (const element of elements) {
    for (const url of elementProfileReferences(element) ?? []) urls.add(url);
  }
  return [...urls];
}

/** Cache only immutable expression text, independent of profile and evaluation context. */
function elementProfileReferences(element: ElementDefinition): Set<string> | undefined {
  let urls: Set<string> | undefined;
  for (const constraint of element.constraint ?? []) {
    const expression = constraint.expression;
    if (!expression?.includes('conformsTo')) continue;
    let references = profileReferencesByExpression.get(expression);
    if (!references) {
      references = Array.from(expression.matchAll(CONFORMS_TO), match => match[1]);
      if (expression.length <= MAX_CACHED_EXPRESSION_LENGTH) profileReferencesByExpression.set(expression, references);
    }
    for (const url of references) (urls ??= new Set()).add(url);
  }
  return urls;
}

function heldResources(resource: unknown) {
  const found: Array<Record<string, unknown>> = [];
  const queue: object[] = [];
  const seen = new WeakSet<object>();
  let truncated = false;
  const enqueue = (value: unknown) => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    if (queue.length >= MAX_CAPTURE_NODES) { truncated = true; return; }
    seen.add(value);
    queue.push(value);
  };
  enqueue(resource);
  for (let index = 0; index < queue.length; index++) {
    const value = queue[index];
    if (Array.isArray(value)) value.forEach(enqueue);
    else if (isRecord(value)) {
      if (typeof value.resourceType === 'string') found.push(value);
      for (const [key, child] of Object.entries(value)) if (key !== 'text') enqueue(child);
    }
  }
  return { resources: found, truncated };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class DecimalSourceUnavailableError extends Error {
  constructor() {
    super('Original decimal representation is unavailable for this FHIRPath conversion');
    this.name = 'DecimalSourceUnavailableError';
  }
}

function unavailableDecimal(value: number) {
  const decimal = fhirpath.FP_Decimal.getDecimal(value);
  unavailableSources.add(decimal);
  return decimal;
}

const unavailableSources = new WeakSet<object>();
const CYCLE_DETECTED = Symbol('CycleDetected');

export function assertDecimalSourceAvailable(values: readonly unknown[]): void {
  const unknownSource = (value: unknown, depth = 0): boolean => {
    if (!value || typeof value !== 'object' || depth > 3) return false;
    if (unavailableSources.has(value)) return true;
    return unknownSource(Reflect.get(value, 'data'), depth + 1) || unknownSource(Reflect.get(value, 'value'), depth + 1);
  };
  if (values.some(value => unknownSource(value))) throw new DecimalSourceUnavailableError();
}

function assignPlainProperty(target: Record<string, unknown>, property: string, value: unknown): void {
  if (property in Object.prototype) {
    Object.defineProperty(target, property, { value, enumerable: true, configurable: true, writable: true });
  } else {
    target[property] = value;
  }
}

/** A validation-local evaluation graph; the caller's FHIR numbers stay numbers. */
export class FhirPathDecimalInput {
  private copies = new WeakMap<object, unknown>();
  private originals = new WeakMap<object, object>();
  private readonly visiting = new Set<object>();

  constructor(private readonly version: 'R4' | 'R5' | 'R6', private readonly rootType?: string) {}

  project<T>(value: T): T {
    const cursor = this.rootType ? createSchemaCursor(this.rootType, this.version) : undefined;
    try {
      return this.visit(value, false, cursor) as T;
    } catch (error: unknown) {
      if (error !== CYCLE_DETECTED) throw error;
      this.copies = new WeakMap<object, unknown>();
      this.originals = new WeakMap<object, object>();
      this.visiting.clear();
      return this.visit(value, true, cursor) as T;
    }
  }

  conformance(lookup?: ProfileConformanceLookup): ProfileConformanceLookup | undefined {
    return lookup ? (node, url) => lookup(this.originals.get(node) ?? node, url) : undefined;
  }

  private visit(
    value: unknown, eager: boolean, cursor?: SchemaCursor, owner?: object, key?: string, type?: string, depth = 0,
  ): unknown {
    if (typeof value === 'number') {
      const lexical = owner && key !== undefined ? numberSource(owner, key, value) : undefined;
      if (lexical !== undefined) return fhirpath.FP_Decimal.getDecimal(lexical);
      return type === 'decimal' && Number.isFinite(value) ? unavailableDecimal(value) : value;
    }
    if (!value || typeof value !== 'object') return value;
    const existing = this.copies.get(value);
    if (existing !== undefined) return existing;
    if (depth > 200) throw new Error('FHIRPath decimal input exceeded depth limit');

    if (!Array.isArray(value)) {
      // Typed FHIRPath nodes and other library objects already have their own
      // semantics. Rebuilding them as plain objects destroys those semantics.
      const prototype: unknown = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) return value;
    }

    if (!eager) {
      if (this.visiting.has(value)) throw CYCLE_DETECTED;
      this.visiting.add(value);
    }
    try {
      return Array.isArray(value)
        ? this.visitArray(value, eager, cursor, type, depth)
        : this.visitObject(value as Record<string, unknown>, eager, cursor, depth);
    } finally {
      if (!eager) this.visiting.delete(value);
    }
  }

  private visitArray(value: unknown[], eager: boolean, cursor: SchemaCursor | undefined, type: string | undefined, depth: number): unknown[] {
    let output: unknown[] | undefined = eager ? [] : undefined;
    if (output) {
      this.copies.set(value, output);
      this.originals.set(output, value);
      copyFhirPrimitiveContext(value, output);
    }
    for (let index = 0; index < value.length; index++) {
      const item = value[index];
      const projected = (typeof item === 'number' || (item !== null && typeof item === 'object'))
        ? this.visit(item, eager, cursor, value, String(index), type, depth + 1)
        : item;
      if (!output && projected !== item) {
        output = value.slice(0, index);
        this.copies.set(value, output);
        this.originals.set(output, value);
        copyFhirPrimitiveContext(value, output);
      }
      if (output) output.push(projected);
    }
    if (!output) {
      this.copies.set(value, value);
      return value;
    }
    return output;
  }

  private visitObject(
    record: Record<string, unknown>, eager: boolean, cursor: SchemaCursor | undefined, depth: number,
  ): Record<string, unknown> {
    if (typeof record.resourceType === 'string') cursor = createSchemaCursor(record.resourceType, this.version);
    const keys = Object.keys(record);
    let output: Record<string, unknown> | undefined = eager ? {} : undefined;
    if (output) {
      this.copies.set(record, output);
      this.originals.set(output, record);
      copyFhirPrimitiveContext(record, output);
    }
    const initLazy = (upto: number): Record<string, unknown> => {
      const created: Record<string, unknown> = {};
      for (let prev = 0; prev < upto; prev++) assignPlainProperty(created, keys[prev], record[keys[prev]]);
      this.copies.set(record, created);
      this.originals.set(created, record);
      copyFhirPrimitiveContext(record, created);
      return created;
    };
    for (let index = 0; index < keys.length; index++) {
      const property = keys[index];
      if (property === '__path__') {
        output ??= initLazy(index);
        continue;
      }
      const child = record[property];
      let projected = child;
      if (typeof child === 'number' || (child !== null && typeof child === 'object')) {
        const resolved = resolveChild(cursor, property);
        projected = this.visit(child, eager, resolved?.next, record, property, resolved?.type, depth + 1);
      }
      if (!output && projected !== child) output = initLazy(index);
      if (output) assignPlainProperty(output, property, projected);
    }
    if (!output) {
      this.copies.set(record, record);
      return record;
    }
    return output;
  }
}

type Compiled = ReturnType<typeof fhirpath.compile<{ async: false; resolveInternalTypes: false }>>;
type InvocationTable = NonNullable<NonNullable<Parameters<Compiled>[2]>['userInvocationTable']>;
type Version = 'R4' | 'R5' | 'R6';
type FunctionName = 'toString' | 'lowBoundary' | 'highBoundary';
const builtins = new Map<string, Compiled>();

function invokeBuiltin(name: FunctionName, inputs: unknown[], version: Version, precision?: unknown): unknown {
  const key = `${version}:${name}:${precision === undefined ? '0' : '1'}`;
  let compiled = builtins.get(key);
  if (!compiled) {
    compiled = fhirpath.compile(`${name}(${precision === undefined ? '' : '%precision'})`,
      getFhirPathModel(version), { async: false, preciseMath: true, resolveInternalTypes: false });
    builtins.set(key, compiled);
  }
  return compiled(inputs, precision === undefined ? {} : { precision }, { traceFn() {} });
}

/** Check only source-dependent functions; quantity construction and arithmetic remain executable. */
export function withDecimalSourceGuards(table: InvocationTable | undefined, version: Version): InvocationTable {
  const boundary = (name: 'lowBoundary' | 'highBoundary'): InvocationTable[string] => ({
    fn: (inputs: unknown[], precision?: unknown) => {
      assertDecimalSourceAvailable(inputs);
      return invokeBuiltin(name, inputs, version, precision);
    }, arity: { 0: [], 1: ['Integer'] }, internalStructures: true,
  });
  return {
    recordsComparisonValue: { fn: comparisonValues, arity: { 0: [] }, internalStructures: true },
    ...(safeNormalizedMatchesFn
      ? { matches: { fn: safeNormalizedMatchesFn, arity: { 1: ['String'], 2: ['String', 'String'] }, internalStructures: true } }
      : {}),
    toString: { fn: (inputs: unknown[]) => {
      assertDecimalSourceAvailable(inputs);
      return invokeBuiltin('toString', inputs, version);
    }, arity: { 0: [] }, internalStructures: true },
    lowBoundary: boundary('lowBoundary'), highBoundary: boundary('highBoundary'),
    ...table,
  };
}
