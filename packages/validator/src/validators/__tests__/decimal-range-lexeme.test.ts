import { describe, expect, it } from 'vitest';
import { parseFhirJson } from '../../input/fhir-json-input.js';
import { resolveNumberSourceAtPath } from '../../input/number-source.js';
import {
  isLexemeOutsideSupportedDecimalRange,
  validateDecimalIssues,
  validateDecimalRange,
} from '../decimal-range-validator.js';
import { compareExactDecimalLexemes, validateElementValueBounds } from '../element-rule-value-bounds.js';

describe('raw lexeme decimal range validation (HL7 obs-decimal parity)', () => {
  it('checks mantissa digit count (>18) and exponent digit count (>4) on raw lexemes', () => {
    expect(isLexemeOutsideSupportedDecimalRange('1.0')).toBe(false);
    expect(isLexemeOutsideSupportedDecimalRange('1.00')).toBe(false);
    expect(isLexemeOutsideSupportedDecimalRange('1E-22')).toBe(false);
    expect(isLexemeOutsideSupportedDecimalRange('1e+300')).toBe(false);
    expect(isLexemeOutsideSupportedDecimalRange('100000000000000000')).toBe(false); // 18 digits
    expect(isLexemeOutsideSupportedDecimalRange('1000000000000000000')).toBe(true); // 19 digits
    expect(isLexemeOutsideSupportedDecimalRange('1.000000000000000000E-24')).toBe(true); // 19 mantissa digits
    expect(isLexemeOutsideSupportedDecimalRange('-1.000000000000000000E+245')).toBe(true); // 19 mantissa digits
    expect(isLexemeOutsideSupportedDecimalRange('1E+30000')).toBe(true); // 5 exponent digits
  });

  it('resolves raw lexemes through nested FHIR paths and warns on 19-digit exponent forms', () => {
    const json = `{
      "resourceType": "Observation",
      "component": [
        { "valueQuantity": { "value": 1E-22, "unit": "g" } },
        { "valueQuantity": { "value": 1000000000000000000, "unit": "g" } },
        { "valueQuantity": { "value": 1.000000000000000000E-24, "unit": "g" } },
        { "valueQuantity": { "value": -1.000000000000000000E+245, "unit": "g" } }
      ]
    }`;
    const resource = parseFhirJson(json).resources[0];

    const c0 = resolveNumberSourceAtPath(resource, 'Observation.component[0].valueQuantity.value', 1e-22);
    expect(c0).toBe('1E-22');
    expect(validateDecimalRange(1e-22, 'Observation.component[0].valueQuantity.value', undefined, c0)).toBeNull();

    const c1 = resolveNumberSourceAtPath(resource, 'Observation.component[1].valueQuantity.value', 1e18);
    expect(c1).toBe('1000000000000000000');
    expect(validateDecimalRange(1e18, 'Observation.component[1].valueQuantity.value', undefined, c1)).toMatchObject({
      code: 'decimal-value-out-of-range',
      severity: 'warning',
    });

    const c2 = resolveNumberSourceAtPath(resource, 'Observation.component[2].valueQuantity.value', 1e-24);
    expect(c2).toBe('1.000000000000000000E-24');
    expect(validateDecimalRange(1e-24, 'Observation.component[2].valueQuantity.value', undefined, c2)).toMatchObject({
      code: 'decimal-value-out-of-range',
      severity: 'warning',
      message: expect.stringContaining('1.000000000000000000E-24'),
    });

    const c3 = resolveNumberSourceAtPath(resource, 'Observation.component[3].valueQuantity.value', -1e245);
    expect(c3).toBe('-1.000000000000000000E+245');
    expect(validateDecimalRange(-1e245, 'Observation.component[3].valueQuantity.value', undefined, c3)).toMatchObject({
      code: 'decimal-value-out-of-range',
      severity: 'warning',
      message: expect.stringContaining('-1.000000000000000000E+245'),
    });

    // R5 also emits the official decimal regex error on >18-digit lexemes
    const r5Issues = validateDecimalIssues(1e-24, 'Observation.component[2].valueQuantity.value', undefined, c2, 'R5');
    expect(r5Issues.map(i => i.severity)).toEqual(['warning', 'error']);
    expect(r5Issues[1].code).toBe('structural-invalid-decimal-format');
  });

  it('compares high-precision decimals exactly in element value bounds beyond IEEE-754 float64 precision', () => {
    expect(compareExactDecimalLexemes('100000000000000000.1', '100000000000000000.0')).toBe(1);
    expect(compareExactDecimalLexemes('100000000000000000.00', '100000000000000000')).toBe(0);
    expect(compareExactDecimalLexemes('-1.000000000000000001e+18', '-1e+18')).toBe(-1);

    const parsed = parseFhirJson(
      '{"resourceType":"Observation","valueQuantity":{"value":100000000000000001,"unit":"mg","system":"http://unitsofmeasure.org","code":"mg"}}',
    ).resources[0];
    const bound = parseFhirJson(
      '{"resourceType":"Observation","valueQuantity":{"value":100000000000000000,"unit":"mg","system":"http://unitsofmeasure.org","code":"mg"}}',
    ).resources[0];
    const issues = validateElementValueBounds(
      parsed.valueQuantity,
      { maxValueQuantity: bound.valueQuantity },
      'Observation.valueQuantity',
    );
    expect(issues).toHaveLength(1);
    expect(issues[0].code).toBe('profile-max-value-violation');
  });
});
