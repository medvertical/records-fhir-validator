import { describe, expect, it } from 'vitest';
import { undefinedCoreCodeSystemIssues } from '../terminology-core-code-system-rules';

describe('legacy CodeSystem guidance', () => {
  it.each([
    ['http://hl7.org/fhir/v2/0203', 'http://terminology.hl7.org/CodeSystem/v2-0203'],
    ['http://hl7.org/fhir/v3/MaritalStatus', 'http://terminology.hl7.org/CodeSystem/v3-MaritalStatus'],
  ])('keeps %s unverified while identifying the current canonical', (system, suggestedSystem) => {
    const issues = undefinedCoreCodeSystemIssues(system, 'example', undefined, 'Patient.identifier.type.coding[0].system');
    expect(issues).toHaveLength(2);
    expect(issues[0]).toMatchObject({ severity: 'error', details: { system, suggestedSystem } });
    expect(issues[1]).toMatchObject({ severity: 'warning', details: { system, suggestedSystem,
      validationComplete: false, validationStatus: 'incomplete', fixHint: expect.stringContaining(suggestedSystem) } });
  });

  it('asks for the identifier-type code authority without substituting a ValueSet', () => {
    const issues = undefinedCoreCodeSystemIssues('http://hl7.org/fhir/identifier-type', 'MR', undefined, 'Patient.identifier.type.coding[0].system');
    expect(issues[1].details).toMatchObject({ validationComplete: false,
      fixHint: expect.stringContaining('Identify the CodeSystem that defines') });
    expect(issues[1].details).not.toHaveProperty('suggestedSystem');
  });
});
