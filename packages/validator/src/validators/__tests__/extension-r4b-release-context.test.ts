import { describe, expect, it, vi } from 'vitest';
import type { StructureDefinition } from '../../core/structure-definition-types.js';
import { ExtensionValidationRuntime } from '../extension-validation-runtime.js';

function makeRuntime(definitions: Record<string, StructureDefinition>, selectedCorePackage?: string) {
  const sdLoader = {
    loadProfile: vi.fn(async (url: string) => definitions[url] ?? null),
    getSelectedCorePackage: vi.fn(() => selectedCorePackage),
  } as any;
  const runtime = new ExtensionValidationRuntime({
    sdLoader,
    typeValidator: { validate: vi.fn(() => []) } as any,
    valueSetValidator: { validateBinding: vi.fn(async () => []) } as any,
    elementRulesValidator: { validate: vi.fn(() => []) } as any,
    sdFHIRPathExecutor: { execute: vi.fn(async () => []) } as any,
  });
  return { runtime, sdLoader };
}

const patientProfile: StructureDefinition = {
  resourceType: 'StructureDefinition',
  url: 'http://hl7.org/fhir/StructureDefinition/Patient',
  name: 'Patient',
  status: 'active',
  kind: 'resource',
  abstract: false,
  type: 'Patient',
  snapshot: { element: [{ id: 'Patient', path: 'Patient', min: 0, max: '*' }] },
};

describe('ExtensionValidationRuntime R4B release context', () => {
  it('enforces root version-specific-use bounds using R4B (4.3) instead of R4 (4.0)', async () => {
    const r4OnlyExt: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/fhir/StructureDefinition/r4-only-ext',
      name: 'R4OnlyExt',
      status: 'active',
      kind: 'complex-type',
      abstract: false,
      type: 'Extension',
      extension: [{
        url: 'http://hl7.org/fhir/StructureDefinition/version-specific-use',
        extension: [{ url: 'endFhirVersion', valueCode: '4.0' }],
      }] as any,
      context: [{ type: 'element', expression: 'Patient' }],
    };
    const r4bMinExt: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/fhir/StructureDefinition/r4b-min-ext',
      name: 'R4BMinExt',
      status: 'active',
      kind: 'complex-type',
      abstract: false,
      type: 'Extension',
      extension: [{
        url: 'http://hl7.org/fhir/StructureDefinition/version-specific-use',
        extension: [{ url: 'startFhirVersion', valueCode: '4.3' }],
      }] as any,
      context: [{ type: 'element', expression: 'Patient' }],
    };
    const defs = {
      [r4OnlyExt.url]: r4OnlyExt,
      [r4bMinExt.url]: r4bMinExt,
    };

    const patient = {
      resourceType: 'Patient',
      extension: [
        { url: r4OnlyExt.url, valueString: 'a' },
        { url: r4bMinExt.url, valueString: 'b' },
      ],
    };

    const r4b = makeRuntime(defs, 'hl7.fhir.r4b.core');
    const r4bResult = await r4b.runtime.validate(patient, patientProfile, {
      resource: patient,
      profileSD: patientProfile,
      strictMode: false,
      fhirVersion: 'R4',
      profileUrl: patientProfile.url,
      getValueAtPath: () => undefined,
    });
    expect(r4bResult.status).toBe('completed');
    const r4bVersionIssues = r4bResult.issues.filter(i => i.code === 'business-rule-violation');
    expect(r4bVersionIssues).toHaveLength(1);
    expect(r4bVersionIssues[0].message).toContain('r4-only-ext');
    expect(r4bVersionIssues[0].message).toContain('R4B (v4.3)');

    const r4 = makeRuntime(defs, undefined);
    const r4Result = await r4.runtime.validate(patient, patientProfile, {
      resource: patient,
      profileSD: patientProfile,
      strictMode: false,
      fhirVersion: 'R4',
      profileUrl: patientProfile.url,
      getValueAtPath: () => undefined,
    });
    expect(r4Result.status).toBe('completed');
    const r4VersionIssues = r4Result.issues.filter(i => i.code === 'business-rule-violation');
    expect(r4VersionIssues).toHaveLength(1);
    expect(r4VersionIssues[0].message).toContain('r4b-min-ext');
    expect(r4VersionIssues[0].message).toContain('R4 (v4.0)');
  });

  it('filters context[] version-specific-use entries using R4B (4.3)', async () => {
    const ext: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/fhir/StructureDefinition/r4b-ctx-ext',
      name: 'R4BCtxExt',
      status: 'active',
      kind: 'complex-type',
      abstract: false,
      type: 'Extension',
      context: [
        {
          type: 'element',
          expression: 'Patient',
          extension: [{
            url: 'http://hl7.org/fhir/StructureDefinition/version-specific-use',
            extension: [{ url: 'endFhirVersion', valueCode: '4.0' }],
          }],
        } as any,
        {
          type: 'element',
          expression: 'Observation',
        },
      ],
    };
    const patient = {
      resourceType: 'Patient',
      extension: [{ url: ext.url, valueString: 'x' }],
    };

    const r4b = makeRuntime({ [ext.url]: ext }, 'hl7.fhir.r4b.core');
    const result = await r4b.runtime.validate(patient, patientProfile, {
      resource: patient,
      profileSD: patientProfile,
      strictMode: false,
      fhirVersion: 'R4',
      profileUrl: patientProfile.url,
      getValueAtPath: () => undefined,
    });
    expect(result.status).toBe('completed');
    expect(result.issues.some(i => i.code === 'profile-extension-context-wrong')).toBe(true);
  });
});
