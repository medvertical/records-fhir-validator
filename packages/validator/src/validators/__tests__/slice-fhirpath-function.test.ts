import { describe, expect, it } from 'vitest';
import type { StructureDefinition } from '../../core/structure-definition-types.js';
import { SDFHIRPathExecutor } from '../sd-fhirpath-executor.js';
import { evaluateSliceFhirPathFunction } from '../slice-fhirpath-function.js';
import { validateUriFormat } from '../uri-format-validator.js';

const SLICE_PROFILE_URL = 'http://hl7.org/fhir/test/StructureDefinition/slice-profile';

function makeTelecomSliceProfile(): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url: SLICE_PROFILE_URL,
    name: 'SliceTestProfile',
    status: 'draft',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    snapshot: {
      element: [
        { id: 'Patient', path: 'Patient', min: 0, max: '*' },
        {
          id: 'Patient.telecom',
          path: 'Patient.telecom',
          min: 0,
          max: '*',
          slicing: {
            discriminator: [{ type: 'value', path: 'system' }],
            rules: 'open',
          },
          constraint: [
            {
              key: 'spt-1',
              severity: 'error',
              human: 'Phone numbers must have a use',
              expression: "slice(%profile, 'phone').all(use.exists())",
            },
          ],
        },
        { id: 'Patient.telecom:phone', path: 'Patient.telecom', sliceName: 'phone', min: 0, max: '*' },
        { id: 'Patient.telecom:phone.system', path: 'Patient.telecom.system', min: 0, max: '1', fixedCode: 'phone' } as never,
        { id: 'Patient.telecom:email', path: 'Patient.telecom', sliceName: 'email', min: 0, max: '*' },
        { id: 'Patient.telecom:email.system', path: 'Patient.telecom.system', min: 0, max: '1', fixedCode: 'email' } as never,
      ],
    },
  };
}

describe('FHIRPath slice(%profile, name) and canonical trailing-pipe rules', () => {
  it('filters items matching the named slice in evaluateSliceFhirPathFunction', () => {
    const profile = makeTelecomSliceProfile();
    const telecom = [
      { system: 'phone', value: '+1 555 111 1111', use: 'home' },
      { system: 'email', value: 'one@one.com' },
      { system: 'phone', value: '+1 555 222 2222' },
    ];

    const phoneItems = evaluateSliceFhirPathFunction(
      telecom,
      SLICE_PROFILE_URL,
      'phone',
      { structureDef: profile },
      'Patient.telecom[0]',
    );
    expect(phoneItems).toEqual([telecom[0], telecom[2]]);

    expect(
      evaluateSliceFhirPathFunction(telecom, 'http://example.org/other', 'phone', { structureDef: profile }),
    ).toEqual([]);
  });

  it('disambiguates identical slice names across distinct element paths using elementPath', () => {
    const profile: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/sd/dual-slice',
      name: 'DualSlice',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      snapshot: {
        element: [
          { id: 'Patient', path: 'Patient', min: 0, max: '*' },
          {
            id: 'Patient.telecom',
            path: 'Patient.telecom',
            slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'open' },
          },
          { id: 'Patient.telecom:primary', path: 'Patient.telecom', sliceName: 'primary' },
          { id: 'Patient.telecom:primary.system', path: 'Patient.telecom.system', fixedCode: 'phone' } as never,
          {
            id: 'Patient.contact.telecom',
            path: 'Patient.contact.telecom',
            slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'open' },
          },
          { id: 'Patient.contact.telecom:primary', path: 'Patient.contact.telecom', sliceName: 'primary' },
          { id: 'Patient.contact.telecom:primary.system', path: 'Patient.contact.telecom.system', fixedCode: 'email' } as never,
        ],
      },
    };
    const emailEntry = { system: 'email', value: 'a@b.test' };
    expect(
      evaluateSliceFhirPathFunction([emailEntry], profile.url, 'primary', { structureDef: profile }, 'Patient.telecom[0]'),
    ).toEqual([]);
    expect(
      evaluateSliceFhirPathFunction([emailEntry], profile.url, 'primary', { structureDef: profile }, 'Patient.contact[0].telecom[0]'),
    ).toEqual([emailEntry]);
  });

  it('reports constraint violation only on phone telecom missing use via SDFHIRPathExecutor', async () => {
    const executor = new SDFHIRPathExecutor();
    const patient = {
      resourceType: 'Patient',
      id: 'slice-instance',
      telecom: [
        { system: 'phone', value: '+1 555 111 1111', use: 'home' },
        { system: 'email', value: 'one@one.com' },
        { system: 'phone', value: '+1 555 222 2222' },
        { system: 'email', value: 'two@two.com', use: 'home' },
      ],
    };

    const issues = await executor.execute({
      resource: patient,
      resourceType: 'Patient',
      structureDef: makeTelecomSliceProfile(),
      fhirVersion: 'R5',
    });

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      severity: 'error',
      path: 'Patient.telecom[2]',
      message: 'Phone numbers must have a use',
    });
  });

  it('rejects canonical URLs ending in "|" while accepting versioned canonicals', () => {
    const issue = validateUriFormat(
      'http://somewhere.org/fhir/uv/myig-data/ImplementationGuide/example|',
      'ImplementationGuide.dependsOn[0].uri',
      'ImplementationGuide',
      undefined,
      'canonical',
    );
    expect(issue).toMatchObject({
      severity: 'error',
      code: 'business-rule-canonical-trailing-pipe',
      path: 'ImplementationGuide.dependsOn[0].uri',
      message: "The canonical URL cannot end in '|'",
    });

    expect(
      validateUriFormat(
        'http://somewhere.org/fhir/uv/myig-data/ImplementationGuide/example|1.0.0',
        'ImplementationGuide.dependsOn[0].uri',
        'ImplementationGuide',
        undefined,
        'canonical',
      ),
    ).toBeNull();
  });
});
