import { describe, expect, it, vi } from 'vitest';
import type { ElementDefinition } from '../../core/structure-definition-types';
import { createConformsToFunction } from '../fhirpath-conforms-to';
import { precomputeProfileConformance } from '../sd-fhirpath-profile-conformance';

// CH EPR's DocumentReference must conform to IHE MHD's, which the instances
// inside a ProvideBundle do not declare.
const MHD_DOCUMENT_REFERENCE = 'https://profiles.ihe.net/ITI/MHD/StructureDefinition/IHE.MHD.Comprehensive.DocumentReference';
const chMhd = [{
  id: 'DocumentReference',
  path: 'DocumentReference',
  constraint: [{ key: 'ch-mhd', severity: 'error', human: 'conform to MHD', expression: `conformsTo('${MHD_DOCUMENT_REFERENCE}')` }],
}] as ElementDefinition[];

describe('conformance established before invariants are evaluated', () => {
  it('checks the resource and the resources it holds against the profiles conformsTo() names', async () => {
    const documentReference = { resourceType: 'DocumentReference', status: 'current' };
    const bundle = { resourceType: 'Bundle', entry: [{ resource: documentReference }, { resource: { resourceType: 'Binary' } }] };
    const check = vi.fn(async (resource: Record<string, unknown>) =>
      (resource.resourceType === 'DocumentReference' ? true : undefined));

    const established = await precomputeProfileConformance(chMhd, bundle, check);

    expect(check).toHaveBeenCalledTimes(3);
    expect(established?.(documentReference, MHD_DOCUMENT_REFERENCE)).toBe(true);
    expect(established?.(bundle, MHD_DOCUMENT_REFERENCE)).toBeUndefined();
  });

  it('checks nothing for invariants that do not call conformsTo()', async () => {
    const check = vi.fn();
    const elements = [{ id: 'Patient', path: 'Patient', constraint: [{ key: 'x', severity: 'error', human: 'x', expression: 'name.exists()' }] }];

    await expect(precomputeProfileConformance(elements as ElementDefinition[], { resourceType: 'Patient' }, check)).resolves.toBeUndefined();
    expect(check).not.toHaveBeenCalled();
  });

  it('requires an established verdict regardless of declared profiles', () => {
    const documentReference = { resourceType: 'DocumentReference', meta: { profile: ['http://fhir.ch/ig/ch-epr-fhir/StructureDefinition/ch-mhd-documentreference-comprehensive'] } };
    const conformsTo = (established?: (resource: object) => boolean | undefined) =>
      createConformsToFunction(established).fn([documentReference], MHD_DOCUMENT_REFERENCE);

    expect(conformsTo(() => true)).toEqual([true]);
    expect(conformsTo(() => false)).toEqual([false]);
    expect(() => conformsTo(() => undefined)).toThrow('could not be established');
    expect(() => conformsTo()).toThrow('could not be established');
  });

  it('visits deeply nested resources once and tolerates shared nodes and cycles', async () => {
    const patient = { resourceType: 'Patient' };
    const wrap = (resource: object) => ({ resourceType: 'Bundle', entry: [{ resource }] });
    const root = { ...wrap(wrap(wrap(patient))), contained: [patient], cycle: {} };
    root.cycle = root;
    const check = vi.fn(async (node: Record<string, unknown>) => node !== patient);
    const lookup = await precomputeProfileConformance(chMhd, root, check);
    expect(check).toHaveBeenCalledTimes(4);
    expect(lookup?.(patient, MHD_DOCUMENT_REFERENCE)).toBe(false);
  });

  it('makes a capture limit explicit for an unvisited node', async () => {
    const patient = { resourceType: 'Patient', meta: { profile: [MHD_DOCUMENT_REFERENCE] } };
    const root = { resourceType: 'Bundle', padding: Array.from({ length: 10_001 }, () => ({})),
      entry: [{ resource: patient }] };
    const lookup = await precomputeProfileConformance(chMhd, root, async () => true);
    expect(() => lookup?.(patient, MHD_DOCUMENT_REFERENCE)).toThrow('capture limit');
    expect(lookup?.(root, MHD_DOCUMENT_REFERENCE)).toBe(true);
  });
});
