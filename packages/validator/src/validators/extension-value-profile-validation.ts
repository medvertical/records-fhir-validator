import type { ValidationIssue } from '@records-fhir/validation-types';
import { pinBindingToDependencyPins } from '../core/executors/terminology-binding-dependency-pins.js';
import { resolveFhirSegmentValue } from '../core/fhir-primitive-sidecar.js';
import { resourceTypeOf } from '../core/profile-loader-utils.js';
import { snapshotTargetProfileSource, type ProfileReferenceSource } from '../core/profile-reference-package-inventory.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { ElementDefinition, ElementType, StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import type { ElementRulesValidator } from './deep-profile-validator.js';
import type { ExtensionValidationContext } from './extension-universal-rules.js';
import { resolveContainedValueSet } from './terminology-api-cache.js';
import type { TypeValidator } from './type-validator.js';
import type { ValueSetValidator } from './valueset-validator.js';
import { filterVersionSpecificStrings } from './version-specific-use.js';

const RESOURCE_URL_RE =
  /^https?:\/\/[^\s]+\/([A-Z][A-Za-z]+)\/[A-Za-z0-9\-.]+(?:\/_history\/[A-Za-z0-9\-.]+)?$/;
const RELATIVE_RE =
  /^([A-Z][A-Za-z]+)\/[A-Za-z0-9\-.]+(?:\/_history\/[A-Za-z0-9\-.]+)?$/;

const UNRESTRICTED_TARGET_CANONICALS = new Set([
  'http://hl7.org/fhir/StructureDefinition/Resource',
  'http://hl7.org/fhir/StructureDefinition/DomainResource',
]);

const KNOWN_RESOURCE_TYPES = new Set([
  'Account', 'ActivityDefinition', 'AdverseEvent', 'AllergyIntolerance', 'Appointment',
  'AppointmentResponse', 'AuditEvent', 'Basic', 'Binary', 'BiologicallyDerivedProduct',
  'BodyStructure', 'Bundle', 'CapabilityStatement', 'CarePlan', 'CareTeam', 'CatalogEntry',
  'ChargeItem', 'ChargeItemDefinition', 'Claim', 'ClaimResponse', 'ClinicalImpression',
  'CodeSystem', 'Communication', 'CommunicationRequest', 'CompartmentDefinition',
  'Composition', 'ConceptMap', 'Condition', 'Consent', 'Contract', 'Coverage',
  'CoverageEligibilityRequest', 'CoverageEligibilityResponse', 'DetectedIssue', 'Device',
  'DeviceDefinition', 'DeviceMetric', 'DeviceRequest', 'DeviceUseStatement',
  'DiagnosticReport', 'DocumentManifest', 'DocumentReference', 'EffectEvidenceSynthesis',
  'Encounter', 'Endpoint', 'EnrollmentRequest', 'EnrollmentResponse', 'EpisodeOfCare',
  'EventDefinition', 'Evidence', 'EvidenceVariable', 'ExampleScenario',
  'ExplanationOfBenefit', 'FamilyMemberHistory', 'Flag', 'Goal', 'GraphDefinition',
  'Group', 'GuidanceResponse', 'HealthcareService', 'ImagingStudy', 'Immunization',
  'ImmunizationEvaluation', 'ImmunizationRecommendation', 'ImplementationGuide',
  'InsurancePlan', 'Invoice', 'Library', 'Linkage', 'List', 'Location', 'Measure',
  'MeasureReport', 'Media', 'Medication', 'MedicationAdministration',
  'MedicationDispense', 'MedicationKnowledge', 'MedicationRequest',
  'MedicationStatement', 'MedicinalProduct', 'MedicinalProductAuthorization',
  'MedicinalProductContraindication', 'MedicinalProductIndication',
  'MedicinalProductIngredient', 'MedicinalProductInteraction',
  'MedicinalProductManufactured', 'MedicinalProductPackaged',
  'MedicinalProductPharmaceutical', 'MedicinalProductUndesirableEffect',
  'MessageDefinition', 'MessageHeader', 'MolecularSequence', 'NamingSystem',
  'NutritionOrder', 'Observation', 'ObservationDefinition', 'OperationDefinition',
  'OperationOutcome', 'Organization', 'OrganizationAffiliation', 'Parameters',
  'Patient', 'PaymentNotice', 'PaymentReconciliation', 'Person', 'PlanDefinition',
  'Practitioner', 'PractitionerRole', 'Procedure', 'Provenance', 'Questionnaire',
  'QuestionnaireResponse', 'RelatedPerson', 'RequestGroup', 'ResearchDefinition',
  'ResearchElementDefinition', 'ResearchStudy', 'ResearchSubject', 'RiskAssessment',
  'RiskEvidenceSynthesis', 'Schedule', 'SearchParameter', 'ServiceRequest', 'Slot',
  'Specimen', 'SpecimenDefinition', 'StructureDefinition', 'StructureMap',
  'Subscription', 'Substance', 'SubstanceNucleicAcid', 'SubstancePolymer',
  'SubstanceProtein', 'SubstanceReferenceInformation', 'SubstanceSourceMaterial',
  'SubstanceSpecification', 'SupplyDelivery', 'SupplyRequest', 'Task',
  'TerminologyCapabilities', 'TestReport', 'TestScript', 'ValueSet',
  'VerificationResult', 'VisionPrescription',
]);

const RESOURCE_TYPE_BY_LOWER = new Map<string, string>(
  [...KNOWN_RESOURCE_TYPES].map(resourceType => [resourceType.toLowerCase(), resourceType]),
);

const staticFrozenTargetTypes = new WeakMap<StructureDefinition, TargetProfileTypeResolver>();

export type ProfileTypeResolver = (canonicalUrl: string) => string | null;
export type ReferenceResolver = (reference: string) => unknown;

type FhirVersion = 'R4' | 'R5' | 'R6';

/** Actual target-profile kind for this call's exact canonical and declaration. */
export type TargetProfileTypeResolver = (canonical: string, type: ElementType) => string | null;

export async function prepareTargetProfileTypes(
  structureDef: StructureDefinition,
  fhirVersion: FhirVersion,
  loadReferencedProfile: (url: string, source: ProfileReferenceSource, fhirVersion: FhirVersion) => Promise<StructureDefinition | null>,
): Promise<TargetProfileTypeResolver> {
  const snapshotElements = structureDef.snapshot?.element;
  const isFrozen = Boolean(snapshotElements && Object.isFrozen(snapshotElements));
  if (isFrozen) {
    const cached = staticFrozenTargetTypes.get(structureDef);
    if (cached) return cached;
  }
  const actualTypes = new WeakMap<ElementType, Map<string, string | null>>();
  const reads: Promise<void>[] = [];
  for (const element of snapshotElements ?? []) {
    if (!Array.isArray(element.type)) continue;
    for (const type of element.type) {
      if (type?.code !== 'Reference' || !Array.isArray(type.targetProfile)) continue;
      const kinds = new Map<string, string | null>(); actualTypes.set(type, kinds);
      for (const canonical of type.targetProfile) {
        if (typeof canonical !== 'string' || !canonical) continue;
        const base = canonical.split('|')[0];
        const literalCore = /^http:\/\/hl7\.org\/fhir\/(?:[456]\.0(?:\.\d+)?\/)?StructureDefinition\/[A-Z][A-Za-z]+$/.test(base)
          && !isProfiledCanonical(canonical) ? extractResourceTypeFromCanonical(canonical) : null;
        if (literalCore || isUnrestrictedCanonical(canonical)) { kinds.set(canonical, literalCore); continue; }
        reads.push((async () => {
          let kind: string | null = null;
          try {
            const contained = canonical.startsWith('#') ? resolveContainedStructureDefinition(canonical, structureDef) : null;
            const profile = contained ?? await loadReferencedProfile(canonical, snapshotTargetProfileSource(type, structureDef), fhirVersion);
            if (profile?.kind === 'resource' && typeof profile.type === 'string' && profile.type.length > 0
              && profile.type !== 'Resource' && profile.type !== 'DomainResource') kind = profile.type;
          } catch { /* Unavailable kind stays unknown; profile conformance runs only when selected. */ }
          kinds.set(canonical, kind);
        })());
      }
    }
  }
  await Promise.all(reads);
  const resolve: TargetProfileTypeResolver = (canonical, type) => actualTypes.get(type)?.get(canonical) ?? null;
  if (isFrozen && reads.length === 0) staticFrozenTargetTypes.set(structureDef, resolve);
  return resolve;
}


export function extractResourceTypeFromCanonical(
  canonical: string,
  profileTypeResolver?: ProfileTypeResolver,
): string | null {
  const base = canonicalBase(canonical);
  const profileId = base.split('/').pop();
  if (!profileId) return null;
  if (KNOWN_RESOURCE_TYPES.has(profileId)) return profileId;

  const resolved = profileTypeResolver?.(base);
  if (resolved && KNOWN_RESOURCE_TYPES.has(resolved)) return resolved;

  // IG profile ids commonly qualify a resource type at an id boundary (for
  // example `patient-eu-eps` or `us-core-patient`). Do not infer from an
  // interior token: `mii-pr-patho-problem-list-item` is a Condition profile,
  // not a List profile. Resolved StructureDefinition metadata remains the
  // authoritative source above.
  const profileTokens = profileId.toLowerCase().split(/[-_.]/);
  const firstMatch = RESOURCE_TYPE_BY_LOWER.get(profileTokens[0]);
  const lastMatch = RESOURCE_TYPE_BY_LOWER.get(profileTokens[profileTokens.length - 1]);
  if (firstMatch && lastMatch) {
    return firstMatch.length >= lastMatch.length ? firstMatch : lastMatch;
  }
  return firstMatch ?? lastMatch ?? null;
}

export function extractTargetTypeFromReference(reference: string): string | null {
  const relativeType = reference.match(RELATIVE_RE)?.[1];
  if (relativeType) return relativeType;

  // An absolute URL is only a typed RESTful reference when its tail segment
  // is a real resource type name; anything else (e.g. "EndPoint/1") is an
  // opaque identity URL whose target type cannot be inferred.
  const absoluteType = reference.match(RESOURCE_URL_RE)?.[1];
  return absoluteType && KNOWN_RESOURCE_TYPES.has(absoluteType) ? absoluteType : null;
}

export function resolveTargetTypeViaResolver(
  reference: string,
  resolveReference?: ReferenceResolver,
): string | null {
  if (!resolveReference) return null;
  const target = resolveReference(reference);
  return isRecord(target) && typeof target.resourceType === 'string'
    ? target.resourceType
    : null;
}

export function resolveContainedTargetType(
  reference: string,
  rootResource: Record<string, unknown>,
): string | null {
  if (!reference.startsWith('#')) return null;
  const id = reference.slice(1);
  if (id === '') return null;

  const contained = Array.isArray(rootResource.contained)
    ? rootResource.contained
    : [];
  const match = contained.find(candidate => isRecord(candidate) && candidate.id === id);
  return isRecord(match) && typeof match.resourceType === 'string'
    ? match.resourceType
    : null;
}

/** Profile names may carry underscores and dots (KBV_PR_MIO_Vaccination_Patient). */
export function isProfiledCanonical(canonical: string): boolean {
  const base = canonicalBase(canonical);
  if (UNRESTRICTED_TARGET_CANONICALS.has(base)) return false;
  if (base.startsWith('#') && base.length > 1) return true;
  const last = base.match(/\/([^/]+)$/)?.[1];
  return last !== undefined && !KNOWN_RESOURCE_TYPES.has(last);
}

export function isUnrestrictedCanonical(canonical: string): boolean {
  return UNRESTRICTED_TARGET_CANONICALS.has(canonicalBase(canonical));
}

/**
 * Resolves an internal `#id` StructureDefinition fragment from a profile's `contained` array.
 */
export function resolveContainedStructureDefinition(
  url: string,
  source: unknown,
): StructureDefinition | null {
  if (!url.startsWith('#') || url.length <= 1 || !isRecord(source)) return null;
  const contained = Array.isArray(source.contained) ? source.contained : null;
  if (!contained) return null;
  const targetId = canonicalBase(url).slice(1);
  for (const item of contained) {
    if (
      isRecord(item)
      && item.resourceType === 'StructureDefinition'
      && typeof item.id === 'string'
      && item.id === targetId
    ) {
      return item as unknown as StructureDefinition;
    }
  }
  return null;
}

export function canonicalBase(canonical: string): string {
  return canonical.split('|')[0];
}

export function isAbsoluteUri(value: string): boolean {
  return /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate the concrete value[x] selected by an extension instance. */
export async function validateExtensionValueElements({
  extension,
  valueElements,
  path,
  profileUrl,
  context,
  typeValidator,
  valueSetValidator,
  elementRulesValidator,
  sdLoader,
  definition,
}: {
  extension: Record<string, unknown>;
  valueElements: ElementDefinition[];
  path: string;
  profileUrl: string;
  context: ExtensionValidationContext;
  typeValidator: TypeValidator;
  valueSetValidator: ValueSetValidator;
  elementRulesValidator: ElementRulesValidator;
  sdLoader?: StructureDefinitionLoader;
  /** The extension's definition, whose package release its value binding is read in. */
  definition?: Pick<StructureDefinition, 'url' | 'version'>;
}): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  const valueKeys = Object.keys(extension).filter((key) => key.startsWith('value'));

  if (valueElements.length === 0) return issues;

  if (valueKeys.length === 0) {
    const sidecarValueKeys = Object.keys(extension).filter((key) => /^_value[A-Z]/.test(key));
    for (const sidecarKey of sidecarValueKeys) {
      const inferredType = sidecarKey.slice('_value'.length);
      const typedElement = valueElements.find(element => element.max !== '0'
        && (element.type ?? []).some(type => type.code.toLowerCase() === inferredType.toLowerCase()));
      if (!typedElement) {
        const wrongType = wrongValueTypeIssue(extension.url, valueElements, inferredType, path, profileUrl, context);
        if (wrongType) issues.push(wrongType);
      }
    }
    if (issues.length > 0) return issues;
    const requiredElement = valueElements.find((el) => (el.min ?? 0) > 0);
    // A primitive value[x] present only through its underscore sidecar
    // (e.g. `_valueString` carrying a cqf-expression) still satisfies min=1.
    const sidecarOnlyValue = resolveFhirSegmentValue(extension, 'value[x]');
    if (requiredElement && sidecarOnlyValue === undefined) {
      issues.push(createValidationIssue({
        code: 'profile-extension-missing-value',
        path,
        resourceType: resourceTypeOf(context.resource, 'Unknown'),
        profile: profileUrl,
        messageParams: { url: extension.url, requiredPath: requiredElement.path },
      }));
    }
    return issues;
  }

  for (const valueKey of valueKeys) {
    const value = extension[valueKey];
    const inferredType = valueKey.slice('value'.length);
    const typedElement = valueElements.find(element => element.max !== '0'
      && (element.type ?? []).some(type => type.code.toLowerCase() === inferredType.toLowerCase()));
    if (!typedElement) {
      const wrongType = wrongValueTypeIssue(extension.url, valueElements, inferredType, path, profileUrl, context);
      if (wrongType) {
        issues.push(wrongType);
        continue;
      }
    }
    const matchingElement = typedElement ?? valueElements[0];

    issues.push(...await typeValidator.validate(
      value,
      matchingElement.type || [],
      `${path}.${valueKey}`,
      profileUrl,
      context.fhirVersion,
      extension,
    ));
    issues.push(...elementRulesValidator.validate(
      value,
      matchingElement,
      `${path}.${valueKey}`,
      profileUrl,
    ));
    if (matchingElement.binding) {
      const pinBinding = valueSetValidator.pinBindingToProfile?.bind(valueSetValidator) ?? pinBindingToDependencyPins;
      const binding = definition
        ? await pinBinding(matchingElement.binding, definition, context.fhirVersion)
          .catch(() => matchingElement.binding)
        : matchingElement.binding;
      issues.push(...await valueSetValidator.validateBinding(
        value,
        binding,
        `${path}.${valueKey}`,
        {
          fhirVersion: context.fhirVersion,
          profileUrl,
          containedValueSet: resolveContainedValueSet(definition ?? undefined, binding?.valueSet) ?? undefined,
        },
      ));
    }
    if (valueKey === 'valueReference' && sdLoader) {
      issues.push(...await validateExtensionReferenceTargets(
        value, matchingElement, `${path}.value.ofType(Reference)`, profileUrl, context, sdLoader, definition,
      ));
    }
  }
  return issues;
}

async function validateExtensionReferenceTargets(
  value: unknown,
  element: ElementDefinition,
  refPath: string,
  profileUrl: string,
  context: ExtensionValidationContext,
  sdLoader: StructureDefinitionLoader,
  definition?: Pick<StructureDefinition, 'url' | 'version'>,
): Promise<ValidationIssue[]> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const ref = (value as Record<string, unknown>).reference;
  if (typeof ref !== 'string' || !ref) return [];
  const targetType = extractTargetTypeFromReference(ref);
  if (!targetType) return [];

  const refTypes = (element.type ?? []).filter(t => t.code === 'Reference');
  if (refTypes.length === 0) return [];
  const allowed = new Set<string>();
  let hasTargetProfileConstraint = false;
  let hasVersionSpecificFilter = false;
  let unrestricted = false;
  const sourceSd = definition ?? context.profileSD;
  for (const t of refTypes) {
    if (!Array.isArray(t.targetProfile) || t.targetProfile.length === 0) {
      unrestricted = true;
      break;
    }
    hasTargetProfileConstraint = true;
    if (Array.isArray(t._targetProfile)) hasVersionSpecificFilter = true;
    const active = filterVersionSpecificStrings(t.targetProfile, t._targetProfile, context.fhirVersion);
    for (const canonical of active) {
      if (isUnrestrictedCanonical(canonical)) {
        unrestricted = true;
        break;
      }
      const resolvedType = await resolveExtensionTargetProfileType(canonical, t, sourceSd, context.fhirVersion, sdLoader);
      if (resolvedType === 'unrestricted' || resolvedType === null) {
        unrestricted = true;
        break;
      }
      allowed.add(resolvedType);
    }
    if (unrestricted) break;
  }
  if (!hasTargetProfileConstraint) return [];

  const targetSd = await sdLoader.loadProfile(
    `http://hl7.org/fhir/StructureDefinition/${targetType}`,
    context.fhirVersion,
  ).catch(() => null);
  const resourceType = resourceTypeOf(context.resource, 'Unknown');
  if (!targetSd) {
    if (!hasVersionSpecificFilter) return [];
    return [createValidationIssue({
      code: 'reference-syntax-suspicious',
      path: refPath,
      resourceType,
      profile: profileUrl,
      customMessage: `The syntax of the reference '${ref}' looks incorrect, and it should be checked`,
      severityOverride: 'warning',
    })];
  }
  if (!unrestricted && allowed.size > 0 && !allowed.has(targetType)) {
    const allowedTargets = [...allowed].sort();
    return [createValidationIssue({
      code: 'reference-target-type-invalid',
      path: refPath,
      resourceType,
      profile: profileUrl,
      customMessage: `The type '${targetType}' implied by the reference URL ${ref} is not a valid Target for this element (must be one of [${allowedTargets.join(', ')}])`,
      details: {
        actualTarget: targetType,
        allowedTargets,
        reference: ref,
      },
      severityOverride: 'error',
    })];
  }
  return [];
}

async function resolveExtensionTargetProfileType(
  canonical: string,
  type: NonNullable<ElementDefinition['type']>[number],
  sourceSd: Pick<StructureDefinition, 'url' | 'version'>,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<string | 'unrestricted' | null> {
  if (!isProfiledCanonical(canonical)) {
    return extractResourceTypeFromCanonical(canonical);
  }
  let profile: StructureDefinition | null = null;
  try {
    profile = typeof sdLoader.loadReferencedProfile === 'function'
      ? await sdLoader.loadReferencedProfile(canonical, snapshotTargetProfileSource(type, sourceSd), fhirVersion)
      : await sdLoader.loadProfile(canonical, fhirVersion);
  } catch {
    profile = null;
  }
  if (profile?.kind === 'resource' && typeof profile.type === 'string' && profile.type.length > 0) {
    if (profile.type === 'Resource' || profile.type === 'DomainResource') return 'unrestricted';
    return profile.type;
  }
  const cached = sdLoader.getBaseResourceType?.(canonicalBase(canonical));
  if (cached === 'Resource' || cached === 'DomainResource') return 'unrestricted';
  return cached || null;
}

const PRIMITIVE_VALUE_TYPES = new Set([
  'base64Binary', 'boolean', 'canonical', 'code', 'date', 'dateTime', 'decimal', 'id', 'instant', 'integer',
  'integer64', 'markdown', 'oid', 'positiveInt', 'string', 'time', 'unsignedInt', 'uri', 'url', 'uuid',
]);

/**
 * The value's JSON name fixes its type; the reference validator rejects a
 * type the extension's value[x] does not allow ("… definition allows for the
 * types [unsignedInt] but found type integer").
 */
function wrongValueTypeIssue(
  url: unknown,
  valueElements: ElementDefinition[],
  inferredType: string,
  path: string,
  profileUrl: string,
  context: ExtensionValidationContext,
): ValidationIssue | null {
  const declaring = valueElements.filter(element => /\.value(?:\[x\]|[A-Z]\w*)$/.test(element.path ?? ''));
  if (declaring.length === 0) return null;
  // A value[x] closed with max 0 allows no type at all: the extension is
  // complex, and the reference validator reports "allows for the types []".
  const open = declaring.filter(element => element.max !== '0');
  const allowed = [...new Set(open.flatMap(element => (element.type ?? []).map(type => type.code)))];
  if (open.length > 0 && allowed.length === 0) return null;
  const lowered = inferredType.charAt(0).toLowerCase() + inferredType.slice(1);
  const found = PRIMITIVE_VALUE_TYPES.has(lowered) ? lowered : inferredType;
  return createValidationIssue({
    code: 'profile-extension-wrong-value-type',
    path,
    resourceType: resourceTypeOf(context.resource, 'Unknown'),
    profile: profileUrl,
    customMessage: `The Extension '${String(url)}' definition allows for the types [${allowed.join(', ')}] but found type ${found}`,
    severityOverride: 'error',
    details: { url, allowed, found },
  });
}
