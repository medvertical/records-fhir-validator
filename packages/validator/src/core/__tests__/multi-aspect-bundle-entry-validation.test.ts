import { afterEach, describe, it, expect, vi } from 'vitest';
import { buildMultiAspectValidateCallback } from '../multi-aspect-validate-callback';
import { appendBundleEntryValidationResults } from '../multi-aspect-bundle-entry-validation';
import { loadProfileOrBase } from '../profile-loader-utils';
import type { ValidationIssue } from '@records-fhir/validation-types';

vi.mock('../profile-loader-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../profile-loader-utils')>()),
  loadProfileOrBase: vi.fn().mockImplementation(async (_sdLoader, _snapshotGenerator, profileUrl, resourceType) => ({
    structureDef: {
      id: resourceType,
      url: profileUrl,
      ...(resourceType === 'Bundle'
        ? {
          version: '1.0.0-test',
          baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Bundle',
          extension: [{
            url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-imposeProfile',
            valueCanonical: 'http://hl7.org/fhir/uv/ips/StructureDefinition/Bundle-uv-ips',
          }],
        }
        : {}),
      resourceType: 'StructureDefinition',
      snapshot: {
        element: resourceType === 'Composition'
          ? [
              {
                path: 'Composition.section.entry',
                type: [{
                  code: 'Reference',
                  targetProfile: ['http://hl7.eu/fhir/base/StructureDefinition/medicalTestResult-eu-core'],
                }],
              },
            ]
          : [],
      },
    },
    declaredProfileUrl: profileUrl,
    usedBaseFallback: false,
  })),
  createProfileFallbackIssue: vi.fn(),
  createProfileResourceTypeMismatchIssue: vi.fn(),
}));

const observationIssue: ValidationIssue = {
  aspect: 'structural',
  severity: 'error',
  code: 'structural-cardinality-min',
  message: 'Observation.status: minimum cardinality 1 not met',
  path: 'Observation.status',
  expression: 'Observation.status',
};

const compositionIssue: ValidationIssue = {
  aspect: 'structural',
  severity: 'error',
  code: 'structural-cardinality-min',
  message: 'Composition.status: minimum cardinality 1 not met',
  path: 'Composition.status',
  expression: 'Composition.status',
};

const displayMismatchIssue: ValidationIssue = {
  aspect: 'terminology',
  severity: 'error',
  code: 'terminology-display-mismatch',
  message: "Wrong Display Name 'Urine leukocyte test' for http://snomed.info/sct#394712000",
  path: 'Observation.valueCodeableConcept.coding[0].display',
  expression: 'Observation.valueCodeableConcept.coding[0].display',
};

function makeDeps(options: {
  structuralIssueForObservation?: boolean;
  structuralIssueForComposition?: boolean;
  terminologyIssueForObservation?: boolean;
  structuralIssueFromProfileForObservation?: boolean;
} = {}) {
  const {
    structuralIssueForObservation = true,
    structuralIssueForComposition = false,
    terminologyIssueForObservation = false,
    structuralIssueFromProfileForObservation = false,
  } = options;
  return {
    sdLoader: {} as any,
    snapshotGenerator: {} as any,
    structuralExecutor: {
      validate: async (ctx: { resourceType: string }) => {
        if (structuralIssueForObservation && ctx.resourceType === 'Observation') {
          return [{ ...observationIssue }];
        }
        if (structuralIssueForComposition && ctx.resourceType === 'Composition') {
          return [{ ...compositionIssue }];
        }
        return [];
      },
    } as any,
    profileExecutor: {
      validate: async (ctx: { resourceType: string }) =>
        structuralIssueFromProfileForObservation && ctx.resourceType === 'Observation'
          ? [{ ...observationIssue }]
          : [],
    } as any,
    terminologyExecutor: {
      validate: async (ctx: { resource: { resourceType?: string } }) =>
        terminologyIssueForObservation && ctx.resource.resourceType === 'Observation'
          ? [{ ...displayMismatchIssue }]
          : [],
    } as any,
    referenceExecutor: { validate: async () => [] } as any,
    invariantExecutor: { validate: async () => [] } as any,
    customRuleExecutor: { validate: async () => [] } as any,
    metadataExecutor: { validate: async () => [] } as any,
    bestPracticeValidator: { validate: () => [] } as any,
    terminologyResourceValidator: { validate: () => [] } as any,
    strictMode: false,
  };
}

describe('multi-aspect-validate-callback — Bundle entry resources', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('validates embedded entry resources and rewrites their issue paths under the parent Bundle', async () => {
    const callback = buildMultiAspectValidateCallback(
      makeDeps(),
      ['structural'],
      { validationStrictness: 'standard', aspects: {} },
    );

    const result = await callback(
      {
        resourceType: 'Bundle',
        id: 'bundle-1',
        type: 'document',
        entry: [
          {
            fullUrl: 'urn:uuid:obs-1',
            resource: {
              resourceType: 'Observation',
              id: 'obs-1',
              meta: {
                profile: ['http://example.org/fhir/StructureDefinition/observation-eps'],
              },
            },
          },
        ],
      },
      'http://hl7.org/fhir/StructureDefinition/Bundle',
      'R4',
    );

    const structural = result.aspects.find(aspect => aspect.aspect === 'structural');
    expect(structural?.issues).toHaveLength(1);
    expect(structural?.issues[0].path).toBe(
      'Bundle.entry[0].resource/*Observation/obs-1*/.status',
    );
    expect(structural?.issues[0].expression).toBe(
      'Bundle.entry[0].resource/*Observation/obs-1*/.status',
    );
    expect(result.isValid).toBe(false);
    expect(loadProfileOrBase).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'http://example.org/fhir/StructureDefinition/observation-eps',
      'Observation',
      'R4',
      undefined,
      undefined,
      expect.objectContaining({ fhirVersion: 'R4' }),
      expect.objectContaining({ validationStrictness: 'standard' }),
    );
  });

  it('keeps structural dependency findings internal when only profile was requested', async () => {
    const callback = buildMultiAspectValidateCallback(
      makeDeps({
        structuralIssueForObservation: false,
        structuralIssueFromProfileForObservation: true,
      }),
      ['profile'],
      { validationStrictness: 'standard', aspects: {} },
    );

    const result = await callback(
      {
        resourceType: 'Bundle',
        id: 'bundle-profile-structural-boundary',
        type: 'collection',
        entry: [
          {
            fullUrl: 'urn:uuid:obs-1',
            resource: {
              resourceType: 'Observation',
              id: 'obs-1',
              meta: {
                profile: ['http://example.org/fhir/StructureDefinition/observation-profile'],
              },
            },
          },
        ],
      },
      'http://hl7.org/fhir/StructureDefinition/Bundle',
      'R4',
    );

    const profile = result.aspects.find(aspect => aspect.aspect === 'profile');
    const structural = result.aspects.find(aspect => aspect.aspect === 'structural');

    expect(profile?.issues).toEqual([]);
    expect(structural).toBeUndefined();
    expect(result.isValid).toBe(true);
  });

  it('suppresses server-managed metadata completeness hints for embedded Bundle entries', async () => {
    const parentAspects: Array<{
      aspect: string;
      issues: ValidationIssue[];
      validationTime: number;
      isValid: boolean;
    }> = [];

    await appendBundleEntryValidationResults(
      {
        resourceType: 'Bundle',
        type: 'document',
        entry: [{
          resource: {
            resourceType: 'Patient',
            id: 'p1',
            meta: {
              profile: ['http://example.org/fhir/StructureDefinition/patient-doc'],
            },
          },
        }],
      },
      'R4',
      0,
      async () => ({
        isValid: true,
        aspects: [{
          aspect: 'metadata',
          validationTime: 1,
          isValid: true,
          issues: [
            {
              aspect: 'metadata',
              severity: 'info',
              code: 'required-metadata-missing-versionId',
              message: 'Patient resource is missing recommended metadata field: meta.versionId',
              path: 'meta.versionId',
            },
            {
              aspect: 'metadata',
              severity: 'info',
              code: 'required-metadata-missing-lastUpdated',
              message: 'Patient resource is missing recommended metadata field: meta.lastUpdated',
              path: 'meta.lastUpdated',
            },
            {
              aspect: 'metadata',
              severity: 'warning',
              code: 'metadata-version-id-same-as-id',
              message: 'versionId matches resource.id; this is an informational metadata heuristic',
              path: 'meta.versionId',
            },
          ],
        }],
      }),
      parentAspects,
      undefined,
      issues => ({ resultIssues: issues, evidenceIssues: issues }),
    );

    const metadata = parentAspects.find(aspect => aspect.aspect === 'metadata');
    expect(metadata?.issues).toHaveLength(1);
    expect(metadata?.issues[0]).toMatchObject({
      code: 'metadata-version-id-same-as-id',
      path: 'Bundle.entry[0].resource/*Patient/p1*/.meta.versionId',
    });
  });

  it('honors configured embedded Bundle entry validation concurrency', async () => {
    vi.stubEnv('VALIDATION_BUNDLE_ENTRY_CONCURRENCY', '2');

    let inFlight = 0;
    let peakConcurrency = 0;

    await appendBundleEntryValidationResults(
      {
        resourceType: 'Bundle',
        entry: Array.from({ length: 5 }, (_, index) => ({
          resource: {
            resourceType: 'Observation',
            id: `obs-${index}`,
          },
        })),
      },
      'R4',
      0,
      async () => {
        inFlight++;
        peakConcurrency = Math.max(peakConcurrency, inFlight);
        await new Promise(resolve => setTimeout(resolve, 5));
        inFlight--;

        return {
          isValid: true,
          aspects: [],
        };
      },
      [],
      undefined,
      issues => ({ resultIssues: issues, evidenceIssues: issues }),
    );

    expect(peakConcurrency).toBe(2);
  });

  it('aborts embedded Bundle entry validation before starting child resources when stopped', async () => {
    const validateOne = vi.fn().mockResolvedValue({
      isValid: true,
      aspects: [],
    });

    await expect(appendBundleEntryValidationResults(
      {
        resourceType: 'Bundle',
        entry: [{
          resource: {
            resourceType: 'Observation',
            id: 'obs-stopped',
          },
        }],
      },
      'R4',
      0,
      validateOne,
      [],
      undefined,
      issues => ({ resultIssues: issues, evidenceIssues: issues }),
      () => true,
    )).rejects.toMatchObject({ name: 'BatchValidationAbortedError' });

    expect(validateOne).not.toHaveBeenCalled();
  });

  it('propagates stop signals raised while an aspect is running', async () => {
    let stopped = false;
    const callback = buildMultiAspectValidateCallback(
      {
        ...makeDeps({ structuralIssueForObservation: false }),
        structuralExecutor: {
          validate: async () => {
            stopped = true;
            return [];
          },
        } as any,
      },
      ['structural'],
      { validationStrictness: 'standard', aspects: {} },
      undefined,
      () => stopped,
    );

    await expect(callback(
      {
        resourceType: 'Patient',
        id: 'patient-stop',
      },
      'http://hl7.org/fhir/StructureDefinition/Patient',
      'R4',
    )).rejects.toMatchObject({ name: 'BatchValidationAbortedError' });
  });

  it('does not turn display mismatches into Composition targetProfile match failures', async () => {
    const callback = buildMultiAspectValidateCallback(
      makeDeps({
        structuralIssueForObservation: false,
        terminologyIssueForObservation: true,
      }),
      ['profile', 'terminology'],
      { validationStrictness: 'standard', aspects: {} },
    );

    const result = await callback(
      {
        resourceType: 'Bundle',
        id: 'bundle-1',
        type: 'document',
        meta: {
          profile: ['http://hl7.eu/fhir/eps/StructureDefinition/bundle-eu-eps'],
        },
        entry: [
          {
            fullUrl: 'urn:uuid:comp-1',
            resource: {
              resourceType: 'Composition',
              id: 'comp-1',
              meta: {
                profile: ['http://hl7.eu/fhir/eps/StructureDefinition/composition-eu-eps'],
              },
              section: [
                {
                  entry: [{ reference: 'urn:uuid:obs-1' }],
                },
              ],
            },
          },
          {
            fullUrl: 'urn:uuid:obs-1',
            resource: {
              resourceType: 'Observation',
              id: 'obs-1',
              meta: {
                profile: ['http://hl7.eu/fhir/base/StructureDefinition/medicalTestResult-eu-core'],
              },
              valueCodeableConcept: {
                coding: [
                  {
                    system: 'http://snomed.info/sct',
                    code: '394712000',
                    display: 'Urine leukocyte test',
                  },
                ],
              },
            },
          },
        ],
      },
      'http://hl7.eu/fhir/eps/StructureDefinition/bundle-eu-eps',
      'R4',
    );

    const terminology = result.aspects.find(aspect => aspect.aspect === 'terminology');
    expect(terminology?.issues.map(issue => issue.path)).toContain(
      'Bundle.entry[1].resource/*Observation/obs-1*/.valueCodeableConcept.coding[0].display',
    );
    expect(terminology?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'terminology-display-mismatch',
        details: expect.objectContaining({
          bundleUnit: expect.objectContaining({
            entryIndex: 1,
            resourceType: 'Observation',
            resourceId: 'obs-1',
            reference: 'Observation/obs-1',
          }),
        }),
      }),
    ]));

    const profile = result.aspects.find(aspect => aspect.aspect === 'profile');
    expect(profile?.issues ?? []).not.toEqual(expect.arrayContaining([
      expect.objectContaining({
        ruleId: 'profile-targetprofile-match-failed',
      }),
      expect.objectContaining({
        ruleId: 'slice-min-composition-conformance',
      }),
    ]));
    expect(result.isValid).toBe(false);
  });

  it('does not raise ART-DECOR targetProfile consequences for display-only child issues', async () => {
    const callback = buildMultiAspectValidateCallback(
      makeDeps({
        structuralIssueForObservation: false,
        terminologyIssueForObservation: true,
      }),
      ['profile', 'terminology'],
      { validationStrictness: 'standard', aspects: {} },
    );

    const result = await callback(
      {
        resourceType: 'Bundle',
        id: 'art-decor-targetprofile-regression',
        type: 'document',
        meta: {
          profile: ['http://hl7.eu/fhir/eps/StructureDefinition/bundle-eu-eps'],
        },
        entry: [
          {
            fullUrl: 'urn:uuid:comp-1',
            resource: {
              resourceType: 'Composition',
              id: 'comp-1',
              meta: {
                profile: ['http://hl7.eu/fhir/eps/StructureDefinition/composition-eu-eps'],
              },
              section: [
                {
                  entry: [
                    { reference: 'urn:uuid:obs-1' },
                    { reference: 'urn:uuid:obs-2' },
                  ],
                },
              ],
            },
          },
          {
            fullUrl: 'urn:uuid:obs-1',
            resource: {
              resourceType: 'Observation',
              id: 'obs-1',
              meta: {
                profile: ['http://hl7.eu/fhir/base/StructureDefinition/medicalTestResult-eu-core'],
              },
              valueCodeableConcept: {
                coding: [{
                  system: 'http://snomed.info/sct',
                  code: '394712000',
                  display: 'Urine leukocyte test',
                }],
              },
            },
          },
          {
            fullUrl: 'urn:uuid:obs-2',
            resource: {
              resourceType: 'Observation',
              id: 'obs-2',
              meta: {
                profile: ['http://hl7.eu/fhir/base/StructureDefinition/medicalTestResult-eu-core'],
              },
              valueCodeableConcept: {
                coding: [{
                  system: 'http://snomed.info/sct',
                  code: '314137006',
                  display: 'Urine microscopy: no casts',
                }],
              },
            },
          },
        ],
      },
      'http://hl7.eu/fhir/eps/StructureDefinition/bundle-eu-eps',
      'R4',
    );

    const profileIssues = result.aspects.find(aspect => aspect.aspect === 'profile')?.issues ?? [];
    const targetProfileIssues = profileIssues.filter(issue =>
      issue.ruleId === 'profile-targetprofile-match-failed'
    );
    const bundleCompositionSliceIssues = profileIssues.filter(issue =>
      issue.ruleId === 'slice-min-composition-conformance'
    );

    expect(targetProfileIssues).toHaveLength(0);
    expect(bundleCompositionSliceIssues).toHaveLength(0);
  });

  it('treats structural child conformance errors as Composition targetProfile match failures', async () => {
    const callback = buildMultiAspectValidateCallback(
      makeDeps({
        structuralIssueForObservation: true,
        terminologyIssueForObservation: false,
      }),
      ['structural', 'profile'],
      { validationStrictness: 'standard', aspects: {} },
    );

    const result = await callback(
      {
        resourceType: 'Bundle',
        id: 'bundle-structural-gap',
        type: 'document',
        meta: {
          profile: ['http://hl7.eu/fhir/eps/StructureDefinition/bundle-eu-eps'],
        },
        entry: [
          {
            fullUrl: 'urn:uuid:comp-1',
            resource: {
              resourceType: 'Composition',
              id: 'comp-1',
              meta: {
                profile: ['http://hl7.eu/fhir/eps/StructureDefinition/composition-eu-eps'],
              },
              section: [
                {
                  entry: [{ reference: 'urn:uuid:obs-1' }],
                },
              ],
            },
          },
          {
            fullUrl: 'urn:uuid:obs-1',
            resource: {
              resourceType: 'Observation',
              id: 'obs-1',
              meta: {
                profile: ['http://hl7.eu/fhir/base/StructureDefinition/medicalTestResult-eu-core'],
              },
            },
          },
        ],
      },
      'http://hl7.eu/fhir/eps/StructureDefinition/bundle-eu-eps',
      'R4',
    );

    const profile = result.aspects.find(aspect => aspect.aspect === 'profile');
    expect(profile?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'profile-constraint-violation',
        path: 'Bundle.entry[0].resource/*Composition/comp-1*/.section[0].entry[0]',
        message: expect.stringContaining('Composition.section.entry references Observation/obs-1 (urn:uuid:obs-1)'),
      }),
      expect.objectContaining({
        code: 'profile-slice-min-cardinality',
        path: 'Bundle',
      }),
    ]));
    expect(result.isValid).toBe(false);
  });

  it('uses Composition targetProfile choices when the referenced resource does not declare meta.profile', async () => {
    const callback = buildMultiAspectValidateCallback(
      makeDeps({
        structuralIssueForObservation: true,
        terminologyIssueForObservation: false,
      }),
      ['structural', 'profile'],
      { validationStrictness: 'standard', aspects: {} },
    );

    const result = await callback(
      {
        resourceType: 'Bundle',
        id: 'bundle-target-choice',
        type: 'document',
        entry: [
          {
            fullUrl: 'urn:uuid:comp-1',
            resource: {
              resourceType: 'Composition',
              id: 'comp-1',
              meta: {
                profile: ['http://hl7.eu/fhir/eps/StructureDefinition/composition-eu-eps'],
              },
              section: [
                {
                  entry: [{ reference: 'urn:uuid:obs-1' }],
                },
              ],
            },
          },
          {
            fullUrl: 'urn:uuid:obs-1',
            resource: {
              resourceType: 'Observation',
              id: 'obs-1',
            },
          },
        ],
      },
      'http://hl7.org/fhir/StructureDefinition/Bundle',
      'R4',
    );

    const profile = result.aspects.find(aspect => aspect.aspect === 'profile');
    expect(profile?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'profile-constraint-violation',
        path: 'Bundle.entry[0].resource/*Composition/comp-1*/.section[0].entry[0]',
        message: expect.stringContaining('Composition.section.entry references Observation/obs-1 (urn:uuid:obs-1)'),
      }),
    ]));
  });

  it('narrows targetProfile choices to the matched Composition section slice', async () => {
    vi.mocked(loadProfileOrBase).mockImplementation(async (_sdLoader, _snapshotGenerator, profileUrl, resourceType) => ({
      structureDef: {
        id: resourceType,
        url: profileUrl,
        resourceType: 'StructureDefinition',
        snapshot: {
          element: resourceType === 'Composition'
            ? [
                {
                  id: 'Composition.section:sectionAllergies',
                  path: 'Composition.section',
                  sliceName: 'sectionAllergies',
                },
                {
                  id: 'Composition.section:sectionAllergies.code',
                  path: 'Composition.section.code',
                  patternCodeableConcept: {
                    coding: [{ system: 'http://loinc.org', code: '48765-2' }],
                  },
                },
                {
                  id: 'Composition.section:sectionAllergies.entry:allergyOrIntolerance',
                  path: 'Composition.section.entry',
                  sliceName: 'allergyOrIntolerance',
                  type: [{
                    code: 'Reference',
                    targetProfile: ['http://hl7.eu/fhir/base/StructureDefinition/allergyIntolerance-eu-core'],
                  }],
                },
                {
                  id: 'Composition.section:sectionResults',
                  path: 'Composition.section',
                  sliceName: 'sectionResults',
                },
                {
                  id: 'Composition.section:sectionResults.code',
                  path: 'Composition.section.code',
                  patternCodeableConcept: {
                    coding: [{ system: 'http://loinc.org', code: '30954-2' }],
                  },
                },
                {
                  id: 'Composition.section:sectionResults.entry:results-medicalTestResult',
                  path: 'Composition.section.entry',
                  sliceName: 'results-medicalTestResult',
                  type: [{
                    code: 'Reference',
                    targetProfile: ['http://hl7.eu/fhir/base/StructureDefinition/medicalTestResult-eu-core'],
                  }],
                },
              ]
            : [],
        },
      },
      declaredProfileUrl: profileUrl,
      usedBaseFallback: false,
    }));

    const callback = buildMultiAspectValidateCallback(
      makeDeps({
        structuralIssueForObservation: true,
        terminologyIssueForObservation: false,
      }),
      ['structural', 'profile'],
      { validationStrictness: 'standard', aspects: {} },
    );

    const result = await callback(
      {
        resourceType: 'Bundle',
        id: 'bundle-section-choice',
        type: 'document',
        entry: [
          {
            fullUrl: 'urn:uuid:comp-1',
            resource: {
              resourceType: 'Composition',
              id: 'comp-1',
              meta: {
                profile: ['http://hl7.eu/fhir/eps/StructureDefinition/composition-eu-eps'],
              },
              section: [
                {
                  code: {
                    coding: [{ system: 'http://loinc.org', code: '30954-2' }],
                  },
                  entry: [{ reference: 'urn:uuid:obs-1' }],
                },
              ],
            },
          },
          {
            fullUrl: 'urn:uuid:obs-1',
            resource: {
              resourceType: 'Observation',
              id: 'obs-1',
            },
          },
        ],
      },
      'http://hl7.org/fhir/StructureDefinition/Bundle',
      'R4',
    );

    const profile = result.aspects.find(aspect => aspect.aspect === 'profile');
    expect(profile?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'profile-constraint-violation',
        path: 'Bundle.entry[0].resource/*Composition/comp-1*/.section[0].entry[0]',
        message: expect.stringContaining('Composition.section.entry references Observation/obs-1 (urn:uuid:obs-1)'),
      }),
    ]));
    expect(profile?.issues.map(issue => issue.message).join('\n')).not.toContain(
      'http://hl7.eu/fhir/base/StructureDefinition/allergyIntolerance-eu-core',
    );
  });

  it('reports required Bundle.entry slice candidates with child errors without duplicate missing-slice issues', async () => {
    vi.mocked(loadProfileOrBase).mockImplementation(async (_sdLoader, _snapshotGenerator, profileUrl, resourceType) => ({
      structureDef: {
        id: resourceType,
        url: profileUrl,
        resourceType: 'StructureDefinition',
        snapshot: {
          element: resourceType === 'Bundle'
            ? [
                {
                  id: 'Bundle.entry',
                  path: 'Bundle.entry',
                  min: 1,
                  max: '*',
                  slicing: {
                    discriminator: [
                      { type: 'type', path: 'resource' },
                      { type: 'profile', path: 'resource' },
                    ],
                    rules: 'open',
                  },
                },
                {
                  id: 'Bundle.entry:composition',
                  path: 'Bundle.entry',
                  sliceName: 'composition',
                  min: 1,
                  max: '1',
                },
                {
                  id: 'Bundle.entry:composition.resource',
                  path: 'Bundle.entry.resource',
                  min: 1,
                  max: '1',
                  type: [{
                    code: 'Composition',
                    profile: ['http://hl7.eu/fhir/eps/StructureDefinition/composition-eu-eps'],
                  }],
                },
              ]
            : [],
        },
      },
      declaredProfileUrl: profileUrl,
      usedBaseFallback: false,
    }));

    const callback = buildMultiAspectValidateCallback(
      makeDeps({
        structuralIssueForObservation: false,
        structuralIssueForComposition: true,
      }),
      ['structural', 'profile'],
      { validationStrictness: 'standard', aspects: {} },
    );

    const result = await callback(
      {
        resourceType: 'Bundle',
        id: 'bundle-entry-slice',
        type: 'document',
        meta: {
          profile: ['http://hl7.eu/fhir/eps/StructureDefinition/bundle-eu-eps'],
        },
        entry: [
          {
            fullUrl: 'urn:uuid:comp-1',
            resource: {
              resourceType: 'Composition',
              id: 'comp-1',
              meta: {
                profile: ['http://hl7.eu/fhir/eps/StructureDefinition/composition-eu-eps'],
              },
            },
          },
        ],
      },
      'http://hl7.eu/fhir/eps/StructureDefinition/bundle-eu-eps',
      'R4',
    );

    const profile = result.aspects.find(aspect => aspect.aspect === 'profile');
    expect(profile?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'profile-constraint-violation',
        ruleId: 'bundle-entry-slice-profile-match-failed',
        path: 'Bundle.entry[0].resource/*Composition/comp-1*/',
      }),
    ]));
    expect(profile?.issues).not.toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'profile-slice-min-cardinality',
        ruleId: 'bundle-entry-slice-min-composition-conformance',
      }),
    ]));
  });
});
