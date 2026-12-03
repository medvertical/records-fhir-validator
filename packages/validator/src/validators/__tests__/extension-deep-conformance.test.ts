import { describe, expect, it, vi } from 'vitest';
import { ExtensionValidator } from '../extension-validator';
import { getValueAtPath } from '../../core/validation-utils';
import type { StructureDefinition } from '../../core/structure-definition-types';
import type { StructureDefinitionLoader } from '../../core/structure-definition-loader';
import {
  buildSnapshotIndex,
  detectUnknownProperties,
  makeWalkerDeps,
} from '../../core/executors/unknown-property-walker';

const BIRTH_PLACE_URL = 'http://hl7.org/fhir/StructureDefinition/patient-birthPlace';
const MAIDEN_NAME_URL = 'http://hl7.org/fhir/StructureDefinition/patient-mothersMaidenName';
const DATA_ABSENT_URL = 'http://hl7.org/fhir/StructureDefinition/data-absent-reason';
const MAX_OCCURS_URL = 'http://hl7.org/fhir/StructureDefinition/questionnaire-maxOccurs';

const basePatientProfile: StructureDefinition = {
  resourceType: 'StructureDefinition',
  url: 'http://hl7.org/fhir/StructureDefinition/Patient',
  name: 'Patient',
  status: 'active',
  kind: 'resource',
  abstract: false,
  type: 'Patient',
  snapshot: {
    element: [
      { id: 'Patient', path: 'Patient', min: 0, max: '*' },
      { id: 'Patient.extension', path: 'Patient.extension', min: 0, max: '*', type: [{ code: 'Extension' }] },
      { id: 'Patient.modifierExtension', path: 'Patient.modifierExtension', min: 0, max: '*', isModifier: true, type: [{ code: 'Extension' }] },
      { id: 'Patient.name', path: 'Patient.name', min: 0, max: '*', type: [{ code: 'HumanName' }] },
      { id: 'Patient.contact', path: 'Patient.contact', min: 0, max: '*', type: [{ code: 'BackboneElement' }] },
      { id: 'Patient.contact.modifierExtension', path: 'Patient.contact.modifierExtension', min: 0, max: '*', isModifier: true, type: [{ code: 'Extension' }] },
    ],
  },
};

const baseQuestionnaireProfile: StructureDefinition = {
  resourceType: 'StructureDefinition',
  url: 'http://hl7.org/fhir/StructureDefinition/Questionnaire',
  name: 'Questionnaire',
  status: 'active',
  kind: 'resource',
  abstract: false,
  type: 'Questionnaire',
  snapshot: {
    element: [
      { id: 'Questionnaire', path: 'Questionnaire', min: 0, max: '*' },
      { id: 'Questionnaire.item', path: 'Questionnaire.item', min: 0, max: '*', type: [{ code: 'BackboneElement' }] },
    ],
  },
};

const birthPlaceSD: StructureDefinition = {
  resourceType: 'StructureDefinition',
  url: BIRTH_PLACE_URL,
  name: 'birthPlace',
  status: 'active',
  kind: 'complex-type',
  abstract: false,
  type: 'Extension',
  derivation: 'constraint',
  context: [{ type: 'element', expression: 'Patient' }],
  snapshot: {
    element: [
      { id: 'Extension', path: 'Extension', min: 0, max: '1', isModifier: false },
      { id: 'Extension.url', path: 'Extension.url', min: 1, max: '1', fixedUri: BIRTH_PLACE_URL, type: [{ code: 'uri' }] },
      { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 1, max: '1', type: [{ code: 'Address' }] },
    ],
  },
};

const maidenNameSD: StructureDefinition = {
  resourceType: 'StructureDefinition',
  url: MAIDEN_NAME_URL,
  name: 'mothersMaidenName',
  status: 'active',
  kind: 'complex-type',
  abstract: false,
  type: 'Extension',
  derivation: 'constraint',
  context: [{ type: 'element', expression: 'Patient' }],
  snapshot: {
    element: [
      { id: 'Extension', path: 'Extension', min: 0, max: '1', isModifier: false },
      { id: 'Extension.url', path: 'Extension.url', min: 1, max: '1', fixedUri: MAIDEN_NAME_URL, type: [{ code: 'uri' }] },
      { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 1, max: '1', type: [{ code: 'string' }] },
    ],
  },
};

const dataAbsentSD: StructureDefinition = {
  resourceType: 'StructureDefinition',
  url: DATA_ABSENT_URL,
  name: 'dataAbsentReason',
  status: 'active',
  kind: 'complex-type',
  abstract: false,
  type: 'Extension',
  derivation: 'constraint',
  context: [{ type: 'element', expression: 'Element' }],
  snapshot: {
    element: [
      { id: 'Extension', path: 'Extension', min: 0, max: '1', isModifier: false },
      { id: 'Extension.url', path: 'Extension.url', min: 1, max: '1', fixedUri: DATA_ABSENT_URL, type: [{ code: 'uri' }] },
      { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 1, max: '1', type: [{ code: 'code' }] },
    ],
  },
};

const maxOccursSD: StructureDefinition = {
  resourceType: 'StructureDefinition',
  url: MAX_OCCURS_URL,
  name: 'maxOccurs',
  status: 'active',
  kind: 'complex-type',
  abstract: false,
  type: 'Extension',
  derivation: 'constraint',
  context: [{ type: 'element', expression: 'Questionnaire.item' }],
  contextInvariant: ["type!='display' and (repeats=true or %extension.valueInteger=1)"],
  snapshot: {
    element: [
      { id: 'Extension', path: 'Extension', min: 0, max: '1', isModifier: false },
      { id: 'Extension.url', path: 'Extension.url', min: 1, max: '1', fixedUri: MAX_OCCURS_URL, type: [{ code: 'uri' }] },
      { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 1, max: '1', type: [{ code: 'integer' }] },
    ],
  },
};

const humanNameSD: StructureDefinition = {
  resourceType: 'StructureDefinition',
  url: 'http://hl7.org/fhir/StructureDefinition/HumanName',
  name: 'HumanName',
  status: 'active',
  kind: 'complex-type',
  abstract: false,
  type: 'HumanName',
  snapshot: {
    element: [
      { id: 'HumanName', path: 'HumanName', min: 0, max: '*' },
      { id: 'HumanName.family', path: 'HumanName.family', min: 0, max: '1', type: [{ code: 'string' }] },
    ],
  },
};

const dosageSD: StructureDefinition = {
  resourceType: 'StructureDefinition',
  url: 'http://hl7.org/fhir/StructureDefinition/Dosage',
  name: 'Dosage',
  status: 'active',
  kind: 'complex-type',
  abstract: false,
  type: 'Dosage',
  snapshot: {
    element: [
      { id: 'Dosage', path: 'Dosage', min: 0, max: '*' },
      { id: 'Dosage.modifierExtension', path: 'Dosage.modifierExtension', min: 0, max: '*', isModifier: true, type: [{ code: 'Extension' }] },
      { id: 'Dosage.text', path: 'Dosage.text', min: 0, max: '1', type: [{ code: 'string' }] },
    ],
  },
};

function createValidator(definitions: Record<string, StructureDefinition>) {
  const loadProfile = vi.fn(async (url: string) => definitions[url.split('|')[0]] ?? null);
  const sdLoader = {
    loadProfile,
    loadReferencedProfile: loadProfile,
  } as unknown as StructureDefinitionLoader;
  return new ExtensionValidator(
    sdLoader,
    { validate: vi.fn().mockResolvedValue([]) } as any,
    { validate: vi.fn().mockResolvedValue([]), validateBinding: vi.fn().mockResolvedValue([]) } as any,
    { validate: vi.fn().mockReturnValue([]) } as any,
  );
}

function makeContext(resource: Record<string, unknown>, profileSD: StructureDefinition) {
  return {
    resource,
    profileSD,
    strictMode: false,
    fhirVersion: 'R4' as const,
    profileUrl: profileSD.url,
    getValueAtPath: (res: unknown, path: string) => getValueAtPath(res, path),
  };
}

describe('extension deep conformance checks', () => {
  it('walks extensions inside extension.value* complex datatypes and _value* sidecars', async () => {
    const validator = createValidator({
      [BIRTH_PLACE_URL]: birthPlaceSD,
      [MAIDEN_NAME_URL]: maidenNameSD,
    });
    const resource = {
      resourceType: 'Patient',
      id: 'p1',
      extension: [
        {
          url: BIRTH_PLACE_URL,
          valueAddress: {
            city: 'Berlin',
            extension: [{ url: 'https://unknown.acme.test/inside-value-address', valueString: 'x' }],
          },
        },
        {
          url: MAIDEN_NAME_URL,
          _valueString: {
            extension: [{ url: 'https://unknown.acme.test/inside-value-sidecar', valueString: 'x' }],
          },
        },
      ],
    };

    const issues = await validator.validateExtensions(
      resource,
      basePatientProfile,
      makeContext(resource, basePatientProfile),
    );

    expect(issues).toContainEqual(expect.objectContaining({
      code: 'profile-extension-not-found',
      severity: 'error',
      path: 'Patient.extension[0].valueAddress.extension[0]',
    }));
    expect(issues).toContainEqual(expect.objectContaining({
      code: 'profile-extension-not-found',
      severity: 'error',
      path: 'Patient.extension[1].valueString.extension[0]',
    }));
  });

  it('enforces root Extension.max cardinality for repeated unsliced extensions', async () => {
    const validator = createValidator({ [MAIDEN_NAME_URL]: maidenNameSD });
    const resource = {
      resourceType: 'Patient',
      id: 'p-dup',
      extension: [
        { url: MAIDEN_NAME_URL, valueString: 'First' },
        { url: MAIDEN_NAME_URL, valueString: 'Second' },
      ],
    };

    const issues = await validator.validateExtensions(
      resource,
      basePatientProfile,
      makeContext(resource, basePatientProfile),
    );

    expect(issues).toContainEqual(expect.objectContaining({
      code: 'profile-extension-max-cardinality',
      severity: 'error',
      path: 'Patient.extension',
    }));
  });

  it('allows repeated textLink extensions despite Extension.max="1" in hl7.fhir.uv.extensions.r4', async () => {
    const textLinkUrl = 'http://hl7.org/fhir/StructureDefinition/textLink';
    const textLinkSD: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: textLinkUrl,
      name: 'textLink',
      status: 'active',
      kind: 'complex-type',
      type: 'Extension',
      context: [{ type: 'element', expression: 'Patient' }],
      snapshot: {
        element: [
          { id: 'Extension', path: 'Extension', min: 0, max: '1', isModifier: false },
          { id: 'Extension.url', path: 'Extension.url', min: 1, max: '1', fixedUri: textLinkUrl, type: [{ code: 'uri' }] },
          { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 1, max: '1', type: [{ code: 'string' }] },
        ],
      },
    };
    const validator = createValidator({ [textLinkUrl]: textLinkSD });
    const resource = {
      resourceType: 'Patient',
      id: 'p-textlink',
      extension: [
        { url: textLinkUrl, valueString: 'first' },
        { url: textLinkUrl, valueString: 'second' },
      ],
    };

    const issues = await validator.validateExtensions(
      resource,
      basePatientProfile,
      makeContext(resource, basePatientProfile),
    );

    expect(issues.filter(i => i.code === 'profile-extension-max-cardinality')).toEqual([]);
  });

  it('rejects unknown properties and modifierExtension inside an Extension object', async () => {
    const validator = createValidator({ [MAIDEN_NAME_URL]: maidenNameSD });
    const resource = {
      resourceType: 'Patient',
      id: 'p-unknown-keys',
      extension: [
        {
          url: MAIDEN_NAME_URL,
          valueString: 'Smith',
          bogusField: 123,
          modifierExtension: [{ url: MAIDEN_NAME_URL, valueString: 'nested' }],
        },
      ],
    };

    const issues = await validator.validateExtensions(
      resource,
      basePatientProfile,
      makeContext(resource, basePatientProfile),
    );

    expect(issues).toContainEqual(expect.objectContaining({
      code: 'structural-unknown-element',
      severity: 'error',
      path: 'Patient.extension[0].bogusField',
    }));
    expect(issues).toContainEqual(expect.objectContaining({
      code: 'structural-unknown-element',
      severity: 'error',
      path: 'Patient.extension[0].modifierExtension',
    }));
  });

  it('rejects a sidecar-only _value<Type> whose type is disallowed by Extension.value[x]', async () => {
    const validator = createValidator({
      [MAIDEN_NAME_URL]: maidenNameSD,
      [DATA_ABSENT_URL]: dataAbsentSD,
    });
    const invalidResource = {
      resourceType: 'Patient',
      id: 'p-sidecar-wrong',
      extension: [
        {
          url: MAIDEN_NAME_URL,
          _valueInteger: {
            extension: [{ url: DATA_ABSENT_URL, valueCode: 'unknown' }],
          },
        },
      ],
    };

    const invalidIssues = await validator.validateExtensions(
      invalidResource,
      basePatientProfile,
      makeContext(invalidResource, basePatientProfile),
    );
    expect(invalidIssues).toContainEqual(expect.objectContaining({
      code: 'profile-extension-wrong-value-type',
      severity: 'error',
      path: 'Patient.extension[0]',
    }));

    const validResource = {
      resourceType: 'Patient',
      id: 'p-sidecar-valid',
      extension: [
        {
          url: MAIDEN_NAME_URL,
          _valueString: {
            extension: [{ url: DATA_ABSENT_URL, valueCode: 'unknown' }],
          },
        },
      ],
    };
    const validIssues = await validator.validateExtensions(
      validResource,
      basePatientProfile,
      makeContext(validResource, basePatientProfile),
    );
    expect(validIssues).toEqual([]);
  });

  it('rejects modifierExtension on datatypes and Bundle while allowing it on BackboneType and BackboneElement', async () => {
    const medRequestProfile: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/StructureDefinition/MedicationRequest',
      name: 'MedicationRequest',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'MedicationRequest',
      snapshot: {
        element: [
          { id: 'MedicationRequest', path: 'MedicationRequest', min: 0, max: '*' },
          { id: 'MedicationRequest.dosageInstruction', path: 'MedicationRequest.dosageInstruction', min: 0, max: '*', type: [{ code: 'Dosage' }] },
        ],
      },
    };
    const bundleProfile: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/StructureDefinition/Bundle',
      name: 'Bundle',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Bundle',
      snapshot: {
        element: [
          { id: 'Bundle', path: 'Bundle', min: 0, max: '*' },
          { id: 'Bundle.type', path: 'Bundle.type', min: 1, max: '1', type: [{ code: 'code' }] },
        ],
      },
    };
    const defs: Record<string, StructureDefinition> = {
      'http://hl7.org/fhir/StructureDefinition/HumanName': humanNameSD,
      'http://hl7.org/fhir/StructureDefinition/Dosage': dosageSD,
      'http://hl7.org/fhir/StructureDefinition/Bundle': bundleProfile,
    };
    const sdLoader = {
      loadProfile: vi.fn(async (url: string) => defs[url.split('|')[0]] ?? null),
    } as unknown as StructureDefinitionLoader;
    const deps = makeWalkerDeps(sdLoader, 'R4');

    const patientIssues = await detectUnknownProperties(
      {
        resourceType: 'Patient',
        name: [{ family: 'Smith', modifierExtension: [{ url: 'http://example.org/ext', valueBoolean: true }] }],
        contact: [{ modifierExtension: [{ url: 'http://example.org/ext', valueBoolean: true }] }],
      },
      buildSnapshotIndex(basePatientProfile),
      'Patient',
      basePatientProfile.url,
      deps,
    );
    expect(patientIssues).toEqual([expect.objectContaining({
      code: 'structural-unknown-element',
      severity: 'error',
      path: 'Patient.name[0].modifierExtension',
    })]);

    const dosageIssues = await detectUnknownProperties(
      {
        resourceType: 'MedicationRequest',
        dosageInstruction: [{ text: 'daily', modifierExtension: [{ url: 'http://example.org/ext', valueBoolean: true }] }],
      },
      buildSnapshotIndex(medRequestProfile),
      'MedicationRequest',
      medRequestProfile.url,
      deps,
    );
    expect(dosageIssues).toEqual([]);

    const bundleIssues = await detectUnknownProperties(
      {
        resourceType: 'Bundle',
        type: 'collection',
        modifierExtension: [{ url: 'http://example.org/ext', valueBoolean: true }],
      },
      buildSnapshotIndex(bundleProfile),
      'Bundle',
      bundleProfile.url,
      deps,
    );
    expect(bundleIssues).toEqual([expect.objectContaining({
      code: 'structural-unknown-element',
      severity: 'error',
      path: 'Bundle.modifierExtension',
    })]);
  });

  it('evaluates StructureDefinition.contextInvariant against parent element with %extension bound', async () => {
    const validator = createValidator({ [MAX_OCCURS_URL]: maxOccursSD });
    const failingResource = {
      resourceType: 'Questionnaire',
      id: 'q-fail',
      item: [
        {
          linkId: '1',
          type: 'string',
          repeats: false,
          extension: [{ url: MAX_OCCURS_URL, valueInteger: 5 }],
        },
      ],
    };

    const failIssues = await validator.validateExtensions(
      failingResource,
      baseQuestionnaireProfile,
      makeContext(failingResource, baseQuestionnaireProfile),
    );
    expect(failIssues).toContainEqual(expect.objectContaining({
      code: 'profile-extension-context-wrong',
      severity: 'error',
      path: 'Questionnaire.item[0].extension[0]',
      message: expect.stringContaining('contextInvariant'),
    }));

    const passingResource = {
      resourceType: 'Questionnaire',
      id: 'q-pass',
      item: [
        {
          linkId: '1',
          type: 'string',
          repeats: false,
          extension: [{ url: MAX_OCCURS_URL, valueInteger: 1 }],
        },
        {
          linkId: '2',
          type: 'string',
          repeats: true,
          extension: [{ url: MAX_OCCURS_URL, valueInteger: 5 }],
        },
      ],
    };
    const passIssues = await validator.validateExtensions(
      passingResource,
      baseQuestionnaireProfile,
      makeContext(passingResource, baseQuestionnaireProfile),
    );
    expect(passIssues).toEqual([]);
  });
});
