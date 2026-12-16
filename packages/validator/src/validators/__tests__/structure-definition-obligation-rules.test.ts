import { describe, expect, it } from 'vitest';
import type { StructureDefinition } from '../../core/structure-definition-types.js';
import type { StructureDefinitionLoader } from '../../core/structure-definition-loader.js';
import { mapToHl7IssueType } from '../../core/operation-outcome-issue-mapping.js';
import { validateSdObligationProfiles } from '../structure-definition-obligation-rules.js';

function makeStubLoader(defs: Record<string, Partial<StructureDefinition>>): StructureDefinitionLoader {
  return {
    loadProfile: async (url: string) => (defs[url] as StructureDefinition | undefined) ?? null,
    loadReferencedProfile: async (url: string) => (defs[url] as StructureDefinition | undefined) ?? null,
  } as unknown as StructureDefinitionLoader;
}

describe('structure-definition-obligation-rules (Fix #56)', () => {
  it('flags disallowed extensions, changed binding strengths, and binding properties on obligation profiles', async () => {
    const loader = makeStubLoader({
      'http://example.org/StructureDefinition/patient-op-base': {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/patient-op-base',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
        snapshot: {
          element: [
            {
              id: 'Patient.maritalStatus',
              path: 'Patient.maritalStatus',
              binding: { strength: 'extensible', valueSet: 'http://hl7.org/fhir/ValueSet/marital-status' },
            },
          ],
        },
      },
    });

    const opProfile = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/patient-op2',
      status: 'draft',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      baseDefinition: 'http://example.org/StructureDefinition/patient-op-base',
      derivation: 'constraint',
      extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/obligation-profile', valueBoolean: true }],
      differential: {
        element: [
          {
            id: 'Patient.birthDate',
            path: 'Patient.birthDate',
            extension: [{ url: 'http://hl7.org/fhir/tools/StructureDefinition/obligation', valueCode: 'can-send' }],
          },
          {
            id: 'Patient.deceased[x]',
            path: 'Patient.deceased[x]',
            extension: [{ url: 'http://something', valueString: 'something' }],
          },
          {
            id: 'Patient.maritalStatus',
            path: 'Patient.maritalStatus',
            binding: { strength: 'example', description: 'something' },
          },
        ],
      },
    } as unknown as StructureDefinition;

    const issues = await validateSdObligationProfiles(opProfile, 'R4', loader);
    expect(issues.map(i => ({ code: i.code, severity: i.severity, path: i.path, hl7: mapToHl7IssueType(i.code) }))).toEqual([
      {
        code: 'sd-obligation-disallowed-property',
        severity: 'error',
        path: 'StructureDefinition.differential.element[1].extension[0]',
        hl7: 'invalid',
      },
      {
        code: 'sd-obligation-binding-strength-changed',
        severity: 'error',
        path: 'StructureDefinition.differential.element[2].binding.strength',
        hl7: 'invalid',
      },
      {
        code: 'sd-obligation-disallowed-binding-property',
        severity: 'error',
        path: 'StructureDefinition.differential.element[2].binding.description',
        hl7: 'invalid',
      },
    ]);
  });

  it('validates inherit-obligations target markers and matching base definitions', async () => {
    const loader = makeStubLoader({
      'http://example.org/StructureDefinition/op1': {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/op1',
        baseDefinition: 'http://example.org/StructureDefinition/patient-op-base',
        extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/obligation-profile', valueBoolean: true }],
      } as Partial<StructureDefinition>,
      'http://example.org/StructureDefinition/not-op': {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/not-op',
        baseDefinition: 'http://example.org/StructureDefinition/patient-op-base',
      } as Partial<StructureDefinition>,
      'http://example.org/StructureDefinition/op2a': {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/op2a',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
        extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/obligation-profile', valueBoolean: true }],
      } as Partial<StructureDefinition>,
    });

    const inheriting = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/patient-op3',
      status: 'draft',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      baseDefinition: 'http://example.org/StructureDefinition/patient-op-base',
      extension: [
        { url: 'http://hl7.org/fhir/StructureDefinition/inherit-obligations', valueCanonical: 'http://example.org/StructureDefinition/op1' },
        { url: 'http://hl7.org/fhir/StructureDefinition/inherit-obligations', valueCanonical: 'http://example.org/StructureDefinition/not-op' },
        { url: 'http://hl7.org/fhir/StructureDefinition/inherit-obligations', valueCanonical: 'http://example.org/StructureDefinition/op2a' },
      ],
    } as unknown as StructureDefinition;

    const issues = await validateSdObligationProfiles(inheriting, 'R4', loader);
    expect(issues.map(i => ({ code: i.code, path: i.path, hl7: mapToHl7IssueType(i.code) }))).toEqual([
      {
        code: 'sd-inherit-obligations-not-obligation-profile',
        path: 'StructureDefinition.extension[1]',
        hl7: 'invalid',
      },
      {
        code: 'sd-inherit-obligations-different-base',
        path: 'StructureDefinition.extension[2]',
        hl7: 'invalid',
      },
    ]);
  });
});
