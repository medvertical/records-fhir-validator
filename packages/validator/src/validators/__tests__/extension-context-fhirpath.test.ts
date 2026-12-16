import { describe, expect, it } from 'vitest';
import { validateExtensionContextUsage } from '../extension-context-usage';
import { walkResourceExtensions } from '../extension-resource-walk';
import type { NormalizedExtensionContext } from '../extension-context-matching';
import type { ValidationIssue } from '@records-fhir/validation-types';
import type { StructureDefinition } from '../../core/structure-definition-types';

const EXT_URL = 'http://hl7.org/fhir/test/StructureDefinition/ext-ctxt-defn';
const INTERPRETER_REQUIRED = 'http://hl7.org/fhir/StructureDefinition/patient-interpreterRequired';
const CADAVERIC_DONOR = 'http://hl7.org/fhir/StructureDefinition/patient-cadavericDonor';

const DECLARED_CONTEXTS: NormalizedExtensionContext[] = [
  { type: 'element', expression: 'Patient' },
  { type: 'element', expression: 'Patient.name' },
  { type: 'extension', expression: INTERPRETER_REQUIRED },
  { type: 'fhirpath', expression: "Patient.address.where(use = 'home')" },
];

const patientSd = {
  resourceType: 'StructureDefinition',
  url: 'http://hl7.org/fhir/StructureDefinition/Patient',
  name: 'Patient',
  status: 'active',
  kind: 'resource',
  abstract: false,
  type: 'Patient',
} as StructureDefinition;

const LOGICAL_PATHS: Record<string, readonly string[]> = {
  'Patient.address': ['Patient.address', 'Address'],
  'Patient.active': ['Patient.active', 'boolean'],
  'Extension.valueBoolean': ['Extension.valueBoolean', 'Extension.value[x]', 'Extension.value.ofType(boolean)', 'boolean'],
};

async function runWalk(resource: Record<string, unknown>): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  await walkResourceExtensions(
    resource,
    resource.resourceType as string,
    { resource, fhirVersion: 'R4', profileSD: patientSd },
    new Set(),
    new Set(),
    issues,
    {
      maxNestedExtensionDepth: 5,
      resolveExtensionUrl: async () => 'resolvable',
      getDeclaredContexts: async url => (url === EXT_URL ? DECLARED_CONTEXTS : null),
      resolveLogicalPaths: async site => LOGICAL_PATHS[site.elementPath] ?? null,
    },
  );
  return issues;
}

describe('extension context FHIRPath & value-child parentExtensionUrl', () => {
  it('allows Patient.address.where(use = \'home\') on home address and rejects work address, Patient._active, and Organization', async () => {
    const goodAddress = await runWalk({
      resourceType: 'Patient',
      id: 'good-address',
      address: [{ use: 'home', extension: [{ url: EXT_URL, valueBoolean: true }] }],
    });
    expect(goodAddress.filter(issue => issue.code === 'profile-extension-context-wrong')).toEqual([]);

    const badAddress = await runWalk({
      resourceType: 'Patient',
      id: 'bad-address',
      address: [{ use: 'work', extension: [{ url: EXT_URL, valueBoolean: true }] }],
    });
    expect(badAddress).toEqual([expect.objectContaining({
      code: 'profile-extension-context-wrong',
      severity: 'error',
      path: 'Patient.address[0].extension[0]',
    })]);

    const badActive = await runWalk({
      resourceType: 'Patient',
      id: 'bad-active',
      active: true,
      _active: { extension: [{ url: EXT_URL, valueBoolean: true }] },
    });
    expect(badActive).toEqual([expect.objectContaining({
      code: 'profile-extension-context-wrong',
      severity: 'error',
      path: 'Patient.active.extension[0]',
    })]);

    const badOrg = await runWalk({
      resourceType: 'Organization',
      id: 'bad-org',
      extension: [{ url: EXT_URL, valueBoolean: true }],
    });
    expect(badOrg).toEqual([expect.objectContaining({
      code: 'profile-extension-context-wrong',
      severity: 'error',
      path: 'Organization.extension[0]',
    })]);
  });

  it('propagates parentExtensionUrl onto Extension.value[x] primitive sidecars and enforces extension context rules', async () => {
    const goodNestedValue = await runWalk({
      resourceType: 'Patient',
      id: 'good-ext-value',
      extension: [{
        url: INTERPRETER_REQUIRED,
        valueBoolean: true,
        _valueBoolean: { extension: [{ url: EXT_URL, valueBoolean: true }] },
      }],
    });
    expect(goodNestedValue.filter(issue => issue.code === 'profile-extension-context-wrong')).toEqual([]);

    const badNestedValue = await runWalk({
      resourceType: 'Patient',
      id: 'bad-ext-value',
      extension: [{
        url: CADAVERIC_DONOR,
        valueBoolean: true,
        _valueBoolean: { extension: [{ url: EXT_URL, valueBoolean: true }] },
      }],
    });
    expect(badNestedValue).toEqual([expect.objectContaining({
      code: 'profile-extension-context-wrong',
      severity: 'error',
      path: 'Patient.extension[0].valueBoolean.extension[0]',
    })]);
  });

  it('keeps FHIRPath contexts with resolve() indeterminate', async () => {
    const resource = { resourceType: 'Patient', id: 'p1', active: true };
    const issues = await validateExtensionContextUsage({
      url: EXT_URL,
      path: 'Patient.extension[0]',
      site: { resourceType: 'Patient', elementPath: 'Patient', attachment: 'resource-root' },
      resourceType: 'Patient',
      fhirVersion: 'R4',
      parentElement: resource,
      resource,
      getDeclaredContexts: async () => [
        { type: 'fhirpath', expression: 'Patient.managingOrganization.resolve()' },
      ],
    });
    expect(issues).toEqual([]);
  });

  it('rejects element-only extension contexts used as a nested sub-extension when parent differs', async () => {
    const bodySiteUrl = 'http://hl7.org/fhir/StructureDefinition/bodySite';
    const patientAnimalUrl = 'http://hl7.org/fhir/StructureDefinition/patient-animal';
    const bodySiteContexts: NormalizedExtensionContext[] = [
      { type: 'element', expression: 'Condition.bodySite' },
      { type: 'element', expression: 'Observation.bodySite' },
    ];
    const nestedIssues: ValidationIssue[] = [];
    await walkResourceExtensions(
      {
        resourceType: 'Patient',
        id: 'nested-bad',
        extension: [{
          url: patientAnimalUrl,
          extension: [{ url: bodySiteUrl, valueReference: { display: 'nothing' } }],
        }],
      },
      'Patient',
      { resource: { resourceType: 'Patient', id: 'nested-bad' }, fhirVersion: 'R4', profileSD: patientSd },
      new Set(),
      new Set(),
      nestedIssues,
      {
        maxNestedExtensionDepth: 5,
        resolveExtensionUrl: async () => 'resolvable',
        getDeclaredContexts: async url => (url === bodySiteUrl ? bodySiteContexts : null),
      },
    );

    expect(nestedIssues).toContainEqual(expect.objectContaining({
      code: 'profile-extension-context-wrong',
      severity: 'error',
      path: 'Patient.extension[0].extension[0]',
    }));
  });
});
