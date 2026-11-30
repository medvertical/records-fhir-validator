import { describe, expect, it } from 'vitest';
import type { ElementDefinition } from '../../core/structure-definition-types.js';
import { ConstraintValidator } from '../constraint-validator.js';

// R6 exs-14 as published. `instanceReference` looks like `instance[x]` typed Reference, but is an element of its own.
const exs14: ElementDefinition[] = [{
  path: 'ExampleScenario.instance.containedInstance', type: [{ code: 'BackboneElement' }], constraint: [{
    key: 'exs-14', severity: 'error', human: 'InstanceReference must be a key of an instance defined in the ExampleScenario',
    expression: '%resource.instance.where(key=%context.instanceReference).exists()',
  }],
}];
const scenario = (instanceReference: string) => ({
  resourceType: 'ExampleScenario',
  instance: [
    { key: 'req1', structureType: { code: 'ServiceRequest' } },
    { key: 'bundle', structureType: { code: 'Bundle' }, containedInstance: [{ instanceReference }] },
  ],
});

describe('constraint context for a property that only looks like a choice', () => {
  it('evaluates exs-14 on the contained instance itself', async () => {
    const validator = new ConstraintValidator();
    const url = 'http://hl7.org/fhir/StructureDefinition/ExampleScenario';
    expect(await validator.validate(scenario('req1'), exs14, url, { fhirVersion: 'R6' })).toEqual([]);
    const issues = await validator.validate(scenario('missing'), exs14, url, { fhirVersion: 'R6' });
    expect(issues.map(x => [x.ruleId, x.path])).toEqual([['exs-14', 'ExampleScenario.instance[1].containedInstance[0]']]);
  });

  it('still resolves a real choice element from the resource', async () => {
    const elements: ElementDefinition[] = [{
      path: 'Observation.component', type: [{ code: 'BackboneElement' }], constraint: [{
        key: 'test-1', severity: 'error', human: 'value or absent reason', expression: 'value.exists() or dataAbsentReason.exists()',
      }],
    }];
    const observation = { resourceType: 'Observation', component: [{ code: {}, valueQuantity: { value: 1 } }] };
    expect(await new ConstraintValidator().validate(
      observation, elements, 'http://hl7.org/fhir/StructureDefinition/Observation', { fhirVersion: 'R6' })).toEqual([]);
  });
});
