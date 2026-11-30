import { describe, expect, it } from 'vitest';
import { SlicingValidator } from '../slicing-validator.js';
import type { StructureDefinition } from '../../core/structure-definition-types.js';
import { ProfileSlicingValidation } from '../../core/executors/profile-slicing-validation.js';

function profile(unresolved = false): StructureDefinition {
  return {
    resourceType: 'StructureDefinition', url: 'https://example.test/invalid-slice', version: '1',
    name: 'InvalidSlice', status: 'active', kind: 'resource', abstract: false, type: 'Patient',
    snapshot: { element: [
      { id: 'Patient', path: 'Patient', min: 0, max: '*' },
      { id: 'Patient.identifier', path: 'Patient.identifier', min: 0, max: '*',
        slicing: { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'open' } },
      { id: 'Patient.identifier:broken', path: 'Patient.identifier', sliceName: 'broken', min: 3, max: '1',
        ...(unresolved ? { type: [{ code: 'Identifier', profile: ['https://example.test/missing'] }] }
          : { patternIdentifier: { system: 'https://example.test/broken' } }) },
      { id: 'Patient.identifier:required', path: 'Patient.identifier', sliceName: 'required', min: 1, max: '1',
        ...(unresolved ? { type: [{ code: 'Identifier', profile: ['https://example.test/missing'] }] }
          : { patternIdentifier: { system: 'https://example.test/required' } }) },
    ] },
  };
}

describe('inconsistent slice cardinality', () => {
  it('exposes a contradictory orphan slice even when its missing slicing declaration prevents instance traversal', async () => {
    const selected = profile();
    delete selected.snapshot!.element[1].slicing;
    const issues = await new ProfileSlicingValidation(new SlicingValidator()).validate({
      resource: { resourceType: 'Patient' }, structureDef: selected, extensionIssues: [],
      getValueAtPath: () => undefined, fhirVersion: 'R4',
    });
    expect(issues).toEqual([expect.objectContaining({ code: 'profile-slice-validation-error',
      details: expect.objectContaining({ reason: 'inconsistent-slice-cardinality', checkOutcome: 'unverified' }) })]);
  });

  it.each([0, 1, 3])('reports the profile defect without asserting a data cardinality error for %i occurrences', async count => {
    const elements = Array.from({ length: count }, () => ({ system: 'https://example.test/broken', value: 'control' }));
    const source = { resourceType: 'Patient', identifier: elements };
    const issues = await new SlicingValidator().validateSlicing(elements, 'Patient.identifier', profile(),
      undefined, 'Patient.identifier', 'R4', source);
    expect(issues).toContainEqual(expect.objectContaining({
      code: 'profile-slice-validation-error', severity: 'information', profile: 'https://example.test/invalid-slice|1',
      details: expect.objectContaining({ reason: 'inconsistent-slice-cardinality', checkOutcome: 'unverified', sliceName: 'broken' }),
    }));
    expect(issues.filter(issue => issue.code === 'profile-slice-min-cardinality' || issue.code === 'profile-slice-max-cardinality'))
      .toEqual([expect.objectContaining({ code: 'profile-slice-min-cardinality', details: expect.objectContaining({ sliceName: 'required' }) })]);
  });

  it.each([0, 1])('retains the profile defect with unresolved discriminators and %i occurrences', async count => {
    const elements = Array.from({ length: count }, () => ({ system: 'https://example.test/control' }));
    const issues = await new SlicingValidator().validateSlicing(elements, 'Patient.identifier', profile(true),
      undefined, 'Patient.identifier', 'R4', { resourceType: 'Patient', identifier: elements });
    expect(issues).toContainEqual(expect.objectContaining({ code: 'profile-slice-validation-error',
      details: expect.objectContaining({ reason: 'inconsistent-slice-cardinality', sliceName: 'broken' }) }));
    expect(issues.some(issue => issue.code === 'profile-slice-min-cardinality' && issue.details?.sliceName === 'broken')).toBe(false);
  });

  it.each(['1', '*'])('preserves a valid minimum with maximum %s', async max => {
    const valid = profile();
    Object.assign(valid.snapshot!.element[2], { min: 1, max });
    const issues = await new SlicingValidator().validateSlicing([], 'Patient.identifier', valid);
    expect(issues.some(issue => issue.details?.reason === 'inconsistent-slice-cardinality')).toBe(false);
    expect(issues).toContainEqual(expect.objectContaining({ code: 'profile-slice-min-cardinality',
      details: expect.objectContaining({ sliceName: 'broken' }) }));
  });
});
