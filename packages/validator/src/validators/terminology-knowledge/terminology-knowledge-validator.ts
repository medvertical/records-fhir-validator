import type { ValidationIssue } from '@records-fhir/validation-types';
import type { TerminologyValidationPort } from '../../core/executors/terminology-validation-port.js';
import {
  txKnowledgeLookupClient,
  type FhirRelease,
  type TxKnowledgeLookupClient,
} from './tx-knowledge-lookup.js';
import { validateLoincObservationInstance } from './loinc-clinical-rules.js';
import { validateLoincStructureDefinition } from './loinc-sd-rules.js';
import { validateSnomedInstance } from './snomed-clinical-rules.js';
import { validateSnomedStructureDefinition } from './snomed-sd-rules.js';
import { validateNegationClinicalRules } from './negation-clinical-rules.js';

type FhirRecord = Record<string, unknown>;

const SNOMED_INSTANCE_TYPES = new Set([
  'Condition', 'Procedure', 'Observation', 'Specimen', 'AllergyIntolerance',
  'Medication', 'MedicationStatement', 'MedicationRequest',
  'MedicationAdministration', 'MedicationDispense',
]);

/**
 * HL7 Terminology Knowledge clinical consistency checks:
 * LOINC units/scale/panel/order rules, SNOMED semantic-tag/laterality rules,
 * negation/refutation rules, and static StructureDefinition profile checks.
 */
export async function validateTerminologyKnowledge(
  resource: unknown,
  valueSetValidator: TerminologyValidationPort,
  fhirVersion: FhirRelease,
  lookup: TxKnowledgeLookupClient = txKnowledgeLookupClient,
): Promise<ValidationIssue[]> {
  if (!resource || typeof resource !== 'object' || Array.isArray(resource)) return [];
  const rec = resource as FhirRecord;
  const resourceType = typeof rec.resourceType === 'string' ? rec.resourceType : '';
  if (!resourceType) return [];

  const config = valueSetValidator.getResolutionConfig?.();
  const issues: ValidationIssue[] = [];

  if (resourceType === 'AllergyIntolerance' || resourceType === 'Condition') {
    issues.push(...await validateNegationClinicalRules(rec, lookup, config, fhirVersion));
  }

  if (resourceType === 'Observation') {
    issues.push(...await validateLoincObservationInstance(rec, lookup, config, fhirVersion));
  }

  if (SNOMED_INSTANCE_TYPES.has(resourceType)) {
    issues.push(...await validateSnomedInstance(rec, lookup, config, fhirVersion));
  }

  if (resourceType === 'StructureDefinition') {
    issues.push(...await validateLoincStructureDefinition(rec, lookup, config, fhirVersion));
    issues.push(...await validateSnomedStructureDefinition(rec, lookup, config, fhirVersion));
  }

  return issues;
}
