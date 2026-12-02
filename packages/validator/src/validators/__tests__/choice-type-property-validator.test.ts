import { describe, it, expect } from 'vitest';
import {
  validateChoiceTypeProperties,
  extractChoiceSlots,
} from '../choice-type-property-validator';

const GROUP_SD = {
  resourceType: 'StructureDefinition',
  url: 'http://hl7.org/fhir/StructureDefinition/Group',
  type: 'Group',
  derivation: 'specialization',
  baseDefinition: 'http://hl7.org/fhir/StructureDefinition/DomainResource',
  snapshot: {
    element: [
      {
        path: 'Group.characteristic.value[x]',
        min: 1,
        max: '1',
        type: [
          { code: 'CodeableConcept' },
          { code: 'boolean' },
          { code: 'Quantity' },
          { code: 'Range' },
          { code: 'Reference' },
        ],
      },
    ],
  },
} as any;

describe('extractChoiceSlots', () => {
  it('finds all `X[x]` elements and their allowed type suffixes', () => {
    const slots = extractChoiceSlots(GROUP_SD);
    expect(slots).toHaveLength(1);
    expect(slots[0].baseName).toBe('value');
    expect(slots[0].parentPath).toBe('Group.characteristic');
    expect(slots[0].allowedSuffixes).toEqual([
      'CodeableConcept', 'Boolean', 'Quantity', 'Range', 'Reference',
    ]);
    expect(slots[0].min).toBe(1);
  });

  it('ignores elements without `[x]` suffix', () => {
    const sd = {
      snapshot: { element: [{ path: 'Group.code', type: [{ code: 'CodeableConcept' }] }] },
    } as any;
    expect(extractChoiceSlots(sd)).toHaveLength(0);
  });

  it('ignores elements with empty type list', () => {
    const sd = {
      snapshot: { element: [{ path: 'Group.value[x]', type: [] }] },
    } as any;
    expect(extractChoiceSlots(sd)).toHaveLength(0);
  });
});

describe('validateChoiceTypeProperties', () => {
  it('flags unsuffixed "value" usage where SD declares "value[x]"', () => {
    const resource = {
      resourceType: 'Group',
      type: 'person',
      membership: 'definitional',
      characteristic: [
        { code: { text: 'test' }, value: true, exclude: false },
      ],
    };
    const issues = validateChoiceTypeProperties(resource, GROUP_SD);
    const unknown = issues.find(i => i.code === 'structural-unknown-element');
    expect(unknown).toBeDefined();
    expect(unknown?.path).toBe('Group.characteristic[0].value');
    expect(issues.filter(i => i.code === 'structural-cardinality-min')).toHaveLength(0);
  });

  it('flags wrong-suffix cases (valueInteger) on base SD and emits min=1 when required', () => {
    const resource = {
      resourceType: 'Group',
      type: 'person',
      membership: 'definitional',
      characteristic: [
        { code: { text: 'test' }, valueInteger: 1, exclude: false },
      ],
    };
    const issues = validateChoiceTypeProperties(resource, GROUP_SD);
    expect(issues).toContainEqual(expect.objectContaining({
      code: 'structural-unknown-element',
      severity: 'error',
      path: 'Group.characteristic[0].valueInteger',
    }));
    expect(issues).toContainEqual(expect.objectContaining({
      code: 'structural-cardinality-min',
      severity: 'error',
      path: 'Group.characteristic[0].value[x]',
    }));
  });

  it('does NOT emit structural-unknown-element for wrong-suffix on a derived profile', () => {
    const derivedSd = { ...GROUP_SD, derivation: 'constraint', baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Group' };
    const resource = {
      resourceType: 'Group',
      type: 'person',
      membership: 'definitional',
      characteristic: [
        { code: { text: 'test' }, valueInteger: 1, exclude: false },
      ],
    };
    const issues = validateChoiceTypeProperties(resource, derivedSd);
    expect(issues.filter(i => i.code === 'structural-unknown-element')).toHaveLength(0);
  });

  it('accepts any valid-suffix form (valueBoolean / valueQuantity)', () => {
    const ok = {
      resourceType: 'Group',
      type: 'person',
      membership: 'definitional',
      characteristic: [
        { code: { text: 'test' }, valueBoolean: true, exclude: false },
      ],
    };
    const issues = validateChoiceTypeProperties(ok, GROUP_SD);
    expect(
      issues.filter(i => i.code === 'structural-unknown-element'),
    ).toHaveLength(0);
  });

  it('rejects multiple concrete variants of the same choice element', () => {
    const resource = {
      resourceType: 'Group',
      characteristic: [{
        valueBoolean: true,
        valueQuantity: { value: 1, unit: 'kg' },
      }],
    };

    expect(validateChoiceTypeProperties(resource, GROUP_SD)).toContainEqual(
      expect.objectContaining({
        code: 'structural-choice-type-multiple',
        path: 'Group.characteristic[0].value[x]',
        severity: 'error',
      }),
    );
  });

  it('counts a primitive value and its underscore sidecar as one choice variant', () => {
    const resource = {
      resourceType: 'Group',
      characteristic: [{
        valueBoolean: true,
        _valueBoolean: { extension: [{ url: 'http://example.test/ext', valueString: 'x' }] },
      }],
    };

    expect(validateChoiceTypeProperties(resource, GROUP_SD).filter(issue =>
      issue.code === 'structural-choice-type-multiple'
    )).toHaveLength(0);
  });

  it('does not error on structurally valid resources without the slot at all', () => {
    const ok = {
      resourceType: 'Group',
      type: 'person',
      membership: 'definitional',
      characteristic: [{ code: { text: 'test' }, exclude: false }],
    };
    const issues = validateChoiceTypeProperties(ok, GROUP_SD);
    // No value[x] variant present — the cardinality-min check is not
    // this validator's job when the user didn't even try to set one;
    // that's left to the existing cardinality validator.
    expect(issues.filter(i => i.code === 'structural-unknown-element')).toHaveLength(0);
  });

  it('handles resources with no SD gracefully', () => {
    const r = { resourceType: 'Group', characteristic: [{ value: true }] };
    expect(validateChoiceTypeProperties(r, undefined)).toEqual([]);
  });
});
