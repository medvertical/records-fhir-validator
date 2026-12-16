import { describe, expect, it } from 'vitest';
import { formatMessage } from '../message-formatting.js';
import { interpolateMessageTemplate } from '../message-template-interpolation.js';

describe('profile message templates', () => {
  it('describes fixed-value mismatches with their path and values', () => {
    expect(formatMessage('profile-fixed-value-mismatch', {
      path: 'Location.status',
      expected: '"active"',
      actual: '"inactive"',
    })).toBe(
      'Element Location.status must match the fixed profile value "active"; found "inactive"',
    );
  });

  it('treats placeholder names as literals rather than regular expressions', () => {
    expect(interpolateMessageTemplate('Value {[} / {[}', { '[': 'safe' }))
      .toBe('Value safe / safe');
  });

  it('preserves braces inside supplied parameter values such as UCUM annotations', () => {
    expect(formatMessage('terminology-binding-extensible', {
      code: 'mm[Hg]{hg}',
      system: 'http://unitsofmeasure.org',
      valueSet: 'http://hl7.org/fhir/ValueSet/ucum-vitals-common|4.0.1',
    })).toBe(
      "Code 'mm[Hg]{hg}' from system 'http://unitsofmeasure.org' is not in value set 'http://hl7.org/fhir/ValueSet/ucum-vitals-common|4.0.1' (binding strength: extensible)",
    );

    expect(interpolateMessageTemplate('Detail: {value}', { value: 'a: {foo} and {bar}' }))
      .toBe('Detail: a: {foo} and {bar}');

    expect(interpolateMessageTemplate('Failed on {field}: expected {min}, found {actual}', { field: 'x{y}', min: 1 }))
      .toBe('Failed on x{y}');
  });
});
