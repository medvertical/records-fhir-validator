import { describe, expect, it } from 'vitest';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { dedupeIssuesWithTrace } from '../validation-issue-dedupe';
import { validationIssue } from './validation-issue-test-builders';
import { normalizeIssuesByAspect } from '../multi-aspect-issue-normalization';
import { applyAdvisorRules } from '../../advisor/advisor-rules';

function pair(): [ValidationIssue, ValidationIssue] {
  const details = {
    system: 'https://example.test/CodeSystem/unavailable', code: 'X', codeSystemVersion: '2026',
    validationComplete: false, validationStatus: 'incomplete',
  };
  const unresolved = validationIssue({
    aspect: 'terminology', severity: 'warning', code: 'terminology-codesystem-unresolvable',
    message: 'Definition unavailable; membership cannot be checked',
    path: 'Condition.stage[0].type.coding[0].system', profile: 'https://example.test/Profile/condition',
    resourceType: 'Condition', schemaVersion: 'R4', details,
  });
  return [unresolved, validationIssue({
    ...unresolved, id: 'unverified', severity: 'information', code: 'terminology-codesystem-unverified',
    message: 'Membership could not be verified locally',
    path: 'Condition.stage[0].type.coding[0].code',
    details: { ...details, reason: 'local-code-system-unverified' },
  })];
}

describe('missing CodeSystem uncertainty reconciliation', () => {
  it.each([false, true])('keeps the cause and traces the redundant local check (reverse=%s)', reverse => {
    const [unresolved, unverified] = pair();
    const result = dedupeIssuesWithTrace(reverse ? [unverified, unresolved] : [unresolved, unverified]);
    expect(result.issues).toEqual([unresolved]);
    expect(result.issues[0].details).toMatchObject({ validationComplete: false, validationStatus: 'incomplete' });
    expect(result.suppressions).toEqual([{
      ruleId: 'unresolved-system-over-local-unverified', issue: unverified,
    }]);
  });

  it.each<Partial<ValidationIssue>>([
    { path: 'Condition.stage[1].type.coding[0].code' },
    { path: 'Condition.stage[0].type.coding[1].code' },
    { path: 'Condition.code.coding[0].code' },
    { path: 'Bundle.entry[1].resource.stage[0].type.coding[0].code' },
    { path: 'Condition.contained[1].stage[0].type.coding[0].code' },
    { profile: 'https://example.test/Profile/other' },
    { definitionProfile: 'https://example.test/Profile/defining-extension' },
    { schemaVersion: 'R5' },
    { resourceType: 'Observation' },
    { severity: 'error' },
    { code: 'terminology-binding-unverified' },
  ])('retains a distinct diagnostic: %j', change => {
    const [unresolved, unverified] = pair();
    Object.assign(unverified, change);
    expect(dedupeIssuesWithTrace([unresolved, unverified]).issues).toEqual([unresolved, unverified]);
  });

  it.each([
    { system: 'https://example.test/CodeSystem/other' }, { code: 'x' },
    { codeSystemVersion: '2025' }, { codeSystemVersion: undefined },
    { sourceProfile: 'https://example.test/Profile/other' },
    { bundleUnit: { entryIndex: 1, resourceType: 'Condition', resourceId: 'other' } },
    { fieldPath: 'Condition.stage[1].type.coding[0].code' },
    { reason: 'snapshot-unavailable' }, { reason: 'no-server' },
    { reason: 'delegation-disabled' }, { reason: 'remote-budget-exhausted' },
    { reason: 'codesystem-incomplete' },
  ])('retains distinct edition, scope or cause: %j', change => {
    const [unresolved, unverified] = pair();
    unverified.details = { ...(typeof unverified.details === 'object' ? unverified.details : {}), ...change };
    expect(dedupeIssuesWithTrace([unresolved, unverified]).issues).toEqual([unresolved, unverified]);
  });

  it('does not replace the only explicit incompleteness evidence with a legacy warning', () => {
    const [unresolved, unverified] = pair();
    unresolved.details = {
      system: 'https://example.test/CodeSystem/unavailable', code: 'X', codeSystemVersion: '2026',
    };
    expect(dedupeIssuesWithTrace([unresolved, unverified]).issues).toEqual([unresolved, unverified]);
  });

  it('retains incompleteness when another rule suppresses the unresolved definition', () => {
    const [unresolved, unverified] = pair();
    const malformed = validationIssue({ code: 'structural-invalid-uri', path: unresolved.path });
    expect(dedupeIssuesWithTrace([unresolved, unverified, malformed]).issues).toEqual([unverified, malformed]);
  });

  it('keeps the local-only uncertainty when there is no specific cause', () => {
    const [, unverified] = pair();
    expect(dedupeIssuesWithTrace([unverified]).issues).toEqual([unverified]);
  });

  it('preserves cloned governance evidence with its suppression cause without mutating or applying twice', () => {
    const [unresolved, unverified] = pair();
    const governed = applyAdvisorRules([unresolved, unverified], []);
    expect(governed.evidenceIssues[1]).not.toBe(unverified);
    const before = structuredClone(governed.evidenceIssues);
    const result = normalizeIssuesByAspect([{
      aspect: 'terminology', issues: governed.resultIssues, evidenceIssues: governed.evidenceIssues,
      validationTime: 1, isValid: true,
    }]);
    expect(result[0].issues).toEqual([unresolved]);
    expect(result[0].evidenceIssues?.[1]).toMatchObject({
      code: unverified.code, rawMessage: unverified.message, rawSeverity: 'information',
      disposition: 'suppressed', advisoryApplications: [{
        ruleId: 'builtin-dedupe:unresolved-system-over-local-unverified', action: 'suppress',
        before: 'information', after: 'suppressed',
      }],
    });
    expect(governed.evidenceIssues).toEqual(before);
    expect(normalizeIssuesByAspect(result)).toEqual(result);
  });

  it('suppresses redundant snapshot-unavailable when terminology-binding-unverified covers the same coding', () => {
    const bindingUnverified = validationIssue({
      aspect: 'terminology',
      severity: 'information',
      code: 'terminology-binding-unverified',
      message: 'Binding could not be verified',
      path: 'Consent.provision.provision[0].code[0]',
      profile: 'https://www.medizininformatik-initiative.de/fhir/modul-consent/StructureDefinition/mii-pr-consent-einwilligung',
      resourceType: 'Consent',
      schemaVersion: 'R4',
      details: {
        system: 'urn:oid:2.16.840.1.113883.3.1937.777.24.5.3',
        code: '2.16.840.1.113883.3.1937.777.24.5.3.6',
        validationComplete: false,
        validationStatus: 'incomplete',
      },
    });
    const redundantSnapshot = validationIssue({
      aspect: 'terminology',
      severity: 'information',
      code: 'terminology-codesystem-unverified',
      message: 'The selected terminology snapshot has no complete authority',
      path: 'Consent.provision.provision[0].code[0].coding[0].code',
      resourceType: 'Consent',
      schemaVersion: 'R4',
      details: {
        system: 'urn:oid:2.16.840.1.113883.3.1937.777.24.5.3',
        code: '2.16.840.1.113883.3.1937.777.24.5.3.6',
        reason: 'snapshot-unavailable',
        validationComplete: false,
        validationStatus: 'incomplete',
      },
    });
    const distinctProvision = validationIssue({
      ...redundantSnapshot,
      id: 'distinct-provision',
      path: 'Consent.provision.provision[2].code[0].coding[0].code',
    });

    const result = dedupeIssuesWithTrace([bindingUnverified, redundantSnapshot, distinctProvision]);
    expect(result.issues).toEqual([bindingUnverified, distinctProvision]);
    expect(result.suppressions).toEqual([{
      ruleId: 'unresolved-system-over-local-unverified',
      issue: redundantSnapshot,
    }]);
  });
});
