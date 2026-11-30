import { describe, expect, it } from 'vitest';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { dedupeExactIssues, dedupeIssues, dedupeResourceTreeIssues } from '../validation-issue-dedupe.js';

function narrative(index: number, annotated: boolean): ValidationIssue {
  const path = `Bundle.entry[${index}].resource${annotated ? '/*AllergyIntolerance/allergy-1*/' : ''}.text`;
  return {
    code: 'dom-6', ruleId: 'dom-6', aspect: 'structural', severity: 'information',
    resourceType: 'AllergyIntolerance', profile: 'https://example.org/allergy', path,
    message: 'A resource should have narrative for robust management',
    details: {
      expression: 'text.`div`.exists()', constraintKey: 'dom-6',
      source: 'http://hl7.org/fhir/StructureDefinition/DomainResource',
      originalSeverity: 'warning', escalated: false,
      ...(annotated ? { bundleUnit: { entryIndex: index, resourceType: 'AllergyIntolerance', resourceId: 'allergy-1' } } : {}),
      causalEvidence: { version: 1, assertionId: annotated ? 'entry-receipt' : 'parent-receipt',
        path: annotated ? 'AllergyIntolerance.text' : path,
        subjectSha256: annotated ? 'entry-hash' : 'bundle-hash', basisSha256: annotated ? 'entry-basis' : 'parent-basis' },
    },
  };
}

describe.each([dedupeIssues, dedupeExactIssues, dedupeResourceTreeIssues])('Bundle narrative occurrence: %s', dedupe => {
  it('merges parent and recursive reports of the same constraint without mutating evidence', () => {
    const pair = [narrative(26, true), narrative(26, false)];
    const before = JSON.stringify(pair);
    expect(dedupe(pair)).toEqual([pair[0]]);
    expect(dedupe([...pair].reverse())).toHaveLength(1);
    expect(JSON.stringify(pair)).toBe(before);
  });

  it('preserves other entries and independently defined constraints', () => {
    const original = narrative(26, true);
    const variants: ValidationIssue[] = [original, narrative(27, true),
      { ...original, profile: 'https://example.org/other' },
      { ...original, aspect: 'profile' }, { ...original, severity: 'error' },
      { ...original, rawSeverity: 'error' },
      ...['expression', 'source', 'originalSeverity', 'customRuleContext'].map(key => ({
        ...original, details: { ...original.details as object, [key]: 'different' },
      })),
    ];
    expect(dedupe(variants)).toEqual(variants);
  });

  it('keeps evidence dependencies and unowned lookalikes distinct', () => {
    const original = narrative(26, true);
    for (const changed of [
      { ...narrative(26, false), ruleId: undefined },
      { ...narrative(26, false), details: { ...original.details as object, source: undefined } },
      { ...narrative(26, false), details: { ...original.details as object,
        causalEvidence: { version: 1, dependency: { relation: 'requires', causes: ['another'] } } } },
    ]) expect(dedupe([original, changed])).toHaveLength(2);
  });
});
