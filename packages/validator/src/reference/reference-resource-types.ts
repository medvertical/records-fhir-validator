/**
 * Known FHIR R4/R5 resource types for reference parsing and validation.
 */
export const KNOWN_FHIR_RESOURCE_TYPES = new Set([
  // Foundation
  'Resource', 'DomainResource', 'Element', 'BackboneElement', 'Narrative',

  // Clinical
  'Patient', 'Practitioner', 'PractitionerRole', 'RelatedPerson', 'Person', 'Group',
  'Organization', 'OrganizationAffiliation', 'Location', 'HealthcareService', 'Endpoint',
  'Device', 'DeviceDefinition', 'DeviceMetric', 'DeviceRequest', 'DeviceUseStatement',
  'DeviceAssociation', 'DeviceDispense', 'DeviceUsage',
  'Substance', 'SubstanceDefinition', 'SubstanceNucleicAcid', 'SubstancePolymer',
  'SubstanceProtein', 'SubstanceReferenceInformation', 'SubstanceSourceMaterial',
  'SubstanceSpecification', 'Medication', 'MedicationAdministration', 'MedicationDispense',
  'MedicationKnowledge', 'MedicationRequest', 'MedicationStatement', 'MedicationUsage',
  'MedicinalProductDefinition', 'AdministrableProductDefinition', 'ManufacturedItemDefinition',
  'PackagedProductDefinition', 'Ingredient', 'RegulatedAuthorization',
  'Immunization', 'ImmunizationEvaluation', 'ImmunizationRecommendation',
  'BiologicallyDerivedProduct', 'BiologicallyDerivedProductDispense',

  // Diagnostics
  'Observation', 'DiagnosticReport', 'ServiceRequest', 'Specimen', 'SpecimenDefinition',
  'BodyStructure', 'ImagingStudy', 'ImagingSelection', 'Media', 'QuestionnaireResponse',
  'ObservationDefinition', 'MolecularSequence', 'GenomicStudy',

  // Care Management
  'Condition', 'Procedure', 'AllergyIntolerance', 'AdverseEvent', 'DetectedIssue',
  'ClinicalImpression', 'RiskAssessment', 'FamilyMemberHistory', 'Goal', 'CarePlan',
  'CareTeam', 'ServiceRequest', 'NutritionOrder', 'NutritionIntake', 'NutritionProduct',
  'VisionPrescription', 'ClinicalUseDefinition', 'ConditionDefinition',

  // Request & Response
  'Task', 'Appointment', 'AppointmentResponse', 'Schedule', 'Slot', 'Encounter',
  'EncounterHistory', 'EpisodeOfCare', 'Flag', 'List', 'Library', 'Measure', 'MeasureReport',
  'Communication', 'CommunicationRequest', 'GuidanceResponse', 'RequestOrchestration',
  'RequestGroup',
  'SupplyDelivery', 'SupplyRequest', 'Transport',

  // Foundation
  'Composition', 'DocumentManifest', 'DocumentReference', 'CatalogEntry',
  'Basic', 'Binary', 'Bundle', 'Linkage', 'MessageDefinition', 'MessageHeader',
  'OperationDefinition', 'OperationOutcome', 'Parameters', 'Subscription',
  'SubscriptionStatus', 'SubscriptionTopic', 'ArtifactAssessment', 'EventDefinition',
  'FormularyItem',

  // Conformance
  'CapabilityStatement', 'StructureDefinition', 'StructureMap', 'ImplementationGuide',
  'SearchParameter', 'CompartmentDefinition', 'ExampleScenario', 'GraphDefinition',
  'TestPlan', 'TestReport', 'TestScript',

  // Terminology
  'CodeSystem', 'ValueSet', 'ConceptMap', 'NamingSystem', 'TerminologyCapabilities',

  // Security
  'AuditEvent', 'Consent', 'Permission', 'Provenance', 'Signature',

  // Financial
  'Account', 'ChargeItem', 'ChargeItemDefinition', 'Contract', 'Coverage',
  'CoverageEligibilityRequest', 'CoverageEligibilityResponse', 'EnrollmentRequest',
  'EnrollmentResponse', 'Claim', 'ClaimResponse', 'Invoice', 'PaymentNotice',
  'PaymentReconciliation', 'ExplanationOfBenefit', 'InsurancePlan',

  // Specialized
  'Citation', 'Evidence', 'EvidenceReport', 'EvidenceVariable', 'ResearchDefinition',
  'ResearchElementDefinition', 'ResearchStudy', 'ResearchSubject', 'ActivityDefinition',
  'PlanDefinition', 'Questionnaire', 'Requirements', 'ActorDefinition', 'InventoryItem',
  'InventoryReport', 'VerificationResult',
]);

export const KNOWN_FHIR_RESOURCE_TYPES_BY_LOWERCASE = new Map(
  Array.from(KNOWN_FHIR_RESOURCE_TYPES, resourceType => [resourceType.toLowerCase(), resourceType]),
);

/**
 * Common FHIR canonical URL patterns for conformance resources.
 * These are not regular resource instance URLs.
 */
export const CANONICAL_PATTERNS = [
  /^https?:\/\/hl7\.org\/fhir\/StructureDefinition\//,
  /^https?:\/\/hl7\.org\/fhir\/ValueSet\//,
  /^https?:\/\/hl7\.org\/fhir\/CodeSystem\//,
  /^https?:\/\/hl7\.org\/fhir\/ConceptMap\//,
  /^https?:\/\/hl7\.org\/fhir\/ImplementationGuide\//,
  /^https?:\/\/fhir\.kbv\.de\/StructureDefinition\//,
  /^https?:\/\/fhir\.de\/StructureDefinition\//,
  /^https?:\/\/.*\.medizininformatik-initiative\.de\/fhir\//,
  /^https?:\/\/build\.fhir\.org\/ig\//,
  /^https?:\/\/simplifier\.net\/.*\/StructureDefinition\//,
];

const FHIR_VERSION_PATH_SEGMENTS = new Set(['r2', 'r3', 'r4', 'r4b', 'r5', 'dstu2', 'stu3']);

export function isFhirVersionPathSegment(segment: string | undefined): boolean {
  return !!segment && FHIR_VERSION_PATH_SEGMENTS.has(segment.toLowerCase());
}

export function getKnownFhirResourceTypes(): string[] {
  return Array.from(KNOWN_FHIR_RESOURCE_TYPES);
}

export interface ReferenceParseResult {
  resourceType: string | null;
  resourceId: string | null;
  referenceType: 'relative' | 'absolute' | 'canonical' | 'contained' | 'fragment' | 'invalid';
  isValid: boolean;
  originalReference: string;
  baseUrl?: string;
  version?: string;
  metadata?: {
    error?: string;
    isHistorical?: boolean;
    hasVersion?: boolean;
    isBundle?: boolean;
    bundleType?: string;
  };
}

export interface ReferenceTypeExtractionOptions {
  allowContained?: boolean;
  allowCanonical?: boolean;
  extractVersion?: boolean;
  validateResourceType?: boolean;
}

/**
 * An absolute URI of a scheme other than http(s) or urn that the HL7
 * validator accepts as a reference (Utilities.isAbsoluteUrl: a lower-case
 * token scheme): SMART Health Cards name Bundle entries `resource:0` and
 * reference them so, resolved through the entry fullUrl. `Patient:123` stays
 * a malformed relative reference; http(s) and urn values have stricter rules.
 */
export function isOtherSchemeAbsoluteUri(reference: string): boolean {
  return /^(?!https?:|urn:)[a-z][a-z0-9]*:\S+$/.test(reference);
}

export function parseAbsoluteReference(
  reference: string,
  validateKnownResourceType: boolean,
): ReferenceParseResult {
  try {
    const url = new URL(reference);
    const pathParts = url.pathname.split('/').filter(Boolean);
    const fhirIndex = pathParts.findIndex(part => part.toLowerCase() === 'fhir');

    if (fhirIndex >= 0 && fhirIndex < pathParts.length - 1) {
      const resourceTypeIndex = isFhirVersionPathSegment(pathParts[fhirIndex + 1])
        ? fhirIndex + 2
        : fhirIndex + 1;
      const resourceType = normalizeAbsoluteResourceType(pathParts[resourceTypeIndex]);
      const resourceId = pathParts[resourceTypeIndex + 1];
      const version = pathParts[resourceTypeIndex + 2] === '_history'
        ? pathParts[resourceTypeIndex + 3]
        : undefined;
      const isValidType = !!resourceType
        && isValidResourceType(resourceType, validateKnownResourceType);
      return {
        resourceType: isValidType ? resourceType : null,
        resourceId: resourceId || null,
        referenceType: 'absolute',
        isValid: true,
        originalReference: reference,
        baseUrl: `${url.origin}/${pathParts.slice(0, resourceTypeIndex).join('/')}`.replace(/\/$/, ''),
        version,
        metadata: { isHistorical: !!version, hasVersion: !!version },
      };
    }

    if (pathParts.length >= 4 && pathParts[pathParts.length - 2] === '_history') {
      const resourceType = normalizeAbsoluteResourceType(pathParts[pathParts.length - 4]);
      const resourceId = pathParts[pathParts.length - 3];
      const version = pathParts[pathParts.length - 1];
      const isValidType = !!resourceType
        && isValidResourceType(resourceType, validateKnownResourceType);
      return {
        resourceType: isValidType ? resourceType : null,
        resourceId,
        referenceType: 'absolute',
        isValid: true,
        originalReference: reference,
        baseUrl: `${url.origin}/${pathParts.slice(0, -4).join('/')}`.replace(/\/$/, ''),
        version,
        metadata: { isHistorical: true, hasVersion: true },
      };
    }

    if (pathParts.length >= 2) {
      const resourceType = normalizeAbsoluteResourceType(pathParts[pathParts.length - 2]);
      const isValidType = !!resourceType
        && isValidResourceType(resourceType, validateKnownResourceType);
      return {
        resourceType: isValidType ? resourceType : null,
        resourceId: pathParts[pathParts.length - 1],
        referenceType: 'absolute',
        isValid: true,
        originalReference: reference,
        baseUrl: url.origin,
      };
    }

    return {
      resourceType: null,
      resourceId: null,
      referenceType: 'absolute',
      isValid: true,
      originalReference: reference,
      baseUrl: url.origin,
      metadata: { isHistorical: false, hasVersion: false },
    };
  } catch (error) {
    return invalidResult(reference, `Invalid URL format: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

export function parseCanonicalReference(
  reference: string,
  options: { allowCanonical: boolean; validateKnownResourceType: boolean },
): ReferenceParseResult {
  try {
    const [baseUrl, version] = reference.split('|');
    const url = new URL(baseUrl);
    const pathParts = url.pathname.split('/').filter(Boolean);
    let resourceType: string | null = null;
    if (pathParts.length >= 2) {
      const candidate = pathParts[pathParts.length - 2];
      if (isValidResourceType(candidate, options.validateKnownResourceType)) resourceType = candidate;
    }
    if (!resourceType) {
      resourceType = pathParts.find(part => isValidResourceType(part, options.validateKnownResourceType)) ?? null;
    }
    if (!options.allowCanonical) return invalidResult(reference, 'Canonical references not allowed');
    return {
      resourceType,
      resourceId: pathParts[pathParts.length - 1] || null,
      referenceType: 'canonical',
      isValid: !!resourceType,
      originalReference: reference,
      baseUrl: url.origin,
      version: version?.trim() || undefined,
      metadata: { hasVersion: !!version },
    };
  } catch (error) {
    return invalidResult(reference, `Invalid canonical URL: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

function normalizeAbsoluteResourceType(resourceType: string | undefined): string | null {
  if (!resourceType) return null;
  return KNOWN_FHIR_RESOURCE_TYPES_BY_LOWERCASE.get(resourceType.toLowerCase()) ?? resourceType;
}

function isValidResourceType(resourceType: string, validateKnown: boolean): boolean {
  if (isFhirVersionPathSegment(resourceType)) return false;
  return validateKnown
    ? KNOWN_FHIR_RESOURCE_TYPES.has(resourceType)
    : /^[A-Z][a-zA-Z0-9]*$/.test(resourceType);
}

function invalidResult(reference: string, reason: string): ReferenceParseResult {
  return {
    resourceType: null,
    resourceId: null,
    referenceType: 'invalid',
    isValid: false,
    originalReference: reference,
    metadata: { error: reason },
  };
}
