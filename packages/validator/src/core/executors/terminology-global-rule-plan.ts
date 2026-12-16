import type { ProfileSourceContext } from '../../persistence/index.js';
import type { ValidationIssue } from '@records-fhir/validation-types';
import type { UcumCodeValidator } from '../../validators/ucum-validator.js';
import type { ValueSetCache } from '../../validators/valueset-cache.js';
import type { SupportingResourceRegistry } from '../supporting-resource-registry.js';
import type { CodeSystemReferenceLookupCache } from './terminology-code-system-reference-rules.js';
import { validateCodingHygiene } from './terminology-coding-hygiene-rules.js';
import { validateKnownLoincDisplays } from './terminology-display-rules.js';
import { validateDeepLocalCodings } from './terminology-local-coding-rules.js';
import { validateCodeSystemSupplementConcepts } from './terminology-supplement-concept-rules.js';
import { validateCodeableConceptTranslations } from './terminology-translation-rules.js';
import { validateTerminologyKnowledge } from '../../validators/terminology-knowledge/terminology-knowledge-validator.js';
import type { TerminologyValidationPort } from './terminology-validation-port.js';

interface TerminologyGlobalRuleContext {
  resource: unknown;
  existingIssues: ValidationIssue[];
  valueSetValidator: TerminologyValidationPort;
  ucumValidator: UcumCodeValidator;
  ucumVersion?: string;
  fhirVersion: 'R4' | 'R5' | 'R6';
  sourceContext?: ProfileSourceContext;
  supportingResources?: SupportingResourceRegistry;
  valueSetCache?: ValueSetCache;
  codeSystemReferenceLookupCache?: CodeSystemReferenceLookupCache;
}

export type TerminologyGlobalRule = () => ValidationIssue[] | Promise<ValidationIssue[]>;

export function createTerminologyGlobalRules(
  context: TerminologyGlobalRuleContext,
): TerminologyGlobalRule[] {
  return [
    () => validateKnownLoincDisplays(context.resource),
    () => validateCodingHygiene(
      context.resource,
      context.existingIssues,
      context.ucumValidator,
      context.ucumVersion,
    ),
    () => validateDeepLocalCodings(
      context.resource,
      context.existingIssues,
      context.valueSetValidator,
      context.fhirVersion,
      context.sourceContext,
      context.ucumVersion,
      context.valueSetCache,
      context.codeSystemReferenceLookupCache,
    ),
    () => validateCodeSystemSupplementConcepts(
      context.resource,
      context.valueSetValidator,
      context.fhirVersion,
    ),
    () => validateCodeableConceptTranslations(
      context.resource,
      context.existingIssues,
      context.valueSetValidator,
      context.fhirVersion,
      context.supportingResources,
    ),
    () => validateTerminologyKnowledge(
      context.resource,
      context.valueSetValidator,
      context.fhirVersion,
    ),
  ];
}
