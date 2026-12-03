import { describe, expect, it, vi } from 'vitest';
import { ExtensionValidator } from '../extension-validator';
import { getValueAtPath } from '../../core/validation-utils';
import type { StructureDefinition } from '../../core/structure-definition-types';
import type { StructureDefinitionLoader } from '../../core/structure-definition-loader';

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
