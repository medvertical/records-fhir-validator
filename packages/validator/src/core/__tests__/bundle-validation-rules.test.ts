import { afterEach, describe, expect, it } from 'vitest';
import { recordsValidator } from '../../validator-singleton.js';
import { resolveBundleEntryRuleProfiles } from '../bundle-validation-rules.js';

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
