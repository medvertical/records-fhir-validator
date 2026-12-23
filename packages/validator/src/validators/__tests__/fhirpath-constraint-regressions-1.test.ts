import fhirpath from 'fhirpath';
import fhirpathR4 from 'fhirpath/fhir-context/r4/index.js';
import fhirpathR5 from 'fhirpath/fhir-context/r5/index.js';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIsolatedConstraintStore, expectIsolatedConstraintProfilesLoaded, invariantFixerDefinitions, removeIsolatedConstraintStore } from '../../core/__tests__/portable-core-constraint-profiles';
import { getFhirPathModel } from '../../core/fhirpath-context';
import type { StructureDefinitionLoader } from '../../core/structure-definition-loader.js';
import type { Constraint, ElementDefinition, StructureDefinition } from '../../core/structure-definition-types.js';
import { RecordsValidator } from '../../core/validator-engine';
import { parseFhirXml } from '../../input/fhir-xml-node-converter.js';
import { parseFhirJson, parseFhirNdjson } from '../../input/issue-source-location.js';
import { diffSlicing, indexSlicingParents } from '../complies-with-slicing';
import { CompliesWithValidator } from '../complies-with-validator.js';
import { ConstraintValidator } from '../constraint-validator.js';
import { comparisonValues, rewriteCollectionTypeOperators, rewritePrimitiveComparisons } from '../fhirpath-as-operator-rewrite';
import { fixKnownInvariantExpression } from '../fhirpath-expression-fixer';
import { evaluateAsyncFHIRPathTerminology, FHIRPathTerminologyUnverifiedError, rewriteFHIRPathTerminologyFunctions, type FHIRPathTerminologyResolver } from '../fhirpath-functions';
import { preprocessTypeLiterals } from '../fhirpath-memberof-precheck';
import { checkFhirpathSandbox } from '../fhirpath-sandbox';
import type { SDFHIRPathEvaluationScope } from '../sd-element-matcher';
import { SDFHIRPathCollectedEvaluationPlanBuilder, SDFHIRPathConstraintEvaluator, SDFHIRPathExecutor } from '../sd-fhirpath-executor';
import { datatypeConformingSlices, prepareDatatypeProfileConformance, withSliceInstanceEvidence } from '../slice-datatype-conformance.js';
import { validateSliceTypeProfileConstraints } from '../slicing-content-rules.js';
import { getTerminologyHttpTransport } from '../terminology-http-transport.js';
import { TerminologyOperationCache } from '../terminology-operation-cache.js';
import { ValueSetCache } from '../valueset-cache.js';
import { ValueSetValidator } from '../valueset-validator.js';

describe("complies-with-effective-profile", () => {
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
});

describe("complies-with-slice-domains", () => {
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
});

describe("complies-with-slicing-safety", () => {
  function parent(
    path: string,
    rules: string,
    discriminators: Array<{ type: string; path: string }>,
  ) {
    return {
      id: path,
      path,
      slicing: { rules, discriminator: discriminators },
    };
  }

  function slice(
    id: string,
    path: string,
    sliceName: string,
    extra: Record<string, unknown> = {},
  ) {
    return { id, path, sliceName, min: 1, ...extra };
  }

  describe('complies-with slicing safety', () => {
    it('ignores malformed roots and discriminator declarations', () => {
      expect(indexSlicingParents(null).size).toBe(0);
      expect(indexSlicingParents({ element: [] }).size).toBe(0);

      const indexed = indexSlicingParents([
        null,
        parent('Patient.identifier', 'open', []),
        {
          id: 'Patient.telecom',
          path: 'Patient.telecom',
          slicing: { rules: Symbol('open'), discriminator: {} },
        },
      ]);

      expect(indexed.get('Patient.identifier')?.discriminators).toEqual([]);
      expect(indexed.get('Patient.telecom')).toMatchObject({
        rules: undefined,
        discriminators: [],
      });
    });

    it('does not match a same-named derived slice that lost discriminator evidence', () => {
      const base = [
        parent('Patient.identifier', 'open', [{ type: 'value', path: 'system' }]),
        slice('Patient.identifier:mrn', 'Patient.identifier', 'mrn'),
        {
          id: 'Patient.identifier:mrn.system',
          path: 'Patient.identifier.system',
          fixedUri: 'https://example.test/mrn',
        },
      ];
      const derived = [
        parent('Patient.identifier', 'open', [{ type: 'value', path: 'system' }]),
        slice('Patient.identifier:mrn', 'Patient.identifier', 'mrn'),
      ];

      expect(diffSlicing(base, derived)[0].missingRequiredSlices)
        .toEqual([
          expect.objectContaining({ id: 'Patient.identifier:mrn' }),
        ]);
    });

    it('matches boolean fixed values instead of dropping false', () => {
      const base = [
        parent('Patient.active', 'open', [{ type: 'value', path: '$this' }]),
        slice('Patient.active:inactive', 'Patient.active', 'inactive', {
          fixedBoolean: false,
        }),
      ];
      const derived = [
        parent('Patient.active', 'open', [{ type: 'value', path: '$this' }]),
        slice('Patient.active:inactive', 'Patient.active', 'inactive', {
          fixedBoolean: false,
        }),
      ];

      expect(diffSlicing(base, derived)[0].missingRequiredSlices).toEqual([]);
    });

    it('rejects partially resolved multi-discriminator evidence', () => {
      const discriminators = [
        { type: 'value', path: 'system' },
        { type: 'value', path: 'value' },
      ];
      const base = [
        parent('Patient.identifier', 'open', discriminators),
        slice('Patient.identifier:mrn', 'Patient.identifier', 'mrn'),
        {
          id: 'Patient.identifier:mrn.system',
          path: 'Patient.identifier.system',
          fixedUri: 'https://example.test/mrn',
        },
      ];
      const derived = structuredClone(base);

      expect(diffSlicing(base, derived)[0].missingRequiredSlices)
        .toHaveLength(1);
    });

    it('matches exists, type, and version-insensitive profile discriminators', () => {
      const base = [
        parent('Patient.identifier', 'open', [{ type: 'exists', path: 'value' }]),
        slice('Patient.identifier:valued', 'Patient.identifier', 'valued'),
        {
          id: 'Patient.identifier:valued.value',
          path: 'Patient.identifier.value',
          min: 1,
        },
        parent('Observation.value[x]', 'open', [{ type: 'type', path: '$this' }]),
        slice('Observation.value[x]:quantity', 'Observation.value[x]', 'quantity', {
          type: [{ code: 'Quantity' }],
        }),
        parent('Observation.subject', 'open', [{ type: 'profile', path: '$this' }]),
        slice('Observation.subject:patient', 'Observation.subject', 'patient', {
          type: [{
            code: 'Reference',
            targetProfile: ['https://example.test/Patient|1.0.0'],
          }],
        }),
      ];
      const derived = structuredClone(base);
      const profileType = (
        derived[6].type as Array<{ targetProfile: string[] }>
      )[0];
      profileType.targetProfile = ['https://example.test/Patient|2.0.0'];

      expect(diffSlicing(base, derived).flatMap(diff => diff.missingRequiredSlices))
        .toEqual([]);
    });

    it('recognizes openAtEnd to open as a rule relaxation', () => {
      const base = [
        parent('Patient.identifier', 'openAtEnd', []),
      ];
      const relaxed = [
        parent('Patient.identifier', 'open', []),
      ];
      const tightened = [
        parent('Patient.identifier', 'closed', []),
      ];

      expect(diffSlicing(base, relaxed)[0]).toMatchObject({
        rulesMismatchPath: 'Patient.identifier',
        rulesMismatchBase: 'openAtEnd',
        rulesMismatchDerived: 'open',
      });
      expect(diffSlicing(base, tightened)[0].rulesMismatchPath).toBeUndefined();
    });

    it('normalizes structured pattern property order', () => {
      const base = [
        parent('Patient.identifier', 'open', [{ type: 'pattern', path: '$this' }]),
        slice('Patient.identifier:mrn', 'Patient.identifier', 'mrn', {
          patternIdentifier: { system: 'https://example.test', value: '1' },
        }),
      ];
      const derived = [
        parent('Patient.identifier', 'open', [{ type: 'pattern', path: '$this' }]),
        slice('Patient.identifier:renamed', 'Patient.identifier', 'renamed', {
          patternIdentifier: { value: '1', system: 'https://example.test' },
        }),
      ];

      expect(diffSlicing(base, derived)[0].missingRequiredSlices).toEqual([]);
    });
  });
});

describe("complies-with-terminology", () => {
  const prefix = 'https://compliance.example.test/';
  const system = prefix + 'CodeSystem/categories';
  const expectedUrl = prefix + 'ValueSet/expected';
  const actualUrl = prefix + 'ValueSet/actual';
  const target = profile(prefix + 'StructureDefinition/target', expectedUrl);
  const source = {
    ...profile(prefix + 'StructureDefinition/source', actualUrl),
    extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-compliesWithProfile', valueCanonical: target.url }],
  };

  function profile(url: string, valueSet: string): StructureDefinition {
    return {
      resourceType: 'StructureDefinition', url, version: '1.0.0', name: 'ObservationProfile',
      type: 'Observation', status: 'active', kind: 'resource', abstract: false,
      snapshot: { element: [{ id: 'Observation', path: 'Observation' }, {
        id: 'Observation.status', path: 'Observation.status', binding: { valueSet: `${valueSet}|1.0.0`, strength: 'required' },
      }] },
    };
  }

  function validator(terminology: ValueSetValidator): CompliesWithValidator {
    return new CompliesWithValidator({ loadReferencedProfile: async () => target } as StructureDefinitionLoader, terminology);
  }

  const tempDirectories: string[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(tempDirectories.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  describe('compliesWithProfile terminology evidence', () => {
    it.each([
      [['accepted'], 'pass', undefined],
      [['accepted', 'extra'], 'fail', 'cw-binding-valueset-not-subset'],
    ])('compares installed ValueSet definitions completed offline (%j)', async (actual, status, reason) => {
      const root = await mkdtemp(join(tmpdir(), 'records-cw-valuesets-'));
      tempDirectories.push(root);
      const packageDirectory = join(root, 'example.cw#1.0.0', 'package');
      await mkdir(packageDirectory, { recursive: true });
      await writeFile(join(packageDirectory, 'package.json'), JSON.stringify({
        name: 'example.cw', version: '1.0.0', fhirVersions: ['4.0.1'],
      }));
      for (const [name, codes] of [['expected', ['accepted', 'allowed']], ['actual', actual]] as const) {
        await writeFile(join(packageDirectory, `ValueSet-${name}.json`), JSON.stringify({
          resourceType: 'ValueSet', url: prefix + 'ValueSet/' + name, version: '1.0.0',
          compose: { include: [{ system, concept: codes.map(code => ({ code })) }] },
        }));
      }

      const terminology = new ValueSetValidator(new ValueSetCache(), new TerminologyOperationCache(), [root]);
      terminology.setResolutionConfig({ strategy: 'local-only', serverUrl: 'https://unused.example.test/fhir' });
      const requests = vi.spyOn(getTerminologyHttpTransport(), 'get').mockRejectedValue(new Error('Unexpected network request'));
      const [issue] = await validator(terminology).validate(source);
      expect(issue).toMatchObject({ details: { complianceStatus: status,
        reasons: reason ? [expect.objectContaining({ code: reason, path: 'Observation.status' })] : [] } });
      expect(requests).not.toHaveBeenCalled();
    });

    it.each([
      ['complete', 'pass'],
      ['partial', 'unknown'],
      ['wrong edition', 'unknown'],
      ['offline', 'unknown'],
    ])('requires the requested edition and a full remote expansion (%s)', async (scenario, status) => {
      const terminology = new ValueSetValidator(new ValueSetCache(), new TerminologyOperationCache(), []);
      terminology.setResolutionConfig({
        strategy: scenario === 'offline' ? 'local-only' : 'local-first',
        serverUrl: 'https://terminology.example.test/fhir',
      });
      const requests = vi.spyOn(getTerminologyHttpTransport(), 'get').mockImplementation(async (_url, config) => {
        const url = config?.params?.url;
        const contains = [{ system, code: 'accepted' }];
        if (url === expectedUrl && scenario !== 'partial') contains.push({ system, code: 'allowed' });
        return { data: {
          url, resourceType: 'ValueSet', version: scenario === 'wrong edition' ? '2.0.0' : '1.0.0',
          expansion: { total: scenario === 'partial' ? 2 : contains.length, contains },
        } };
      });
      const [issue] = await validator(terminology).validate(source);
      expect(issue).toMatchObject({ details: { complianceStatus: status } });
      if (scenario === 'offline') {
        expect(requests).not.toHaveBeenCalled();
      } else {
        expect(requests).toHaveBeenCalledTimes(2);
        expect(requests).toHaveBeenCalledWith('https://terminology.example.test/fhir/ValueSet/$expand',
          expect.objectContaining({ params: { url: expectedUrl, valueSetVersion: '1.0.0', _format: 'json' } }));
      }
    });
  });
});

describe("complies-with-validator", () => {
  const COMPLIES_WITH_EXT = {
    url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-compliesWithProfile',
  };

  function fakeLoader(map: Record<string, StructureDefinition | null>) {
    return {
      loadReferencedProfile: async (url: string) => map[url] ?? null,
    } as any;
  }

  const baseUrl = 'http://example.org/StructureDefinition/base';

  function makeBase(diff: any, extras: Partial<StructureDefinition> = {}): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url: baseUrl,
      type: 'Patient',
      snapshot: { element: diff },
      ...extras,
    } as any;
  }

  function makeDerived(diff: any, extras: Record<string, unknown> = {}) {
    return {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/derived',
      type: 'Patient',
      extension: [{ ...COMPLIES_WITH_EXT, valueCanonical: baseUrl }],
      snapshot: { element: diff },
      ...extras,
    };
  }

  function containedValueSet(id: string, codes: string[]) {
    return {
      resourceType: 'ValueSet',
      id,
      url: `http://example.org/ValueSet/${id}`,
      status: 'active',
      compose: {
        include: [{
          system: 'http://example.org/system',
          concept: codes.map(code => ({ code })),
        }],
      },
    };
  }

  describe('CompliesWithValidator', () => {
    let v: CompliesWithValidator;
    beforeEach(() => {
      v = new CompliesWithValidator(fakeLoader({
        [baseUrl]: makeBase([
          { id: 'Patient', path: 'Patient' },
          { id: 'Patient.name', path: 'Patient.name', min: 1, max: '*' },
        ]),
      }));
    });

    it('emits no issues when no compliesWithProfile extension is present', async () => {
      const issues = await v.validate({
        resourceType: 'StructureDefinition',
        type: 'Patient',
        differential: { element: [] },
      });
      expect(issues).toHaveLength(0);
    });

    it('flags loosened min cardinality', async () => {
      const issues = await v.validate(makeDerived([
        { id: 'Patient', path: 'Patient' },
        { id: 'Patient.name', path: 'Patient.name', min: 0, max: '*' },
      ]));
      expect(issues).toHaveLength(1);
      expect(issues[0].message).toContain(
        "The min value of '0' on the path Patient.name does not comply with the value '1'"
      );
      expect(issues[0].severity).toBe('error');
    });

    it('treats max="0" as effective min=0', async () => {
      const issues = await v.validate(makeDerived([
        { id: 'Patient', path: 'Patient' },
        { id: 'Patient.name', path: 'Patient.name', max: '0' },
      ]));
      expect(issues.some(i => i.message.includes("The min value of '0'"))).toBe(true);
    });

    it('flags widened max cardinality', async () => {
      v = new CompliesWithValidator(fakeLoader({
        [baseUrl]: makeBase([
          { id: 'Patient.name', path: 'Patient.name', min: 0, max: '2' },
        ]),
      }));
      const issues = await v.validate(makeDerived([
        { id: 'Patient.name', path: 'Patient.name', min: 0, max: '5' },
      ]));
      expect(issues).toHaveLength(1);
      expect(issues[0].message).toContain(
        "The max value of '5' on the path Patient.name does not comply with the value '2'"
      );
    });

    it('flags missing constraints carried by the claimed profile', async () => {
      v = new CompliesWithValidator(fakeLoader({
        [baseUrl]: makeBase([
          {
            id: 'Patient.name', path: 'Patient.name', min: 1,
            constraint: [{ key: 'pat-1', expression: 'family.exists()' }],
          },
        ]),
      }));
      const issues = await v.validate(makeDerived([
        { id: 'Patient.name', path: 'Patient.name', min: 1 },
      ]));
      expect(issues).toHaveLength(1);
      expect(issues[0].message).toContain(
        "The constraint 'family.exists()' is defined in the claimed profile, but missing"
      );
    });

    it('flags weakened binding strength', async () => {
      v = new CompliesWithValidator(fakeLoader({
        [baseUrl]: makeBase([
          {
            id: 'Patient.maritalStatus', path: 'Patient.maritalStatus',
            binding: { strength: 'required', valueSet: 'http://example.org/vs' },
          },
        ]),
      }));
      const issues = await v.validate(makeDerived([
        {
          id: 'Patient.maritalStatus', path: 'Patient.maritalStatus',
          binding: { strength: 'extensible', valueSet: 'http://example.org/vs' },
        },
      ]));
      expect(issues).toHaveLength(1);
      expect(issues[0].message).toContain(
        "The binding.strength value of 'EXTENSIBLE' on the path Patient.maritalStatus does not comply with the value 'REQUIRED'"
      );
    });

    it('does not flag stronger binding strength', async () => {
      v = new CompliesWithValidator(fakeLoader({
        [baseUrl]: makeBase([
          {
            id: 'Patient.maritalStatus', path: 'Patient.maritalStatus',
            binding: { strength: 'extensible' },
          },
        ]),
      }));
      const issues = await v.validate(makeDerived([
        {
          id: 'Patient.maritalStatus', path: 'Patient.maritalStatus',
          binding: { strength: 'required' },
        },
      ]));
      expect(issues[0]).toMatchObject({ code: 'sd-complies-with-pass', severity: 'information' });
    });

    it('marks differing required-binding canonicals without local evidence as unknown', async () => {
      v = new CompliesWithValidator(fakeLoader({
        [baseUrl]: makeBase([
          {
            id: 'Patient.maritalStatus', path: 'Patient.maritalStatus',
            binding: { strength: 'required', valueSet: 'http://example.org/vs/narrow' },
          },
        ]),
      }));
      const issues = await v.validate(makeDerived([
        {
          id: 'Patient.maritalStatus', path: 'Patient.maritalStatus',
          binding: { strength: 'required', valueSet: 'http://example.org/vs/broad' },
        },
      ]));
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({ code: 'sd-complies-with-unverified', details: {
        complianceStatus: 'unknown',
        reasons: [{ code: 'cw-binding-valueset-unverified', path: 'Patient.maritalStatus' }],
      } });
    });

    it('does not flag a contained derived valueSet that is a subset of the claimed profile valueSet', async () => {
      v = new CompliesWithValidator(fakeLoader({
        [baseUrl]: makeBase([
          {
            id: 'Patient.gender', path: 'Patient.gender',
            binding: { strength: 'required', valueSet: '#full' },
          },
        ], {
          contained: [containedValueSet('full', ['male', 'female', 'other', 'unknown'])],
        } as any),
      }));
      const issues = await v.validate(makeDerived([
        {
          id: 'Patient.gender', path: 'Patient.gender',
          binding: { strength: 'required', valueSet: '#subset' },
        },
      ], {
        contained: [containedValueSet('subset', ['male', 'female'])],
      }));
      expect(issues[0]).toMatchObject({ code: 'sd-complies-with-pass', severity: 'information' });
    });

    it('flags a contained derived valueSet that includes codes outside the claimed profile valueSet', async () => {
      v = new CompliesWithValidator(fakeLoader({
        [baseUrl]: makeBase([
          {
            id: 'Patient.gender', path: 'Patient.gender',
            binding: { strength: 'required', valueSet: '#small' },
          },
        ], {
          contained: [containedValueSet('small', ['male', 'female'])],
        } as any),
      }));
      const issues = await v.validate(makeDerived([
        {
          id: 'Patient.gender', path: 'Patient.gender',
          binding: { strength: 'required', valueSet: '#big' },
        },
      ], {
        contained: [containedValueSet('big', ['male', 'female', 'other', 'unknown'])],
      }));
      expect(issues).toHaveLength(1);
      expect(issues[0].message).toContain('includes codes not allowed');
      expect(issues[0].message).toContain('other, unknown');
    });

    it('requires evidence for two versions of the same ValueSet canonical', async () => {
      v = new CompliesWithValidator(fakeLoader({
        [baseUrl]: makeBase([
          {
            id: 'Patient.maritalStatus', path: 'Patient.maritalStatus',
            binding: { strength: 'required', valueSet: 'http://example.org/vs/marital|1.0.0' },
          },
        ]),
      }));
      const issues = await v.validate(makeDerived([
        {
          id: 'Patient.maritalStatus', path: 'Patient.maritalStatus',
          binding: { strength: 'required', valueSet: 'http://example.org/vs/marital|2.0.0' },
        },
      ]));
      expect(issues[0]).toMatchObject({ code: 'sd-complies-with-unverified' });
    });

    it('does not flag valueSet differences for preferred or example bindings', async () => {
      v = new CompliesWithValidator(fakeLoader({
        [baseUrl]: makeBase([
          {
            id: 'Patient.maritalStatus', path: 'Patient.maritalStatus',
            binding: { strength: 'preferred', valueSet: 'http://example.org/vs/narrow' },
          },
        ]),
      }));
      const issues = await v.validate(makeDerived([
        {
          id: 'Patient.maritalStatus', path: 'Patient.maritalStatus',
          binding: { strength: 'preferred', valueSet: 'http://example.org/vs/broad' },
        },
      ]));
      expect(issues[0]).toMatchObject({ code: 'sd-complies-with-pass', severity: 'information' });
    });

    it('reports an unresolvable claimed profile', async () => {
      v = new CompliesWithValidator(fakeLoader({}));
      const issues = await v.validate(makeDerived([
        { id: 'Patient.name', path: 'Patient.name', min: 0 },
      ]));
      expect(issues[0]).toMatchObject({ code: 'sd-complies-with-unresolved', severity: 'error' });
    });

    it('aggregates multiple reasons into a single issue joined by " and "', async () => {
      v = new CompliesWithValidator(fakeLoader({
        [baseUrl]: makeBase([
          { id: 'Patient.identifier', path: 'Patient.identifier', min: 1, max: '1' },
        ]),
      }));
      const issues = await v.validate(makeDerived([
        { id: 'Patient.identifier', path: 'Patient.identifier', min: 0, max: '3' },
      ]));
      expect(issues).toHaveLength(1);
      expect(issues[0].message).toContain("min value of '0'");
      expect(issues[0].message).toContain("max value of '3'");
      expect(issues[0].message).toContain(' and ');
    });

    it('flags CodeableConcept pattern conflict (system+version mismatch)', async () => {
      v = new CompliesWithValidator(fakeLoader({
        [baseUrl]: makeBase([
          {
            id: 'Patient.maritalStatus', path: 'Patient.maritalStatus',
            patternCodeableConcept: {
              coding: [{ system: 'http://hl7.org/cs', version: '5.0.0', code: 'M' }],
            },
          },
        ]),
      }));
      const issues = await v.validate(makeDerived([
        {
          id: 'Patient.maritalStatus', path: 'Patient.maritalStatus',
          patternCodeableConcept: {
            coding: [{ system: 'http://hl7.org/cs', code: 'M' }],
          },
        },
      ]));
      expect(issues).toHaveLength(1);
      expect(issues[0].message).toContain('[http://hl7.org/cs#M]');
      expect(issues[0].message).toContain('[http://hl7.org/cs|5.0.0#M]');
    });

    it('flags fixed vs pattern code mismatch', async () => {
      v = new CompliesWithValidator(fakeLoader({
        [baseUrl]: makeBase([
          {
            id: 'Patient.maritalStatus', path: 'Patient.maritalStatus',
            patternCodeableConcept: { coding: [{ system: 'http://x', code: 'M' }] },
          },
        ]),
      }));
      const issues = await v.validate(makeDerived([
        {
          id: 'Patient.maritalStatus', path: 'Patient.maritalStatus',
          fixedCodeableConcept: { coding: [{ system: 'http://x', code: 'S' }] },
        },
      ]));
      expect(issues).toHaveLength(1);
      expect(issues[0].message).toContain('[http://x#S]');
      expect(issues[0].message).toContain('[http://x#M]');
    });

    it('flags loosened slice cardinality on a slice id', async () => {
      v = new CompliesWithValidator(fakeLoader({
        [baseUrl]: makeBase([
          {
            id: 'Patient.identifier', path: 'Patient.identifier',
            slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'open' },
          },
          { id: 'Patient.identifier:mrn', path: 'Patient.identifier', sliceName: 'mrn', min: 1, max: '1' },
        ]),
      }));
      const issues = await v.validate(makeDerived([
        {
          id: 'Patient.identifier', path: 'Patient.identifier',
          slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'open' },
        },
        { id: 'Patient.identifier:mrn', path: 'Patient.identifier', sliceName: 'mrn', min: 0, max: '3' },
      ]));
      expect(issues).toHaveLength(1);
      expect(issues[0].message).toContain('Patient.identifier:mrn');
    });

    it('flags slicing rules mismatch (closed -> open)', async () => {
      v = new CompliesWithValidator(fakeLoader({
        [baseUrl]: makeBase([
          {
            id: 'Patient.identifier', path: 'Patient.identifier',
            slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'closed' },
          },
        ]),
      }));
      const issues = await v.validate(makeDerived([
        {
          id: 'Patient.identifier', path: 'Patient.identifier',
          slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'open' },
        },
      ]));
      expect(issues).toHaveLength(1);
      expect(issues[0].message).toContain("Mismatch in slicing rules at Patient.identifier: 'open' when the claimed profile has 'closed'");
    });

    it('flags missing required slice with discriminator details', async () => {
      v = new CompliesWithValidator(fakeLoader({
        [baseUrl]: makeBase([
          {
            id: 'Patient.identifier', path: 'Patient.identifier',
            slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'open' },
          },
          {
            id: 'Patient.identifier:mrn', path: 'Patient.identifier',
            sliceName: 'mrn', min: 1, max: '1',
          },
          {
            id: 'Patient.identifier:mrn.system', path: 'Patient.identifier.system',
            patternUri: 'http://hospital/mrn',
          },
        ]),
      }));
      const issues = await v.validate(makeDerived([
        {
          id: 'Patient.identifier', path: 'Patient.identifier',
          slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'open' },
        },
      ]));
      expect(issues).toHaveLength(1);
      expect(issues[0].message).toContain(
        'Mismatch in slicing at Patient.identifier:mrn: no slice found for the discriminator value:system with the values UriType[http://hospital/mrn]'
      );
    });

    it('flags extra slice in a closed-rule parent', async () => {
      v = new CompliesWithValidator(fakeLoader({
        [baseUrl]: makeBase([
          {
            id: 'Patient.identifier', path: 'Patient.identifier',
            slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'closed' },
          },
          { id: 'Patient.identifier:mrn', path: 'Patient.identifier', sliceName: 'mrn', min: 0, max: '1' },
          { id: 'Patient.identifier:mrn.system', path: 'Patient.identifier.system', patternUri: 'http://x/mrn' },
        ]),
      }));
      const issues = await v.validate(makeDerived([
        {
          id: 'Patient.identifier', path: 'Patient.identifier',
          slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'closed' },
        },
        { id: 'Patient.identifier:mrn', path: 'Patient.identifier', sliceName: 'mrn', min: 0, max: '1' },
        { id: 'Patient.identifier:mrn.system', path: 'Patient.identifier.system', patternUri: 'http://x/mrn' },
        { id: 'Patient.identifier:dl', path: 'Patient.identifier', sliceName: 'dl', min: 0, max: '1' },
        { id: 'Patient.identifier:dl.system', path: 'Patient.identifier.system', patternUri: 'http://x/dl' },
      ]));
      expect(issues).toHaveLength(1);
      expect(issues[0].message).toContain("extra slice 'dl' not found in the claimed profile");
    });

    it('resolves the exact versioned canonical named by the compliance claim', async () => {
      v = new CompliesWithValidator({
        loadReferencedProfile: async (url: string) => {
          if (url !== `${baseUrl}|1.0.0`) return makeBase([]);
          return makeBase([
            { id: 'Patient.name', path: 'Patient.name', min: 1 },
          ], { version: '1.0.0' });
        },
      } as any);
      const derived = {
        resourceType: 'StructureDefinition',
        type: 'Patient',
        extension: [{ ...COMPLIES_WITH_EXT, valueCanonical: `${baseUrl}|1.0.0` }],
        snapshot: {
          element: [{ id: 'Patient.name', path: 'Patient.name', min: 0 }],
        },
      };
      const issues = await v.validate(derived);
      expect(issues).toHaveLength(1);
    });

    it.each(['preferred', 'example'] as const)('reports weakened %s binding without an unrelated ValueSet mismatch', async strength => {
      v = new CompliesWithValidator(fakeLoader({ [baseUrl]: makeBase([{
        id: 'Patient.maritalStatus', path: 'Patient.maritalStatus',
        binding: { strength: 'required', valueSet: 'http://example.org/required' },
      }]) }));
      const issues = await v.validate(makeDerived([{
        id: 'Patient.maritalStatus', path: 'Patient.maritalStatus',
        binding: { strength, valueSet: 'http://example.org/suggested' },
      }]));
      expect(issues).toHaveLength(1);
      expect(issues[0].message).toContain('binding.strength');
      expect(issues[0].message).not.toContain('binding.valueSet');
    });

    it('handles malformed public inputs without throwing', async () => {
      await expect(v.validate(null)).resolves.toEqual([]);
      await expect(v.validate({
        resourceType: 'StructureDefinition',
        extension: [null, { url: COMPLIES_WITH_EXT.url, valueCanonical: 42 }],
      })).resolves.toEqual([]);
    });

    it('deduplicates repeated claimed profile canonicals', async () => {
      let loadCount = 0;
      v = new CompliesWithValidator({
        loadReferencedProfile: async () => {
          loadCount += 1;
          return makeBase([
            { id: 'Patient.name', path: 'Patient.name', min: 1 },
          ]);
        },
      } as any);
      const derived = makeDerived([
        { id: 'Patient.name', path: 'Patient.name', min: 0 },
      ], {
        extension: [
          { ...COMPLIES_WITH_EXT, valueCanonical: baseUrl },
          { ...COMPLIES_WITH_EXT, valueCanonical: baseUrl },
        ],
      });

      const issues = await v.validate(derived);

      expect(loadCount).toBe(1);
      expect(issues).toHaveLength(1);
    });

    it('handles cyclic local ValueSet expansions', async () => {
      const baseContains: Record<string, unknown> = {
        system: 'http://example.org/system',
        code: 'allowed',
      };
      baseContains.contains = [baseContains];
      const derivedContains: Record<string, unknown> = {
        system: 'http://example.org/system',
        code: 'allowed',
      };
      derivedContains.contains = [derivedContains];
      v = new CompliesWithValidator(fakeLoader({
        [baseUrl]: makeBase([
          {
            id: 'Patient.gender',
            path: 'Patient.gender',
            binding: { strength: 'required', valueSet: '#base' },
          },
        ], {
          contained: [{
            resourceType: 'ValueSet',
            id: 'base',
            expansion: { contains: [baseContains] },
          }],
        } as any),
      }));

      await expect(v.validate(makeDerived([
        {
          id: 'Patient.gender',
          path: 'Patient.gender',
          binding: { strength: 'required', valueSet: '#derived' },
        },
      ], {
        contained: [{
          resourceType: 'ValueSet',
          id: 'derived',
          expansion: { contains: [derivedContains] },
        }],
      }))).resolves.toMatchObject([{ code: 'sd-complies-with-unverified' }]);
    });
  });
});

describe("fhirpath-as-operator-rewrite", () => {
  describe('rewriteCollectionTypeOperators — as', () => {
    it('rewrites a simple path cast', () => {
      expect(rewriteCollectionTypeOperators('value as Quantity')).toBe('value.ofType(Quantity)');
    });

    it('rewrites a $this cast', () => {
      expect(rewriteCollectionTypeOperators('$this as dateTime')).toBe('$this.ofType(dateTime)');
    });

    it('rewrites a dotted-path collection cast', () => {
      expect(rewriteCollectionTypeOperators('component.value as Quantity'))
        .toBe('component.value.ofType(Quantity)');
    });

    it('rewrites a cast inside a parenthesised sub-expression (parens retained)', () => {
      expect(rewriteCollectionTypeOperators('(value as Quantity).code.exists()'))
        .toBe('(value.ofType(Quantity)).code.exists()');
    });

    it('rewrites a cast applied to a parenthesised group operand', () => {
      expect(rewriteCollectionTypeOperators('(value | extension.value) as Quantity'))
        .toBe('(value | extension.value).ofType(Quantity)');
    });

    it('rewrites multiple casts in one expression', () => {
      expect(rewriteCollectionTypeOperators('(value as Quantity).exists() or (value as string).exists()'))
        .toBe('(value.ofType(Quantity)).exists() or (value.ofType(string)).exists()');
    });

    it('does not touch expressions without an `as` operator', () => {
      const expr = 'name.given.exists() and class.code = 1';
      expect(rewriteCollectionTypeOperators(expr)).toBe(expr);
    });

    it('does not mis-trigger on identifiers containing "as"', () => {
      const expr = "class.where(code = 'AMB').exists()";
      expect(rewriteCollectionTypeOperators(expr)).toBe(expr);
    });

    it('leaves capitalized System primitive type names untouched while rewriting lowercase FHIR primitives and complex types', () => {
      expect(rewriteCollectionTypeOperators('value as String and flag as Boolean and count as Integer and born as Date'))
        .toBe('value as String and flag as Boolean and count as Integer and born as Date');
      expect(rewriteCollectionTypeOperators('value as string and weight as Quantity and ($this as dateTime).exists()'))
        .toBe('value.ofType(string) and weight.ofType(Quantity) and ($this.ofType(dateTime)).exists()');
    });
  });

  describe('rewriteCollectionTypeOperators — is', () => {
    it.each([
      "value.matches('value is Quantity')",
      "value.matches('value as Quantity')",
      "value.matches('patient\\'s value is Quantity')",
      '`value is Quantity`.exists()',
    ])('preserves quoted text in %s', expression => {
      expect(rewriteCollectionTypeOperators(expression)).toBe(expression);
    });

    it('rewrites operators outside literals in the same expression', () => {
      expect(rewriteCollectionTypeOperators("value.matches('value is Quantity') and value is Quantity"))
        .toBe("value.matches('value is Quantity') and value.select($this is Quantity)");
    });

    it('rewrites a dotted-path `is` into a collection-safe select()', () => {
      expect(rewriteCollectionTypeOperators('component.value is Quantity'))
        .toBe('component.value.select($this is Quantity)');
    });

    it('rewrites a bare path `is`', () => {
      expect(rewriteCollectionTypeOperators('value is Quantity'))
        .toBe('value.select($this is Quantity)');
    });

    // `.all()` would make `is` on EMPTY input vacuously true, flipping
    // `who.exists(resolve() is Practitioner) implies ...` constraints into
    // false positives for unresolvable references (US Core provenance-1).
    it('rewrites a function-call `is` operand so empty input stays empty', () => {
      expect(rewriteCollectionTypeOperators('who.exists((resolve() is Practitioner) or (resolve() is Device)) implies onBehalfOf.exists()'))
        .toBe('who.exists((resolve().select($this is Practitioner)) or (resolve().select($this is Device))) implies onBehalfOf.exists()');
    });

    it('leaves a $this `is` operand untouched (already singleton context)', () => {
      expect(rewriteCollectionTypeOperators('value.all($this is Quantity)'))
        .toBe('value.all($this is Quantity)');
    });

    it('does not mis-trigger on identifiers containing "is"', () => {
      const expr = "basis.where(code = 'x').exists()";
      expect(rewriteCollectionTypeOperators(expr)).toBe(expr);
    });
  });

  describe('rewriteCollectionTypeOperators — reserved FHIR member names', () => {
    it('quotes XHTML narrative div member access before compile', () => {
      expect(rewriteCollectionTypeOperators('text.div.exists()'))
        .toBe('text.`div`.exists()');
    });

    it('does not rewrite already-delimited div identifiers', () => {
      expect(rewriteCollectionTypeOperators('text.`div`.exists()'))
        .toBe('text.`div`.exists()');
    });

    it('does not rewrite div text inside string literals', () => {
      expect(rewriteCollectionTypeOperators("extension.where(url = 'http://example.org/text.div').exists()"))
        .toBe("extension.where(url = 'http://example.org/text.div').exists()");
    });

    it('does not rewrite longer identifiers that start with div', () => {
      expect(rewriteCollectionTypeOperators('text.diversity.exists()'))
        .toBe('text.diversity.exists()');
    });
  });
});

describe("fhirpath-async-terminology", () => {
  function createResolver(
    membership: FHIRPathTerminologyResolver['resolveCodeMembership'],
    subsumption: FHIRPathTerminologyResolver['resolveSubsumption'] = vi.fn()
      .mockResolvedValue('unknown'),
  ): FHIRPathTerminologyResolver {
    return {
      resolveCodeMembership: membership,
      resolveSubsumption: subsumption,
    };
  }

  describe('asynchronous FHIRPath terminology', () => {
    it('rewrites terminology functions but leaves quoted content untouched', () => {
      expect(rewriteFHIRPathTerminologyFunctions(
        "code.memberOf('http://example.org/memberOf') and note = 'subsumes()'",
      )).toEqual({
        expression:
          "code.recordsAsyncMemberOf('http://example.org/memberOf') and note = 'subsumes()'",
        hasTerminologyFunction: true,
      });
    });

    it('resolves cold-cache memberOf calls through the scoped resolver', async () => {
      const membership = vi.fn().mockImplementation(async (code: string) =>
        code === 'accepted' ? 'valid' : 'invalid');
      const resolver = createResolver(membership);
      const valueSetUrl = 'http://example.org/fhir/ValueSet/cold-cache';

      await expect(evaluateAsyncFHIRPathTerminology({
        expression: `code.memberOf('${valueSetUrl}') and active = true`,
        context: { code: 'accepted', active: true },
        rootResource: { resourceType: 'Observation' },
        fhirVersion: 'R4',
        resolver,
      })).resolves.toEqual([true]);

      await expect(evaluateAsyncFHIRPathTerminology({
        expression: `code.memberOf('${valueSetUrl}') and active = true`,
        context: { code: 'rejected', active: true },
        rootResource: { resourceType: 'Observation' },
        fhirVersion: 'R4',
        resolver,
      })).resolves.toEqual([false]);

      expect(membership).toHaveBeenNthCalledWith(
        1,
        'accepted',
        undefined,
        valueSetUrl,
        'R4',
      );
    });

    it('resolves subsumes calls asynchronously and preserves unknown as unverified', async () => {
      const resolveSubsumption = vi.fn()
        .mockResolvedValueOnce('subsumes')
        .mockResolvedValueOnce('unknown');
      const resolver = createResolver(
        vi.fn().mockResolvedValue('unverified'),
        resolveSubsumption,
      );
      const context = {
        parent: { system: 'http://snomed.info/sct', code: '404684003' },
        child: { system: 'http://snomed.info/sct', code: '22298006' },
      };

      await expect(evaluateAsyncFHIRPathTerminology({
        expression: 'parent.subsumes(child)',
        context,
        rootResource: { resourceType: 'Condition' },
        fhirVersion: 'R4',
        resolver,
      })).resolves.toEqual([true]);

      await expect(evaluateAsyncFHIRPathTerminology({
        expression: 'parent.subsumes(child)',
        context,
        rootResource: { resourceType: 'Condition' },
        fhirVersion: 'R4',
        resolver,
      })).rejects.toBeInstanceOf(FHIRPathTerminologyUnverifiedError);
    });

    it('does not turn an unavailable terminology result into a clinical failure', async () => {
      const resolver = createResolver(vi.fn().mockResolvedValue('unverified'));

      await expect(evaluateAsyncFHIRPathTerminology({
        expression: "code.memberOf('http://example.org/fhir/ValueSet/unavailable')",
        context: { code: 'sensitive-code' },
        rootResource: { resourceType: 'Observation' },
        fhirVersion: 'R4',
        resolver,
      })).rejects.toBeInstanceOf(FHIRPathTerminologyUnverifiedError);
    });

    it('preserves other scoped FHIRPath functions in mixed terminology expressions', async () => {
      const membership = vi.fn().mockResolvedValue('valid');
      const resolver = createResolver(membership);

      await expect(evaluateAsyncFHIRPathTerminology({
        expression: "selectedCode().memberOf('http://example.org/fhir/ValueSet/mixed')",
        context: { resourceType: 'Observation' },
        rootResource: { resourceType: 'Observation' },
        fhirVersion: 'R4',
        resolver,
        userInvocationTable: {
          selectedCode: {
            fn: () => ['accepted'],
            arity: { 0: [] },
          },
        },
      })).resolves.toEqual([true]);

      expect(membership).toHaveBeenCalledWith(
        'accepted',
        undefined,
        'http://example.org/fhir/ValueSet/mixed',
        'R4',
      );
    });
  });
});

describe("fhirpath-decimal-source", () => {
  const constraint: Constraint = {
    key: 'decimal-two-places', severity: 'error', human: 'Exactly two decimal places',
    expression: "toString().matches('^-?\\\\d+\\\\.\\\\d{2}$')",
  };

  function profile(rule = constraint, path = 'Observation.valueQuantity.value'): StructureDefinition {
    return {
      resourceType: 'StructureDefinition', url: 'https://example.org/decimal-source',
      name: 'DecimalSource', status: 'active', kind: 'resource', abstract: false, type: 'Observation',
      snapshot: { element: [
        { id: 'Observation', path: 'Observation' },
        { id: 'Observation.valueQuantity', path: 'Observation.valueQuantity', type: [{ code: 'Quantity' }] },
        { id: path, path,
          type: [{ code: 'decimal' }], constraint: [rule] },
      ] },
    };
  }

  const runners = {
    'SD constraints': async (resource: Record<string, unknown>, sd: StructureDefinition) =>
      new SDFHIRPathExecutor().execute({ resource, resourceType: 'Observation', structureDef: sd }),
    'slice constraints': async (resource: Record<string, unknown>, sd: StructureDefinition) =>
      new ConstraintValidator().validate(resource, sd.snapshot!.element, sd.url),
  };

  function xml(literal: string) {
    return `<Observation xmlns="http://hl7.org/fhir"><status value="final"/><code><text value="Decimal probe"/></code><valueQuantity><value value="${literal}"/></valueQuantity></Observation>`;
  }

  describe.each(Object.entries(runners))('%s preserves decimal source precision', (_name, run) => {
    it.each([
      ['19.00', true], ['19.0', false], ['19.01', true],
      ['-5.00', true], ['-5.0', false], ['0.00', true], ['1.900e1', false],
    ])('checks the original XML literal %s', async (literal, accepted) => {
      const resource = parseFhirXml(xml(literal)).resources[0];
      const before = JSON.stringify(resource);
      const issues = await run(resource, profile());
      expect(issues.filter(issue => issue.ruleId === constraint.key)).toHaveLength(accepted ? 0 : 1);
      if (!accepted) expect(issues[0].code).not.toBe('profile-constraint-evaluation-error');
      expect(JSON.stringify(resource)).toBe(before);
      expect(typeof (resource.valueQuantity as Record<string, unknown>).value).toBe('number');
    });

    it('keeps decimal arithmetic and FHIR typing', async () => {
      const resource = parseFhirXml(xml('19.00')).resources[0];
      const rule = { ...constraint, expression: '($this is decimal) and ($this + 0.01 = 19.01)' };
      expect(await run(resource, profile(rule))).toEqual([]);
    });

    it('still decides quantity comparisons when only a JSON numeric value is available', async () => {
      const resource = { resourceType: 'Observation', valueQuantity: {
        value: 19, system: 'http://unitsofmeasure.org', code: 'kg',
      } };
      const definition = profile();
      definition.snapshot!.element = [{ id: 'Observation', path: 'Observation', constraint: [{ ...constraint,
        expression: "value.toQuantity() < 20 'kg'" }] }];
      expect(await run(resource, definition)).toEqual([]);
      definition.snapshot!.element[0].constraint![0].expression = "value.toQuantity() < 18 'kg'";
      const issues = await run(resource, definition);
      expect(issues).toHaveLength(1);
      expect(issues[0].code).not.toBe('profile-constraint-evaluation-error');
    });

    it('uses known scale for lowBoundary() and reports an unknown scale as incomplete', async () => {
      const resource = parseFhirXml(xml('19.00')).resources[0];
      const rule = { ...constraint, expression: 'lowBoundary() = 18.995' };
      expect(await run(resource, profile(rule))).toEqual([]);
      const unknown = JSON.parse(JSON.stringify(resource)) as Record<string, unknown>;
      const issues = await run(unknown, profile(rule));
      expect(issues[0]).toMatchObject({ code: 'profile-constraint-evaluation-error',
        details: { reason: 'decimal-source-unavailable' } });
    });

    it('reports unavailable source precision without rejecting a canonicalized JSON number', async () => {
      const resource = JSON.parse(JSON.stringify(parseFhirXml(xml('19.00')).resources[0])) as Record<string, unknown>;
      const issues = await run(resource, profile());
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({ code: 'profile-constraint-evaluation-error', ruleId: constraint.key });
      expect(issues[0].severity).not.toBe('error');
      expect(issues[0].details).toMatchObject({ reason: 'decimal-source-unavailable', validationComplete: false });
      const numericRule = { ...constraint, expression: '$this < 0' };
      const numericIssues = await run(resource, profile(numericRule));
      expect(numericIssues).toHaveLength(1);
      expect(numericIssues[0].code).not.toBe('profile-constraint-evaluation-error');
    });

    it.each([parseFhirJson, parseFhirNdjson])('preserves raw JSON/NDJSON tokens', async parse => {
      for (const literal of ['19.00', '19.0']) {
        const resource = parse(`{"resourceType":"Observation","valueQuantity":{"value":${literal}}}`).resources[0];
        const issues = await run(resource, profile());
        expect(issues).toHaveLength(literal === '19.00' ? 0 : 1);
        if (literal === '19.0') expect(issues[0].code).not.toBe('profile-constraint-evaluation-error');
      }
    });

    it('distinguishes equal numbers in separate array positions', async () => {
      const resource = parseFhirXml('<Observation xmlns="http://hl7.org/fhir"><component><valueQuantity><value value="5.00"/></valueQuantity></component><component><valueQuantity><value value="5.0"/></valueQuantity></component></Observation>').resources[0];
      const issues = await run(resource, profile(constraint, 'Observation.component.valueQuantity.value'));
      expect(issues).toHaveLength(1);
      expect(issues[0].path).toBe('Observation.component[1].valueQuantity.value');
      expect(issues[0].code).not.toBe('profile-constraint-evaluation-error');
    });

    it('retains exact values beyond Number precision during constraint evaluation', async () => {
      const resource = parseFhirXml(xml('12345678901234567890.00')).resources[0];
      const rule = { ...constraint, expression: '$this = 12345678901234567890.00 and $this + 0.01 = 12345678901234567890.01' };
      expect(await run(resource, profile(rule))).toEqual([]);
    });

    it('uses original precision from %resource as well as the local primitive', async () => {
      const resource = parseFhirXml(xml('19.00')).resources[0];
      const rule = { ...constraint, expression: "toString() = '19.00' and %resource.valueQuantity.value.toString() = '19.00'" };
      expect(await run(resource, profile(rule))).toEqual([]);
    });

    it('does not reuse a previous validation projection after the input changes', async () => {
      const resource = parseFhirXml(xml('19.00')).resources[0];
      expect(await run(resource, profile())).toEqual([]);
      (resource.valueQuantity as Record<string, unknown>).value = 20;
      const issues = await run(resource, profile());
      expect(issues[0]).toMatchObject({ code: 'profile-constraint-evaluation-error' });
    });
  });

  it('keeps source precision in collected SD constraints and embedded resources', async () => {
    const resource = parseFhirXml('<Bundle xmlns="http://hl7.org/fhir"><entry><resource><Observation><valueQuantity><value value="5.00"/></valueQuantity></Observation></resource></entry></Bundle>').resources[0];
    const issues = await new SDFHIRPathConstraintEvaluator(new ValueSetCache()).evaluateCollectedConstraint({
      constraint: { ...constraint, expression: "toString() = '5.00' and %resource.valueQuantity.value.toString() = '5.00' and %rootResource.resourceType = 'Bundle'" },
      elementPath: 'Bundle.entry.resource.valueQuantity.value', elementTypes: ['decimal'], isRootConstraint: false, minCardinality: 0,
    }, { resource, rootResource: resource, resourceType: 'Bundle', fhirVersion: 'R4', userInvocationTable: {} });
    expect(issues).toEqual([]);
  });

  it.each(['5.00', '5.0'])('preserves %s when a Money slice becomes a datatype pseudo-resource', async literal => {
    const resource = parseFhirXml(`<Invoice xmlns="http://hl7.org/fhir"><totalNet><value value="${literal}"/></totalNet></Invoice>`).resources[0];
    const definition = { ...profile(), type: 'Money', snapshot: { element: [
      { id: 'Money', path: 'Money' }, { id: 'Money.value', path: 'Money.value', type: [{ code: 'decimal' }], constraint: [constraint] },
    ] } };
    const issues = await validateSliceTypeProfileConstraints(resource.totalNet,
      { sliceName: 'amount', min: 0, max: '1', type: [{ code: 'Money', profile: [definition.url] }] },
      'Invoice.totalNet', 'R4', async () => definition, new ConstraintValidator(), resource);
    expect(issues).toHaveLength(literal === '5.00' ? 0 : 1);
    if (issues.length) expect(issues[0]).toMatchObject({ ruleId: constraint.key, path: 'Invoice.totalNet.value' });
  });

  it.each(['5.00', '5.0'])('keeps the decimal %s in profile-discriminator evidence', async literal => {
    await withSliceInstanceEvidence(async () => {
      const resource = parseFhirXml(`<Invoice xmlns="http://hl7.org/fhir"><totalNet><value value="${literal}"/></totalNet></Invoice>`).resources[0];
      const definition = { ...profile(), type: 'Money', snapshot: { element: [
        { id: 'Money', path: 'Money' }, { id: 'Money.value', path: 'Money.value', type: [{ code: 'decimal' }], constraint: [constraint] },
      ] } };
      await prepareDatatypeProfileConformance([resource.totalNet], [
        { sliceName: 'amount', min: 0, max: '1', type: [{ code: 'Money', profile: [definition.url] }] },
      ], { discriminator: [{ type: 'profile', path: '$this' }] }, async () => definition);
      expect(datatypeConformingSlices(resource.totalNet)?.has('amount')).toBe(literal === '5.00');
    });
  });
});

describe("fhirpath-expression-fixer", () => {
  describe('fixKnownInvariantExpression', () => {
    it('guards ras-2 against a prediction without probability', () => {
      expect(fixKnownInvariantExpression(
        'probability is decimal implies (probability as decimal) <= 100',
        'ras-2',
        'R4',
      )).toBe('(probability.exists() and (probability is decimal)) implies ((probability as decimal) <= 100)');
    });

    it('tightens the published que-12 threshold to two conditions', () => {
      expect(fixKnownInvariantExpression(
        'enableWhen.count() > 2 implies enableBehavior.exists()',
        'que-12',
        'R4',
      )).toBe('enableWhen.count() >= 2 implies enableBehavior.exists()');
    });

    it('applies version-specific rewrites only to their FHIR release', () => {
      const r4Offset = "offset.empty() or (when.exists() and ((when in ('C' | 'CM' | 'CD' | 'CV')).not()))";
      expect(fixKnownInvariantExpression(r4Offset, 'tim-9', 'R4')).toContain('.allFalse()');
      expect(fixKnownInvariantExpression(r4Offset, 'tim-9', 'R5')).toBe(r4Offset);
      expect(fixKnownInvariantExpression('x', 'opd-3', 'R5')).toContain('all-resource-types');
      expect(fixKnownInvariantExpression('x', 'opd-3', 'R4')).toContain('ValueSet/resource-types');
    });

    it('guards ref-1 against a Reference without a reference', () => {
      const r4Ref1 = "reference.startsWith('#').not() or (reference.substring(1).trace('url') in %rootResource.contained.id.trace('ids'))";
      expect(fixKnownInvariantExpression(r4Ref1, 'ref-1', 'R4'))
        .toBe(`reference.exists() implies (reference = '#' or (${r4Ref1}))`);
      expect(fixKnownInvariantExpression(`${r4Ref1} or (reference='#' and %rootResource!=%resource)`, 'ref-1', 'R5'))
        .toMatch(/^reference\.exists\(\) implies \(/);
    });

    it('leaves unknown expressions untouched', () => {
      expect(fixKnownInvariantExpression('name.exists()', 'pat-1', 'R4')).toBe('name.exists()');
    });

    it('expands published FSH system aliases in mii-icu-loinc-sct-dgai-ieee11073 without touching literals', () => {
      const published = 'coding.where(system= $loinc ).exists() or coding.where(system= $sct ).exists() or coding.where(system= $dgai).exists() or coding.where(system= $ieee-11073).exists()';
      const fixed = fixKnownInvariantExpression(published, 'mii-icu-loinc-sct-dgai-ieee11073', 'R4');
      expect(fixed).toBe(
        "coding.where(system= 'http://loinc.org' ).exists() or coding.where(system= 'http://snomed.info/sct' ).exists() or coding.where(system= 'http://dgai.de').exists() or coding.where(system= 'urn:iso:std:iso:11073:10101').exists()",
      );
      expect(fixKnownInvariantExpression("coding.where(system='$loinc').exists()", 'mii-icu-loinc-sct-dgai-ieee11073', 'R4'))
        .toBe("coding.where(system='$loinc').exists()");
    });

    it('evaluates mii-icu-loinc-sct-dgai-ieee11073 cleanly in ConstraintValidator without $l parse errors', async () => {
      const elements = [
        { id: 'Observation', path: 'Observation' },
        {
          id: 'Observation.code',
          path: 'Observation.code',
          type: [{ code: 'CodeableConcept' }],
          constraint: [{
            key: 'mii-icu-loinc-sct-dgai-ieee11073',
            severity: 'error' as const,
            human: 'Es muss mindestens ein LOINC, SnomedCT, IEEE-11073 oder DGAI Code vorhanden sein',
            expression: 'coding.where(system= $loinc ).exists() or coding.where(system= $sct ).exists() or coding.where(system= $dgai).exists() or coding.where(system= $ieee-11073).exists()',
          }],
        },
      ];
      const validator = new ConstraintValidator();
      const profileUrl = 'https://www.medizininformatik-initiative.de/fhir/ext/modul-icu/StructureDefinition/mii-pr-icu-parameter-von-beatmung';

      const validIssues = await validator.validate(
        { resourceType: 'Observation', status: 'final', code: { coding: [{ system: 'http://loinc.org', code: '19994-3' }] } },
        elements,
        profileUrl,
      );
      expect(validIssues).toEqual([]);

      const ieeeIssues = await validator.validate(
        { resourceType: 'Observation', status: 'final', code: { coding: [{ system: 'urn:iso:std:iso:11073:10101', code: '151578' }] } },
        elements,
        profileUrl,
      );
      expect(ieeeIssues).toEqual([]);

      const invalidIssues = await validator.validate(
        { resourceType: 'Observation', status: 'final', code: { coding: [{ system: 'https://example.org/other', code: '1' }] } },
        elements,
        profileUrl,
      );
      expect(invalidIssues).toHaveLength(1);
      expect(invalidIssues[0]).toMatchObject({
        severity: 'error',
        ruleId: 'mii-icu-loinc-sct-dgai-ieee11073',
      });
      expect(invalidIssues[0].code).not.toBe('profile-constraint-evaluation-error');
    });
  });

  describe('reference-validator invariant fixes during validation', () => {
    let validator: RecordsValidator;
    let packageRoot: string;

    beforeAll(async () => {
      packageRoot = await createIsolatedConstraintStore(invariantFixerDefinitions());
      validator = new RecordsValidator({ packageCachePath: packageRoot, bundledProfilesPath: packageRoot,
        terminologyPackageDirectories: [], prewarmProfileSource: false, autoDownload: false, enableCaching: true, strictMode: false });
      await validator.waitForInitialization();
      await expectIsolatedConstraintProfilesLoaded(validator, invariantFixerDefinitions());
    }, 120_000);
    afterAll(async () => { await removeIsolatedConstraintStore(packageRoot); });

    const mentions = (key: string) => (issue: { code?: string; message?: string }) =>
      Boolean(issue.code?.includes(key) || issue.message?.includes(`'${key}'`) || issue.message?.includes(`${key}:`));

    const riskAssessment = (prediction: Record<string, unknown>) => ({
      resourceType: 'RiskAssessment',
      id: 'risk',
      status: 'final',
      subject: { reference: 'Patient/p' },
      prediction: [prediction],
    });

    it('accepts a RiskAssessment prediction without probability', async () => {
      const issues = await validator.validate(
        riskAssessment({ outcome: { text: 'stroke' } }),
        'http://hl7.org/fhir/StructureDefinition/RiskAssessment',
        'R4',
      );
      expect(issues.some(issue => ['profile-not-found', 'profile-not-resolved', 'validation-error'].includes(issue.code ?? ''))).toBe(false);
      expect(issues.filter(mentions('ras-2'))).toEqual([]);
    }, 120_000);

    it('still rejects a decimal probability above 100', async () => {
      const issues = await validator.validate(
        riskAssessment({ outcome: { text: 'stroke' }, probabilityDecimal: 150 }),
        'http://hl7.org/fhir/StructureDefinition/RiskAssessment',
        'R4',
      );
      expect(issues.some(issue => ['profile-not-found', 'profile-not-resolved', 'validation-error'].includes(issue.code ?? ''))).toBe(false);
      expect(issues.filter(mentions('ras-2')).map(issue => issue.severity)).toEqual(['error']);
    }, 120_000);

    it('requires enableBehavior once a Questionnaire item has two enableWhen conditions', async () => {
      const issues = await validator.validate(
        {
          resourceType: 'Questionnaire',
          id: 'q',
          status: 'active',
          item: [
            { linkId: 'a', type: 'boolean' },
            { linkId: 'b', type: 'boolean' },
            {
              linkId: 'c',
              type: 'string',
              enableWhen: [
                { question: 'a', operator: '=', answerBoolean: true },
                { question: 'b', operator: '=', answerBoolean: true },
              ],
            },
          ],
        },
        'http://hl7.org/fhir/StructureDefinition/Questionnaire',
        'R4',
      );
      expect(issues.some(issue => ['profile-not-found', 'profile-not-resolved', 'validation-error'].includes(issue.code ?? ''))).toBe(false);
      expect(issues.filter(mentions('que-12')).map(issue => issue.severity)).toEqual(['error']);
    }, 120_000);
  });
});

describe("fhirpath-extension-types", () => {
  const profileUrl = 'https://example.test/StructureDefinition/extension-types';
  const extensionUrl = 'https://example.test/extension/flag';
  const valuePath = `extension('${extensionUrl}').value`;
  type FhirVersion = 'R4' | 'R5' | 'R6';

  const examples = [
    {
      name: 'a true boolean',
      extension: { valueBoolean: true },
      expression: `(${valuePath} as boolean) = true`,
    },
    {
      name: 'a false boolean in a conditional rule',
      extension: { valueBoolean: false },
      expression: `(${valuePath} as boolean) = true implies active = false`,
    },
    {
      name: 'a Coding',
      extension: { valueCoding: { system: 'https://example.test/codes', code: '1' } },
      expression: `(${valuePath} as Coding).code = '1'`,
    },
    {
      name: 'a CodeableConcept',
      extension: { valueCodeableConcept: { coding: [{ code: '1' }] } },
      expression: `(${valuePath} as CodeableConcept).coding.code = '1'`,
    },
    {
      name: 'a nested date',
      extension: { extension: [{ url: 'date', valueDate: '2026-07-01' }] },
      expression: `(extension('${extensionUrl}').extension('date').value as date) = @2026-07-01`,
    },
    {
      name: 'a nested Ratio',
      extension: { extension: [{ url: 'ratio', valueRatio: { numerator: { value: 1 }, denominator: { value: 4 } } }] },
      expression: `(extension('${extensionUrl}').extension('ratio').value as Ratio).numerator.value = 1`,
    },
  ] as const;

  const engines = [
    {
      name: 'ConstraintValidator',
      validate: (resource: { resourceType: string }, elements: ElementDefinition[], fhirVersion: FhirVersion) =>
        new ConstraintValidator().validate(resource, elements, profileUrl, { fhirVersion }),
    },
    {
      name: 'SDFHIRPathExecutor',
      validate: (resource: { resourceType: string }, elements: ElementDefinition[], fhirVersion: FhirVersion) => {
        const structureDef: StructureDefinition = {
          resourceType: 'StructureDefinition', url: profileUrl, name: 'ExtensionTypes',
          status: 'active', kind: 'resource', abstract: false, type: resource.resourceType,
          snapshot: { element: elements },
        };
        return new SDFHIRPathExecutor().execute({
          resource, resourceType: resource.resourceType, structureDef, fhirVersion,
        });
      },
    },
  ];

  function elements(expression: string, path = 'Patient'): ElementDefinition[] {
    return [...(path === 'Patient' ? [] : [{ id: 'Patient', path: 'Patient' }]), {
      id: path, path,
      constraint: [{ key: 'typed-extension', severity: 'error', human: 'Check the extension value', expression }],
    }];
  }

  for (const engine of engines) {
    describe.each(['R4', 'R5', 'R6'] as const)(`${engine.name} %s extension value types`, fhirVersion => {
      it.each(examples)('preserves $name through extension(url)', async example => {
        const resource = {
          resourceType: 'Patient', active: true,
          extension: [{ url: extensionUrl, ...example.extension }],
        };

        expect(await engine.validate(resource, elements(example.expression), fhirVersion)).toEqual([]);
        expect(resource.extension[0]).not.toHaveProperty('value');
      });

      it.each([
        { valueBoolean: false },
        { valueString: 'true' },
        { valueCoding: { code: 'true' } },
      ])('rejects a wrong value or type: %j', async extension => {
        const resource = { resourceType: 'Patient', extension: [{ url: extensionUrl, ...extension }] };

        const issues = await engine.validate(resource, elements(`(${valuePath} as boolean) = true`), fhirVersion);

        expect(issues).toEqual([expect.objectContaining({ ruleId: 'typed-extension', severity: 'error' })]);
      });

      it('preserves primitive-sidecar extensions and their code type without a primitive value', async () => {
        const resource = {
          resourceType: 'Patient',
          _gender: { extension: [{ url: extensionUrl, valueCode: 'unknown' }] },
        };

        expect(await engine.validate(resource, elements(`(gender.${valuePath} as code) = 'unknown'`), fhirVersion)).toEqual([]);
      });

      it('navigates typed extensions from a raw datatype constraint context', async () => {
        const resource = {
          resourceType: 'Patient',
          address: [{ extension: [{ url: extensionUrl, valueCoding: { code: '1' } }] }],
        };

        expect(await engine.validate(resource, elements(`(${valuePath} as Coding).code = '1'`, 'Patient.address'), fhirVersion)).toEqual([]);
      });
    });
  }
});

describe("fhirpath-primitive-comparison", () => {
  const extension = 'http://hl7.org/fhir/StructureDefinition/iso21090-ADXP-additionalLocator';
  const expression = `address.line[1].extension('${extension}').exists() implies address.line[1] = (address.line[1].extension('${extension}').value as string)`;
  const resource = { resourceType: 'Organization', address: [{ line: ['Street 2', 'Ground floor'],
    _line: [null, { extension: [{ url: extension, valueString: 'Ground floor' }] }] }] };
  function profile(rule: string): StructureDefinition {
    return { resourceType: 'StructureDefinition', url: 'http://example.org/Organization', name: 'Organization',
      status: 'active', kind: 'resource', abstract: false, type: 'Organization', snapshot: { element: [{
        id: 'Organization', path: 'Organization', constraint: [{ key: 'primitive-equality', severity: 'error', human: 'Compare actual values', expression: rule }],
      }] } };
  }
  const runners = {
    snapshot: (r: Record<string, unknown>, sd: StructureDefinition) => new SDFHIRPathExecutor().execute({ resource: r, resourceType: 'Organization', structureDef: sd }),
    constraint: (r: Record<string, unknown>, sd: StructureDefinition) => new ConstraintValidator().validate(r, sd.snapshot!.element, sd.url),
  };
  describe.each(Object.entries(runners))('%s primitive equality', (_name, run) => {
    it('compares primitive values while retaining their extension navigation', async () => {
      const before = JSON.stringify(resource); expect(await run(resource, profile(expression))).toEqual([]);
      expect(JSON.stringify(resource)).toBe(before);
    });
    it('still rejects a value that differs from its accompanying extension', async () => {
      const bad = structuredClone(resource); bad.address[0].line[1] = 'Upper floor';
      const issues = await run(bad, profile(expression));
      expect(issues).toContainEqual(expect.objectContaining({ severity: 'error', ruleId: 'primitive-equality' }));
      expect(issues.some(i => i.code === 'profile-constraint-evaluation-error')).toBe(false);
    });
    it('keeps complex-element metadata significant', async () => {
      const r = { resourceType: 'Organization', address: [{ city: 'Berlin', id: 'a' }, { city: 'Berlin', id: 'b' }] };
      expect(await run(r, profile('address[0] != address[1]'))).toEqual([]);
    });
  });

  describe('comparison operand rewrite', () => {
    it.each([
      ["'x' = 'x'", [true]], ["('x' = 'x') and ('Y' != 'y')", [true]],
      ["'a=b' = 'a=b'", [true]], ["'😀' = '😀'", [true]],
      ["1 = 1 and 0.1 + 0.2 = 0.3", [true]], ["(1 | 2) = (1 | 2)", [true]],
      ['{} = {}', []], ['true = (true = false)', [false]],
      ["'a' /* = ignored */ =\n'a'", [true]],
      ["toString() = '{}'", [false]], ["%resource.id = 'a'", [true]],
      ["('a'.substring(0, 1)) = 'a'", [true]],
    ])('preserves literal, collection and nested semantics: %s', (source, expected) => {
      const rewritten = rewritePrimitiveComparisons(source);
      expect(fhirpath.evaluate({}, rewritten, { resource: { id: 'a' } }, getFhirPathModel('R4'), { preciseMath: true,
        userInvocationTable: { recordsComparisonValue: { fn: comparisonValues, arity: { 0: [] }, internalStructures: true } } })).toEqual(expected);
    });
  });
});

describe("fhirpath-sandbox", () => {
  describe('checkFhirpathSandbox — happy path', () => {
    it('accepts the FHIR core dom-3 constraint', () => {
      const dom3 = `contained.contained.empty() and contained.where(('#'+id in (%resource.descendants().reference | %resource.descendants().as(canonical) | %resource.descendants().as(uri) | %resource.descendants().ofType(Reference).reference | %resource.descendants().ofType(Reference).type | %resource.descendants().ofType(Reference).identifier.system | %resource.descendants().ofType(Reference).identifier.value)).not()).empty()`;
      const r = checkFhirpathSandbox(dom3);
      expect(r.ok).toBe(true);
      expect(r.metrics.expressionLength).toBeLessThan(4096);
      expect(r.metrics.functionCallCount).toBeLessThan(64);
      expect(r.metrics.nestingDepth).toBeLessThan(16);
    });

    it('accepts a simple invariant', () => {
      expect(checkFhirpathSandbox('Patient.name.exists()').ok).toBe(true);
    });

    it('accepts the compliesWithProfile-style cardinality check', () => {
      expect(checkFhirpathSandbox(
        "extension.where(url='http://hl7.org/fhir/StructureDefinition/structuredefinition-compliesWithProfile').exists() implies differential.element.where(min > 0).exists()"
      ).ok).toBe(true);
    });
  });

  describe('checkFhirpathSandbox — limits', () => {
    it.each([' ', '\t', '\n', '\r\n', '\f'])('counts calls separated by whitespace %j', separator => {
      const result = checkFhirpathSandbox(`name.where${separator}(true).exists${separator}()`, { functionCallCount: 1 });
      expect(result.ok).toBe(false);
      expect(result.metrics.functionCallCount).toBe(2);
    });

    it('rejects expressions longer than the configured length', () => {
      const big = 'a'.repeat(5000);
      const r = checkFhirpathSandbox(big);
      expect(r.ok).toBe(false);
      expect(r.reason).toMatch(/Expression length/);
      expect(r.metrics.expressionLength).toBe(5000);
    });

    it('rejects too many function calls', () => {
      // 70 nested where()s — pathological by construction
      let expr = 'Patient.name';
      for (let i = 0; i < 70; i++) expr += `.where(family='x')`;
      const r = checkFhirpathSandbox(expr);
      expect(r.ok).toBe(false);
      expect(r.reason).toMatch(/Function-call count/);
      expect(r.metrics.functionCallCount).toBeGreaterThan(64);
    });

    it('rejects deeply nested parentheses', () => {
      // 20 levels deep
      let expr = 'Patient';
      for (let i = 0; i < 20; i++) expr = `(${expr})`;
      const r = checkFhirpathSandbox(expr);
      expect(r.ok).toBe(false);
      expect(r.reason).toMatch(/Nesting depth/);
      expect(r.metrics.nestingDepth).toBe(20);
    });

    it('rejects empty expression', () => {
      expect(checkFhirpathSandbox('').ok).toBe(false);
      expect(checkFhirpathSandbox(undefined as any).ok).toBe(false);
    });

    it('respects custom limits', () => {
      const tight = checkFhirpathSandbox('Patient.name.exists()', {
        functionCallCount: 0,
      });
      expect(tight.ok).toBe(false);
      expect(tight.reason).toMatch(/Function-call count/);
    });
  });

  describe('checkFhirpathSandbox — string-literal awareness', () => {
    it('does not count function-shaped names inside string literals', () => {
      // Three real calls: `where`, `matches`, `exists`. The string contains
      // text that LOOKS like calls (`where(`, `extra(`) but it's quoted.
      const expr = "Patient.where(name.given.matches('where(extra(stuff))')).exists()";
      const r = checkFhirpathSandbox(expr);
      expect(r.ok).toBe(true);
      expect(r.metrics.functionCallCount).toBe(3);
    });

    it('handles backslash-escaped quotes inside string literals', () => {
      const expr = `Patient.name.given.matches('it\\'s ok')`;
      const r = checkFhirpathSandbox(expr);
      expect(r.ok).toBe(true);
    });

    it('counts identifier-paren even with whitespace between them', () => {
      const r = checkFhirpathSandbox('Patient.name.exists ()');
      expect(r.metrics.functionCallCount).toBe(1);
    });
  });

  describe('checkFhirpathSandbox — metrics observability', () => {
    it('returns measured metrics even when accepting', () => {
      const r = checkFhirpathSandbox(
        'Patient.identifier.where(use="official").value.exists()',
      );
      expect(r.ok).toBe(true);
      expect(r.metrics.functionCallCount).toBe(2);
      expect(r.metrics.nestingDepth).toBe(1);
      expect(r.metrics.expressionLength).toBeGreaterThan(0);
    });
  });
});

describe("fhirpath-type-preprocessor-primitive-value", () => {
  const ctx = (
    elementType: string | null,
    resourceType = 'AppointmentResponse',
    fhirVersion?: 'R4' | 'R5' | 'R6',
  ) => ({ elementType, resourceType, rootResourceType: resourceType, ...(fhirVersion ? { fhirVersion } : {}) });

  // NO Basis' inv-1 reads a Reference's uri type as `actor.type.value`; the
  // reference validator takes that as the uri itself, fhirpath.js as nothing.
  describe('`value` read from a primitive the context reaches by path', () => {
    it('becomes the primitive itself outside function arguments', () => {
      expect(preprocessTypeLiterals(
        "extension.where(url = 'http://hl7.no/fhir/StructureDefinition/no-basis-shortnotice').value.exists() and actor.type.value = 'Patient'",
        ctx('AppointmentResponse'),
      )).toBe("extension.where(url = 'http://hl7.no/fhir/StructureDefinition/no-basis-shortnotice').value.exists() and actor.type = 'Patient'");
      expect(preprocessTypeLiterals('birthDate.value < today()', ctx('Patient', 'Patient'))).toBe('birthDate < today()');
    });

    it('keeps the value of complex types, choices, literals and iteration items', () => {
      for (const [expression, type] of [
        ['valueQuantity.value > 5', 'Observation'],
        ['identifier.value.exists()', 'Patient'],
        ["code.text = 'type.value'", 'Observation'],
        ['participant.where(actor.type.value = 1).exists()', 'Appointment'],
      ] as const) {
        expect(preprocessTypeLiterals(expression, ctx(type, type))).toBe(expression);
      }
    });
  });

  describe('System primitive `as` casts', () => {
    it('rewrites System primitive `as` operators and `.as(...)` calls outside literals while preserving `as Date`', () => {
      expect(preprocessTypeLiterals(
        "(address.line[0].extension('http://hl7.org/fhir/StructureDefinition/iso21090-ADXP-streetName').value as String) = 'Musterstr.'",
        ctx('Patient', 'Patient'),
      )).toBe("(address.line[0].extension('http://hl7.org/fhir/StructureDefinition/iso21090-ADXP-streetName').value.ofType(String)) = 'Musterstr.'");

      expect(preprocessTypeLiterals('x as System.String and y.as(Integer) and z as Boolean and dt as DateTime', ctx('Patient', 'Patient')))
        .toBe('x.ofType(String) and y.ofType(Integer) and z.ofType(Boolean) and dt.ofType(DateTime)');

      expect(preprocessTypeLiterals("text = 'value as String' and d as Date", ctx('Observation', 'Observation')))
        .toBe("text = 'value as String' and d as Date");
    });

    it('evaluates rewritten System primitive casts against FHIR extensions and literals', () => {
      const patient = {
        resourceType: 'Patient',
        address: [{
          line: ['Musterstr. 1'],
          _line: [{
            extension: [
              { url: 'http://hl7.org/fhir/StructureDefinition/iso21090-ADXP-streetName', valueString: 'Musterstr.' },
              { url: 'http://example.org/flag', valueBoolean: true },
            ],
          }],
        }],
      };
      const kbvExpr = preprocessTypeLiterals(
        "(address.line[0].extension('http://hl7.org/fhir/StructureDefinition/iso21090-ADXP-streetName').value as String) = 'Musterstr.'",
        ctx('Patient', 'Patient'),
      );
      expect(fhirpath.evaluate(patient, kbvExpr, undefined, fhirpathR4)).toEqual([true]);

      const literalExpr = preprocessTypeLiterals("'hello' as String", ctx('Patient', 'Patient'));
      expect(fhirpath.evaluate(patient, literalExpr, undefined, fhirpathR4)).toEqual(['hello']);

      const mismatchExpr = preprocessTypeLiterals(
        "address.line[0].extension('http://example.org/flag').value as String",
        ctx('Patient', 'Patient'),
      );
      expect(fhirpath.evaluate(patient, mismatchExpr, undefined, fhirpathR4)).toEqual([]);

      const r5Raw = "(address.line[0].extension('http://hl7.org/fhir/StructureDefinition/iso21090-ADXP-streetName').value as String) = 'Musterstr.'";
      const r5Unrewritten = preprocessTypeLiterals(r5Raw, ctx('Patient', 'Patient', 'R5'));
      expect(r5Unrewritten).toBe(r5Raw);
      expect(fhirpath.evaluate(patient, r5Unrewritten, undefined, fhirpathR5)).toEqual([]);

      const r5Lowercase = preprocessTypeLiterals(
        "(address.line[0].extension('http://hl7.org/fhir/StructureDefinition/iso21090-ADXP-streetName').value as string) = 'Musterstr.'",
        ctx('Patient', 'Patient', 'R5'),
      );
      expect(fhirpath.evaluate(patient, r5Lowercase, undefined, fhirpathR5)).toEqual([true]);
    });

    it('propagates scope.fhirVersion when building collected root constraint evaluation plans', () => {
      const builder = new SDFHIRPathCollectedEvaluationPlanBuilder();
      const collected = {
        elementPath: 'Patient',
        constraint: {
          key: 'pat-de-kbv-1',
          severity: 'error' as const,
          human: 'street name check',
          expression: "(address.line[0].extension('http://hl7.org/fhir/StructureDefinition/iso21090-ADXP-streetName').value as String) = 'Musterstr.'",
        },
        isRootConstraint: true,
        minCardinality: 0,
        elementTypes: [],
      };
      const makeScope = (fhirVersion: 'R4' | 'R5'): SDFHIRPathEvaluationScope => ({
        resource: { resourceType: 'Patient' },
        rootResource: { resourceType: 'Patient' },
        resourceType: 'Patient',
        userInvocationTable: {},
        fhirVersion,
      });

      const r4Target = builder.build(collected, makeScope('R4')).resolveTargets()[0];
      expect(r4Target?.expression).toContain('.value.ofType(String)');

      const r5Target = builder.build(collected, makeScope('R5')).resolveTargets()[0];
      expect(r5Target?.expression).toBe(collected.constraint.expression);
    });
  });
});

describe("sd-fhirpath-primitive-context", () => {
  const iso = 'http://hl7.org/fhir/StructureDefinition/iso21090-codedString';
  const alternative = 'https://gematik.de/fhir/vsdm2/StructureDefinition/VSDMISO3166Ergaenzung';
  const constraint: Constraint = {
    key: 'country-code-iso-or-extension-1', severity: 'error', human: 'Exactly one country coding',
    expression: `extension.where(url = '${iso}').exists() != extension.where(url = '${alternative}').exists()`,
  };

  function profile(resourceType: string, rule = constraint, path = `${resourceType}.address.country`): StructureDefinition {
    return {
      resourceType: 'StructureDefinition', url: 'https://example.org/primitive-context',
      name: 'PrimitiveContext', status: 'active', kind: 'resource', abstract: false, type: resourceType,
      snapshot: { element: [{ id: resourceType, path: resourceType }, {
        id: path, path, type: [{ code: 'string' }], constraint: [rule],
      }] },
    };
  }

  describe('primitive invariant contexts', () => {
    it.each(['Patient', 'Organization'])('checks the original VSDM country XOR on %s', async resourceType => {
      for (const urls of [[iso], [alternative], [], [iso, alternative]]) {
        const resource = { resourceType, address: [{ country: 'Deutschland',
          _country: { extension: urls.map(url => ({ url, valueCoding: { code: 'DE' } })) },
        }] };
        const before = JSON.stringify(resource);
        const issues = await new SDFHIRPathExecutor().execute({ resource, resourceType, structureDef: profile(resourceType) });
        expect(issues.filter(issue => issue.ruleId === constraint.key)).toHaveLength(urls.length === 1 ? 0 : 1);
        expect(JSON.stringify(resource)).toBe(before);
      }
    });

    it('preserves scalar semantics alongside extension access', async () => {
      const rule = { ...constraint, expression: "hasValue() and $this = 'Deutschland' and ($this is FHIR.string) and extension.exists()" };
      const issues = await new SDFHIRPathExecutor().execute({
        resource: { resourceType: 'Patient', address: [{ country: 'Deutschland', _country: { extension: [{ url: iso }] } }] },
        resourceType: 'Patient', structureDef: profile('Patient', rule),
      });
      expect(issues).toEqual([]);
    });

    it('keeps array sidecars aligned across null slots', async () => {
      const rule = { ...constraint, expression: "($this = 'C') = extension.exists()" };
      const issues = await new SDFHIRPathExecutor().execute({
        resource: { resourceType: 'Patient', name: [{ given: ['A', null, 'C'], _given: [null, null, { extension: [{ url: iso }] }] }] },
        resourceType: 'Patient', structureDef: profile('Patient', rule, 'Patient.name.given'),
      });
      expect(issues).toEqual([]);
    });

    it('preserves metadata for collected element constraints too', async () => {
      const resource = { resourceType: 'Patient', address: [{ country: 'Deutschland', _country: { extension: [{ url: iso }] } }] };
      const issues = await new SDFHIRPathConstraintEvaluator(new ValueSetCache()).evaluateCollectedConstraint({
        constraint, elementPath: 'Patient.address.country', elementTypes: ['string'], isRootConstraint: false, minCardinality: 0,
      }, { resource, rootResource: resource, resourceType: 'Patient', fhirVersion: 'R4', userInvocationTable: {} });
      expect(issues).toEqual([]);
    });

    it('retains extension-only primitives and does not invent a scalar value', async () => {
      const rule = { ...constraint, expression: 'hasValue().not() and extension.exists()' };
      const issues = await new SDFHIRPathExecutor().execute({
        resource: { resourceType: 'Patient', address: [{ _country: { extension: [{ url: iso }] } }] },
        resourceType: 'Patient', structureDef: profile('Patient', rule),
      });
      expect(issues).toEqual([]);
    });

    it('evaluates extension-only array slots at their original index', async () => {
      const rule = { ...constraint, expression: 'hasValue()' };
      const issues = await new SDFHIRPathExecutor().execute({
        resource: { resourceType: 'Patient', name: [{
          given: ['A', null, 'C'], _given: [null, { extension: [{ url: iso }] }, null],
        }] },
        resourceType: 'Patient', structureDef: profile('Patient', rule, 'Patient.name.given'),
      });
      expect(issues).toHaveLength(1);
      expect(issues[0].path).toBe('Patient.name[0].given[1]');
    });

    it('retains primitive metadata in the slice-aware constraint validator', async () => {
      const sd = profile('Patient');
      const issues = await new ConstraintValidator().validate({
        resourceType: 'Patient', address: [{ country: 'Deutschland', _country: { extension: [{ url: iso }] } }],
      }, sd.snapshot!.element, sd.url);
      expect(issues).toEqual([]);
    });
  });
});

describe("sd-fhirpath-root-context", () => {
  const executor = new SDFHIRPathExecutor();

  describe('SDFHIRPathExecutor resource-root variables', () => {
    it('keeps Bundle-owned resource-element constraints in the Bundle scope', async () => {
      const structureDef: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/bundle-context',
        name: 'BundleContext',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Bundle',
        snapshot: {
          element: [
            { id: 'Bundle', path: 'Bundle' },
            {
              id: 'Bundle.entry.resource',
              path: 'Bundle.entry.resource',
              type: [{ code: 'Resource' }],
              constraint: [{
                key: 'variables-test',
                severity: 'error',
                human: 'Check context variables are set correctly',
                expression: "%context.type().name = 'Patient' and %resource.type().name = 'Bundle' and %rootResource.type().name = 'Bundle' and %resource.entry.count() = 2",
              }],
            },
          ],
        },
      };

      const issues = await executor.execute({
        resource: {
          resourceType: 'Bundle',
          type: 'collection',
          entry: [
            { resource: { resourceType: 'Patient', gender: 'male' } },
            { resource: { resourceType: 'Patient', gender: 'female' } },
          ],
        },
        resourceType: 'Bundle',
        structureDef,
        fhirVersion: 'R4',
      });

      expect(issues.filter(issue => issue.ruleId === 'variables-test')).toHaveLength(0);
    });

    it('binds resource to the nearest contained resource for nested datatype constraints', async () => {
      const structureDef: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/contained-context',
        name: 'ContainedContext',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        snapshot: {
          element: [
            { id: 'Patient', path: 'Patient' },
            {
              id: 'Patient.contained', path: 'Patient.contained', type: [{ code: 'Resource' }],
              constraint: [{
                key: 'contained-element-context', severity: 'error', human: 'Check the resource-element owner',
                expression: "%context.type().name = 'Practitioner' and %resource.type().name = 'Patient' and %rootResource.type().name = 'Patient' and %resource.contained.id = 'practitioner-1'",
              }],
            },
            {
              id: 'Patient.contained.name',
              path: 'Patient.contained.name',
              type: [{ code: 'HumanName' }],
              constraint: [{
                key: 'contained-context',
                severity: 'error',
                human: 'Check context variables are set correctly',
                expression: "%context.type().name = 'HumanName' and %resource.type().name = 'Practitioner' and %rootResource.type().name = 'Patient'",
              }],
            },
          ],
        },
      };

      const issues = await executor.execute({
        resource: {
          resourceType: 'Patient',
          contained: [{
            resourceType: 'Practitioner',
            id: 'practitioner-1',
            name: [{ text: 'Dr Malaprop' }],
          }],
        },
        resourceType: 'Patient',
        structureDef,
        fhirVersion: 'R4',
      });

      expect(issues).toHaveLength(0);
    });

    it('preserves the outer root when validating a contained resource recursively', async () => {
      const structureDef: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/contained-practitioner-context',
        name: 'ContainedPractitionerContext',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Practitioner',
        snapshot: {
          element: [
            { id: 'Practitioner', path: 'Practitioner' },
            {
              id: 'Practitioner.name',
              path: 'Practitioner.name',
              type: [{ code: 'HumanName' }],
              constraint: [{
                key: 'recursive-contained-context',
                severity: 'error',
                human: 'Check recursive contained-resource context variables',
                expression: "%context.type().name = 'HumanName' and %resource.type().name = 'Practitioner' and %rootResource.type().name = 'Patient'",
              }],
            },
          ],
        },
      };

      const issues = await executor.execute({
        resource: {
          resourceType: 'Practitioner',
          id: 'practitioner-1',
          name: [{ text: 'Dr Malaprop' }],
        },
        rootResource: {
          resourceType: 'Patient',
          contained: [{
            resourceType: 'Practitioner',
            id: 'practitioner-1',
            name: [{ text: 'Dr Malaprop' }],
          }],
        },
        resourceType: 'Practitioner',
        structureDef,
        fhirVersion: 'R4',
      });

      expect(issues.filter(issue => issue.ruleId === 'recursive-contained-context')).toHaveLength(0);
    });

    it('keeps resource and rootResource distinct when the scoped value is not a resource', async () => {
      const structureDef: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/extension-context',
        name: 'ExtensionContext',
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        type: 'Extension',
        snapshot: {
          element: [
            { id: 'Extension', path: 'Extension' },
            {
              id: 'Extension.url',
              path: 'Extension.url',
              type: [{ code: 'uri' }],
              constraint: [{
                key: 'extension-root-context',
                severity: 'error',
                human: 'Check datatype resource-root context variables',
                expression: "%context.type().name = 'uri' and %resource.type().name = 'Extension' and %rootResource.type().name = 'Patient'",
              }],
            },
          ],
        },
      };

      const issues = await executor.execute({
        resource: { url: 'http://example.org/fhir/StructureDefinition/example' },
        rootResource: { resourceType: 'Patient', id: 'patient-1' },
        resourceType: 'Extension',
        structureDef,
        fhirVersion: 'R4',
      });

      expect(issues.filter(issue => issue.ruleId === 'extension-root-context')).toHaveLength(0);
    });

    it('resolves same-type contained scopes from the current resource before the outer root', async () => {
      const structureDef: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/nested-contained-context',
        name: 'NestedContainedContext',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        snapshot: {
          element: [
            { id: 'Patient', path: 'Patient' },
            {
              id: 'Patient.contained',
              path: 'Patient.contained',
              type: [{ code: 'Resource' }],
              constraint: [{
                key: 'same-type-contained-context',
                severity: 'error',
                human: 'Check same-type contained context variables',
                expression: "%context.type().name = 'Organization' and %resource.type().name = 'Patient' and %resource.id = 'patient-contained' and %rootResource.id = 'patient-root' and %rootResource.type().name = 'Patient'",
              }],
            },
          ],
        },
      };
      const containedPatient = {
        resourceType: 'Patient',
        id: 'patient-contained',
        contained: [{ resourceType: 'Organization', id: 'organization-1' }],
      };

      const issues = await executor.execute({
        resource: containedPatient,
        focusResource: containedPatient,
        rootResource: {
          resourceType: 'Patient',
          id: 'patient-root',
          contained: [containedPatient],
        },
        resourceType: 'Patient',
        structureDef,
        fhirVersion: 'R4',
      });

      expect(issues.filter(issue => issue.ruleId === 'same-type-contained-context')).toHaveLength(0);
    });
  });
});
