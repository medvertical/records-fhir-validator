import { describe, expect, it } from 'vitest';
import type { StructureDefinition } from '../../core/structure-definition-types.js';
import { SlicingValidator } from '../slicing-validator.js';
import {
  assessElementSliceMembership,
  assessReferenceTypeElementMatch,
  matchElementToSlice,
} from '../slicing-match-policy.js';
import type { SliceDefinition } from '../slice-types.js';

const LUNG_BASE =
  'https://www.medizininformatik-initiative.de/fhir/ext/modul-lungenfunktion/StructureDefinition';
const CONDITION_BASE = 'http://hl7.org/fhir/StructureDefinition/Condition';
const OBSERVATION_BASE = 'http://hl7.org/fhir/StructureDefinition/Observation';

interface RefSliceSpec {
  name: string;
  min: number;
  max: string;
  targetProfiles?: string[];
}

function buildDiagnosticReportResultProfile(
  slices: RefSliceSpec[],
  rules: 'open' | 'closed' | 'openAtEnd' = 'open',
): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url: `${LUNG_BASE}/mii-pr-lungenfunktion-test`,
    name: 'LungenfunktionTest',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'DiagnosticReport',
    snapshot: {
      element: [
        { id: 'DiagnosticReport', path: 'DiagnosticReport', min: 0, max: '*' },
        {
          id: 'DiagnosticReport.result',
          path: 'DiagnosticReport.result',
          min: 0,
          max: '*',
          slicing: {
            discriminator: [{ type: 'type', path: '$this' }],
            rules,
            ordered: false,
          },
          type: [{ code: 'Reference', targetProfile: [OBSERVATION_BASE] }],
        },
        ...slices.map(slice => ({
          id: `DiagnosticReport.result:${slice.name}`,
          path: 'DiagnosticReport.result',
          sliceName: slice.name,
          min: slice.min,
          max: slice.max,
          type: [
            {
              code: 'Reference',
              ...(slice.targetProfiles ? { targetProfile: slice.targetProfiles } : {}),
            },
          ],
        })),
      ],
    },
  } as unknown as StructureDefinition;
}

const bodyplethysmographieSlices: RefSliceSpec[] = [
  { name: 'BF', min: 0, max: '1', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-bf`] },
  { name: 'FEV_FVC', min: 0, max: '*', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-fev-fvc`] },
  { name: 'FEV', min: 0, max: '*', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-fev`] },
  { name: 'FVC', min: 0, max: '*', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-fvc`] },
  { name: 'IC', min: 0, max: '1', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-ic`] },
  { name: 'FRC', min: 0, max: '1', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-frc`] },
];

const provokationstestSlices: RefSliceSpec[] = [
  { name: 'Dosis_Schwellwert', min: 1, max: '1', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-dosis`] },
  { name: 'Dosis_kumuliert', min: 1, max: '1', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-dosis`] },
  { name: 'FEV', min: 1, max: '*', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-fev`] },
  { name: 'PEF', min: 1, max: '*', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-pef`] },
  { name: 'R_tot', min: 1, max: '*', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-r`] },
  { name: 'sR_tot', min: 1, max: '*', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-r-spezifisch`] },
  { name: 'FRC', min: 1, max: '*', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-frc`] },
];

describe('multi-Reference type:$this slicing', () => {
  const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });

  it('does not dump 16 unresolved references into slices[0] (bodyplethysmographie BF max=1)', async () => {
    const profile = buildDiagnosticReportResultProfile(bodyplethysmographieSlices);
    const results = Array.from({ length: 16 }, (_, i) => ({ reference: `Observation/obs-${i}` }));
    const resource = { resourceType: 'DiagnosticReport', result: results };

    const issues = await validator.validateSlicing(
      results,
      'DiagnosticReport.result',
      profile,
      null,
      'DiagnosticReport.result',
      'R4',
      resource,
      'DiagnosticReport.result',
    );

    expect(issues.filter(i => i.severity === 'error' || i.severity === 'warning')).toEqual([]);
    expect(issues.some(i => i.code === 'profile-slice-max-cardinality')).toBe(false);
    expect(issues.some(i => i.code === 'profile-slice-ambiguous-match')).toBe(false);
    expect(issues.some(i => i.code === 'profile-slice-open-unmatched')).toBe(false);
    expect(issues).toContainEqual(
      expect.objectContaining({
        code: 'profile-slice-validation-incomplete',
        severity: 'information',
        details: expect.objectContaining({
          reason: 'unresolved-reference-discriminator',
          validationComplete: false,
        }),
      }),
    );
  });

  it('prevents false max=1 and 6 cascading min=1 errors on provokationstest while enforcing empty/short minima', async () => {
    const profile = buildDiagnosticReportResultProfile(provokationstestSlices);
    const results = Array.from({ length: 8 }, (_, i) => ({ reference: `Observation/obs-${i}` }));
    const resource = { resourceType: 'DiagnosticReport', result: results };

    const issues = await validator.validateSlicing(
      results,
      'DiagnosticReport.result',
      profile,
      null,
      'DiagnosticReport.result',
      'R4',
      resource,
      'DiagnosticReport.result',
    );

    expect(issues.filter(i => i.severity === 'error' || i.severity === 'warning')).toEqual([]);
    expect(issues.some(i => i.code === 'profile-slice-max-cardinality')).toBe(false);
    expect(issues.some(i => i.code === 'profile-slice-min-cardinality')).toBe(false);

    // When 0 occurrences are present, all 7 required slices must still report min cardinality errors.
    const emptyIssues = await validator.validateSlicing(
      [],
      'DiagnosticReport.result',
      profile,
      null,
      'DiagnosticReport.result',
      'R4',
      { resourceType: 'DiagnosticReport', result: [] },
      'DiagnosticReport.result',
    );
    expect(emptyIssues.filter(i => i.code === 'profile-slice-min-cardinality')).toHaveLength(7);

    // Finite impossible minimum (min=2 with only 1 occurrence) is still enforced on an attested group.
    const minTwoProfile = buildDiagnosticReportResultProfile([
      { name: 'BF', min: 2, max: '*', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-bf`] },
      { name: 'FEV', min: 0, max: '*', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-fev`] },
    ]);
    const singleRef = [{ reference: 'Observation/obs-0' }];
    const finiteIssues = await validator.validateSlicing(
      singleRef,
      'DiagnosticReport.result',
      minTwoProfile,
      null,
      'DiagnosticReport.result',
      'R4',
      { resourceType: 'DiagnosticReport', result: singleRef },
      'DiagnosticReport.result',
    );
    expect(finiteIssues).toContainEqual(
      expect.objectContaining({
        code: 'profile-slice-min-cardinality',
        details: expect.objectContaining({ sliceName: 'BF', cardinalityUpperBound: 1 }),
      }),
    );
  });

  it('disambiguates via resolved target meta.profile and enforces genuine max=1 / min=1 violations', async () => {
    const profile = buildDiagnosticReportResultProfile(bodyplethysmographieSlices);
    const targets: Record<string, unknown> = {
      'Observation/bf-1': {
        resourceType: 'Observation',
        meta: { profile: [`${LUNG_BASE}/mii-pr-lungenfunktion-bf|2027.0.0-ballot.rc2`] },
      },
      'Observation/bf-2': {
        resourceType: 'Observation',
        meta: { profile: [`${LUNG_BASE}/mii-pr-lungenfunktion-bf`] },
      },
      'Observation/fev-1': {
        resourceType: 'Observation',
        meta: { profile: [`${LUNG_BASE}/mii-pr-lungenfunktion-fev`] },
      },
    };
    const resolver = (ref: string) => targets[ref] ?? null;

    const validIssues = await validator.validateSlicing(
      [{ reference: 'Observation/bf-1' }, { reference: 'Observation/fev-1' }],
      'DiagnosticReport.result',
      profile,
      resolver,
    );
    expect(validIssues).toEqual([]);

    const duplicateBfIssues = await validator.validateSlicing(
      [{ reference: 'Observation/bf-1' }, { reference: 'Observation/bf-2' }],
      'DiagnosticReport.result',
      profile,
      resolver,
    );
    expect(duplicateBfIssues).toContainEqual(
      expect.objectContaining({
        code: 'profile-slice-max-cardinality',
        details: expect.objectContaining({ sliceName: 'BF', max: '1', actual: 2 }),
      }),
    );
  });

  it('leaves resolved targets without distinguishing meta.profile or with shared targetProfile unverified rather than dumping into slices[0]', async () => {
    const profile = buildDiagnosticReportResultProfile(provokationstestSlices);
    const bareResolver = () => ({ resourceType: 'Observation' });
    const bareIssues = await validator.validateSlicing(
      [{ reference: 'Observation/1' }, { reference: 'Observation/2' }],
      'DiagnosticReport.result',
      profile,
      bareResolver,
    );
    expect(bareIssues.filter(i => i.severity === 'error')).toEqual([]);
    expect(bareIssues).toContainEqual(
      expect.objectContaining({
        code: 'profile-slice-validation-incomplete',
        severity: 'information',
        details: expect.objectContaining({ reason: 'unverified-target-type', validationComplete: false }),
      }),
    );

    const sharedDosisResolver = () => ({
      resourceType: 'Observation',
      meta: { profile: [`${LUNG_BASE}/mii-pr-lungenfunktion-dosis`] },
    });
    const sharedIssues = await validator.validateSlicing(
      [{ reference: 'Observation/d1' }, { reference: 'Observation/d2' }],
      'DiagnosticReport.result',
      profile,
      sharedDosisResolver,
    );
    expect(sharedIssues.some(i => i.code === 'profile-slice-max-cardinality')).toBe(false);
    expect(sharedIssues).toContainEqual(
      expect.objectContaining({
        code: 'profile-slice-validation-incomplete',
        severity: 'information',
        details: expect.objectContaining({ reason: 'unverified-target-type', validationComplete: false }),
      }),
    );
  });

  it('disambiguates Reference slices by base target resource type without needing a resolver', async () => {
    const profile = buildDiagnosticReportResultProfile(
      [
        { name: 'conditionResult', min: 1, max: '1', targetProfiles: [CONDITION_BASE] },
        { name: 'observationResult', min: 1, max: '*', targetProfiles: [OBSERVATION_BASE] },
      ],
      'closed',
    );

    const validIssues = await validator.validateSlicing(
      [
        { reference: 'https://fhir.example.org/r4/Condition/c1/_history/2' },
        { reference: 'Observation/o1' },
      ],
      'DiagnosticReport.result',
      profile,
      null,
    );
    expect(validIssues).toEqual([]);

    const typeHintIssues = await validator.validateSlicing(
      [
        { type: 'Condition', display: 'Diagnosis' },
        { type: OBSERVATION_BASE, display: 'Lab' },
      ],
      'DiagnosticReport.result',
      profile,
      null,
    );
    expect(typeHintIssues).toEqual([]);

    const violationIssues = await validator.validateSlicing(
      [{ reference: 'Condition/c1' }, { reference: 'Condition/c2' }],
      'DiagnosticReport.result',
      profile,
      null,
    );
    expect(violationIssues).toContainEqual(
      expect.objectContaining({
        code: 'profile-slice-max-cardinality',
        details: expect.objectContaining({ sliceName: 'conditionResult', max: '1', actual: 2 }),
      }),
    );
    expect(violationIssues).toContainEqual(
      expect.objectContaining({
        code: 'profile-slice-min-cardinality',
        details: expect.objectContaining({ sliceName: 'observationResult', min: 1, actual: 0 }),
      }),
    );

    const unmatchedIssues = await validator.validateSlicing(
      [{ reference: 'Condition/c1' }, { reference: 'Observation/o1' }, { reference: 'Patient/p1' }],
      'DiagnosticReport.result',
      profile,
      null,
    );
    expect(unmatchedIssues).toContainEqual(
      expect.objectContaining({ code: 'profile-slice-closed-unmatched' }),
    );
  });

  it('preserves genuine single-Reference-slice min/max cardinality enforcement', async () => {
    const singleSliceProfile = buildDiagnosticReportResultProfile([
      { name: 'onlyObservation', min: 1, max: '1', targetProfiles: [`${LUNG_BASE}/mii-pr-lungenfunktion-bf`] },
    ]);

    const maxIssues = await validator.validateSlicing(
      [{ reference: 'Observation/1' }, { reference: 'Observation/2' }],
      'DiagnosticReport.result',
      singleSliceProfile,
      null,
    );
    expect(maxIssues).toContainEqual(
      expect.objectContaining({
        code: 'profile-slice-max-cardinality',
        details: expect.objectContaining({ sliceName: 'onlyObservation', max: '1', actual: 2 }),
      }),
    );

    const minIssues = await validator.validateSlicing([], 'DiagnosticReport.result', singleSliceProfile, null);
    expect(minIssues).toContainEqual(
      expect.objectContaining({
        code: 'profile-slice-min-cardinality',
        details: expect.objectContaining({ sliceName: 'onlyObservation', min: 1, actual: 0 }),
      }),
    );
  });

  it('returns unknown (not slices[0]) from policy helpers for undecidable multi-Reference type:$this slices', () => {
    const slices: SliceDefinition[] = [
      {
        sliceName: 'BF',
        path: 'DiagnosticReport.result',
        min: 0,
        max: '1',
        type: [{ code: 'Reference', targetProfile: [`${LUNG_BASE}/mii-pr-lungenfunktion-bf`] }],
      },
      {
        sliceName: 'FEV',
        path: 'DiagnosticReport.result',
        min: 0,
        max: '*',
        type: [{ code: 'Reference', targetProfile: [`${LUNG_BASE}/mii-pr-lungenfunktion-fev`] }],
      },
    ];
    const slicing = { discriminator: [{ type: 'type' as const, path: '$this' }], rules: 'open' as const };
    const element = { reference: 'Observation/1' };

    expect(assessReferenceTypeElementMatch(element, slices, slicing, null)).toEqual({
      state: 'unknown',
      slice: null,
      hasUnresolvedCodeMetadata: false,
      unknownSlices: slices,
    });
    expect(matchElementToSlice(element, slices, slicing, null)).toBeNull();
    expect(assessElementSliceMembership(element, slices, slicing, null).state).toBe('unknown');
  });
});
