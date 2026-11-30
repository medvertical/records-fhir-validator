import type { ValidationIssue } from '@records-fhir/validation-types';
import {
  IPS_ABSENT_UNKNOWN_SYSTEM,
  SNOMED_SYSTEM,
  type FhirRelease,
  type TxKnowledgeLookupClient,
} from './tx-knowledge-lookup.js';
import type { TerminologyResolutionConfig } from '../valueset-types.js';

type FhirRecord = Record<string, unknown>;

const SNOMED_KNOWN_ABSENT_CONTEXTS = new Set([
  '410516002', // Known absent
  '410594000', // Definitely NOT present
  '1381510001', // Known absent (recent SNOMED edition)
]);

interface NegationClassification {
  kind: 'absent' | 'no-info';
  code: string;
  display?: string;
}

export async function validateNegationClinicalRules(
  resource: FhirRecord,
  lookup: TxKnowledgeLookupClient,
  config: TerminologyResolutionConfig | undefined,
  fhirVersion: FhirRelease,
): Promise<ValidationIssue[]> {
  const resourceType = typeof resource.resourceType === 'string' ? resource.resourceType : '';
  if (resourceType !== 'AllergyIntolerance' && resourceType !== 'Condition') return [];

  const codings = extractCodings(resource.code);
  if (codings.length === 0) return [];

  const isRefuted = hasVerificationCode(resource.verificationStatus, 'refuted');
  const hasReaction = resourceType === 'AllergyIntolerance'
    && Array.isArray(resource.reaction) && resource.reaction.length > 0;
  if (!isRefuted && !hasReaction) return [];

  const issues: ValidationIssue[] = [];
  for (const coding of codings) {
    const classification = await classifyNegationCoding(coding, lookup, config, fhirVersion);
    if (!classification) continue;
    const label = classification.display
      ? `${classification.code} ('${classification.display}')`
      : classification.code;

    if (isRefuted) {
      issues.push({
        severity: 'warning',
        code: 'tx-knowledge-negation-refuted',
        path: `${resourceType}.code`,
        message: classification.kind === 'no-info'
          ? `The code ${label} says there is no information, so there is nothing to refute`
          : `The code ${label} says the patient doesn't have something, and it is refuted: this is understood as refuting the negative - that the patient does have it`,
        aspect: 'terminology',
      });
    }

    if (hasReaction) {
      issues.push({
        severity: 'warning',
        code: 'tx-knowledge-negation-reaction',
        path: 'AllergyIntolerance.reaction[0]',
        message: classification.kind === 'no-info'
          ? `The code ${label} says there is no information about allergies or intolerances, but there is a reaction`
          : `The code ${label} says the patient doesn't have an allergy or intolerance, but there is a reaction`,
        aspect: 'terminology',
      });
    }
  }
  return issues;
}

async function classifyNegationCoding(
  coding: { system?: string; code: string; display?: string },
  lookup: TxKnowledgeLookupClient,
  config: TerminologyResolutionConfig | undefined,
  fhirVersion: FhirRelease,
): Promise<NegationClassification | null> {
  if (coding.system === IPS_ABSENT_UNKNOWN_SYSTEM) {
    if (coding.code.startsWith('no-known-')) {
      return { kind: 'absent', code: coding.code, display: coding.display };
    }
    if (coding.code.startsWith('no-') && coding.code.endsWith('-info')) {
      return { kind: 'no-info', code: coding.code, display: coding.display };
    }
    return null;
  }

  if (coding.system === SNOMED_SYSTEM) {
    const info = await lookup.lookupSnomed(coding.code, config, fhirVersion);
    if (!info) return null;
    const display = info.display ?? coding.display;
    if (info.findingContext && SNOMED_KNOWN_ABSENT_CONTEXTS.has(info.findingContext)) {
      return { kind: 'absent', code: coding.code, display };
    }
    if (info.inactive && display && /^no (?:known|current)\b/i.test(display)) {
      return { kind: 'absent', code: coding.code, display };
    }
  }
  return null;
}

function hasVerificationCode(verificationStatus: unknown, targetCode: string): boolean {
  return extractCodings(verificationStatus).some(c => c.code === targetCode);
}

function extractCodings(cc: unknown): Array<{ system?: string; code: string; display?: string }> {
  const rec = toRecord(cc);
  const list = Array.isArray(rec?.coding) ? rec.coding : [];
  const out: Array<{ system?: string; code: string; display?: string }> = [];
  for (const raw of list) {
    const c = toRecord(raw);
    if (typeof c?.code === 'string' && c.code.length > 0) {
      out.push({
        system: typeof c.system === 'string' ? c.system : undefined,
        code: c.code,
        display: typeof c.display === 'string' ? c.display : undefined,
      });
    }
  }
  return out;
}

function toRecord(value: unknown): FhirRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as FhirRecord : undefined;
}
