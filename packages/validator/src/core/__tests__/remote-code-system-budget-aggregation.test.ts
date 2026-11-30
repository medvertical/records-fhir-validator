import { describe, expect, it } from 'vitest';

import type { ValidationIssue } from '@records-fhir/validation-types';
import { aggregateRemoteCodeSystemBudgetIssues } from '../validation-utils';
import { validationIssue as issue } from './validation-issue-test-builders';

describe('aggregateRemoteCodeSystemBudgetIssues', () => {
  it('keeps small sets of remote budget exhaustion issues path-specific', () => {
    const issues = [
      remoteBudgetIssue('1111-1', 'Questionnaire.item[0].code'),
      remoteBudgetIssue('2222-2', 'Questionnaire.item[1].code'),
    ];

    expect(aggregateRemoteCodeSystemBudgetIssues(issues)).toEqual(issues);
  });

  it('aggregates noisy remote budget exhaustion issues by code system', () => {
    const issues = Array.from({ length: 6 }, (_, index) =>
      remoteBudgetIssue(`10000-${index}`, `Questionnaire.item[${index}].code`)
    );

    const aggregated = aggregateRemoteCodeSystemBudgetIssues(issues);

    expect(aggregated).toHaveLength(1);
    expect(aggregated[0]).toMatchObject({
      aspect: 'terminology',
      severity: 'information',
      code: 'terminology-codesystem-unverified',
      details: {
        system: 'http://loinc.org',
        reason: 'remote-budget-exhausted',
        count: 6,
        sampleCodes: ['10000-0', '10000-1', '10000-2', '10000-3', '10000-4'],
      },
    });
    expect(aggregated[0].message).toContain('6 codes from http://loinc.org');
    expect(aggregated[0].details).not.toHaveProperty('code');
    expect(aggregated[0].details).not.toHaveProperty('display');
  });

  it('keeps a single snapshot-unavailable issue path-specific and aggregates 2+ for the same system', () => {
    const single = [snapshotUnavailableIssue('2.16.840.1.113883.3.1937.777.24.5.3.6', 'Consent.provision.provision[0].code[0].coding[0].code')];
    expect(aggregateRemoteCodeSystemBudgetIssues(single)).toEqual(single);

    const repeated = [
      snapshotUnavailableIssue('2.16.840.1.113883.3.1937.777.24.5.3.6', 'Consent.provision.provision[0].code[0].coding[0].code'),
      snapshotUnavailableIssue('2.16.840.1.113883.3.1937.777.24.5.3.1', 'Consent.provision.provision[2].code[0].coding[0].code'),
    ];
    const aggregated = aggregateRemoteCodeSystemBudgetIssues(repeated);
    expect(aggregated).toHaveLength(1);
    expect(aggregated[0]).toMatchObject({
      aspect: 'terminology',
      severity: 'information',
      code: 'terminology-codesystem-unverified',
      path: 'Consent.provision.provision[0].code[0].coding[0].code',
      details: {
        system: 'urn:oid:2.16.840.1.113883.3.1937.777.24.5.3',
        reason: 'snapshot-unavailable',
        count: 2,
        sampleCodes: ['2.16.840.1.113883.3.1937.777.24.5.3.6', '2.16.840.1.113883.3.1937.777.24.5.3.1'],
        samplePaths: [
          'Consent.provision.provision[0].code[0].coding[0].code',
          'Consent.provision.provision[2].code[0].coding[0].code',
        ],
      },
    });
    expect(aggregated[0].message).toContain("CodeSystem 'urn:oid:2.16.840.1.113883.3.1937.777.24.5.3'");
    expect(aggregated[0].message).toContain('2 codes were not verified');
    expect(aggregated[0].details).not.toHaveProperty('code');
  });
});

function snapshotUnavailableIssue(code: string, path: string): ValidationIssue {
  return issue({
    aspect: 'terminology',
    severity: 'information',
    code: 'terminology-codesystem-unverified',
    message: `The selected terminology snapshot has no complete authority for CodeSystem 'urn:oid:2.16.840.1.113883.3.1937.777.24.5.3'; code '${code}' remains unverified.`,
    path,
    details: {
      code,
      system: 'urn:oid:2.16.840.1.113883.3.1937.777.24.5.3',
      reason: 'snapshot-unavailable',
      validationComplete: false,
      validationStatus: 'incomplete',
    },
  });
}

function remoteBudgetIssue(code: string, path: string): ValidationIssue {
  return issue({
    aspect: 'terminology',
    severity: 'information',
    code: 'terminology-codesystem-unverified',
    message: `Remote CodeSystem validation budget was exhausted; http://loinc.org#${code} was not verified against the terminology server`,
    path,
    details: {
      code,
      display: `Display ${code}`,
      system: 'http://loinc.org',
      reason: 'remote-budget-exhausted',
    },
  });
}
