import { describe, expect, it } from 'vitest';
import { captureProfileTransferAuthority, restoreProfileTransferAuthority,
  captureProfileReferenceAuthority, restoreProfileReferenceAuthority } from './profile-transfer.js';
import { lookupProfilePackageProvenance, recordProfilePackageProvenance } from '../package/canonical-pin-provenance.js';
import { elementTypeProfileSource, elementTypeTargetProfileSource,
  recordElementTypeProfileSource, recordElementTypeTargetProfileSource } from '../package/element-profile-reference-provenance.js';

const profile = () => ({ resourceType: 'StructureDefinition', url: 'urn:profile:Patient', version: '1',
  snapshot: { element: [{ id: 'Patient.subject', path: 'Patient.subject', type: [{ code: 'Reference',
    profile: ['urn:profile:Reference'], targetProfile: ['urn:profile:Target'] }] }] } });

describe('trusted profile authority transfer', () => {
  it('retains a parent identity origin and rejects mismatched or malformed reference sidecars', () => {
    const parent = { url: 'urn:profile:parent', version: '1' };
    recordProfilePackageProvenance(parent, 'fixture.parent#2.0.0');
    const authority = captureProfileReferenceAuthority(parent)!;
    const copied = structuredClone(parent);
    expect(lookupProfilePackageProvenance(copied)).toBeNull();
    restoreProfileReferenceAuthority(copied, authority);
    expect(lookupProfilePackageProvenance(copied)).toEqual({ name: 'fixture.parent', version: '2.0.0' });
    expect(() => restoreProfileReferenceAuthority({ ...parent, version: '2' }, authority)).toThrow('identity');
    expect(() => restoreProfileReferenceAuthority({}, '{}')).toThrow('origin');
    expect(() => restoreProfileReferenceAuthority(null, authority)).toThrow('authority');
    expect(captureProfileReferenceAuthority(undefined)).toBeUndefined();
  });
  it('retains issued root and inherited element origins across a structured clone without changing FHIR JSON', () => {
    const original = profile();
    recordProfilePackageProvenance(original, 'fixture.owner#1.0.0', '/fixture/owner');
    const inherited = { url: 'urn:profile:Base', version: '2' };
    recordProfilePackageProvenance(inherited, 'fixture.base#2.0.0', '/fixture/base');
    const type = original.snapshot.element[0].type[0];
    recordElementTypeProfileSource(type, inherited);
    recordElementTypeTargetProfileSource(type, original);
    const copied = structuredClone(original);
    expect(lookupProfilePackageProvenance(copied)).toBeNull();
    const authority = captureProfileTransferAuthority(original)!;
    restoreProfileTransferAuthority(copied, authority);
    expect(lookupProfilePackageProvenance(copied)).toEqual({ name: 'fixture.owner', version: '1.0.0' });
    const copiedType = copied.snapshot.element[0].type[0];
    expect(lookupProfilePackageProvenance(elementTypeProfileSource(copiedType)!))
      .toEqual({ name: 'fixture.base', version: '2.0.0' });
    expect(lookupProfilePackageProvenance(elementTypeTargetProfileSource(copiedType)!))
      .toEqual({ name: 'fixture.owner', version: '1.0.0' });
    expect(captureProfileTransferAuthority(copied)).toBe(authority);
    expect(JSON.stringify(copied)).toBe(JSON.stringify(original));
  });

  it('never infers package ownership from submitted JSON or a matching profile identity', () => {
    const owned = profile();
    recordProfilePackageProvenance(owned, 'fixture.owner#1.0.0');
    const unowned = structuredClone(owned);
    const authority = captureProfileTransferAuthority(unowned)!;
    restoreProfileTransferAuthority(unowned, authority);
    expect(lookupProfilePackageProvenance(unowned)).toBeNull();
    expect(elementTypeProfileSource(unowned.snapshot.element[0].type[0])).toBeUndefined();
    expect(captureProfileTransferAuthority({ resourceType: 'Patient' })).toBeUndefined();
  });

  it('rejects mismatched identities, malformed sidecars and misplaced reference origins', () => {
    const authority = captureProfileTransferAuthority(profile())!;
    expect(() => restoreProfileTransferAuthority({ ...profile(), version: '2' }, authority)).toThrow('identity');
    expect(() => restoreProfileTransferAuthority(profile(), '{}')).toThrow('authority');
    expect(() => restoreProfileTransferAuthority({ ...profile(), snapshot: { element: [] } }, authority)).toThrow('authority');
    expect(() => restoreProfileTransferAuthority({ resourceType: 'Patient' }, authority)).toThrow('authority');
  });
});
