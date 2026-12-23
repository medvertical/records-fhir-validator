import { createDefaultEngineValidationSettings as createDefaultValidationSettings, DEFAULT_ENGINE_VALIDATION_SETTINGS_R4, DEFAULT_ENGINE_VALIDATION_SETTINGS_R4 as DEFAULT_VALIDATION_SETTINGS_R4, type ValidationIssue } from '@records-fhir/validation-types';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createIsolatedCoreValidationFixture, expectOwnCoreProfilesResolved } from './isolated-core-validation-fixture.js';
import { createIsolatedConstraintStore, expectIsolatedConstraintProfilesLoaded, removeIsolatedConstraintStore } from './portable-core-constraint-profiles.js';
import { buildBundleDocumentContextIssues, getTargetProfileBlockingIssues, validateBundleCompositionTargets, withoutSupersededSliceMinimums } from '../bundle-document-context';
import { buildBundleEntrySliceConformanceIssues, type BundleDocumentContextChildResult } from '../bundle-entry-slice-conformance';
import { getBundleEntryRequiredProfile } from '../bundle-entry-slice-definitions';
import { createProfileConformanceCheck } from '../multi-aspect-profile-conformance';
import { validateReferenceTargetProfileConformance } from '../multi-aspect-target-profile-conformance';
import { recordSnapshotTypeSources, type ProfileReferenceSource } from '../profile-reference-package-inventory';
import type { ElementDefinition, SlicingDefinition, StructureDefinition } from '../structure-definition-types.js';
import { dedupeExactIssues, dedupeIssues, dedupeResourceTreeIssues } from '../validation-issue-dedupe.js';
import type { MultiAspectValidateResult } from '../validation-utils.js';
import { RecordsValidator } from '../validator-engine.js';
import { resolveBundleEntryRuleProfiles } from '../validator-initialization.js';
import { lookupProfilePackageProvenance, recordProfilePackageProvenance } from '../../package/canonical-pin-context';
import { setProfileSource } from '../../persistence/profile-source.js';
import { recordsValidator } from '../../validator-singleton.js';
import type { ProfileConformanceCheck } from '../../validators/fhirpath-as-operator-rewrite';
import { ReferenceTargetValidator } from '../../validators/reference-target-validator';

describe("bundle-composition-target-validation", () => {
  const base = 'http://hl7.org/fhir/StructureDefinition/Observation';
  const strict = 'http://example.org/StructureDefinition/observation-with-value';
  const missingValue: ValidationIssue = { severity: 'error', aspect: 'structural',
    code: 'structural-cardinality-min', path: 'Observation.valueQuantity', message: 'Missing required value' };

  function fixture(profiles: string[], declared = base, issues: ValidationIssue[] = []) {
    const observation = { resourceType: 'Observation', id: 'obs', meta: { profile: [declared] }, status: 'final' };
    const composition = { resourceType: 'Composition', id: 'comp',
      section: [{ entry: [{ reference: 'urn:uuid:obs' }] }] };
    const bundle = { resourceType: 'Bundle', type: 'document', entry: [
      { fullUrl: 'urn:uuid:comp', resource: composition }, { fullUrl: 'urn:uuid:obs', resource: observation },
    ] };
    const children: BundleDocumentContextChildResult[] = [
      { index: 0, resourceType: 'Composition', entryResource: composition, issues: [], structureDef: {
        resourceType: 'StructureDefinition', url: 'http://example.org/StructureDefinition/composition', type: 'Composition',
        snapshot: { element: [{ path: 'Composition.section.entry', type: [{ code: 'Reference', targetProfile: profiles }] }] },
      } },
      { index: 1, resourceType: 'Observation', entryResource: observation, issues, validatedProfile: declared },
    ];
    return { bundle, children, observation };
  }

  describe('Composition target profile validation', () => {
    it('enforces a constrained reference even when the target does not declare that profile', async () => {
      const { bundle, children, observation } = fixture([strict]);
      const before = structuredClone(observation);
      const validate = vi.fn(async () => ({ issues: [missingValue], resourceType: 'Observation', value: [missingValue] }));
      const additional = await validateBundleCompositionTargets(bundle, children, validate);
      expect(validate).toHaveBeenCalledWith(expect.objectContaining({ meta: { profile: [strict] } }), strict);
      expect(additional[0].assessment.issues).toEqual([missingValue]);
      expect(buildBundleDocumentContextIssues(bundle, children)).toContainEqual(expect.objectContaining({
        ruleId: 'profile-targetprofile-match-failed',
      }));
      expect(observation).toEqual(before);
    });

    it('accepts an allowed base alternative while retaining the declared-profile defect', async () => {
      const { bundle, children, observation } = fixture([strict, base], strict, [missingValue]);
      const validate = vi.fn(async (resource: Record<string, unknown>) => {
        expect(resource.meta).toEqual({ profile: [base] });
        return { issues: [], resourceType: 'Observation', value: [] };
      });
      await validateBundleCompositionTargets(bundle, children, validate);
      expect(validate).toHaveBeenCalledOnce();
      expect(buildBundleDocumentContextIssues(bundle, children)).toEqual([]);
      expect(children[1].issues).toEqual([missingValue]);
      expect(observation.meta.profile).toEqual([strict]);
    });

    it('still fails the reference when the base alternative also fails', async () => {
      const { bundle, children } = fixture([strict, base], strict, [missingValue]);
      const baseIssue = { ...missingValue, path: 'Observation.status' };
      await validateBundleCompositionTargets(bundle, children, async () => ({
        issues: [baseIssue], resourceType: 'Observation', value: [baseIssue],
      }));
      expect(buildBundleDocumentContextIssues(bundle, children)).toContainEqual(expect.objectContaining({
        severity: 'error', ruleId: 'profile-targetprofile-match-failed',
      }));
    });

    it('ignores alternatives for another resource type and reuses a validated matching profile', async () => {
      const other = 'http://example.org/StructureDefinition/procedure';
      const { bundle, children } = fixture([other, strict], strict, [missingValue]);
      const validate = vi.fn(async () => ({ issues: [], resourceType: 'Procedure', value: [] }));
      await validateBundleCompositionTargets(bundle, children, validate);
      expect(validate).toHaveBeenCalledOnce();
      expect(buildBundleDocumentContextIssues(bundle, children)).toContainEqual(expect.objectContaining({
        ruleId: 'profile-targetprofile-match-failed',
      }));
    });

    it('leaves an entry of a nested section to the base when the profile refers nested sections there', async () => {
      const { bundle, children } = fixture([strict]);
      const composition = children[0].entryResource as { section: unknown[] };
      composition.section = [{ section: [{ entry: [{ reference: 'urn:uuid:obs' }] }] }];
      children[0].structureDef!.snapshot!.element.push({
        id: 'Composition.section.section',
        path: 'Composition.section.section',
        contentReference: 'http://hl7.org/fhir/StructureDefinition/Composition#Composition.section',
      });
      const validate = vi.fn(async () => ({ issues: [missingValue], resourceType: 'Observation', value: [missingValue] }));

      await validateBundleCompositionTargets(bundle, children, validate);

      expect(validate).not.toHaveBeenCalled();
      expect(buildBundleDocumentContextIssues(bundle, children)).toEqual([]);
    });

    it('checks a repeated reference once and does not impose profiles on unrelated entries', async () => {
      const { bundle, children } = fixture([strict]);
      const sections = children[0].entryResource.section as Array<{ entry: Array<{ reference: string }> }>;
      sections[0].entry.push({ reference: 'urn:uuid:obs' });
      children.push({ index: 2, entryResource: { resourceType: 'Device' }, resourceType: 'Device', issues: [] });
      const validate = vi.fn(async () => ({ issues: [], resourceType: 'Observation', value: [] }));
      const additional = await validateBundleCompositionTargets(bundle, children, validate);
      expect(validate).toHaveBeenCalledOnce();
      expect(additional).toHaveLength(1);
    });

    it('does not attribute a probe type mismatch to the original target metadata', async () => {
      const { bundle, children } = fixture(['http://example.org/StructureDefinition/procedure']);
      const mismatch = { ...missingValue, code: 'structural-resource-type-mismatch', path: 'Observation.meta.profile' };
      const additional = await validateBundleCompositionTargets(bundle, children, async () => ({
        issues: [mismatch], value: [mismatch],
      }));
      expect(additional).toEqual([]);
      expect(buildBundleDocumentContextIssues(bundle, children)).toEqual([]);
    });
  });
});

describe("bundle-composition-target-validation-concurrency", () => {
  describe('Composition target validation concurrency', () => {
    it('evaluates distinct section targets concurrently, deduplicates shared targets, and preserves deterministic output', async () => {
      const strict = 'http://example.org/StructureDefinition/obs-strict';
      const composition = {
        resourceType: 'Composition',
        id: 'comp',
        section: [
          { entry: [{ reference: 'urn:uuid:obs-1' }, { reference: 'urn:uuid:obs-2' }, { reference: 'urn:uuid:obs-3' }, { reference: 'urn:uuid:obs-1' }] },
        ],
      };
      const observations = [1, 2, 3].map(n => ({
        resourceType: 'Observation',
        id: `obs-${n}`,
        meta: { profile: ['http://hl7.org/fhir/StructureDefinition/Observation'] },
        status: 'final',
      }));
      const bundle = {
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          { fullUrl: 'urn:uuid:comp', resource: composition },
          ...observations.map((obs, idx) => ({ fullUrl: `urn:uuid:obs-${idx + 1}`, resource: obs })),
        ],
      };
      const children: BundleDocumentContextChildResult[] = [
        {
          index: 0,
          resourceType: 'Composition',
          entryResource: composition,
          issues: [],
          structureDef: {
            resourceType: 'StructureDefinition',
            url: 'http://example.org/StructureDefinition/composition',
            type: 'Composition',
            snapshot: { element: [{ path: 'Composition.section.entry', type: [{ code: 'Reference', targetProfile: [strict] }] }] },
          },
        },
        ...observations.map((obs, idx) => ({
          index: idx + 1,
          resourceType: 'Observation',
          entryResource: obs,
          issues: [],
          validatedProfile: 'http://hl7.org/fhir/StructureDefinition/Observation',
        })),
      ];

      let inFlight = 0;
      let maxInFlight = 0;
      let calls = 0;
      let releaseFirstWave!: () => void;
      const gate = new Promise<void>(resolve => { releaseFirstWave = resolve; });

      const task = validateBundleCompositionTargets(bundle, children, async resource => {
        calls++;
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        if (inFlight === 3) releaseFirstWave();
        await gate;
        inFlight--;
        return {
          issues: [],
          resourceType: 'Observation',
          value: { id: resource.id },
        };
      });

      const additional = await task;
      expect(maxInFlight).toBe(3);
      expect(calls).toBe(3); // 4 entries referencing 3 distinct targets -> deduplicated to 3
      expect(additional.map(entry => entry.child.index)).toEqual([1, 2, 3]);
      expect(Object.keys(children[0].targetProfileIssues ?? {})).toEqual([
        'section[0].entry[0]',
        'section[0].entry[1]',
        'section[0].entry[2]',
        'section[0].entry[3]',
      ]);
    });
  });
});

describe("bundle-document-context", () => {
  const terminologyBindingIssue: ValidationIssue = {
    aspect: 'terminology',
    severity: 'error',
    code: 'terminology-binding-required',
    message: 'Required binding failed',
    path: 'Condition.code',
    expression: 'Condition.code',
  };

  describe('buildBundleDocumentContextIssues', () => {
    it('preserves definite child failures without promoting failed checks to conformance evidence', () => {
      const incomplete: ValidationIssue = { aspect: 'profile', severity: 'error', code: 'profile-slice-validation-error',
        message: 'Slicing cannot be evaluated', details: { validationComplete: false, checkOutcome: 'unverified' } };
      const definite: ValidationIssue = { aspect: 'structural', severity: 'error', code: 'structural-cardinality-min',
        message: 'Required field missing' };
      expect(getTargetProfileBlockingIssues([incomplete])).toEqual([]);
      expect(getTargetProfileBlockingIssues([incomplete, definite])).toEqual([definite]);
    });
    it.each(['terminology-binding-required', 'terminology-binding-required-code'])(
      'propagates %s to a constrained Composition section target', code => {
        const condition = { resourceType: 'Condition', id: 'condition-1',
          meta: { profile: ['http://example.org/StructureDefinition/condition'] } };
        const composition = { resourceType: 'Composition', id: 'composition-1',
          section: [{ entry: [{ reference: 'urn:uuid:condition-1' }] }] };
        const bundle = { resourceType: 'Bundle', type: 'document', entry: [
          { fullUrl: 'urn:uuid:composition-1', resource: composition },
          { fullUrl: 'urn:uuid:condition-1', resource: condition },
        ] };
        const issues = buildBundleDocumentContextIssues(bundle, [
          { index: 0, resourceType: 'Composition', entryResource: composition, issues: [] },
          { index: 1, resourceType: 'Condition', entryResource: condition,
            issues: [{ ...terminologyBindingIssue, code }] },
        ]);
        expect(issues).toContainEqual(expect.objectContaining({
          severity: 'error', ruleId: 'profile-targetprofile-match-failed',
          details: expect.objectContaining({ causeIssueCodes: [code] }),
        }));
      },
    );

    it('turns an unresolved profile required by a Bundle entry slice into a parent conformance error', () => {
      const requiredProfile = 'http://example.org/StructureDefinition/required-condition';
      const bundleProfile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/condition-bundle',
        type: 'Bundle',
        snapshot: {
          element: [
            {
              id: 'Bundle.entry:condition',
              path: 'Bundle.entry',
              sliceName: 'condition',
              min: 1,
              max: '*',
            },
            {
              id: 'Bundle.entry:condition.resource',
              path: 'Bundle.entry.resource',
              min: 1,
              max: '1',
              type: [{ code: 'Condition', profile: [requiredProfile] }],
            } as any,
          ],
        },
      } as StructureDefinition;
      const condition = { resourceType: 'Condition', id: 'condition-1' };
      const bundle = {
        resourceType: 'Bundle',
        meta: { profile: [bundleProfile.url] },
        entry: [{ resource: condition }],
      };
      const unresolvedProfileIssue: ValidationIssue = {
        aspect: 'profile',
        severity: 'warning',
        code: 'profile-not-resolved',
        message: 'Profile unavailable',
        path: 'Condition.meta.profile',
        profile: requiredProfile,
      };

      const issues = buildBundleDocumentContextIssues(bundle, [{
        index: 0,
        entryResource: condition,
        resourceType: 'Condition',
        issues: [unresolvedProfileIssue],
      }], bundleProfile);

      expect(issues).toContainEqual(expect.objectContaining({
        severity: 'error',
        code: 'profile-not-found',
        ruleId: 'bundle-entry-required-profile-not-resolved',
        path: 'Bundle.entry[0].resource/*Condition/condition-1*/',
        details: expect.objectContaining({ requiredProfile }),
      }));
    });

    it('does not treat targetProfile Resource as a failed child conformance match', () => {
      const compositionProfile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/test-composition',
        type: 'Composition',
        snapshot: {
          element: [
            {
              id: 'Composition.section.entry',
              path: 'Composition.section.entry',
              type: [{
                code: 'Reference',
                targetProfile: ['http://hl7.org/fhir/StructureDefinition/Resource|4.0.1'],
              }],
            },
          ],
        },
      } as StructureDefinition;
      const bundle = {
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          {
            fullUrl: 'urn:uuid:composition',
            resource: {
              resourceType: 'Composition',
              id: 'composition',
              section: [{ entry: [{ reference: 'urn:uuid:condition' }] }],
            },
          },
          {
            fullUrl: 'urn:uuid:condition',
            resource: {
              resourceType: 'Condition',
              id: 'condition',
            },
          },
        ],
      };

      const issues = buildBundleDocumentContextIssues(bundle, [
        {
          index: 0,
          entryResource: bundle.entry[0].resource,
          resourceType: 'Composition',
          issues: [],
          structureDef: compositionProfile,
        },
        {
          index: 1,
          entryResource: bundle.entry[1].resource,
          resourceType: 'Condition',
          issues: [terminologyBindingIssue],
        },
      ]);

      expect(issues).toHaveLength(0);
    });

    it('does not emit composition slice source issues from the base Resource definition', () => {
      const bundleStructureDef: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/Bundle',
        type: 'Bundle',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Resource',
      } as StructureDefinition;
      const compositionProfile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/test-composition',
        type: 'Composition',
        snapshot: {
          element: [
            {
              id: 'Composition.section.entry',
              path: 'Composition.section.entry',
              type: [{
                code: 'Reference',
                targetProfile: ['http://example.org/StructureDefinition/problem-condition'],
              }],
            },
          ],
        },
      } as StructureDefinition;
      const bundle = {
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          {
            fullUrl: 'urn:uuid:composition',
            resource: {
              resourceType: 'Composition',
              id: 'composition',
              section: [{ entry: [{ reference: 'urn:uuid:condition' }] }],
            },
          },
          {
            fullUrl: 'urn:uuid:condition',
            resource: {
              resourceType: 'Condition',
              id: 'condition',
            },
          },
        ],
      };

      const issues = buildBundleDocumentContextIssues(bundle, [
        {
          index: 0,
          entryResource: bundle.entry[0].resource,
          resourceType: 'Composition',
          issues: [],
          structureDef: compositionProfile,
        },
        {
          index: 1,
          entryResource: bundle.entry[1].resource,
          resourceType: 'Condition',
          issues: [terminologyBindingIssue],
        },
      ], bundleStructureDef);

      expect(issues.filter(issue =>
        issue.ruleId === 'slice-min-composition-conformance' &&
        (issue.details as Record<string, unknown>)?.sourceProfile === 'http://hl7.org/fhir/StructureDefinition/Resource'
      )).toHaveLength(0);
    });

    it('does not attribute the composition slice to a versioned core Bundle base', () => {
      const ipsBundle = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/uv/ips/StructureDefinition/Bundle-uv-ips',
        version: '2.0.1',
        type: 'Bundle',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Bundle|4.0.1',
      } as StructureDefinition;
      const composition = {
        resourceType: 'Composition',
        id: 'composition',
        section: [{ entry: [{ reference: 'urn:uuid:condition' }] }],
      };
      const bundle = {
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          { fullUrl: 'urn:uuid:composition', resource: composition },
          { fullUrl: 'urn:uuid:condition', resource: { resourceType: 'Condition', id: 'condition' } },
        ],
      };
      const compositionProfile = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/test-composition',
        type: 'Composition',
        snapshot: {
          element: [{
            id: 'Composition.section.entry',
            path: 'Composition.section.entry',
            type: [{ code: 'Reference', targetProfile: ['http://example.org/StructureDefinition/problem-condition'] }],
          }],
        },
      } as StructureDefinition;

      const issues = buildBundleDocumentContextIssues(bundle, [
        { index: 0, entryResource: composition, resourceType: 'Composition', issues: [], structureDef: compositionProfile },
        { index: 1, entryResource: bundle.entry[1].resource, resourceType: 'Condition', issues: [terminologyBindingIssue] },
      ], ipsBundle);

      expect(issues
        .filter(issue => issue.ruleId === 'slice-min-composition-conformance')
        .map(issue => (issue.details as Record<string, unknown>)?.sourceProfile))
        .toEqual(['http://hl7.org/fhir/uv/ips/StructureDefinition/Bundle-uv-ips']);
    });
  });

  describe('withoutSupersededSliceMinimums', () => {
    const sliceMinimum = (sliceName: string): ValidationIssue => ({
      aspect: 'profile', severity: 'error', code: 'profile-slice-min-cardinality', path: 'Bundle.entry',
      message: `Slice '${sliceName}' minimum cardinality not met`, details: { sliceName },
    });
    const compositionContext: ValidationIssue = {
      aspect: 'profile', severity: 'error', code: 'profile-slice-min-cardinality', path: 'Bundle',
      message: 'Bundle requires a conformant Bundle.entry:composition slice, but none was found.',
      ruleId: 'slice-min-composition-conformance', details: { sliceName: 'composition' },
    };

    it('drops the slicer\'s minimum for a slice the document context reports with its causes', () => {
      expect(withoutSupersededSliceMinimums(
        [sliceMinimum('composition'), sliceMinimum('patient')],
        [compositionContext],
      )).toEqual([sliceMinimum('patient')]);
    });

    it('keeps every minimum when the document context reports no missing slice', () => {
      const issues = [sliceMinimum('composition')];
      expect(withoutSupersededSliceMinimums(issues, [])).toBe(issues);
    });
  });
});

describe("bundle-entry-governance-parity", () => {
  const TEST_PATIENT = 'https://records.test/fhir/StructureDefinition/test-patient';
  const TEST_OBSERVATION = 'https://records.test/fhir/StructureDefinition/test-observation';
  const TEST_BUNDLE = 'https://records.test/fhir/StructureDefinition/test-bundle';

  const PROFILES: StructureDefinition[] = [
    {
      resourceType: 'StructureDefinition',
      id: 'test-patient',
      url: TEST_PATIENT,
      name: 'TestPatient',
      status: 'active',
      fhirVersion: '4.0.1',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
      derivation: 'constraint',
      differential: {
        element: [{ id: 'Patient.identifier', path: 'Patient.identifier', min: 1 }],
      },
    },
    {
      resourceType: 'StructureDefinition',
      id: 'test-observation',
      url: TEST_OBSERVATION,
      name: 'TestObservation',
      status: 'active',
      fhirVersion: '4.0.1',
      kind: 'resource',
      abstract: false,
      type: 'Observation',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Observation',
      derivation: 'constraint',
      differential: {
        element: [
          {
            id: 'Observation.subject',
            path: 'Observation.subject',
            min: 1,
            type: [{ code: 'Reference', targetProfile: [TEST_PATIENT] }],
          },
        ],
      },
    },
    {
      resourceType: 'StructureDefinition',
      id: 'test-bundle',
      url: TEST_BUNDLE,
      name: 'TestBundle',
      status: 'active',
      fhirVersion: '4.0.1',
      kind: 'resource',
      abstract: false,
      type: 'Bundle',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Bundle',
      derivation: 'constraint',
      differential: {
        element: [
          {
            id: 'Bundle.entry',
            path: 'Bundle.entry',
            slicing: {
              discriminator: [{ type: 'profile', path: 'resource' }],
              rules: 'open',
            },
          },
          {
            id: 'Bundle.entry:obs',
            path: 'Bundle.entry',
            sliceName: 'obs',
            min: 1,
            max: '1',
          },
          {
            id: 'Bundle.entry:obs.resource',
            path: 'Bundle.entry.resource',
            min: 1,
            type: [{ code: 'Observation', profile: [TEST_OBSERVATION] }],
          },
        ],
      },
    },
  ];

  const BUNDLE_WITH_EXAMPLE_URLS = {
    resourceType: 'Bundle',
    id: 'bundle-example-url-parity',
    meta: { profile: [TEST_BUNDLE] },
    type: 'collection',
    entry: [
      {
        fullUrl: 'urn:uuid:obs-1',
        resource: {
          resourceType: 'Observation',
          id: 'obs-1',
          meta: { profile: [TEST_OBSERVATION] },
          identifier: [{ system: 'http://example.org/obs-ids', value: 'obs-1' }],
          status: 'final',
          code: { coding: [{ system: 'http://loinc.org', code: '1234-5', display: 'Test' }] },
          subject: { reference: 'urn:uuid:pat-1' },
        },
      },
      {
        fullUrl: 'urn:uuid:pat-1',
        resource: {
          resourceType: 'Patient',
          id: 'pat-1',
          meta: { profile: [TEST_PATIENT] },
          identifier: [{ system: 'http://example.org/mrn', value: 'pat-1' }],
        },
      },
    ],
  };

  function blockingErrors(issues: ValidationIssue[]): ValidationIssue[] {
    return issues.filter(issue => issue.severity === 'error' || issue.severity === 'fatal');
  }

  describe('single vs multi-aspect bundle-entry governance parity', () => {
    it('propagates validationPackPolicy.allowExampleUrls and advisorRules into target-profile and slice conformance', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'bundle-gov-parity-'));
      try {
        const makeValidator = async (allowExampleUrls: boolean) => {
          const validator = new RecordsValidator({
            packageCachePath: dir,
            bundledProfilesPath: null,
            terminologyPackageDirectories: [],
            autoDownload: false,
            prewarmProfileSource: false,
            ...(allowExampleUrls ? {
              validationPackPolicy: {
                packId: 'test-pack',
                packVersion: '1.0.0',
                policy: {
                  unknownProfilePolicy: 'allow-base-fallback',
                  unknownExtensionPolicy: 'error',
                  allowExampleUrls: true,
                  ignoredCodeSystems: [],
                  ignoredValueSets: [],
                  messageTransforms: [],
                },
              },
            } : {}),
          });
          await validator.waitForInitialization();
          for (const profile of PROFILES) validator.getSdLoader().registerExternalProfile(structuredClone(profile), 'R4');
          return validator;
        };

        const baseSettings = {
          ...DEFAULT_ENGINE_VALIDATION_SETTINGS_R4,
          profileSources: { simplifier: false, packageRegistry: false },
          terminologyResolution: { strategy: 'local-only' as const, servers: [] },
        };

        // 1. validationPackPolicy.policy.allowExampleUrls = true
        const packValidator = await makeValidator(true);
        const singlePackErrors = blockingErrors(await packValidator.validate(BUNDLE_WITH_EXAMPLE_URLS, TEST_BUNDLE, 'R4', baseSettings));
        const batchPack = await packValidator.validateBatch([BUNDLE_WITH_EXAMPLE_URLS], {
          fhirVersion: 'R4',
          profileUrl: TEST_BUNDLE,
          aspects: ['structural', 'profile'],
          settings: baseSettings,
        });
        const multiPackErrors = blockingErrors((batchPack.get(BUNDLE_WITH_EXAMPLE_URLS) as MultiAspectValidateResult).aspects.flatMap(a => a.issues));
        expect(singlePackErrors).toEqual([]);
        expect(multiPackErrors).toEqual([]);

        // 2. advisorRules suppression without validationPackPolicy
        const advisorValidator = await makeValidator(false);
        const advisorSettings = {
          ...baseSettings,
          advisorRules: [{
            id: 'suppress-example-url',
            action: 'suppress' as const,
            enabled: true,
            priority: 950,
            match: { code: 'structural-example-url' },
          }],
        };
        const singleAdvisorErrors = blockingErrors(await advisorValidator.validate(BUNDLE_WITH_EXAMPLE_URLS, TEST_BUNDLE, 'R4', advisorSettings));
        const batchAdvisor = await advisorValidator.validateBatch([BUNDLE_WITH_EXAMPLE_URLS], {
          fhirVersion: 'R4',
          profileUrl: TEST_BUNDLE,
          aspects: ['structural', 'profile'],
          settings: advisorSettings,
        });
        const multiAdvisorErrors = blockingErrors((batchAdvisor.get(BUNDLE_WITH_EXAMPLE_URLS) as MultiAspectValidateResult).aspects.flatMap(a => a.issues));
        expect(singleAdvisorErrors).toEqual([]);
        expect(multiAdvisorErrors).toEqual([]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }, 60_000);
  });
});

describe("bundle-entry-profile-requirements", () => {
  const deviceProfile = 'http://example.org/StructureDefinition/device-with-patient';
  const child = { index: 0, resourceType: 'Device', entryResource: { resourceType: 'Device', id: 'device' } };

  function bundleProfile(min: number, rules: SlicingDefinition['rules'], profileDiscriminator = true): StructureDefinition {
    return {
      resourceType: 'StructureDefinition', url: 'http://example.org/StructureDefinition/device-bundle', type: 'Bundle',
      name: 'DeviceBundle', status: 'active', kind: 'resource', abstract: false,
      snapshot: { element: [
        { id: 'Bundle.entry', path: 'Bundle.entry', slicing: { rules, discriminator: [
          { type: 'type', path: 'resource' },
          ...(profileDiscriminator ? [{ type: 'profile' as const, path: 'resource' }] : []),
        ] } },
        { id: 'Bundle.entry:device', path: 'Bundle.entry', sliceName: 'device', min, max: '*' },
        { id: 'Bundle.entry:device.resource', path: 'Bundle.entry.resource',
          type: [{ code: 'Device', profile: [deviceProfile] }] },
      ] },
    };
  }

  describe('Bundle entry profile requirements', () => {
    it.each(['open', 'openAtEnd'] as const)('allows a base resource outside an optional %s profile slice', rules => {
      expect(getBundleEntryRequiredProfile(child, bundleProfile(0, rules))).toBeUndefined();
    });

    it('leaves required profile-slice membership to actual conformance', () => {
      expect(getBundleEntryRequiredProfile(child, bundleProfile(1, 'open'))).toBeUndefined();
    });

    it('leaves closed profile-slice nonmembers to slicing diagnostics', () => {
      expect(getBundleEntryRequiredProfile(child, bundleProfile(0, 'closed'))).toBeUndefined();
    });

    it('retains a type-discriminated slice profile regardless of optionality', () => {
      expect(getBundleEntryRequiredProfile(child, bundleProfile(0, 'open', false))).toBe(deviceProfile);
    });

    it.each(['terminology-binding-required', 'terminology-binding-required-code'])('blocks required slice conformance on %s', code => {
      const issues = buildBundleEntrySliceConformanceIssues({}, [{ ...child, issues: [{
        aspect: 'terminology', severity: 'error', code, message: 'Required binding failed', path: 'Device.status',
      }] }], bundleProfile(1, 'open'));
      expect(issues).toContainEqual(expect.objectContaining({
        severity: 'error', ruleId: 'bundle-entry-slice-profile-match-failed',
        details: expect.objectContaining({ causeIssueCodes: [code] }),
      }));
    });

    it.each([
      { severity: 'warning', code: 'terminology-binding-required-code' },
      { severity: 'error', code: 'terminology-binding-unverified' },
      { severity: 'error', code: 'terminology-codesystem-unresolvable' },
    ] as const)('does not turn $severity $code into a required slice failure', ({ severity, code }) => {
      const issue: ValidationIssue = { aspect: 'terminology', severity, code, message: 'Unverified', path: 'Device.status' };
      expect(buildBundleEntrySliceConformanceIssues({}, [{ ...child, issues: [issue] }], bundleProfile(1, 'open'))).toEqual([]);
    });

    it('does not promote an unverified child slice to a confirmed parent profile violation', () => {
      const incomplete: ValidationIssue = { aspect: 'profile', severity: 'error', code: 'profile-slice-validation-error',
        message: 'Slicing cannot be evaluated', path: 'Device.identifier',
        details: { validationComplete: false, validationStatus: 'incomplete', checkOutcome: 'unverified' } };
      expect(buildBundleEntrySliceConformanceIssues({}, [{ ...child, issues: [incomplete] }], bundleProfile(1, 'open'))).toEqual([]);
      const definite: ValidationIssue = { aspect: 'profile', severity: 'error', code: 'profile-pattern-mismatch',
        message: 'Required pattern does not match', path: 'Device.identifier' };
      expect(buildBundleEntrySliceConformanceIssues({}, [{ ...child, issues: [incomplete, definite] }], bundleProfile(1, 'open')))
        .toContainEqual(expect.objectContaining({ code: 'profile-constraint-violation',
          details: expect.objectContaining({ causeIssueCodes: ['profile-pattern-mismatch'] }) }));
    });
  });
});

describe("bundle-local-questionnaire-resolution", () => {
  const QUESTIONNAIRE_URN = 'urn:uuid:bc52dbf4-fd67-52e3-ba75-731a76805872';
  const BUNDLE_PROFILE = 'http://hl7.org/fhir/StructureDefinition/Bundle';

  /**
   * The Questionnaire exists only under its entry fullUrl: no Questionnaire.url,
   * so nothing outside the Bundle could ever answer the canonical. The response
   * answers one known linkId and one the Questionnaire does not define.
   */
  const transactionBundle = {
    resourceType: 'Bundle',
    id: 'bundle-local-questionnaire',
    type: 'transaction',
    entry: [
      {
        fullUrl: QUESTIONNAIRE_URN,
        resource: {
          resourceType: 'Questionnaire',
          status: 'active',
          item: [{ linkId: 'q1', type: 'string', text: 'How are you?' }],
        },
        request: { method: 'POST', url: 'Questionnaire' },
      },
      {
        fullUrl: 'urn:uuid:5d1f0e6a-7b3c-4d2e-9f10-2a3b4c5d6e7f',
        resource: {
          resourceType: 'QuestionnaireResponse',
          status: 'completed',
          questionnaire: QUESTIONNAIRE_URN,
          item: [
            { linkId: 'q1', answer: [{ valueString: 'fine' }] },
            { linkId: 'stray', answer: [{ valueString: 'unexpected' }] },
          ],
        },
        request: { method: 'POST', url: 'QuestionnaireResponse' },
      },
    ],
  };

  function expectItemsValidatedAgainstBundledQuestionnaire(issues: ValidationIssue[]): void {
    expectOwnCoreProfilesResolved(issues);
    expect(issues.filter(issue => issue.code === 'questionnaire-reference-not-resolved')).toEqual([]);
    expect(issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'not-found',
        // Reported, as the reference validator does, at the level holding the stray item.
        path: expect.stringMatching(/^Bundle\.entry\[1\]\.resource(?:\/\*[^*]*\*\/)?$/),
        message: expect.stringContaining("'stray'"),
      }),
    ]));
  }

  describe('QuestionnaireResponse.questionnaire resolved inside the enclosing Bundle', () => {
    let validator: RecordsValidator;
    let fixture: Awaited<ReturnType<typeof createIsolatedCoreValidationFixture>>;

    afterAll(async () => { await fixture?.dispose(); });

    beforeAll(async () => {
      fixture = await createIsolatedCoreValidationFixture({ enableCaching: true, strictMode: false });
      validator = fixture.validator;
    }, 120_000);

    it('validates the response items against the bundled Questionnaire on the single-resource path', async () => {
      const issues = await validator.validate(transactionBundle, BUNDLE_PROFILE, 'R4');

      expectItemsValidatedAgainstBundledQuestionnaire(issues);
    }, 120_000);

    it('validates the response items against the bundled Questionnaire on the multi-aspect path', async () => {
      const resultMap = await validator.validateBatch([transactionBundle], {
        fhirVersion: 'R4',
        profileUrl: BUNDLE_PROFILE,
        maxConcurrency: 1,
        aspects: ['structural'],
        settings: { validationStrictness: 'standard', aspects: {} },
      });
      const result = resultMap.get(transactionBundle) as { aspects: Array<{ issues: ValidationIssue[] }> };

      expectItemsValidatedAgainstBundledQuestionnaire(result.aspects.flatMap(aspect => aspect.issues));
    }, 120_000);
  });
});

describe("bundle-narrative-occurrence-dedupe", () => {
  function narrative(index: number, annotated: boolean): ValidationIssue {
    const path = `Bundle.entry[${index}].resource${annotated ? '/*AllergyIntolerance/allergy-1*/' : ''}.text`;
    return {
      code: 'dom-6', ruleId: 'dom-6', aspect: 'structural', severity: 'information',
      resourceType: 'AllergyIntolerance', profile: 'https://example.org/allergy', path,
      message: 'A resource should have narrative for robust management',
      details: {
        expression: 'text.`div`.exists()', constraintKey: 'dom-6',
        source: 'http://hl7.org/fhir/StructureDefinition/DomainResource',
        originalSeverity: 'warning', escalated: false,
        ...(annotated ? { bundleUnit: { entryIndex: index, resourceType: 'AllergyIntolerance', resourceId: 'allergy-1' } } : {}),
        causalEvidence: { version: 1, assertionId: annotated ? 'entry-receipt' : 'parent-receipt',
          path: annotated ? 'AllergyIntolerance.text' : path,
          subjectSha256: annotated ? 'entry-hash' : 'bundle-hash', basisSha256: annotated ? 'entry-basis' : 'parent-basis' },
      },
    };
  }

  describe.each([dedupeIssues, dedupeExactIssues, dedupeResourceTreeIssues])('Bundle narrative occurrence: %s', dedupe => {
    it('merges parent and recursive reports of the same constraint without mutating evidence', () => {
      const pair = [narrative(26, true), narrative(26, false)];
      const before = JSON.stringify(pair);
      expect(dedupe(pair)).toEqual([pair[0]]);
      expect(dedupe([...pair].reverse())).toHaveLength(1);
      expect(JSON.stringify(pair)).toBe(before);
    });

    it('preserves other entries and independently defined constraints', () => {
      const original = narrative(26, true);
      const variants: ValidationIssue[] = [original, narrative(27, true),
        { ...original, profile: 'https://example.org/other' },
        { ...original, aspect: 'profile' }, { ...original, severity: 'error' },
        { ...original, rawSeverity: 'error' },
        ...['expression', 'source', 'originalSeverity', 'customRuleContext'].map(key => ({
          ...original, details: { ...original.details as object, [key]: 'different' },
        })),
      ];
      expect(dedupe(variants)).toEqual(variants);
    });

    it('keeps evidence dependencies and unowned lookalikes distinct', () => {
      const original = narrative(26, true);
      for (const changed of [
        { ...narrative(26, false), ruleId: undefined },
        { ...narrative(26, false), details: { ...original.details as object, source: undefined } },
        { ...narrative(26, false), details: { ...original.details as object,
          causalEvidence: { version: 1, dependency: { relation: 'requires', causes: ['another'] } } } },
      ]) expect(dedupe([original, changed])).toHaveLength(2);
    });
  });
});

describe("bundle-validation-rules", () => {
  const PATIENT_PROFILE_URL = 'http://example.test/StructureDefinition/bundle-rule-patient|0.1.0';
  const PATIENT_PROFILE_BASE = 'http://example.test/StructureDefinition/bundle-rule-patient';

  const patientProfile = {
    resourceType: 'StructureDefinition',
    id: 'bundle-rule-patient',
    url: PATIENT_PROFILE_BASE,
    version: '0.1.0',
    name: 'BundleRulePatient',
    status: 'active',
    fhirVersion: '4.0.1',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
    derivation: 'constraint',
    differential: {
      element: [
        { id: 'Patient.name', path: 'Patient.name', min: 1 },
      ],
    },
  };

  describe('bundle-validation-rules (Fix #54)', () => {
    const registeredProfiles: string[] = [];

    afterEach(async () => {
      const sdLoader = await recordsValidator.getSdLoader('R4');
      for (const url of registeredProfiles.splice(0)) {
        sdLoader?.evictProfile?.(url, 'R4');
      }
    });

    it('matches type-indexed, wildcard-indexed, and type-wide bundle rules cleanly', () => {
      const entries = [
        { resource: { resourceType: 'Composition', id: 'c1' } },
        { resource: { resourceType: 'Patient', id: 'p0' } },
        { resource: { resourceType: 'Patient', id: 'p1' } },
        { resource: { resourceType: 'Observation', id: 'o0' } },
      ];
      const rules = [
        { rule: 'Patient:0', profile: 'http://example.test/first-patient' },
        { rule: 'Patient:1', profile: 'http://example.test/second-patient' },
        { rule: '*:0', profile: 'http://example.test/entry-zero' },
        { rule: 'Observation', profile: 'http://example.test/all-obs' },
      ];

      expect(resolveBundleEntryRuleProfiles(entries, 0, 'Composition', rules)).toEqual([
        'http://example.test/entry-zero',
      ]);
      expect(resolveBundleEntryRuleProfiles(entries, 1, 'Patient', rules)).toEqual([
        'http://example.test/first-patient',
      ]);
      expect(resolveBundleEntryRuleProfiles(entries, 2, 'Patient', rules)).toEqual([
        'http://example.test/second-patient',
      ]);
      expect(resolveBundleEntryRuleProfiles(entries, 3, 'Observation', rules)).toEqual([
        'http://example.test/all-obs',
      ]);
    });

    it('validates only the targeted bundle entry against the rule profile in validateRequest', async () => {
      const sdLoader = await recordsValidator.getSdLoader('R4');
      sdLoader?.registerExternalProfile?.(patientProfile as never, 'R4');
      registeredProfiles.push(PATIENT_PROFILE_URL, PATIENT_PROFILE_BASE);

      const bundle = {
        resourceType: 'Bundle',
        id: 'b1',
        type: 'collection',
        entry: [
          {
            fullUrl: 'http://example.test/Patient/p1',
            resource: { resourceType: 'Patient', id: 'p1' },
          },
          {
            fullUrl: 'http://example.test/Patient/p2',
            resource: { resourceType: 'Patient', id: 'p2' },
          },
        ],
      };

      const issues = await recordsValidator.validateRequest({
        resource: bundle,
        fhirVersion: 'R4',
        bundleRules: [{ rule: 'Patient:0', profile: PATIENT_PROFILE_URL }],
      });

      const minNameErrors = issues.filter(i =>
        i.severity === 'error'
        && i.path.startsWith('Bundle.entry[')
        && i.message.toLowerCase().includes('name'),
      );
      expect(minNameErrors).toHaveLength(1);
      expect(minNameErrors[0].path).toContain('Bundle.entry[0].resource');
      expect(minNameErrors[0].path).toContain('.name');

      const unmatchedRuleIssues = await recordsValidator.validateRequest({
        resource: bundle,
        fhirVersion: 'R4',
        bundleRules: [{ rule: 'Observation:0', profile: PATIENT_PROFILE_URL }],
      });
      expect(unmatchedRuleIssues.filter(i => i.severity === 'error')).toEqual([]);
    });
  });
});

describe("reference-constraint-ownership", () => {
  describe('reference constraints across public execution paths', () => {
    let validator: RecordsValidator;
    let fixture: Awaited<ReturnType<typeof createIsolatedCoreValidationFixture>>;

    afterAll(async () => { await fixture?.dispose(); });
    const settings = createDefaultValidationSettings('R4');
    settings.packageDownload.autoDownload = false;
    settings.terminologyServers = [];
    settings.terminologyResolution.strategy = 'local-only';
    const aspects = ['structural', 'profile', 'invariant', 'reference'] as const;

    beforeAll(async () => {
      fixture = await createIsolatedCoreValidationFixture();
      validator = fixture.validator;
    }, 30_000);

    async function validate(resource: Record<string, unknown>, batch: boolean): Promise<ValidationIssue[]> {
      if (!batch) {
        const issues = await validator.validate(resource, undefined, 'R4', settings);
        expectOwnCoreProfilesResolved(issues); return issues;
      }
      const results = await validator.validateBatch([resource], { aspects: [...aspects], settings, fhirVersion: 'R4' });
      const result = results.get(resource);
      if (!result || Array.isArray(result)) throw new Error('Missing multi-aspect validation result');
      const issues = result.aspects.flatMap(aspect => aspect.issues);
      expectOwnCoreProfilesResolved(issues); return issues;
    }

    describe.each([false, true])('batch=%s', batch => {
      it('accepts an opaque relative URL on a standalone resource', async () => {
        const issues = await validate({ resourceType: 'Patient',
          managingOrganization: { reference: 'organization-example' },
        }, batch);
        expect(issues.filter(issue => ['error', 'fatal'].includes(issue.severity))).toEqual([]);
      });

      it('still rejects a malformed reference', async () => {
        const issues = await validate({ resourceType: 'Patient',
          managingOrganization: { reference: 'Organization/' },
        }, batch);
        expect(issues).toContainEqual(expect.objectContaining({
          severity: 'error', code: 'reference-invalid-format', path: 'Patient.managingOrganization.reference',
        }));
      });

      it('still reports a missing contained target', async () => {
        const issues = await validate({ resourceType: 'Patient',
          managingOrganization: { reference: '#missing' },
        }, batch);
        expect(issues).toContainEqual(expect.objectContaining({
          severity: 'error', code: 'reference-ref1-invariant',
        }));
      });

      it('requires a resolvable relative reference inside a Bundle', async () => {
        const issues = await validate({ resourceType: 'Bundle', type: 'collection', entry: [{
          fullUrl: 'https://example.org/fhir/Patient/patient-example',
          resource: { resourceType: 'Patient', id: 'patient-example',
            managingOrganization: { reference: 'organization-example' } },
        }] }, batch);
        expect(issues).toContainEqual(expect.objectContaining({
          severity: 'error', code: 'reference-invalid-bundle-relative',
        }));
      });
    });
  });
});

describe("reference-resolved-slice-conformance", () => {
  const canonical = (name: string) => `https://example.test/StructureDefinition/${name}`;
  const coding = (code: string) => ({ system: 'https://example.test/codes', code });
  const definition = (name: string, type: string, elements: ElementDefinition[]): StructureDefinition => ({
    resourceType: 'StructureDefinition', url: canonical(name), name, version: '1.0.0',
    fhirVersion: '4.0.1', type, kind: 'resource', derivation: 'constraint', status: 'active', abstract: false,
    snapshot: { element: elements },
  });
  function targetDefinition(name: string, path = 'code.coding', min = 1): StructureDefinition {
    return definition(name, 'Observation', [
      { id: 'Observation', path: 'Observation' },
      { id: 'Observation.code', path: 'Observation.code', min: 1,
        ...(path === 'code' ? { patternCodeableConcept: { coding: [coding(name)] } } : {}) },
      { id: 'Observation.code.coding', path: 'Observation.code.coding', min: 1, max: '*' },
      { id: 'Observation.code.coding:identity', path: 'Observation.code.coding', sliceName: 'identity',
        min, max: '1', type: [{ code: 'Coding' }], patternCoding: coding(name) },
    ]);
  }
  function reportDefinition(path = 'code.coding', alternatives: string[] = []): StructureDefinition {
    return definition('Report', 'DiagnosticReport', [
      { id: 'DiagnosticReport', path: 'DiagnosticReport' },
      { id: 'DiagnosticReport.result', path: 'DiagnosticReport.result', type: [{ code: 'Reference',
        targetProfile: ['http://hl7.org/fhir/StructureDefinition/Observation'] }],
        slicing: { discriminator: [{ type: 'value', path: `resolve().${path}` }], rules: 'open' } },
      ...['A', 'B'].map(name => ({ id: `DiagnosticReport.result:${name}`, path: 'DiagnosticReport.result',
        sliceName: name, min: 0, max: '*', type: [{ code: 'Reference',
          targetProfile: [`${canonical(name)}|1.0.0`, ...(name === 'A' ? alternatives : [])] }] })),
    ]);
  }
  type Target = { resourceType: string; id: string; code: { coding: ReturnType<typeof coding>[] } };
  const target = (name: string, id = name): Target => ({ resourceType: 'Observation', id, code: { coding: [coding(name)] } });
  const report = (ids: string[]) => ({ resourceType: 'DiagnosticReport', result: ids.map(id => ({ reference: `urn:uuid:${id}` })) });
  type Loader = (url: string, source: ProfileReferenceSource) => Promise<StructureDefinition | null>;
  function fixture(path = 'code.coding') {
    const definitions = new Map(['A', 'B'].map(name => [`${canonical(name)}|1.0.0`, targetDefinition(name, path)]));
    const load: Loader = async url => definitions.get(url) ?? null;
    return { profile: reportDefinition(path), definitions, load };
  }
  async function validate(profile: StructureDefinition, resource: ReturnType<typeof report>,
    targets: Map<string, Target>, load: Loader, verdict: boolean | undefined | ProfileConformanceCheck = false) {
    const incomplete: ValidationIssue[] = [];
    const conformsTo = vi.fn(async (_target: Record<string, unknown>, _profile: string,
      _source?: ProfileReferenceSource) => typeof verdict === 'function' ? verdict(_target, _profile, _source) : verdict);
    const issues = await validateReferenceTargetProfileConformance({ resource, structureDef: profile,
      referenceTargetValidator: new ReferenceTargetValidator(), resolveReference: reference => targets.get(reference) ?? null,
      conformsTo, loadReferenceTargetDefinition: load, onIncomplete: issue => incomplete.push(issue) });
    return { issues, incomplete, conformsTo };
  }
  const targetsFor = (...resources: Target[]) => new Map(resources.map(resource => [`urn:uuid:${resource.id}`, resource]));

  describe('Resolved reference slices and their own target definitions', () => {
    it.each(['code', 'code.coding'])('checks every occurrence against only its selected %s slice', async path => {
      const { profile, load } = fixture(path);
      const resource = report(['one', 'two', 'three']);
      const targets = targetsFor(target('A', 'one'), target('B', 'two'), target('A', 'three'));
      const before = JSON.stringify({ profile, resource });
      const failed = await validate(profile, resource, targets, load);
      expect(failed.issues.map(issue => [issue.code, issue.path]).sort()).toEqual([
        ['reference-target-profile-noncompliant', 'DiagnosticReport.result[0]'],
        ['reference-target-profile-noncompliant', 'DiagnosticReport.result[1]'],
        ['reference-target-profile-noncompliant', 'DiagnosticReport.result[2]'],
      ]);
      expect(failed.conformsTo.mock.calls.map(call => [call[0].id, call[1]]).sort()).toEqual([
        ['one', `${canonical('A')}|1.0.0`], ['three', `${canonical('A')}|1.0.0`], ['two', `${canonical('B')}|1.0.0`],
      ]);
      expect(failed.incomplete).toEqual([]);
      expect((await validate(profile, resource, targets, load, true)).issues).toEqual([]);
      expect(JSON.stringify({ profile, resource })).toBe(before);
    });

    it('keeps a proved rejection beside an unresolved occurrence', async () => {
      const { profile, load } = fixture();
      const result = await validate(profile, report(['A', 'absent']), targetsFor(target('A')), load);
      expect(result.issues.map(issue => issue.path)).toEqual(['DiagnosticReport.result[0]']);
      expect(result.incomplete).toEqual([expect.objectContaining({ path: 'DiagnosticReport.result[1]',
        severity: 'information', details: expect.objectContaining({ validationComplete: false }) })]);
    });

    it('keeps code object assertions separate from required Coding identities', async () => {
      const { profile, definitions, load } = fixture();
      for (const name of ['A', 'B']) definitions.get(`${canonical(name)}|1.0.0`)!.snapshot!.element[1]
        .patternCodeableConcept = { text: name };
      const codingResult = await validate(profile, report(['A']), targetsFor(target('A')), load);
      expect(codingResult.issues).toHaveLength(1);
      const conceptResult = await validate(reportDefinition('code'), report(['A']), targetsFor(target('A')), load);
      expect(conceptResult.issues).toEqual([]);
      expect(conceptResult.incomplete).toEqual([]);
    });

    it('requires every mandatory Coding assertion used to identify the target', async () => {
      const { profile, definitions, load } = fixture();
      definitions.get(`${canonical('A')}|1.0.0`)!.snapshot!.element.push({
        id: 'Observation.code.coding:second', path: 'Observation.code.coding', sliceName: 'second',
        min: 1, max: '1', type: [{ code: 'Coding' }], patternCoding: coding('second'),
      });
      expect((await validate(profile, report(['A']), targetsFor(target('A')), load)).issues).toEqual([]);
      const complete = target('A'); complete.code.coding.push(coding('second'));
      expect((await validate(profile, report(['A']), targetsFor(complete), load)).issues).toHaveLength(1);
    });

    it.each([true, false, undefined])('retains OR target profile alternatives after selection (%s)', async verdict => {
      const { definitions, load } = fixture();
      const alternative = targetDefinition('Alternative');
      alternative.snapshot!.element[3].patternCoding = coding('A');
      definitions.set(`${canonical('Alternative')}|1.0.0`, alternative);
      const profile = reportDefinition('code.coding', [`${canonical('Alternative')}|1.0.0`]);
      const result = await validate(profile, report(['A']), targetsFor(target('A')), load,
        async (_resource, url) => url === `${canonical('Alternative')}|1.0.0` ? false : verdict);
      expect(result.issues).toHaveLength(verdict === false ? 1 : 0);
      expect(result.conformsTo.mock.calls.map(call => call[1]).sort()).toEqual([
        `${canonical('A')}|1.0.0`, `${canonical('Alternative')}|1.0.0`,
      ].sort());
    });

    it.each([
      'optional', 'optional-code', 'missing-pattern', 'missing-snapshot', 'wrong-version', 'duplicate-identity', 'wrong-canonical',
    ])('keeps %s target metadata undecided', async scenario => {
        const { profile, definitions, load } = fixture();
        const own = definitions.get(`${canonical('A')}|1.0.0`)!;
        if (scenario === 'optional') own.snapshot!.element[3].min = 0;
        if (scenario === 'optional-code') own.snapshot!.element[1].min = 0;
        if (scenario === 'missing-pattern') delete own.snapshot!.element[3].patternCoding;
        if (scenario === 'missing-snapshot') { own.differential = own.snapshot; delete own.snapshot; }
        if (scenario === 'wrong-version') own.version = '2.0.0';
        if (scenario === 'wrong-canonical') own.url = canonical('Foreign');
        if (scenario === 'duplicate-identity') own.snapshot!.element.push({ ...own.snapshot!.element[3] });
        const result = await validate(profile, report(['A']), targetsFor(target('A')), load);
        expect(result.issues).toEqual([]);
        expect(result.conformsTo).not.toHaveBeenCalled();
        expect(result.incomplete).toHaveLength(1);
      });

    it('retains a known match with unknown sibling evidence and leaves ambiguous matches undecided', async () => {
      const { profile, definitions, load } = fixture();
      definitions.delete(`${canonical('B')}|1.0.0`);
      const unknown = await validate(profile, report(['A']), targetsFor(target('A')), load);
      expect(unknown.issues.map(issue => issue.path)).toEqual(['DiagnosticReport.result[0]']);
      expect(unknown.incomplete).toHaveLength(1);
      definitions.set(`${canonical('B')}|1.0.0`, targetDefinition('B'));
      const both = target('A'); both.code.coding.push(coding('B'));
      const ambiguous = await validate(profile, report(['A']), targetsFor(both), load);
      expect(ambiguous.issues).toEqual([]);
      expect(ambiguous.conformsTo).not.toHaveBeenCalled();
      expect(ambiguous.incomplete).toHaveLength(1);
    });

    it('does not choose an unknown targetProfile alternative, even beside a known discriminator', async () => {
      const { definitions, load } = fixture();
      const profile = reportDefinition('code.coding', [`${canonical('Unavailable')}|1.0.0`]);
      expect(definitions.has(`${canonical('A')}|1.0.0`)).toBe(true);
      const result = await validate(profile, report(['A']), targetsFor(target('A')), load);
      expect(result.issues).toEqual([]);
      expect(result.incomplete).toHaveLength(1);
    });

    it('retains unsliced target obligations when slice selection is unavailable', async () => {
      const { profile } = fixture();
      profile.snapshot!.element[1].type = [{ code: 'Reference', targetProfile: [canonical('AllResults')] }];
      const result = await validate(profile, report(['A']), targetsFor(target('A')), async () => null);
      expect(result.issues.map(issue => issue.path)).toEqual(['DiagnosticReport.result[0]']);
      expect(result.conformsTo.mock.calls.map(call => call[1])).toEqual([canonical('AllResults')]);
      expect(result.incomplete).toHaveLength(1);
    });

    it.each(['duplicate-base', 'duplicate-slice'])('keeps %s selected owner identities undecided', async scenario => {
      const { profile, load } = fixture();
      const index = scenario === 'duplicate-base' ? 1 : 2;
      profile.snapshot!.element.push({ ...profile.snapshot!.element[index] });
      const result = await validate(profile, report(['A']), targetsFor(target('A')), load);
      expect(result.issues).toEqual([]);
      expect(result.conformsTo).not.toHaveBeenCalled();
      expect(result.incomplete.length).toBeGreaterThan(0);
    });

    it('does not carry occurrence selection into the next validation pass', async () => {
      const { profile, load } = fixture();
      const resource = report(['same']);
      const first = await validate(profile, resource, targetsFor(target('A', 'same')), load);
      const second = await validate(profile, resource, targetsFor(target('B', 'same')), load);
      expect(first.conformsTo.mock.calls[0][1]).toBe(`${canonical('A')}|1.0.0`);
      expect(second.conformsTo.mock.calls[0][1]).toBe(`${canonical('B')}|1.0.0`);
    });

    it('uses the issued snapshot declaration owner for loading and conformance', async () => {
      const { profile, load } = fixture();
      const inherited = definition('BaseReport', 'DiagnosticReport', []);
      recordProfilePackageProvenance(inherited, 'example.base#3.0.0');
      recordProfilePackageProvenance(profile, 'example.child#4.0.0');
      recordSnapshotTypeSources([profile.snapshot!.element[2]], inherited);
      const owners: Array<ProfileReferenceSource> = [];
      const result = await validate(profile, report(['A']), targetsFor(target('A')), async (url, source) => {
        if (url === `${canonical('A')}|1.0.0`) owners.push(source);
        return load(url, source);
      });
      expect(result.issues).toHaveLength(1);
      expect(owners).toEqual([expect.objectContaining({ url: inherited.url, version: inherited.version })]);
      expect(lookupProfilePackageProvenance(owners[0])).toEqual({ name: 'example.base', version: '3.0.0' });
      expect(result.conformsTo.mock.calls[0][2]).toBe(owners[0]);
      const unavailable = await validate(profile, report(['A']), targetsFor(target('A')), async (url, source) =>
        lookupProfilePackageProvenance(source)?.name === 'example.base' ? null : load(url, source));
      expect(unavailable.issues).toEqual([]);
      expect(unavailable.incomplete).toHaveLength(1);
    });

    it('propagates a proved report failure to its parent Reference while retaining report uncertainty', async () => {
      const { profile, load } = fixture();
      const nested = await validate(profile, report(['A', 'missing']), targetsFor(target('A')), load);
      const parent = definition('Procedure', 'Procedure', [{ id: 'Procedure.report', path: 'Procedure.report',
        type: [{ code: 'Reference', targetProfile: [`${profile.url}|1.0.0`] }] }]);
      const incomplete: ValidationIssue[] = [];
      const check = createProfileConformanceCheck({ fhirVersion: 'R4', recursionDepth: 0, referencingProfile: parent,
        sdLoader: { loadReferencedProfile: async () => profile } as never,
        validateOne: (async () => ({ aspects: [{ aspect: 'reference', isValid: false,
          issues: [...nested.issues, ...nested.incomplete] }] })) as never,
        onIncomplete: issue => incomplete.push(issue) });
      const issues = await validateReferenceTargetProfileConformance({ resource: {
        resourceType: 'Procedure', report: [{ reference: 'urn:uuid:report' }] }, structureDef: parent,
        referenceTargetValidator: new ReferenceTargetValidator(), resolveReference: () => report(['A', 'missing']),
        conformsTo: check });
      expect(issues.map(issue => [issue.code, issue.path])).toEqual([
        ['reference-target-profile-noncompliant', 'Procedure.report[0]'],
      ]);
      expect(incomplete).toEqual([expect.objectContaining({ code: 'profile-conformance-incomplete' })]);
    });
  });
});

describe("reference-target-context-parity", () => {
  const reportCanonical = 'https://example.test/StructureDefinition/target-context-report';
  const targetCanonical = 'https://example.test/StructureDefinition/target-context-result';
  const coreCanonical = (type: string) => `http://hl7.org/fhir/StructureDefinition/${type}`;
  function definition(type: string, url: string, elements: ElementDefinition[]): StructureDefinition {
    return { resourceType: 'StructureDefinition', url, name: type, status: 'active', kind: 'resource',
      abstract: false, type, version: '4.0.1', fhirVersion: '4.0.1',
      snapshot: { element: [{ id: type, path: type, min: 0, max: '*' }, ...elements] } };
  }

  const status = (type: string): ElementDefinition => ({
    id: `${type}.status`, path: `${type}.status`, min: 0, max: '1', type: [{ code: 'code' }],
  });
  const result: ElementDefinition = {
    id: 'DiagnosticReport.result', path: 'DiagnosticReport.result', min: 0, max: '*',
    type: [{ code: 'Reference' }],
  };
  const core = [
    definition('DiagnosticReport', coreCanonical('DiagnosticReport'), [status('DiagnosticReport'), result]),
    definition('Observation', coreCanonical('Observation'), [status('Observation')]),
  ];
  const reportProfile = definition('DiagnosticReport', reportCanonical, [status('DiagnosticReport'),
    { ...result, slicing: { discriminator: [{ type: 'profile', path: 'resolve()' }], rules: 'open' } },
    { ...result, id: 'DiagnosticReport.result:selected', sliceName: 'selected', min: 1,
      type: [{ code: 'Reference', targetProfile: [targetCanonical] }] },
  ]);
  const targetProfile = definition('Observation', targetCanonical, [
    { ...status('Observation'), min: 1, fixedCode: 'final' },
  ]);

  let directory: string | undefined;
  let validator: RecordsValidator;
  beforeAll(async () => {
    directory = await createIsolatedConstraintStore(core);
    validator = new RecordsValidator({ packageCachePath: directory, bundledProfilesPath: directory,
      terminologyPackageDirectories: [], autoDownload: false, prewarmProfileSource: false });
    await validator.waitForInitialization();
    await expectIsolatedConstraintProfilesLoaded(validator, core);
    expect(validator.getSdLoader().registerExternalProfile(reportProfile, 'R4')).toBe(true);
    expect(validator.getSdLoader().registerExternalProfile(targetProfile, 'R4')).toBe(true);
    setProfileSource({ resolveProfile: async (canonical, version, _settings, scope) => {
      expect(version).toBeUndefined();
      expect(scope).toMatchObject({ organizationId: 7, serverId: 11, fhirVersion: 'R4' });
      return [...core, reportProfile, targetProfile].find(profile => profile.url === canonical.split('|')[0]) ?? null;
    } });
  }, 60_000);
  afterAll(async () => { setProfileSource({}); await removeIsolatedConstraintStore(directory); });

  function settings(validateTargetProfiles?: boolean) {
    const configured = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
    configured.profileSources = { simplifier: false, packageRegistry: false };
    configured.packageDownload = { ...configured.packageDownload, autoDownload: false };
    configured.terminologyServers = [];
    configured.imposedProfiles = { enabled: false, policies: [] };
    configured.recursiveReferenceValidation = { ...configured.recursiveReferenceValidation,
      enabled: true, validateExternal: false, ...(validateTargetProfiles === undefined ? {} : { validateTargetProfiles }) };
    return configured;
  }
  function fixture(label: string, targetStatus: string | null) {
    const id = `result-${label}`;
    return {
      report: { resourceType: 'DiagnosticReport', id: `report-${label}`, status: 'final',
        meta: { profile: [reportCanonical] }, result: [{ reference: `Observation/${id}` }] },
      target: targetStatus === null ? null : { resourceType: 'Observation', id, status: targetStatus,
        meta: { profile: [targetCanonical] } },
    };
  }
  const signature = (issues: ValidationIssue[]) => issues.map(issue => JSON.stringify({
    code: issue.code, path: issue.path, severity: issue.severity,
    incomplete: issue.details?.validationComplete === false,
  })).sort();

  describe('same-basis target-dependent slicing in direct and batch validation', () => {
    it.each(['final', 'preliminary', null])('matches fetched and host-resolved target evidence for %s', async targetStatus => {
      const { report, target } = fixture(targetStatus ?? 'missing', targetStatus);
      const getResource = vi.fn(async () => target);
      const options = { aspects: ['profile'], fhirVersion: 'R4' as const, settings: settings(true),
        fhirClient: { getResource }, organizationId: 7, serverId: 11 };
      const direct = await validator.validateAspects(report, options);
      const fetchedBatch = (await validator.validateBatch([report], { ...options, maxConcurrency: 1 })).get(report)!;
      getResource.mockClear();
      const hostBatch = (await validator.validateBatch([report], { ...options, maxConcurrency: 1,
        referenceResolver: reference => reference === report.result[0].reference ? target : null })).get(report)!;
      const directIssues = direct.aspects.flatMap(aspect => aspect.issues);
      expect(directIssues.some(issue => issue.code === 'profile-not-resolved')).toBe(false);
      for (const actual of [fetchedBatch, hostBatch]) {
        expect(signature(actual.aspects.flatMap(aspect => aspect.issues))).toEqual(signature(directIssues));
        expect(actual.isValid).toBe(direct.isValid);
      }
      if (target) expect(getResource).not.toHaveBeenCalled();
      expect(directIssues.some(issue => issue.code === 'profile-slice-min-cardinality')).toBe(targetStatus === 'preliminary');
      expect(directIssues.some(issue => issue.code === 'profile-slice-validation-incomplete')).toBe(targetStatus === null);
      expect(directIssues.some(issue => issue.code === 'profile-slice-open-unmatched')).toBe(targetStatus === 'preliminary');
    });

    it.each([undefined, false])('does not fetch targets without explicit opt-in (%s)', async optIn => {
      const { report, target } = fixture(`not-enabled-${String(optIn)}`, 'final');
      const getResource = vi.fn(async () => target);
      const options = { aspects: ['profile'], fhirVersion: 'R4' as const, settings: settings(optIn),
        fhirClient: { getResource }, organizationId: 7, serverId: 11 };
      const direct = await validator.validateAspects(report, options);
      const batch = (await validator.validateBatch([report], { ...options, maxConcurrency: 1 })).get(report)!;
      expect(getResource).not.toHaveBeenCalled();
      const issues = direct.aspects.flatMap(aspect => aspect.issues);
      expect(signature(batch.aspects.flatMap(aspect => aspect.issues))).toEqual(signature(issues));
      expect(issues).toContainEqual(expect.objectContaining({ code: 'profile-slice-validation-incomplete',
        details: expect.objectContaining({ validationComplete: false }) }));
      expect(issues.some(issue => issue.code === 'profile-slice-open-unmatched')).toBe(false);
    });
  });
});
