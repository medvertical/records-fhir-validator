import { describe, expect, it } from 'vitest';
import type { StructureDefinition } from '../../core/structure-definition-types.js';
import type { StructureDefinitionLoader } from '../../core/structure-definition-loader.js';
import { CompliesWithValidator } from '../complies-with-validator.js';

const prefix = 'http://example.org/StructureDefinition/';
const claim = (url: string) => ({ url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-compliesWithProfile', valueCanonical: url });
const element = (path: string, values: Record<string, unknown> = {}) => ({ id: path, path, ...values });
const definition = (name: string, ...elements: ReturnType<typeof element>[]): StructureDefinition => ({
  resourceType: 'StructureDefinition', type: 'Patient', kind: 'resource', name, status: 'active', abstract: false,
  url: prefix + name, version: '1.0.0', snapshot: { element: [element('Patient'), ...elements] },
});
function validator(...profiles: StructureDefinition[]) {
  return new CompliesWithValidator({
    loadReferencedProfile: async (url: string) => profiles.find(profile =>
      url === profile.url || url === `${profile.url}|${profile.version}`,
    ) ?? null,
  } as StructureDefinitionLoader);
}

describe('effective profile compliance', () => {
  it('rebuilds a stale snapshot and retains independent claim outcomes', async () => {
    const core = definition('core', element('Patient.name', { min: 0, max: '*' }));
    const target = definition('target', element('Patient.name', { min: 1, max: '*' }));
    const source = {
      ...target, url: prefix + 'source', baseDefinition: core.url,
      differential: { element: [element('Patient.name', { min: 0 })] },
      extension: [claim(target.url), claim(`${target.url}|9.9.9`)],
    };
    await expect(validator(core, target).validate(source)).resolves.toMatchObject([
      { code: 'sd-complies-with-violation', details: { reasons: [
        { code: 'cw-snapshot-differs' },
        { code: 'cw-cardinality-loosened-min', path: 'Patient.name' },
      ] } },
      { code: 'sd-complies-with-unresolved', details: { complianceStatus: 'unresolved' } },
    ]);
  });

  it('inherits constraints in a differential and identifies unavailable bases on both sides', async () => {
    const core = definition('core', element('Patient.name', { min: 1, max: '*' }));
    const derived = { ...definition('source'), baseDefinition: core.url, snapshot: undefined,
      differential: { element: [element('Patient.name', { max: '1' })] }, extension: [claim(core.url)] };
    await expect(validator(core).validate(derived)).resolves.toMatchObject([{ code: 'sd-complies-with-pass' }]);

    const target = { ...derived, url: prefix + 'target', extension: [] };
    await expect(validator(target).validate({ ...derived, extension: [claim(target.url)] })).resolves.toMatchObject([{
      details: { complianceStatus: 'unknown', reasons: [
        { code: 'cw-snapshot-unverified', message: expect.stringContaining('derived profile') },
        { code: 'cw-snapshot-unverified', message: expect.stringContaining('claimed profile') },
      ] },
    }]);
  });

  it('checks type widening and target profiles in the direction of the claim', async () => {
    const ancestor = definition('ancestor');
    const descendant = { ...definition('descendant'), baseDefinition: `${ancestor.url}|1.0.0` };
    const ref = (url: string) => [{ code: 'Reference', targetProfile: [url] }];
    const target = definition('target', element('Patient.link', { type: ref(ancestor.url) }));
    const source = definition('source', element('Patient.link', { type: ref(descendant.url) }));
    const v = validator(ancestor, descendant, target, source);
    await expect(v.validate({ ...source, extension: [claim(target.url)] })).resolves.toMatchObject([
      { code: 'sd-complies-with-pass' },
    ]);
    await expect(v.validate({ ...target, extension: [claim(source.url)] })).resolves.toMatchObject([
      { code: 'sd-complies-with-violation', details: { reasons: [
        { code: 'cw-profile-target-broadened', path: 'Patient.link' },
      ] } },
    ]);
    const broadened = definition('choice', element('Patient.link', { type: [{ code: 'Reference' }, { code: 'instant' }] }));
    await expect(v.validate({ ...broadened, extension: [claim(target.url)] })).resolves.toMatchObject([{
      details: { reasons: [{ code: 'cw-profile-target-broadened' }, { code: 'cw-type-broadened' }] },
    }]);
  });

  it('does not split FHIRPath expression text and recognizes stronger presence constraints across keys', async () => {
    const withRule = (name: string, key: string, expression: string) => definition(name,
      element('Patient.name', { constraint: [{ key, expression, severity: 'error' }] }));
    const target = withRule('target', 'eu-pat-1', "family.exists() or given.exists() or text.exists() or extension('example').exists()");
    const source = withRule('source', 'ips-pat-1', 'family.exists() or given.exists() or text.exists()');
    const v = validator(target);
    await expect(v.validate({ ...source, extension: [claim(target.url)] })).resolves.toMatchObject([{ code: 'sd-complies-with-pass' }]);

    const altered = withRule('changed', 'eu-pat-1', 'family.exists() and given.empty()');
    await expect(v.validate({ ...altered, extension: [claim(target.url)] })).resolves.toMatchObject([{
      code: 'sd-complies-with-unverified', details: { reasons: [{
        code: 'cw-constraint-expression-changed', path: 'Patient.name', message: expect.stringContaining('family.exists() and given.empty()'),
      }] },
    }]);
  });

  it('skips inherited child invariants of an omitted optional open slice', async () => {
    const slicing = element('Patient.extension', { slicing: { rules: 'open' } });
    const target = definition('target', slicing,
      { path: 'Patient.extension', id: 'Patient.extension:part', sliceName: 'part', min: 0 },
      { path: 'Patient.extension.value[x]', id: 'Patient.extension:part.value[x]',
        constraint: [{ key: 'ele-1', expression: 'hasValue() or children().count() > 0' }] });
    const source = definition('source', slicing);
    await expect(validator(target).validate({ ...source, extension: [claim(target.url)] })).resolves.toMatchObject([
      { code: 'sd-complies-with-pass' },
    ]);
  });

  it('reports a changed inherited constraint after rebuilding the differential', async () => {
    const expected = { key: 'patient-id', severity: 'error' as const, human: 'An identifier or name is required',
      expression: 'identifier.exists() or name.exists()' };
    const target = definition('target');
    target.snapshot!.element[0].constraint = [expected];
    const source = { ...definition('source'), baseDefinition: target.url,
      differential: { element: [element('Patient', { constraint: [{
        ...expected, expression: 'identifier.exists() or name.exists() or telecom.exists()',
      }] })] },
      extension: [claim(target.url)],
    };
    const [issue] = await validator(target).validate(source);
    expect(issue).toMatchObject({ code: 'sd-complies-with-violation', details: { reasons: expect.arrayContaining([
      expect.objectContaining({ code: 'cw-constraint-expression-changed', path: 'Patient', status: 'fail' }),
    ]) } });
  });

  it('marks conflicting keys in a supplied snapshot as unknown even when one expression matches', async () => {
    const rule = { key: 'patient-id', severity: 'error', human: 'An identifier is required', expression: 'identifier.exists()' };
    const target = definition('target', element('Patient.contact', { constraint: [rule] }));
    const source = definition('source', element('Patient.contact', { constraint: [
      rule, { ...rule, expression: 'name.exists()' },
    ] }));
    await expect(validator(target).validate({ ...source, extension: [claim(target.url)] })).resolves.toMatchObject([{
      details: { complianceStatus: 'unknown', reasons: [{ code: 'cw-constraint-key-conflict', path: 'Patient.contact' }] },
    }]);
  });

  it('keeps a source-less invariant on an omitted open slice or element visible', async () => {
    const constraint = [{ key: 'contact-name', expression: 'name.exists()', severity: 'error' }];
    const slicing = element('Patient.extension', { slicing: { rules: 'open' } });
    const target = definition('target', slicing,
      { id: 'Patient.extension:external', path: 'Patient.extension', sliceName: 'external', min: 0, constraint },
      element('Patient.contact', { min: 0, constraint }));
    const source = definition('source', slicing);
    await expect(validator(target).validate({ ...source, extension: [claim(target.url)] })).resolves.toMatchObject([{
      details: { complianceStatus: 'unknown', reasons: [
        { code: 'cw-element-unverified', path: 'Patient.contact' },
        { code: 'cw-slice-unverified', path: 'Patient.extension:external' },
      ] },
    }]);
  });

  it('accepts an omitted optional slice whose required binding only defines its membership', async () => {
    const slicing = element('Patient.contact', { slicing: { rules: 'open', discriminator: [{ type: 'pattern', path: '$this' }] } });
    const target = definition('target', slicing, {
      id: 'Patient.contact:studyType', path: 'Patient.contact', sliceName: 'studyType', min: 0, max: '*',
      binding: { strength: 'required', valueSet: 'https://example.org/ValueSet/study-type' },
    });
    const source = definition('source', slicing);
    await expect(validator(target).validate({ ...source, extension: [claim(target.url)] })).resolves.toMatchObject([
      { details: { complianceStatus: 'pass', reasons: [] } },
    ]);
  });

  it.each([
    ['same canonical', 'fail', 'cw-binding-strength-weaker'],
    ['renamed with same canonical', 'fail', 'cw-binding-strength-weaker'],
    ['different canonical', 'unknown', 'cw-slice-discriminator-unverified'],
  ])('reports a retained slice with a weakened discriminator binding and %s', async (relationship, status, code) => {
    const path = 'Patient.communication';
    const slicing = element(path, { slicing: { rules: 'open', discriminator: [{ type: 'pattern', path: 'language' }] } });
    const makeSlice = (sliceName: string) => ({ id: `${path}:${sliceName}`, path, sliceName, min: 0, max: '*' });
    const slice = makeSlice('language');
    const sourceSlice = relationship === 'renamed with same canonical' ? makeSlice('translated') : slice;
    const valueSet = 'https://example.org/ValueSet/languages';
    const bound = (id: string, strength: 'required' | 'preferred', canonical = valueSet) => ({
      id: `${id}.language`, path: `${path}.language`, binding: { strength, valueSet: canonical },
    });
    const target = definition('target', slicing, slice, bound(slice.id, 'required'));
    const source = definition('source', slicing, sourceSlice,
      bound(sourceSlice.id, 'preferred', relationship === 'different canonical' ? valueSet + '-other' : valueSet));
    await expect(validator(target).validate({ ...source, extension: [claim(target.url)] })).resolves.toMatchObject([{
      details: { complianceStatus: status, reasons: [{ code, path: status === 'fail' ? `${slice.id}.language` : slice.id }] },
    }]);
  });

  it.each(['profile', 'targetProfile'] as const)('does not clear an omitted optional slice with an unverified %s', async key => {
    const path = 'Patient.generalPractitioner';
    const parent = element(path, { min: 0, max: '*', type: [{ code: 'Reference' }],
      slicing: { rules: 'open', discriminator: [{ type: 'value', path: 'identifier.system' }] } });
    const sliceId = `${path}:scoped`;
    const target = definition('target', parent,
      { id: sliceId, path, sliceName: 'scoped', min: 0, max: '*',
        type: [{ code: 'Reference', [key]: [prefix + 'local-profile'] }] },
      { id: `${sliceId}.identifier.system`, path: `${path}.identifier.system`, patternUri: 'https://example.org/identifier' });
    const source = definition('source', parent);
    await expect(validator(target).validate({ ...source, extension: [claim(target.url)] })).resolves.toMatchObject([{
      details: { complianceStatus: 'unknown', reasons: [{ code: 'cw-slice-unverified', path: sliceId }] },
    }]);
  });

  it('accepts an omitted slice when the unsliced reference already meets its targetProfile', async () => {
    const path = 'Patient.generalPractitioner';
    const provider = definition('provider');
    const type = [{ code: 'Reference', targetProfile: [provider.url] }];
    const parent = element(path, { min: 0, max: '*', type,
      slicing: { rules: 'open', discriminator: [{ type: 'value', path: 'identifier.system' }] } });
    const sliceId = `${path}:scoped`;
    const target = definition('target', parent,
      { id: sliceId, path, sliceName: 'scoped', min: 0, max: '*', type },
      { id: `${sliceId}.identifier.system`, path: `${path}.identifier.system`, patternUri: 'https://example.org/identifier' });
    const source = definition('source', parent);
    await expect(validator(provider, target).validate({ ...source, extension: [claim(target.url)] })).resolves.toMatchObject([
      { details: { complianceStatus: 'pass', reasons: [] } },
    ]);
  });

  it.each([
    ['renamed', 'pass'],
    ['renamed and weakened', 'fail'],
    ['omitted', 'unknown'],
    ['prohibited', 'pass'],
  ])('resolves closed child slicing when its optional parent is %s', async (scenario, status) => {
    const path = 'Patient.extension';
    const root = element(path, { min: 0, max: '*', slicing: { rules: 'open', discriminator: [{ type: 'value', path: 'url' }] } });
    const branch = (name: string, max = '*', childMax = '1') => {
      const id = `${path}:${name}`;
      return [
        { id, path, sliceName: name, min: 0, max },
        { id: `${id}.url`, path: `${path}.url`, fixedUri: 'https://example.org/outer' },
        { id: `${id}.extension`, path: `${path}.extension`, min: 0, max: '*',
          slicing: { rules: 'closed', discriminator: [{ type: 'value', path: 'url' }] } },
        { id: `${id}.extension:child`, path: `${path}.extension`, sliceName: 'child', min: 0, max: childMax },
        { id: `${id}.extension:child.url`, path: `${path}.extension.url`, fixedUri: 'https://example.org/inner' },
      ];
    };
    const target = definition('target', root, ...branch('outer'));
    const source = definition('source', root, ...(scenario === 'omitted' ? [] : branch(
      'renamed', scenario === 'prohibited' ? '0' : '*', status === 'fail' ? '2' : '1',
    )));
    await expect(validator(target).validate({ ...source, extension: [claim(target.url)] })).resolves.toMatchObject([{
      details: { complianceStatus: status, reasons: scenario === 'omitted'
        ? [{ code: 'cw-slice-unverified', path: `${path}:outer` }]
        : status === 'fail' ? [{ code: 'cw-cardinality-widened-max', path: `${path}:outer.extension:child` }] : [] },
    }]);
  });
});
