import type { ValidationIssue } from '@records-fhir/validation-types';
import fhirpath from 'fhirpath';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { getFhirPathModel } from '../core/fhirpath-context.js';
import { isRecord } from '../core/profile-loader-utils.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { isAbsoluteExtensionUrl } from './extension-structure-rules.js';
import { checkFhirpathSandbox } from './fhirpath-sandbox.js';
import { evaluateExtensionContextInvariants } from './sd-fhirpath-choice-utils.js';
import { getVersionSpecificRange, isVersionSpecificEntryApplicable, releaseToMajorMinor, type FhirReleaseFamily } from './version-specific-use.js';

/** Loads the StructureDefinition of a resource or datatype by its type name. */
export type TypeDefinitionLookup = (typeName: string) => Promise<StructureDefinition | null>;

const INLINE_STRUCTURE_TYPES = new Set(['BackboneElement', 'Element']);
const MAX_TYPE_HIERARCHY_DEPTH = 8;

/**
 * The names the reference validator knows an element by when it checks where
 * an extension may be used (its NodeStack "logical paths"): the path from the
 * resource root, the target of a contentReference re-entry
 * (`PlanDefinition.action` for a nested action), the element's datatype
 * (`Attachment`), paths rooted at that datatype (`RelatedArtifact.document`),
 * and each of those again under every base type (`Element`,
 * `DomainResource.…`). Null when an element on the way does not resolve to a
 * single definition; the caller then cannot prove a violation.
 */
export async function resolveLogicalPaths(
  resourceType: string,
  elementPath: string,
  lookup: TypeDefinitionLookup,
): Promise<string[] | null> {
  const segments = elementPath.split('.');
  if (segments[0] !== resourceType) return null;
  let definitions = (await lookup(resourceType))?.snapshot?.element;
  if (!definitions) return null;
  let definitionPath = resourceType;
  let logicalPaths = new Set([resourceType]);

  for (let index = 1; index < segments.length; index += 1) {
    const name = segments[index];
    const child = findChildDefinition(definitions, definitionPath, name);
    if (!child) return null;
    const { element, choiceType } = child;
    const tail = element.path.slice(element.path.lastIndexOf('.') + 1);
    const next = new Set<string>();
    for (const parent of logicalPaths) {
      if (!isRealPath(parent, choiceType ? tail : name)) continue;
      if (choiceType) {
        const stem = tail.slice(0, -'[x]'.length);
        next.add(`${parent}.${tail}`);
        next.add(`${parent}.${stem}.ofType(${choiceType})`);
        next.add(`${parent}.${name}`);
      } else {
        next.add(`${parent}.${name}`);
      }
    }

    const isLast = index === segments.length - 1;
    if (element.contentReference) {
      const target = element.contentReference.slice(element.contentReference.indexOf('#') + 1);
      next.add(target);
      definitionPath = target;
    } else {
      const types = choiceType ? [choiceType] : (element.type ?? []).map(type => type.code);
      if (types.length !== 1) return null;
      const [type] = types;
      next.add(type);
      if (INLINE_STRUCTURE_TYPES.has(type)) {
        definitionPath = element.path;
      } else if (!isLast) {
        const datatype = await lookup(type);
        definitions = datatype?.snapshot?.element;
        if (!definitions) return null;
        definitionPath = datatype?.type ?? type;
      }
    }
    logicalPaths = next;
  }
  return expandTypeHierarchy([...logicalPaths], lookup);
}

/**
 * HAPI's `hasElementName`: equal, or `x[x]` answered by `x.ofType(T)`. HAPI
 * compares the paths with `[x]` stripped, so NZ Base's `Patient.deceased`
 * context names the choice element as well.
 */
export function namesElement(logicalPaths: readonly string[], expression: string): boolean {
  const expected = expression.split('.');
  return logicalPaths.some(path => {
    if (path === expression || path.replace(/\[x\]/g, '') === expression) return true;
    const actual = path.split('.');
    let a = 0;
    let e = 0;
    while (a < actual.length && e < expected.length) {
      if (actual[a] !== expected[e]) {
        const stem = expected[e].endsWith('[x]') ? expected[e].slice(0, -3) : null;
        if (stem === null || actual[a] !== stem || !actual[a + 1]?.startsWith('ofType(')) return false;
        a += 1;
      }
      a += 1;
      e += 1;
    }
    return a === actual.length && e === expected.length;
  });
}

function findChildDefinition(
  definitions: ElementDefinition[],
  parentPath: string,
  name: string,
): { element: ElementDefinition; choiceType?: string } | null {
  const unsliced = (element: ElementDefinition) => !element.sliceName && !(element.id ?? '').includes(':');
  const exact = definitions.find(element => element.path === `${parentPath}.${name}` && unsliced(element));
  if (exact) return { element: exact };
  for (const element of definitions) {
    if (!unsliced(element) || !element.path.startsWith(`${parentPath}.`) || !element.path.endsWith('[x]')) continue;
    const stem = element.path.slice(parentPath.length + 1, -3);
    if (stem.includes('.') || !name.startsWith(stem)) continue;
    const suffix = name.slice(stem.length);
    const choiceType = (element.type ?? [])
      .map(type => type.code)
      .find(code => code.toLowerCase() === suffix.toLowerCase());
    if (choiceType) return { element, choiceType };
  }
  return null;
}

/** HAPI NodeStack.isRealPath: abstract bases only own their own elements. */
function isRealPath(parent: string, name: string): boolean {
  if (parent === 'Element') return name === 'id' || name === 'extension';
  if (parent === 'BackboneElement' || parent === 'BackboneType') return name === 'modifierExtension';
  if (parent === 'Resource') return ['id', 'meta', 'implicitRules', 'language'].includes(name);
  if (parent === 'DomainResource') return ['text', 'contained', 'extension', 'modifierExtension'].includes(name);
  return true;
}

async function expandTypeHierarchy(paths: string[], lookup: TypeDefinitionLookup): Promise<string[]> {
  const expanded = new Set(paths);
  for (const path of paths) {
    const dot = path.indexOf('.');
    const head = dot < 0 ? path : path.slice(0, dot);
    const rest = dot < 0 ? '' : path.slice(dot);
    let name: string | undefined = head;
    for (let depth = 0; name && depth < MAX_TYPE_HIERARCHY_DEPTH; depth += 1) {
      if (rest === '' && (name === 'Element' || name === 'Resource' || name === 'Base')) {
        expanded.add('Base');
      }
      const definition = await lookup(name);
      if (!definition) break;
      if (definition.type) {
        expanded.add(`${definition.type}${rest}`);
        if (rest === '' && (definition.type === 'Element' || definition.type === 'Resource' || definition.type === 'Base')) {
          expanded.add('Base');
        }
      }
      const base = definition.baseDefinition?.split('|')[0];
      const baseName = base?.slice(base.lastIndexOf('/') + 1);
      name = baseName && baseName !== name ? baseName : undefined;
    }
  }
  return [...expanded];
}

/** Resolves logical paths once per element path and FHIR version. */
export class ExtensionLogicalPathCache {
  private readonly resolved = new BoundedLruCache<string, readonly string[] | 'unresolved'>(1_024);

  constructor(private readonly sdLoader: Pick<StructureDefinitionLoader, 'loadProfile'>) {}

  async resolve(
    site: { resourceType: string; elementPath: string },
    fhirVersion: 'R4' | 'R5' | 'R6',
  ): Promise<readonly string[] | null> {
    const key = `${fhirVersion}|${site.elementPath}`;
    const cached = this.resolved.get(key);
    if (cached) return cached === 'unresolved' ? null : cached;
    const lookup: TypeDefinitionLookup = async typeName => {
      try {
        return await this.sdLoader.loadProfile(`http://hl7.org/fhir/StructureDefinition/${typeName}`, fhirVersion) ?? null;
      } catch {
        return null;
      }
    };
    const paths = await resolveLogicalPaths(site.resourceType, site.elementPath, lookup);
    this.resolved.set(key, paths ?? 'unresolved');
    return paths;
  }
}

/**
 * Where an extension instance is attached, relative to the nearest enclosing
 * resource (contained resources and Bundle-entry resources start a new root).
 */
export interface ExtensionUsageSite {
  resourceType: string;
  /** Index-free element path from the resource root, e.g. `Patient.name`. */
  elementPath: string;
  attachment: 'resource-root' | 'element' | 'nested-extension';
  parentExtensionUrl?: string;
  /**
   * Every name the element answers to, resolved from its definitions (see
   * extension-logical-paths.ts). Present only when the whole path resolved;
   * element contexts can then be refuted, not just confirmed.
   */
  logicalPaths?: readonly string[];
}

export interface NormalizedExtensionContext {
  type: 'element' | 'fhirpath' | 'extension' | 'unknown';
  expression: string;
}

export type ExtensionContextVerdict = 'allowed' | 'violation' | 'indeterminate';

type EntryVerdict = 'match' | 'no-match' | 'unknown';

export interface ExtensionVersionRestriction {
  kind: 'too-early' | 'too-late';
  bound: string;
  current: string;
}

function formatMajorMinorLabel(version: { major: number; minor: number }): string {
  if (version.major === 4 && version.minor === 0) return 'R4 (v4.0)';
  if (version.major === 4 && version.minor === 3) return 'R4B (v4.3)';
  if (version.major === 5 && version.minor === 0) return 'R5 (v5.0.0)';
  if (version.major === 6 && version.minor === 0) return 'R6 (v6.0)';
  return `v${version.major}.${version.minor}`;
}

/**
 * Checks root-level `version-specific-use` on an extension StructureDefinition
 * against the active FHIR release.
 */
export function checkExtensionVersionRestriction(
  sd: StructureDefinition,
  fhirVersion: FhirReleaseFamily,
): ExtensionVersionRestriction | null {
  const range = getVersionSpecificRange(sd);
  if (!range) return null;
  const current = releaseToMajorMinor(fhirVersion);
  const cmp = (a: { major: number; minor: number }, b: { major: number; minor: number }) =>
    a.major !== b.major ? a.major - b.major : a.minor - b.minor;
  if (range.start && cmp(current, range.start) < 0) {
    return { kind: 'too-early', bound: formatMajorMinorLabel(range.start), current: formatMajorMinorLabel(current) };
  }
  if (range.end && cmp(current, range.end) > 0) {
    return { kind: 'too-late', bound: formatMajorMinorLabel(range.end), current: formatMajorMinorLabel(current) };
  }
  return null;
}

/**
 * Reads the declared usage contexts from an extension StructureDefinition.
 * Supports the R4/R5 shape (`context[].type` + `expression`) and the legacy
 * DSTU3 shape (`contextType` + `context: string[]`) still found in converted
 * packages. Filters `context[].extension` `version-specific-use` entries when
 * `fhirVersion` is provided. Returns null when the definition declares no contexts.
 */
export function extractExtensionContexts(
  sd: StructureDefinition,
  fhirVersion?: FhirReleaseFamily,
): NormalizedExtensionContext[] | null {
  const rawContext = sd.context;
  if (!Array.isArray(rawContext) || rawContext.length === 0) return null;

  if (rawContext.every(entry => typeof entry === 'string')) {
    const legacyType = sd.contextType === 'extension' ? 'extension'
      : sd.contextType === 'resource' || sd.contextType === 'datatype' ? 'element'
        : 'unknown';
    return rawContext.map(expression => ({ type: legacyType, expression: expression as string }));
  }

  const applicable = fhirVersion
    ? rawContext.filter(entry => isVersionSpecificEntryApplicable(entry, fhirVersion))
    : rawContext;

  return applicable.map((entry): NormalizedExtensionContext => {
    if (!isRecord(entry) || typeof entry.expression !== 'string') {
      return { type: 'unknown', expression: '' };
    }
    const entryType = entry.type === 'element' || entry.type === 'fhirpath' || entry.type === 'extension'
      ? entry.type
      : 'unknown';
    return { type: entryType, expression: entry.expression };
  });
}

/**
 * Contexts are OR'd, so a violation requires proving that no entry can match.
 * Any entry this cheap matcher cannot evaluate makes the whole check
 * indeterminate instead of guessing.
 */
export function checkExtensionContextUsage(
  contexts: NormalizedExtensionContext[],
  site: ExtensionUsageSite,
  evaluateFhirPathContext?: (expression: string) => EntryVerdict,
): ExtensionContextVerdict {
  let sawUnknown = false;
  for (const context of contexts) {
    const verdict = matchContextEntry(context, site, evaluateFhirPathContext);
    if (verdict === 'match') return 'allowed';
    if (verdict === 'unknown') sawUnknown = true;
  }
  return sawUnknown ? 'indeterminate' : 'violation';
}

function matchContextEntry(
  context: NormalizedExtensionContext,
  site: ExtensionUsageSite,
  evaluateFhirPathContext?: (expression: string) => EntryVerdict,
): EntryVerdict {
  switch (context.type) {
    case 'element':
      return matchElementExpression(context.expression, site, true);
    case 'extension':
      return site.parentExtensionUrl === context.expression ? 'match' : 'no-match';
    case 'fhirpath':
      return matchFhirPathExpression(context.expression, site, evaluateFhirPathContext);
    default:
      return 'unknown';
  }
}

/** Resource roots that are not DomainResources in any supported FHIR version. */
const NON_DOMAIN_RESOURCES = new Set(['Bundle', 'Parameters', 'Binary']);

/**
 * R5 abstract canonical bases; matching them needs the resource inheritance
 * tree, so usages under them stay unevaluated rather than mis-classified.
 */
const ABSTRACT_RESOURCE_BASES = new Set(['CanonicalResource', 'MetadataResource']);

const SIMPLE_PATH_PATTERN = /^[A-Za-z][A-Za-z0-9]*(\.[A-Za-z][A-Za-z0-9]*(\[x\])?)*$/;

function matchElementExpression(
  expression: string,
  site: ExtensionUsageSite,
  byLogicalPaths = false,
): EntryVerdict {
  // Canonical URLs / logical-model targets are out of scope for this matcher.
  if (expression.includes(':')) return 'unknown';
  if (expression === 'Base' || expression === 'Element' || expression === 'Any' || expression === '*') return 'match';

  if (site.attachment === 'nested-extension') {
    if (expression === 'Extension') return 'match';
    if (byLogicalPaths && site.logicalPaths) {
      return namesElement(site.logicalPaths, expression) ? 'match' : 'no-match';
    }
    return 'unknown';
  }

  const isRoot = site.attachment === 'resource-root';
  if (expression === 'Resource') return isRoot ? 'match' : 'no-match';
  if (expression === 'DomainResource') {
    return isRoot && !NON_DOMAIN_RESOURCES.has(site.resourceType) ? 'match' : 'no-match';
  }
  if (!SIMPLE_PATH_PATTERN.test(expression)) return 'unknown';

  // FHIRPath contexts may name a choice element without [x]
  // (`Observation.value`), which logical paths do not spell; they keep the
  // literal comparison below.
  if (byLogicalPaths && site.logicalPaths && !isRoot && !ABSTRACT_RESOURCE_BASES.has(expression.split('.')[0])) {
    return namesElement(site.logicalPaths, expression) ? 'match' : 'no-match';
  }

  if (!expression.includes('.')) {
    if (!isRoot) {
      // Could name the element's datatype (e.g. HumanName at Patient.name);
      // v1 has no element-type resolution, so stay indeterminate.
      return 'unknown';
    }
    if (ABSTRACT_RESOURCE_BASES.has(expression)) return 'unknown';
    return expression === site.resourceType ? 'match' : 'no-match';
  }

  // Dotted expressions name a nested element, which a resource root never is.
  if (isRoot) return 'no-match';

  const [expressionRoot] = expression.split('.');
  // Datatype-rooted type paths (e.g. Timing.repeat) need element-type
  // resolution to compare against a resource-rooted site path.
  if (expressionRoot !== site.resourceType) return 'unknown';

  // Below the root, literal path equality can prove a match, but a mismatch
  // cannot prove a violation: contentReference re-entries rewrite the
  // definition path (Questionnaire.item.item.answerOption is defined at
  // Questionnaire.item.answerOption), which this matcher does not model.
  return comparePathSegments(expression, site.elementPath) === 'match' ? 'match' : 'unknown';
}

function comparePathSegments(expression: string, elementPath: string): EntryVerdict {
  const expressionSegments = expression.split('.');
  const siteSegments = elementPath.split('.');
  if (expressionSegments.length !== siteSegments.length) return 'no-match';

  let sawChoiceAmbiguity = false;
  for (let i = 0; i < expressionSegments.length; i++) {
    const expected = expressionSegments[i];
    const actual = siteSegments[i];
    if (expected === actual) continue;
    if (expected.endsWith('[x]')) {
      const stem = expected.slice(0, -3);
      if (actual.startsWith(stem) && /^[A-Z]/.test(actual.slice(stem.length))) continue;
      return 'no-match';
    }
    // `Observation.value` vs `Observation.valueQuantity`: the expression may
    // target the choice element without a [x] marker — do not claim a
    // violation on that ambiguity.
    if (actual.startsWith(expected) && /^[A-Z]/.test(actual.slice(expected.length))) {
      sawChoiceAmbiguity = true;
      continue;
    }
    return 'no-match';
  }
  return sawChoiceAmbiguity ? 'unknown' : 'match';
}

/**
 * FHIRPath contexts evaluate plain element-path unions via structural path
 * matching and delegate filter/function expressions (`where(...)`, `ofType(...)`,
 * etc.) to the FHIRPath evaluator when available.
 */
function splitTopLevelUnion(expression: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let quote: string | null = null;
  for (let i = 0; i < expression.length; i++) {
    const ch = expression[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === '(') {
      parenDepth++;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (ch === '|' && parenDepth === 0) {
      parts.push(expression.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(expression.slice(start));
  return parts;
}

function matchFhirPathExpression(
  expression: string,
  site: ExtensionUsageSite,
  evaluateFhirPathContext?: (expression: string) => EntryVerdict,
): EntryVerdict {
  let sawUnknown = false;
  for (const part of splitTopLevelUnion(expression)) {
    const candidate = part.trim();
    if (!SIMPLE_PATH_PATTERN.test(candidate)) {
      const evaluated = evaluateFhirPathContext ? evaluateFhirPathContext(candidate) : 'unknown';
      if (evaluated === 'match') return 'match';
      if (evaluated === 'unknown') sawUnknown = true;
      continue;
    }
    const verdict = matchElementExpression(candidate, site);
    if (verdict === 'match') return 'match';
    if (verdict === 'unknown') sawUnknown = true;
  }
  return sawUnknown ? 'unknown' : 'no-match';
}

/**
 * Cross-version extension URL recognition, mirroring the HL7 Java validator's
 * XVerExtensionManager: URLs of the form
 * `http://hl7.org/fhir/<version>/StructureDefinition/extension-<Type>.<path>`
 * address elements of another FHIR release and are generated on demand by the
 * reference validator rather than shipped as StructureDefinitions, so normal
 * profile resolution can never find them.
 *
 * Plain extensions matching the pattern are treated as known. Modifier
 * extensions are only accepted when the addressed element is flagged
 * `"modifier": true` in the `hl7.fhir.xver-extensions#0.1.0` dataset
 * (`other/xver-paths-<version>.json`) — the same source the Java validator
 * consults — because an unrecognised modifier cannot be safely ignored.
 * Versions absent from that dataset's modifier flags stay unaccepted for
 * modifier use, matching the data-driven Java behaviour. Regenerate the sets
 * below from a newer xver-extensions package, keeping the space-joined
 * alphabetical encoding.
 */

const XVER_EXTENSION_URL_PATTERN =
  /^https?:\/\/hl7\.org\/fhir\/(1\.0|1\.4|3\.0|4\.0|5\.0)\/StructureDefinition\/extension-([A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+(?:\[x\])?)+)$/;

const XVER_MODIFIER_PATHS: Record<string, string> = {
  '1.0':
    'Account.status Address.use AllergyIntolerance.status Appointment.status AppointmentResponse.participantStatus Basic.code CarePlan.activity.detail.prohibited CarePlan.activity.detail.status CarePlan.status ClinicalImpression.status Communication.status CommunicationRequest.status Composition.confidentiality Composition.section.mode Composition.status ConceptMap.element.target.equivalence ConceptMap.status Condition.clinicalStatus Condition.verificationStatus Conformance.status ContactPoint.use Coverage.subscriber DataElement.status Device.status DeviceUseRequest.status DiagnosticOrder.status DiagnosticReport.status DocumentManifest.status DocumentReference.relatesTo DocumentReference.status Encounter.status EpisodeOfCare.status FamilyMemberHistory.status Flag.status Goal.status Group.characteristic.exclude HumanName.use Identifier.use Immunization.status Immunization.wasNotGiven ImplementationGuide.status List.entry.deleted List.mode List.status Location.mode Location.status MedicationAdministration.status MedicationAdministration.wasNotGiven MedicationDispense.status MedicationOrder.status MedicationStatement.status MedicationStatement.wasNotTaken MessageHeader.event MessageHeader.response MessageHeader.response.code NamingSystem.status NutritionOrder.status Observation.status OperationDefinition.status OperationOutcome.issue.severity OrderResponse.orderStatus Organization.active Patient.active Patient.animal Patient.deceased[x] Patient.link Patient.link.other Patient.link.type Person.active Procedure.notPerformed Procedure.status ProcedureRequest.status Quantity.comparator Questionnaire.status QuestionnaireResponse.status ReferralRequest.status Resource.implicitRules SearchParameter.status Specimen.status StructureDefinition.status Subscription.status SupplyDelivery.status SupplyRequest.status TestScript.status ValueSet.status',
  '3.0':
    'Account.status ActivityDefinition.experimental ActivityDefinition.status Address.use AllergyIntolerance.clinicalStatus AllergyIntolerance.verificationStatus Appointment.status AppointmentResponse.participantStatus Basic.code BodySite.active CapabilityStatement.experimental CapabilityStatement.status CarePlan.activity.detail.prohibited CarePlan.activity.detail.status CarePlan.intent CarePlan.status CareTeam.status ChargeItem.status Claim.status ClaimResponse.status ClinicalImpression.status CodeSystem.experimental CodeSystem.status Communication.notDone Communication.status CommunicationRequest.status CompartmentDefinition.experimental CompartmentDefinition.status Composition.confidentiality Composition.section.mode Composition.status ConceptMap.experimental ConceptMap.group.element.target.equivalence ConceptMap.status Condition.clinicalStatus Condition.verificationStatus Consent.status ContactPoint.use Contract.status Coverage.status DataElement.experimental DataElement.status DetectedIssue.status Device.status DeviceRequest.intent DeviceRequest.status DeviceUseStatement.status DiagnosticReport.status DocumentManifest.status DocumentReference.relatesTo DocumentReference.status EligibilityRequest.status EligibilityResponse.status Encounter.status Endpoint.status EnrollmentRequest.status EnrollmentResponse.status EpisodeOfCare.status ExpansionProfile.experimental ExpansionProfile.status ExplanationOfBenefit.status FamilyMemberHistory.estimatedAge FamilyMemberHistory.notDone FamilyMemberHistory.status Flag.status Goal.status GraphDefinition.experimental GraphDefinition.status Group.characteristic.exclude GuidanceResponse.status HealthcareService.active HumanName.use Identifier.use Immunization.notGiven Immunization.status ImplementationGuide.experimental ImplementationGuide.status Library.experimental Library.status List.entry.deleted List.mode List.status Location.mode Location.status Measure.experimental Measure.status MeasureReport.status MedicationAdministration.notGiven MedicationAdministration.status MedicationDispense.status MedicationRequest.intent MedicationRequest.status MedicationRequest.substitution.allowed MedicationStatement.status MedicationStatement.taken MessageDefinition.experimental MessageDefinition.status NamingSystem.status NutritionOrder.status Observation.status OperationDefinition.experimental OperationDefinition.status OperationOutcome.issue.severity Organization.active Patient.active Patient.animal Patient.deceased[x] Patient.link PaymentNotice.status PaymentReconciliation.status Person.active PlanDefinition.experimental PlanDefinition.status Procedure.notDone Procedure.status ProcedureRequest.doNotPerform ProcedureRequest.intent ProcedureRequest.status ProcessRequest.status ProcessResponse.status Quantity.comparator Questionnaire.experimental Questionnaire.item.enableWhen Questionnaire.status QuestionnaireResponse.status ReferralRequest.intent ReferralRequest.status RelatedPerson.active RequestGroup.intent RequestGroup.status ResearchStudy.status ResearchSubject.status Schedule.active SearchParameter.experimental SearchParameter.status ServiceDefinition.experimental ServiceDefinition.status Specimen.status StructureDefinition.experimental StructureDefinition.status StructureMap.experimental StructureMap.status Subscription.status SupplyDelivery.status SupplyRequest.status TestReport.status TestScript.experimental TestScript.status ValueSet.compose.include.filter ValueSet.experimental ValueSet.status VisionPrescription.status',
  '5.0':
    'Account.status ActivityDefinition.doNotPerform ActivityDefinition.status ActorDefinition.status Address.use AdministrableProductDefinition.status AdverseEvent.actuality AdverseEvent.status AllergyIntolerance.clinicalStatus AllergyIntolerance.verificationStatus Appointment.status AppointmentResponse.participantStatus Basic.code BodyStructure.active CanonicalResource.status CapabilityStatement.status CarePlan.intent CarePlan.status CareTeam.status ChargeItem.status ChargeItemDefinition.status Citation.status Claim.status ClaimResponse.status ClinicalImpression.status CodeSystem.status Communication.status CommunicationRequest.doNotPerform CommunicationRequest.intent CommunicationRequest.status CompartmentDefinition.status Composition.status ConceptMap.group.element.target.relationship ConceptMap.group.unmapped.relationship ConceptMap.status Condition.clinicalStatus Condition.verificationStatus ConditionDefinition.status Consent.decision Consent.status ContactPoint.use Contract.status Contract.term.action.doNotPerform Coverage.status CoverageEligibilityRequest.status CoverageEligibilityResponse.status DetectedIssue.status Device.name.display Device.status DeviceDispense.status DeviceRequest.doNotPerform DeviceRequest.intent DeviceRequest.status DeviceUsage.status DiagnosticReport.status DocumentReference.status DomainResource.modifierExtension Encounter.status EncounterHistory.status Endpoint.status EnrollmentRequest.status EnrollmentResponse.status EpisodeOfCare.status EventDefinition.status Evidence.status EvidenceReport.status EvidenceVariable.status ExampleScenario.status ExplanationOfBenefit.status FamilyMemberHistory.status Flag.status FormularyItem.status GenomicStudy.status Goal.lifecycleStatus GraphDefinition.status Group.active GuidanceResponse.status HealthcareService.active HumanName.use Identifier.use ImagingSelection.status ImagingStudy.status Immunization.isSubpotent Immunization.status ImmunizationEvaluation.status ImmunizationRecommendation.recommendation.forecastStatus ImplementationGuide.status Ingredient.status InsurancePlan.status InventoryReport.countType InventoryReport.status Invoice.status Library.status List.entry.deleted List.mode List.status Location.status ManufacturedItemDefinition.status Measure.status MeasureReport.dataUpdateType MeasureReport.improvementNotation MeasureReport.scoring MeasureReport.status Medication.status MedicationAdministration.status MedicationDispense.status MedicationKnowledge.status MedicationRequest.doNotPerform MedicationRequest.intent MedicationRequest.status MedicationStatement.status MedicinalProductDefinition.status MessageDefinition.status NamingSystem.status NutritionIntake.status NutritionOrder.intent NutritionOrder.status NutritionProduct.status Observation.status ObservationDefinition.status OperationDefinition.status Organization.active PackagedProductDefinition.status Patient.active Patient.deceased[x] Patient.link PaymentNotice.status PaymentReconciliation.status Permission.combining Permission.rule.type Person.active PlanDefinition.status Practitioner.active Procedure.status Quantity.comparator Questionnaire.item.enableWhen Questionnaire.status QuestionnaireResponse.status RelatedPerson.active RequestOrchestration.intent RequestOrchestration.status Requirements.status ResearchStudy.status ResearchSubject.status Resource.implicitRules Schedule.active SearchParameter.status ServiceRequest.doNotPerform ServiceRequest.intent ServiceRequest.status Specimen.status SpecimenDefinition.status StructureDefinition.status StructureMap.status Subscription.status SubscriptionStatus.type SubscriptionTopic.status Substance.instance Substance.status SupplyDelivery.status SupplyRequest.status Task.doNotPerform Task.status TerminologyCapabilities.status TestPlan.status TestReport.status TestScript.status Transport.status ValueSet.status VisionPrescription.status',
};

const modifierPathSets = new Map<string, Set<string>>();

function modifierPathsFor(version: string): Set<string> {
  let paths = modifierPathSets.get(version);
  if (!paths) {
    // Choice elements are listed as `Patient.deceased[x]` in the dataset but
    // addressed without the marker in xver URLs, so store them stripped.
    paths = new Set(
      (XVER_MODIFIER_PATHS[version] ?? '')
        .split(' ')
        .filter(Boolean)
        .map(path => path.replace(/\[x\]$/, '')),
    );
    modifierPathSets.set(version, paths);
  }
  return paths;
}

const XVER_RELEASE_PACKAGE_SUFFIX: Record<string, string> = {
  '1.0': 'r2',
  '1.4': 'r2b',
  '3.0': 'r3',
  '4.0': 'r4',
  '4.3': 'r4b',
  '5.0': 'r5',
  '6.0': 'r6',
};

/** The releases the xver-extensions dataset describes; its `other/xver-paths-<version>.json` files. */
const XVER_DATASET_RELEASES = new Set(['1.0', '1.4', '3.0', '4.0', '5.0']);
const XVER_URL_SHAPE = /^http:\/\/hl7\.org\/fhir\/(\d\.\d)\/StructureDefinition\/extension-./;

/**
 * The release a cross-version extension URL names when the dataset has no
 * paths for it (`6.0`, `4.3`): the Java validator reports such a URL as
 * invalid instead of looking for its definition.
 */
export function unsupportedCrossVersionRelease(url: string): string | undefined {
  const release = XVER_URL_SHAPE.exec(url)?.[1];
  return release && !XVER_DATASET_RELEASES.has(release) ? release : undefined;
}

export function isKnownCrossVersionModifierExtensionUrl(url: string): boolean {
  const match = XVER_EXTENSION_URL_PATTERN.exec(url);
  if (!match) return false;
  const [, version, elementPath] = match;
  return modifierPathsFor(version).has(elementPath.replace(/\[x\]$/, ''));
}

export function expectedCrossVersionPackage(
  url: string,
  targetRelease: FhirReleaseFamily,
): string | undefined {
  const match = XVER_EXTENSION_URL_PATTERN.exec(url);
  if (!match) return undefined;
  const sourceSuffix = XVER_RELEASE_PACKAGE_SUFFIX[match[1]];
  const targetSuffix = targetRelease.toLowerCase();
  if (!sourceSuffix || sourceSuffix === targetSuffix) return undefined;
  return `hl7.fhir.uv.xver-${sourceSuffix}.${targetSuffix}`;
}

export function isKnownCrossVersionExtensionUrl(
  url: string,
  extensionType: 'extension' | 'modifierExtension',
): boolean {
  const match = XVER_EXTENSION_URL_PATTERN.exec(url);
  if (!match) return false;
  if (extensionType === 'extension') return true;
  const [, version, elementPath] = match;
  return modifierPathsFor(version).has(elementPath.replace(/\[x\]$/, ''));
}

type CompiledExpression = ReturnType<typeof fhirpath.compile>;

const CONTEXT_EXPRESSION_CACHE_SIZE = 256;
const compiledExpressions = new BoundedLruCache<string, CompiledExpression | null>(CONTEXT_EXPRESSION_CACHE_SIZE);
const UNSUPPORTED_SYNC_FUNCTIONS = /\b(?:resolve|memberOf|conformsTo)\s*\(/;

export type FhirPathContextVerdict = 'match' | 'no-match' | 'unknown';

export interface EvaluateFhirPathContextInput {
  expression: string;
  resource: unknown;
  rootResource?: unknown;
  parentElement: unknown;
  fhirVersion: 'R4' | 'R5' | 'R6';
}

/**
 * Evaluates a `StructureDefinition.context` expression with `type = 'fhirpath'`
 * against the owning resource and checks whether the extension's attachment
 * node (`parentElement`) belongs to the resulting node set. Expressions that
 * cannot compile/run synchronously or return primitive values remain `unknown`.
 */
export function evaluateFhirPathContextExpression(
  input: EvaluateFhirPathContextInput,
): FhirPathContextVerdict {
  const expression = input.expression.trim();
  if (!expression || !input.resource || UNSUPPORTED_SYNC_FUNCTIONS.test(expression)) {
    return 'unknown';
  }
  const compiled = getOrCompileExpression(expression, input.fhirVersion);
  if (!compiled) return 'unknown';

  let result: unknown;
  try {
    result = compiled(
      input.resource,
      {
        resource: input.resource,
        rootResource: input.rootResource ?? input.resource,
      },
      { traceFn: () => {} },
    );
  } catch {
    return 'unknown';
  }

  if (!Array.isArray(result)) return 'unknown';
  if (result.length === 0) return 'no-match';
  if (input.parentElement !== undefined && result.includes(input.parentElement)) {
    return 'match';
  }
  // When every selected node is an object reference, JS identity is authoritative
  // for non-membership (even if parentElement is a primitive `_element` sidecar).
  if (result.every(item => typeof item === 'object' && item !== null)) {
    return 'no-match';
  }
  return 'unknown';
}

function getOrCompileExpression(
  expression: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
): CompiledExpression | null {
  const key = `${fhirVersion}|${expression}`;
  const cached = compiledExpressions.get(key);
  if (cached !== undefined) return cached;
  const sandbox = checkFhirpathSandbox(expression, {
    expressionLength: 4_096,
    functionCallCount: 64,
    nestingDepth: 16,
    allowRepeat: true,
  });
  if (!sandbox.ok) {
    compiledExpressions.set(key, null);
    return null;
  }
  try {
    const compiled = fhirpath.compile(expression, getFhirPathModel(fhirVersion), { async: false });
    compiledExpressions.set(key, compiled);
    return compiled;
  } catch {
    compiledExpressions.set(key, null);
    return null;
  }
}

export interface ExtensionContextCheckInput {
  url: string;
  path: string;
  site: ExtensionUsageSite;
  resourceType: string;
  fhirVersion: FhirReleaseFamily;
  extension?: Record<string, unknown>;
  parentElement?: unknown;
  resource?: unknown;
  rootResource?: unknown;
  getDeclaredContexts: (
    url: string,
    fhirVersion: FhirReleaseFamily,
  ) => Promise<NormalizedExtensionContext[] | null>;
  getContextInvariants?: (
    url: string,
    fhirVersion: FhirReleaseFamily,
  ) => Promise<readonly string[] | null>;
  getVersionRestriction?: (
    url: string,
    fhirVersion: FhirReleaseFamily,
  ) => Promise<ExtensionVersionRestriction | null>;
  /** Names of the element the extension sits on; null when they cannot be resolved. */
  resolveLogicalPaths?: (site: ExtensionUsageSite) => Promise<readonly string[] | null>;
}

/**
 * Checks a resolved extension against the usage contexts its own
 * StructureDefinition declares. Unresolvable extensions and contexts the
 * matcher cannot evaluate produce no issue — the open-world severity rules
 * for unknown extensions already cover the former, and guessing on the
 * latter would fabricate violations.
 */
export async function validateExtensionContextUsage(
  input: ExtensionContextCheckInput,
): Promise<ValidationIssue[]> {
  if (!isAbsoluteExtensionUrl(input.url) || input.url.includes('|')) return [];

  const restriction = await input.getVersionRestriction?.(input.url, input.fhirVersion) ?? null;
  if (restriction) {
    const boundRole = restriction.kind === 'too-late' ? 'latest' : 'earliest';
    return [createValidationIssue({
      code: 'business-rule-violation',
      path: input.path,
      resourceType: input.resourceType,
      customMessage: `The definition of the extension '${input.url}' specifies that the ${boundRole} version it can be used with is ${restriction.bound}, but this context of use is version ${restriction.current}`,
      details: { url: input.url, kind: restriction.kind, bound: restriction.bound, current: restriction.current },
    })];
  }

  const declared = await input.getDeclaredContexts(input.url, input.fhirVersion);
  const crossVersion = declared ? null : crossVersionElementContext(input.url);
  const contexts = declared ?? (crossVersion ? [crossVersion.context] : null);
  if (!contexts || contexts.length === 0) return [];

  const wantsElementPaths = contexts.some(context => context.type === 'element');
  const logicalPaths = wantsElementPaths
    ? input.site.attachment === 'element'
      ? await input.resolveLogicalPaths?.(input.site) ?? null
      : input.site.attachment === 'nested-extension'
        ? ['Extension', 'Element', 'Base', input.site.elementPath]
        : null
    : null;
  const site = logicalPaths ? { ...input.site, logicalPaths } : input.site;
  const engineVersion = input.fhirVersion === 'R4B' ? 'R4' : input.fhirVersion;
  const verdict = checkExtensionContextUsage(
    contexts,
    site,
    expression => evaluateFhirPathContextExpression({
      expression,
      resource: input.resource,
      rootResource: input.rootResource,
      parentElement: input.parentElement,
      fhirVersion: engineVersion,
    }),
  );
  if (verdict === 'violation') {
    return [createValidationIssue({
      code: 'profile-extension-context-wrong',
      path: input.path,
      resourceType: input.resourceType,
      customMessage: crossVersion
        ? `The extension ${input.url} from FHIR version ${crossVersion.release} is not allowed to be used at this point `
          + `(this element is [${input.site.elementPath}]; allowed for this version = ${formatDeclaredContexts(contexts)}; `
          + 'this is a warning since contexts may be renamed between FHIR versions)'
        : `The extension ${input.url} is not allowed to be used at this point `
          + `(this element is [${input.site.elementPath}]; `
          + `allowed = ${formatDeclaredContexts(contexts)})`,
      ...(crossVersion ? { severityOverride: 'warning' as const } : {}),
      details: {
        url: input.url,
        elementPath: input.site.elementPath,
        declaredContexts: formatDeclaredContexts(contexts),
      },
    })];
  }

  if (input.getContextInvariants && input.extension && input.parentElement !== undefined) {
    const invariants = await input.getContextInvariants(input.url, input.fhirVersion);
    if (invariants && invariants.length > 0) {
      return evaluateExtensionContextInvariants({
        url: input.url,
        path: input.path,
        elementPath: input.site.elementPath,
        resourceType: input.resourceType,
        fhirVersion: engineVersion,
        invariants,
        parentElement: input.parentElement,
        extension: input.extension,
        resource: input.resource,
        rootResource: input.rootResource,
      });
    }
  }
  return [];
}

const CROSS_VERSION_ELEMENT = /^https?:\/\/hl7\.org\/fhir\/(\d\.\d)\/StructureDefinition\/extension-([A-Z][A-Za-z0-9]*(?:\.[a-z][A-Za-z0-9]*(?:\[x\])?)+)$/;

/**
 * A cross-version extension stands for an element of another FHIR release
 * and belongs on that element's parent. Without a definition to say so, the
 * reference validator derives the context from the url, and only warns on a
 * mismatch since contexts may be renamed between releases.
 */
function crossVersionElementContext(url: string): { release: string; context: NormalizedExtensionContext } | null {
  if (unsupportedCrossVersionRelease(url)) return null;
  const match = url.match(CROSS_VERSION_ELEMENT);
  if (!match) return null;
  const parent = match[2].slice(0, match[2].lastIndexOf('.'));
  return { release: match[1], context: { type: 'element', expression: parent } };
}

const CONTEXT_TYPE_PREFIX: Record<NormalizedExtensionContext['type'], string> = {
  element: 'e',
  extension: 'x',
  fhirpath: 'p',
  unknown: '?',
};

function formatDeclaredContexts(contexts: NormalizedExtensionContext[]): string {
  return contexts
    .map(context => `${CONTEXT_TYPE_PREFIX[context.type]}:${context.expression}`)
    .join(', ');
}
