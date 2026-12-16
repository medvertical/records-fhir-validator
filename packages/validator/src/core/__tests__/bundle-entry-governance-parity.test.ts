/**
 * Regression test: single-resource validate() must match validateBatch() when
 * validationPackPolicy or advisorRules suppress structural-example-url inside
 * Bundle entries or referenced target profiles.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_ENGINE_VALIDATION_SETTINGS_R4, type ValidationIssue } from '@records-fhir/validation-types';
import { RecordsValidator } from '../validator-engine.js';
import type { StructureDefinition } from '../structure-definition-types.js';
import type { MultiAspectValidateResult } from '../multi-aspect-types.js';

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
