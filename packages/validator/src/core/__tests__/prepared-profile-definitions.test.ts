import { describe, expect, it, vi } from 'vitest';
import { PreparedProfileDefinitions, copyPreparedProfileDefinition, prepareFileProfileDefinition,
  preparedProfileDefinitionKey, preparedProfileBasis, leasePreparedProfileDefinition,
  profileDefinitionMetadataKey, sealPreparedProfileDefinition } from '../prepared-profile-definitions.js';
import { definitionContentHash } from '../profile-definition-metadata.js';
import { recordProfilePackageProvenance, lookupProfilePackageProvenance } from '../../package/canonical-pin-provenance.js';
import { recordElementTypeProfileSource, elementTypeProfileSource } from '../../package/element-profile-reference-provenance.js';
import { recordNumberSource } from '../../input/number-source.js';
import { sanitizeProfile } from '../sd-loader-profile-sanitizer.js';
import type { StructureDefinition } from '../structure-definition-types.js';

const profile = (): StructureDefinition => ({ resourceType: 'StructureDefinition', url: 'https://example.test/Identifier',
  version: '1', type: 'Identifier', snapshot: { element: [
    { id: 'Identifier', path: 'Identifier', type: [{ code: 'Identifier', profile: ['https://example.test/Child'] }] },
    { id: 'Identifier.system', path: 'Identifier.system', min: 1, max: '1' },
  ] } });

describe('owned profile definitions', () => {
  it('owns exact copies and leaves caller metadata mutable', () => {
    const input = profile();
    input.snapshot!.element[0].constraint = [{ key: 'pd-1', severity: 'error', human: 'contact', expression: 'telecom or endpoint' }];
    const definitions = new PreparedProfileDefinitions();
    const prepared = definitions.prepare(input);
    expect(prepared).not.toBe(input);
    expect(prepared.snapshot!.element[0].constraint![0].expression).toBe('telecom or endpoint');
    expect(input.snapshot!.element[0].constraint![0].expression).toBe('telecom or endpoint');
    expect(definitions.prepare(input)).toBe(prepared);
    expect(definitions.owns(prepared)).toBe(true);
    input.snapshot!.element[1].min = 2;
    expect(prepared.snapshot!.element[1].min).toBe(1);
    expect(definitions.prepare(input).snapshot!.element[1].min).toBe(2);
  });

  it('isolates reference origins between file lookups while sharing immutable content', () => {
    const template = prepareFileProfileDefinition(profile());
    const first = copyPreparedProfileDefinition(template);
    const second = copyPreparedProfileDefinition(template);
    expect(first.snapshot!.element[1]).toBe(second.snapshot!.element[1]);
    expect(first.snapshot!.element[0].type![0]).not.toBe(second.snapshot!.element[0].type![0]);
    const before = preparedProfileDefinitionKey(first);
    recordProfilePackageProvenance(first, 'example.ig#1', '/packages/example.ig#1/package');
    recordElementTypeProfileSource(first.snapshot!.element[0].type![0], first);
    expect(preparedProfileDefinitionKey(first)).not.toBe(before);
    expect(preparedProfileDefinitionKey(second)).toBe(before);
    expect(elementTypeProfileSource(second.snapshot!.element[0].type![0])).toBeUndefined();
    first.version = '2';
    expect(preparedProfileDefinitionKey(first)).toBeUndefined();
    Object.freeze(first);
    expect(preparedProfileDefinitionKey(first)).toBeUndefined();
    expect(second.version).toBe('1');
  });

  it('retains issued provenance and detaches the referencing source', () => {
    const input = profile();
    const source = { url: 'https://example.test/Parent', version: '1' };
    recordProfilePackageProvenance(input, 'example.ig#1', '/packages/example.ig#1/package');
    recordProfilePackageProvenance(source, 'example.parent#2', '/packages/example.parent#2/package');
    recordElementTypeProfileSource(input.snapshot!.element[0].type![0], source);
    const prepared = new PreparedProfileDefinitions().prepare(input);
    expect(lookupProfilePackageProvenance(prepared)).toEqual({ name: 'example.ig', version: '1' });
    const copiedSource = elementTypeProfileSource(prepared.snapshot!.element[0].type![0]);
    expect(copiedSource).not.toBe(source);
    source.version = 'changed';
    expect(copiedSource?.version).toBe('1');
    expect(lookupProfilePackageProvenance(copiedSource!)).toEqual({ name: 'example.parent', version: '2' });
  });

  it('declines unsupported inputs without invoking accessors', () => {
    const input = profile();
    const get = vi.fn(() => 2);
    Object.defineProperty(input.snapshot!.element[1], 'min', { get, enumerable: true });
    const definitions = new PreparedProfileDefinitions();
    expect(definitions.prepare(input)).toBe(input);
    expect(get).not.toHaveBeenCalled();
    const proxy = new Proxy(profile(), { get: () => { throw new Error('not inspected'); } });
    expect(definitions.prepare(proxy)).toBe(proxy);
    const oversized = { ...profile(), description: 'x'.repeat(2 * 1024 * 1024 + 1) };
    expect(definitions.prepare(oversized)).toBe(oversized);
  });

  it('leaves lexical number metadata on its original path', () => {
    const input = profile();
    recordNumberSource(input.snapshot!.element[1], 'min', '1.0', 1);
    expect(new PreparedProfileDefinitions().prepare(input)).toBe(input);
  });

  it('applies loader corrections at the original phase without mutating prepared input', () => {
    const input = profile();
    input.snapshot!.element[0].constraint = [{ key: 'pd-1', severity: 'error', human: 'contact', expression: 'telecom or endpoint' }];
    const prepared = new PreparedProfileDefinitions().prepare(input);
    expect(prepared.snapshot!.element[0].constraint![0].expression).toBe('telecom or endpoint');
    const sanitized = sanitizeProfile(prepared);
    expect(sanitized.snapshot!.element[0].constraint![0].expression).toBe('telecom.exists() or endpoint.exists()');
    expect(prepared.snapshot!.element[0].constraint![0].expression).toBe('telecom or endpoint');
    expect(sanitizeProfile(sanitized)).toBe(sanitized);
    expect(preparedProfileDefinitionKey(sanitized)).toBeDefined();
  });

  it('keeps selection leases separate from interning immutable bodies', () => {
    const definitions = new PreparedProfileDefinitions();
    const prepared = definitions.prepare(profile());
    const basis = {};
    const leased = leasePreparedProfileDefinition(prepared, basis) as StructureDefinition;
    expect(preparedProfileBasis(leased)).toBe(basis);
    expect(preparedProfileBasis(prepared)).toBeUndefined();
    definitions.clear();
    expect(definitions.prepare(profile())).not.toBe(prepared);
  });

  it('seals prepared definitions without deep cloning and enforces deep-freeze immutability', () => {
    const template = prepareFileProfileDefinition(profile());
    expect(sealPreparedProfileDefinition(template)).toBe(template);

    const copied = copyPreparedProfileDefinition(template);
    expect(Object.isFrozen(copied)).toBe(false);
    const sealed = sealPreparedProfileDefinition(copied);
    expect(Object.isFrozen(sealed)).toBe(true);
    expect(Object.isFrozen(sealed.snapshot)).toBe(true);
    expect(Object.isFrozen(sealed.snapshot!.element)).toBe(true);
    expect(Object.isFrozen(sealed.snapshot!.element[1])).toBe(true);
    expect(sealed.snapshot!.element[1]).toBe(template.snapshot!.element[1]);
    expect(() => {
      (sealed.snapshot!.element[1] as { min?: number }).min = 99;
    }).toThrow(TypeError);

    const noTypeRefs: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'https://example.test/Plain',
      version: '1',
      type: 'Patient',
      snapshot: { element: [{ id: 'Patient', path: 'Patient', min: 0, max: '*' }] },
    };
    const plainTemplate = prepareFileProfileDefinition(noTypeRefs);
    const plainCopy = copyPreparedProfileDefinition(plainTemplate);
    expect(plainCopy).not.toBe(plainTemplate);
    expect(plainCopy.snapshot).toBe(plainTemplate.snapshot);
    expect(Object.isFrozen(plainCopy.snapshot!.element[0])).toBe(true);
  });

  it('produces identical canonical hashes across frozen, unfrozen, new-Array, and decoded forms', () => {
    const unfrozen = profile();
    const frozen = structuredClone(unfrozen);
    Object.freeze(frozen.snapshot!.element[0].type);
    Object.freeze(frozen.snapshot!.element);
    Object.freeze(frozen);

    const allocated = profile();
    const allocatedTypes = new Array<{ code: string; profile: string[] }>(1);
    allocatedTypes[0] = { code: 'Identifier', profile: ['https://example.test/Child'] };
    allocated.snapshot!.element[0].type = allocatedTypes;

    const hashUnfrozen = definitionContentHash(unfrozen);
    expect(hashUnfrozen).toBeDefined();
    expect(definitionContentHash(frozen)).toBe(hashUnfrozen);
    expect(definitionContentHash(allocated)).toBe(hashUnfrozen);

    const decoded = prepareFileProfileDefinition(profile());
    expect(preparedProfileDefinitionKey(decoded)).toBe(profileDefinitionMetadataKey(profile()));
  });
});
