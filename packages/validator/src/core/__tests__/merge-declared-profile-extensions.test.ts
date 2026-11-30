import { describe, expect, it } from 'vitest';
import { dedupeIssues, mergeDeclaredProfileIssues } from '../validation-issue-dedupe.js';
import { validationIssue as issue } from './validation-issue-test-builders.js';

const RECOMMENDED_ACTION = 'http://hl7.org/fhir/uv/genomics-reporting/StructureDefinition/recommended-action';

describe('mergeDeclaredProfileIssues extension selector deduplication', () => {
  it('merges an indexed extension issue and a url-selected duplicate across declared profiles without collapsing distinct repeats', () => {
    const existing = [
      issue({
        aspect: 'structural',
        code: 'reference-target-type-invalid',
        severity: 'error',
        path: 'DiagnosticReport.extension[0].value.ofType(Reference)',
        resourceType: 'DiagnosticReport',
        message: "The type 'Patient' implied by the reference URL Patient/aaa is not a valid Target for this element (must be one of [Task])",
        details: { actualTarget: 'Patient', allowedTargets: ['Task'], reference: 'Patient/aaa' },
      }),
      issue({
        aspect: 'structural',
        code: 'reference-target-type-invalid',
        severity: 'error',
        path: 'DiagnosticReport.extension[1].value.ofType(Reference)',
        resourceType: 'DiagnosticReport',
        message: "The type 'Patient' implied by the reference URL Patient/bbb is not a valid Target for this element (must be one of [Task])",
        details: { actualTarget: 'Patient', allowedTargets: ['Task'], reference: 'Patient/bbb' },
      }),
    ];

    const incoming = [
      issue({
        aspect: 'structural',
        code: 'reference-target-type-invalid',
        severity: 'error',
        path: `DiagnosticReport.extension[url='${RECOMMENDED_ACTION}'].value.ofType(Reference)`,
        resourceType: 'DiagnosticReport',
        message: "The type 'Patient' implied by the reference URL Patient/aaa is not a valid Target for this element (must be one of [Task])",
        details: { actualTarget: 'Patient', allowedTargets: ['Task'], reference: 'Patient/aaa' },
      }),
      issue({
        aspect: 'structural',
        code: 'reference-target-type-invalid',
        severity: 'error',
        path: `DiagnosticReport.extension[url='${RECOMMENDED_ACTION}'].value.ofType(Reference)`,
        resourceType: 'DiagnosticReport',
        message: "The type 'Patient' implied by the reference URL Patient/bbb is not a valid Target for this element (must be one of [Task])",
        details: { actualTarget: 'Patient', allowedTargets: ['Task'], reference: 'Patient/bbb' },
      }),
    ];

    mergeDeclaredProfileIssues(existing, incoming);

    expect(existing).toHaveLength(2);
    expect(existing.map(item => item.path)).toEqual([
      'DiagnosticReport.extension[0].value.ofType(Reference)',
      'DiagnosticReport.extension[1].value.ofType(Reference)',
    ]);
  });

  it('prefers the indexed extension path when the url-selected profile runs first', () => {
    const existing = [
      issue({
        aspect: 'structural',
        code: 'reference-target-type-invalid',
        severity: 'error',
        path: `DiagnosticReport.extension[url='${RECOMMENDED_ACTION}'].value.ofType(Reference)`,
        resourceType: 'DiagnosticReport',
        message: "The type 'Patient' implied by the reference URL Patient/aaa is not a valid Target for this element (must be one of [Task])",
      }),
    ];
    const incoming = [
      issue({
        aspect: 'structural',
        code: 'reference-target-type-invalid',
        severity: 'error',
        path: 'DiagnosticReport.extension[0].value.ofType(Reference)',
        resourceType: 'DiagnosticReport',
        message: "The type 'Patient' implied by the reference URL Patient/aaa is not a valid Target for this element (must be one of [Task])",
      }),
    ];

    mergeDeclaredProfileIssues(existing, incoming);

    expect(existing).toHaveLength(1);
    expect(existing[0].path).toBe('DiagnosticReport.extension[0].value.ofType(Reference)');
  });

  it('keeps distinct indexed sibling extensions even when they share the same message', () => {
    const existing = [
      issue({
        aspect: 'structural',
        code: 'profile-extension-missing-value',
        severity: 'error',
        path: 'DiagnosticReport.extension[0]',
        resourceType: 'DiagnosticReport',
        message: 'Extension requires a value',
      }),
    ];
    const incoming = [
      issue({
        aspect: 'structural',
        code: 'profile-extension-missing-value',
        severity: 'error',
        path: 'DiagnosticReport.extension[1]',
        resourceType: 'DiagnosticReport',
        message: 'Extension requires a value',
      }),
    ];

    mergeDeclaredProfileIssues(existing, incoming);

    expect(existing).toHaveLength(2);
  });

  it('keeps distinct invalid references reported on repeated url-selected extensions during dedupeIssues', () => {
    const deduped = dedupeIssues([
      issue({
        aspect: 'structural',
        code: 'reference-target-type-invalid',
        severity: 'error',
        path: `DiagnosticReport.extension[url='${RECOMMENDED_ACTION}'].value.ofType(Reference)`,
        resourceType: 'DiagnosticReport',
        message: "The type 'Patient' implied by the reference URL Patient/aaa is not a valid Target for this element (must be one of [Task])",
        details: { actualTarget: 'Patient', allowedTargets: ['Task'], reference: 'Patient/aaa' },
      }),
      issue({
        aspect: 'structural',
        code: 'reference-target-type-invalid',
        severity: 'error',
        path: `DiagnosticReport.extension[url='${RECOMMENDED_ACTION}'].value.ofType(Reference)`,
        resourceType: 'DiagnosticReport',
        message: "The type 'Patient' implied by the reference URL Patient/bbb is not a valid Target for this element (must be one of [Task])",
        details: { actualTarget: 'Patient', allowedTargets: ['Task'], reference: 'Patient/bbb' },
      }),
    ]);

    expect(deduped).toHaveLength(2);
  });
});
