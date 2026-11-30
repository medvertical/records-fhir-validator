import { describe, expect, it, vi } from 'vitest';
import type { ElementDefinition } from '../../core/structure-definition-types.js';
import { precomputeProfileConformance, type ProfileConformanceCheck } from '../sd-fhirpath-profile-conformance.js';

const url = 'https://synthetic.records.test/StructureDefinition/Patient';
const elements: ElementDefinition[] = [{ path: 'Bundle', constraint: [{ key: 'synthetic-conforms',
  severity: 'error', human: 'Synthetic conformance check', expression: `entry.resource.conformsTo('${url}')` }] }];
const patient = { resourceType: 'Patient', id: 'synthetic-patient' };
const bundle = { resourceType: 'Bundle', entry: [{ resource: patient }, ...Array.from({ length: 24 }, (_, index) => ({
  resource: { resourceType: 'Observation', id: `synthetic-observation-${index}` },
}))] };

describe('FHIRPath conformance applicability preparation', () => {
  it('only avoids recursive checks whose resource type is definitively inapplicable', async () => {
    const recursive = vi.fn(async () => true);
    const applicable = vi.fn(async (type: string) => type === 'Patient');
    const check: ProfileConformanceCheck = Object.assign(recursive, { isApplicableTo: applicable });
    const lookup = await precomputeProfileConformance(elements, bundle, check);
    expect(recursive).toHaveBeenCalledTimes(1);
    expect(recursive).toHaveBeenCalledWith(patient, url);
    expect(applicable.mock.calls.map(([type]) => type)).toEqual(['Bundle', 'Patient', 'Observation']);
    expect(lookup?.(patient, url)).toBe(true);
    expect(lookup?.(bundle.entry[1].resource, url)).toBe(false);
  });

  it('retains every recursive check when applicability is unknown', async () => {
    const recursive = vi.fn(async () => undefined);
    const check: ProfileConformanceCheck = Object.assign(recursive, { isApplicableTo: vi.fn(async () => undefined) });
    const lookup = await precomputeProfileConformance(elements, bundle, check);
    expect(recursive).toHaveBeenCalledTimes(26);
    expect(lookup?.(patient, url)).toBeUndefined();
  });

  it('never reuses type or conformance decisions across invocations', async () => {
    const recursive = vi.fn(async () => false);
    const applicable = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const check: ProfileConformanceCheck = Object.assign(recursive, { isApplicableTo: applicable });
    expect((await precomputeProfileConformance(elements, patient, check))?.(patient, url)).toBe(false);
    expect((await precomputeProfileConformance(elements, patient, check))?.(patient, url)).toBe(false);
    expect(recursive).toHaveBeenCalledTimes(1);
    expect(applicable).toHaveBeenCalledTimes(2);
  });

  it('still observes distinct held resources and true/false outcomes for the same type', async () => {
    const second = { ...patient, id: 'synthetic-patient-2' };
    const recursive = vi.fn(async (resource: Record<string, unknown>) => resource.id === patient.id);
    const check: ProfileConformanceCheck = Object.assign(recursive, { isApplicableTo: vi.fn(async () => true) });
    const lookup = await precomputeProfileConformance(elements, { resourceType: 'Bundle', entry: [
      { resource: patient }, { resource: second },
    ] }, check);
    expect(lookup?.(patient, url)).toBe(true);
    expect(lookup?.(second, url)).toBe(false);
    expect(recursive).toHaveBeenCalledTimes(3);
  });
});
