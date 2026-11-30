import { describe, expect, it } from 'vitest';
import { TerminologyExecutor } from '../terminology-executor.js';
import { getValueAtPath } from '../../validation-utils.js';
import type { StructureDefinition } from '../../structure-definition-types.js';
import { createTerminologyValidationPortMock } from './terminology-validation-port.test-support.js';

describe('terminology under contradictory slice definitions', () => {
  it('keeps the broken binding unverified and checks a valid sibling', async () => {
    const port = createTerminologyValidationPortMock();
    const binding = (name: string) => ({ strength: 'required' as const, valueSet: `https://example.test/${name}` });
    const structureDef: StructureDefinition = {
      resourceType: 'StructureDefinition', url: 'https://example.test/observation', name: 'ObservationProfile',
      status: 'active', kind: 'resource', abstract: false, type: 'Observation',
      snapshot: { element: [
        { id: 'Observation', path: 'Observation' },
        { id: 'Observation.code.coding', path: 'Observation.code.coding', type: [{ code: 'Coding' }],
          slicing: { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'open' } },
        ...['broken', 'valid'].map(name => ({
          id: `Observation.code.coding:${name}`, path: 'Observation.code.coding', sliceName: name,
          min: name === 'broken' ? 3 : 1, max: '1', type: [{ code: 'Coding' }],
          patternCoding: { system: `https://example.test/${name}` }, binding: binding(name),
        })),
      ] },
    };
    const issues = await new TerminologyExecutor(port).validate({
      resource: { resourceType: 'Observation', code: { coding: [
        { system: 'https://example.test/broken', code: 'control' },
        { system: 'https://example.test/valid', code: 'control' },
      ] } }, structureDef, getValueAtPath,
    });
    expect(issues).toContainEqual(expect.objectContaining({ code: 'terminology-binding-unverified',
      details: expect.objectContaining({ reason: 'inconsistent-slice-cardinality', checkOutcome: 'unverified' }) }));
    expect(port.validateBinding).toHaveBeenCalledTimes(1);
    expect(port.validateBinding).toHaveBeenCalledWith(expect.anything(), binding('valid'),
      'Observation.code.coding[1]', expect.anything());
  });
});
