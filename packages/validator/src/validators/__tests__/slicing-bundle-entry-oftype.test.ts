/**
 * Bundle.entry slicing with `resource.ofType(<ResourceType>).<field>` discriminators
 * and wildcard `Resource`-typed leaf slices (CGM data submission bundle pattern).
 */

import { describe, expect, it } from 'vitest';
import { SlicingValidator } from '../slicing-validator';
import { createBundleEntryDiscriminatedProfileResolver } from '../../core/bundle-entry-slice-definitions';
import type { StructureDefinition } from '../../core/structure-definition-types';

const SUMMARY_PROFILE = 'http://example.org/fhir/StructureDefinition/cgm-summary';
const READING_PROFILE = 'http://example.org/fhir/StructureDefinition/cgm-reading';
const REPORT_PROFILE = 'http://example.org/fhir/StructureDefinition/cgm-report';
const CGM_SYSTEM = 'http://hl7.org/fhir/uv/cgm/CodeSystem/cgm-summary-codes-temporary';

const summaryProfile: StructureDefinition = {
  resourceType: 'StructureDefinition',
  url: SUMMARY_PROFILE,
  name: 'CgmSummary',
  type: 'Observation',
  status: 'active',
  kind: 'resource',
  abstract: false,
  snapshot: {
    element: [
      { id: 'Observation', path: 'Observation' },
      {
        id: 'Observation.code',
        path: 'Observation.code',
        min: 1,
        patternCodeableConcept: { coding: [{ system: CGM_SYSTEM, code: 'cgm-summary' }] },
      },
    ],
  },
};

const readingProfile: StructureDefinition = {
  resourceType: 'StructureDefinition',
  url: READING_PROFILE,
  name: 'CgmReading',
  type: 'Observation',
  status: 'active',
  kind: 'resource',
  abstract: false,
  snapshot: {
    element: [
      { id: 'Observation', path: 'Observation' },
      {
        id: 'Observation.code',
        path: 'Observation.code',
        min: 1,
        patternCodeableConcept: { coding: [{ system: 'http://loinc.org', code: '99504-3' }] },
      },
    ],
  },
};

const reportProfile: StructureDefinition = {
  resourceType: 'StructureDefinition',
  url: REPORT_PROFILE,
  name: 'CgmReport',
  type: 'DiagnosticReport',
  status: 'active',
  kind: 'resource',
  abstract: false,
  snapshot: {
    element: [
      { id: 'DiagnosticReport', path: 'DiagnosticReport' },
      {
        id: 'DiagnosticReport.code',
        path: 'DiagnosticReport.code',
        min: 1,
        patternCodeableConcept: { coding: [{ system: CGM_SYSTEM, code: 'cgm-summary' }] },
      },
    ],
  },
};

const bundleProfile: StructureDefinition = {
  resourceType: 'StructureDefinition',
  url: 'http://example.org/fhir/StructureDefinition/cgm-bundle',
  name: 'CgmBundle',
  type: 'Bundle',
  status: 'active',
  kind: 'resource',
  abstract: false,
  snapshot: {
    element: [
      {
        id: 'Bundle.entry',
        path: 'Bundle.entry',
        min: 1,
        max: '*',
        slicing: {
          discriminator: [
            { type: 'type', path: 'resource' },
            { type: 'value', path: 'resource.ofType(Observation).code' },
          ],
          rules: 'open',
        },
      },
      { id: 'Bundle.entry:observation', path: 'Bundle.entry', sliceName: 'observation', min: 0, max: '*' },
      { id: 'Bundle.entry:observation.resource', path: 'Bundle.entry.resource', type: [{ code: 'Resource' }] },
      { id: 'Bundle.entry:observation/cgmSummary', path: 'Bundle.entry', sliceName: 'observation/cgmSummary', min: 0, max: '*' },
      { id: 'Bundle.entry:observation/cgmSummary.resource', path: 'Bundle.entry.resource', type: [{ code: 'Observation', profile: [SUMMARY_PROFILE] }] },
      { id: 'Bundle.entry:observation/device', path: 'Bundle.entry', sliceName: 'observation/device', min: 0, max: '*' },
      { id: 'Bundle.entry:observation/device.resource', path: 'Bundle.entry.resource', type: [{ code: 'Resource' }] },
      { id: 'Bundle.entry:observation/reading', path: 'Bundle.entry', sliceName: 'observation/reading', min: 0, max: '*' },
      { id: 'Bundle.entry:observation/reading.resource', path: 'Bundle.entry.resource', type: [{ code: 'Observation', profile: [READING_PROFILE] }] },
      { id: 'Bundle.entry:diagnosticReport', path: 'Bundle.entry', sliceName: 'diagnosticReport', min: 0, max: '*' },
      { id: 'Bundle.entry:diagnosticReport.resource', path: 'Bundle.entry.resource', type: [{ code: 'DiagnosticReport', profile: [REPORT_PROFILE] }] },
    ],
  },
};

const profiles = new Map<string, StructureDefinition>([
  [SUMMARY_PROFILE, summaryProfile],
  [READING_PROFILE, readingProfile],
  [REPORT_PROFILE, reportProfile],
]);

const resolveProfile = async (url: string) => profiles.get(url) ?? null;

describe('Bundle.entry resource.ofType() discriminators and wildcard Resource ambiguity', () => {
  it('flags ambiguous matches between wildcard Resource leaf slices and specific Observation/DiagnosticReport slices', async () => {
    const validator = new SlicingValidator();
    validator.setTypeProfileResolver(resolveProfile);

    const entries = [
      { resource: { resourceType: 'DiagnosticReport', code: { coding: [{ system: CGM_SYSTEM, code: 'cgm-summary' }] } } },
      { resource: { resourceType: 'Observation', code: { coding: [{ system: CGM_SYSTEM, code: 'cgm-summary' }] } } },
      { resource: { resourceType: 'Observation', code: { coding: [{ system: 'http://loinc.org', code: '97507-8' }] } } },
      { resource: { resourceType: 'Observation', code: { coding: [{ system: 'http://loinc.org', code: '99504-3' }] } } },
    ];

    const issues = await validator.validateSlicing(entries, 'Bundle.entry', bundleProfile, null, 'Bundle.entry', 'R4');
    const ambiguous = issues.filter(i => i.code === 'profile-slice-ambiguous-match');
    expect(ambiguous.map(i => ({ path: i.path, msg: i.message }))).toEqual([
      { path: 'Bundle.entry[0]', msg: 'Element matches more than one slice - observation/device, diagnosticReport' },
      { path: 'Bundle.entry[1]', msg: 'Element matches more than one slice - observation/cgmSummary, observation/device' },
      { path: 'Bundle.entry[3]', msg: 'Element matches more than one slice - observation/device, observation/reading' },
    ]);
  });

  it('resolves the matched profiled leaf slice for Bundle.entry resources with value discriminators', async () => {
    const resolve = await createBundleEntryDiscriminatedProfileResolver(bundleProfile, resolveProfile);
    expect(resolve).toBeDefined();

    expect(resolve!(
      { resource: { resourceType: 'Observation', code: { coding: [{ system: CGM_SYSTEM, code: 'cgm-summary' }] } } },
      'Observation',
    )).toBe(SUMMARY_PROFILE);
    expect(resolve!(
      { resource: { resourceType: 'Observation', code: { coding: [{ system: 'http://loinc.org', code: '99504-3' }] } } },
      'Observation',
    )).toBe(READING_PROFILE);
    expect(resolve!(
      { resource: { resourceType: 'Observation', code: { coding: [{ system: 'http://loinc.org', code: '97507-8' }] } } },
      'Observation',
    )).toBeUndefined();
  });
});
