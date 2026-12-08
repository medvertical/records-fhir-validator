import { describe, expect, it, vi } from 'vitest';
import type { ValidationIssue } from '@records-fhir/validation-types';
import {
  getImplementationGuideGlobalProfiles,
  validateImplementationGuideDependsOn,
} from '../implementation-guide-conformance.js';
import { SupportingResourceRegistry } from '../supporting-resource-registry.js';
import {
  collectParametersEmbeddedResources,
  validateParametersResourceTree,
} from '../parameters-resource-validation.js';
import type { StructureDefinition } from '../structure-definition-types.js';

function makeParametersProfile(profiles: string[]): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/test/StructureDefinition/parameters-profiled-resource-profile-params',
    name: 'TestResourceProfileInParams',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Parameters',
    snapshot: {
      element: [
        { id: 'Parameters', path: 'Parameters', min: 0, max: '*' },
        {
          id: 'Parameters.parameter',
          path: 'Parameters.parameter',
          min: 1,
          max: '1',
          slicing: { discriminator: [{ type: 'value', path: 'name' }], rules: 'closed' },
        },
        { id: 'Parameters.parameter:one', path: 'Parameters.parameter', sliceName: 'one', min: 1, max: '1' },
        { id: 'Parameters.parameter:one.name', path: 'Parameters.parameter.name', fixedString: 'one' } as never,
        {
          id: 'Parameters.parameter:one.resource',
          path: 'Parameters.parameter.resource',
          min: 1,
          type: [{ code: 'Resource', profile: profiles }],
        },
      ],
    },
  };
}

describe('ImplementationGuide global profiles and dependsOn validation', () => {
  it('returns all distinct global profiles declared across registered IGs for a resource type', () => {
    const registry = new SupportingResourceRegistry();
    registry.register({
      resourceType: 'ImplementationGuide',
      url: 'http://hl7.org/fhir/test/ImplementationGuide/ig-1',
      global: [
        { type: 'Patient', profile: 'http://hl7.org/fhir/test/StructureDefinition/patient-a' },
        { type: 'Observation', profile: 'http://hl7.org/fhir/test/StructureDefinition/obs-a' },
      ],
    });
    registry.register({
      resourceType: 'ImplementationGuide',
      url: 'http://hl7.org/fhir/test/ImplementationGuide/ig-2',
      global: [
        { type: 'Patient', profile: 'http://hl7.org/fhir/test/StructureDefinition/patient-a' },
        { type: 'Patient', profile: 'http://hl7.org/fhir/test/StructureDefinition/patient-b' },
      ],
    });

    expect(getImplementationGuideGlobalProfiles('Patient', registry)).toEqual([
      'http://hl7.org/fhir/test/StructureDefinition/patient-a',
      'http://hl7.org/fhir/test/StructureDefinition/patient-b',
    ]);
    expect(getImplementationGuideGlobalProfiles('Condition', registry)).toEqual([]);
  });

  it('warns on unresolved ImplementationGuide.dependsOn canonicals and stays quiet when resolved', () => {
    const registry = new SupportingResourceRegistry();
    registry.register({
      resourceType: 'ImplementationGuide',
      url: 'http://example.org/ImplementationGuide/known',
      packageId: 'example.known',
    });

    const ig = {
      resourceType: 'ImplementationGuide',
      url: 'http://example.org/ImplementationGuide/self',
      dependsOn: [
        { uri: 'http://somewhere.org/fhir/uv/myig-data/ImplementationGuide/missing|', packageId: 'example.missing' },
        { uri: 'http://example.org/ImplementationGuide/known|1.0.0', packageId: 'example.known' },
        { uri: 'http://example.org/ImplementationGuide/self' },
      ],
    };

    const issues = validateImplementationGuideDependsOn(ig, registry);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      severity: 'warning',
      code: 'business-rule-ig-depends-on-unresolved',
      path: 'ImplementationGuide.dependsOn[0]',
      message: "The canonical URL http://somewhere.org/fhir/uv/myig-data/ImplementationGuide/missing doesn't point to an actual ImplementationGuide resource",
    });
  });
});

describe('Parameters sliced parameter.resource profile enforcement', () => {
  const patientProfile = 'http://hl7.org/fhir/test/StructureDefinition/parameters-profiled-resource-profiles-patient';
  const patientProfile2 = 'http://hl7.org/fhir/test/StructureDefinition/parameters-profiled-resource-profiles-patient2';

  it('applies a single unambiguous slice resource type.profile to embedded resources', async () => {
    const params = {
      resourceType: 'Parameters',
      parameter: [{ name: 'one', resource: { resourceType: 'Patient', id: '1' } }],
    };
    const sd = makeParametersProfile([patientProfile]);

    const collected = collectParametersEmbeddedResources(params, sd);
    expect(collected).toHaveLength(1);
    expect(collected[0].profileUrl).toBe(patientProfile);
    expect(collected[0].requiredProfileUrl).toBe(patientProfile);

    const validate = vi.fn(async (_res, profileUrl): Promise<ValidationIssue[]> => [
      {
        id: 'i-1',
        aspect: 'structural',
        severity: 'error',
        code: 'structural-cardinality-min',
        message: 'Patient.name required',
        path: 'Patient.name',
        profile: profileUrl,
        resourceType: 'Patient',
      },
    ]);

    const issues = await validateParametersResourceTree(params, {
      recursionDepth: 0,
      maxDepth: 3,
      structureDef: sd,
      validate,
    });
    expect(validate).toHaveBeenCalledWith(params.parameter[0].resource, patientProfile, 1, false);
    expect(issues).toHaveLength(1);
    expect(issues[0].path).toBe('Parameters.parameter[0].resource.name');
  });

  it('fails open to base profile when multiple alternative profiles are listed on type.profile', () => {
    const params = {
      resourceType: 'Parameters',
      parameter: [{ name: 'one', resource: { resourceType: 'Patient', id: '1' } }],
    };
    const sd = makeParametersProfile([patientProfile, patientProfile2]);

    const collected = collectParametersEmbeddedResources(params, sd);
    expect(collected).toHaveLength(1);
    expect(collected[0].profileUrl).toBe('http://hl7.org/fhir/StructureDefinition/Patient');
    expect(collected[0].requiredProfileUrl).toBeUndefined();
  });
});
