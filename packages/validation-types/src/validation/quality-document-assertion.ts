import { z } from 'zod';

export const qualityDocumentPopulationSchema = z.enum([
  'eu-laboratory-document', 'eu-patient-summary-document', 'eu-discharge-document', 'eu-imaging-document', 'fhir-document',
]);

export const qualityDocumentAssertionSchema = z.object({
  kind: z.literal('document-assertion'),
  contractVersion: z.literal(1),
  assertion: z.enum(['patient-consistency', 'section-targets', 'eps-required-sections',
    'lab-result-shape', 'lab-result-targets', 'hdr-encounter', 'hdr-period', 'hdr-discharge-medication',
    'synthetic-security', 'synthetic-tag', 'synthetic-policy', 'synthetic-generator',
    'lab-result-shape-v2', 'lab-ucum-quantities', 'imaging-targets', 'imaging-patient-consistency',
    'section-absence-consistency', 'medication-targets', 'author-targets', 'hdr-section-content', 'report-context-consistency']),
}).strict();

export function refineDocumentAssertionScope(rule: {
  implementation: { kind: string }; scope: string;
  applicability: { resourceTypes: string[]; fhirVersions: string[]; documentPopulation?: string };
}, context: z.RefinementCtx): void {
  if (rule.implementation.kind === 'document-assertion'
    && (rule.scope !== 'resource' || rule.applicability.resourceTypes.length !== 1
      || rule.applicability.resourceTypes[0] !== 'Bundle' || !rule.applicability.documentPopulation
      || rule.applicability.fhirVersions.length !== 1 || rule.applicability.fhirVersions[0] !== 'R4')) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['implementation'],
      message: 'Document assertions require resource scope, a Bundle document population and explicit R4 applicability' });
  }
}
