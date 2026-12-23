import type { ValidationIssue } from '@records-fhir/validation-types';
import fhirpath from 'fhirpath';
import { getValidationTargets } from '../business-rules/element-validation-targets.js';
import { getInvariantFhirPathModel } from '../core/fhirpath-context.js';
import { observeFHIRPathConformanceInputs } from '../core/profile-conformance-reuse.js';
import { isFhirResource } from '../core/profile-loader-utils.js';
import type { Constraint, FhirVersionFamily, StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { FhirPathDecimalInput, rewritePrimitiveComparisons, withDecimalSourceGuards } from './fhirpath-as-operator-rewrite.js';
import { getEvaluationContext, resourceAncestorPath } from './fhirpath-memberof-precheck.js';

export type ConstraintResultStatus = 'passed' | 'failed' | 'non-boolean';

export interface ClassifiedConstraintResult {
  status: ConstraintResultStatus;
  resultTypes: string[];
}

interface ConstraintResultContext {
  constraint: Constraint;
  elementPath: string;
  resourceType: string;
  profileUrl: string;
}

interface InterpretedConstraintResult {
  passed: boolean | null;
  issue: ValidationIssue | null;
}

/**
 * FHIR invariants must evaluate to `true`. An empty collection is not
 * success: in three-valued FHIRPath logic `value.matches(…)` on an identifier
 * without a value, or arithmetic over a non-numeric digit, yields empty, and
 * the reference validator reports the invariant as failed. Arbitrary truthy
 * JavaScript values are not Booleans.
 */
export function classifyConstraintResult(result: unknown): ClassifiedConstraintResult {
  if (result === true) return { status: 'passed', resultTypes: ['boolean'] };
  if (result === false) return { status: 'failed', resultTypes: ['boolean'] };

  if (Array.isArray(result)) {
    if (result.length === 0) return { status: 'failed', resultTypes: [] };
    const resultTypes = [...new Set(result.map(resultType))];
    if (resultTypes.length === 1 && resultTypes[0] === 'boolean') {
      return {
        status: result.every(Boolean) ? 'passed' : 'failed',
        resultTypes,
      };
    }
    return { status: 'non-boolean', resultTypes };
  }

  return {
    status: 'non-boolean',
    resultTypes: [resultType(result)],
  };
}

export function interpretConstraintResult(
  result: unknown,
  { constraint, elementPath, resourceType, profileUrl }: ConstraintResultContext,
): InterpretedConstraintResult {
  const classification = classifyConstraintResult(result);
  if (classification.status !== 'non-boolean') {
    return {
      passed: classification.status === 'passed',
      issue: null,
    };
  }

  return {
    passed: null,
    issue: createValidationIssue({
      code: 'profile-constraint-evaluation-error',
      path: elementPath,
      resourceType,
      profile: profileUrl,
      customMessage: `Constraint '${constraint.key}' did not return a Boolean result`,
      severityOverride: 'information',
      aspectOverride: 'profile',
      ruleId: constraint.key,
      details: {
        expression: constraint.expression,
        constraintKey: constraint.key,
        resultTypes: classification.resultTypes,
        validationComplete: false,
        validationStatus: 'incomplete',
      },
    }),
  };
}

function resultType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/**
 * Core corrections the HL7 reference validator applies to invariant expressions
 * that were published wrongly in the core specifications
 * (org.hl7.fhir.validation FHIRPathExpressionFixer, validator 6.10.0).
 *
 * Evaluating the published text instead diverges from the reference
 * validator in both directions: `ras-2` fails every prediction without a
 * probability, while the published `que-12` misses two enableWhen conditions
 * without enableBehavior. The reference validator's rewrites for dom-6, txt-2
 * and con-3 are left out: specialised Records validators own those keys and
 * they never reach the generic evaluator.
 * Exact regex adaptations retain published PCRE semantics in the Unicode JavaScript evaluator.
 */

type FixerFhirVersion = 'R4' | 'R4B' | 'R5' | 'R6' | string | undefined;

const R4_REF_1 = "reference.startsWith('#').not() or (reference.substring(1).trace('url') in %rootResource.contained.id.trace('ids'))";
const R5_REF_1 = `${R4_REF_1} or (reference='#' and %rootResource!=%resource)`;

const EXPRESSION_FIXES = new Map<string, string>([
  [
    String.raw`toString().matches('^\\S*[\/:?*\\\"<>|]\\S*$').not()`,
    String.raw`toString().matches('^\\S*[\/:?*"<>|]\\S*$').not()`,
  ],
  [
    'probability is decimal implies (probability as decimal) <= 100',
    '(probability.exists() and (probability is decimal)) implies ((probability as decimal) <= 100)',
  ],
  [
    'enableWhen.count() > 2 implies enableBehavior.exists()',
    'enableWhen.count() >= 2 implies enableBehavior.exists()',
  ],
  [
    "generated='generated' implies source.empty()",
    "generation='generated' implies source.empty()",
  ],
  [
    "name.matches('[A-Z]([A-Za-z0-9_]){0,254}')",
    "name.exists() implies name.matches('^[A-Z]([A-Za-z0-9_]){0,254}$')",
  ],
  [
    "url.matches('([^|#])*')",
    "$this.matches('([^|#])*')",
  ],
  [
    "((kind in 'resource' | 'complex-type') and (specialization = 'derivation')) implies differential.element.where((min != 0 and min != 1) or (max != '1' and max != '*')).empty()",
    "((kind in 'resource' | 'complex-type') and (derivation = 'specialization')) implies differential.element.where((min.exists() and min != 0 and min != 1) or (max.exists() and max != '1' and max != '*')).empty()",
  ],
  [
    '(component.empty() and hasMember.empty()) implies (dataAbsentReason or value)',
    '(component.empty() and hasMember.empty()) implies (dataAbsentReason.exists() or value.exists())',
  ],
  [
    'isModifier implies isModifierReason.exists()',
    '(isModifier.exists() and isModifier) implies isModifierReason.exists()',
  ],
  [
    String.raw`(%resource.kind = 'logical' or element.first().path.startsWith(%resource.type)) and (element.tail().not() or  element.tail().all(path.startsWith(%resource.differential.element.first().path.replaceMatches('\\..*','')&'.')))`,
    String.raw`(%resource.kind = 'logical' or element.first().path.startsWith(%resource.type)) and (element.tail().empty() or  element.tail().all(path.startsWith(%resource.differential.element.first().path.replaceMatches('\\..*','')&'.')))`,
  ],
  [
    "differential.element.all(id) and differential.element.id.trace('ids').isDistinct()",
    "differential.element.all(id.exists()) and differential.element.id.trace('ids').isDistinct()",
  ],
  [
    "snapshot.element.all(id) and snapshot.element.id.trace('ids').isDistinct()",
    "snapshot.element.all(id.exists()) and snapshot.element.id.trace('ids').isDistinct()",
  ],
  [
    "(code or value.empty()) and (system.empty() or system = 'urn:iso:std:iso:4217')",
    "(code.exists() or value.empty()) and (system.empty() or system = 'urn:iso:std:iso:4217')",
  ],
  [
    'value.empty() or code!=component.code',
    'value.empty() or (code in component.code).not()',
  ],
  [
    '(code or value.empty()) and (system.empty() or system = %ucum) and (value.empty() or value > 0)',
    '(code.exists() or value.empty()) and (system.empty() or system = %ucum) and (value.empty() or value > 0)',
  ],
  [
    'element.all(definition and min and max)',
    'element.all(definition.exists() and min.exists() and max.exists())',
  ],
  ['telecom or endpoint', 'telecom.exists() or endpoint.exists()'],
  [
    "fullUrl.contains('/_history/').not()",
    "fullUrl.exists() implies fullUrl.contains('/_history/').not()",
  ],
  // ref-1 is empty — and so fails — for a Reference without `reference`.
  [R5_REF_1, `reference.exists() implies (${R5_REF_1})`],
  [R4_REF_1, `reference.exists() implies (reference = '#' or (${R4_REF_1}))`],
  [
    "reference.startsWith('#').not() or (reference.substring(1).trace('url') in %resource.contained.id.trace('ids'))",
    `reference.exists() implies (reference = '#' or (${R4_REF_1}))`,
  ],
  ["searchType implies type = 'string'", "searchType.exists() implies type = 'string'"],
  [
    "abatement.empty() or (abatement as boolean).not()  or clinicalStatus='resolved' or clinicalStatus='remission' or clinicalStatus='inactive'",
    "abatement.empty() or (abatement is boolean).not() or (abatement as boolean).not() or (clinicalStatus = 'resolved') or (clinicalStatus = 'remission') or (clinicalStatus = 'inactive')",
  ],
  [
    '(component.empty() and related.empty()) implies (dataAbsentReason or value)',
    '(component.empty() and related.empty()) implies (dataAbsentReason.exists() or value.exists())',
  ],
]);

const R4_TIMING_OFFSET = "offset.empty() or (when.exists() and ((when in ('C' | 'CM' | 'CD' | 'CV')).not()))";
const R4_RAS_2_FUNCTION_FORM = 'probability is decimal implies probability.as(decimal) <= 100';

const FSH_SYSTEM_ALIAS_LITERALS: Record<string, string> = {
  $loinc: "'http://loinc.org'",
  $sct: "'http://snomed.info/sct'",
  $dgai: "'http://dgai.de'",
  '$ieee-11073': "'urn:iso:std:iso:11073:10101'",
};

/**
 * MII ICU (2026.0.0 / 2027.0.0-ballot.rc1) published `mii-icu-loinc-sct-dgai-ieee11073`
 * with unexpanded FSH aliases (`$loinc`, `$sct`, `$dgai`, `$ieee-11073`), which
 * cause `fhirpath.js` to reject `$l` at lex time. Substitute outside string literals.
 */
function expandPublishedFshSystemAliases(expression: string): string {
  return expression
    .split(/('(?:[^'\\]|\\.)*'|`[^`]*`)/)
    .map((segment, index) => (index % 2 === 1
      ? segment
      : segment.replace(/\$(?:loinc|sct|dgai|ieee-11073)(?![A-Za-z0-9_-])/g, alias => FSH_SYSTEM_ALIAS_LITERALS[alias] ?? alias)))
    .join('');
}

function isR4Family(fhirVersion: FixerFhirVersion): boolean {
  return fhirVersion === 'R4' || fhirVersion === 'R4B';
}

export function fixKnownInvariantExpression(
  expression: string,
  key: string | undefined,
  fhirVersion: FixerFhirVersion,
): string {
  if (key === 'mii-icu-loinc-sct-dgai-ieee11073') {
    return expandPublishedFshSystemAliases(expression);
  }
  if (key === 'opd-3') {
    if (fhirVersion === 'R5') {
      return "targetProfile.exists() implies (type = 'Reference' or type = 'canonical' or type.memberOf('http://hl7.org/fhir/ValueSet/all-resource-types'))";
    }
    if (isR4Family(fhirVersion)) {
      return "targetProfile.exists() implies (type = 'Reference' or type = 'canonical' or type.memberOf('http://hl7.org/fhir/ValueSet/resource-types'))";
    }
  }
  if (key === 'que-7') {
    return "operator = 'exists' implies (answer is boolean)";
  }
  if (isR4Family(fhirVersion) && expression === R4_TIMING_OFFSET) {
    return "offset.empty() or (when.exists() and when.select($this in ('C' | 'CM' | 'CD' | 'CV')).allFalse())";
  }
  if (fhirVersion !== 'R5' && key === 'eld-19') {
    return String.raw`path.matches('^[^\\s\\.,:;\\\'"\\/|?!@#$%&*()\\[\\]{}]{1,64}(\\.[^\\s\\.,:;\\\'"\\/|?!@#$%&*()\\[\\]{}]{1,64}(\\[x\\])?(\\:[^\\s\\.]+)?)*$')`;
  }
  if (fhirVersion !== 'R5' && key === 'eld-20') {
    return String.raw`path.matches('^[A-Za-z][A-Za-z0-9]*(\\.[a-z][A-Za-z0-9]*(\\[x])?)*$')`;
  }
  if (key === 'ras-2' && expression === R4_RAS_2_FUNCTION_FORM) {
    return `probability.empty() or (${R4_RAS_2_FUNCTION_FORM})`;
  }
  return EXPRESSION_FIXES.get(expression) ?? expression;
}

/**
 * A boundary field belongs to its containing resource; descendants belong to
 * the embedded resource. Inlined type-profile root rules opt into the embedded
 * resource only after matching the referenced profile's root constraint.
 * Undefined when the path does not start at the root.
 */
export function focusResourceOf(
  root: unknown,
  path: string,
  includeSelf = false,
  readContext: (path: string) => unknown = ancestor => getEvaluationContext(root, ancestor),
): unknown {
  if (!isFhirResource(root) || (path !== root.resourceType && !path.startsWith(`${root.resourceType}.`))) return undefined;
  if (includeSelf && path.includes('.')) {
    const self = readContext(path);
    if (isFhirResource(self)) return self;
  }
  const ancestor = resourceAncestorPath(readContext, path);
  return ancestor?.includes('.') ? readContext(ancestor) : root;
}

/** The indexed occurrence proves which embedded resource owns this exact datatype. */
export function focusResourceForDatatype(value: unknown, root: unknown, elementPath?: string) {
  if (!isFhirResource(root)) return undefined;
  if (!elementPath) return root;
  const resources = new Set(getValidationTargets(root, elementPath)
    .filter(target => target.value === value)
    .map(target => focusResourceOf(root, target.fullPath))
    .filter(isFhirResource));
  return resources.size === 1 ? [...resources][0] : undefined;
}

/** A datatype keeps its explicit owner; a resource can contain another resource. */
export function constraintFocusResource(
  resource: unknown,
  rootResource: unknown,
  path: string,
  explicitFocus: unknown,
  includeSelf = false,
  readContext?: (path: string) => unknown,
): unknown {
  if (explicitFocus !== undefined && explicitFocus !== resource) return explicitFocus;
  return resource === rootResource || explicitFocus === resource
    ? focusResourceOf(resource, path, includeSelf, readContext) ?? explicitFocus
    : explicitFocus;
}

export interface SliceProfileConformanceContext {
  fhirVersion?: FhirVersionFamily;
  rootResource?: unknown;
  elementPath?: string;
}

const CORE_INVARIANT = /^(?:ele|ext|dom|txt|ref|qty|per|rng|rat|sqty|ts|tim|dos|cpt|att|cnt|ctc|ide|inv)-\d+$/;

/** An unevaluated invariant cannot prove conformance or rejection. */
export function satisfiesProfileInvariants(
  value: Record<string, unknown>,
  profile: Pick<StructureDefinition, 'snapshot'>,
  context: SliceProfileConformanceContext,
  valuesAtElementPath: (projectedRootValue: unknown, root: string, elementPath: string) => unknown[],
): boolean | undefined {
  const elements = profile.snapshot?.element ?? [];
  const root = elements[0]?.path ?? '';
  const rootResource = isFhirResource(context.rootResource) ? context.rootResource : undefined;
  const resource = isFhirResource(value) ? value : focusResourceForDatatype(value, context.rootResource, context.elementPath);
  const decimalInput = new FhirPathDecimalInput(context.fhirVersion ?? 'R4', root);
  const projectedRoot = decimalInput.project(rootResource);
  const projectedResource = decimalInput.project(resource);
  const projectedValue = decimalInput.project(value);
  // Missing variables stay unbound: FHIRPath then throws and this prepass retains U.
  const environment = {
    ...(projectedResource ? { resource: projectedResource } : {}),
    ...(projectedRoot ? { rootResource: projectedRoot } : {}),
  };
  let unknown = false;
  for (const element of elements) for (const constraint of element.constraint ?? []) {
    if (constraint.severity !== 'error' || !constraint.expression || CORE_INVARIANT.test(constraint.key)) continue;
    for (const instance of valuesAtElementPath(projectedValue, root, element.path)) {
      try {
        // The type lets FHIRPath resolve primitive sidecar extensions such as CH EPR's family qualifier.
        observeFHIRPathConformanceInputs(constraint.expression);
        const rewritten = rewritePrimitiveComparisons(
          fixKnownInvariantExpression(constraint.expression, constraint.key, context.fhirVersion ?? 'R4'),
        );
        const expression = isRecord(instance) ? { base: element.path, expression: rewritten } : rewritten;
        const { status } = classifyConstraintResult(fhirpath.evaluate(
          instance as object, expression, environment, getInvariantFhirPathModel(context.fhirVersion ?? 'R4'),
          { preciseMath: true, userInvocationTable: withDecimalSourceGuards(undefined, context.fhirVersion ?? 'R4') },
        ));
        if (status === 'failed') return false;
        unknown ||= status === 'non-boolean';
      } catch {
        unknown = true;
      }
    }
  }
  return unknown ? undefined : true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function codingMatchesBindingCodes(
  element: unknown,
  bindingCodes: Set<string>,
): boolean {
  return codingMatchesBindingCodesInternal(element, bindingCodes, new WeakSet<object>());
}

function codingMatchesBindingCodesInternal(
  element: unknown,
  bindingCodes: Set<string>,
  visited: WeakSet<object>,
): boolean {
  // A discriminator path ending at a repeating element (e.g. `systemType.coding`)
  // resolves to the raw Coding array; any repetition in the ValueSet selects
  // the slice, matching HL7 validator behaviour.
  if (Array.isArray(element)) {
    if (visited.has(element)) return false;
    visited.add(element);
    return element.some(item =>
      codingMatchesBindingCodesInternal(item, bindingCodes, visited)
    );
  }
  // Primitive `code` / `string` elements (e.g. Bundle.entry.request.method)
  // discriminate via their required binding when the slice carries no
  // fixed/pattern. The instance value has no system, so bare-code entries
  // match directly and system-qualified expansion entries match on the code
  // part — the binding itself implies the system.
  if (typeof element === 'string') {
    if (bindingCodes.has(element)) return true;
    for (const bindingCode of bindingCodes) {
      const separator = bindingCode.lastIndexOf('|');
      if (separator !== -1 && bindingCode.slice(separator + 1) === element) return true;
    }
    return false;
  }
  if (!isObjectRecord(element)) return false;
  if (visited.has(element)) return false;
  visited.add(element);
  if (Array.isArray(element.coding)) {
    return element.coding.some(coding =>
      codingMatchesBindingCodesInternal(coding, bindingCodes, visited)
    );
  }
  const { system, code } = element;
  if (typeof system === 'string' && typeof code === 'string') {
    if (bindingCodes.has(`${system}|${code}`)) return true;

    // ValueSet expansions in package files historically carried both
    // `system|code` and bare `code` entries. For a system-qualified Coding,
    // never let a bare duplicate from another CodeSystem select the slice.
    for (const bindingCode of bindingCodes) {
      if (bindingCode.includes('|')) return false;
    }

    return bindingCodes.has(code);
  }
  if (typeof code === 'string') return bindingCodes.has(code);
  return false;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
