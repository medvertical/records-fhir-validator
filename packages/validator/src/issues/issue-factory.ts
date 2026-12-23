import { computeValidationIssueId, type ValidationAspect, type ValidationIssue, type ValidationIssueTarget, type ValidationSeverity } from '@records-fhir/validation-types';
import { ValidationCodes as _ValidationCodes, formatMessage, getCodeMetadata, getHumanReadableMessage, resolveCode, type ValidationCode } from './message-templates.js';
import { KNOWN_FHIR_RESOURCE_TYPES_BY_LOWERCASE } from '../reference/reference-resource-types.js';
import { profileCanonicalMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';

/**
 * Resource Type Normalization
 *
 * Restores canonical FHIR resource-type casing for issues created with an
 * unknown or lowercased resource type, inferring the type from the issue
 * path's first segment when the caller passed 'Unknown'.
 */

const KNOWN_RESOURCE_TYPE_BY_LOWERCASE: Record<string, string> = {
    account: 'Account',
    activitydefinition: 'ActivityDefinition',
    adverseevent: 'AdverseEvent',
    allergyintolerance: 'AllergyIntolerance',
    appointment: 'Appointment',
    appointmentresponse: 'AppointmentResponse',
    auditevent: 'AuditEvent',
    basic: 'Basic',
    binary: 'Binary',
    biologicallyderivedproduct: 'BiologicallyDerivedProduct',
    bodystructure: 'BodyStructure',
    bundle: 'Bundle',
    capabilitystatement: 'CapabilityStatement',
    careplan: 'CarePlan',
    careteam: 'CareTeam',
    catalogentry: 'CatalogEntry',
    chargeitem: 'ChargeItem',
    chargeitemdefinition: 'ChargeItemDefinition',
    claim: 'Claim',
    claimresponse: 'ClaimResponse',
    clinicalimpression: 'ClinicalImpression',
    codesystem: 'CodeSystem',
    communication: 'Communication',
    communicationrequest: 'CommunicationRequest',
    compartmentdefinition: 'CompartmentDefinition',
    composition: 'Composition',
    conceptmap: 'ConceptMap',
    condition: 'Condition',
    consent: 'Consent',
    contract: 'Contract',
    coverage: 'Coverage',
    coverageeligibilityrequest: 'CoverageEligibilityRequest',
    coverageeligibilityresponse: 'CoverageEligibilityResponse',
    detectedissue: 'DetectedIssue',
    device: 'Device',
    devicedefinition: 'DeviceDefinition',
    devicemetric: 'DeviceMetric',
    devicerequest: 'DeviceRequest',
    deviceusestatement: 'DeviceUseStatement',
    diagnosticreport: 'DiagnosticReport',
    documentmanifest: 'DocumentManifest',
    documentreference: 'DocumentReference',
    effectevidencesynthesis: 'EffectEvidenceSynthesis',
    encounter: 'Encounter',
    endpoint: 'Endpoint',
    enrollmentrequest: 'EnrollmentRequest',
    enrollmentresponse: 'EnrollmentResponse',
    episodeofcare: 'EpisodeOfCare',
    eventdefinition: 'EventDefinition',
    evidence: 'Evidence',
    evidencevariable: 'EvidenceVariable',
    examplescenario: 'ExampleScenario',
    explanationofbenefit: 'ExplanationOfBenefit',
    familymemberhistory: 'FamilyMemberHistory',
    flag: 'Flag',
    goal: 'Goal',
    graphdefinition: 'GraphDefinition',
    group: 'Group',
    guidanceresponse: 'GuidanceResponse',
    healthcareservice: 'HealthcareService',
    imagingstudy: 'ImagingStudy',
    immunization: 'Immunization',
    immunizationevaluation: 'ImmunizationEvaluation',
    immunizationrecommendation: 'ImmunizationRecommendation',
    implementationguide: 'ImplementationGuide',
    insuranceplan: 'InsurancePlan',
    invoice: 'Invoice',
    library: 'Library',
    linkage: 'Linkage',
    list: 'List',
    location: 'Location',
    measure: 'Measure',
    measurereport: 'MeasureReport',
    media: 'Media',
    medication: 'Medication',
    medicationadministration: 'MedicationAdministration',
    medicationdispense: 'MedicationDispense',
    medicationknowledge: 'MedicationKnowledge',
    medicationrequest: 'MedicationRequest',
    medicationstatement: 'MedicationStatement',
    medicinalproduct: 'MedicinalProduct',
    medicinalproductauthorization: 'MedicinalProductAuthorization',
    medicinalproductcontraindication: 'MedicinalProductContraindication',
    medicinalproductindication: 'MedicinalProductIndication',
    medicinalproductingredient: 'MedicinalProductIngredient',
    medicinalproductinteraction: 'MedicinalProductInteraction',
    medicinalproductmanufactured: 'MedicinalProductManufactured',
    medicinalproductpackaged: 'MedicinalProductPackaged',
    medicinalproductpharmaceutical: 'MedicinalProductPharmaceutical',
    medicinalproductundesirableeffect: 'MedicinalProductUndesirableEffect',
    messageheader: 'MessageHeader',
    namingsystem: 'NamingSystem',
    nutritionorder: 'NutritionOrder',
    observation: 'Observation',
    observationdefinition: 'ObservationDefinition',
    operationdefinition: 'OperationDefinition',
    operationoutcome: 'OperationOutcome',
    organization: 'Organization',
    organizationaffiliation: 'OrganizationAffiliation',
    parameters: 'Parameters',
    patient: 'Patient',
    paymentnotice: 'PaymentNotice',
    paymentreconciliation: 'PaymentReconciliation',
    person: 'Person',
    plandefinition: 'PlanDefinition',
    practitioner: 'Practitioner',
    practitionerrole: 'PractitionerRole',
    procedure: 'Procedure',
    provenance: 'Provenance',
    questionnaire: 'Questionnaire',
    questionnaireresponse: 'QuestionnaireResponse',
    relatedperson: 'RelatedPerson',
    requestgroup: 'RequestGroup',
    researchdefinition: 'ResearchDefinition',
    researchelementdefinition: 'ResearchElementDefinition',
    researchstudy: 'ResearchStudy',
    researchsubject: 'ResearchSubject',
    riskassessment: 'RiskAssessment',
    riskevidencesynthesis: 'RiskEvidenceSynthesis',
    schedule: 'Schedule',
    searchparameter: 'SearchParameter',
    servicerequest: 'ServiceRequest',
    slot: 'Slot',
    specimen: 'Specimen',
    specimendefinition: 'SpecimenDefinition',
    structuredefinition: 'StructureDefinition',
    structuremap: 'StructureMap',
    subscription: 'Subscription',
    substance: 'Substance',
    substancenucleicacid: 'SubstanceNucleicAcid',
    substancepolymer: 'SubstancePolymer',
    substanceprotein: 'SubstanceProtein',
    substancereferenceinformation: 'SubstanceReferenceInformation',
    substancesourcematerial: 'SubstanceSourceMaterial',
    substancespecification: 'SubstanceSpecification',
    supplydelivery: 'SupplyDelivery',
    supplyrequest: 'SupplyRequest',
    task: 'Task',
    terminologycapabilities: 'TerminologyCapabilities',
    testreport: 'TestReport',
    testscript: 'TestScript',
    valueset: 'ValueSet',
    verificationresult: 'VerificationResult',
    visionprescription: 'VisionPrescription',
};

function inferResourceTypeFromPath(path: string): string | undefined {
    const firstPathSegment = path.split(/[.[/:]/)[0]?.toLowerCase();
    if (!firstPathSegment) return undefined;
    const known = Object.hasOwn(KNOWN_RESOURCE_TYPE_BY_LOWERCASE, firstPathSegment)
        ? KNOWN_RESOURCE_TYPE_BY_LOWERCASE[firstPathSegment]
        : undefined;
    return known ?? KNOWN_FHIR_RESOURCE_TYPES_BY_LOWERCASE.get(firstPathSegment);
}

export function normalizeResourceType(resourceType: string, path: string): string {
    if (resourceType && resourceType !== 'Unknown') return resourceType;
    return inferResourceTypeFromPath(path) ?? resourceType;
}

const CANONICAL_SYSTEM_SUGGESTIONS = new Map<string, string>([
  [
    'http://terminology.hl7.org/CodeSystem/condition-verstatus',
    'http://terminology.hl7.org/CodeSystem/condition-ver-status',
  ],
]);

const VALUE_SET_SYSTEM_SUGGESTIONS = new Map<string, ReadonlyMap<string, string>>([
  [
    'http://hl7.org/fhir/ValueSet/allergyintolerance-clinical',
    new Map([
      [
        'http://terminology.hl7.org/CodeSystem/condition-clinical',
        'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical',
      ],
    ]),
  ],
  [
    'http://hl7.org/fhir/ValueSet/allergyintolerance-verification',
    new Map([
      [
        'http://terminology.hl7.org/CodeSystem/condition-ver-status',
        'http://terminology.hl7.org/CodeSystem/allergyintolerance-verification',
      ],
      [
        'http://terminology.hl7.org/CodeSystem/condition-verstatus',
        'http://terminology.hl7.org/CodeSystem/allergyintolerance-verification',
      ],
    ]),
  ],
]);

export function buildBindingViolationDetails(
  system?: string,
  valueSet?: string,
): Record<string, unknown> | undefined {
  if (!system) return undefined;
  const valueSetBase = valueSet?.split('|')[0];
  const suggestedSystem = (valueSetBase
    ? VALUE_SET_SYSTEM_SUGGESTIONS.get(valueSetBase)?.get(system)
    : undefined)
    ?? CANONICAL_SYSTEM_SUGGESTIONS.get(system);
  return suggestedSystem ? {
    suggestedSystem,
    fixHint: `Replace Coding.system '${system}' with '${suggestedSystem}'.`,
  } : undefined;
}

export interface CreateIssueParams {
    code: ValidationCode | string;
    path: string;
    resourceType: string;
    messageParams?: Record<string, unknown>;
    customMessage?: string;
    profile?: string;
    details?: Record<string, unknown>;
    severityOverride?: ValidationSeverity;
    aspectOverride?: ValidationAspect;
    ruleId?: string;
    target?: Partial<ValidationIssueTarget>;
}

const UNSAFE_DETAIL_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function copySafeDetails(
    target: Record<string, unknown>,
    source: Record<string, unknown> | undefined,
): void {
    if (!source) return;
    for (const [key, value] of Object.entries(source)) {
        if (!UNSAFE_DETAIL_KEYS.has(key)) target[key] = value;
    }
}

function generateIssueId(params: {
    aspect: string;
    severity: ValidationSeverity;
    code: string;
    path: string;
    resourceType: string;
    message: string;
    profile?: string;
    ruleId?: string;
    details: Record<string, unknown>;
}): string {
    return computeValidationIssueId(params);
}

/**
 * Kept for backward-compatible tests/callers. Issue IDs are now deterministic
 * and no longer rely on mutable counters.
 */
export function resetIssueCounter(): void {
}

export function createValidationIssue(params: CreateIssueParams): ValidationIssue {
    const {
        code,
        path,
        resourceType: rawResourceType,
        messageParams = {},
        customMessage,
        profile,
        details,
        severityOverride,
        aspectOverride,
        ruleId,
        target,
    } = params;
    const resourceType = normalizeResourceType(rawResourceType, path);

    const resolvedCode = resolveCode(code);
    const metadata = getCodeMetadata(code);

    const aspect: ValidationAspect = aspectOverride || metadata?.aspect || 'structural';
    const severity: ValidationSeverity = severityOverride || metadata?.severity || 'warning';

    const message = customMessage || formatMessage(resolvedCode, messageParams);
    const humanReadable = getHumanReadableMessage(resolvedCode, messageParams);

    const issueDetails: Record<string, unknown> = {};
    copySafeDetails(issueDetails, details);
    issueDetails.fieldPath = path;
    issueDetails.resourceType = resourceType;
    issueDetails.validationType = `${aspect}-validation`;

    for (const [key, value] of Object.entries(messageParams)) {
        if (
            !UNSAFE_DETAIL_KEYS.has(key)
            && !Object.prototype.hasOwnProperty.call(issueDetails, key)
        ) {
            issueDetails[key] = value;
        }
    }
    if (target?.elementId && !('elementId' in issueDetails)) {
        issueDetails.elementId = target.elementId;
    }
    if (target?.extensionUrl && !('extensionUrl' in issueDetails)) {
        issueDetails.extensionUrl = target.extensionUrl;
    }
    if (target?.sliceName && !('sliceName' in issueDetails)) {
        issueDetails.sliceName = target.sliceName;
    }
    const detailString = (key: string): string | undefined =>
        typeof issueDetails[key] === 'string'
            ? issueDetails[key] as string
            : undefined;
    const issueTarget: ValidationIssueTarget = {
        path: target?.path ?? path,
        elementId: target?.elementId ?? detailString('elementId') ?? path,
        extensionUrl:
            target?.extensionUrl
            ?? detailString('extensionUrl')
            ?? detailString('url'),
        sliceName:
            target?.sliceName
            ?? detailString('sliceName')
            ?? detailString('slice'),
    };

    return {
        id: generateIssueId({
            aspect,
            severity,
            code: resolvedCode,
            path,
            resourceType,
            message,
            profile,
            ruleId,
            details: issueDetails,
        }),
        aspect,
        severity,
        code: resolvedCode,
        message,
        humanReadable,
        path,
        details: issueDetails,
        validationMethod: `${aspect}-validation`,
        timestamp: new Date().toISOString(),
        resourceType,
        schemaVersion: 'R4',
        profile,
        ruleId,
        target: issueTarget,
    };
}

/**
 * Create a terminology binding violation issue.
 * Uses different message templates for primitive codes (no system) vs Coding types (with system).
 */
export function createBindingViolation(params: {
    strength: 'required' | 'extensible' | 'preferred' | 'example';
    code: string;
    system?: string;
    valueSet: string;
    path: string;
    resourceType: string;
    profile?: string;
    missingCodingSystem?: boolean;
    bindingEvidenceDetails?: Record<string, unknown>;
}): ValidationIssue {
    const hasSystem = params.system !== undefined && params.system !== '';

    const codeMap = hasSystem ? {
        required: 'terminology-binding-required',
        extensible: 'terminology-binding-extensible',
        preferred: 'terminology-binding-preferred',
        example: 'terminology-binding-example',
    } as const : {
        required: 'terminology-binding-required-code',
        extensible: 'terminology-binding-extensible-code',
        preferred: 'terminology-binding-preferred-code',
        example: 'terminology-binding-example-code',
    } as const;

    const missingSystemMessage = params.missingCodingSystem && !hasSystem && params.strength === 'required'
        ? `Coding.system is missing for code '${params.code}'; membership in the required value set '${params.valueSet}' cannot be established.`
        : undefined;
    const baseDetails = missingSystemMessage ? { bindingFailureReason: 'missing-coding-system' }
        : buildBindingViolationDetails(params.system, params.valueSet);
    const hasEvidence = params.bindingEvidenceDetails && Object.keys(params.bindingEvidenceDetails).length > 0;
    const mergedDetails = hasEvidence
        ? { ...params.bindingEvidenceDetails, ...baseDetails }
        : baseDetails;
    const issue = createValidationIssue({
        code: codeMap[params.strength],
        path: params.path,
        resourceType: params.resourceType,
        profile: params.profile,
        customMessage: missingSystemMessage,
        details: mergedDetails,
        messageParams: hasSystem ? {
            code: params.code,
            system: params.system,
            valueSet: params.valueSet,
        } : {
            code: params.code,
            valueSet: params.valueSet,
        },
    });
    return missingSystemMessage ? { ...issue, humanReadable: missingSystemMessage } : issue;
}

export function createRequiredElementMissing(params: {
    element: string;
    path: string;
    resourceType: string;
    profile?: string;
}): ValidationIssue {
    return createValidationIssue({
        code: 'structural-required-element-missing',
        path: params.path,
        resourceType: params.resourceType,
        profile: params.profile,
        messageParams: {
            element: params.element,
        },
    });
}

export function createReferenceTypeMismatch(params: {
    actual: string;
    allowed: string[];
    path: string;
    resourceType: string;
}): ValidationIssue {
    return createValidationIssue({
        code: 'reference-type-mismatch',
        path: params.path,
        resourceType: params.resourceType,
        messageParams: {
            actual: params.actual,
            allowed: params.allowed.join(', '),
        },
    });
}

export function createConstraintViolation(params: {
    key: string;
    message: string;
    path: string;
    resourceType: string;
    profile?: string;
    severity?: ValidationSeverity;
}): ValidationIssue {
    return createValidationIssue({
        code: 'profile-constraint-violation',
        path: params.path,
        resourceType: params.resourceType,
        profile: params.profile,
        severityOverride: params.severity,
        messageParams: {
            key: params.key,
            message: params.message,
        },
    });
}

export function createValidationError(params: {
    message: string;
    path: string;
    resourceType: string;
    aspect?: ValidationAspect;
}): ValidationIssue {
    return createValidationIssue({
        code: 'validation-error',
        path: params.path,
        resourceType: params.resourceType,
        aspectOverride: params.aspect,
        customMessage: params.message,
    });
}

/** An incomplete check is never independent evidence that a resource violates a profile. */
export function isIncompleteConformanceIssue(issue: ValidationIssue): boolean {
    const details = typeof issue.details === 'object' && issue.details !== null ? issue.details : undefined;
    const optionalTerminology = issue.code === 'terminology-binding-unverified'
        && !['error', 'fatal'].includes(issue.severity)
        && ['preferred', 'example'].includes(String(details?.strength));
    return !optionalTerminology && (
        ['internal-error', 'validation-error', 'profile-not-found', 'profile-not-resolved'].includes(issue.code ?? '')
        || details?.validationComplete === false || details?.validationStatus === 'incomplete');
}

/**
 * Create a "profile could not be loaded" completeness diagnostic.
 *
 * The loader already answers `null` for a profile that is simply not there, so
 * a thrown failure is something else: the store was unreadable, the definition
 * did not parse, the cache failed. Collapsing both into "no profile" skips the
 * snapshot-based checks and returns a result that looks cleaner than it is.
 *
 * Severity is `warning` rather than `error`: the resource is not known to be
 * wrong, only unchecked against this profile.
 */
export function createProfileUnreadable(params: {
    profileUrl: string;
    resourceType: string;
    path?: string;
    reason: 'structural-profile' | 'claimed-profile' | 'base-definition';
    error?: unknown;
}): ValidationIssue {
    return createValidationIssue({
        code: 'profile-unreadable',
        path: params.path ?? params.resourceType,
        resourceType: params.resourceType,
        severityOverride: 'warning',
        customMessage: params.reason === 'base-definition'
            ? `The base definition '${params.profileUrl}' could not be loaded, so properties `
              + 'outside the profile could not be checked against it. Unknown-element '
              + 'findings are withheld rather than reported on an unverified basis.'
            : `Profile '${params.profileUrl}' could not be loaded, so the resource was not `
              + 'checked against it. This is a profile availability problem, not a finding '
              + 'about the resource.',
        details: {
            validationStatus: 'incomplete',
            reason: params.reason,
            ...profileCanonicalMetadata(params.profileUrl),
            ...(params.error === undefined ? {} : validationFailureMetadata(params.error)),
        },
    });
}

export interface ExpectedIssueAnchor {
  severity: ValidationIssue['severity'];
  kind: string;
  pathPattern: string;
  codeHint?: string;
}

export interface StableIssueSummaryOptions {
  ignoredCodes?: string[];
}

const DEFAULT_IGNORED_CODES = ['validation-error'];

export function issuePathMatchesPattern(actualPath: string | undefined, pattern: string): boolean {
  const path = actualPath ?? '';
  if (pattern.endsWith('.*')) {
    return path === pattern.slice(0, -2) || path.startsWith(pattern.slice(0, -1));
  }

  const source = pattern
    .replace(/[|\\{}()[\]^$+?.]/g, '\\$&')
    .replaceAll('*', '.*');
  return new RegExp(`^${source}$`).test(path);
}

export function issueMatchesAnchor(issue: ValidationIssue, expected: ExpectedIssueAnchor): boolean {
  const code = issue.code ?? '';
  const expectedCode = expected.codeHint ?? expected.kind;
  return issue.severity === expected.severity
    && code.startsWith(expectedCode)
    && issuePathMatchesPattern(issue.path, expected.pathPattern);
}

export function stableIssues(
  issues: ValidationIssue[],
  options: StableIssueSummaryOptions = {},
): ValidationIssue[] {
  const ignoredCodes = options.ignoredCodes ?? DEFAULT_IGNORED_CODES;
  return issues.filter(issue => !ignoredCodes.includes(issue.code ?? ''));
}

export function summarizeIssueAnchors(
  issues: ValidationIssue[],
  options: StableIssueSummaryOptions = {},
): string {
  return stableIssues(issues, options)
    .map(issue => `${issue.severity} ${issue.code} ${issue.path ?? '<resource>'}`)
    .sort()
    .join('\n');
}

/**
 * Stable contract fingerprint for grouping and regression tests.
 *
 * Unlike ValidationIssue.id, this intentionally excludes message text, details,
 * timestamps, and generated ids. Those fields may change when diagnostics get
 * clearer; the fingerprint only tracks the issue identity consumers rely on.
 */
export function issueFingerprint(issue: ValidationIssue): string {
  return computeValidationIssueId({
    aspect: issue.aspect,
    severity: issue.severity,
    code: issue.code,
    path: issue.path,
    resourceType: typeof issue.resourceType === 'string' ? issue.resourceType : undefined,
    profile: typeof issue.profile === 'string' ? issue.profile : undefined,
    ruleId: typeof issue.ruleId === 'string' ? issue.ruleId : undefined,
  });
}

export function summarizeIssueFingerprints(
  issues: ValidationIssue[],
  options: StableIssueSummaryOptions = {},
): string {
  return stableIssues(issues, options)
    .map(issue => `${issueFingerprint(issue)} ${issue.severity} ${issue.code ?? '<code>'} ${issue.path ?? '<resource>'}`)
    .sort()
    .join('\n');
}

/**
 * Why a binding stayed unverified, in terms an operator can act on: which
 * local store answered, which servers were asked and how each answered.
 */

/** Why local resolution could not decide; `TERMINOLOGY_UNVERIFIED_REASONS` in the validators must stay within this set. */
export type UnverifiedBindingCause =
    | 'empty-expansion'
    | 'unsupported-filter'
    | 'unenumerable-system-include'
    | 'incomplete-expansion'
    | 'unresolvable-snomed-extension-filter'
    | 'versioned-binding-unverified'
    | 'validation-error';

/** How a terminology server left a `$validate-code` request undecided. */
export type RemoteValueSetUnverifiedReason =
    | 'delegation-disabled'
    | 'no-server'
    | 'circuit-open'
    | 'value-set-not-found'
    | 'release-incompatible-valueset'
    | 'server-failure';

export interface TerminologyServerAttempt {
    url: string;
    reason: RemoteValueSetUnverifiedReason;
}

export interface UnverifiedBindingDiagnostic {
    cause: UnverifiedBindingCause;
    /** `none`: no definition in any store; `incomplete`: found, but not enumerable locally. */
    localExpansion: 'none' | 'incomplete';
    serverAttempts: TerminologyServerAttempt[];
    /** Present when no server was asked at all. */
    serverSkipped?: 'no-server' | 'delegation-disabled' | 'not-needed';
    /** Whether the tenant's installed packages were part of the local stores. */
    packageScope: 'tenant' | 'none';
}

const SERVER_FAILURE_REASONS = new Set<RemoteValueSetUnverifiedReason>([
    'server-failure',
    'circuit-open',
]);

/** Identity of one binding decision, shared by the resolver and the issue builder. */
export function unverifiedBindingKey(
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    fhirVersion: string | undefined,
    codeSystemVersion: string | undefined,
): string {
    return JSON.stringify([fhirVersion ?? '', valueSetUrl, system ?? '', code, codeSystemVersion ?? '']);
}

/**
 * Every asked server failed to return a usable answer. That is an execution
 * failure of the check, not an unknown value set, and is reported as such.
 */
export function isTerminologyServerFailure(diagnostic: UnverifiedBindingDiagnostic): boolean {
    return diagnostic.serverAttempts.length > 0
        && diagnostic.serverAttempts.every(attempt => SERVER_FAILURE_REASONS.has(attempt.reason));
}

export function describeUnverifiedBinding(diagnostic: UnverifiedBindingDiagnostic): string {
    if (isTerminologyServerFailure(diagnostic)) {
        return 'The configured terminology servers did not return a usable validation result (timeout, error, malformed response, or open circuit). '
            + 'Check connectivity and server health, then validate again.';
    }
    switch (diagnostic.cause) {
        case 'empty-expansion':
            return diagnostic.serverAttempts.length > 0
                ? 'No installed package defines this value set and the configured terminology servers do not know it. '
                    + 'Install the IG package that defines it, or configure a terminology server that serves it.'
                : 'No installed package defines this value set and no terminology server was asked for this FHIR release. '
                    + 'Install the IG package that defines it, or configure a terminology server.';
        case 'unsupported-filter':
        case 'unenumerable-system-include':
        case 'unresolvable-snomed-extension-filter':
            return 'The value set definition was found, but its compose rules cannot be evaluated locally. '
                + 'Configure a terminology server that knows the value set, or install the package that carries the complete CodeSystem.';
        case 'incomplete-expansion':
            return 'The value set\'s stored expansion lists fewer codes than it declares, so absence from it proves nothing. '
                + 'Configure a terminology server that knows the value set, or install a package with its complete expansion.';
        case 'versioned-binding-unverified':
            return 'Install the exact CodeSystem version and its ValueSet definitions, or configure a terminology server that can verify this versioned binding.';
        case 'validation-error':
            return 'The binding check failed unexpectedly. Check the validator logs, then validate again.';
    }
}

/** Issue `details` carrying the diagnostic in the shape the inspection UI reads. */
export function unverifiedBindingDetails(
    diagnostic: UnverifiedBindingDiagnostic,
): Record<string, unknown> {
    return {
        terminologyDiagnostic: {
            kind: isTerminologyServerFailure(diagnostic) ? 'terminology-server-failure' : 'binding-unverified',
            cause: diagnostic.cause,
            localExpansion: diagnostic.localExpansion,
            serverAttempts: diagnostic.serverAttempts,
            ...(diagnostic.serverSkipped ? { serverSkipped: diagnostic.serverSkipped } : {}),
            packageScope: diagnostic.packageScope,
        },
        recommendation: describeUnverifiedBinding(diagnostic),
    };
}

/**
 * Create a "binding could not be verified" informational issue.
 *
 * Emitted when a coded element's ValueSet cannot be expanded locally and no
 * terminology server confirmed the code. Distinct from a binding violation:
 * the code is not known to be wrong, only unverifiable. Severity is
 * informational so it never gates, but the skip becomes visible instead of
 * silent (gap P-3). When every asked server failed rather than answered, the
 * check did not run and the issue says so under `terminology-server-failure`,
 * at the same severity so an outage never changes the gating verdict.
 */
export function createBindingUnverified(params: {
    strength: 'required' | 'extensible' | 'preferred';
    code: string;
    system?: string;
    valueSet: string;
    path: string;
    resourceType: string;
    profile?: string;
    /** Override the default `information` severity (e.g. `warning` under a strict policy). */
    severityOverride?: ValidationSeverity;
    diagnostic?: UnverifiedBindingDiagnostic;
    bindingEvidenceDetails?: Record<string, unknown>;
}): ValidationIssue {
    const serverFailure = params.diagnostic !== undefined && isTerminologyServerFailure(params.diagnostic);
    return createValidationIssue({
        code: serverFailure ? 'terminology-server-failure' : 'terminology-binding-unverified',
        path: params.path,
        resourceType: params.resourceType,
        profile: params.profile,
        severityOverride: params.severityOverride ?? (serverFailure ? 'information' : undefined),
        details: {
            ...(params.bindingEvidenceDetails ?? {}),
            validationComplete: false,
            validationStatus: 'incomplete',
            reason: serverFailure ? 'server-failure' : 'binding-unverified',
            ...(params.diagnostic ? unverifiedBindingDetails(params.diagnostic) : {}),
        },
        messageParams: {
            code: params.code,
            system: params.system,
            valueSet: params.valueSet,
            strength: params.strength,
        },
    });
}

/**
 * Create a visible completeness diagnostic when the bound ValueSet itself
 * cannot be resolved. This also covers text-only CodeableConcept values: even
 * without a Coding to test, an unavailable additional binding must not vanish
 * from the validation result.
 */
export function createValueSetUnavailable(params: {
    strength: 'required' | 'extensible' | 'preferred';
    valueSet: string;
    path: string;
    resourceType: string;
    profile?: string;
    severityOverride?: ValidationSeverity;
}): ValidationIssue {
    return createValidationIssue({
        code: 'terminology-valueset-unavailable',
        path: params.path,
        resourceType: params.resourceType,
        profile: params.profile,
        severityOverride: params.severityOverride,
        details: {
            validationComplete: false,
            validationStatus: 'incomplete',
            reason: 'valueset-unavailable',
            recommendation: 'No installed package defines this value set and no terminology server could resolve it. '
                + 'Install the IG package that defines it, or configure a terminology server that serves it.',
        },
        messageParams: {
            valueSet: params.valueSet,
            strength: params.strength,
        },
    });
}
