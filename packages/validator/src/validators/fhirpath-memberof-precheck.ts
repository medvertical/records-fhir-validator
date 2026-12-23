import fhirpath from 'fhirpath';
import { getValidationTargets } from '../business-rules/element-validation-targets.js';
import { getFhirPathModel, getInvariantFhirPathModel } from '../core/fhirpath-context.js';
import { isFhirResource, type FhirResource } from '../core/profile-loader-utils.js';
import { comparisonValues, invariantCompileInput } from './fhirpath-as-operator-rewrite.js';
import { createMemberOfFunction } from './fhirpath-custom-functions.js';
import { FHIRPathTerminologyUnverifiedError } from './fhirpath-document-functions.js';
import { checkFhirpathSandbox } from './fhirpath-sandbox.js';
import { ValueSetCache } from './valueset-cache.js';
import { ValueSetPackageLoader } from './valueset-package-loader.js';

export interface FHIRPathExpressionCacheStats {
  hits: number;
  misses: number;
  compileErrors: number;
  hitRate: string;
  size: number;
}

type CacheEntry<T> =
  | { kind: 'compiled'; compiled: T }
  | { kind: 'error'; error: Error };

export interface VersionedExpressionCacheOptions<T> {
  maxSize: number;
  keySeparator?: string;
  compile: (expression: string, fhirVersion: 'R4' | 'R5' | 'R6') => T;
  onCompileError?: (expression: string, error: Error) => void;
  errorValue?: (error: Error) => T;
}

export class VersionedExpressionCache<T> {
  private cache: Map<string, CacheEntry<T>> = new Map();
  private hits = 0;
  private misses = 0;
  private compileErrors = 0;
  private readonly keySeparator: string;

  constructor(private readonly options: VersionedExpressionCacheOptions<T>) {
    this.keySeparator = options.keySeparator ?? '|';
  }

  getOrCompile(expression: string, fhirVersion: 'R4' | 'R5' | 'R6' = 'R4'): T {
    const cacheKey = `${fhirVersion}${this.keySeparator}${expression}`;
    const cached = this.cache.get(cacheKey);
    if (cached) {
      this.hits++;
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, cached);
      if (cached.kind === 'error') throw cached.error;
      return cached.compiled;
    }

    this.misses++;
    try {
      const compiled = this.options.compile(expression, fhirVersion);
      this.set(cacheKey, { kind: 'compiled', compiled });
      return compiled;
    } catch (error) {
      this.compileErrors++;
      const cachedError = error instanceof Error ? error : new Error(String(error));
      this.options.onCompileError?.(expression, cachedError);

      if (this.options.errorValue) {
        const compiled = this.options.errorValue(cachedError);
        this.set(cacheKey, { kind: 'compiled', compiled });
        return compiled;
      }

      this.set(cacheKey, { kind: 'error', error: cachedError });
      throw cachedError;
    }
  }

  getStats(): FHIRPathExpressionCacheStats {
    const total = this.hits + this.misses;
    const hitRate = total > 0 ? `${((this.hits / total) * 100).toFixed(1)}%` : '0%';
    return {
      hits: this.hits,
      misses: this.misses,
      compileErrors: this.compileErrors,
      hitRate,
      size: this.cache.size,
    };
  }

  clear(): void {
    this.cache.clear();
    this.hits = 0;
    this.misses = 0;
    this.compileErrors = 0;
  }

  private set(cacheKey: string, entry: CacheEntry<T>): void {
    if (this.cache.size >= this.options.maxSize) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey) this.cache.delete(oldestKey);
    }
    this.cache.set(cacheKey, entry);
  }
}

export interface CombinedFHIRPathCacheStats {
  constraint: FHIRPathExpressionCacheStats;
  sdExecutor: FHIRPathExpressionCacheStats;
  combined: FHIRPathExpressionCacheStats;
}

export function combineFHIRPathCacheStats(
  constraint: FHIRPathExpressionCacheStats,
  sdExecutor: FHIRPathExpressionCacheStats,
): CombinedFHIRPathCacheStats {
  const hits = constraint.hits + sdExecutor.hits;
  const misses = constraint.misses + sdExecutor.misses;
  const total = hits + misses;
  return {
    constraint,
    sdExecutor,
    combined: {
      hits,
      misses,
      compileErrors: constraint.compileErrors + sdExecutor.compileErrors,
      hitRate: total > 0 ? `${((hits / total) * 100).toFixed(1)}%` : '0%',
      size: constraint.size + sdExecutor.size,
    },
  };
}

export function emptyFHIRPathCacheStats(): CombinedFHIRPathCacheStats {
  const empty = (): FHIRPathExpressionCacheStats => ({
    hits: 0,
    misses: 0,
    compileErrors: 0,
    hitRate: '0%',
    size: 0,
  });
  return combineFHIRPathCacheStats(empty(), empty());
}

const SD_FHIRPATH_SANDBOX_LIMITS = {
  expressionLength: 8_192,
  functionCallCount: 128,
  nestingDepth: 24,
  allowRepeat: true,
} as const;

function compileFHIRPathExpression(expression: string, fhirVersion: 'R4' | 'R5' | 'R6') {
  const sandbox = checkFhirpathSandbox(expression, SD_FHIRPATH_SANDBOX_LIMITS);
  if (!sandbox.ok) {
    throw new Error(`Unsafe FHIRPath constraint expression rejected by sandbox: ${sandbox.reason ?? 'limit exceeded'}`);
  }
  return fhirpath.compile(
    invariantCompileInput(expression, fhirVersion),
    getInvariantFhirPathModel(fhirVersion),
    { async: false, preciseMath: true, userInvocationTable: {
      recordsComparisonValue: { fn: comparisonValues, arity: { 0: [] }, internalStructures: true },
      section: { fn: () => [], arity: { 1: ['String'], 2: ['String', 'String'] } },
      entryIn: { fn: () => [], arity: { 1: ['String'] } },
      resourcesIn: { fn: () => [], arity: { 1: ['String'] } },
    } },
  );
}

export type CompiledFHIRPathExpression = ReturnType<typeof compileFHIRPathExpression>;

export interface SynchronousFHIRPathExpressionCache {
  getOrCompile(
    expression: string,
    fhirVersion?: 'R4' | 'R5' | 'R6',
  ): CompiledFHIRPathExpression | null;
}

export class ConstraintExpressionCache {
  private readonly expressions = new VersionedExpressionCache<CompiledFHIRPathExpression>({
    maxSize: 500,
    compile: compileFHIRPathExpression,
  });

  getOrCompile(
    expression: string,
    fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
  ): CompiledFHIRPathExpression {
    return this.expressions.getOrCompile(expression, fhirVersion);
  }

  getStats(): FHIRPathExpressionCacheStats {
    return this.expressions.getStats();
  }

  clear(): void {
    this.expressions.clear();
  }
}

type FhirVersion = 'R4' | 'R5' | 'R6';
type ObjectRecord = Record<string, unknown>;
type ValueSetLoader = Pick<ValueSetPackageLoader, 'loadValueSet' | 'hasIncompleteExpansion'>;

export type MemberOfPrecheckResult = boolean | null;

const MEMBER_OF_EXISTS_PATTERN =
  /^\s*where\s*\(\s*([A-Za-z][A-Za-z0-9_]*(?:\[[A-Za-z0-9_]+\])?(?:\.[A-Za-z][A-Za-z0-9_]*(?:\[[A-Za-z0-9_]+\])?)*)\.memberOf\(\s*'([^']+)'\s*\)\s*\)\.exists\(\)\s*$/;
const VALUE_SET_IN_EXISTS_PATTERN =
  /^\s*where\s*\(\s*([A-Za-z][A-Za-z0-9_]*(?:\[[A-Za-z0-9_]+\])?(?:\.[A-Za-z][A-Za-z0-9_]*(?:\[[A-Za-z0-9_]+\])?)*)\s+in\s+'([^']*\/ValueSet\/[^']+)'\s*\)\.exists\(\)\s*$/;
const OPTIONAL_MEMBER_OF_UNION_PATTERN =
  /^\s*([A-Za-z][A-Za-z0-9_]*(?:\[[A-Za-z0-9_]+\])?(?:\.[A-Za-z][A-Za-z0-9_]*(?:\[[A-Za-z0-9_]+\])?)*)\.empty\(\)\s+or\s+\((.*)\)\s*$/s;

const TRAILING_MEMBER_OF_PATTERN = /^(.*)\.memberOf\(\s*'([^']+)'\s*\)\s*$/s;
type AstNode = { type?: string; text?: string; children?: AstNode[] };

function matchTrailingMemberOf(expression: string): { prefix: string; valueSetUrl: string } | null {
  const match = expression.match(TRAILING_MEMBER_OF_PATTERN);
  const prefix = match?.[1]?.trim();
  if (!match || !prefix) return null;
  try {
    let node = fhirpath.parse(expression) as AstNode | undefined;
    while (node?.type === 'EntireExpression' && node.children?.length === 1) node = node.children[0];
    if (node?.type !== 'InvocationExpression' || node.children?.[1]?.type !== 'FunctionInvocation' || node.children[1].text !== 'memberOf') return null;
  } catch { return null; }
  return { prefix, valueSetUrl: match[2] };
}

/** Evaluates `where(path.memberOf('ValueSet')).exists()` against local package ValueSets. */
export async function evaluateSimpleMemberOfExists(
  expression: string,
  resource: unknown,
  resourceType: string,
  loader: ValueSetLoader,
  fhirVersion: FhirVersion = 'R4',
  deferUnavailableTerminology = false,
): Promise<MemberOfPrecheckResult> {
  const match = expression.match(MEMBER_OF_EXISTS_PATTERN) ?? expression.match(VALUE_SET_IN_EXISTS_PATTERN);
  if (!match) return null;

  const rawPath = stripResourcePrefix(match[1], resourceType);
  const valueSetUrl = match[2];
  const values = getValuesAtPath(resource, rawPath);
  if (values.length === 0) return false;

  const codes = await loader.loadValueSet(valueSetUrl, fhirVersion);
  if (!codes || codes.length === 0) {
    if (deferUnavailableTerminology) return null;
    throw new FHIRPathTerminologyUnverifiedError(`ValueSet '${valueSetUrl}' membership could not be verified from local evidence`);
  }

  const acceptedCodes = new Set(codes);
  if (values.some(value => valueMatchesAcceptedCode(value, acceptedCodes))) return true;
  return verifyLocalMembershipMiss(false, [valueSetUrl], loader, fhirVersion, deferUnavailableTerminology);
}

/** Declared expansion totals must not turn a partial local miss into a clinical failure. */
export async function evaluateCachedMemberOf(
  expression: string,
  context: unknown,
  cache: ValueSetCache,
  loader: ValueSetLoader,
  fhirVersion: FhirVersion,
  deferUnavailableTerminology: boolean,
  expressionCache?: SynchronousFHIRPathExpressionCache,
): Promise<MemberOfPrecheckResult> {
  const result = evaluateTrailingMemberOf(expression, context, fhirVersion, cache, expressionCache)
    ?? evaluateOptionalMemberOfUnion(expression, context, cache, fhirVersion, expressionCache);
  const trailing = matchTrailingMemberOf(expression);
  const optional = parseOptionalMemberOfUnion(expression);
  const valueSetUrls = trailing ? [trailing.valueSetUrl] : optional?.valueSetUrls ?? [];
  if (result === null && !deferUnavailableTerminology
    && (trailing || optional)) {
    throw new FHIRPathTerminologyUnverifiedError(
      `ValueSet membership could not be verified from local evidence for ${valueSetUrls.join(', ')}`,
    );
  }
  return verifyLocalMembershipMiss(result, valueSetUrls, loader, fhirVersion, deferUnavailableTerminology);
}

async function verifyLocalMembershipMiss(
  result: MemberOfPrecheckResult,
  valueSetUrls: string[],
  loader: ValueSetLoader,
  fhirVersion: FhirVersion,
  deferUnavailableTerminology: boolean,
): Promise<MemberOfPrecheckResult> {
  if (result !== false) return result;
  for (const valueSetUrl of valueSetUrls) {
    if (!await loader.hasIncompleteExpansion(valueSetUrl, fhirVersion)) continue;
    if (deferUnavailableTerminology) return null;
    throw new FHIRPathTerminologyUnverifiedError(
      `ValueSet '${valueSetUrl}' membership could not be verified from an incomplete local expansion`,
    );
  }
  return false;
}

/**
 * Some published IGs use `code in '.../ValueSet/...'` as shorthand even
 * though standard FHIRPath `in` is collection membership, not terminology
 * membership. Preserve that established compatibility shape while routing it
 * through the same scoped async memberOf resolver on a cold cache.
 */
export function rewriteLegacyValueSetInExists(expression: string): string {
  const match = expression.match(VALUE_SET_IN_EXISTS_PATTERN);
  return match
    ? `where(${match[1]}.memberOf('${match[2]}')).exists()`
    : expression;
}

/**
 * The synchronous expression cache cannot invoke fhirpath.js's async memberOf.
 * Splitting its trailing call lets the FHIRPath model select the prefix values
 * before local membership evaluation. Empty selections satisfy constraints;
 * unknown membership remains null for the caller to defer or mark incomplete.
 */
export function evaluateTrailingMemberOf(
  expression: string,
  resource: unknown,
  fhirVersion: FhirVersion = 'R4',
  cache: ValueSetCache = new ValueSetCache(),
  expressionCache: SynchronousFHIRPathExpressionCache = new ConstraintExpressionCache(),
): MemberOfPrecheckResult {
  const trailing = matchTrailingMemberOf(expression);
  if (!trailing) return null;
  const { prefix: prefixExpression, valueSetUrl } = trailing;

  let selectedValues: unknown[];
  try {
    const compiled = expressionCache.getOrCompile(prefixExpression, fhirVersion);
    if (!compiled) return null;
    const result = compiled(resource, { resource, rootResource: resource }, { traceFn: () => {} });
    selectedValues = Array.isArray(result) ? result : result == null ? [] : [result];
  } catch {
    // Prefix itself uses something we can't evaluate synchronously — let the
    // caller handle the full expression (and its eventual skip).
    return null;
  }

  // No values selected → FHIRPath constraints are vacuously satisfied.
  if (selectedValues.length === 0) return true;

  let sawDeterminate = false;
  let sawUndetermined = false;
  for (const value of selectedValues) {
    const outcome = createMemberOfFunction(cache).fn([value], [valueSetUrl]);
    if (!Array.isArray(outcome) || outcome.length === 0) {
      sawUndetermined = true;
      continue;
    }
    sawDeterminate = true;
    if (outcome[0] === false) return false;
  }

  return sawDeterminate && !sawUndetermined ? true : null;
}

/** Evaluate optional membership on the already resolved element context. */
export function evaluateOptionalMemberOfUnion(
  expression: string,
  context: unknown,
  cache: ValueSetCache = new ValueSetCache(),
  fhirVersion: FhirVersion = 'R4',
  expressionCache: SynchronousFHIRPathExpressionCache = new ConstraintExpressionCache(),
): MemberOfPrecheckResult {
  const selected = selectOptionalMemberOfUnion(expression, context, fhirVersion, expressionCache);
  if (!selected) return null;
  const { values, valueSetUrls } = selected;
  if (values.length === 0) return true;

  let sawUndetermined = false;
  for (const value of values) {
    let unknownAlternative = false;
    let matchedAnyValueSet = false;

    for (const valueSetUrl of valueSetUrls) {
      const outcome = createMemberOfFunction(cache).fn([value], [valueSetUrl]);
      if (!Array.isArray(outcome) || outcome.length === 0) {
        unknownAlternative = true;
        continue;
      }
      if (outcome[0] === true) {
        matchedAnyValueSet = true;
        break;
      }
    }

    if (matchedAnyValueSet) continue;
    if (!unknownAlternative) return false;
    sawUndetermined = true;
  }

  return sawUndetermined ? null : true;
}

export function isOptionalMemberOfUnion(expression: string): boolean {
  return parseOptionalMemberOfUnion(expression) !== null;
}

export function selectOptionalMemberOfUnion(
  expression: string,
  context: unknown,
  fhirVersion: FhirVersion,
  expressionCache: SynchronousFHIRPathExpressionCache = new ConstraintExpressionCache(),
): { values: unknown[]; valueSetUrls: string[] } | null {
  const parsed = parseOptionalMemberOfUnion(expression);
  if (!parsed) return null;
  // Indexers select FHIRPath collections, including singleton primitive values.
  try {
    const compiled = expressionCache.getOrCompile(parsed.path, fhirVersion);
    if (!compiled) return null;
    const selected = compiled(context, { resource: context, rootResource: context }, { traceFn: () => {} });
    const values = Array.isArray(selected) ? selected : selected == null ? [] : [selected];
    // The compiler's output drops primitive nodes without values. Defer to the
    // whole expression when that would hide present metadata-only elements.
    const count = expressionCache.getOrCompile(`(${parsed.path}).count()`, fhirVersion);
    if (!count || count(context, { resource: context, rootResource: context }, { traceFn: () => {} })[0] !== values.length) {
      return null;
    }
    return { values, valueSetUrls: parsed.valueSetUrls };
  } catch {
    return null;
  }
}

function parseOptionalMemberOfUnion(
  expression: string,
): { path: string; valueSetUrls: string[] } | null {
  const match = expression.match(OPTIONAL_MEMBER_OF_UNION_PATTERN);
  if (!match) return null;

  const path = match[1];
  const body = match[2].trim();
  const valueSetUrls: string[] = [];
  const memberOfParts = body.split(/\s+or\s+/);
  const pathPattern = escapeRegExp(path);
  const memberOfPattern = new RegExp(`^${pathPattern}\\.memberOf\\(\\s*'([^']+)'\\s*\\)$`);

  for (const part of memberOfParts) {
    const partMatch = part.trim().match(memberOfPattern);
    if (!partMatch) return null;
    valueSetUrls.push(partMatch[1]);
  }

  return valueSetUrls.length > 0 ? { path, valueSetUrls } : null;
}

function stripResourcePrefix(path: string, resourceType: string): string {
  return path === resourceType
    ? ''
    : path.startsWith(`${resourceType}.`)
      ? path.slice(resourceType.length + 1)
      : path;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getValuesAtPath(resource: unknown, path: string): unknown[] {
  if (!path) return [resource];

  let values: unknown[] = [resource];
  for (const segment of path.split('.')) {
    values = values.flatMap(value => getChildValues(value, segment));
    if (values.length === 0) break;
  }
  return values;
}

function getChildValues(value: unknown, segment: string): unknown[] {
  const indexMatch = segment.match(/^(.+)\[(\d+)\]$/);
  const children: unknown[] = [];
  const pending: unknown[] = [value];
  const visitedArrays = new WeakSet<unknown[]>();

  while (pending.length > 0) {
    const current = pending.pop();
    if (Array.isArray(current)) {
      if (visitedArrays.has(current)) continue;
      visitedArrays.add(current);
      for (let index = current.length - 1; index >= 0; index -= 1) {
        pending.push(current[index]);
      }
      continue;
    }
    if (!isObjectRecord(current)) continue;

    if (indexMatch) {
      const child = current[indexMatch[1]];
      const index = Number(indexMatch[2]);
      if (Array.isArray(child) && child[index] !== undefined) children.push(child[index]);
      continue;
    }

    const child = current[segment];
    if (child === undefined || child === null) continue;
    if (Array.isArray(child)) children.push(...child);
    else children.push(child);
  }

  return children;
}

function valueMatchesAcceptedCode(value: unknown, acceptedCodes: Set<string>): boolean {
  if (typeof value === 'string') return acceptedCodes.has(value);
  if (!isObjectRecord(value)) return false;

  if (typeof value.code === 'string') {
    return codingMatchesAcceptedCode(value, acceptedCodes);
  }

  if (Array.isArray(value.coding)) {
    return value.coding.some(coding => codingMatchesAcceptedCode(coding, acceptedCodes));
  }

  return false;
}

function codingMatchesAcceptedCode(coding: unknown, acceptedCodes: Set<string>): boolean {
  if (!isObjectRecord(coding) || typeof coding.code !== 'string') return false;
  const bareCode = coding.code;
  const systemCode = typeof coding.system === 'string'
    ? `${coding.system}|${coding.code}`
    : null;
  return systemCode !== null ? acceptedCodes.has(systemCode) : acceptedCodes.has(bareCode);
}

function isObjectRecord(value: unknown): value is ObjectRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const resourceAncestors = new WeakMap<(path: string) => unknown, Map<string, string | null>>();

/**
 * The nearest proper ancestor of `path` ("A.b[0].c" → "A.b[0]", then "A") whose
 * value is a resource, or undefined. Answers are kept while `readContext` lives,
 * so siblings share their parents' answers instead of walking up again.
 */
export function resourceAncestorPath(readContext: (path: string) => unknown, path: string): string | undefined {
  let nearest = resourceAncestors.get(readContext);
  if (!nearest) resourceAncestors.set(readContext, nearest = new Map());
  const unresolved: string[] = [];
  let found: string | null = null;
  for (let dot = path.lastIndexOf('.'); dot > 0; dot = path.lastIndexOf('.', dot - 1)) {
    const parent = path.slice(0, dot);
    const known = nearest.get(parent);
    if (known !== undefined) { found = known; break; }
    unresolved.push(parent);
    if (isFhirResource(readContext(parent))) { found = parent; break; }
  }
  for (const parent of unresolved) nearest.set(parent, found);
  return found ?? undefined;
}

export function getEvaluationContext(
  resource: unknown,
  elementPath: string,
  getTargets: typeof getValidationTargets = getValidationTargets,
): unknown {
  const values = getTargets(resource, elementPath)
    .map(target => target.value)
    .filter(isPresent);

  if (values.length === 0) return undefined;
  return values.length === 1 ? values[0] : values;
}

export function elementExistsInResource(
  resource: unknown,
  elementPath: string,
  getTargets: typeof getValidationTargets = getValidationTargets,
): boolean {
  if (!elementPath) return false;
  return getTargets(resource, elementPath)
    .some(target => isPresent(target.value));
}

export function hasEmptyBackboneElement(
  resource: unknown,
  elementPath: string,
  getTargets: typeof getValidationTargets = getValidationTargets,
): boolean {
  if (!elementPath) return false;
  return getTargets(resource, elementPath)
    .some(target => isEmptyBackboneValue(target.value));
}

function isEmptyBackboneValue(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 0 || keys.every(key => isEmptyChildValue(value[key]));
}

function isEmptyChildValue(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (Array.isArray(value)) return value.length === 0;
  return isRecord(value) && Object.keys(value).length === 0;
}

function isPresent<T>(value: T | null | undefined): value is T {
  return value !== undefined && value !== null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * FHIRPath Type-Literal Preprocessor
 * ----------------------------------
 *
 * fhirpath.js evaluates expressions against raw JavaScript values. Raw objects
 * have no FHIR TypeInfo, so queries like `%context.type().name = 'Reference'`
 * resolve the `.type()` call to `{name: 'Object', namespace: 'System'}`,
 * regardless of the actual FHIR element type — and the constraint
 * silently fails.
 *
 * This preprocessor runs before `fhirpath.compile` / `fhirpath.evaluate` and
 * substitutes the three common type-literal patterns with boolean constants,
 * using the FHIR element type information that we already have from the
 * owning StructureDefinition:
 *
 *   %context.type().name       = 'X'  →  true | false
 *   %resource.type().name      = 'X'  →  true | false
 *   %rootResource.type().name  = 'X'  →  true | false
 *
 *   %context.type().name       in (...)  →  true | false
 *   %resource.type().name      in (...)  →  true | false
 *   %rootResource.type().name  in (...)  →  true | false
 *
 *   $this is X   →  true | false   (when the element type is known and no
 *                                   iterator function rebinds `$this`)
 *
 * The `is` substitution matters for choice elements: fhirpath.js types a bare
 * `effectiveDateTime` value as System.String, so `$this is dateTime` yields
 * false even when the instance IS a dateTime — which inverts xor/implies
 * invariants (e.g. au-core-obs-02) into spurious violations.
 *
 * Anything we can't resolve is left untouched so fhirpath.js can keep
 * evaluating. The substitution is **lossless for correct expressions** —
 * the same boolean is what fhirpath.js would compute if it had TypeInfo.
 */

export interface PreprocessContext {
  /** The FHIR element's declared type (e.g. 'Reference', 'HumanName',
   *  'Practitioner' when typed by a profile). `null` when the element has
   *  no declared type or a polymorphic/abstract type. */
  elementType: string | null;
  /** The containing resource's type — `%resource`. */
  resourceType: string;
  /** The outermost (non-contained) resource's type — `%rootResource`. */
  rootResourceType: string;
  /** Release whose element types resolve paths below the context. */
  fhirVersion?: 'R4' | 'R5' | 'R6';
}

/**
 * Resolve the concrete types behind the FHIRPath environment variables for a
 * particular validation target. `%resource` is the nearest resource that
 * contains the target, while `%rootResource` always remains the outer input.
 */
export function resolveTypeLiteralContext(
  rootResource: FhirResource,
  elementPath: string,
  declaredElementType: string | null,
  fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
  readContext: (path: string) => unknown = path => getEvaluationContext(rootResource, path),
): PreprocessContext {
  const evaluationContext = readContext(elementPath);
  let concreteContextType = isFhirResource(evaluationContext)
    ? evaluationContext.resourceType
    : declaredElementType;

  const pathSegments = elementPath.split('.');
  let containingResourceType = rootResource.resourceType;
  let containingResourcePathEnd = 1;
  const ancestorPath = pathSegments.length > 1 ? resourceAncestorPath(readContext, elementPath) : elementPath;
  const ancestor = ancestorPath === undefined ? undefined : readContext(ancestorPath);
  if (isFhirResource(ancestor)) {
    containingResourceType = ancestor.resourceType;
    containingResourcePathEnd = ancestorPath!.split('.').length;
  }

  if (!concreteContextType) {
    const relativePath = pathSegments
      .slice(containingResourcePathEnd)
      .map(segment => segment.replace(/\[\d+\]$/g, ''))
      .join('.');
    const modelPath = relativePath
      ? `${containingResourceType}.${relativePath}`
      : containingResourceType;
    const path2Type = getFhirPathModel(fhirVersion).path2Type as Record<string, string>;
    concreteContextType = Object.hasOwn(path2Type, modelPath) ? path2Type[modelPath] : null;
  }

  return {
    elementType: concreteContextType,
    resourceType: containingResourceType,
    rootResourceType: rootResource.resourceType,
    fhirVersion,
  };
}

const CONTEXT_TYPE = /%context\s*\.\s*type\s*\(\s*\)\s*\.\s*name/g;
const RESOURCE_TYPE = /%resource\s*\.\s*type\s*\(\s*\)\s*\.\s*name/g;
const ROOT_RESOURCE_TYPE = /%rootResource\s*\.\s*type\s*\(\s*\)\s*\.\s*name/g;

/**
 * Preprocess a FHIRPath expression, substituting the three supported
 * type-literal patterns with boolean constants derived from `ctx`.
 */
export function preprocessTypeLiterals(
  expression: string,
  ctx: PreprocessContext,
): string {
  if (!expression) return expression;

  let result = expression;
  result = substituteEquality(result, CONTEXT_TYPE, ctx.elementType);
  result = substituteEquality(result, RESOURCE_TYPE, ctx.resourceType);
  result = substituteEquality(result, ROOT_RESOURCE_TYPE, ctx.rootResourceType);
  result = substituteMembership(result, CONTEXT_TYPE, ctx.elementType);
  result = substituteMembership(result, RESOURCE_TYPE, ctx.resourceType);
  result = substituteMembership(result, ROOT_RESOURCE_TYPE, ctx.rootResourceType);
  result = substituteThisTypeTests(result, ctx.elementType);
  if ((ctx.fhirVersion ?? 'R4') === 'R4') {
    result = substituteSystemPrimitiveCasts(result);
  }
  result = substitutePrimitiveValue(result, ctx.elementType);
  result = substituteNestedPrimitiveValue(result, ctx.elementType, ctx.fhirVersion);
  return result;
}

const SYSTEM_PRIMITIVE_CAST_INFIX = /\s+as\s+(?:System\.)?(String|Boolean|Integer|Decimal|DateTime|Time)\b/g;
const SYSTEM_PRIMITIVE_CAST_CALL = /\.as\s*\(\s*(?:System\.)?(String|Boolean|Integer|Decimal|DateTime|Time)\s*\)/g;

/**
 * Normalize System primitive `as` casts (`as String`, `.as(Integer)`) to `.ofType(...)`
 * for R4 compatibility (R4 tolerated `as String` on FHIR primitive elements such as
 * `Extension.value`; FHIR R5 / FHIRPath 2.0 strict typing requires `as string`, so
 * R5+ must leave `as String` unrewritten and fail on type mismatch).
 */
function substituteSystemPrimitiveCasts(expression: string): string {
  if (!expression.includes('as')) return expression;
  return expression.split(/('(?:[^'\\]|\\.)*'|`[^`]*`)/).map((segment, index) => (index % 2 === 1
    ? segment
    : segment
        .replace(SYSTEM_PRIMITIVE_CAST_INFIX, '.ofType($1)')
        .replace(SYSTEM_PRIMITIVE_CAST_CALL, '.ofType($1)'))).join('');
}

const FHIR_PRIMITIVE_TYPES = new Set([
  'base64Binary', 'boolean', 'canonical', 'code', 'date', 'dateTime', 'decimal', 'id', 'instant', 'integer',
  'integer64', 'markdown', 'oid', 'positiveInt', 'string', 'time', 'unsignedInt', 'uri', 'url', 'uuid',
]);

/**
 * On a primitive element the reference validator reads `value` as the
 * primitive's own value (Da Vinci RA's ra-3, `value.startsWith(…)` on a
 * valueString). fhirpath.js knows no such child, so the invariant would yield
 * nothing and count as failed; `$this` is that value.
 */
function substitutePrimitiveValue(expression: string, elementType: string | null): string {
  if (elementType === null || !FHIR_PRIMITIVE_TYPES.has(elementType)) return expression;
  return expression.split(/('(?:[^'\\]|\\.)*'|`[^`]*`)/).map((segment, index) => (index % 2 === 1
    ? segment
    : segment.replace(/\$this\.value\b/g, '$$this').replace(/(^|[^\w.$%])value\b(?!\s*\()/g, '$1$$this'))).join('');
}

/**
 * The same holds for a path from the context that ends on a primitive (NO
 * Basis' inv-1, `actor.type.value = 'Patient'` on a Reference's uri). Only a
 * path outside function arguments starts at the context, so only there is
 * its type known.
 */
function substituteNestedPrimitiveValue(expression: string, contextType: string | null, fhirVersion: 'R4' | 'R5' | 'R6' = 'R4'): string {
  if (contextType === null || !/\.value\b/.test(expression)) return expression;
  const path2Type = getFhirPathModel(fhirVersion).path2Type as Record<string, string>;
  const typeOf = (segments: string[]) => {
    let owner = contextType;
    let type: string | undefined = contextType;
    for (const segment of segments) {
      type = path2Type[`${owner}.${segment}`];
      if (!type) return undefined;
      owner = type === 'BackboneElement' || type === 'Element' ? `${owner}.${segment}` : type;
    }
    return type;
  };
  const masked = expression.replace(/'(?:[^'\\]|\\.)*'|`[^`]*`/g, literal => ' '.repeat(literal.length));
  const removals: number[] = [];
  for (const match of masked.matchAll(/(^|[^\w.$%])((?:[a-z][A-Za-z0-9]*\.)+)value\b(?!\s*\()/g)) {
    const start = (match.index ?? 0) + match[1].length;
    const chain = match[2].slice(0, -1);
    const type = insideCallArguments(masked, start) ? undefined : typeOf(chain.split('.'));
    if (type && FHIR_PRIMITIVE_TYPES.has(type)) removals.push(start + chain.length);
  }
  return removals.reverse().reduce((text, at) => text.slice(0, at) + text.slice(at + '.value'.length), expression);
}

function insideCallArguments(text: string, index: number): boolean {
  const calls: boolean[] = [];
  for (let position = 0; position < index; position += 1) {
    if (text[position] === '(') calls.push(/\w\s*$/.test(text.slice(0, position)));
    else if (text[position] === ')') calls.pop();
  }
  return calls.includes(true);
}

/**
 * FHIR type names whose `is` outcome we can decide with confidence, plus
 * the specialization chains FHIRPath's `is` honours (code is-a string, …).
 * Abstract bases (Element, Resource) are deliberately absent — anything
 * outside these tables is left for fhirpath.js.
 */
const DECIDABLE_FHIR_TYPES = new Set([
  'base64Binary', 'boolean', 'canonical', 'code', 'date', 'dateTime',
  'decimal', 'id', 'instant', 'integer', 'markdown', 'oid', 'positiveInt',
  'string', 'time', 'unsignedInt', 'uri', 'url', 'uuid',
  'Address', 'Age', 'Annotation', 'Attachment', 'CodeableConcept', 'Coding',
  'ContactPoint', 'Count', 'Distance', 'Duration', 'HumanName', 'Identifier',
  'Money', 'Period', 'Quantity', 'Range', 'Ratio', 'Reference', 'SampledData',
  'Signature', 'SimpleQuantity', 'Timing',
]);

const FHIR_TYPE_ANCESTORS: Record<string, string[]> = {
  code: ['string'], id: ['string'], markdown: ['string'],
  canonical: ['uri'], oid: ['uri'], url: ['uri'], uuid: ['uri'],
  positiveInt: ['integer'], unsignedInt: ['integer'],
  Age: ['Quantity'], Count: ['Quantity'], Distance: ['Quantity'],
  Duration: ['Quantity'], SimpleQuantity: ['Quantity'],
};

const THIS_IS_TYPE = /\$this\s+is\s+(?:FHIR\.)?([A-Za-z][A-Za-z0-9]*)\b/g;
/** Functions whose criteria argument rebinds `$this` to iteration items. */
const THIS_REBINDING_CALL = /\b(?:where|select|all|exists|repeat|aggregate)\s*\(\s*[^)\s]/;

function substituteThisTypeTests(expression: string, elementType: string | null): string {
  if (elementType === null || THIS_REBINDING_CALL.test(expression)) return expression;
  return expression.replace(THIS_IS_TYPE, (full, testedType: string) => {
    if (testedType === elementType) return 'true';
    if (Object.hasOwn(FHIR_TYPE_ANCESTORS, elementType) && FHIR_TYPE_ANCESTORS[elementType].includes(testedType)) return 'true';
    if (DECIDABLE_FHIR_TYPES.has(testedType) && DECIDABLE_FHIR_TYPES.has(elementType)) {
      return 'false';
    }
    return full;
  });
}

function substituteEquality(
  expression: string,
  lhsRegex: RegExp,
  typeValue: string | null,
): string {
  if (typeValue === null) return expression;
  const pattern = new RegExp(
    `${lhsRegex.source}\\s*(=|!=)\\s*'([^']+)'`,
    'g',
  );
  return expression.replace(pattern, (_full, op: string, literal: string) => {
    const equals = literal === typeValue;
    const truth = op === '=' ? equals : !equals;
    return truth ? 'true' : 'false';
  });
}

function substituteMembership(
  expression: string,
  lhsRegex: RegExp,
  typeValue: string | null,
): string {
  if (typeValue === null) return expression;
  const pattern = new RegExp(
    `${lhsRegex.source}\\s+in\\s*\\(([^)]+)\\)`,
    'g',
  );
  return expression.replace(pattern, (_full, list: string) => {
    const names = Array.from(list.matchAll(/'([^']+)'/g)).map(m => m[1]);
    const truth = names.includes(typeValue);
    return truth ? 'true' : 'false';
  });
}

/**
 * Resolve an element's declared FHIR type from a single ElementDefinition.
 * Returns `null` for polymorphic (`[x]`) paths or elements without `type[]`.
 */
export function resolveElementType(
  element: { type?: Array<{ code?: string }>; path?: string } | undefined,
): string | null {
  if (!element?.type || element.type.length === 0) return null;
  if (element.type.length > 1) return null;
  const code = element.type[0].code;
  return code ?? null;
}
