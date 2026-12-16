import { describe, expect, it } from 'vitest';
import { validatePrimitiveStringFormat } from '../primitive-string-format-validator';
import { validateIdPrimitiveFormat, validateOidPrimitiveIssues } from '../primitive-identifier-format-rules';
import { TypeValidator } from '../type-validator';
import { mapToHl7IssueType } from '../../core/operation-outcome-issue-mapping';
import { withMarkdownValidationPolicy } from '../markdown-embedded-html-rules';

describe('validatePrimitiveStringFormat string whitespace lint', () => {
  it('warns when a string value has leading or trailing whitespace', () => {
    const issue = validatePrimitiveStringFormat(' padded ', 'string', 'Patient.name[0].family');

    expect(issue).toMatchObject({
      code: 'string-whitespace-padding',
      severity: 'warning',
      path: 'Patient.name[0].family',
      details: expect.objectContaining({
        leadingWhitespace: 1,
        trailingWhitespace: 1,
        valueLength: 8,
      }),
    });
    // A padded name is well-formed clinical content and both message and
    // details are persisted, so the value must never appear in either.
    expect(issue?.message).not.toContain('padded');
    expect(JSON.stringify(issue?.details ?? {})).not.toContain('padded');
  });

  it('accepts a clean string value', () => {
    expect(validatePrimitiveStringFormat('clean', 'string', 'Patient.name[0].family')).toBeNull();
  });

  it('accepts internal whitespace', () => {
    expect(validatePrimitiveStringFormat('two words', 'string', 'Patient.name[0].text')).toBeNull();
  });

  it('leaves whitespace-only strings to the whitespace-only primitive rule', () => {
    expect(validatePrimitiveStringFormat('   ', 'string', 'Patient.name[0].family')).toBeNull();
  });

  it('treats exotic Unicode whitespace incl. U+0085 NEL as whitespace-only, not padding', () => {
    expect(validatePrimitiveStringFormat('\t\n\u000b\u000c\r \u0085\u00a0\u2000\u3000', 'string', 'Parameters.parameter[0].value[x]')).toBeNull();
  });

  it('does not lint markdown, and leaves code values to the code whitespace rule', () => {
    expect(validatePrimitiveStringFormat('trailing space ', 'markdown', 'Composition.section[0].text')).toBeNull();
    expect(validatePrimitiveStringFormat(' active', 'code', 'Patient.gender'))
      .toMatchObject({ code: 'structural-invalid-format', severity: 'error' });
  });
});

describe('validatePrimitiveStringFormat code whitespace', () => {
  it('rejects a code with leading or irregular whitespace outside Codings', () => {
    expect(validatePrimitiveStringFormat('\u00a0"GEPR"', 'code', 'CodeSystem.concept[0].code')).toMatchObject({
      code: 'structural-invalid-format',
      message: expect.stringContaining('is not valid (whitespace rules)'),
    });
    expect(validatePrimitiveStringFormat('a  b', 'code', 'Patient.gender')).not.toBeNull();
    expect(validatePrimitiveStringFormat('two words', 'code', 'CodeSystem.concept[0].code')).toBeNull();
    // A Coding's code answers to the terminology hygiene rule.
    expect(validatePrimitiveStringFormat(' x', 'code', 'Observation.code.coding[0].code')).toBeNull();
  });
});


describe('validatePrimitiveStringFormat dates', () => {
  it.each([
    ['1990-13-01', 'date'],
    ['1990-00', 'date'],
    ['0000-01-01', 'date'],
    ['0000-01-01', 'dateTime'],
    ['2020-01-01', 'instant'],
    ['2020-01-01T10:00:00', 'instant'],
  ])('rejects %s as a %s', (value, type) => {
    expect(validatePrimitiveStringFormat(value, type, 'Observation.x')).toMatchObject({ severity: 'error' });
  });

  it.each([
    ['1990', 'date'],
    ['1990-12', 'date'],
    ['1990-12-31', 'date'],
    ['2020-01-01T10:00:00.123+01:00', 'dateTime'],
    ['2020-01-01T10:00:00Z', 'instant'],
  ])('accepts %s as a %s', (value, type) => {
    expect(validatePrimitiveStringFormat(value, type, 'Observation.x')).toBeNull();
  });
});

describe('validatePrimitiveStringFormat markdown embedded HTML (FHIR-38714)', () => {
  it('warns on unescaped HTML-like tags in markdown', () => {
    expect(validatePrimitiveStringFormat('<resource type>\\<id>', 'markdown', 'Communication.note[0].text'))
      .toMatchObject({
        code: 'markdown-embedded-html',
        severity: 'warning',
        path: 'Communication.note[0].text',
      });
    expect(validatePrimitiveStringFormat('See <p>details</p>', 'markdown', 'Communication.note[0].text'))
      .toMatchObject({ code: 'markdown-embedded-html', severity: 'warning' });
  });

  it('ignores tags inside inline code or fenced code blocks and autolinks', () => {
    expect(validatePrimitiveStringFormat('Use `<tag>` inline', 'markdown', 'Communication.note[0].text')).toBeNull();
    expect(validatePrimitiveStringFormat('```\n<div>ok</div>\n```', 'markdown', 'Communication.note[0].text')).toBeNull();
    expect(validatePrimitiveStringFormat('See <https://example.org>', 'markdown', 'Communication.note[0].text')).toBeNull();
    expect(validatePrimitiveStringFormat('x < y and y > z', 'markdown', 'Communication.note[0].text')).toBeNull();
  });

  it('upgrades embedded HTML in markdown to an error when allowHtml is false', () => {
    const issue = withMarkdownValidationPolicy({ allowHtml: false }, () =>
      validatePrimitiveStringFormat('<resource type>\\<id>', 'markdown', 'Communication.note[0].text'),
    );
    expect(issue).toMatchObject({
      code: 'markdown-embedded-html',
      severity: 'error',
      path: 'Communication.note[0].text',
    });
    expect(validatePrimitiveStringFormat('<resource type>\\<id>', 'markdown', 'Communication.note[0].text'))
      .toMatchObject({ code: 'markdown-embedded-html', severity: 'warning' });
  });
});

describe('validatePrimitiveStringFormat 1 MB string max length', () => {
  it('accepts a string at exactly 1 MB (1048576 bytes)', () => {
    expect(validatePrimitiveStringFormat('a'.repeat(1_048_576), 'string', 'Location.position.id')).toBeNull();
  });

  it('rejects ASCII and multi-byte UTF-8 strings over 1 MB without leaking content', () => {
    const oversizedAscii = 'SECRET'.repeat(200_000);
    const asciiIssue = validatePrimitiveStringFormat(oversizedAscii, 'string', 'Location.position.id');
    expect(asciiIssue).toMatchObject({
      code: 'structural-invalid-format',
      severity: 'error',
      path: 'Location.position.id',
      message: 'value is longer than permitted maximum length of 1 MB (1048576 bytes)',
      details: { byteLength: 1_200_000, maxBytes: 1_048_576 },
    });
    expect(asciiIssue?.message).not.toContain('SECRET');
    expect(JSON.stringify(asciiIssue?.details ?? {})).not.toContain('SECRET');

    // 350,000 3-byte UTF-8 characters = 1,050,000 bytes > 1,048,576 bytes
    const oversizedUtf8 = '€'.repeat(350_000);
    const utf8Issue = validatePrimitiveStringFormat(oversizedUtf8, 'markdown', 'Observation.note[0].text');
    expect(utf8Issue).toMatchObject({
      code: 'structural-invalid-format',
      severity: 'error',
      path: 'Observation.note[0].text',
      details: { byteLength: 1_050_000, maxBytes: 1_048_576 },
    });
  });
});

describe('primitive oid and id format validation (Fix #91)', () => {
  it('validates oid format and URI whitespace/prefix rules', async () => {
    expect(validateOidPrimitiveIssues('urn:oid:1.2.840.10008.1.2.1', 'Parameters.parameter[0].valueOid', 'Parameters')).toEqual([]);

    const oidPrefix = validateOidPrimitiveIssues('oid:0.1.2.3', 'Parameters.parameter[0].valueOid', 'Parameters');
    expect(oidPrefix.map(i => [i.code, i.severity, mapToHl7IssueType(i.code)])).toEqual([
      ['structural-invalid-uri', 'error', 'invalid'],
      ['structural-invalid-format', 'error', 'invalid'],
    ]);

    const oidSpace = validateOidPrimitiveIssues('urn:oid: 0.1.2.3', 'Parameters.parameter[1].valueOid', 'Parameters');
    expect(oidSpace.map(i => [i.code, i.severity])).toEqual([
      ['structural-invalid-uri', 'error'],
      ['structural-invalid-format', 'error'],
    ]);

    expect(validateOidPrimitiveIssues('urn:oid:a0.1.2.3', 'Parameters.parameter[2].valueOid', 'Parameters').map(i => i.code)).toEqual([
      'structural-invalid-format',
    ]);
    expect(validateOidPrimitiveIssues('0.1.2.3', 'Parameters.parameter[3].valueOid', 'Parameters').map(i => i.code)).toEqual([
      'structural-invalid-format',
    ]);

    const tv = new TypeValidator();
    const viaTv = await tv.validate('urn:oid:a0.1.2.3', [{ code: 'oid' }], 'Parameters.parameter[0].valueOid');
    expect(viaTv.map(i => i.code)).toEqual(['structural-invalid-format']);
  });

  it('validates id primitive values while skipping Resource.id handled by sanity rules', async () => {
    expect(validateIdPrimitiveFormat('abc-123.Z', 'Parameters.parameter[0].valueId')).toBeNull();
    expect(validateIdPrimitiveFormat(':12123-23', 'Patient.id')).toBeNull();
    expect(validateIdPrimitiveFormat(':12123-23', 'Patient.contained[0].id')).toBeNull();

    for (const bad of [':12123-23', '12123/23', 'a'.repeat(65)]) {
      const issue = validateIdPrimitiveFormat(bad, 'Parameters.parameter[0].valueId');
      expect(issue).toMatchObject({
        code: 'structural-invalid-id',
        severity: 'error',
        path: 'Parameters.parameter[0].valueId',
      });
      expect(mapToHl7IssueType(issue?.code)).toBe('invalid');
    }

    const tv = new TypeValidator();
    const viaTv = await tv.validate('12123/23', [{ code: 'id' }], 'Parameters.parameter[0].valueId');
    expect(viaTv.map(i => i.code)).toEqual(['structural-invalid-id']);
  });
});
