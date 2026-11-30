import { describe, expect, it } from 'vitest';
import type { StructureDefinitionLoader } from '../../core/structure-definition-loader.js';
import type { ElementDefinition } from '../../core/structure-definition-types.js';
import { CompliesWithValidator } from '../complies-with-validator.js';

const parent = 'Patient.identifier';
const url = 'https://example.test/StructureDefinition/patient';
const system = 'https://example.test/identifier-system';
const claim = { url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-compliesWithProfile', valueCanonical: url };

function group(rules: 'open' | 'closed' | 'openAtEnd', ordered = false): ElementDefinition {
  return { id: parent, path: parent, min: 0, max: '*', type: [{ code: 'Identifier' }],
    slicing: { rules, ordered, discriminator: [{ type: 'pattern', path: '$this' }] } };
}

function slice(name: string, patternIdentifier: Record<string, string>, max = '*'): ElementDefinition {
  return { id: `${parent}:${name}`, path: parent, sliceName: name, min: 0, max, type: [{ code: 'Identifier' }], patternIdentifier };
}

function compare(claimed: ElementDefinition[], derived: ElementDefinition[]) {
  const target = { resourceType: 'StructureDefinition', type: 'Patient', url,
    snapshot: { element: [{ id: 'Patient', path: 'Patient' }, ...claimed] } };
  const loader = { loadReferencedProfile: async () => target } as StructureDefinitionLoader;
  return new CompliesWithValidator(loader).validate({ ...target, url: url + '-derived', extension: [claim],
    snapshot: { element: [{ id: 'Patient', path: 'Patient' }, ...derived] } });
}

describe('slice membership and order in compliesWithProfile', () => {
  const restricted = slice('regulated', { system, value: 'stable' });
  const restriction: ElementDefinition = { id: `${restricted.id}.use`, path: `${parent}.use`, min: 1, max: '1', fixedCode: 'official' };

  it.each([
    ['overlapping', { system }, false, 'unknown'],
    ['overlapping and constrained', { system }, true, 'pass'],
    ['disjoint', { system: system + '/other' }, false, 'pass'],
  ] as const)('checks optional restrictions against a closed %s slice', async (_label, pattern, constrained, status) => {
    const actual = slice('actual', pattern);
    await expect(compare([group('open'), restricted, restriction], [
      group('closed'), actual,
      ...(constrained ? [{ ...restriction, id: `${actual.id}.use` }] : []),
    ])).resolves.toMatchObject([{ details: { complianceStatus: status, reasons: status === 'unknown'
      ? [{ code: 'cw-slice-unverified', path: restricted.id }] : [] } }]);
  });

  it('recognizes a narrower identifier pattern in a closed group', async () => {
    await expect(compare(
      [group('closed'), slice('base', { system })],
      [group('closed'), restricted],
    )).resolves.toMatchObject([{ details: { complianceStatus: 'pass', reasons: [] } }]);
  });

  it('checks the additional rules even when a narrower discriminator is accepted', async () => {
    const expected = slice('base', { system });
    await expect(compare(
      [group('closed'), expected, { ...restriction, id: `${expected.id}.use` }],
      [group('closed'), restricted, { ...restriction, min: 0 }],
    )).resolves.toMatchObject([{ details: { complianceStatus: 'fail', reasons: [
      { code: 'cw-cardinality-loosened-min', path: `${expected.id}.use` },
    ] } }]);
  });

  it('checks all closed slices that might contribute to an optional slice maximum', async () => {
    const limited = { ...restricted, max: '1' };
    const possible = [
      slice('official', { system, use: 'official' }, '1'),
      slice('temporary', { system, use: 'temp' }, '1'),
    ];
    await expect(compare([group('open'), limited], [group('closed'), ...possible]))
      .resolves.toMatchObject([{ details: { complianceStatus: 'unknown', reasons: [
        { code: 'cw-slice-unverified', path: limited.id },
      ] } }]);
  });

  it('does not treat a pattern that loses exact matching as a narrower fixed value', async () => {
    const { patternIdentifier, ...properties } = restricted;
    const fixed = { ...properties, fixedIdentifier: patternIdentifier };
    await expect(compare([group('closed'), fixed], [group('closed'), restricted]))
      .resolves.toMatchObject([{ details: { complianceStatus: 'fail', reasons: [
        { code: 'cw-slice-required-missing', path: fixed.id },
        { code: 'cw-slice-extra-closed', path: fixed.id },
      ] } }]);
  });

  const first = slice('first', { system: system + '/first' });
  const second = slice('second', { system: system + '/second' });
  const extra = slice('extra', { system: system + '/extra' });

  it.each([
    ['in the middle', [first, extra, second], 'fail'],
    ['at the end', [first, second, extra], 'pass'],
    ['prohibited', [first, { ...extra, max: '0' }, second], 'pass'],
  ] as const)('checks an extra slice %s against an open-at-end claim', async (_scenario, slices, status) => {
    await expect(compare([group('openAtEnd', true), first, second], [group('closed', true), ...slices]))
      .resolves.toMatchObject([{ details: { complianceStatus: status, reasons: status === 'fail'
        ? [{ code: 'cw-slice-open-at-end-violated', path: parent }] : [] } }]);
  });

  it('recognizes a closed partition into two narrower slices', async () => {
    const expected = { ...slice('base', { system }, '2'), min: 2 };
    const one = { ...slice('one', { system, value: '1' }, '1'), min: 1 };
    const two = { ...slice('two', { system, value: '2' }, '1'), min: 1 };
    await expect(compare([group('closed'), expected], [group('closed'), one, two]))
      .resolves.toMatchObject([{ details: { complianceStatus: 'pass', reasons: [] } }]);
    await expect(compare([group('closed'), expected], [group('closed'), one, { ...two, min: 0, max: '2' }]))
      .resolves.toMatchObject([{ details: { complianceStatus: 'fail', reasons: [
        { code: 'cw-cardinality-loosened-min', path: expected.id },
        { code: 'cw-cardinality-widened-max', path: expected.id },
      ] } }]);
  });

  it('checks child restrictions in every partition', async () => {
    const expected = slice('base', { system });
    const one = slice('one', { system, value: '1' });
    const two = slice('two', { system, value: '2' });
    await expect(compare(
      [group('closed'), expected, { ...restriction, id: `${expected.id}.use` }],
      [group('closed'), one, { ...restriction, id: `${one.id}.use` },
        two, { ...restriction, id: `${two.id}.use`, min: 0 }],
    )).resolves.toMatchObject([{ details: { complianceStatus: 'fail', reasons: [
      { code: 'cw-cardinality-loosened-min', path: `${expected.id}.use` },
    ] } }]);
  });

  it('uses the parent and other closed slice bounds to establish a partition count', async () => {
    const expected = { ...slice('base', { system }, '2'), min: 2 };
    const other = { ...extra, min: 1, max: '1' };
    const one = slice('one', { system, value: '1' });
    const two = slice('two', { system, value: '2' });
    await expect(compare(
      [group('closed'), expected, other],
      [{ ...group('closed'), min: 3, max: '3' }, one, two, other],
    )).resolves.toMatchObject([{ details: { complianceStatus: 'pass', reasons: [] } }]);
  });

  it('compares nested slice cardinality in each partition', async () => {
    const expected = slice('base', { system });
    const one = slice('one', { system, value: '1' });
    const two = slice('two', { system, value: '2' });
    const path = `${parent}.extension`;
    const extension = (scope: string, max: string): ElementDefinition[] => {
      const id = `${scope}.extension`;
      return [
        { id, path, min: 0, max: '*', slicing: { rules: 'closed', discriminator: [{ type: 'value', path: 'url' }] } },
        { id: `${id}:inner`, path, sliceName: 'inner', min: 0, max },
        { id: `${id}:inner.url`, path: `${path}.url`, fixedUri: url },
      ];
    };
    await expect(compare(
      [group('closed'), expected, ...extension(expected.id!, '1')],
      [group('closed'), one, ...extension(one.id!, '1'), two, ...extension(two.id!, '2')],
    )).resolves.toMatchObject([{ details: { complianceStatus: 'fail', reasons: [
      { code: 'cw-cardinality-widened-max', path: `${expected.id}.extension:inner` },
    ] } }]);
  });

  it.each([
    [20, 'fail'],
    [5, 'pass'],
    [3, 'pass'],
    [undefined, 'fail'],
  ] as const)('checks the claimed maximum length against %s', async (maxLength, status) => {
    const family = { id: 'Patient.name.family', path: 'Patient.name.family' };
    await expect(compare([{ ...family, maxLength: 5 }], [{ ...family, maxLength }]))
      .resolves.toMatchObject([{ details: { complianceStatus: status, reasons: status === 'fail'
        ? [{ code: 'cw-max-length-loosened', path: family.id }] : [] } }]);
  });

  it.each([
    ['unordered', false, [first, second], 'fail', 'cw-slice-order-weakened'],
    ['reversed', true, [second, first], 'fail', 'cw-slice-order-changed'],
    ['identical', true, [first, second], 'pass', undefined],
  ] as const)('checks the relative order of %s slices', async (_label, ordered, slices, status, code) => {
    await expect(compare([group('open', true), first, second], [group('open', ordered), ...slices]))
      .resolves.toMatchObject([{ details: { complianceStatus: status, reasons: code ? [{ code, path: parent }] : [] } }]);
  });

  it('allows unordered slicing when a closed source admits only one of the ordered slices', async () => {
    await expect(compare([group('open', true), first, second], [
      group('closed'), first, { ...second, max: '0' },
    ])).resolves.toMatchObject([{ details: { complianceStatus: 'pass', reasons: [] } }]);
  });

  it('reports unverified order when one derived slice can represent more than one claimed slice', async () => {
    const former = slice('former', { system, value: '1' });
    const latter = slice('latter', { system, value: '2' });
    await expect(compare([group('open', true), former, latter], [
      group('closed', true), slice('broader', { system }),
    ])).resolves.toMatchObject([{ details: { complianceStatus: 'unknown', reasons: [
      { code: 'cw-slice-order-unverified', path: parent },
    ] } }]);
  });

  it('allows unordered slicing for a collection restricted to at most one entry', async () => {
    await expect(compare([group('open', true), first, second], [
      { ...group('open'), max: '1' }, first, second,
    ])).resolves.toMatchObject([{ details: { complianceStatus: 'pass', reasons: [] } }]);
  });

  it('compares fields beyond the codings of a CodeableConcept pattern', async () => {
    const status = { id: 'Patient.maritalStatus', path: 'Patient.maritalStatus' };
    const coding = [{ system, code: 'one' }];
    await expect(compare(
      [{ ...status, patternCodeableConcept: { coding, text: 'Required' } }],
      [{ ...status, patternCodeableConcept: { coding } }],
    )).resolves.toMatchObject([{ details: { complianceStatus: 'unknown', reasons: [
      { code: 'cw-fixed-pattern-unverified', path: status.id },
    ] } }]);
  });
});
