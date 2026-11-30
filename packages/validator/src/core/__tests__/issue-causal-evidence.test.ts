import { describe, expect, it } from 'vitest';
import { annotateIssueCausalEvidence, causalDependency, copyCausalResourceSubject, issueCausalBasis, readIssueCausalEvidence } from '../issue-causal-evidence';
import type { StructureDefinition } from '../structure-definition-types';
import type { ValidationIssue } from '@records-fhir/validation-types';

const profile = { resourceType: 'StructureDefinition', url: 'https://example.test/Patient', version: '1', type: 'Patient' } as StructureDefinition;
const issue = (): ValidationIssue => ({ code: 'constraint-violation-active', path: 'Patient.active', severity: 'error', message: 'Active required' });

describe('causal evidence capture', () => {
  it('fingerprints exact content, profile definitions, releases and settings', () => {
    const resource = { resourceType: 'Patient', id: 'p1', active: false };
    const basis = issueCausalBasis(resource, profile, 'R4', { strictness: 'strict' });
    expect(issueCausalBasis({ active: false, id: 'p1', resourceType: 'Patient' }, profile, 'R4', { strictness: 'strict' })).toEqual(basis);
    expect(issueCausalBasis({ ...resource, active: true }, profile, 'R4').subjectSha256).not.toBe(basis.subjectSha256);
    for (const other of [issueCausalBasis(resource, { ...profile, version: '2' }, 'R4'), issueCausalBasis(resource, profile, 'R5'),
      issueCausalBasis(resource, profile, 'R4', { strictness: 'standard' })]) expect(other.basisSha256).not.toBe(basis.basisSha256);
  });

  it('preserves source identity when testing a different target-profile assertion', () => {
    const source = { resourceType: 'Patient', meta: { profile: ['https://example.test/source'] } };
    const projected = { ...source, meta: { profile: [profile.url] } };
    copyCausalResourceSubject(source, projected);
    expect(issueCausalBasis(projected, profile, 'R4').subjectSha256).toBe(issueCausalBasis(source, profile, 'R4').subjectSha256);
  });

  it('serializes hashes and assertion coordinates, without input values', () => {
    const raw = issue(); const patient = { resourceType: 'Patient', id: 'private-identifier-unique', name: [{ family: 'private-name-unique' }] };
    const [annotated] = annotateIssueCausalEvidence([raw], issueCausalBasis(patient, profile, 'R4'));
    expect(readIssueCausalEvidence(annotated)?.assertionId).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(annotated.details)).not.toContain('private-identifier-unique');
    expect(JSON.stringify(annotated.details)).not.toContain('private-name-unique');
    expect(raw.details).toBeUndefined();
  });

  it('resolves deferred document consequences after their basis is known', () => {
    const raw = issue(), parent = { ...issue(), code: 'reference-target-profile-noncompliant', path: 'Composition.section.entry',
      details: { causalDependency: causalDependency('document-target', [raw]) } };
    const basis = issueCausalBasis({ resourceType: 'Bundle' }, profile, 'R4');
    const [direct, dependent] = annotateIssueCausalEvidence([raw, parent], basis);
    expect(readIssueCausalEvidence(dependent)?.dependency).toMatchObject({ complete: true,
      causes: [{ assertionId: readIssueCausalEvidence(direct)!.assertionId }] });
  });

  it('retains child assertion identity after an outer Bundle prefixes its path', () => {
    const [child] = annotateIssueCausalEvidence([issue()], issueCausalBasis({ resourceType: 'Patient' }, profile, 'R4'));
    const [wrapped] = annotateIssueCausalEvidence([{ ...child, path: `Bundle.entry[0].resource.${child.path}` }],
      issueCausalBasis({ resourceType: 'Bundle' }, { ...profile, type: 'Bundle' }, 'R4'));
    expect(readIssueCausalEvidence(wrapped)).toEqual(readIssueCausalEvidence(child));
  });

  it('keeps exact leaf witnesses through multiple conformance consequences', () => {
    const basis = issueCausalBasis({ resourceType: 'Patient' }, profile, 'R4');
    const [direct] = annotateIssueCausalEvidence([issue()], basis);
    const [dependent] = annotateIssueCausalEvidence([{ ...issue(), code: 'reference-target-profile-noncompliant',
      details: { causalDependency: causalDependency('target-profile', [direct]) } }], basis);
    const outer = causalDependency('document-target', [dependent]);
    expect(outer.complete).toBe(true);
    expect(outer.causes.map(cause => cause.assertionId)).toEqual([readIssueCausalEvidence(direct)!.assertionId]);
  });
});
