import { describe, expect, it } from 'vitest';
import { TerminologyResourceValidator } from '../terminology-resource-validator';

describe('TerminologyResourceValidator — HL7 concept-property URI allowlist', () => {
  const validator = new TerminologyResourceValidator();

  function cs(property: any[]) {
    return {
      resourceType: 'CodeSystem',
      url: 'http://example.org/cs',
      status: 'active',
      content: 'complete',
      caseSensitive: true,
      concept: [{ code: 'a', display: 'a' }],
      property,
    };
  }

  it('flags unknown URIs in the HL7 concept-properties namespace', () => {
    const issues = validator.validate(cs([
      { code: 'order', uri: 'http://hl7.org/fhir/concept-properties#order', type: 'decimal' },
    ]));
    const unknown = issues.filter(i => i.code === 'business-rule-cs-unknown-hl7-property');
    expect(unknown).toHaveLength(1);
    expect(unknown[0].severity).toBe('error');
    expect(unknown[0].path).toBe('CodeSystem.property[0]');
    expect(unknown[0].message).toContain("Unknown CodeSystem Property 'http://hl7.org/fhir/concept-properties#order'");
    expect(unknown[0].message).toContain('do not create it in the HL7 namespace');
  });

  it('also reports the unresolved property URI warning in R5', () => {
    const issues = validator.validate(cs([
      { code: 'order', uri: 'http://hl7.org/fhir/concept-properties#order', type: 'decimal' },
    ]), 'R5');

    expect(issues).toContainEqual(expect.objectContaining({
      code: 'tx-codesystem-property-uri-unresolvable',
      severity: 'warning',
      path: 'CodeSystem.property[0]',
    }));
  });

  it('accepts the spec-listed property URIs', () => {
    const allowed = ['status', 'inactive', 'effectiveDate', 'deprecationDate', 'parent',
                     'child', 'partOf', 'synonym', 'comment', 'notSelectable', 'abstract-type', 'kind', 'interface'];
    for (const suffix of allowed) {
      const issues = validator.validate(cs([
        { code: suffix, uri: `http://hl7.org/fhir/concept-properties#${suffix}`, type: 'string' },
      ]));
      expect(
        issues.some(i => i.code === 'business-rule-cs-unknown-hl7-property'),
        `${suffix} should be accepted`,
      ).toBe(false);
    }
  });

  it('does not flag custom property URIs outside the HL7 namespace', () => {
    const issues = validator.validate(cs([
      { code: 'priority', uri: 'http://example.org/cs-properties#priority', type: 'integer' },
    ]));
    expect(issues.some(i => i.code === 'business-rule-cs-unknown-hl7-property')).toBe(false);
  });

  it('does not run on non-CodeSystem resources', () => {
    const issues = validator.validate({
      resourceType: 'ValueSet',
      url: 'http://example.org/vs',
      status: 'active',
    });
    expect(issues.some(i => i.code === 'business-rule-cs-unknown-hl7-property')).toBe(false);
  });

  it('warns when an HL7 not-present CodeSystem omits caseSensitive', () => {
    const issues = validator.validate({
      resourceType: 'CodeSystem',
      url: 'http://hl7.org/fhir/test/CodeSystem/example',
      status: 'draft',
      content: 'not-present',
    });

    expect(issues).toContainEqual(expect.objectContaining({
      code: 'tx-codesystem-missing-casesensitive',
      severity: 'warning',
      path: 'CodeSystem',
    }));
  });

  it('warns once per invalid (property, valueCode) pair when a code-typed property value is not in the CodeSystem', () => {
    const issues = validator.validate({
      resourceType: 'CodeSystem',
      url: 'http://terminology.hl7.org/CodeSystem/v2-0066',
      status: 'active',
      content: 'complete',
      caseSensitive: true,
      property: [
        { code: 'status', uri: 'http://terminology.hl7.org/CodeSystem/utg-concept-properties#status', type: 'code' },
        { code: 'deprecated', uri: 'http://terminology.hl7.org/CodeSystem/utg-concept-properties#v2-table-deprecated', type: 'code' },
      ],
      concept: [
        { code: '1', display: 'One', property: [{ code: 'status', valueCode: 'A' }] },
        { code: 'F', display: 'Full', property: [{ code: 'deprecated', valueCode: '2.9' }, { code: 'status', valueCode: 'A' }] },
        { code: '2', display: 'Two', property: [{ code: 'deprecated', valueCode: '2.9' }, { code: 'status', valueCode: 'A' }] },
      ],
    }, 'R5');

    const propCodeIssues = issues.filter(i => i.code === 'tx-codesystem-property-code-not-in-system');
    expect(propCodeIssues).toHaveLength(2);
    expect(propCodeIssues).toEqual([
      expect.objectContaining({
        severity: 'warning',
        path: 'CodeSystem.concept[0].property[0]',
        message: "The code 'A' is not a valid code in this code system",
      }),
      expect.objectContaining({
        severity: 'warning',
        path: 'CodeSystem.concept[1].property[0]',
        message: "The code '2.9' is not a valid code in this code system",
      }),
    ]);
  });
});
