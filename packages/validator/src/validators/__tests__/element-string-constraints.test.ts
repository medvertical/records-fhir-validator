import { describe, expect, it } from 'vitest';
import type { ElementDefinition, StructureDefinition } from '../../core/structure-definition-types.js';
import { deepProfileValidator } from '../deep-profile-validator.js';
import {
  REGEX_EXTENSION_URL,
  validateElementStringMaxLength,
  validateElementStringRegex,
  validateSliceElementStringConstraints,
} from '../element-string-constraints.js';
import { mapToHl7IssueType } from '../../core/operation-outcome-issue-mapping.js';

describe('element-string-constraints (Fix #92)', () => {
  it('validates regex and maxLength directly', () => {
    expect(validateElementStringRegex('aaa', '(a)*', 'Parameters.parameter[0].valueString', 'Parameters')).toBeNull();
    const badRegex = validateElementStringRegex('ccc', '(a)*', 'Parameters.parameter[0].valueString', 'Parameters');
    expect(badRegex).toMatchObject({
      code: 'profile-regex-mismatch',
      severity: 'error',
      message: "Element value 'ccc' does not meet regex '(a)*'",
    });
    expect(mapToHl7IssueType(badRegex?.code)).toBe('invalid');

    // Invalid regex does not throw or emit false error
    expect(validateElementStringRegex('ccc', '[unclosed', 'Parameters.parameter[0].valueString', 'Parameters')).toBeNull();

    expect(validateElementStringMaxLength('ab', 2, 'Parameters.parameter[0].valueString', 'Parameters')).toBeNull();
    const badLen = validateElementStringMaxLength('ccc', 2, 'Parameters.parameter[0].valueString', 'Parameters');
    expect(badLen).toMatchObject({
      code: 'profile-max-length',
      severity: 'error',
      message: 'value is longer than permitted maximum length of 2',
    });
    expect(mapToHl7IssueType(badLen?.code)).toBe('invalid');
  });

  it('enforces maxLength and regex inside slices and nested _value extension slices', () => {
    const profileElements: ElementDefinition[] = [
      { id: 'Parameters.parameter:string', path: 'Parameters.parameter', sliceName: 'string' },
      { id: 'Parameters.parameter:string.name', path: 'Parameters.parameter.name', fixedString: 'string' },
      {
        id: 'Parameters.parameter:string.valueString',
        path: 'Parameters.parameter.valueString',
        type: [{ code: 'string' }],
        maxLength: 2,
        extension: [{ url: REGEX_EXTENSION_URL, valueString: '(a)*' }],
      },
      {
        id: 'Parameters.parameter:string.valueString.extension:translation',
        path: 'Parameters.parameter.valueString.extension',
        sliceName: 'translation',
        type: [{ code: 'Extension', profile: ['http://hl7.org/fhir/StructureDefinition/translation'] }],
      },
      {
        id: 'Parameters.parameter:string.valueString.extension:translation.extension:content',
        path: 'Parameters.parameter.valueString.extension.extension',
        sliceName: 'content',
      },
      {
        id: 'Parameters.parameter:string.valueString.extension:translation.extension:content.valueString:valueString',
        path: 'Parameters.parameter.valueString.extension.extension.valueString',
        sliceName: 'valueString',
        maxLength: 2,
        extension: [{ url: REGEX_EXTENSION_URL, valueString: '(b)*' }],
      },
    ];

    const badParam = {
      name: 'string',
      valueString: 'ccc',
      _valueString: {
        extension: [{
          url: 'http://hl7.org/fhir/StructureDefinition/translation',
          extension: [
            { url: 'lang', valueCode: 'en' },
            { url: 'content', valueString: 'ddd' },
          ],
        }],
      },
    };

    const issues = validateSliceElementStringConstraints(
      badParam,
      'Parameters.parameter:string',
      'Parameters.parameter[0]',
      profileElements,
      'http://hl7.org/fhir/StructureDefinition/string-extensions-and-constraints',
    );

    expect(issues.map(i => [i.code, i.path, i.severity])).toEqual([
      ['profile-regex-mismatch', 'Parameters.parameter[0].valueString', 'error'],
      ['profile-max-length', 'Parameters.parameter[0].valueString', 'error'],
      ['profile-regex-mismatch', 'Parameters.parameter[0].valueString.extension[0].extension[1].valueString', 'error'],
      ['profile-max-length', 'Parameters.parameter[0].valueString.extension[0].extension[1].valueString', 'error'],
    ]);

    const goodParam = {
      name: 'string',
      valueString: 'aa',
      _valueString: {
        extension: [{
          url: 'http://hl7.org/fhir/StructureDefinition/translation',
          extension: [
            { url: 'lang', valueCode: 'en' },
            { url: 'content', valueString: 'bb' },
          ],
        }],
      },
    };

    expect(validateSliceElementStringConstraints(
      goodParam,
      'Parameters.parameter:string',
      'Parameters.parameter[0]',
      profileElements,
    )).toEqual([]);
  });

  it('enforces regex extension on unsliced elements via DeepProfileValidator', () => {
    const structureDef: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/PatientRegex',
      name: 'PatientRegex',
      status: 'draft',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      snapshot: {
        element: [
          { id: 'Patient', path: 'Patient' },
          {
            id: 'Patient.id',
            path: 'Patient.id',
            extension: [{ url: REGEX_EXTENSION_URL, valueString: 'pat-[0-9]+' }],
          },
        ],
      },
    };

    const bad = deepProfileValidator.validate({
      resource: { resourceType: 'Patient', id: 'abc' },
      resourceType: 'Patient',
      structureDef,
    });
    expect(bad.map(i => i.code)).toEqual(['profile-regex-mismatch']);

    const good = deepProfileValidator.validate({
      resource: { resourceType: 'Patient', id: 'pat-42' },
      resourceType: 'Patient',
      structureDef,
    });
    expect(good).toEqual([]);
  });
});
