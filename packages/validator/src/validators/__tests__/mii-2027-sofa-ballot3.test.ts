/**
 * Isolated unit and parity regressions for MII ICU 2027.0.0-ballot.3 SOFA
 * (R09 in docs/internal/research/issue-quality-maximization-2026-11-10.md).
 *
 * Uses a compact projection of the published ballot.3 StructureDefinition and
 * the RFC-6902 draft patch (`sofa-profile-draft.json`) without depending on
 * local ~/.fhir or bundled profile archives.
 */
import { describe, expect, it } from 'vitest';
import type { ValidationIssue } from '@records-fhir/validation-types';
import type { StructureDefinition } from '../../core/structure-definition-types';
import { ConstraintValidator } from '../constraint-validator';
import { extractSlicingInfo } from '../slice-info-extractor';
import { SlicingValidator } from '../slicing-validator';
import fixture from '../__fixtures__/slicing-mii-2027-sofa-ballot3-metadata.json';

interface SofaMetadataFixture {
  originalProfile: StructureDefinition;
  patchedProfile: StructureDefinition;
}

const sofaFixture = fixture as unknown as SofaMetadataFixture;

const SOFA_COMPONENT_SPECS = [
  { sliceName: 'respiratory', loinc: '96823-0', loincDisplay: 'Respiration [Score] SOFA', sct: 'xxxx', sctDisplay: 'SOFA Subscore - Respiratory', score: 2 },
  { sliceName: 'cardiovascular', loinc: '96826-3', loincDisplay: 'Cardiovascular [Score] SOFA', sct: 'xxx', sctDisplay: 'SOFA Subscore - Cardiovascular', score: 3 },
  { sliceName: 'hepatic', loinc: '96825-5', loincDisplay: 'Liver [Score] SOFA', sct: 'xxx', sctDisplay: 'SOFA Subscore - Hepatic', score: 1 },
  { sliceName: 'coagulation', loinc: '96824-8', loincDisplay: 'Coagulation [Score] SOFA', sct: 'xxx', sctDisplay: 'SOFA Subscore - Coagulation', score: 1 },
  { sliceName: 'renal', loinc: '96828-9', loincDisplay: 'Renal [Score] SOFA', sct: 'xxx', sctDisplay: 'SOFA Subscore - Renal', score: 2 },
  { sliceName: 'neurological', loinc: '96827-1', loincDisplay: 'Central nervous system [Score] SOFA', sct: 'xxxx', sctDisplay: 'SOFA Subscore - Neurological', score: 1 },
] as const;

function createSofaComponent(
  spec: (typeof SOFA_COMPONENT_SPECS)[number],
  scoreOverride?: number,
) {
  return {
    code: {
      coding: [
        { system: 'http://loinc.org', code: spec.loinc, display: spec.loincDisplay },
        { system: 'http://snomed.info/sct', code: spec.sct, display: spec.sctDisplay },
      ],
    },
    valueInteger: scoreOverride ?? spec.score,
  };
}

function createSofaObservation(options: {
  totalScore?: number;
  codingCount?: 1 | 2;
  components?: Array<ReturnType<typeof createSofaComponent>>;
} = {}) {
  const codings = [
    { system: 'http://loinc.org', code: '96789-3', display: 'Sequential Organ Failure Assessment SOFA' },
    ...(options.codingCount === 2
      ? [{
        system: 'http://snomed.info/sct',
        code: '1187491009',
        display: 'Sequential Organ Failure Assessment score (observable entity)',
      }]
      : []),
  ];
  return {
    resourceType: 'Observation',
    id: 'sofa-2027-synthetic',
    meta: {
      profile: [
        'https://www.medizininformatik-initiative.de/fhir/ext/modul-icu/StructureDefinition/mii-pr-icu-score-sofa|2027.0.0-ballot.3',
      ],
    },
    status: 'final',
    code: { coding: codings },
    subject: { reference: 'Patient/synthetic' },
    valueInteger: options.totalScore ?? 10,
    component: options.components ?? SOFA_COMPONENT_SPECS.map(spec => createSofaComponent(spec)),
  };
}

function countByCode(issues: ValidationIssue[], code: string): number {
  return issues.filter(issue => issue.code === code).length;
}

describe('MII 2027.0.0-ballot.3 SOFA slicing and range constraints', () => {
  const slicingValidator = new SlicingValidator({ valueSetLoader: null });
  const constraintValidator = new ConstraintValidator();

  it('flags undiscriminated slices and invalid nested discriminator in published ballot.3', async () => {
    const codeSlicing = await extractSlicingInfo(
      'Observation.code.coding',
      sofaFixture.originalProfile,
      async () => null,
      null,
    );
    const ieeeSlice = codeSlicing.slices.find(slice => slice.sliceName === 'ieee11073');
    expect(ieeeSlice?.undiscriminated).toBe(true);

    const componentSlicing = await extractSlicingInfo(
      'Observation.component',
      sofaFixture.originalProfile,
      async () => null,
      null,
    );
    expect(componentSlicing.slices).toHaveLength(6);
    expect(componentSlicing.slices.every(slice => slice.undiscriminated === true)).toBe(true);

    const nestedSlicing = await extractSlicingInfo(
      'Observation.component.code.coding',
      sofaFixture.originalProfile,
      async () => null,
      null,
      'Observation.component:respiratory.code.coding',
    );
    expect(nestedSlicing.slicing.discriminator).toEqual([{ path: 'coding', type: 'pattern' }]);

    const observation = createSofaObservation({ codingCount: 1 });
    const codeIssues = await slicingValidator.validateSlicing(
      observation.code.coding,
      'Observation.code.coding',
      sofaFixture.originalProfile,
      undefined,
      undefined,
      'R4',
      observation,
      'Observation.code.coding',
    );
    const componentIssues = await slicingValidator.validateSlicing(
      observation.component,
      'Observation.component',
      sofaFixture.originalProfile,
      undefined,
      undefined,
      'R4',
      observation,
      'Observation.component',
    );

    // Mirrors the R09 finding: 1 ieee11073 error + 6*6 component slice errors = 37 errors
    expect(countByCode(codeIssues, 'profile-slice-validation-error')).toBe(1);
    expect(countByCode(componentIssues, 'profile-slice-validation-error')).toBe(36);
    expect(countByCode(componentIssues, 'profile-slice-open-unmatched')).toBe(6);

    const nestedIssues = await slicingValidator.validateSlicing(
      observation.component[0].code.coding,
      'Observation.component.code.coding',
      sofaFixture.originalProfile,
      undefined,
      'Observation.component:respiratory.code.coding',
      'R4',
      observation,
      'Observation.component[0].code.coding',
    );
    expect(countByCode(nestedIssues, 'profile-slice-validation-incomplete')).toBe(1);
  });

  it('reproduces upstream valueInteger constraint failure and verifies $this draft fix bounds', async () => {
    const validObservation = createSofaObservation({ totalScore: 10 });
    const upstreamIssues = await constraintValidator.validate(
      validObservation,
      sofaFixture.originalProfile.snapshot?.element ?? [],
      sofaFixture.originalProfile.url,
    );
    expect(
      upstreamIssues.some(issue => issue.ruleId === 'sofa-score-range' && issue.severity === 'error'),
    ).toBe(true);

    const patchedValidIssues = await constraintValidator.validate(
      validObservation,
      sofaFixture.patchedProfile.snapshot?.element ?? [],
      sofaFixture.patchedProfile.url,
    );
    expect(
      patchedValidIssues.filter(issue => issue.ruleId === 'sofa-score-range' || issue.ruleId === 'sofa-component-range'),
    ).toEqual([]);

    const outOfRangeObservation = createSofaObservation({
      totalScore: 25,
      components: [
        createSofaComponent(SOFA_COMPONENT_SPECS[0], 5),
        ...SOFA_COMPONENT_SPECS.slice(1).map(spec => createSofaComponent(spec)),
      ],
    });
    const outOfRangeIssues = await constraintValidator.validate(
      outOfRangeObservation,
      sofaFixture.patchedProfile.snapshot?.element ?? [],
      sofaFixture.patchedProfile.url,
    );
    expect(outOfRangeIssues.some(issue => issue.ruleId === 'sofa-score-range')).toBe(true);
    expect(outOfRangeIssues.some(issue => issue.ruleId === 'sofa-component-range')).toBe(true);
  });

  it('validates all 6 SOFA component slices cleanly after pattern and $this fixes', async () => {
    const observation = createSofaObservation({ codingCount: 2 });

    const codeIssues = await slicingValidator.validateSlicing(
      observation.code.coding,
      'Observation.code.coding',
      sofaFixture.patchedProfile,
      undefined,
      undefined,
      'R4',
      observation,
      'Observation.code.coding',
    );
    expect(codeIssues).toEqual([]);

    const componentIssues = await slicingValidator.validateSlicing(
      observation.component,
      'Observation.component',
      sofaFixture.patchedProfile,
      undefined,
      undefined,
      'R4',
      observation,
      'Observation.component',
    );
    expect(componentIssues).toEqual([]);

    const nestedIssues = await slicingValidator.validateSlicing(
      observation.component[0].code.coding,
      'Observation.component.code.coding',
      sofaFixture.patchedProfile,
      undefined,
      'Observation.component:respiratory.code.coding',
      'R4',
      observation,
      'Observation.component[0].code.coding',
    );
    expect(nestedIssues).toEqual([]);

    const duplicateComponent = [
      ...SOFA_COMPONENT_SPECS.slice(0, 5).map(spec => createSofaComponent(spec)),
      createSofaComponent(SOFA_COMPONENT_SPECS[0]),
    ];
    const duplicateIssues = await slicingValidator.validateSlicing(
      duplicateComponent,
      'Observation.component',
      sofaFixture.patchedProfile,
      undefined,
      undefined,
      'R4',
      observation,
      'Observation.component',
    );
    expect(duplicateIssues.some(issue => issue.code === 'profile-slice-max-cardinality')).toBe(true);
  });
});
