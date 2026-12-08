import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { getCompiledProfilePlan } from '../compiled-profile-plan.js';
import {
  PreparedProfileDefinitions,
  copyPreparedProfileDefinition,
  prepareFileProfileDefinition,
  sealPreparedProfileDefinition,
} from '../prepared-profile-definitions.js';
import type { ElementDefinition, StructureDefinition } from '../structure-definition-types.js';

function makeObservationProfile(): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url: 'https://example.test/StructureDefinition/test-observation',
    version: '1.0.0',
    name: 'TestObservation',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Observation',
    snapshot: {
      element: [
        { id: 'Observation', path: 'Observation', min: 0, max: '*' },
        { id: 'Observation.active', path: 'Observation.active', min: 0, max: '1', type: [{ code: 'boolean' }] },
        { id: 'Observation.status', path: 'Observation.status', min: 1, max: '1', fixedCode: 'final', type: [{ code: 'code' }] },
        {
          id: 'Observation.code',
          path: 'Observation.code',
          min: 1,
          max: '1',
          type: [{ code: 'CodeableConcept' }],
          binding: { strength: 'required', valueSet: 'http://hl7.org/fhir/ValueSet/observation-codes' },
        },
        {
          id: 'Observation.subject',
          path: 'Observation.subject',
          min: 0,
          max: '1',
          type: [{ code: 'Reference', targetProfile: ['http://hl7.org/fhir/StructureDefinition/Patient'] }],
        },
        {
          id: 'Observation.note',
          path: 'Observation.note',
          min: 0,
          max: '0',
          type: [{ code: 'Annotation' }],
        },
        {
          id: 'Observation.identifier',
          path: 'Observation.identifier',
          min: 0,
          max: '*',
          slicing: { rules: 'open', discriminator: [{ type: 'value', path: 'system' }] },
        },
        { id: 'Observation.identifier:mrn', path: 'Observation.identifier', sliceName: 'mrn', min: 1, max: '1' },
        { id: 'Observation.identifier:mrn.system', path: 'Observation.identifier.system', min: 1, max: '1', fixedUri: 'urn:mrn' },
        { id: 'Observation.identifier:mrnExtra', path: 'Observation.identifier', sliceName: 'mrnExtra', min: 0, max: '1' },
        { id: 'Observation.identifier:mrnExtra.system', path: 'Observation.identifier.system', fixedUri: 'urn:mrn-extra' },
        {
          id: 'Observation.value[x]',
          path: 'Observation.value[x]',
          min: 0,
          max: '1',
          type: [{ code: 'Quantity' }, { code: 'CodeableConcept' }, { code: 'string' }],
        },
        {
          id: 'Observation.component',
          path: 'Observation.component',
          min: 0,
          max: '*',
          constraint: [{ key: 'obs-c1', severity: 'error', human: 'component rule', expression: 'code.exists()' }],
        },
        {
          id: 'Observation.component.code',
          path: 'Observation.component.code',
          min: 1,
          max: '1',
          patternCodeableConcept: { coding: [{ system: 'http://loinc.org' }] },
        },
        {
          id: 'Observation.component.value[x]',
          path: 'Observation.component.value[x]',
          min: 0,
          max: '1',
          type: [{ code: 'Quantity' }],
        },
        {
          id: 'Observation.extension',
          path: 'Observation.extension',
          min: 0,
          max: '*',
          slicing: { rules: 'open', discriminator: [{ type: 'value', path: 'url' }] },
        },
        { id: 'Observation.extension:extA', path: 'Observation.extension', sliceName: 'extA' },
        { id: 'Observation.extension:extA.value[x]', path: 'Observation.extension.value[x]' },
      ],
    },
  };
}

function makeLargeProfile(elementCount: number): StructureDefinition {
  const elements: ElementDefinition[] = [
    { id: 'Patient', path: 'Patient', min: 0, max: '*' },
    {
      id: 'Patient.identifier',
      path: 'Patient.identifier',
      min: 1,
      max: '*',
      slicing: { rules: 'open', discriminator: [{ type: 'value', path: 'system' }] },
    },
    { id: 'Patient.deceased[x]', path: 'Patient.deceased[x]', min: 0, max: '1', type: [{ code: 'boolean' }, { code: 'dateTime' }] },
  ];
  for (let i = 0; i < 20; i++) {
    elements.push(
      { id: `Patient.identifier:s${i}`, path: 'Patient.identifier', sliceName: `s${i}`, min: 0, max: '1' },
      { id: `Patient.identifier:s${i}.system`, path: 'Patient.identifier.system', fixedUri: `urn:id:${i}` },
    );
  }
  while (elements.length < elementCount) {
    const idx = elements.length;
    elements.push({
      id: `Patient.field${idx}`,
      path: `Patient.field${idx}`,
      min: 0,
      max: '1',
      type: [{ code: 'string' }],
    });
  }
  return {
    resourceType: 'StructureDefinition',
    url: 'https://example.test/StructureDefinition/large-patient',
    version: '1.0.0',
    name: 'LargePatient',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    snapshot: { element: elements },
  };
}

describe('CompiledProfilePlan', () => {
  it('indexes elementsByPath, elementsListByPath, elementsById, and directChildrenByParent in O(1)', () => {
    const sd = makeObservationProfile();
    const plan = getCompiledProfilePlan(sd);

    expect(plan.hasSnapshot).toBe(true);
    expect(plan.hasContentReferences).toBe(false);
    expect(plan.elementsByPath.get('Observation.identifier')?.id).toBe('Observation.identifier');
    expect(plan.elementsListByPath.get('Observation.identifier')?.map(el => el.id)).toEqual([
      'Observation.identifier',
      'Observation.identifier:mrn',
      'Observation.identifier:mrnExtra',
    ]);
    expect(plan.elementsById.get('Observation.identifier:mrn.system')?.fixedUri).toBe('urn:mrn');

    const rootChildPaths = plan.directChildrenByParent.get('Observation')?.map(el => el.path);
    expect(rootChildPaths).toEqual([
      'Observation.active',
      'Observation.status',
      'Observation.code',
      'Observation.subject',
      'Observation.note',
      'Observation.identifier',
      'Observation.value[x]',
      'Observation.component',
      'Observation.extension',
    ]);
    expect(plan.directChildrenByParent.get('Observation.component')?.map(el => el.path)).toEqual([
      'Observation.component.code',
      'Observation.component.value[x]',
    ]);
  });

  it('indexes concrete choice [x] properties per parent path and falls back for open choices', () => {
    const sd = makeObservationProfile();
    const plan = getCompiledProfilePlan(sd);

    const obsChoices = plan.choicePropertyMap.get('Observation');
    expect(obsChoices?.get('valueQuantity')?.path).toBe('Observation.value[x]');
    expect(obsChoices?.get('valueCodeableConcept')?.path).toBe('Observation.value[x]');
    expect(obsChoices?.get('valueString')?.path).toBe('Observation.value[x]');
    expect(obsChoices?.get('valueBoolean')).toBeUndefined();

    const compChoices = plan.choicePropertyMap.get('Observation.component');
    expect(compChoices?.get('valueQuantity')?.path).toBe('Observation.component.value[x]');
    expect(compChoices?.get('valueString')).toBeUndefined();

    const openChoiceSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'https://example.test/StructureDefinition/open-ext',
      name: 'OpenExt',
      status: 'active',
      kind: 'complex-type',
      abstract: false,
      type: 'Extension',
      snapshot: {
        element: [
          { id: 'Extension', path: 'Extension' },
          { id: 'Extension.value[x]', path: 'Extension.value[x]' },
        ],
      },
    };
    const openPlan = getCompiledProfilePlan(openChoiceSd);
    expect(openPlan.choicePropertyMap.get('Extension')?.get('valueQuantity')?.path).toBe('Extension.value[x]');
    expect(openPlan.choicePropertyMap.get('Extension')?.get('valueString')?.path).toBe('Extension.value[x]');
  });

  it('pre-groups slices, slicing roots, slice descendants, ancestors, and constrained paths', () => {
    const sd = makeObservationProfile();
    const plan = getCompiledProfilePlan(sd);

    expect(plan.slicesByPath.get('Observation.identifier')?.map(el => el.sliceName)).toEqual(['mrn', 'mrnExtra']);
    expect(plan.slicingRoots.get('Observation.identifier')?.id).toBe('Observation.identifier');
    expect(plan.slicingRoots.get('Observation.extension')?.id).toBe('Observation.extension');
    expect(plan.slicingElements.map(el => el.path)).toEqual(['Observation.identifier', 'Observation.extension']);

    // Sibling prefix isolation (`:mrn.` must not return `:mrnExtra.system`)
    expect(plan.getSliceDescendants('Observation.identifier:mrn.').map(el => el.id)).toEqual([
      'Observation.identifier:mrn.system',
    ]);
    expect(plan.getAncestorsById('Observation.identifier:mrn.system').map(el => el.id)).toEqual([
      'Observation',
      'Observation.identifier:mrn',
    ]);

    expect(plan.constrainedPaths.has('Observation.status')).toBe(true); // min + fixed
    expect(plan.constrainedPaths.has('Observation.code')).toBe(true); // min + binding
    expect(plan.constrainedPaths.has('Observation.subject')).toBe(true); // targetProfile
    expect(plan.constrainedPaths.has('Observation.note')).toBe(true); // max: '0'
    expect(plan.constrainedPaths.has('Observation.component')).toBe(true); // constraint
    expect(plan.constrainedPaths.has('Observation.component.code')).toBe(true); // pattern
    expect(plan.constrainedPaths.has('Observation.component.value[x]')).toBe(true); // narrowed single-type choice
    expect(plan.constrainedPaths.has('Observation.active')).toBe(false); // unconstrained optional boolean
  });

  it('reuses the exact WeakMap-cached plan across repeated lookups and PreparedProfileDefinitions', () => {
    const sd = makeObservationProfile();
    const first = getCompiledProfilePlan(sd);
    const second = getCompiledProfilePlan(sd);
    expect(second).toBe(first);

    const definitions = new PreparedProfileDefinitions();
    const prepared = definitions.prepare(sd);
    const preparedPlan = definitions.getPlan(prepared);
    expect(preparedPlan.isFrozen).toBe(true);
    expect(getCompiledProfilePlan(prepared)).toBe(preparedPlan);
    expect(definitions.prepare(sd)).toBe(prepared);

    const plainSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'https://example.test/StructureDefinition/plain-patient',
      version: '1',
      name: 'PlainPatient',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      snapshot: {
        element: [
          { id: 'Patient', path: 'Patient', min: 0, max: '*' },
          { id: 'Patient.active', path: 'Patient.active', min: 0, max: '1', type: [{ code: 'boolean' }] },
        ],
      },
    };
    const template = prepareFileProfileDefinition(plainSd);
    const templatePlan = getCompiledProfilePlan(template);
    const copy = copyPreparedProfileDefinition(template);
    expect(getCompiledProfilePlan(copy)).toBe(templatePlan);
    const sealed = sealPreparedProfileDefinition(copy);
    expect(getCompiledProfilePlan(sealed)).toBe(templatePlan);
  });

  it('handles differential-only definitions and mutable in-place updates safely', () => {
    const diffSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'https://example.test/StructureDefinition/diff-only',
      name: 'DiffOnly',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      differential: {
        element: [
          { id: 'Patient.identifier:mrn', path: 'Patient.identifier', sliceName: 'mrn', min: 1 },
        ],
      },
    };
    const diffPlan = getCompiledProfilePlan(diffSd);
    expect(diffPlan.hasSnapshot).toBe(false);
    expect(diffPlan.slicesByPath.get('Patient.identifier')?.length).toBe(1);

    const mutableSd = makeObservationProfile();
    const initialPlan = getCompiledProfilePlan(mutableSd);
    mutableSd.snapshot!.element.push({ id: 'Observation.issued', path: 'Observation.issued', min: 1, max: '1' });
    const afterPush = getCompiledProfilePlan(mutableSd);
    expect(afterPush).not.toBe(initialPlan);
    expect(afterPush.elementsByPath.get('Observation.issued')?.min).toBe(1);

    mutableSd.snapshot!.element[8].id = 'Observation.identifier:mrnExtra.value';
    const afterIdEdit = getCompiledProfilePlan(mutableSd, { verifyMutable: true });
    expect(afterIdEdit).not.toBe(afterPush);
    expect(afterIdEdit.elementsById.get('Observation.identifier:mrnExtra.value')).toBeDefined();
  });

  it('serves cached repeat lookups on a 1000-element frozen profile near-instantly', () => {
    const definitions = new PreparedProfileDefinitions();
    const largePrepared = definitions.prepare(makeLargeProfile(1000));
    const initialPlan = getCompiledProfilePlan(largePrepared);

    const iterations = 10_000;
    const startMs = performance.now();
    let hits = 0;
    for (let i = 0; i < iterations; i++) {
      const plan = getCompiledProfilePlan(largePrepared);
      if (
        plan === initialPlan
        && plan.elementsByPath.get('Patient.field950')?.path === 'Patient.field950'
        && plan.choicePropertyMap.get('Patient')?.get('deceasedDateTime')?.path === 'Patient.deceased[x]'
        && plan.slicesByPath.get('Patient.identifier')?.length === 20
        && plan.slicingRoots.has('Patient.identifier')
        && plan.constrainedPaths.has('Patient.identifier')
      ) {
        hits++;
      }
    }
    const elapsedMs = performance.now() - startMs;

    expect(hits).toBe(iterations);
    expect(elapsedMs).toBeLessThan(100);
  });
});
