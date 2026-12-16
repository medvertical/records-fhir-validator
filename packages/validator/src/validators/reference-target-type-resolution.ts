import type { StructureDefinition, ElementType } from '../core/structure-definition-types.js';
import type { ProfileReferenceSource } from '../core/profile-reference-authority.js';
import { snapshotTargetProfileSource } from '../core/snapshot-type-profile-authority.js';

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
