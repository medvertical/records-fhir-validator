import { describe, expect, it } from 'vitest';
import { ElementRulesValidator } from '../element-rules-validator.js';
import { matchValueDiscriminator } from '../slice-discriminator-value-matchers.js';
import { valueCanIdentifyFixedSlice, valueMatchesFixedConstraint } from '../slice-fixed-value-matching.js';
import { matchesPattern } from '../slice-pattern-matching.js';
import type { SliceDefinition } from '../slice-types.js';

describe('slice-fixed-value-matching and ElementRulesValidator fixed decomposition', () => {
  it('identifies fixedCodeableConcept/fixedCoding slices when extra fields are present while still failing exact fixed validation', () => {
    const fixedCodeableConcept = { coding: [{ system: 'http://loinc.org', code: '48765-2' }] };
    const actualWithExtras = {
      coding: [{
        system: 'http://loinc.org',
        version: 'current',
        code: '48765-2',
        display: 'Allergies and adverse reactions',
      }],
      text: 'Allergies',
    };
    const wrongCode = { coding: [{ system: 'http://loinc.org', code: '99999-9' }] };

    expect(valueCanIdentifyFixedSlice(actualWithExtras, fixedCodeableConcept, 'fixedCodeableConcept')).toBe(true);
    expect(valueCanIdentifyFixedSlice(wrongCode, fixedCodeableConcept, 'fixedCodeableConcept')).toBe(false);
    expect(valueMatchesFixedConstraint(actualWithExtras, fixedCodeableConcept, 'fixedCodeableConcept')).toBe(false);

    const fixedCoding = { system: 'http://loinc.org', code: '48765-2' };
    expect(valueCanIdentifyFixedSlice({ ...fixedCoding, display: 'Allergies' }, fixedCoding, 'fixedCoding')).toBe(true);
    expect(valueMatchesFixedConstraint({ ...fixedCoding, display: 'Allergies' }, fixedCoding, 'fixedCoding')).toBe(false);
  });

  it('emits per-leaf profile-fixed-value-mismatch paths in ElementRulesValidator for complex fixed objects', () => {
    const validator = new ElementRulesValidator();
    const issues = validator.validate(
      {
        coding: [{
          system: 'http://loinc.org',
          version: 'current',
          code: '56445-0',
          display: 'Medication summary Doc',
        }],
        text: 'Meds doc',
      },
      {
        id: 'Composition.type',
        path: 'Composition.type',
        type: [{ code: 'CodeableConcept' }],
        fixedCodeableConcept: {
          coding: [{ system: 'http://loinc.org', code: '56445-0' }],
        },
      },
      'Composition.type',
      'http://example.org/fhir/StructureDefinition/demo-profile-1',
    );

    expect(issues.map(i => [i.code, i.path])).toEqual([
      ['profile-fixed-value-mismatch', 'Composition.type.coding[0].version'],
      ['profile-fixed-value-mismatch', 'Composition.type.coding[0].display'],
      ['profile-fixed-value-mismatch', 'Composition.type.text'],
    ]);
  });

  it('identifies value-discriminated slices with coded fixed child constraints even when extra fields are present', () => {
    const slice: SliceDefinition = {
      sliceName: 'allergies',
      path: 'Composition.section',
      min: 0,
      max: '*',
      childFixed: new Map<string, unknown>([
        ['code', { coding: [{ system: 'http://loinc.org', code: '48765-2' }] }],
      ]),
    };

    const matchingSection = {
      code: {
        coding: [{
          system: 'http://loinc.org',
          version: 'current',
          code: '48765-2',
          display: 'Allergies and adverse reactions',
        }],
        text: 'Allergies',
      },
    };
    const wrongSection = {
      code: { coding: [{ system: 'http://loinc.org', code: '99999-9' }] },
    };

    expect(matchValueDiscriminator(matchingSection, slice, 'code', matchesPattern, () => false)).toBe(true);
    expect(matchValueDiscriminator(wrongSection, slice, 'code', matchesPattern, () => false)).toBe(false);
  });
});
