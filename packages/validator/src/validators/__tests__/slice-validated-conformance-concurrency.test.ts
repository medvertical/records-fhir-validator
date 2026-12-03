import { describe, expect, it } from 'vitest';
import { prepareValidatedProfileConformance } from '../slice-validated-conformance';
import type { SliceDefinition } from '../slice-types';
import type { SlicingDefinition } from '../../core/structure-definition-types';

describe('prepareValidatedProfileConformance concurrency', () => {
  it('evaluates multiple distinct resources concurrently and preserves per-resource verdicts', async () => {
    const profileUrl = 'http://hl7.org/fhir/uv/ips/StructureDefinition/Condition-uv-ips';
    const slicing: SlicingDefinition = {
      discriminator: [{ type: 'profile', path: 'resource' }],
      rules: 'open',
    };
    const slices: SliceDefinition[] = [{
      sliceName: 'condition',
      path: 'Bundle.entry',
      min: 0,
      max: '*',
      childTypes: new Map([['resource', [{ code: 'Resource', profile: [profileUrl] }]]]),
    }];

    const c1 = { resourceType: 'Condition', id: 'c1' };
    const c2 = { resourceType: 'Condition', id: 'c2' };
    const c3 = { resourceType: 'Condition', id: 'c3' };
    const entries = [{ resource: c1 }, { resource: c2 }, { resource: c3 }, { resource: c1 }];

    let inFlight = 0;
    let maxInFlight = 0;
    let calls = 0;
    let releaseWave!: () => void;
    const waveGate = new Promise<void>(resolve => { releaseWave = resolve; });

    const prepared = await prepareValidatedProfileConformance(
      entries,
      slices,
      slicing,
      async () => ({ type: 'Condition', url: profileUrl }),
      async (resource) => {
        calls++;
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        if (inFlight === 3) releaseWave();
        await waveGate;
        inFlight--;
        return (resource as { id?: string }).id !== 'c2';
      },
    );

    expect(maxInFlight).toBe(3);
    expect(calls).toBe(3); // c1 deduplicated across 2 entries -> 3 distinct resources
    expect(prepared[0].validatedProfileConformance?.(c1, [profileUrl])).toBe(true);
    expect(prepared[0].validatedProfileConformance?.(c2, [profileUrl])).toBe(false);
    expect(prepared[0].validatedProfileConformance?.(c3, [profileUrl])).toBe(true);
  });
});
