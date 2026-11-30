import { isAbsoluteCodeSystemUri } from './terminology-core-code-system-rules.js';

export function buildCodeSystemUrlDetails(systemUrl: string): Record<string, unknown> {
  const oidPattern = /^\d+(?:\.\d+)+$/;
  if (oidPattern.test(systemUrl)) {
    const suggestedSystem = `urn:oid:${systemUrl}`;
    return {
      expectedSystemType: 'absolute CodeSystem URI',
      suggestedSystem,
      fixHint: `Use '${suggestedSystem}' if this Coding.system is an OID; otherwise replace Coding.system with the absolute CodeSystem.url that defines the code.`,
    };
  }

  if (!isAbsoluteCodeSystemUri(systemUrl)) {
    return {
      expectedSystemType: 'absolute CodeSystem URI',
      fixHint: `Replace Coding.system '${systemUrl}' with the absolute CodeSystem.url that defines the code; Coding.system cannot be a local label or code-system mnemonic.`,
    };
  }

  return {
    expectedSystemType: 'known CodeSystem URI',
    fixHint: `Verify '${systemUrl}' is the canonical CodeSystem.url and provide a local CodeSystem package/cache or terminology server that can validate it.`,
  };
}

const KNOWN_CODE_SYSTEM_URL_PATTERNS: readonly RegExp[] = [
  /^http:\/\/hl7\.org\/fhir\//,
  /^http:\/\/terminology\.hl7\.org\//,
  /^http:\/\/loinc\.org\/?$/,
  /^https?:\/\/snomed\.info\/sct/,
  /^http:\/\/unitsofmeasure\.org\/?$/,
  /^http:\/\/www\.nlm\.nih\.gov\/research\/umls\/rxnorm/,
  /^urn:oid:/,
  /^urn:iso:/,
  /^urn:ietf:/,
  /^urn:uuid:/,
  /^http:\/\/hl7\.org\/fhir\/sid\/icd/,
  /^https?:\/\/id\.who\.int\/icd\//,
  /^http:\/\/www\.cms\.gov\/Medicare\/Coding\/ICD10\/?$/,
  /^http:\/\/www\.whocc\.no\/atc/,
  /^http:\/\/unstats\.un\.org\//,
  /^http:\/\/dicom\.nema\.org\//,
  /^http:\/\/www\.ama-assn\.org\/go\/cpt/,
  /^http:\/\/hl7\.org\/fhir\/sid\//,
  /^http:\/\/www\.iso\.org\//,
  /^http:\/\/ihe\.net\//,
  /^http:\/\/ihe-d\.de\//,
  /^http:\/\/nucc\.org\//,
  /^https?:\/\/www\.nubc\.org\//,
  /^http:\/\/fdasis\.nlm\.nih\.gov/,
  /^http:\/\/ncimeta\.nci\.nih\.gov/,
  /^http:\/\/varnomen\.hgvs\.org/,
  /^http:\/\/www\.genenames\.org/,
  /^http:\/\/clinicaltrials\.gov/,
  /^http:\/\/www\.ada\.org\/snodent/,
  /^http:\/\/cts2\.nlm\.nih\.gov/,
  /^http:\/\/standardterms\.edqm\.eu\/?$/,
  /^http:\/\/fhir\.nl\//,
  /^http:\/\/fhir\.ch\//,
  /^https:\/\/fhir\.hl7\.org\.uk\//,
  /^https:\/\/hl7chile\.cl\/fhir\//,
  /^https?:\/\/fhir\.ee\//,
  /^https?:\/\/fhir\.bbmri\.de\//,
  /^http:\/\/fhir\.fi\//,
  /^https?:\/\/.*\.hl7\.org\//,
  /^urn:ietf:bcp:47$/,
  /^http:\/\/fhir\.synapxe\.sg\/CodeSystem\//,
];

export function validateCodeSystemUrl(systemUrl: string): { valid: boolean; message?: string } {
  if (KNOWN_CODE_SYSTEM_URL_PATTERNS.some(pattern => pattern.test(systemUrl))) {
    return { valid: true };
  }

  if (!isAbsoluteCodeSystemUri(systemUrl)) {
    return { valid: false, message: `CodeSystem URL should be an absolute URI: '${systemUrl}'` };
  }

  return { valid: false, message: `Unknown CodeSystem URL: ${systemUrl}` };
}
