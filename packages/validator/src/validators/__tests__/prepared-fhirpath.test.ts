import { expect, it, vi } from 'vitest';
import type { Constraint, StructureDefinition } from '../../core/structure-definition-types.js';
import { SDFHIRPathExecutor } from '../sd-fhirpath-executor.js';
import { createSDFHIRPathInvocationTable, toFHIRPathInvocationTable } from '../sd-fhirpath-runtime.js';

const invariant = (key: string, expression: string) => ({ key, expression, severity: 'error', human: key }) as Constraint;

it('evaluates root, repeating, and choice constraints and sees edits between requests', async () => {
  const sd = { resourceType: 'StructureDefinition', name: 'Trial', kind: 'resource', type: 'Observation',
    url: 'http://example.org/Observation', status: 'active', abstract: false, snapshot: { element: [
      { path: 'Observation', constraint: [invariant('test-root', 'false')] },
      { path: 'Observation.component.code', constraint: [invariant('test-code', 'false')] },
      { path: 'Observation.value[x]', type: [{ code: 'string' }], constraint: [invariant('test-choice', 'false')] },
    ] } } satisfies StructureDefinition;
  const validator = new SDFHIRPathExecutor();
  const resource = { resourceType: 'Observation', valueString: 'a', component: [{ code: {} }, { code: {} }] };
  const validate = () => validator.execute({ resource, resourceType: 'Observation', fhirVersion: 'R4', structureDef: sd });
  const first = await validate();
  expect(first.map(i => i.path)).toEqual(expect.arrayContaining(['Observation', 'Observation.component[0].code', 'Observation.component[1].code', 'Observation.valueString']));
  sd.snapshot.element[1].constraint = [invariant('test-code', 'true')];
  const after = await validate();
  expect(after.some(i => i.path?.includes('.component'))).toBe(false);
  expect(after.some(i => i.path === 'Observation.valueString')).toBe(true);
});

it('builds the FHIRPath lookup on demand and returns the same target on repeated resolution', () => {
  const patient = { resourceType: 'Patient', id: 'p' };
  const build = vi.fn(() => ({ rootResource: {}, bundleResources: new Map([['Patient/p', patient]]) }));
  const table = toFHIRPathInvocationTable(createSDFHIRPathInvocationTable(build))!;
  expect(build).not.toHaveBeenCalled();
  const resolve = table.resolve!.fn as (refs: string[]) => unknown[];
  expect(resolve(['Patient/p'])).toEqual([patient]);
  expect(resolve(['Patient/p'])).toEqual([patient]);
  expect(build).toHaveBeenCalledTimes(1);
});
