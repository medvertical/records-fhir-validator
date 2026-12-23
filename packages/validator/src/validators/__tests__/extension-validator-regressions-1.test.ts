import { describe, expect, it, vi } from 'vitest';
import { buildSnapshotIndex, detectUnknownProperties, makeWalkerDeps } from '../../core/executors/unknown-property-walker';
import type { StructureDefinitionLoader } from '../../core/structure-definition-loader';
import type { ElementDefinition, StructureDefinition } from '../../core/structure-definition-types.js';
import { getValueAtPath } from '../../core/validation-utils';
import { extractExtensionDefinitions, extractSubExtensionDefinitions } from '../extension-profile-validation.js';
import type { ExtensionValidationContext } from '../extension-universal-rules.js';
import { ExtensionUrlResolver, ExtensionValidator, validateProfileScopedExtensionInstances } from '../extension-validator.js';

describe("extension-deep-conformance", () => {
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
});

describe("extension-modifier-and-unloaded-package", () => {
  const BODY_SITE_URL = 'http://hl7.org/fhir/StructureDefinition/bodySite';
  const DO_NOT_PERFORM_URL = 'http://hl7.org/fhir/StructureDefinition/request-doNotPerform';
  const XVER_BODY_STRUCTURE_URL = 'http://hl7.org/fhir/5.0/StructureDefinition/extension-Observation.bodyStructure';

  const baseObservationProfile: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/Observation',
    name: 'Observation',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Observation',
    snapshot: {
      element: [
        { id: 'Observation', path: 'Observation', min: 0, max: '*' },
        { id: 'Observation.extension', path: 'Observation.extension', min: 0, max: '*', type: [{ code: 'Extension' }] },
        { id: 'Observation.modifierExtension', path: 'Observation.modifierExtension', min: 0, max: '*', isModifier: true, type: [{ code: 'Extension' }] },
      ],
    },
  };

  function makeExtensionSD(url: string, options: {
    isModifier: boolean;
    valueType: string;
    contextExpression?: string;
  }): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url,
      name: url.split('/').pop() ?? 'Ext',
      status: 'active',
      kind: 'complex-type',
      abstract: false,
      type: 'Extension',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Extension',
      derivation: 'constraint',
      context: [{ type: 'element', expression: options.contextExpression ?? 'Observation' }],
      snapshot: {
        element: [
          { id: 'Extension', path: 'Extension', min: 0, max: '*', isModifier: options.isModifier },
          { id: 'Extension.url', path: 'Extension.url', min: 1, max: '1', fixedUri: url, type: [{ code: 'uri' }] },
          { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 1, max: '1', type: [{ code: options.valueType }] },
        ],
      },
    };
  }

  function createValidator(definitions: Record<string, StructureDefinition>) {
    const loadProfile = vi.fn(async (url: string) => definitions[url.split('|')[0]] ?? null);
    const sdLoader = {
      loadProfile,
      loadReferencedProfile: loadProfile,
    } as unknown as StructureDefinitionLoader;
    const typeValidator = { validate: vi.fn().mockResolvedValue([]) } as any;
    const valueSetValidator = { validate: vi.fn().mockResolvedValue([]) } as any;
    const elementRulesValidator = { validate: vi.fn().mockReturnValue([]) } as any;
    return new ExtensionValidator(sdLoader, typeValidator, valueSetValidator, elementRulesValidator);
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

  describe('extension modifier placement and unloaded cross-version package diagnostics', () => {
    const bodySiteSD = makeExtensionSD(BODY_SITE_URL, {
      isModifier: false,
      valueType: 'Reference',
      contextExpression: 'Observation.bodySite',
    });
    const doNotPerformSD = makeExtensionSD(DO_NOT_PERFORM_URL, {
      isModifier: true,
      valueType: 'boolean',
      contextExpression: 'Observation',
    });
    const xverBodyStructureSD = makeExtensionSD(XVER_BODY_STRUCTURE_URL, {
      isModifier: false,
      valueType: 'Reference',
      contextExpression: 'Observation',
    });

    it('reports profile-extension-modifier-mismatch when a regular extension is used as a modifierExtension', async () => {
      const validator = createValidator({ [BODY_SITE_URL]: bodySiteSD });
      const resource = {
        resourceType: 'Observation',
        id: 'modifier',
        status: 'final',
        code: { text: 'test' },
        modifierExtension: [
          {
            url: BODY_SITE_URL,
            valueReference: { reference: 'BodyStructure/example' },
          },
        ],
      };

      const issues = await validator.validateExtensions(
        resource,
        baseObservationProfile,
        makeContext(resource, baseObservationProfile),
      );

      const mismatches = issues.filter(i => i.code === 'profile-extension-modifier-mismatch');
      expect(mismatches).toHaveLength(1);
      expect(mismatches[0]).toMatchObject({
        severity: 'error',
        path: 'Observation.modifierExtension[0]',
        message: `The Extension '${BODY_SITE_URL}' must not be used as a modifierExtension (it's a regular extension)`,
        details: {
          url: BODY_SITE_URL,
          extensionType: 'modifierExtension',
          expectedExtensionType: 'extension',
        },
      });
    });

    it('reports profile-extension-modifier-mismatch when a modifier extension is used as a regular extension', async () => {
      const validator = createValidator({ [DO_NOT_PERFORM_URL]: doNotPerformSD });
      const resource = {
        resourceType: 'Observation',
        id: 'non-modifier',
        status: 'final',
        code: { text: 'test' },
        extension: [
          {
            url: DO_NOT_PERFORM_URL,
            valueBoolean: true,
          },
        ],
      };

      const issues = await validator.validateExtensions(
        resource,
        baseObservationProfile,
        makeContext(resource, baseObservationProfile),
      );

      const mismatches = issues.filter(i => i.code === 'profile-extension-modifier-mismatch');
      expect(mismatches).toHaveLength(1);
      expect(mismatches[0]).toMatchObject({
        severity: 'error',
        path: 'Observation.extension[0]',
        message: `The Extension '${DO_NOT_PERFORM_URL}' must not be used as an extension (it's a modifierExtension)`,
        details: {
          url: DO_NOT_PERFORM_URL,
          extensionType: 'extension',
          expectedExtensionType: 'modifierExtension',
        },
      });
    });

    it('accepts a modifier extension placed in modifierExtension without mismatch errors', async () => {
      const validator = createValidator({ [DO_NOT_PERFORM_URL]: doNotPerformSD });
      const resource = {
        resourceType: 'Observation',
        id: 'valid-modifier',
        status: 'final',
        code: { text: 'test' },
        modifierExtension: [
          {
            url: DO_NOT_PERFORM_URL,
            valueBoolean: true,
          },
        ],
      };

      const issues = await validator.validateExtensions(
        resource,
        baseObservationProfile,
        makeContext(resource, baseObservationProfile),
      );

      expect(issues.filter(i => i.code === 'profile-extension-modifier-mismatch')).toHaveLength(0);
    });

    it('checks the referenced extension StructureDefinition isModifier on profile-sliced modifierExtension without duplicates', async () => {
      const slicedProfile: StructureDefinition = {
        ...baseObservationProfile,
        url: 'http://example.org/StructureDefinition/sliced-observation',
        snapshot: {
          element: [
            ...baseObservationProfile.snapshot!.element,
            {
              id: 'Observation.modifierExtension:bodySite',
              path: 'Observation.modifierExtension',
              sliceName: 'bodySite',
              min: 0,
              max: '1',
              isModifier: true,
              type: [{ code: 'Extension', profile: [BODY_SITE_URL] }],
            },
          ],
        },
      };
      const validator = createValidator({ [BODY_SITE_URL]: bodySiteSD });
      const resource = {
        resourceType: 'Observation',
        id: 'sliced-modifier',
        status: 'final',
        code: { text: 'test' },
        modifierExtension: [
          {
            url: BODY_SITE_URL,
            valueReference: { reference: 'BodyStructure/example' },
          },
        ],
      };

      const issues = await validator.validateExtensions(
        resource,
        slicedProfile,
        makeContext(resource, slicedProfile),
      );

      expect(issues.filter(i => i.code === 'profile-extension-modifier-mismatch')).toHaveLength(1);
    });

    it('warns with profile-extension-definition-unavailable when a cross-version extension package is not loaded', async () => {
      const validator = createValidator({});
      const resource = {
        resourceType: 'Observation',
        id: 'xver-unloaded',
        status: 'final',
        code: { text: 'test' },
        extension: [
          {
            url: XVER_BODY_STRUCTURE_URL,
            valueString: 'wrong-type',
          },
        ],
      };

      const issues = await validator.validateExtensions(
        resource,
        baseObservationProfile,
        makeContext(resource, baseObservationProfile),
      );

      expect(issues).toEqual([expect.objectContaining({
        code: 'profile-extension-definition-unavailable',
        severity: 'warning',
        path: 'Observation.extension[0]',
        message: expect.stringContaining('hl7.fhir.uv.xver-r5.r4'),
        details: expect.objectContaining({
          checkOutcome: 'unverified',
          validationComplete: false,
          reason: 'extension-package-not-loaded',
          expectedPackage: 'hl7.fhir.uv.xver-r5.r4',
          url: XVER_BODY_STRUCTURE_URL,
        }),
      })]);
    });

    it('validates cross-version extension value type without unloaded-package warning when the xver package is loaded', async () => {
      const validator = createValidator({ [XVER_BODY_STRUCTURE_URL]: xverBodyStructureSD });
      const invalidResource = {
        resourceType: 'Observation',
        id: 'xver-loaded-bad',
        status: 'final',
        code: { text: 'test' },
        extension: [
          {
            url: XVER_BODY_STRUCTURE_URL,
            valueString: 'wrong-type',
          },
        ],
      };

      const invalidIssues = await validator.validateExtensions(
        invalidResource,
        baseObservationProfile,
        makeContext(invalidResource, baseObservationProfile),
      );
      expect(invalidIssues.filter(i => i.code === 'profile-extension-definition-unavailable')).toHaveLength(0);
      expect(invalidIssues.filter(i => i.code === 'profile-extension-wrong-value-type')).toHaveLength(1);

      const validResource = {
        resourceType: 'Observation',
        id: 'xver-loaded-good',
        status: 'final',
        code: { text: 'test' },
        extension: [
          {
            url: XVER_BODY_STRUCTURE_URL,
            valueReference: { reference: 'BodyStructure/example' },
          },
        ],
      };
      const validIssues = await validator.validateExtensions(
        validResource,
        baseObservationProfile,
        makeContext(validResource, baseObservationProfile),
      );
      expect(validIssues).toEqual([]);
    });

    it('warns when a profile-sliced cross-version extension cannot load its xver package', async () => {
      const slicedProfile: StructureDefinition = {
        ...baseObservationProfile,
        url: 'http://example.org/StructureDefinition/sliced-xver-observation',
        snapshot: {
          element: [
            ...baseObservationProfile.snapshot!.element,
            {
              id: 'Observation.extension:bodyStructure',
              path: 'Observation.extension',
              sliceName: 'bodyStructure',
              min: 0,
              max: '1',
              type: [{ code: 'Extension', profile: [XVER_BODY_STRUCTURE_URL] }],
            },
          ],
        },
      };
      const validator = createValidator({});
      const resource = {
        resourceType: 'Observation',
        id: 'sliced-xver-unloaded',
        status: 'final',
        code: { text: 'test' },
        extension: [
          {
            url: XVER_BODY_STRUCTURE_URL,
            valueString: 'wrong-type',
          },
        ],
      };

      const issues = await validator.validateExtensions(
        resource,
        slicedProfile,
        makeContext(resource, slicedProfile),
      );

      expect(issues.filter(i => i.code === 'profile-extension-definition-unavailable')).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        severity: 'warning',
        details: expect.objectContaining({
          expectedPackage: 'hl7.fhir.uv.xver-r5.r4',
        }),
      });
    });

    it('rejects extensions with multiple value[x] properties and validates every value key', async () => {
      const validator = createValidator({ [XVER_BODY_STRUCTURE_URL]: xverBodyStructureSD });
      const resource = {
        resourceType: 'Observation',
        id: 'multi-value-ext',
        status: 'final',
        code: { text: 'test' },
        extension: [
          {
            url: XVER_BODY_STRUCTURE_URL,
            valueReference: { reference: 'BodyStructure/example' },
            valueString: 'extra-invalid-choice',
          },
        ],
      };

      const issues = await validator.validateExtensions(
        resource,
        baseObservationProfile,
        makeContext(resource, baseObservationProfile),
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'structural-choice-type-multiple',
        severity: 'error',
        path: 'Observation.extension[0].value[x]',
      }));
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'profile-extension-wrong-value-type',
        severity: 'error',
        path: 'Observation.extension[0]',
      }));
    });

    it('still validates a profile-sliced extension when placed on a different extension path or array', async () => {
      const slicedProfile: StructureDefinition = {
        ...baseObservationProfile,
        url: 'http://example.org/StructureDefinition/sliced-ext-only',
        snapshot: {
          element: [
            ...baseObservationProfile.snapshot!.element,
            {
              id: 'Observation.extension:bodySite',
              path: 'Observation.extension',
              sliceName: 'bodySite',
              min: 0,
              max: '1',
              type: [{ code: 'Extension', profile: [BODY_SITE_URL] }],
            },
          ],
        },
      };
      const validator = createValidator({ [BODY_SITE_URL]: bodySiteSD });
      const resource = {
        resourceType: 'Observation',
        id: 'wrong-array',
        status: 'final',
        code: { text: 'test' },
        modifierExtension: [
          {
            url: BODY_SITE_URL,
            valueString: 'wrong-type-and-wrong-array',
          },
        ],
      };

      const issues = await validator.validateExtensions(
        resource,
        slicedProfile,
        makeContext(resource, slicedProfile),
      );

      expect(issues.filter(i => i.code === 'profile-extension-modifier-mismatch')).toHaveLength(1);
      expect(issues.filter(i => i.code === 'profile-extension-wrong-value-type')).toHaveLength(1);
    });

    it('validates unsliced nested extensions with absolute URLs against resolution and their own definition', async () => {
      const parentUrl = 'http://example.org/StructureDefinition/complex-parent';
      const parentSD: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: parentUrl,
        name: 'ComplexParent',
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        type: 'Extension',
        derivation: 'constraint',
        context: [{ type: 'element', expression: 'Observation' }],
        snapshot: {
          element: [
            { id: 'Extension', path: 'Extension', min: 0, max: '*', isModifier: false },
            { id: 'Extension.extension', path: 'Extension.extension', min: 0, max: '*', type: [{ code: 'Extension' }] },
            { id: 'Extension.url', path: 'Extension.url', min: 1, max: '1', fixedUri: parentUrl, type: [{ code: 'uri' }] },
            { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 0, max: '0' },
          ],
        },
      };
      const validator = createValidator({
        [parentUrl]: parentSD,
        [BODY_SITE_URL]: bodySiteSD,
      });
      const resource = {
        resourceType: 'Observation',
        id: 'nested-abs',
        status: 'final',
        code: { text: 'test' },
        extension: [
          {
            url: parentUrl,
            extension: [
              { url: 'https://unknown.acme.test/StructureDefinition/missing', valueString: 'x' },
              { url: BODY_SITE_URL, valueString: 'wrong-type' },
            ],
          },
        ],
      };

      const issues = await validator.validateExtensions(
        resource,
        baseObservationProfile,
        makeContext(resource, baseObservationProfile),
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'profile-extension-not-found',
        severity: 'error',
        path: 'Observation.extension[0].extension[0]',
      }));
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'profile-extension-wrong-value-type',
        severity: 'error',
        path: 'Observation.extension[0].extension[1]',
      }));
    });

    it('checks fallback context for cross-version choice [x] extension URLs when xver package is unloaded', async () => {
      const validator = createValidator({});
      const url = 'http://hl7.org/fhir/3.0/StructureDefinition/extension-Patient.deceased[x]';
      const resource = {
        resourceType: 'Observation',
        id: 'xver-choice-context',
        status: 'final',
        code: { text: 'test' },
        modifierExtension: [{ url, valueBoolean: true }],
      };

      const issues = await validator.validateExtensions(
        resource,
        baseObservationProfile,
        makeContext(resource, baseObservationProfile),
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'profile-extension-context-wrong',
        severity: 'warning',
        path: 'Observation.modifierExtension[0]',
      }));
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'profile-extension-definition-unavailable',
        severity: 'warning',
        details: expect.objectContaining({ expectedPackage: 'hl7.fhir.uv.xver-r3.r4' }),
      }));
    });

    it('warns when a known HL7 Extensions Pack extension cannot be loaded from hl7.fhir.uv.extensions', async () => {
      const validator = createValidator({});
      const url = 'http://hl7.org/fhir/StructureDefinition/individual-genderIdentity';
      const resource = {
        resourceType: 'Observation',
        id: 'hl7-ext-pack-unloaded',
        status: 'final',
        code: { text: 'test' },
        extension: [{ url, valueString: 'not-validated' }],
      };

      const issues = await validator.validateExtensions(
        resource,
        baseObservationProfile,
        makeContext(resource, baseObservationProfile),
      );

      expect(issues.filter(i => i.code === 'profile-extension-not-found')).toHaveLength(0);
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'profile-extension-definition-unavailable',
        severity: 'warning',
        path: 'Observation.extension[0]',
        message: expect.stringContaining('hl7.fhir.uv.extensions.r4'),
        details: expect.objectContaining({
          expectedPackage: 'hl7.fhir.uv.extensions.r4',
          url,
        }),
      }));
    });
  });
});

describe("extension-same-url-slices-cardinality", () => {
  const CODED_STRING_EXT = 'http://hl7.org/fhir/StructureDefinition/iso21090-codedString';

  function buildContext(resource: unknown): ExtensionValidationContext {
    return {
      resource,
      fhirVersion: 'R4',
      profileUrl: 'https://example.test/StructureDefinition/CountryOrg',
      getValueAtPath: () => undefined,
    };
  }

  describe('same-URL sibling extension slice cardinality aggregation', () => {
    it('sums max cardinalities across unsliced sibling slices sharing one canonical extension URL', async () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        type: 'Organization',
        url: 'https://example.test/StructureDefinition/CountryOrg',
        snapshot: {
          element: [
            {
              id: 'Organization.address.country.extension:countryCode',
              path: 'Organization.address.country.extension',
              sliceName: 'countryCode',
              min: 1,
              max: '1',
              type: [{ code: 'Extension', profile: [CODED_STRING_EXT] }],
            },
            {
              id: 'Organization.address.country.extension:anlage8',
              path: 'Organization.address.country.extension',
              sliceName: 'anlage8',
              min: 0,
              max: '1',
              type: [{ code: 'Extension', profile: [CODED_STRING_EXT] }],
            },
          ],
        },
      };
      const definitionContext = extractExtensionDefinitions(profile);

      const validOrg = {
        resourceType: 'Organization',
        address: [{
          _country: {
            extension: [
              { url: CODED_STRING_EXT, valueCoding: { system: 'urn:iso:std:iso:3166', code: 'DE' } },
              { url: CODED_STRING_EXT, valueCoding: { system: 'http://fhir.de/CodeSystem/deuev/anlage-8-laenderkennzeichen', code: 'D' } },
            ],
          },
        }],
      };
      const validIssues = await validateProfileScopedExtensionInstances({
        resource: validOrg,
        definitionContext,
        context: buildContext(validOrg),
        validateInstance: async () => [],
      });
      expect(validIssues).toEqual([]);

      const overflowOrg = {
        resourceType: 'Organization',
        address: [{
          _country: {
            extension: [
              { url: CODED_STRING_EXT, valueCoding: { code: 'DE' } },
              { url: CODED_STRING_EXT, valueCoding: { code: 'D' } },
              { url: CODED_STRING_EXT, valueCoding: { code: 'FR' } },
            ],
          },
        }],
      };
      const overflowIssues = await validateProfileScopedExtensionInstances({
        resource: overflowOrg,
        definitionContext,
        context: buildContext(overflowOrg),
        validateInstance: async () => [],
      });
      expect(overflowIssues).toContainEqual(expect.objectContaining({
        code: 'profile-extension-max-cardinality',
        path: 'Organization.address.country.extension',
      }));
    });

    it('sums max cardinalities across sliced-parent sibling slices sharing one canonical extension URL', async () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        type: 'Patient',
        url: 'https://example.test/StructureDefinition/CountryPatient',
        snapshot: {
          element: [
            {
              id: 'Patient.address:StrassenAdresse',
              path: 'Patient.address',
              sliceName: 'StrassenAdresse',
              min: 1,
              max: '1',
            },
            {
              id: 'Patient.address:StrassenAdresse.type',
              path: 'Patient.address.type',
              fixedCode: 'both',
            },
            {
              id: 'Patient.address:StrassenAdresse.country.extension:countryCode',
              path: 'Patient.address.country.extension',
              sliceName: 'countryCode',
              min: 1,
              max: '1',
              type: [{ code: 'Extension', profile: [CODED_STRING_EXT] }],
            },
            {
              id: 'Patient.address:StrassenAdresse.country.extension:anlage8',
              path: 'Patient.address.country.extension',
              sliceName: 'anlage8',
              min: 0,
              max: '1',
              type: [{ code: 'Extension', profile: [CODED_STRING_EXT] }],
            },
          ],
        },
      };
      const definitionContext = extractExtensionDefinitions(profile);

      const validPatient = {
        resourceType: 'Patient',
        address: [{
          type: 'both',
          _country: {
            extension: [
              { url: CODED_STRING_EXT, valueCoding: { system: 'urn:iso:std:iso:3166', code: 'DE' } },
              { url: CODED_STRING_EXT, valueCoding: { system: 'http://fhir.de/CodeSystem/deuev/anlage-8-laenderkennzeichen', code: 'D' } },
            ],
          },
        }],
      };
      const issues = await validateProfileScopedExtensionInstances({
        resource: validPatient,
        definitionContext,
        context: buildContext(validPatient),
        validateInstance: async () => [],
      });
      expect(issues).toEqual([]);
    });
  });
});

describe("extension-validator", () => {
  // Minimal mocks for required constructor deps
  const mockSdLoader = { loadProfile: vi.fn() } as any;
  const mockTypeValidator = { validate: vi.fn().mockResolvedValue([]) } as any;
  const mockValueSetValidator = {
    validate: vi.fn().mockResolvedValue([]),
  } as any;
  const mockElementRulesValidator = {
    validate: vi.fn().mockReturnValue([]),
  } as any;

  describe("ExtensionValidator", () => {
    const validator = new ExtensionValidator(
      mockSdLoader,
      mockTypeValidator,
      mockValueSetValidator,
      mockElementRulesValidator,
    );

    it("scopes extension resolvability by FHIR version and retries prior misses", async () => {
      const extensionUrl = "http://example.org/StructureDefinition/versioned-extension";
      const loadProfile = vi
        .fn()
        .mockResolvedValueOnce({ resourceType: "StructureDefinition" })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ resourceType: "StructureDefinition" });
      const resolver = new ExtensionUrlResolver({ loadProfile } as any);

      await expect(resolver.resolveKnown(extensionUrl, "R4")).resolves.toBe("resolvable");
      await expect(resolver.resolveKnown(extensionUrl, "R5")).resolves.toBe("unresolvable");
      await expect(resolver.resolveKnown(extensionUrl, "R5")).resolves.toBe("resolvable");
      expect(loadProfile).toHaveBeenCalledTimes(3);
    });

    // Mock UK Core Patient profile with birthSex extension
    const mockUKCorePatientProfile: StructureDefinition = {
      resourceType: "StructureDefinition",
      url: "https://fhir.hl7.org.uk/StructureDefinition/UKCore-Patient",
      name: "UKCorePatient",
      status: "active",
      kind: "resource",
      abstract: false,
      type: "Patient",
      snapshot: {
        element: [
          {
            id: "Patient",
            path: "Patient",
            min: 0,
            max: "*",
          },
          {
            id: "Patient.extension:birthSex",
            path: "Patient.extension",
            sliceName: "birthSex",
            min: 0,
            max: "1",
            type: [
              {
                code: "Extension",
                profile: [
                  "https://fhir.hl7.org.uk/StructureDefinition/Extension-UKCore-BirthSex",
                ],
              },
            ],
          } as ElementDefinition,
        ],
      },
    };

    function makeContext(resource: any, profileSD: StructureDefinition) {
      return {
        resource,
        profileSD,
        strictMode: false,
        fhirVersion: "R4" as const,
        profileUrl: profileSD.url,
        getValueAtPath: (res: any, path: string) => getValueAtPath(res, path),
      };
    }

    describe("validateExtensions", () => {
      it("does not expose extension validator exception text", async () => {
        const secret = "postgresql://user:password@example.test/private";
        const brokenProfile = { ...mockUKCorePatientProfile };
        Object.defineProperty(brokenProfile, "snapshot", {
          get() {
            throw new Error(secret);
          },
        });
        const resource = { resourceType: "Patient", extension: [] };

        const issues = await validator.validateExtensions(
          resource,
          brokenProfile,
          makeContext(resource, brokenProfile),
        );

        expect(issues).toContainEqual(expect.objectContaining({
          code: "profile-extension-validation-error",
          message:
            "Extension validation could not be completed because the validator encountered an operational error.",
        }));
        expect(JSON.stringify(issues)).not.toContain(secret);
      });

      it("preserves universal issues when profile-scoped validation fails", async () => {
        const extensionUrl = "http://example.org/StructureDefinition/partial-failure";
        const extensionProfile: StructureDefinition = {
          resourceType: "StructureDefinition",
          url: extensionUrl,
          name: "PartialFailureExtension",
          status: "active",
          kind: "complex-type",
          abstract: false,
          type: "Extension",
          snapshot: {
            element: [{ id: "Extension", path: "Extension", min: 0, max: "*" }],
          },
        };
        const patientProfile: StructureDefinition = {
          ...mockUKCorePatientProfile,
          snapshot: {
            element: [
              mockUKCorePatientProfile.snapshot!.element[0],
              {
                id: "Patient.extension:partialFailure",
                path: "Patient.extension",
                sliceName: "partialFailure",
                min: 0,
                max: "1",
                type: [{ code: "Extension", profile: [extensionUrl] }],
              },
            ],
          },
        };
        const isolatedValidator = new ExtensionValidator(
          { loadProfile: vi.fn().mockResolvedValue(extensionProfile) } as any,
          mockTypeValidator,
          mockValueSetValidator,
          mockElementRulesValidator,
          { execute: vi.fn().mockRejectedValue(new Error("pipeline failure")) } as any,
        );
        const resource = {
          resourceType: "Patient",
          extension: [{
            url: extensionUrl,
            valueString: "value",
            extension: [{ url: "nested", valueString: "nested" }],
          }],
        };

        const issues = await isolatedValidator.validateExtensions(
          resource,
          patientProfile,
          makeContext(resource, patientProfile),
        );

        expect(issues).toEqual(expect.arrayContaining([
          expect.objectContaining({ code: "profile-extension-value-and-nested" }),
          expect.objectContaining({ code: "profile-extension-validation-error" }),
        ]));
      });

      it("should validate valid extension", async () => {
        const resource = {
          resourceType: "Patient",
          id: "test-patient",
          extension: [
            {
              url: "https://fhir.hl7.org.uk/StructureDefinition/Extension-UKCore-BirthSex",
              valueCode: "M",
            },
          ],
        };

        const issues = await validator.validateExtensions(
          resource,
          mockUKCorePatientProfile,
          makeContext(resource, mockUKCorePatientProfile),
        );

        // Should have no structural errors (URL/structure/cardinality)
        const structuralErrors = issues.filter(
          (i) =>
            i.severity === "error" &&
            (i.code === "profile-extension-url-missing" ||
              i.code === "profile-extension-no-value" ||
              i.code === "profile-extension-value-and-nested" ||
              i.code === "profile-extension-min-cardinality" ||
              i.code === "profile-extension-max-cardinality"),
        );
        expect(structuralErrors).toHaveLength(0);
      });

      it("should detect extension without URL", async () => {
        const resource = {
          resourceType: "Patient",
          id: "test-patient",
          extension: [
            {
              // Missing url
              valueCode: "M",
            },
          ],
        };

        const issues = await validator.validateExtensions(
          resource,
          mockUKCorePatientProfile,
          makeContext(resource, mockUKCorePatientProfile),
        );

        // Should have error about missing URL
        const urlErrors = issues.filter(
          (i) =>
            i.code === "profile-extension-url-missing" && i.severity === "error",
        );
        expect(urlErrors.length).toBeGreaterThan(0);
      });

      it("should detect extension with both value and nested extensions", async () => {
        const resource = {
          resourceType: "Patient",
          id: "test-patient",
          extension: [
            {
              url: "https://fhir.hl7.org.uk/StructureDefinition/Extension-UKCore-BirthSex",
              valueCode: "M",
              extension: [{ url: "nested", valueString: "invalid" }],
            },
          ],
        };

        const issues = await validator.validateExtensions(
          resource,
          mockUKCorePatientProfile,
          makeContext(resource, mockUKCorePatientProfile),
        );

        // Should have error about both value and nested
        const bothErrors = issues.filter(
          (i) =>
            i.code === "profile-extension-value-and-nested" &&
            i.severity === "error",
        );
        expect(bothErrors.length).toBeGreaterThan(0);
      });

      it("should detect extension without value or nested extensions", async () => {
        const resource = {
          resourceType: "Patient",
          id: "test-patient",
          extension: [
            {
              url: "https://fhir.hl7.org.uk/StructureDefinition/Extension-UKCore-BirthSex",
              // Missing value and nested extensions
            },
          ],
        };

        const issues = await validator.validateExtensions(
          resource,
          mockUKCorePatientProfile,
          makeContext(resource, mockUKCorePatientProfile),
        );

        // Should have error about no value
        const noValueErrors = issues.filter(
          (i) =>
            i.code === "profile-extension-no-value" && i.severity === "error",
        );
        expect(noValueErrors.length).toBeGreaterThan(0);
      });

      it("should validate modifier extensions", async () => {
        const resource = {
          resourceType: "Patient",
          id: "test-patient",
          modifierExtension: [
            {
              url: "http://example.org/fhir/StructureDefinition/modifier-ext",
              valueBoolean: true,
            },
          ],
        };

        const issues = await validator.validateExtensions(
          resource,
          mockUKCorePatientProfile,
          makeContext(resource, mockUKCorePatientProfile),
        );

        // Should process without crashing
        expect(Array.isArray(issues)).toBe(true);
      });

      it("should check for required extensions", async () => {
        // Create profile with required extension
        const profileWithRequired: StructureDefinition = {
          ...mockUKCorePatientProfile,
          snapshot: {
            element: [
              {
                id: "Patient",
                path: "Patient",
                min: 0,
                max: "*",
              },
              {
                id: "Patient.extension:required",
                path: "Patient.extension",
                sliceName: "required",
                min: 1, // Required
                max: "1",
                type: [
                  {
                    code: "Extension",
                    profile: ["http://example.org/required-extension"],
                  },
                ],
              } as ElementDefinition,
            ],
          },
        };

        const resource = {
          resourceType: "Patient",
          id: "test-patient",
          // Missing required extension
        };

        const issues = await validator.validateExtensions(
          resource,
          profileWithRequired,
          makeContext(resource, profileWithRequired),
        );

        // Should have error about missing required extension
        const requiredErrors = issues.filter(
          (i) =>
            i.code === "profile-extension-min-cardinality" &&
            i.severity === "error",
        );
        expect(requiredErrors.length).toBeGreaterThan(0);
        expect(requiredErrors[0]).toMatchObject({
          resourceType: "Patient",
          details: expect.objectContaining({ resourceType: "Patient" }),
        });
      });

      it("does not enforce required extension slices from another FHIR version", async () => {
        const r4ProfileWithR5Extension: StructureDefinition = {
          resourceType: "StructureDefinition",
          url: "http://example.org/profile/procedure-with-r5-extension",
          name: "ProcedureWithR5Extension",
          status: "active",
          kind: "resource",
          abstract: false,
          type: "Procedure",
          snapshot: {
            element: [
              { id: "Procedure", path: "Procedure", min: 0, max: "*" },
              {
                id: "Procedure.extension:recorded",
                path: "Procedure.extension",
                sliceName: "recorded",
                min: 1,
                max: "1",
                type: [
                  {
                    code: "Extension",
                    profile: [
                      "http://hl7.org/fhir/5.0/StructureDefinition/procedure-recorded",
                    ],
                  },
                ],
              } as ElementDefinition,
            ],
          },
        };
        const resource = {
          resourceType: "Procedure",
          id: "procedure-without-r5-recorded",
        };

        const issues = await validator.validateExtensions(
          resource,
          r4ProfileWithR5Extension,
          makeContext(resource, r4ProfileWithR5Extension),
        );

        expect(
          issues.filter((i) => i.code === "profile-extension-min-cardinality"),
        ).toHaveLength(0);
      });

      it("matches required extension slices declared with versioned profile canonicals", async () => {
        const profileWithVersionedExtension: StructureDefinition = {
          resourceType: "StructureDefinition",
          url: "http://example.org/profile/patient-versioned-extension",
          name: "PatientWithVersionedExtension",
          status: "active",
          kind: "resource",
          abstract: false,
          type: "Patient",
          snapshot: {
            element: [
              { id: "Patient", path: "Patient", min: 0, max: "*" },
              {
                id: "Patient.name.given.extension:qualifier",
                path: "Patient.name.given.extension",
                sliceName: "qualifier",
                min: 1,
                max: "1",
                type: [
                  {
                    code: "Extension",
                    profile: [
                      "http://hl7.org/fhir/StructureDefinition/iso21090-EN-qualifier|5.2.0",
                    ],
                  },
                ],
              } as ElementDefinition,
            ],
          },
        };
        const resource = {
          resourceType: "Patient",
          id: "p1",
          name: [
            {
              given: ["Hendrik"],
              _given: [
                {
                  extension: [
                    {
                      url: "http://hl7.org/fhir/StructureDefinition/iso21090-EN-qualifier",
                      valueCode: "BR",
                    },
                  ],
                },
              ],
            },
          ],
        };

        const issues = await validator.validateExtensions(
          resource,
          profileWithVersionedExtension,
          makeContext(resource, profileWithVersionedExtension),
        );

        expect(
          issues.filter((i) => i.code === "profile-extension-min-cardinality"),
        ).toHaveLength(0);
      });

      it("should validate extension cardinality", async () => {
        const resource = {
          resourceType: "Patient",
          id: "test-patient",
          extension: [
            {
              url: "https://fhir.hl7.org.uk/StructureDefinition/Extension-UKCore-BirthSex",
              valueCode: "M",
            },
            {
              url: "https://fhir.hl7.org.uk/StructureDefinition/Extension-UKCore-BirthSex",
              valueCode: "F",
            },
          ],
        };

        const issues = await validator.validateExtensions(
          resource,
          mockUKCorePatientProfile,
          makeContext(resource, mockUKCorePatientProfile),
        );

        // Should have error about max cardinality (max=1)
        const cardinalityErrors = issues.filter(
          (i) =>
            i.code === "profile-extension-max-cardinality" &&
            i.severity === "error",
        );
        expect(cardinalityErrors.length).toBeGreaterThan(0);
      });

      it("applies extension cardinality only from matching parent slices", async () => {
        const profileWithAddressSlices: StructureDefinition = {
          resourceType: "StructureDefinition",
          url: "http://example.org/profile/patient-address-slices",
          name: "PatientAddressSlices",
          status: "active",
          kind: "resource",
          abstract: false,
          type: "Patient",
          snapshot: {
            element: [
              { id: "Patient", path: "Patient", min: 0, max: "*" },
              {
                id: "Patient.address:Strassenanschrift",
                path: "Patient.address",
                sliceName: "Strassenanschrift",
              } as ElementDefinition,
              {
                id: "Patient.address:Strassenanschrift.type",
                path: "Patient.address.type",
                patternCode: "both",
              } as ElementDefinition,
              {
                id: "Patient.address:Strassenanschrift.line.extension:Strasse",
                path: "Patient.address.line.extension",
                sliceName: "Strasse",
                min: 0,
                max: "1",
                type: [
                  {
                    code: "Extension",
                    profile: [
                      "http://hl7.org/fhir/StructureDefinition/iso21090-ADXP-streetName",
                    ],
                  },
                ],
              } as ElementDefinition,
              {
                id: "Patient.address:Strassenanschrift.line.extension:Postfach",
                path: "Patient.address.line.extension",
                sliceName: "Postfach",
                min: 0,
                max: "0",
                type: [
                  {
                    code: "Extension",
                    profile: [
                      "http://hl7.org/fhir/StructureDefinition/iso21090-ADXP-postBox",
                    ],
                  },
                ],
              } as ElementDefinition,
              {
                id: "Patient.address:Postfach",
                path: "Patient.address",
                sliceName: "Postfach",
              } as ElementDefinition,
              {
                id: "Patient.address:Postfach.type",
                path: "Patient.address.type",
                patternCode: "postal",
              } as ElementDefinition,
              {
                id: "Patient.address:Postfach.line.extension:Strasse",
                path: "Patient.address.line.extension",
                sliceName: "Strasse",
                min: 0,
                max: "0",
                type: [
                  {
                    code: "Extension",
                    profile: [
                      "http://hl7.org/fhir/StructureDefinition/iso21090-ADXP-streetName",
                    ],
                  },
                ],
              } as ElementDefinition,
              {
                id: "Patient.address:Postfach.line.extension:Postfach",
                path: "Patient.address.line.extension",
                sliceName: "Postfach",
                min: 1,
                max: "1",
                type: [
                  {
                    code: "Extension",
                    profile: [
                      "http://hl7.org/fhir/StructureDefinition/iso21090-ADXP-postBox",
                    ],
                  },
                ],
              } as ElementDefinition,
            ],
          },
        };
        const resource = {
          resourceType: "Patient",
          address: [
            {
              type: "both",
              line: ["Musterstr. 1"],
              _line: [
                {
                  extension: [
                    {
                      url: "http://hl7.org/fhir/StructureDefinition/iso21090-ADXP-streetName",
                      valueString: "Musterstr.",
                    },
                  ],
                },
              ],
            },
          ],
        };

        const issues = await validator.validateExtensions(
          resource,
          profileWithAddressSlices,
          makeContext(resource, profileWithAddressSlices),
        );

        const addressCardinalityErrors = issues.filter(
          (i) =>
            (i.code === "profile-extension-min-cardinality" ||
              i.code === "profile-extension-max-cardinality") &&
            i.path === "Patient.address.line.extension",
        );
        expect(addressCardinalityErrors).toHaveLength(0);
      });
    });

    // ==========================================================================
    // Deep nested extension validation (PRD §6.1 "Deep Extension Validation")
    // ==========================================================================

    describe("deep nested extension validation", () => {
      const PARENT_URL = "http://example.org/ext/complex-parent";

      // Parent extension profile with two sub-extension slices:
      //   - required: min=1 max=1
      //   - optional: min=0 max=*
      const parentProfile: StructureDefinition = {
        resourceType: "StructureDefinition",
        url: PARENT_URL,
        name: "ComplexParent",
        status: "active",
        kind: "complex-type",
        abstract: false,
        type: "Extension",
        snapshot: {
          element: [
            {
              id: "Extension",
              path: "Extension",
              min: 0,
              max: "*",
            } as ElementDefinition,
            {
              id: "Extension.extension:required",
              path: "Extension.extension",
              sliceName: "required",
              min: 1,
              max: "1",
              type: [{ code: "Extension" }],
            } as unknown as ElementDefinition,
            {
              id: "Extension.extension:required.url",
              path: "Extension.extension.url",
              min: 1,
              max: "1",
              fixedUri: "required-sub",
            } as unknown as ElementDefinition,
            {
              id: "Extension.extension:required.value[x]",
              path: "Extension.extension.value[x]",
              min: 1,
              max: "1",
              type: [{ code: "Coding" }],
              binding: {
                strength: "required",
                valueSet: "http://example.org/ValueSet/required-sub",
              },
            } as ElementDefinition,
            {
              id: "Extension.extension:optional",
              path: "Extension.extension",
              sliceName: "optional",
              min: 0,
              max: "*",
              type: [{ code: "Extension" }],
              fixedUri: "optional-sub",
            } as unknown as ElementDefinition,
          ],
        },
      };

      // Host Patient profile declaring the parent extension
      const patientProfile: StructureDefinition = {
        resourceType: "StructureDefinition",
        url: "http://example.org/profile/patient",
        name: "DeepExtPatient",
        status: "active",
        kind: "resource",
        abstract: false,
        type: "Patient",
        snapshot: {
          element: [
            { id: "Patient", path: "Patient", min: 0, max: "*" },
            {
              id: "Patient.extension:complex",
              path: "Patient.extension",
              sliceName: "complex",
              min: 0,
              max: "1",
              type: [
                {
                  code: "Extension",
                  profile: [PARENT_URL],
                },
              ],
            } as ElementDefinition,
          ],
        },
      };

      function makeDeepValidator(selectedParent = parentProfile) {
        const sdLoader = {
          loadProfile: vi.fn(async (url: string) => {
            if (url === PARENT_URL) return selectedParent;
            return null;
          }),
        } as any;
        const typeValidator = { validate: vi.fn().mockResolvedValue([]) } as any;
        const valueSetValidator = {
          validate: vi.fn().mockResolvedValue([]),
          validateBinding: vi.fn().mockResolvedValue([]),
        } as any;
        const elementRulesValidator = {
          validate: vi.fn().mockReturnValue([]),
        } as any;
        return new ExtensionValidator(
          sdLoader,
          typeValidator,
          valueSetValidator,
          elementRulesValidator,
        );
      }

      it("uses the first matching child URL and value definition regardless of snapshot element order", () => {
        const profile = structuredClone(parentProfile);
        const elements = profile.snapshot!.element;
        const url = elements.find(element => element.id === "Extension.extension:required.url")!;
        const value = elements.find(element => element.id === "Extension.extension:required.value[x]")!;
        elements.unshift({ ...url, path: "Extension.url", fixedUri: "wrong-path" }, value);
        elements.push({ ...url, fixedUri: "second-url" }, { ...value, min: 0 });
        const nested = extractSubExtensionDefinitions(profile);
        expect([...nested.keys()]).toEqual(["required-sub", "optional-sub"]);
        expect(nested.get("required-sub")?.inlineValueElement).toBe(value);
      });

      it("reads changed nested cardinality under the same parent URL and version", async () => {
        const current = structuredClone(parentProfile);
        current.version = "1.0.0";
        const required = current.snapshot!.element.find(element => element.id === "Extension.extension:required")!;
        const validator = makeDeepValidator(current);
        const resource = {
          resourceType: "Patient",
          extension: [{ url: PARENT_URL, extension: [{ url: "optional-sub", valueString: "present" }] }],
        };
        for (const min of [1, 0, 1]) {
          required.min = min;
          const issues = await validator.validateExtensions(resource, patientProfile, makeContext(resource, patientProfile));
          expect(issues.some(issue => issue.code === "profile-extension-min-cardinality"
            && issue.target?.extensionUrl === "required-sub")).toBe(min === 1);
        }
      });

      it("reports a missing required sub-extension", async () => {
        const validator = makeDeepValidator();
        const resource = {
          resourceType: "Patient",
          id: "p1",
          extension: [
            {
              url: PARENT_URL,
              extension: [{ url: "optional-sub", valueString: "hello" }],
            },
          ],
        };

        const issues = await validator.validateExtensions(
          resource,
          patientProfile,
          makeContext(resource, patientProfile),
        );

        const minErrors = issues.filter(
          (i) => i.code === "profile-extension-min-cardinality",
        );
        expect(minErrors.length).toBeGreaterThan(0);
      });

      it("accepts a valid nested extension tree", async () => {
        const validator = makeDeepValidator();
        const resource = {
          resourceType: "Patient",
          id: "p1",
          extension: [
            {
              url: PARENT_URL,
              extension: [
                { url: "required-sub", valueString: "ok" },
                { url: "optional-sub", valueString: "also-ok" },
              ],
            },
          ],
        };

        const issues = await validator.validateExtensions(
          resource,
          patientProfile,
          makeContext(resource, patientProfile),
        );

        const minErrors = issues.filter(
          (i) => i.code === "profile-extension-min-cardinality",
        );
        expect(minErrors.length).toBe(0);
      });

      it("reports a relative sub-extension url the complex extension does not define", async () => {
        const validator = makeDeepValidator();
        const resource = {
          resourceType: "Patient",
          id: "p1",
          extension: [
            {
              url: PARENT_URL,
              extension: [
                { url: "required-sub", valueCoding: { code: "x" } },
                { url: "uri", valueUri: "https://gl.nmdp.org/x" },
                { url: "http://example.org/ext/absolute", valueString: "own definition" },
              ],
            },
          ],
        };

        const issues = await validator.validateExtensions(
          resource,
          patientProfile,
          makeContext(resource, patientProfile),
        );

        expect(issues.filter(i => i.code === "profile-extension-subextension-invalid")).toEqual([
          expect.objectContaining({
            severity: "error",
            path: `Patient.extension[url='${PARENT_URL}'].extension[url='uri']`,
            message: `Sub-extension url 'uri' is not defined by the Extension ${PARENT_URL}`,
          }),
        ]);
      });

      it("reports max-cardinality violation on a required singleton sub-extension", async () => {
        const validator = makeDeepValidator();
        const resource = {
          resourceType: "Patient",
          id: "p1",
          extension: [
            {
              url: PARENT_URL,
              extension: [
                { url: "required-sub", valueString: "a" },
                { url: "required-sub", valueString: "b" },
              ],
            },
          ],
        };

        const issues = await validator.validateExtensions(
          resource,
          patientProfile,
          makeContext(resource, patientProfile),
        );

        const maxErrors = issues.filter(
          (i) => i.code === "profile-extension-max-cardinality",
        );
        expect(maxErrors.length).toBeGreaterThan(0);
      });

      it("applies an inline value[x] binding declared by a nested extension slice", async () => {
        const valueSetValidator = {
          validate: vi.fn().mockResolvedValue([]),
          validateBinding: vi.fn().mockResolvedValue([
            {
              id: "display-error",
              aspect: "terminology",
              severity: "error",
              code: "terminology-display-mismatch",
              message: "Wrong Display Name",
              path: "Patient.extension.valueCoding.display",
              timestamp: new Date(),
            },
          ]),
        } as any;
        const sdLoader = {
          loadProfile: vi.fn(async (url: string) =>
            url === PARENT_URL ? parentProfile : null,
          ),
        } as any;
        const validator = new ExtensionValidator(
          sdLoader,
          { validate: vi.fn().mockResolvedValue([]) } as any,
          valueSetValidator,
          { validate: vi.fn().mockReturnValue([]) } as any,
        );
        const resource = {
          resourceType: "Patient",
          extension: [
            {
              url: PARENT_URL,
              extension: [
                {
                  url: "required-sub",
                  valueCoding: {
                    system: "http://example.org/CodeSystem/test",
                    code: "x",
                    display: "wrong",
                  },
                },
              ],
            },
          ],
        };

        const issues = await validator.validateExtensions(
          resource,
          patientProfile,
          makeContext(resource, patientProfile),
        );

        expect(valueSetValidator.validateBinding).toHaveBeenCalledWith(
          resource.extension[0].extension[0].valueCoding,
          expect.objectContaining({
            strength: "required",
            valueSet: "http://example.org/ValueSet/required-sub",
          }),
          expect.stringContaining("extension[url='required-sub'].valueCoding"),
          { fhirVersion: "R4", profileUrl: PARENT_URL },
        );
        expect(issues).toContainEqual(
          expect.objectContaining({
            code: "terminology-display-mismatch",
            severity: "error",
          }),
        );
      });

      it("stops recursing when nesting exceeds the depth limit", async () => {
        const validator = makeDeepValidator();

        // Build a 10-deep chain
        let chain: any = { url: "required-sub", valueString: "leaf" };
        for (let i = 0; i < 10; i++) {
          chain = { url: PARENT_URL, extension: [chain] };
        }
        const resource = {
          resourceType: "Patient",
          id: "p1",
          extension: [chain],
        };

        const issues = await validator.validateExtensions(
          resource,
          patientProfile,
          makeContext(resource, patientProfile),
        );

        const depthErrors = issues.filter(
          (i) => i.code === "profile-extension-max-depth",
        );
        expect(depthErrors.length).toBeGreaterThan(0);
      });
    });

  });
});

describe("extension-validator-known-hl7", () => {
  const mockSdLoader = { loadProfile: vi.fn() } as any;
  const mockTypeValidator = { validate: vi.fn().mockResolvedValue([]) } as any;
  const mockValueSetValidator = { validate: vi.fn().mockResolvedValue([]) } as any;
  const mockElementRulesValidator = { validate: vi.fn().mockReturnValue([]) } as any;
  const validator = new ExtensionValidator(
    mockSdLoader,
    mockTypeValidator,
    mockValueSetValidator,
    mockElementRulesValidator,
  );

  function makeContext(
    resource: any,
    profileSD: StructureDefinition,
    fhirVersion: "R4" | "R5" = "R4",
  ) {
    return {
      resource,
      profileSD,
      strictMode: false,
      fhirVersion,
      profileUrl: profileSD.url,
      getValueAtPath: (res: any, path: string) => getValueAtPath(res, path),
    };
  }

  describe("known HL7 narrative-IG extensions (textLink / narrativeLink)", () => {
      const minimalPatientProfile: StructureDefinition = {
        resourceType: "StructureDefinition",
        url: "http://hl7.org/fhir/StructureDefinition/Patient",
        name: "Patient",
        status: "active",
        kind: "resource",
        abstract: false,
        type: "Patient",
        snapshot: {
          element: [
            {
              id: "Patient",
              path: "Patient",
              min: 0,
              max: "*",
            } as ElementDefinition,
          ],
        },
      };

      it("does not flag textLink as profile-extension-not-found", async () => {
        const resource = {
          resourceType: "Patient",
          id: "p1",
          extension: [
            {
              url: "http://hl7.org/fhir/StructureDefinition/textLink",
              extension: [
                { url: "htmlid", valueString: "a" },
                { url: "data", valueUri: "#a" },
              ],
            },
          ],
        };

        const issues = await validator.validateExtensions(
          resource,
          minimalPatientProfile,
          makeContext(resource, minimalPatientProfile),
        );
        expect(
          issues.filter((i) => i.code === "profile-extension-not-found"),
        ).toHaveLength(0);
      });

      it("does not flag quantity translation as profile-extension-not-found", async () => {
        const resource = {
          resourceType: "Patient",
          id: "p1",
          extension: [
            {
              url: "http://hl7.org/fhir/StructureDefinition/extension-quantity-translation",
              valueString: "translation",
            },
          ],
        };

        const issues = await validator.validateExtensions(
          resource,
          minimalPatientProfile,
          makeContext(resource, minimalPatientProfile),
        );
        expect(
          issues.filter((i) => i.code === "profile-extension-not-found"),
        ).toHaveLength(0);
      });

      it("does not flag R5 rendered dosage instruction backport extensions as not found", async () => {
        const resource = {
          resourceType: "Patient",
          id: "p1",
          extension: [
            {
              url: "http://hl7.org/fhir/5.0/StructureDefinition/extension-MedicationRequest.renderedDosageInstruction",
              valueMarkdown: "Take as directed",
            },
            {
              url: "http://hl7.org/fhir/5.0/StructureDefinition/extension-MedicationStatement.renderedDosageInstruction",
              valueMarkdown: "Taken as directed",
            },
          ],
        };

        const issues = await validator.validateExtensions(
          resource,
          minimalPatientProfile,
          makeContext(resource, minimalPatientProfile),
        );
        expect(
          issues.filter((i) => i.code === "profile-extension-not-found"),
        ).toHaveLength(0);
      });

      it("does not flag the R5 DiagnosticReport composition backport extension as not found", async () => {
        const resource = {
          resourceType: "DiagnosticReport",
          id: "dr1",
          extension: [
            {
              url: "http://hl7.org/fhir/5.0/StructureDefinition/extension-DiagnosticReport.composition",
              valueReference: {
                reference: "Composition/comp1",
              },
            },
          ],
        };
        const diagnosticReportProfile: StructureDefinition = {
          resourceType: "StructureDefinition",
          url: "http://hl7.org/fhir/StructureDefinition/DiagnosticReport",
          name: "DiagnosticReport",
          status: "active",
          kind: "resource",
          abstract: false,
          type: "DiagnosticReport",
          snapshot: {
            element: [
              {
                id: "DiagnosticReport",
                path: "DiagnosticReport",
                min: 0,
                max: "*",
              } as ElementDefinition,
            ],
          },
        };

        const issues = await validator.validateExtensions(
          resource,
          diagnosticReportProfile,
          makeContext(resource, diagnosticReportProfile),
        );
        expect(
          issues.filter((i) => i.code === "profile-extension-not-found"),
        ).toHaveLength(0);
      });

      it("does not flag the R5 planned start date backport extension as not found", async () => {
        const resource = {
          resourceType: "Encounter",
          id: "enc1",
          extension: [
            {
              url: "http://hl7.org/fhir/5.0/StructureDefinition/extension-Encounter.plannedStartDate",
              valueDateTime: "2026-05-23T10:00:00+02:00",
            },
          ],
        };
        const encounterProfile: StructureDefinition = {
          resourceType: "StructureDefinition",
          url: "http://hl7.org/fhir/StructureDefinition/Encounter",
          name: "Encounter",
          status: "active",
          kind: "resource",
          abstract: false,
          type: "Encounter",
          snapshot: {
            element: [
              {
                id: "Encounter",
                path: "Encounter",
                min: 0,
                max: "*",
              } as ElementDefinition,
            ],
          },
        };

        const issues = await validator.validateExtensions(
          resource,
          encounterProfile,
          makeContext(resource, encounterProfile),
        );
        expect(
          issues.filter((i) => i.code === "profile-extension-not-found"),
        ).toHaveLength(0);
      });

      it("does not flag Firely R5 AuditEvent R4 compatibility extensions as not found", async () => {
        const resource = {
          resourceType: "AuditEvent",
          id: "audit1",
          agent: [
            {
              extension: [
                {
                  url: "http://hl7.org/fhir/4.0/StructureDefinition/extension-AuditEvent.agent.network.type",
                  valueCoding: { code: "1" },
                },
              ],
            },
          ],
          entity: [
            {
              extension: [
                {
                  url: "http://hl7.org/fhir/4.0/StructureDefinition/extension-AuditEvent.entity.type",
                  valueCoding: { code: "2" },
                },
              ],
            },
          ],
        };
        const auditEventProfile: StructureDefinition = {
          resourceType: "StructureDefinition",
          url: "http://hl7.org/fhir/StructureDefinition/AuditEvent",
          name: "AuditEvent",
          status: "active",
          kind: "resource",
          abstract: false,
          type: "AuditEvent",
          snapshot: {
            element: [
              {
                id: "AuditEvent",
                path: "AuditEvent",
                min: 0,
                max: "*",
              } as ElementDefinition,
            ],
          },
        };

        const issues = await validator.validateExtensions(
          resource,
          auditEventProfile,
          makeContext(resource, auditEventProfile, "R5"),
        );
        expect(
          issues.filter((i) => i.code === "profile-extension-not-found"),
        ).toHaveLength(0);
      });

      it("does not flag known HL7 extensions IG canonicals as not found", async () => {
        const resource = {
          resourceType: "Patient",
          id: "p1",
          extension: [
            {
              url: "http://hl7.org/fhir/StructureDefinition/individual-genderIdentity",
              valueCodeableConcept: { text: "nonbinary" },
            },
            {
              url: "http://hl7.org/fhir/StructureDefinition/individual-pronouns",
              valueCodeableConcept: { text: "they/them" },
            },
            {
              url: "http://hl7.org/fhir/StructureDefinition/patient-occupation",
              valueCodeableConcept: { text: "engineer" },
            },
            {
              url: "http://hl7.org/fhir/StructureDefinition/instance-name",
              valueString: "Example name",
            },
          ],
        };

        const issues = await validator.validateExtensions(
          resource,
          minimalPatientProfile,
          makeContext(resource, minimalPatientProfile),
        );
        expect(
          issues.filter((i) => i.code === "profile-extension-not-found"),
        ).toHaveLength(0);
      });

      it("flags narrativeLink with valueUri instead of valueUrl", async () => {
        const resource = {
          resourceType: "Patient",
          id: "p1",
          extension: [
            {
              url: "http://hl7.org/fhir/StructureDefinition/narrativeLink",
              valueUri: "http://example.org/some#thing",
            },
          ],
        };

        const issues = await validator.validateExtensions(
          resource,
          minimalPatientProfile,
          makeContext(resource, minimalPatientProfile),
        );
        const wrong = issues.filter(
          (i) => i.code === "profile-extension-wrong-value-type",
        );
        expect(wrong).toHaveLength(1);
        expect(wrong[0].severity).toBe("error");
        expect(wrong[0].message).toContain(
          "allows for the types [url] but found type uri",
        );
      });

      it("accepts narrativeLink with the correct valueUrl type", async () => {
        const resource = {
          resourceType: "Patient",
          id: "p1",
          extension: [
            {
              url: "http://hl7.org/fhir/StructureDefinition/narrativeLink",
              valueUrl: "http://example.org/some#thing",
            },
          ],
        };

        const issues = await validator.validateExtensions(
          resource,
          minimalPatientProfile,
          makeContext(resource, minimalPatientProfile),
        );
        expect(
          issues.filter((i) => i.code === "profile-extension-wrong-value-type"),
        ).toHaveLength(0);
      });

      it("does not run the type check for the misspelled NarrativeLink (capital N)", async () => {
        // The capital-N URL is treated as known so the entry-recursion pass
        // doesn't double-emit `extension-not-found`, but the type table only
        // covers the canonical lowercase form — so the wrong-value-type
        // check stays quiet here.
        const resource = {
          resourceType: "Patient",
          id: "p1",
          extension: [
            {
              url: "http://hl7.org/fhir/StructureDefinition/NarrativeLink",
              valueUri: "http://example.org/some#thing",
            },
          ],
        };

        const issues = await validator.validateExtensions(
          resource,
          minimalPatientProfile,
          makeContext(resource, minimalPatientProfile),
        );
        expect(
          issues.filter((i) => i.code === "profile-extension-wrong-value-type"),
        ).toHaveLength(0);
      });
    });
});
