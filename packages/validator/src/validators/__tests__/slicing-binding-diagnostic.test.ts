import { describe, expect, it } from 'vitest';
import { SlicingValidator } from '../slicing-validator.js';
import { assessSlicingVerifiability } from '../slicing-verifiability.js';
import type { SliceDefinition } from '../slice-types.js';
import { testStructureDefinition } from './slicing-test-builders.js';

const valueSet = 'https://example.test/ValueSet/report-codes|1';
const elementPath = 'DiagnosticReport.code.coding';
const profile = testStructureDefinition({ type: 'DiagnosticReport', snapshot: { element: [
  { id: elementPath, path: elementPath, slicing: { discriminator: [{ type: 'value', path: '$this' }], rules: 'closed' } },
  { id: `${elementPath}:procedure`, path: elementPath, sliceName: 'procedure', min: 1, max: '1',
    binding: { strength: 'required', valueSet } },
] } });
const coding = { system: 'https://example.test/CodeSystem/procedures', code: 'known' };

describe('Slicing diagnostics distinguish unresolved bindings from missing metadata', () => {
  it.each(['null', 'empty', 'failure'] as const)('names the declared ValueSet when its lookup returns %s', async kind => {
    const before = structuredClone(profile);
    const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => {
      if (kind === 'failure') throw new Error('Synthetic source failure');
      return kind === 'null' ? null : [];
    } } });
    const issues = await validator.validateSlicing([coding], elementPath, profile);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ code: 'profile-slice-validation-incomplete', severity: 'information',
      details: { reason: 'unresolved-discriminator-binding', validationComplete: false,
        unresolvedDiscriminators: ['value:$this'], unresolvedValueSets: [valueSet] } });
    expect(issues[0].message).toContain('ValueSet membership');
    expect(issues[0].message).not.toContain('inherited');
    expect(profile).toEqual(before);
  });

  it('recovers when the declared binding is available and still reports genuine nonmembers', async () => {
    let available = false;
    const validator = new SlicingValidator({ valueSetLoader: {
      loadValueSet: async () => available ? [`${coding.system}|${coding.code}`] : null,
    } });
    expect((await validator.validateSlicing([coding], elementPath, profile))[0].details)
      .toMatchObject({ reason: 'unresolved-discriminator-binding', validationComplete: false });
    available = true;
    expect(await validator.validateSlicing([coding], elementPath, profile)).toEqual([]);
    const rejected = await validator.validateSlicing([{ ...coding, code: 'outside' }], elementPath, profile);
    expect(rejected.some(issue => issue.code === 'profile-slice-closed-unmatched')).toBe(true);
    expect(rejected.some(issue => issue.code === 'profile-slice-validation-incomplete')).toBe(false);
  });

  it('identifies unresolved child bindings only on the discriminator path', () => {
    const slice: SliceDefinition = { sliceName: 'bound', path: 'Observation.component', min: 0, max: '*',
      childBindingValueSets: new Map([['code', valueSet], ['unrelated', 'https://example.test/unrelated']]) };
    const assessment = assessSlicingVerifiability({ elementPath: slice.path, slices: [slice],
      slicing: { rules: 'open', discriminator: [{ type: 'value', path: '$this.code' }] } });
    expect(assessment.blockingIssues[0].details).toMatchObject({ reason: 'unresolved-discriminator-binding',
      unresolvedValueSets: [valueSet], validationComplete: false });
  });

  it('keeps a partial match usable while reporting the unresolved sibling binding', () => {
    const slices: SliceDefinition[] = [
      { sliceName: 'known', path: elementPath, min: 0, max: '1', fixed: coding },
      { sliceName: 'unverified', path: elementPath, min: 0, max: '1', bindingValueSet: valueSet },
    ];
    const assessment = assessSlicingVerifiability({ elementPath, slices,
      slicing: { rules: 'open', discriminator: [{ type: 'value', path: '$this' }] } });
    expect(assessment.blockingIssues).toEqual([]);
    expect([...assessment.unresolvedSliceNames]).toEqual(['unverified']);
    expect(assessment.advisoryIssues[0].details).toMatchObject({ reason: 'unresolved-slice-discriminator-binding',
      unresolvedValueSets: [valueSet], validationComplete: false });
  });

  it('does not blame unrelated bindings or bindings overridden by a fixed discriminator', () => {
    const slices: SliceDefinition[] = [{ sliceName: 'missing', path: 'Observation.component', min: 0, max: '*',
      childBindingValueSets: new Map([['unrelated', valueSet]]) }];
    const options = { elementPath: slices[0].path, slices,
      slicing: { rules: 'open' as const, discriminator: [{ type: 'value' as const, path: 'code' }] } };
    const missing = assessSlicingVerifiability(options);
    expect(missing.blockingIssues[0].details).toMatchObject({ reason: 'unresolved-discriminator-metadata' });
    expect(missing.blockingIssues[0].details?.unresolvedValueSets).toBeUndefined();
    slices[0].childBindingValueSets!.set('code', valueSet);
    slices[0].childFixed = new Map([['code', 'fixed']]);
    expect(assessSlicingVerifiability(options).blockingIssues).toEqual([]);
    expect(assessSlicingVerifiability(options).advisoryIssues).toEqual([]);
  });
});
