import type { ValidationIssue } from '@records-fhir/validation-types';
import fhirpath from 'fhirpath';
import { z } from 'zod';
import { normalizeFhirReferenceKey } from '../core/fhir-primitive-sidecar.js';
import { getFhirPathModel } from '../core/fhirpath-context.js';
import { isFhirResource, isRecord } from '../core/profile-loader-utils.js';
import { createValidationIssue } from '../issues/index.js';
import { KNOWN_FHIR_RESOURCE_TYPES } from '../reference/reference-resource-types.js';
import { isSafeRegexPattern, normalizeSubstringMatchRegex } from '../utils/safe-regex.js';
import { FhirPathDecimalInput } from './fhirpath-as-operator-rewrite.js';
import { makeTypedResourceNode, unwrapFhirPathValue } from './fhirpath-document-functions.js';
import type { ReferenceResolver } from './slice-preparation-scope.js';

export interface SandboxLimits {
  /** Maximum total characters in the expression. */
  expressionLength?: number;
  /** Maximum number of `name(...)` function calls. */
  functionCallCount?: number;
  /** Maximum parenthesis nesting depth. */
  nestingDepth?: number;
  /** Allow FHIRPath `repeat()` (disabled by default for untrusted user expressions). */
  allowRepeat?: boolean;
}

export interface SandboxResult {
  /** True when every limit was respected. */
  ok: boolean;
  /** Human-readable rejection reason when `ok` is false. */
  reason?: string;
  /** Measured metrics — exposed for ops dashboards / logging. */
  metrics: {
    expressionLength: number;
    functionCallCount: number;
    nestingDepth: number;
  };
}

type SandboxMetrics = SandboxResult['metrics'];

const DEFAULT_LIMITS: Required<SandboxLimits> = {
  expressionLength: 4096,
  functionCallCount: 64,
  nestingDepth: 16,
  allowRepeat: false,
};

/**
 * Statically analyse a FHIRPath expression string against the
 * configured limits.
 *
 * The function-call detector counts identifiers immediately followed
 * by `(`. This catches both built-ins (`where(`, `exists(`,
 * `iif(`, `repeat(`) and user-defined names — the customer's intent
 * doesn't matter; what matters is that an expression with hundreds of
 * `where(...)` calls is treated as suspicious regardless.
 *
 * Identifiers inside string literals are not counted. The walk skips
 * single- and double-quoted spans (with backslash escape handling)
 * because a regex argument like `matches('a(b|c)+d')` should not
 * inflate the function-call count.
 */
export function checkFhirpathSandbox(
  expression: string,
  limits: SandboxLimits = {},
): SandboxResult {
  const max: Required<SandboxLimits> = { ...DEFAULT_LIMITS, ...limits };

  const expressionLength = expression?.length ?? 0;
  const metrics = {
    expressionLength,
    functionCallCount: 0,
    nestingDepth: 0,
  };

  if (typeof expression !== 'string' || expression.length === 0) {
    return {
      ok: false,
      reason: 'Expression is empty',
      metrics,
    };
  }

  if (expressionLength > max.expressionLength) {
    return {
      ok: false,
      reason: `Expression length ${expressionLength} exceeds limit ${max.expressionLength}`,
      metrics,
    };
  }

  const scan = scanExpressionMetrics(expression, max.allowRepeat);
  metrics.functionCallCount = scan.functionCallCount;
  metrics.nestingDepth = scan.nestingDepth;

  if (metrics.functionCallCount > max.functionCallCount) {
    return {
      ok: false,
      reason: `Function-call count ${metrics.functionCallCount} exceeds limit ${max.functionCallCount}`,
      metrics,
    };
  }
  if (metrics.nestingDepth > max.nestingDepth) {
    return {
      ok: false,
      reason: `Nesting depth ${metrics.nestingDepth} exceeds limit ${max.nestingDepth}`,
      metrics,
    };
  }

  if (scan.unsafeRegexReason) {
    return {
      ok: false,
      reason: scan.unsafeRegexReason,
      metrics,
    };
  }

  return { ok: true, metrics };
}

const REGEX_FUNCTIONS = new Set(['matches', 'matchesfull', 'replacematches']);

const FHIRPATH_ESCAPE_MAP: Record<string, string> = {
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

function unescapeFhirPathString(raw: string): string {
  // Decode FHIRPath \uXXXX Unicode escapes and standard control escapes so
  // metacharacters or backticked function names cannot bypass sandbox checks.
  return raw.replace(/\\(?:u([0-9a-fA-F]{4})|(.))/g, (_match, hex: string | undefined, ch: string | undefined) => {
    if (hex !== undefined) return String.fromCharCode(Number.parseInt(hex, 16));
    if (ch !== undefined && Object.hasOwn(FHIRPATH_ESCAPE_MAP, ch)) return FHIRPATH_ESCAPE_MAP[ch];
    return ch ?? '';
  });
}

function hasMalformedUnicodeEscape(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== '\\') continue;
    const next = raw[i + 1];
    if (next === 'u') {
      if (!/^[0-9a-fA-F]{4}$/.test(raw.slice(i + 2, i + 6))) return true;
      i += 5;
    } else {
      i += 1;
    }
  }
  return false;
}

function skipWhitespaceAndComments(expression: string, start: number): number {
  let i = start;
  while (i < expression.length) {
    const ch = expression[i];
    if (/\s/u.test(ch)) {
      i++;
    } else if (ch === '/' && expression[i + 1] === '/') {
      i += 2;
      while (i < expression.length && expression[i] !== '\n' && expression[i] !== '\r') i++;
    } else if (ch === '/' && expression[i + 1] === '*') {
      const end = expression.indexOf('*/', i + 2);
      i = end === -1 ? expression.length : end + 2;
    } else {
      break;
    }
  }
  return i;
}

function validateRegexCallFirstArg(
  expression: string,
  openParenIndex: number,
  fnName = 'matchesfull',
): string | null {
  const argStart = skipWhitespaceAndComments(expression, openParenIndex + 1);
  if (argStart >= expression.length) {
    return 'Regex argument in matches()/matchesFull()/replaceMatches() must be a static string literal';
  }
  const quote = expression[argStart];
  if (quote !== "'" && quote !== '"') {
    return 'Regex argument in matches()/matchesFull()/replaceMatches() must be a static string literal';
  }
  const argEnd = skipQuotedString(expression, argStart, quote);
  if (argEnd > expression.length || expression[argEnd - 1] !== quote) {
    return 'Unterminated regex string literal in matches()/matchesFull()/replaceMatches()';
  }
  const afterArg = skipWhitespaceAndComments(expression, argEnd);
  const delimiter = expression[afterArg];
  if (delimiter !== ')' && delimiter !== ',') {
    return 'Regex argument in matches()/matchesFull()/replaceMatches() must be a single string literal';
  }
  const rawPattern = expression.slice(argStart + 1, argEnd - 1);
  if (hasMalformedUnicodeEscape(rawPattern)) {
    return 'Regex literal in matches()/matchesFull()/replaceMatches() contains a malformed Unicode escape';
  }
  const pattern = unescapeFhirPathString(rawPattern);
  const candidatePattern = fnName === 'matches'
    ? normalizeSubstringMatchRegex(pattern, { dotAll: delimiter === ')' })
    : pattern;
  if (!isSafeRegexPattern(candidatePattern)) {
    return 'Regex literal in matches()/matchesFull()/replaceMatches() is unsafe or exceeds limits';
  }
  return null;
}

function scanExpressionMetrics(
  expression: string,
  allowRepeat = false,
): Pick<SandboxMetrics, 'functionCallCount' | 'nestingDepth'> & { unsafeRegexReason: string | null } {
  let i = 0;
  let depth = 0;
  let nestingDepth = 0;
  let functionCallCount = 0;
  let unsafeRegexReason: string | null = null;

  while (i < expression.length) {
    const ch = expression[i];
    if (ch === '/' && (expression[i + 1] === '/' || expression[i + 1] === '*')) {
      i = skipWhitespaceAndComments(expression, i);
    } else if (ch === "'" || ch === '"') {
      i = skipQuotedString(expression, i, ch);
    } else if (ch === '`') {
      const end = skipQuotedString(expression, i, '`');
      const name = unescapeFhirPathString(expression.slice(i + 1, Math.max(i + 1, end - 1)));
      const nextToken = skipWhitespaceAndComments(expression, end);
      if (expression[nextToken] === '(') {
        functionCallCount++;
        const lowered = name.toLowerCase();
        if (!unsafeRegexReason && !allowRepeat && lowered === 'repeat') {
          unsafeRegexReason = 'FHIRPath repeat() is not allowed in sandboxed expressions';
        } else if (!unsafeRegexReason && REGEX_FUNCTIONS.has(lowered)) {
          unsafeRegexReason = validateRegexCallFirstArg(expression, nextToken, lowered);
        }
      }
      i = end;
    } else if (ch === '(') {
      depth++;
      nestingDepth = Math.max(nestingDepth, depth);
      i++;
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1);
      i++;
    } else if (/[A-Za-z_]/.test(ch)) {
      const result = scanIdentifier(expression, i);
      if (result.isFunctionCall) {
        functionCallCount++;
        const lowered = result.name.toLowerCase();
        if (!unsafeRegexReason && !allowRepeat && lowered === 'repeat') {
          unsafeRegexReason = 'FHIRPath repeat() is not allowed in sandboxed expressions';
        } else if (!unsafeRegexReason && REGEX_FUNCTIONS.has(lowered)) {
          unsafeRegexReason = validateRegexCallFirstArg(expression, result.openParenIndex, lowered);
        }
      }
      i = result.nextIndex;
    } else {
      i++;
    }
  }

  return { functionCallCount, nestingDepth, unsafeRegexReason };
}

function skipQuotedString(expression: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < expression.length) {
    const ch = expression[i];
    if (ch === '\\') {
      i += 2;
    } else if (ch === quote) {
      return i + 1;
    } else {
      i++;
    }
  }
  return i;
}

function scanIdentifier(
  expression: string,
  start: number,
): { name: string; isFunctionCall: boolean; openParenIndex: number; nextIndex: number } {
  let i = start;
  while (i < expression.length && /[A-Za-z0-9_]/.test(expression[i])) i++;
  const nextToken = skipWhitespaceAndComments(expression, i);

  return {
    name: expression.slice(start, i),
    isFunctionCall: expression[nextToken] === '(',
    openParenIndex: nextToken,
    nextIndex: i === start ? i + 1 : i,
  };
}

/** Calendar dates are compared in the policy's named zone, never the host's zone. */
export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function profileBusinessDate(value: unknown, zone: string): string | null {
  if (typeof value !== 'string') return null;
  if (isCalendarDate(value)) return value;
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|([+-])(\d{2}):(\d{2}))$/.exec(value);
  if (!match || !isCalendarDate(match[1]) || Number(match[2]) > 23 || Number(match[3]) > 59
    || Number(match[4]) > 59 || (match[6] && (Number(match[7]) > 14 || Number(match[8]) > 59
      || (Number(match[7]) === 14 && Number(match[8]) !== 0)))) return null;
  const instant = new Date(value);
  if (!Number.isFinite(instant.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone,
    year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(instant);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(entry => entry.type === type)?.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

const calendarDate = z.string().refine(isCalendarDate, 'A complete calendar date is required');
const contextSchema = z.object({
  packages: z.array(z.string().regex(/^[^#]+#[^#]+$/)).min(1),
  validFrom: calendarDate.optional(), validTill: calendarDate.optional(),
}).strict();
export const profileDatePolicySchema = z.object({
  id: z.string().min(1), version: z.string().min(1), sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  fhirVersion: z.enum(['R4', 'R5', 'R6']), timeZone: z.string().min(1), selectedContext: z.string().min(1),
  contexts: z.record(z.string(), contextSchema), rules: z.array(z.object({
    profile: z.string().regex(/^[^|]+\|[^|]+$/), dateExpression: z.string().min(1),
    dateScope: z.enum(['resource', 'enclosing-bundle']).optional(),
    contexts: z.array(z.string()).min(1),
  }).strict()).min(1),
}).strict();

export type ProfileDatePolicy = z.infer<typeof profileDatePolicySchema>;
type PolicyRule = ProfileDatePolicy['rules'][number];
type Compiled = ReturnType<typeof fhirpath.compile<{ async: false }>>;

/** Optional package-context policy; no E-Rezept dates are hard-coded into FHIR. */
export class ProfileDatePolicyValidator {
  private readonly policy: ProfileDatePolicy;
  private readonly contexts: ReadonlyMap<string, ProfileDatePolicy['contexts'][string]>;
  private readonly compiled = new Map<string, Compiled>();
  private readonly packagePins: ReadonlyMap<string, string>;

  constructor(policy: ProfileDatePolicy, packagePins: Readonly<Record<string, string>> = {}) {
    this.policy = profileDatePolicySchema.parse(policy);
    this.contexts = new Map(Object.entries(this.policy.contexts));
    this.packagePins = new Map(Object.entries(packagePins));
    new Intl.DateTimeFormat('en', { timeZone: this.policy.timeZone });
    const selected = this.contexts.get(this.policy.selectedContext);
    if (!selected) throw new Error('Selected profile-date context is absent');
    for (const context of this.contexts.values()) {
      if (context.validFrom && context.validTill && context.validFrom > context.validTill) {
        throw new Error('Profile-date context has an inverted interval');
      }
    }
    for (const identity of selected.packages) {
      const [name, version] = identity.split('#');
      if (this.packagePins.get(name) !== version) throw new Error('Profile-date context does not match pinned packages');
    }
    const profiles = new Set<string>();
    for (const rule of this.policy.rules) {
      if (profiles.has(rule.profile)) throw new Error('Duplicate profile-date rule');
      profiles.add(rule.profile);
      if (rule.contexts.some(id => !this.contexts.has(id))) throw new Error('Profile-date rule names an unknown context');
      const sandbox = checkFhirpathSandbox(rule.dateExpression);
      if (!sandbox.ok) throw new Error(`Unsafe profile-date expression: ${sandbox.reason}`);
      this.compiled.set(rule.profile, fhirpath.compile(rule.dateExpression,
        getFhirPathModel(this.policy.fhirVersion), { async: false }));
    }
  }

  validate(resource: unknown, profileUrl: string, version: 'R4' | 'R5' | 'R6', enclosingBundle?: unknown): ValidationIssue[] {
    if (!isFhirResource(resource) || !isRecord(resource.meta) || !Array.isArray(resource.meta.profile)) return [];
    const declaredProfiles = resource.meta.profile;
    const canonical = profileUrl.split('|')[0];
    const rules = this.policy.rules.filter(rule => rule.profile.split('|')[0] === canonical
      && declaredProfiles.includes(rule.profile));
    return rules.flatMap(rule => this.evaluateRule(resource, rule, version, enclosingBundle));
  }

  private evaluateRule(resource: { resourceType: string }, rule: PolicyRule, version: 'R4' | 'R5' | 'R6', enclosingBundle?: unknown): ValidationIssue[] {
    if (version !== this.policy.fhirVersion) return [this.issue(resource.resourceType, rule, 'model-mismatch', true)];
    const evaluationRoot = rule.dateScope === 'enclosing-bundle' && resource.resourceType !== 'Bundle'
      ? enclosingBundle : resource;
    if (!isFhirResource(evaluationRoot)) return [this.issue(resource.resourceType, rule, 'context-resource-unavailable', true)];
    let values: unknown;
    try { values = this.compiled.get(rule.profile)!(new FhirPathDecimalInput(version).project(evaluationRoot), {}, { traceFn() {} }); }
    catch { return [this.issue(resource.resourceType, rule, 'date-expression-unexecuted', true)]; }
    if (!Array.isArray(values) || values.length !== 1) {
      return [this.issue(resource.resourceType, rule, Array.isArray(values) && values.length === 0
        ? 'date-missing' : 'date-ambiguous', true)];
    }
    const date = profileBusinessDate(values[0], this.policy.timeZone);
    if (date === null) return [this.issue(resource.resourceType, rule, 'date-uninterpretable', true)];
    const eligible = rule.contexts.filter(id => {
      const context = this.contexts.get(id);
      return Boolean(context && (!context.validFrom || date >= context.validFrom) && (!context.validTill || date <= context.validTill));
    });
    if (!eligible.length) return [this.issue(resource.resourceType, rule, 'outside-validity', false)];
    const selected = this.contexts.get(this.policy.selectedContext)!;
    const selectedDateApplies = (!selected.validFrom || date >= selected.validFrom)
      && (!selected.validTill || date <= selected.validTill);
    const packageContextApplies = eligible.includes(this.policy.selectedContext) || eligible.some(id =>
      this.contexts.get(id)?.packages.every(identity => {
        const [name, pinnedVersion] = identity.split('#');
        return this.packagePins.get(name) === pinnedVersion;
      }));
    if (!selectedDateApplies || !packageContextApplies) {
      return [this.issue(resource.resourceType, rule, 'selected-context-not-applicable', true)];
    }
    return [];
  }

  private issue(resourceType: string, rule: PolicyRule, reason: string, incomplete: boolean): ValidationIssue {
    return createValidationIssue({
      code: incomplete ? 'profile-date-policy-incomplete' : 'profile-date-outside-validity',
      path: `${resourceType}.meta.profile`, resourceType, profile: rule.profile,
      severityOverride: incomplete ? 'information' : 'error', aspectOverride: 'profile',
      ruleId: `${this.policy.id}:profile-date`,
      customMessage: incomplete ? 'The profile validity period could not be checked in the selected package context'
        : 'The business date is outside the configured validity periods for the declared profile version',
      details: { reason, dateExpression: rule.dateExpression,
        policy: { id: this.policy.id, version: this.policy.version, sourceSha256: this.policy.sourceSha256,
          fhirVersion: this.policy.fhirVersion, timeZone: this.policy.timeZone, selectedContext: this.policy.selectedContext },
        ...(incomplete ? { validationStatus: 'incomplete', validationComplete: false } : {}),
      },
    });
  }
}

export interface FHIRPathEvaluationContext {
  rootResource: unknown;
  bundle?: unknown;
  referenceResolver?: ReferenceResolver | null;
}

/**
 * Resolve contained and bundle-local FHIR references without remote I/O.
 *
 * The reference validator fetches an absolute http(s) reference it cannot
 * resolve locally, so an invariant such as `provider.all(resolve() is
 * Practitioner)` sees the target's type. Without I/O the type is taken from
 * the URL itself (`…/Practitioner/123`): the stub answers type tests, while
 * content predicates on it stay empty. Relative references that miss the
 * bundle and contained resources yield EMPTY, as they do in the reference
 * validator.
 */
export function resolveFunction(context: FHIRPathEvaluationContext) {
  return {
    // A regular function: fhirpath.js binds the evaluation context to `this`,
    // which the typed-node factory needs to wrap resolved resources.
    fn: function (this: unknown, inputs: unknown[]) {
      const results: unknown[] = [];
      for (const inputNode of inputs) {
        const resolved = resolveSingleReference(inputNode, context);
        if (resolved !== undefined) {
          results.push(makeTypedResourceNode(inputNode, this, resolved));
        }
      }
      return results;
    },
    arity: { 0: [] },
  };
}

function resolveSingleReference(
  inputNode: unknown,
  context: FHIRPathEvaluationContext,
): unknown {
  const reference = unwrapFhirPathValue(inputNode);
  const rawReference = isObjectRecord(reference) ? reference.reference : reference;
  if (typeof rawReference !== 'string' || rawReference.length === 0) return undefined;

  if (rawReference.startsWith('#') && isObjectRecord(context.rootResource)) {
    const containedId = rawReference.slice(1);
    const contained = findContainedById(context.rootResource, containedId);
    if (contained !== undefined) return contained;
    if (context.rootResource.resourceType === 'Bundle' && Array.isArray(context.rootResource.entry)) {
      return resolveContainedInBundleEntry(context.rootResource.entry, reference, containedId);
    }
    return undefined;
  }

  const normalizedReference = normalizeFhirReferenceKey(rawReference);
  // A Bundle's own invariants resolve against its entries, whatever batch it
  // came in (Da Vinci PCT's `Bundle.entry.descendants().reference
  // .all(resolve().exists())`).
  const ownEntries = isObjectRecord(context.rootResource) && context.rootResource.resourceType === 'Bundle'
    ? context.rootResource
    : undefined;
  for (const bundle of [context.bundle, ownEntries]) {
    const target = bundleEntryResource(bundle, rawReference, normalizedReference);
    if (target !== undefined) return target;
  }
  if (context.referenceResolver) {
    const target = resolveWithHost(rawReference, context.referenceResolver);
    if (target !== undefined) return target;
  }
  return absoluteReferenceStub(rawReference, normalizedReference);
}

export function resolveWithHost(reference: string, resolver: ReferenceResolver): unknown {
  const resolved = resolver(reference);
  if (resolved === null || resolved === undefined) return undefined;
  if (isObjectRecord(resolved) && typeof resolved.then === 'function') {
    void Promise.resolve(resolved).catch(() => {});
    throw new Error('FHIRPath reference resolution requires a synchronous resource');
  }
  if (!isObjectRecord(resolved) || typeof resolved.resourceType !== 'string') {
    throw new Error('FHIRPath reference resolver returned an invalid resource');
  }
  return resolved;
}

interface BundleEntryLookupCache {
  entries: readonly unknown[];
  length: number;
  byFullUrl: Map<string, unknown>;
  byTypeId: Map<string, unknown>;
}

const bundleEntryLookupCache = new WeakMap<object, BundleEntryLookupCache>();

function getBundleEntryLookup(bundle: Record<string, unknown>, entries: readonly unknown[]): BundleEntryLookupCache {
  const cached = bundleEntryLookupCache.get(bundle);
  if (cached && cached.entries === entries && cached.length === entries.length) return cached;
  const byFullUrl = new Map<string, unknown>();
  const byTypeId = new Map<string, unknown>();
  for (const entry of entries) {
    if (!isObjectRecord(entry) || !isObjectRecord(entry.resource)) continue;
    const resource = entry.resource;
    if (typeof entry.fullUrl === 'string' && !byFullUrl.has(entry.fullUrl)) {
      byFullUrl.set(entry.fullUrl, resource);
    }
    if (typeof resource.resourceType === 'string' && typeof resource.id === 'string') {
      const key = `${resource.resourceType}/${resource.id}`;
      if (!byTypeId.has(key)) byTypeId.set(key, resource);
    }
  }
  const built: BundleEntryLookupCache = { entries, length: entries.length, byFullUrl, byTypeId };
  bundleEntryLookupCache.set(bundle, built);
  return built;
}

function bundleEntryResource(bundle: unknown, rawReference: string, normalizedReference: string | null): unknown {
  if (!isObjectRecord(bundle) || !Array.isArray(bundle.entry)) return undefined;
  const lookup = getBundleEntryLookup(bundle, bundle.entry);
  const byFullUrl = lookup.byFullUrl.get(rawReference);
  if (byFullUrl !== undefined) return byFullUrl;
  return normalizedReference ? lookup.byTypeId.get(normalizedReference) : undefined;
}

function absoluteReferenceStub(rawReference: string, normalizedReference: string | null): unknown {
  if (!/^https?:\/\//i.test(rawReference) || !normalizedReference) return undefined;
  const [resourceType, id] = normalizedReference.split('/');
  if (!resourceType || !id || !KNOWN_FHIR_RESOURCE_TYPES.has(resourceType)) return undefined;
  return { resourceType, id };
}

function findContainedById(resource: Record<string, unknown>, containedId: string): unknown {
  if (!Array.isArray(resource.contained)) return undefined;
  return resource.contained.find(candidate =>
    isObjectRecord(candidate) && candidate.id === containedId,
  );
}

export function resolveContainedInBundleEntry(
  bundleEntries: readonly unknown[],
  referenceNode: unknown,
  containedId: string,
): unknown {
  if (isObjectRecord(referenceNode)) {
    for (const entry of bundleEntries) {
      if (!isObjectRecord(entry) || !isObjectRecord(entry.resource)) continue;
      if (containsObjectIdentity(entry.resource, referenceNode, new WeakSet())) {
        return findContainedById(entry.resource, containedId);
      }
    }
    return undefined;
  }
  const matches: unknown[] = [];
  for (const entry of bundleEntries) {
    if (!isObjectRecord(entry) || !isObjectRecord(entry.resource)) continue;
    const match = findContainedById(entry.resource, containedId);
    if (match !== undefined) matches.push(match);
  }
  return matches.length === 1 ? matches[0] : undefined;
}

function containsObjectIdentity(
  node: unknown,
  target: object,
  visited: WeakSet<object>,
): boolean {
  if (!node || typeof node !== 'object') return false;
  if (node === target) return true;
  if (visited.has(node)) return false;
  visited.add(node);
  if (Array.isArray(node)) {
    return node.some(item => containsObjectIdentity(item, target, visited));
  }
  return Object.values(node).some(value => containsObjectIdentity(value, target, visited));
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
