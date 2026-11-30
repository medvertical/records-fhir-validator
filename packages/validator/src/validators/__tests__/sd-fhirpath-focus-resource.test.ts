import { describe, expect, it } from 'vitest';
import type { StructureDefinition } from '../../core/structure-definition-types';
import { SDFHIRPathExecutor } from '../sd-fhirpath-executor';
import { getEvaluationContext } from '../constraint-path-utils';
import { resolveTypeLiteralContext } from '../fhirpath-type-preprocessor';
import { focusResourceOf } from '../sd-fhirpath-focus-resource';

// KBV's Impfpass bundles a Patient whose gender carries de.basisprofil's
// gender-amtlich-de; its invariant reads %resource.gender, which is the
// Patient's, not the Bundle's.
const patient = {
  resourceType: 'Patient',
  gender: 'other',
  _gender: { extension: [{ url: 'http://fhir.de/StructureDefinition/gender-amtlich-de', valueCoding: { code: 'X' } }] },
};
const bundle = { resourceType: 'Bundle', type: 'document', entry: [{ resource: { resourceType: 'Composition' } }, { resource: patient }] };
const genderAmtlich = {
  resourceType: 'StructureDefinition',
  url: 'http://fhir.de/StructureDefinition/gender-amtlich-de',
  type: 'Extension',
  snapshot: {
    element: [
      { id: 'Extension', path: 'Extension' },
      {
        id: 'Extension.value[x]',
        path: 'Extension.value[x]',
        type: [{ code: 'Coding' }],
        constraint: [{
          key: 'gender-amtlich-1',
          severity: 'error',
          human: "Die amtliche Differenzierung der Geschlechtsangabe 'other' darf nur gefüllt sein, wenn das Geschlecht 'other' angegeben ist",
          expression: "%resource.where(gender='other').exists()",
        }],
      },
    ],
  },
} as unknown as StructureDefinition;

describe('%resource in profile invariants', () => {
  it('finds the resource that contains a node inside a Bundle', () => {
    expect(focusResourceOf(bundle, 'Bundle.entry[1].resource.gender')).toBe(patient);
    expect(focusResourceOf(bundle, 'Bundle.type')).toBe(bundle);
    expect(focusResourceOf(bundle, 'Bundle.entry[1].resource')).toBe(bundle);
    expect(focusResourceOf(bundle, 'Bundle.entry[1].resource', true)).toBe(patient);
  });

  it('shares one per-validation lookup between siblings and nested resources', () => {
    const inner = { resourceType: 'Patient', contact: [{ name: { text: 'a' } }, { name: { text: 'b' } }] };
    const outer = { resourceType: 'Questionnaire', contained: [inner], item: [{ linkId: 'x', item: [{ linkId: 'y' }] }] };
    const contexts = new Map<string, unknown>();
    const read = (path: string) => {
      if (!contexts.has(path)) contexts.set(path, getEvaluationContext(outer, path));
      return contexts.get(path);
    };
    expect(focusResourceOf(outer, 'Questionnaire.contained[0].contact[0].name', false, read)).toBe(inner);
    expect(focusResourceOf(outer, 'Questionnaire.contained[0].contact[1].name', false, read)).toBe(inner);
    expect(focusResourceOf(outer, 'Questionnaire.item[0].item[0].linkId', false, read)).toBe(outer);
    expect(focusResourceOf(outer, 'Questionnaire.contained[0]', false, read)).toBe(outer);
    expect(focusResourceOf(outer, 'Questionnaire.contained[0]', true, read)).toBe(inner);
    expect(resolveTypeLiteralContext(outer, 'Questionnaire.contained[0].contact[1]', null, 'R4', read).resourceType).toBe('Patient');
    expect(resolveTypeLiteralContext(outer, 'Questionnaire.item[0].item[0]', null, 'R4', read).resourceType).toBe('Questionnaire');
  });

  it('evaluates an extension invariant against the resource carrying the extension', async () => {
    const executor = new SDFHIRPathExecutor();
    const extension = { resourceType: 'Extension', ...patient._gender.extension[0] };
    const context = { resource: extension, rootResource: bundle, resourceType: 'Extension', structureDef: genderAmtlich };

    await expect(executor.execute({ ...context, focusResource: patient })).resolves.toEqual([]);
    await expect(executor.execute(context)).resolves.toHaveLength(1);
  });
});
