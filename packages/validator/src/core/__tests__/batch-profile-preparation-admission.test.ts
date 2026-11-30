import { describe, expect, it } from 'vitest';
import { shouldPrepareProfileBatch } from '../batch-resource-planning.js';

const patient = { resourceType: 'Patient', id: 'synthetic' };
const baseProfile = 'http://hl7.org/fhir/StructureDefinition/Patient';
const profile = 'https://example.test/StructureDefinition/Patient';

describe('profile preparation admission', () => {
  it('keeps plain and explicitly selected versioned base profiles on the live path', () => {
    expect(shouldPrepareProfileBatch([patient])).toBe(false);
    expect(shouldPrepareProfileBatch([patient], { profileUrl: `${baseProfile}|4.0.1` })).toBe(false);
    expect(shouldPrepareProfileBatch([{ ...patient, meta: { profile: [baseProfile] } }])).toBe(false);
  });
  it('admits every declared profile, explicit selection and effective application', () => {
    expect(shouldPrepareProfileBatch([{ ...patient, meta: { profile: [baseProfile, profile] } }])).toBe(true);
    expect(shouldPrepareProfileBatch([patient], { profileUrl: profile })).toBe(true);
    expect(shouldPrepareProfileBatch([patient], { profileApplications: [[{ profileUrl: profile }]] })).toBe(true);
  });
  it('admits inferred core constraints beyond the base resource definition', () => {
    expect(shouldPrepareProfileBatch([{ resourceType: 'Observation',
      code: { coding: [{ system: 'http://loinc.org', code: '8867-4' }] } }])).toBe(true);
  });
  it('finds profile work inside Bundle entries and contained resources', () => {
    const nested = { ...patient, meta: { profile: [profile] } };
    expect(shouldPrepareProfileBatch([{ resourceType: 'Bundle', entry: [{ resource: nested }] }])).toBe(true);
    expect(shouldPrepareProfileBatch([{ ...patient, contained: [nested] }])).toBe(true);
  });
  it('does not traverse unrelated clinical objects and terminates on repeated resources', () => {
    const bundle: { resourceType: string; entry: Array<{ resource: unknown }> } = { resourceType: 'Bundle', entry: [] };
    bundle.entry.push({ resource: bundle });
    expect(shouldPrepareProfileBatch([bundle, { ...patient, unrelated: { meta: { profile: [profile] } } }])).toBe(false);
  });
});
