import { describe, expect, it } from 'vitest';
import { validateBundleCompositionTargets } from '../bundle-composition-target-validation';
import type { BundleDocumentContextChildResult } from '../bundle-document-context-types';

describe('Composition target validation concurrency', () => {
  it('evaluates distinct section targets concurrently, deduplicates shared targets, and preserves deterministic output', async () => {
    const strict = 'http://example.org/StructureDefinition/obs-strict';
    const composition = {
      resourceType: 'Composition',
      id: 'comp',
      section: [
        { entry: [{ reference: 'urn:uuid:obs-1' }, { reference: 'urn:uuid:obs-2' }, { reference: 'urn:uuid:obs-3' }, { reference: 'urn:uuid:obs-1' }] },
      ],
    };
    const observations = [1, 2, 3].map(n => ({
      resourceType: 'Observation',
      id: `obs-${n}`,
      meta: { profile: ['http://hl7.org/fhir/StructureDefinition/Observation'] },
      status: 'final',
    }));
    const bundle = {
      resourceType: 'Bundle',
      type: 'document',
      entry: [
        { fullUrl: 'urn:uuid:comp', resource: composition },
        ...observations.map((obs, idx) => ({ fullUrl: `urn:uuid:obs-${idx + 1}`, resource: obs })),
      ],
    };
    const children: BundleDocumentContextChildResult[] = [
      {
        index: 0,
        resourceType: 'Composition',
        entryResource: composition,
        issues: [],
        structureDef: {
          resourceType: 'StructureDefinition',
          url: 'http://example.org/StructureDefinition/composition',
          type: 'Composition',
          snapshot: { element: [{ path: 'Composition.section.entry', type: [{ code: 'Reference', targetProfile: [strict] }] }] },
        },
      },
      ...observations.map((obs, idx) => ({
        index: idx + 1,
        resourceType: 'Observation',
        entryResource: obs,
        issues: [],
        validatedProfile: 'http://hl7.org/fhir/StructureDefinition/Observation',
      })),
    ];

    let inFlight = 0;
    let maxInFlight = 0;
    let calls = 0;
    let releaseFirstWave!: () => void;
    const gate = new Promise<void>(resolve => { releaseFirstWave = resolve; });

    const task = validateBundleCompositionTargets(bundle, children, async resource => {
      calls++;
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      if (inFlight === 3) releaseFirstWave();
      await gate;
      inFlight--;
      return {
        issues: [],
        resourceType: 'Observation',
        value: { id: resource.id },
      };
    });

    const additional = await task;
    expect(maxInFlight).toBe(3);
    expect(calls).toBe(3); // 4 entries referencing 3 distinct targets -> deduplicated to 3
    expect(additional.map(entry => entry.child.index)).toEqual([1, 2, 3]);
    expect(Object.keys(children[0].targetProfileIssues ?? {})).toEqual([
      'section[0].entry[0]',
      'section[0].entry[1]',
      'section[0].entry[2]',
      'section[0].entry[3]',
    ]);
  });
});
