import type { ValidationIssue, ValidationSeverity } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';

const WG_EXTENSION = 'http://hl7.org/fhir/StructureDefinition/structuredefinition-wg';
const STANDARDS_STATUS_EXTENSION = 'http://hl7.org/fhir/StructureDefinition/structuredefinition-standards-status';
const COMMITTEE_PAGES = 'http://www.hl7.org/Special/committees/';

/** The reference validator's HL7 work groups: name, alternative name, committee page. */
const HL7_WORK_GROUPS: Record<string, readonly [string, string | null, string]> = {
  aid: ['Application Implementation and Design', null, 'java'],
  arden: ['Arden Syntax', null, 'arden'],
  brr: ['Biomedical Research and Regulation', null, 'rcrim'],
  cbcc: ['Community Based Collaborative Care', null, 'cbcc'],
  cdamg: ['CDA Management Group', null, 'cdamg'],
  cds: ['Clinical Decision Support', null, 'dss'],
  cg: ['Clinical Genomics', null, 'clingenomics'],
  cgp: ['Cross-Group Projects', null, 'cgp'],
  cic: ['Clinical Interoperability Council', null, 'cic'],
  cimi: ['Clinical Information Modeling Initiative', null, 'cimi'],
  claims: ['Payer/Provider Information Exchange Work Group', null, 'claims'],
  cqi: ['Clinical Quality Information', null, 'cqi'],
  dev: ['Devices', null, 'healthcaredevices'],
  ehr: ['Electronic Health Records', null, 'ehr'],
  ec: ['Emergency Care', null, 'emergencycare'],
  fhir: ['FHIR Infrastructure', null, 'fiwg'],
  fmg: ['FHIR Management Group', null, 'fhirmg'],
  fm: ['Financial Management', null, 'fm'],
  hsi: ['Health Standards Integration', null, 'hsi'],
  hsswg: ['Human and Social Services', null, 'hsswg'],
  hta: ['Terminology Authority', null, 'termauth'],
  ictc: ['Conformance', null, 'ictc'],
  ii: ['Imaging Integration', null, 'imagemgt'],
  inm: ['Infrastructure And Messaging', null, 'inm'],
  its: ['Implementable Technology Specifications', null, 'xml'],
  lhs: ['Learning Health Systems', null, 'lhs'],
  mnm: ['Modeling and Methodology', null, 'mnm'],
  mobile: ['Mobile Health', null, 'mobile'],
  oo: ['Orders and Observations', null, 'orders'],
  pa: ['Patient Administration', null, 'pafm'],
  pe: ['Patient Empowerment', null, 'patientempowerment'],
  pc: ['Patient Care', null, 'patientcare'],
  pher: ['Public Health', null, 'pher'],
  phx: ['Pharmacy', null, 'medication'],
  sd: ['Structured Documents', null, 'structure'],
  sec: ['Security', null, 'secure'],
  soa: ['Services Oriented Architecture', null, 'soa'],
  ti: ['Terminology Infrastructure', 'Vocabulary', 'Vocab'],
  tsmg: ['Terminology Services Management Group (TSMG)', null, 'tsmg'],
  us: ['US Realm Steering Committee', null, 'usrealm'],
  v2: ['V2 Management Group', null, 'v2management'],
  vocab: ['Terminology Infrastructure', 'Vocabulary', 'Vocab'],
};

/** The publication statuses each standards status allows. */
const STANDARDS_STATUS_ALLOWS: Record<string, readonly string[]> = {
  draft: ['draft'],
  normative: ['active'],
  'trial-use': ['draft', 'active'],
  informative: ['draft', 'active', 'retired'],
  deprecated: ['retired'],
  withdrawn: ['retired'],
  external: ['draft', 'active', 'retired'],
};

const CANONICAL_RESOURCE_TYPES = new Set([
  'ActivityDefinition', 'ActorDefinition', 'CapabilityStatement', 'ChargeItemDefinition', 'Citation', 'CodeSystem',
  'CompartmentDefinition', 'ConceptMap', 'ConditionDefinition', 'EffectEvidenceSynthesis', 'EventDefinition',
  'Evidence', 'EvidenceReport', 'EvidenceVariable', 'ExampleScenario', 'GraphDefinition', 'ImplementationGuide',
  'Library', 'Measure', 'MessageDefinition', 'NamingSystem', 'ObservationDefinition', 'OperationDefinition',
  'PlanDefinition', 'Questionnaire', 'Requirements', 'ResearchDefinition', 'ResearchElementDefinition',
  'RiskEvidenceSynthesis', 'SearchParameter', 'SpecimenDefinition', 'StructureDefinition', 'StructureMap',
  'SubscriptionTopic', 'TerminologyCapabilities', 'TestPlan', 'TestScript', 'ValueSet',
]);

type FhirRecord = Record<string, unknown>;

export function validateCanonicalResourceMetadata(
  resource: FhirRecord,
  options: { forPublication?: boolean } = {},
): ValidationIssue[] {
  const resourceType = resource.resourceType;
  if (typeof resourceType !== 'string' || !CANONICAL_RESOURCE_TYPES.has(resourceType)) return [];
  const issues: ValidationIssue[] = [];
  const report = (code: string, message: string, severity: ValidationSeverity) => {
    issues.push(createValidationIssue({ code, path: resourceType, resourceType, customMessage: message, severityOverride: severity }));
  };

  const standardsStatus = extensionsOf(resource, STANDARDS_STATUS_EXTENSION)[0]?.valueCode;
  const allowed = typeof standardsStatus === 'string' && Object.hasOwn(STANDARDS_STATUS_ALLOWS, standardsStatus)
    ? STANDARDS_STATUS_ALLOWS[standardsStatus]
    : undefined;
  if (allowed && typeof resource.status === 'string' && resource.status && !allowed.includes(resource.status)) {
    report('business-rule-sd-status-consistency',
      `The resource status '${resource.status}' and the standards status '${standardsStatus}' are not consistent`, 'warning');
  }
  if (typeof resource.version === 'string' && resource.version.includes('#')) {
    report('business-rule-version-hash', `Version '${resource.version}' contains a '#', which is problematic, as this `
      + 'character is used in some URLs to separate the version and the fragment id', 'warning');
  }
  if (typeof resource.url === 'string' && resource.url.startsWith('http://hl7.org/fhir/')) {
    workGroupFindings(resource, options.forPublication === true).forEach(([code, message, severity]) => report(code, message, severity));
  }
  return issues;
}

function workGroupFindings(resource: FhirRecord, forPublication: boolean): Array<[string, string, ValidationSeverity]> {
  const findings: Array<[string, string, ValidationSeverity]> = [];
  const nominations = extensionsOf(resource, WG_EXTENSION);
  if (nominations.length > 1) {
    findings.push(['business-rule-wg-multiple', `This resource has more than one workgroup extension (${WG_EXTENSION})`, 'error']);
  }
  const wg = nominations[0]?.valueCode;
  if (typeof wg !== 'string') {
    // HL7 publication policy is stricter than the extension's FHIR min=0.
    if (forPublication && !(typeof resource.url === 'string' && resource.url.includes('http://hl7.org/fhir/sid'))) {
      findings.push(['business-rule-wg-missing',
        `When HL7 is publishing a resource, it must declare its work group using ${WG_EXTENSION}`, 'error']);
    }
    return findings;
  }
  const group = Object.hasOwn(HL7_WORK_GROUPS, wg) ? HL7_WORK_GROUPS[wg] : undefined;
  if (!group) return [...findings, ['business-rule-wg-unknown', `The nominated WG '${wg}' is unknown`, 'error']];

  const [name, alternative, page] = group;
  const publishers = [name, alternative].filter((value): value is string => value !== null)
    .map(value => `HL7 International / ${value}`);
  const publisher = typeof resource.publisher === 'string' ? resource.publisher : '';
  if (!publisher) {
    findings.push(['business-rule-wg-publisher-missing',
      `When HL7 is publishing a resource, the publisher must be provided, and for WG '${wg}' it should be '${publishers[0]}'`, 'warning']);
  } else if (!publishers.some(expected => normalizePublisher(expected) === normalizePublisher(publisher))) {
    const expectation = publishers.length > 1 ? `either '${publishers.join("' or '")}'` : `'${publishers[0]}'`;
    // One that names an HL7 group ("… / …") and gets it wrong is an error.
    findings.push(['business-rule-wg-publisher',
      `The nominated WG '${wg}' means that the publisher should be ${expectation} but '${publisher}' was found`,
      publisher.includes('/') ? 'error' : 'warning']);
  }
  const committeePage = `${COMMITTEE_PAGES}${page}`;
  if (!contactUrls(resource.contact).some(url => isCommitteePage(url, committeePage))) {
    findings.push(['business-rule-wg-contact',
      `The nominated WG '${wg}' means that the contact url should be '${committeePage}' but it was not found`, 'warning']);
  }
  return findings;
}

function extensionsOf(resource: FhirRecord, url: string): FhirRecord[] {
  return records(resource.extension).filter(extension => extension.url === url);
}

function contactUrls(contacts: unknown): string[] {
  return records(contacts).flatMap(contact => records(contact.telecom))
    .filter(telecom => telecom.system === 'url' && typeof telecom.value === 'string')
    .map(telecom => telecom.value as string);
}

function normalizePublisher(value: string): string {
  return value.toLowerCase()
    .replace(/\bhealth\s+level\s+seven\b/g, 'hl7')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function isCommitteePage(actual: string, expected: string): boolean {
  const normalizedActual = normalizePage(actual);
  const normalizedExpected = normalizePage(expected);
  return normalizedActual === normalizedExpected || normalizedActual.startsWith(`${normalizedExpected}/`);
}

function normalizePage(value: string): string {
  return value.toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/index\.(cfm|html?)$/, '')
    .replace(/\/$/, '');
}

function records(value: unknown): FhirRecord[] {
  return Array.isArray(value)
    ? value.filter((item): item is FhirRecord => typeof item === 'object' && item !== null && !Array.isArray(item))
    : [];
}

/** Identifier regex from the FHIR R4 invariant. */
const IDENTIFIER_REGEX = /^[A-Z]([A-Za-z0-9_]){0,254}$/;

/**
 * Map from resource type to the invariant key (and short prefix) the
 * Java reference validator emits in its OperationOutcome. Keeping the
 * key in the message text lets the conformance diff match Java's output
 * via the `details.text` heuristic.
 *
 * Questionnaire is intentionally omitted — que-0 is handled by the
 * QuestionnaireValidator alongside que-1…que-12.
 */
const NAME_INVARIANT_KEYS: Record<string, string> = {
    Measure: 'mea-0',
    CodeSystem: 'csd-0',
    ValueSet: 'vsd-0',
    ConceptMap: 'cmd-0',
    NamingSystem: 'nsd-0',
    CapabilityStatement: 'cnl-0',
    MessageDefinition: 'cnl-0',
    OperationDefinition: 'opd-0',
    StructureDefinition: 'sdf-0',
    StructureMap: 'smp-0',
    GraphDefinition: 'gdf-0',
    SearchParameter: 'spd-0',
    CompartmentDefinition: 'cpd-0',
    ImplementationGuide: 'ig-0',
    TerminologyCapabilities: 'cnl-0',
    ExampleScenario: 'cnl-0',
    Library: 'lib-0',
    ActivityDefinition: 'asd-0',
    PlanDefinition: 'pdf-0',
    EventDefinition: 'cnl-0',
    ChargeItemDefinition: 'cnl-0',
};

export class CanonicalResourceInvariantValidator {
    /**
     * Evaluate the name-as-identifier invariant for any canonical /
     * knowledge-artifact resource. Returns an empty array for resource
     * types that don't carry the invariant.
     */
    /**
     * A constraint key identifies an invariant. Reusing one for a different
     * expression means two different rules answer to the same name, and a
     * reader tracing a failure back to its definition finds the wrong one.
     * Reusing a key for the *same* expression is how a profile restates an
     * inherited invariant and is allowed.
     */
    private validateConstraintKeyReuse(resource: Record<string, unknown>): ValidationIssue[] {
        const issues: ValidationIssue[] = [];
        const seen = new Map<string, { expression: string; location: string }>();

        for (const source of ['differential', 'snapshot'] as const) {
            const container = asRecord(resource[source]);
            const elements = Array.isArray(container?.element) ? container.element : [];
            for (const element of elements) {
                const elementRecord = asRecord(element);
                const location = typeof elementRecord?.path === 'string' ? elementRecord.path : '';
                const constraints = Array.isArray(elementRecord?.constraint)
                    ? elementRecord.constraint
                    : [];
                for (const constraint of constraints) {
                    const record = asRecord(constraint);
                    const key = typeof record?.key === 'string' ? record.key : '';
                    if (!key) continue;
                    const expression = typeof record?.expression === 'string' ? record.expression : '';
                    const previous = seen.get(key);
                    if (!previous) {
                        seen.set(key, { expression, location });
                        continue;
                    }
                    if (previous.expression === expression) continue;
                    issues.push(createValidationIssue({
                        code: 'canonical-resource-constraint-key-reused',
                        path: location || 'StructureDefinition',
                        resourceType: 'StructureDefinition',
                        customMessage:
                            `The constraint key '${key}' already exists at the location `
                            + `'${previous.location}' with a different expression`,
                        severityOverride: 'error',
                        details: { key, location, previousLocation: previous.location },
                    }));
                }
            }
        }

        return issues;
    }

    validate(resource: unknown, options: { forPublication?: boolean } = {}): ValidationIssue[] {
        const resourceRecord = asRecord(resource);
        if (!resourceRecord || typeof resourceRecord.resourceType !== 'string') return [];
        const issues: ValidationIssue[] = [];
        const rt = resourceRecord.resourceType;

        // Universal name-as-identifier invariant
        const key = Object.hasOwn(NAME_INVARIANT_KEYS, rt) ? NAME_INVARIANT_KEYS[rt] : undefined;
        if (key && typeof resourceRecord.name === 'string') {
            const name = resourceRecord.name;
            if (!IDENTIFIER_REGEX.test(name)) {
                issues.push(createValidationIssue({
                    code: `canonical-resource-invariant-${key}`,
                    path: rt,
                    resourceType: rt,
                    customMessage:
                        `Constraint failed: ${key}: 'Name should be usable as an identifier ` +
                        `for the module by machine processing applications such as code generation'`,
                    severityOverride: 'warning',
                }));
            }
        }

        issues.push(...validateCanonicalResourceMetadata(resourceRecord, options));

        if (rt === 'StructureDefinition') {
            issues.push(...this.validateConstraintKeyReuse(resourceRecord));
        }

        // Resource-specific business rules
        if (rt === 'SearchParameter') {
            issues.push(...this.validateSearchParameter(resourceRecord));
        }

        return issues;
    }

    /**
     * Resource-specific business rules for SearchParameter.
     *
     * Currently enforces:
     *   - `type = 'composite'` requires `component.count() >= 2`
     *     (Java baseline `sp-composite`).
     */
    private validateSearchParameter(resource: Record<string, unknown>): ValidationIssue[] {
        const issues: ValidationIssue[] = [];

        if (resource.type === 'composite') {
            const componentCount = Array.isArray(resource.component) ? resource.component.length : 0;
            if (componentCount < 2) {
                issues.push(createValidationIssue({
                    code: 'business-rule-sp-composite',
                    path: 'SearchParameter',
                    resourceType: 'SearchParameter',
                    customMessage:
                        `When the SearchParameter has a type of 'composite', ` +
                        `then the SearchParameter must define two or more components`,
                    severityOverride: 'error',
                }));
            }
        }

        return issues;
    }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value as Record<string, unknown>
        : undefined;
}
