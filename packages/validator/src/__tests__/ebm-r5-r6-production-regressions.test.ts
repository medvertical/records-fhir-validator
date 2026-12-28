import { existsSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { resolveDefaultBundledProfilesPath } from '../core/sd-loader-bundled-path.js';
import { RecordsValidator } from '../core/validator-engine.js';

const BUNDLED_PROFILES_DIR = resolveDefaultBundledProfilesPath();

function hasBundledCore(packageDirName: string): boolean {
  return Boolean(BUNDLED_PROFILES_DIR && existsSync(path.join(BUNDLED_PROFILES_DIR, packageDirName, 'package')));
}

describe('WP-5: validate.evidence.icu R4/R5/R6 EBM production regression guard', () => {
  let validator: RecordsValidator | undefined;

  beforeAll(() => {
    if (!BUNDLED_PROFILES_DIR) return;
    validator = new RecordsValidator({
      packageCachePath: BUNDLED_PROFILES_DIR,
      bundledProfilesPath: BUNDLED_PROFILES_DIR,
      autoDownload: false,
      preloadPackageInventory: false,
      prewarmProfileSource: false,
      terminologyResolution: { strategy: 'local-only' },
      terminologyPackageDirectories: [BUNDLED_PROFILES_DIR],
    });
  });

  describe('FHIR R4 EBM resources (hl7.fhir.r4.core#4.0.1)', () => {
    it('validates clean Evidence and EvidenceVariable with zero errors', async () => {
      if (!validator || !hasBundledCore('hl7.fhir.r4.core#4.0.1')) return;

      const cleanEvidence = {
        resourceType: 'Evidence',
        id: 'ebm-r4-evidence-1',
        url: 'https://fevir.net/resources/Evidence/ebm-r4-evidence-1',
        status: 'active',
        title: 'Mortality in ICU Sepsis Patients Receiving Early Norepinephrine',
        exposureBackground: { reference: 'EvidenceVariable/ebm-r4-evvar-1' },
        outcome: [{ reference: 'EvidenceVariable/ebm-r4-outcome-1' }],
      };
      const cleanEvidenceVariable = {
        resourceType: 'EvidenceVariable',
        id: 'ebm-r4-evvar-1',
        url: 'https://fevir.net/resources/EvidenceVariable/ebm-r4-evvar-1',
        status: 'active',
        title: 'Adult ICU Sepsis Population',
        type: 'dichotomous',
        characteristic: [
          {
            description: 'Adults admitted to ICU with Sepsis-3 criteria',
            definitionCodeableConcept: { text: 'Sepsis-3 adult ICU cohort' },
          },
        ],
      };

      const evidenceErrors = (await validator.validate(cleanEvidence, undefined, 'R4'))
        .filter(issue => issue.severity === 'error');
      const variableErrors = (await validator.validate(cleanEvidenceVariable, undefined, 'R4'))
        .filter(issue => issue.severity === 'error');

      expect(evidenceErrors).toEqual([]);
      expect(variableErrors).toEqual([]);
    }, 60_000);

    it('rejects invalid R4 Evidence and EvidenceVariable missing required elements or codes', async () => {
      if (!validator || !hasBundledCore('hl7.fhir.r4.core#4.0.1')) return;

      const invalidEvidence = {
        resourceType: 'Evidence',
        id: 'ebm-r4-evidence-bad',
        status: 'not-a-publication-status',
      };
      const invalidEvidenceVariable = {
        resourceType: 'EvidenceVariable',
        id: 'ebm-r4-evvar-bad',
        status: 'active',
      };

      const evidenceErrors = (await validator.validate(invalidEvidence, undefined, 'R4'))
        .filter(issue => issue.severity === 'error');
      const variableErrors = (await validator.validate(invalidEvidenceVariable, undefined, 'R4'))
        .filter(issue => issue.severity === 'error');

      expect(evidenceErrors.some(issue => issue.code === 'structural-cardinality-min' && issue.path?.includes('exposureBackground'))).toBe(true);
      expect(evidenceErrors.some(issue => (issue.code === 'terminology-binding-required' || issue.code === 'terminology-binding-required-code') && issue.path?.includes('status'))).toBe(true);
      expect(variableErrors.some(issue => issue.code === 'structural-cardinality-min' && issue.path?.includes('characteristic'))).toBe(true);
    }, 60_000);
  });

  describe('FHIR R5 EBM resources (hl7.fhir.r5.core#5.0.0)', () => {
    it('validates clean Evidence, EvidenceVariable, Citation, ArtifactAssessment, and cross-referenced Bundle with zero errors', async () => {
      if (!validator || !hasBundledCore('hl7.fhir.r5.core#5.0.0')) return;

      const evidence = {
        resourceType: 'Evidence',
        id: 'ebm-r5-evidence-1',
        url: 'https://fevir.net/resources/Evidence/ebm-r5-evidence-1',
        status: 'active',
        title: 'Effect of Prone Positioning on 28-Day Mortality in Severe ARDS',
        variableDefinition: [
          {
            description: 'Adults with severe ARDS (PaO2/FiO2 < 150 mmHg)',
            variableRole: {
              coding: [{ system: 'http://terminology.hl7.org/CodeSystem/variable-role', code: 'population', display: 'population' }],
            },
            observed: { reference: 'Group/severe-ards-cohort' },
          },
          {
            description: '28-day all-cause mortality',
            variableRole: {
              coding: [{ system: 'http://terminology.hl7.org/CodeSystem/variable-role', code: 'measuredVariable', display: 'measured variable' }],
            },
            observed: { reference: 'EvidenceVariable/ebm-r5-evvar-1' },
          },
        ],
        statistic: [
          {
            statisticType: {
              coding: [{ system: 'http://terminology.hl7.org/CodeSystem/statistic-type', code: 'C93150', display: 'Hazard Ratio' }],
            },
            quantity: { value: 0.72 },
            sampleSize: { numberOfStudies: 1, numberOfParticipants: 466 },
            attributeEstimate: [
              {
                type: {
                  coding: [{ system: 'http://terminology.hl7.org/CodeSystem/attribute-estimate-type', code: 'C53324', display: 'Confidence interval' }],
                },
                level: 0.95,
                range: { low: { value: 0.56 }, high: { value: 0.93 } },
              },
            ],
          },
        ],
        certainty: [
          {
            type: { text: 'Overall certainty' },
            rating: { text: 'High certainty' },
            rater: 'GRADE Working Group',
          },
        ],
      };

      const evidenceVariable = {
        resourceType: 'EvidenceVariable',
        id: 'ebm-r5-evvar-1',
        url: 'https://fevir.net/resources/EvidenceVariable/ebm-r5-evvar-1',
        status: 'active',
        title: '28-day All-Cause Mortality',
        actual: true,
        handling: 'dichotomous',
        characteristic: [
          {
            description: 'Death from any cause within 28 days of randomization',
            definitionCodeableConcept: { text: '28-day all-cause mortality' },
          },
        ],
      };

      const citation = {
        resourceType: 'Citation',
        id: 'ebm-r5-citation-1',
        url: 'https://fevir.net/resources/Citation/ebm-r5-citation-1',
        status: 'active',
        title: 'PROSEVA Trial Citation',
        citedArtifact: {
          title: [{ text: 'Prone Positioning in Severe Acute Respiratory Distress Syndrome' }],
          currentState: [{ text: 'Published' }],
          webLocation: [{ url: 'https://pubmed.ncbi.nlm.nih.gov/23688302/' }],
        },
      };

      const artifactAssessment = {
        resourceType: 'ArtifactAssessment',
        id: 'ebm-r5-assessment-1',
        date: '2026-05-01',
        artifactReference: { reference: 'Evidence/ebm-r5-evidence-1' },
        workflowStatus: 'published',
        disposition: 'persuasive',
        content: [
          {
            informationType: 'rating',
            summary: 'High certainty of evidence for mortality reduction',
            type: { text: 'GRADE certainty rating' },
          },
        ],
      };

      const artifactCanonicalAssessment = {
        resourceType: 'ArtifactAssessment',
        id: 'ebm-r5-assessment-2',
        artifactCanonical: 'https://fevir.net/resources/Citation/ebm-r5-citation-1',
        content: [{ informationType: 'comment', summary: 'Risk of bias assessed as low across domains.' }],
      };

      for (const resource of [evidence, evidenceVariable, citation, artifactAssessment, artifactCanonicalAssessment]) {
        const errors = (await validator.validate(resource, undefined, 'R5'))
          .filter(issue => issue.severity === 'error');
        expect(errors).toEqual([]);
      }

      const collectionBundle = {
        resourceType: 'Bundle',
        id: 'ebm-r5-bundle-1',
        type: 'collection',
        entry: [
          { fullUrl: 'https://fevir.net/resources/Evidence/ebm-r5-evidence-1', resource: evidence },
          { fullUrl: 'https://fevir.net/resources/EvidenceVariable/ebm-r5-evvar-1', resource: evidenceVariable },
          { fullUrl: 'https://fevir.net/resources/Citation/ebm-r5-citation-1', resource: citation },
          { fullUrl: 'https://fevir.net/resources/ArtifactAssessment/ebm-r5-assessment-1', resource: artifactAssessment },
        ],
      };
      const bundleErrors = (await validator.validate(collectionBundle, undefined, 'R5'))
        .filter(issue => issue.severity === 'error');
      expect(bundleErrors).toEqual([]);
    }, 60_000);

    it('rejects invalid R5 Evidence, EvidenceVariable, Citation, and ArtifactAssessment defects', async () => {
      if (!validator || !hasBundledCore('hl7.fhir.r5.core#5.0.0')) return;

      const invalidEvidence = {
        resourceType: 'Evidence',
        id: 'ebm-r5-evidence-bad',
        status: 'active',
        exposureBackground: { reference: 'EvidenceVariable/legacy-r4-field' },
      };
      const invalidVariable = {
        resourceType: 'EvidenceVariable',
        id: 'ebm-r5-evvar-bad',
        status: 'active',
        handling: 'invalid-handling-code',
      };
      const invalidCitation = {
        resourceType: 'Citation',
        id: 'ebm-r5-citation-bad',
        title: 'Missing required status',
      };
      const invalidAssessment = {
        resourceType: 'ArtifactAssessment',
        id: 'ebm-r5-assessment-bad',
        workflowStatus: 'invalid-workflow-status',
      };

      const evErrors = (await validator.validate(invalidEvidence, undefined, 'R5')).filter(i => i.severity === 'error');
      const varErrors = (await validator.validate(invalidVariable, undefined, 'R5')).filter(i => i.severity === 'error');
      const citErrors = (await validator.validate(invalidCitation, undefined, 'R5')).filter(i => i.severity === 'error');
      const aaErrors = (await validator.validate(invalidAssessment, undefined, 'R5')).filter(i => i.severity === 'error');

      expect(evErrors.some(i => i.code === 'structural-cardinality-min' && i.path?.includes('variableDefinition'))).toBe(true);
      expect(evErrors.some(i => i.code === 'structural-unknown-element' && i.path?.includes('exposureBackground'))).toBe(true);
      expect(varErrors.some(i => (i.code === 'terminology-binding-required' || i.code === 'terminology-binding-required-code') && i.path?.includes('handling'))).toBe(true);
      expect(citErrors.some(i => i.code === 'structural-cardinality-min' && i.path?.includes('status'))).toBe(true);
      expect(aaErrors.some(i => i.code === 'structural-cardinality-min' && i.path?.includes('artifact'))).toBe(true);
      expect(aaErrors.some(i => (i.code === 'terminology-binding-required' || i.code === 'terminology-binding-required-code') && i.path?.includes('workflowStatus'))).toBe(true);
    }, 60_000);
  });

  describe('FHIR R6 Ballot4 EBM resources (hl7.fhir.r6.core#6.0.0-ballot4)', () => {
    it('validates clean R6 Evidence, EvidenceVariable, and ArtifactAssessment with zero errors', async () => {
      if (!validator || !hasBundledCore('hl7.fhir.r6.core#6.0.0-ballot4')) return;

      const r6Evidence = {
        resourceType: 'Evidence',
        id: 'ebm-r6-evidence-1',
        url: 'https://fevir.net/resources/Evidence/ebm-r6-evidence-1',
        status: 'active',
        title: 'R6 Effect Estimate for ICU Sepsis Protocol',
        variableDefinition: [
          {
            description: 'Adult ICU sepsis cohort',
            variableRole: 'population',
            observed: { reference: 'Group/icu-sepsis-cohort' },
          },
        ],
        statistic: [
          {
            statisticType: { text: 'Relative Risk' },
            quantity: { value: 0.84 },
          },
        ],
        certainty: [{ rating: { text: 'Moderate certainty' } }],
      };

      const r6EvidenceVariable = {
        resourceType: 'EvidenceVariable',
        id: 'ebm-r6-evvar-1',
        url: 'https://fevir.net/resources/EvidenceVariable/ebm-r6-evvar-1',
        status: 'active',
        actual: true,
        definition: { concept: { text: '28-day ICU mortality' } },
        handling: { text: 'dichotomous' },
        constraint: [{ anyValueAllowed: true }],
      };

      const r6ArtifactAssessment = {
        resourceType: 'ArtifactAssessment',
        id: 'ebm-r6-assessment-1',
        date: '2026-12-01',
        artifactReference: { reference: 'Evidence/ebm-r6-evidence-1' },
        workflowStatus: 'published',
        disposition: 'persuasive',
        content: [
          {
            summary: 'Certainty rated moderate due to imprecision',
            type: { text: 'GRADE certainty rating' },
          },
        ],
      };

      for (const resource of [r6Evidence, r6EvidenceVariable, r6ArtifactAssessment]) {
        const errors = (await validator.validate(resource, undefined, 'R6'))
          .filter(issue => issue.severity === 'error');
        expect(errors).toEqual([]);
      }
    }, 60_000);

    it('catches R5-to-R6 schema drift and missing required elements under R6 Ballot4', async () => {
      if (!validator || !hasBundledCore('hl7.fhir.r6.core#6.0.0-ballot4')) return;

      const r5ShapedEvidenceOnR6 = {
        resourceType: 'Evidence',
        id: 'ebm-r6-drift-evidence',
        status: 'active',
        variableDefinition: [
          {
            variableRole: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/variable-role', code: 'population' }] },
          },
        ],
      };
      const r5ShapedVariableOnR6 = {
        resourceType: 'EvidenceVariable',
        id: 'ebm-r6-drift-evvar',
        status: 'active',
        handling: 'dichotomous',
        characteristic: [{ description: 'Removed in R6' }],
      };
      const invalidR6Assessment = {
        resourceType: 'ArtifactAssessment',
        id: 'ebm-r6-assessment-bad',
        unknownField: 'should-fail',
      };

      const evErrors = (await validator.validate(r5ShapedEvidenceOnR6, undefined, 'R6')).filter(i => i.severity === 'error');
      const varErrors = (await validator.validate(r5ShapedVariableOnR6, undefined, 'R6')).filter(i => i.severity === 'error');
      const aaErrors = (await validator.validate(invalidR6Assessment, undefined, 'R6')).filter(i => i.severity === 'error');

      expect(evErrors.some(i => i.code === 'structural-primitive-type-mismatch' && i.path?.includes('variableRole'))).toBe(true);
      expect(varErrors.some(i => i.code === 'structural-type-mismatch' && i.path?.includes('handling'))).toBe(true);
      expect(varErrors.some(i => i.code === 'structural-unknown-element' && i.path?.includes('characteristic'))).toBe(true);
      expect(aaErrors.some(i => i.code === 'structural-cardinality-min' && i.path?.includes('artifact'))).toBe(true);
      expect(aaErrors.some(i => i.code === 'structural-unknown-element' && i.path?.includes('unknownField'))).toBe(true);
    }, 60_000);
  });
});
