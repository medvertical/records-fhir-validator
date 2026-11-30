import { describe, expect, it } from 'vitest';
import fhirpath from 'fhirpath';
import { getFhirPathModel } from '../../core/fhirpath-context';
import type { ElementDefinition } from '../../core/structure-definition-types';
import { buildUserInvocationTable } from '../fhirpath-custom-functions';
import { conformsToFunction, createFHIRPathContext } from '../fhirpath-functions';
import { precomputeProfileConformance } from '../sd-fhirpath-profile-conformance';
import { SDFHIRPathExecutor } from '../sd-fhirpath-executor';

const target = 'https://example.test/StructureDefinition/PatientWithIdentifier';
const valid = { resourceType: 'Patient', identifier: [{ value: 'synthetic' }] };
const invalid = { resourceType: 'Patient', meta: { profile: [target] } };
const bundle = (resources: object[]) => ({ resourceType: 'Bundle', entry: resources.map(resource => ({ resource })) });

describe.each(['R4', 'R5', 'R6'])('%s conformsTo evidence and singleton contract', fhirVersion => {
  it.each([
    ['valid', valid, `conformsTo('${target}')`, true, true],
    ['invalid-declared', invalid, `conformsTo('${target}')`, false, true],
    ['unknown-declared', invalid, `conformsTo('${target}')`, undefined, false],
    ['unknown-undeclared', valid, `conformsTo('${target}')`, undefined, false],
    ['multiple-valid-first', bundle([valid, invalid]), `entry.resource.conformsTo('${target}')`, true, false],
    ['multiple-invalid-first', bundle([invalid, valid]), `entry.resource.conformsTo('${target}')`, false, false],
    ['deep-invalid', bundle([bundle([bundle([invalid])])]),
      `entry.resource.entry.resource.entry.resource.conformsTo('${target}')`, false, true],
  ] as const)('%s', async (name, resource, expression, verdict, complete) => {
    const elements: ElementDefinition[] = [{ id: resource.resourceType, path: resource.resourceType,
      constraint: [{ key: name, severity: 'error', human: 'Synthetic conformance control', expression }] }];
    const lookup = await precomputeProfileConformance(elements, resource, async node =>
      node.resourceType === 'Patient' ? verdict : 'not-applicable');
    const evaluate = () => fhirpath.evaluate(resource, expression, {}, getFhirPathModel(fhirVersion), {
      userInvocationTable: buildUserInvocationTable(resource, undefined, undefined, undefined, lookup),
    });
    const issues = await new SDFHIRPathExecutor().execute({ resource, resourceType: resource.resourceType,
      fhirVersion, profileConformance: lookup,
      structureDef: { resourceType: 'StructureDefinition', url: `https://example.test/${fhirVersion}/${name}`,
        kind: 'resource', type: resource.resourceType, snapshot: { element: elements } } });
    if (complete) {
      expect(evaluate()).toEqual([verdict]);
      if (verdict) expect(issues).toEqual([]);
      else expect(issues).toContainEqual(expect.objectContaining({ code: `constraint-violation-${name}` }));
    } else {
      expect(evaluate).toThrow();
      expect(issues).toContainEqual(expect.objectContaining({ code: 'profile-constraint-evaluation-error',
        details: expect.objectContaining({ validationComplete: false }) }));
      expect(issues.some(issue => issue.code === `constraint-violation-${name}`)).toBe(false);
    }
  });
});

it('shares empty, singleton and unavailable semantics with the direct helper', () => {
  const context = { ...createFHIRPathContext(valid), profileConformance: () => true };
  expect(conformsToFunction([], target, context)).toEqual([]);
  expect(conformsToFunction([valid], target, context)).toEqual([true]);
  expect(() => conformsToFunction([valid, invalid], target, context)).toThrow('single input');
  expect(() => conformsToFunction([valid], target)).toThrow('could not be established');
  expect(() => conformsToFunction([valid], '', context)).toThrow();
});
