import { describe, expect, it, vi } from 'vitest';
import { prepareValidatedProfileConformance } from '../slice-validated-conformance';
import { matchDiscriminator } from '../slice-discriminator-matcher';
import { codingMatchesBindingCodes, matchesPattern } from '../slice-utils';
import type { SliceDefinition } from '../slice-types';
import type { SlicingDefinition, StructureDefinition } from '../../core/structure-definition-types';

// IPS 2.0.0 slices Bundle.entry by the profile each resource conforms to;
// its pregnancy observations overlap, so one Observation can match two.
const IPS = 'http://hl7.org/fhir/uv/ips/StructureDefinition/';
const typeByProfile: Record<string, string> = {
  [`${IPS}Observation-pregnancy-edd-uv-ips`]: 'Observation',
  [`${IPS}Observation-pregnancy-outcome-uv-ips`]: 'Observation',
  [`${IPS}Patient-uv-ips`]: 'Patient',
};
const resolveProfile = async (url: string) => (typeByProfile[url] ? { type: typeByProfile[url] } : null);

const slicing: SlicingDefinition = { discriminator: [{ type: 'profile', path: 'resource' }], rules: 'open' };
const entrySlice = (sliceName: string, ...profiles: string[]): SliceDefinition => ({
  sliceName,
  path: 'Bundle.entry',
  min: 0,
  max: '*',
  childTypes: new Map([['resource', [{ code: 'Resource', profile: profiles }]]]),
});
const edd = entrySlice('observation-pregnancy-edd', `${IPS}Observation-pregnancy-edd-uv-ips`);
const outcome = entrySlice('observation-pregnancy-outcome', `${IPS}Observation-pregnancy-outcome-uv-ips`);
const patient = entrySlice('patient', `${IPS}Patient-uv-ips`);
const slices = [edd, outcome, patient];
const matches = (entry: unknown, slice: SliceDefinition) =>
  matchDiscriminator(entry, slice, slicing.discriminator![0], null, matchesPattern, codingMatchesBindingCodes, slices);

describe('slices placed by validation against their profiles', () => {
  it('match every slice whose profile the resource conforms to, whatever it declares', async () => {
    const observation = { resourceType: 'Observation', meta: { profile: [`${IPS}Observation-pregnancy-edd-uv-ips`] } };
    const entry = { resource: observation };

    const prepared = await prepareValidatedProfileConformance([entry], slices, slicing, resolveProfile, async () => true);

    expect(matches(entry, prepared[0])).toBe(true);
    expect(matches(entry, prepared[1])).toBe(true);
    expect(matches(entry, prepared[2])).toBe(false);
  });

  it('match no slice whose profile the resource fails, even the one it declares', async () => {
    const observation = { resourceType: 'Observation', meta: { profile: [`${IPS}Observation-pregnancy-edd-uv-ips`] } };
    const entry = { resource: observation };

    const prepared = await prepareValidatedProfileConformance([entry], slices, slicing, resolveProfile, async () => false);

    expect(matches(entry, prepared[0])).toBe(false);
    expect(prepared[0].validatedProfileConformance?.(observation, [`${IPS}Observation-pregnancy-edd-uv-ips`])).toBe(false);
  });

  it('keeps parallel evaluations of the same resource and slice independent', async () => {
    const resource = { resourceType: 'Observation' };
    const entry = { resource };
    const [accepting, rejecting, unavailable] = await Promise.all([
      prepareValidatedProfileConformance([entry], slices, slicing, resolveProfile, async () => true),
      prepareValidatedProfileConformance([entry], slices, slicing, resolveProfile, async () => false),
      prepareValidatedProfileConformance([entry], slices, slicing, resolveProfile, undefined),
    ]);
    expect(matches(entry, accepting[0])).toBe(true);
    expect(matches(entry, rejecting[0])).toBe(false);
    expect(unavailable[0].validatedProfileConformance?.(resource, [`${IPS}Observation-pregnancy-edd-uv-ips`])).toBeUndefined();
    expect(edd.validatedProfileConformance).toBeUndefined();
  });


  it('leave a slice to the declaration where validation cannot decide', async () => {
    const observation = { resourceType: 'Observation', meta: { profile: [`${IPS}Observation-pregnancy-edd-uv-ips`] } };
    const entry = { resource: observation };

    const prepared = await prepareValidatedProfileConformance([entry], slices, slicing, resolveProfile, async () => undefined);

    expect(prepared[0].validatedProfileConformance?.(observation, [`${IPS}Observation-pregnancy-edd-uv-ips`])).toBeUndefined();
    expect(matches(entry, prepared[0])).toBe(true);
  });
});

describe('slices placed by validating the resource a reference resolves to', () => {
  // CH Lab-Order: Composition.section.entry is sliced by the profile of what
  // each entry resolves to.
  const CH = 'http://fhir.ch/ig/ch-lab-order/StructureDefinition/';
  const resolveProfile = async (url: string) => (url === `${CH}ch-lab-order-servicerequest` ? { type: 'ServiceRequest' } : null);
  const resolveSlicing: SlicingDefinition = { discriminator: [{ type: 'profile', path: 'resolve()' }], rules: 'open' };
  const serviceRequestSlice: SliceDefinition = {
    sliceName: 'ServiceRequest', path: 'Composition.section.entry', min: 1, max: '*',
    type: [{ code: 'Reference', targetProfile: [`${CH}ch-lab-order-servicerequest`] }],
  };
  const serviceRequest = { resourceType: 'ServiceRequest', id: 'sr-0', meta: { profile: [`${CH}ch-lab-order-servicerequest`] } };
  const resolver = (reference: string) => (reference === 'ServiceRequest/sr-0' ? serviceRequest : null);
  const matchesSlice = (entry: unknown, slice: SliceDefinition) => matchDiscriminator(entry, slice, resolveSlicing.discriminator![0],
    resolver, matchesPattern, codingMatchesBindingCodes, [serviceRequestSlice]);

  it('leaves out an entry whose target fails the profile it declares', async () => {
    const entry = { reference: 'ServiceRequest/sr-0' };
    const prepared = await prepareValidatedProfileConformance([entry], [serviceRequestSlice], resolveSlicing, resolveProfile, async () => false, resolver);

    expect(matchesSlice(entry, prepared[0])).toBe(false);
  });
});

describe('fast-path local rejection and within-invocation deduplication', () => {
  const eddProfile = `${IPS}Observation-pregnancy-edd-uv-ips`;
  const outcomeProfile = `${IPS}Observation-pregnancy-outcome-uv-ips`;
  const eddSd: Pick<StructureDefinition, 'type' | 'url' | 'fhirVersion' | 'snapshot'> = {
    type: 'Observation',
    url: eddProfile,
    fhirVersion: '4.0.1',
    snapshot: {
      element: [
        { id: 'Observation', path: 'Observation', min: 0, max: '*' },
        { id: 'Observation.status', path: 'Observation.status', min: 1, max: '1', fixedCode: 'final' },
        {
          id: 'Observation.code',
          path: 'Observation.code',
          min: 1,
          max: '1',
          patternCodeableConcept: { coding: [{ system: 'http://loinc.org', code: '11778-8' }] },
        },
        { id: 'Observation.value[x]', path: 'Observation.value[x]', min: 1, max: '1' },
        { id: 'Observation.component', path: 'Observation.component', min: 0, max: '0' },
      ],
    },
  };
  const sliceConstrainedSd: Pick<StructureDefinition, 'type' | 'url' | 'fhirVersion' | 'snapshot'> = {
    type: 'Observation',
    url: outcomeProfile,
    fhirVersion: '4.0.1',
    snapshot: {
      element: [
        { id: 'Observation', path: 'Observation', min: 0, max: '*' },
        { id: 'Observation.code', path: 'Observation.code', min: 1, max: '1' },
        { id: 'Observation.code.coding', path: 'Observation.code.coding', min: 1, max: '*' },
        { id: 'Observation.code.coding:loinc', path: 'Observation.code.coding', sliceName: 'loinc', min: 1, max: '1' },
        { id: 'Observation.code.coding:loinc.system', path: 'Observation.code.coding.system', min: 1, max: '1', fixedUri: 'http://loinc.org' },
        { id: 'Observation.code.coding:loinc.code', path: 'Observation.code.coding.code', min: 1, max: '1', fixedCode: '63893-2' },
      ],
    },
  };
  const resolveWithSnapshots = async (url: string) =>
    url === eddProfile ? eddSd : url === outcomeProfile ? sliceConstrainedSd : null;

  it('skips conformsTo when unsliced pattern, fixed, or cardinality constraints conclusively reject', async () => {
    const wrongCode = { resourceType: 'Observation', status: 'final', code: { coding: [{ system: 'http://loinc.org', code: '99999-9' }] }, valueDateTime: '2026-01-01' };
    const wrongStatus = { resourceType: 'Observation', status: 'preliminary', code: { coding: [{ system: 'http://loinc.org', code: '11778-8' }] }, valueDateTime: '2026-01-01' };
    const missingValue = { resourceType: 'Observation', status: 'final', code: { coding: [{ system: 'http://loinc.org', code: '11778-8' }] } };
    const forbiddenComponent = { resourceType: 'Observation', status: 'final', code: { coding: [{ system: 'http://loinc.org', code: '11778-8' }] }, valueDateTime: '2026-01-01', component: [{ code: { text: 'extra' } }] };
    const conformsTo = vi.fn(async () => true);

    const entries = [wrongCode, wrongStatus, missingValue, forbiddenComponent].map(resource => ({ resource }));
    const prepared = await prepareValidatedProfileConformance(
      entries, [edd], slicing, resolveWithSnapshots, conformsTo, null, true, 'R4',
    );

    expect(conformsTo).not.toHaveBeenCalled();
    for (const resource of [wrongCode, wrongStatus, missingValue, forbiddenComponent]) {
      expect(prepared[0].validatedProfileConformance?.(resource, [eddProfile])).toBe(false);
      expect(prepared[0].validatedProfileConformanceEvidence?.(resource, [eddProfile])).toBe(false);
    }
  });

  it('skips conformsTo when a required direct slice constraint is conclusively violated', async () => {
    const wrongSliceCode = { resourceType: 'Observation', code: { coding: [{ system: 'http://loinc.org', code: '11778-8' }] } };
    const matchingSliceCode = { resourceType: 'Observation', code: { coding: [{ system: 'http://loinc.org', code: '63893-2' }] } };
    const conformsTo = vi.fn(async () => true);

    const prepared = await prepareValidatedProfileConformance(
      [{ resource: wrongSliceCode }, { resource: matchingSliceCode }],
      [outcome], slicing, resolveWithSnapshots, conformsTo, null, true, 'R4',
    );

    expect(conformsTo).toHaveBeenCalledTimes(1);
    expect(conformsTo).toHaveBeenCalledWith(matchingSliceCode, outcomeProfile);
    expect(prepared[0].validatedProfileConformance?.(wrongSliceCode, [outcomeProfile])).toBe(false);
    expect(prepared[0].validatedProfileConformance?.(matchingSliceCode, [outcomeProfile])).toBe(true);
  });

  it('does not skip conformsTo when local constraints pass (including primitive sidecar presence)', async () => {
    const validWithSidecarValue = {
      resourceType: 'Observation',
      status: 'final',
      code: { coding: [{ system: 'http://loinc.org', code: '11778-8', display: 'EDD' }] },
      _valueDateTime: { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }] },
    };
    const conformsTo = vi.fn(async () => true);

    const prepared = await prepareValidatedProfileConformance(
      [{ resource: validWithSidecarValue }],
      [edd], slicing, resolveWithSnapshots, conformsTo, null, true, 'R4',
    );

    expect(conformsTo).toHaveBeenCalledTimes(1);
    expect(prepared[0].validatedProfileConformance?.(validWithSidecarValue, [eddProfile])).toBe(true);
  });

  it('deduplicates identical (resource, profile) conformsTo checks within one invocation while isolating separate invocations', async () => {
    const matchingObs = {
      resourceType: 'Observation',
      status: 'final',
      code: { coding: [{ system: 'http://loinc.org', code: '11778-8' }] },
      valueDateTime: '2026-01-01',
    };
    const eddDuplicate = entrySlice('observation-pregnancy-edd-copy', eddProfile);
    const conformsTo = vi.fn(async () => true);

    // Same resource appears twice AND two slices reference the same profile URL.
    const first = await prepareValidatedProfileConformance(
      [{ resource: matchingObs }, { resource: matchingObs }],
      [edd, eddDuplicate], slicing, resolveWithSnapshots, conformsTo, null, true, 'R4',
    );

    expect(conformsTo).toHaveBeenCalledTimes(1);
    expect(first[0].validatedProfileConformance?.(matchingObs, [eddProfile])).toBe(true);
    expect(first[1].validatedProfileConformance?.(matchingObs, [eddProfile])).toBe(true);

    // A separate invocation does not reuse verdicts from the first invocation.
    const secondConformsTo = vi.fn(async () => false);
    const second = await prepareValidatedProfileConformance(
      [{ resource: matchingObs }],
      [edd], slicing, resolveWithSnapshots, secondConformsTo, null, true, 'R4',
    );

    expect(secondConformsTo).toHaveBeenCalledTimes(1);
    expect(second[0].validatedProfileConformance?.(matchingObs, [eddProfile])).toBe(false);
  });
});

