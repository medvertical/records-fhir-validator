import codeSystem from '../../../validators/__tests__/fixtures/mii-nlp-codesystem.json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createExecutorFailureIssue, ProfileExecutor } from '../profile-executor';
import { StructuralExecutor, StructuralValidationPipeline } from '../structural-executor';
import { getDirectValue, getNestedValue, isPrimitiveType } from '../structural-primitive-sanity-rules';
import { validateRequiredSnapshotFields } from '../structural-snapshot-validation';
import { createStructuralValidatorComponents, validateContainedResourceIdsPresent, validateContainedResourcesReferenced, validateEmptyPrimitives, validateIllegalXmlCharacterPrimitives, validateNoEmptyArrays, validateOrphanPrimitiveSidecars, validatePrimitiveSidecarArrayAlignment, validateResourceId, validateUniqueElementIds, validateWhitespaceOnlyPrimitives } from '../structural-validator-components';
import { createTerminologyEvidencePort } from '../terminology-translation-rules.js';
import { validateDeepLocalCodings } from '../terminology-validation-pipeline.js';
import { buildSnapshotIndex, detectUnknownProperties, makeWalkerDeps, referencesWithoutDisplay } from '../unknown-property-walker';
import type { StructureDefinitionLoader } from '../../structure-definition-loader.js';
import type { StructureDefinition } from '../../structure-definition-types.js';
import { getResourceRawFormat, recordResourceRawFormat } from '../../../input/fhir-xml-node-converter.js';
import type { CodeSystemValidationResult } from '../../../validators/code-system-validation-evidence.js';
import type { ConstraintValidator } from '../../../validators/constraint-validator.js';
import type { ExtensionValidator } from '../../../validators/extension-validator.js';
import { currentSlicingMustSupportSeverity } from '../../../validators/slice-preparation-scope.js';
import type { SlicingValidator } from '../../../validators/slicing-validator.js';
import { parseCodeSystemValidationParameters } from '../../../validators/terminology-api-client-runtime.js';
import { ValueSetCache } from '../../../validators/valueset-cache.js';
import { ValueSetPackageResourceAccess } from '../../../validators/valueset-package-resource-access.js';
import { ValueSetValidator } from '../../../validators/valueset-validator.js';

describe("executor-failure-issue", () => {
  describe('createExecutorFailureIssue', () => {
    it('creates deterministic executor failures', () => {
      const first = createExecutorFailureIssue(
        'profile',
        'Profile',
      );
      const second = createExecutorFailureIssue(
        'profile',
        'Profile',
      );

      expect(first.id).toBe(second.id);
      expect(first).toMatchObject({
        aspect: 'profile',
        severity: 'error',
        code: 'validation-error',
        message:
          'Profile validation could not be completed because the validator encountered an operational error.',
        path: '',
      });
    });

    it('uses only its controlled operation label in the public message', () => {
      expect(createExecutorFailureIssue('reference', 'Reference'))
        .toMatchObject({
          message:
            'Reference validation could not be completed because the validator encountered an operational error.',
        });
    });

    it('includes the failing path in issue identity', () => {
      const first = createExecutorFailureIssue(
        'structural',
        'Required fields',
        'Patient.name',
      );
      const second = createExecutorFailureIssue(
        'structural',
        'Required fields',
        'Patient.birthDate',
      );

      expect(first.id).not.toBe(second.id);
    });
  });
});

describe("local-display-language-context", () => {
  const coding = (display: string) => ({ system: codeSystem.url, code: 'surrogated', version: codeSystem.version, display });
  function validator() {
    vi.spyOn(ValueSetPackageResourceAccess.prototype, 'getPackageDirectories').mockReturnValue([]);
    const values = new ValueSetValidator(new ValueSetCache(), undefined, []);
    expect(values.registerExternalTerminologyResource(codeSystem, 'R4')).toBe(true);
    return values;
  }
  afterEach(() => vi.restoreAllMocks());
  const child = (language?: string) => ({ resourceType: 'Observation', ...(language ? { language } : {}),
    extension: [{ url: 'https://example.test/coding', valueCoding: coding('Surrogated document') }] });
  for (const location of ['contained', 'parameter'] as const) {
    describe(`${location} nearest local language owner`, () => {
      it.each(['de-DE', 'en-NZ', undefined])('child language=%s is independent of parent language', async language => {
        const values = validator();
        const wrapper = createTerminologyEvidencePort(createTerminologyEvidencePort(values));
        for (const parentLanguage of ['en-NZ', 'de-DE']) {
          const nested = child(language);
          const resource = { resourceType: location === 'parameter' ? 'Parameters' : 'Observation', language: parentLanguage,
            ...(location === 'contained' ? { contained: [nested] } : location === 'parameter'
              ? { parameter: [{ name: 'nested', part: [{ name: 'child', resource: nested }] }] }
              : { backbone: { language: 'de-DE', extension: [{ valueCoding: coding('Surrogated document') }] } }) };
          const issues = await validateDeepLocalCodings(resource, [], wrapper, 'R4');
          const effective = language;
          expect(issues.filter(issue => issue.code === 'terminology-display-mismatch')).toHaveLength(effective === 'de-DE' ? 1 : 0);
          expect(issues.some(issue => issue.details?.validationComplete === false)).toBe(false);
        }
      });
    });
  }

  describe('local language capability and evidence ownership', () => {
    it('ignores ordinary backbone.language while keeping own resource.language', async () => {
      const values = validator();
      for (const language of ['de-DE', 'en-NZ']) for (const backboneLanguage of ['de-DE', 'en-NZ']) {
        const issues = await validateDeepLocalCodings({ resourceType: 'Observation', language,
          backbone: { language: backboneLanguage, extension: [{ valueCoding: coding('Surrogated document') }] } }, [], values, 'R4');
        expect(issues.filter(issue => issue.code === 'terminology-display-mismatch')).toHaveLength(language === 'de-DE' ? 1 : 0);
      }
    });
    it.each(['P', 'N', 'U'] as const)('actual nonnull language-capability %s wins over opposite remote evidence', async verdict => {
      vi.spyOn(ValueSetPackageResourceAccess.prototype, 'getPackageDirectories').mockReturnValue([]);
      const values = new ValueSetValidator(new ValueSetCache(), undefined, []);
      const localResult: CodeSystemValidationResult = verdict === 'N' ? { valid: false, reason: 'code-unknown' }
        : verdict === 'U' ? { valid: true, reason: 'display-unverified', issues: [{ severity: 'information', code: 'display-unverified', message: 'Known membership; unknown display language' }] }
        : { valid: true };
      const local = vi.fn(async () => localResult);
      const port = Object.assign(values, { validateCodeInLocalCodeSystemWithLanguage: local });
      vi.spyOn(values, 'validateCodeInLocalCodeSystemOnly').mockResolvedValue(null);
      vi.spyOn(values, 'validateCodeInCodeSystem').mockResolvedValue(parseCodeSystemValidationParameters({ resourceType: 'Parameters',
        parameter: [{ name: 'result', valueBoolean: verdict === 'N' }] }, 'surrogated', codeSystem.url));
      const wrapper = createTerminologyEvidencePort(createTerminologyEvidencePort(port));
      await wrapper.validateCodeInCodeSystem('surrogated', codeSystem.url, 'Surrogated document', 'R4', codeSystem.version, 'en-NZ');
      const issues = await validateDeepLocalCodings(child('en-NZ'), [], wrapper, 'R4');
      expect(issues.some(issue => issue.details?.validationComplete === false)).toBe(verdict === 'U');
      expect(issues.filter(issue => issue.code === 'terminology-code-invalid')).toHaveLength(verdict === 'N' ? 1 : 0);
      expect(local).toHaveBeenCalledWith('surrogated', codeSystem.url, 'Surrogated document', 'R4', codeSystem.version, 'en-NZ');
    });
    it('never borrows same-tuple parent receipt for child when language capability returns null', async () => {
      vi.spyOn(ValueSetPackageResourceAccess.prototype, 'getPackageDirectories').mockReturnValue([]);
      const values = new ValueSetValidator(new ValueSetCache(), undefined, []);
      const local = vi.fn(async () => null);
      const port = Object.assign(values, { validateCodeInLocalCodeSystemWithLanguage: local });
      vi.spyOn(values, 'validateCodeInLocalCodeSystemOnly').mockResolvedValue(null);
      vi.spyOn(values, 'validateCodeInCodeSystem').mockResolvedValue(parseCodeSystemValidationParameters({ resourceType: 'Parameters',
        parameter: [{ name: 'result', valueBoolean: true }] }, 'surrogated', codeSystem.url));
      const wrapper = createTerminologyEvidencePort(createTerminologyEvidencePort(port));
      await wrapper.validateCodeInCodeSystem('surrogated', codeSystem.url, 'Surrogated document', 'R4', codeSystem.version, 'en-NZ');
      const issues = await validateDeepLocalCodings({ ...child('en-NZ'), contained: [child('en-NZ')] }, [], wrapper, 'R4');
      expect(issues.filter(issue => issue.code === 'terminology-codesystem-unverified').map(issue => issue.path))
        .toEqual(['Observation.contained[0].extension[0].valueCoding.code']);
      expect(local).toHaveBeenCalledTimes(2);
    });
  });
});

describe("must-support-severity-isolation", () => {
  describe('mustSupportSeverity concurrency isolation', () => {
    it('isolates strict vs lenient mustSupport severities across overlapping StructuralValidationPipeline calls', async () => {
      const profileSd: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'https://example.test/StructureDefinition/strict-vs-lenient-patient',
        name: 'StrictVsLenientPatient',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        snapshot: {
          element: [
            { id: 'Patient', path: 'Patient', min: 0, max: '*' },
            { id: 'Patient.name', path: 'Patient.name', min: 0, max: '*', mustSupport: true },
          ],
        },
      };

      let releaseFirstLoad!: () => void;
      const firstLoadGate = new Promise<void>(resolve => { releaseFirstLoad = resolve; });
      let calls = 0;

      const sdLoader = {
        loadProfile: vi.fn(async () => {
          calls += 1;
          if (calls === 1) await firstLoadGate;
          return profileSd;
        }),
        getBaseResourceType: vi.fn(() => undefined),
      } as unknown as StructureDefinitionLoader;

      const components = createStructuralValidatorComponents(sdLoader, {});
      const setSeveritySpy = vi.spyOn(components.mustSupport, 'setMustSupportSeverity');
      const setCardSeveritySpy = vi.spyOn(components.cardinality, 'setMustSupportSeverity');
      const pipeline = new StructuralValidationPipeline(sdLoader, components);

      const strictPromise = pipeline.validate({
        resource: { resourceType: 'Patient', id: 'p-strict' },
        resourceType: 'Patient',
        profileUrl: profileSd.url,
        fhirVersion: 'R4',
        settings: { validationStrictness: 'strict' },
      });

      // Yield so strictPromise awaits loadProfile while lenient runs to completion
      await Promise.resolve();

      const lenientIssues = await pipeline.validate({
        resource: { resourceType: 'Patient', id: 'p-lenient' },
        resourceType: 'Patient',
        profileUrl: profileSd.url,
        fhirVersion: 'R4',
        settings: { validationStrictness: 'lenient' },
      });

      releaseFirstLoad();
      const strictIssues = await strictPromise;

      const strictMissing = strictIssues.find(issue => issue.code === 'profile-mustsupport-missing');
      const lenientMissing = lenientIssues.find(issue => issue.code === 'profile-mustsupport-missing');
      expect(strictMissing?.severity).toBe('warning');
      expect(lenientMissing?.severity).toBe('info');
      expect(setSeveritySpy).not.toHaveBeenCalled();
      expect(setCardSeveritySpy).not.toHaveBeenCalled();
    });

    it('threads strictMode per call to SlicingValidator without mutating shared mustSupportSeverity state', async () => {
      let releaseFirstExtensions!: () => void;
      const firstExtensionsGate = new Promise<void>(resolve => { releaseFirstExtensions = resolve; });
      let extensionCalls = 0;

      const extensionValidator = {
        validateExtensions: vi.fn(async () => {
          extensionCalls += 1;
          if (extensionCalls === 1) await firstExtensionsGate;
          return [];
        }),
      } as unknown as ExtensionValidator;

      const observedSeverities: Array<'warning' | 'information' | undefined> = [];
      const slicingValidator = {
        setMustSupportSeverity: vi.fn(),
        loadValueSetCodes: vi.fn().mockResolvedValue(null),
        validateSlicing: vi.fn(async () => {
          const beforeAwait = currentSlicingMustSupportSeverity();
          await Promise.resolve();
          const afterAwait = currentSlicingMustSupportSeverity();
          expect(afterAwait).toBe(beforeAwait);
          observedSeverities.push(afterAwait);
          return [];
        }),
      } as unknown as SlicingValidator;

      const constraintValidator = {
        validate: vi.fn().mockResolvedValue([]),
      } as unknown as ConstraintValidator;

      const executor = new ProfileExecutor(extensionValidator, slicingValidator, constraintValidator);
      const structureDef: StructureDefinition = {
        url: 'https://example.test/StructureDefinition/sliced-patient',
        type: 'Patient',
        snapshot: {
          element: [
            { path: 'Patient' },
            { path: 'Patient.identifier', id: 'Patient.identifier', slicing: { rules: 'open' } },
          ],
        },
      };

      const strictPromise = executor.validate({
        resource: { resourceType: 'Patient', identifier: [{ value: '1' }] },
        resourceType: 'Patient',
        profileUrl: structureDef.url!,
        fhirVersion: 'R4',
        structureDef,
        strictMode: true,
        getValueAtPath: (_r, path) => (path === 'Patient.identifier' ? [{ value: '1' }] : undefined),
      });

      await Promise.resolve();

      await executor.validate({
        resource: { resourceType: 'Patient', identifier: [{ value: '2' }] },
        resourceType: 'Patient',
        profileUrl: structureDef.url!,
        fhirVersion: 'R4',
        structureDef,
        strictMode: false,
        getValueAtPath: (_r, path) => (path === 'Patient.identifier' ? [{ value: '2' }] : undefined),
      });

      releaseFirstExtensions();
      await strictPromise;

      const calls = vi.mocked(slicingValidator.validateSlicing).mock.calls;
      expect(calls).toHaveLength(2);
      expect(observedSeverities).toEqual(['information', 'warning']);
      expect(currentSlicingMustSupportSeverity()).toBeUndefined();
      expect(slicingValidator.setMustSupportSeverity).not.toHaveBeenCalled();
    });
  });
});

describe("reference-display-rules", () => {
  describe('referencesWithoutDisplay', () => {
    it('warns about a Reference that names nothing and says nothing', () => {
      expect(referencesWithoutDisplay([{ type: 'Practitioner' }, { display: 'Dr X' }], 'Observation.performer'))
        .toEqual([expect.objectContaining({
          code: 'reference-without-display',
          path: 'Observation.performer[0]',
          severity: 'warning',
        })]);
    });

    it('accepts a reference or an identifier without a display', () => {
      expect(referencesWithoutDisplay({ reference: 'Patient/1' }, 'Observation.subject')).toEqual([]);
      expect(referencesWithoutDisplay({ identifier: { value: '1' } }, 'Observation.subject')).toEqual([]);
    });

    it('leaves pattern values in ElementDefinitions alone', () => {
      expect(referencesWithoutDisplay({}, 'StructureDefinition.snapshot.element[3].patternReference')).toEqual([]);
    });
  });
});

describe("structural-declared-profile-fallback", () => {
  const coreUrl = (type: string) => 'http://hl7.org/fhir/StructureDefinition/' + type;
  const definition = (type: string, version: 'R4' | 'R5'): StructureDefinition => ({
    resourceType: 'StructureDefinition', url: coreUrl(type), name: type, status: 'active',
    kind: 'resource', abstract: type === 'DomainResource' || type === 'Resource', type,
    fhirVersion: version === 'R4' ? '4.0.1' : '5.0.0', snapshot: { element: [{ id: type, path: type }] },
  });

  describe('direct StructuralExecutor declared-profile fallback', () => {
    it.each([
      ['R4', 'supplied'], ['R4', 'loaded'], ['R5', 'supplied'], ['R5', 'loaded'],
    ] as const)('executes the concrete base rule for %s %s incompatible DomainResource', async (version, mode) => {
      const domain = definition('DomainResource', version);
      domain.snapshot!.element.push({ id: 'DomainResource.forbidden', path: 'DomainResource.forbidden', min: 1, max: '1' });
      const bundle = definition('Bundle', version);
      bundle.snapshot!.element.push({ id: 'Bundle.type', path: 'Bundle.type', min: 1, max: '1', type: [{ code: 'code' }] });
      const loader = {
        loadProfile: vi.fn(async (url: string) => url === domain.url ? domain : bundle),
        getBaseResourceType: (url: string) => url.split('/').at(-1),
      };
      const resource = { resourceType: 'Bundle', id: 'synthetic-fallback' };
      const original = structuredClone(domain);
      const issues = await new StructuralExecutor(loader as never).validate({ resource, resourceType: 'Bundle',
        profileUrl: domain.url, fhirVersion: version, ...(mode === 'supplied' ? { structureDef: domain } : {}) });
      expect(issues.filter(issue => issue.code === 'structural-resource-type-mismatch')).toHaveLength(1);
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'structural-cardinality-min', path: 'Bundle.type', profile: bundle.url,
      }));
      expect(issues.some(issue => issue.path === 'DomainResource.forbidden')).toBe(false);
      expect(loader.loadProfile.mock.calls.map(([url]) => url)).toEqual(
        mode === 'supplied' ? [bundle.url] : [domain.url, bundle.url],
      );
      expect(domain).toEqual(original);
    });

    it.each(['absent', 'wrong-type', 'wrong-canonical', 'empty', 'abstract', 'wrong-kind', 'wrong-family', 'throw'] as const)(
      'retains mismatch and incomplete evidence when the base is %s', async reason => {
        const domain = definition('DomainResource', 'R4');
        domain.snapshot!.element.push({ path: 'DomainResource.forbidden', min: 1, max: '1' });
        const base = definition('Bundle', 'R4');
        if (reason === 'wrong-type') base.type = 'DomainResource';
        if (reason === 'wrong-canonical') base.url = 'https://example.test/OtherBundle';
        if (reason === 'empty') base.snapshot = { element: [] };
        if (reason === 'abstract') base.abstract = true;
        if (reason === 'wrong-kind') base.kind = 'complex-type';
        if (reason === 'wrong-family') base.fhirVersion = '5.0.0';
        const loader = {
          loadProfile: vi.fn(async () => {
            if (reason === 'throw') throw new Error('Synthetic base failure');
            return reason === 'absent' ? null : base;
          }),
          getBaseResourceType: (url: string) => url.split('/').at(-1),
        };
        const issues = await new StructuralExecutor(loader as never).validate({ resource: { resourceType: 'Bundle' },
          resourceType: 'Bundle', profileUrl: domain.url, fhirVersion: 'R4', structureDef: domain });
        expect(issues).toContainEqual(expect.objectContaining({ code: 'structural-resource-type-mismatch',
          details: expect.objectContaining({ validatedAgainstBase: false, validationComplete: false }) }));
        expect(issues.some(issue => issue.path === 'DomainResource.forbidden')).toBe(false);
        expect(issues.some(issue => issue.code === 'structural-cardinality-min')).toBe(false);
        if (reason === 'throw') expect(issues).toContainEqual(expect.objectContaining({ code: 'profile-unreadable' }));
        expect(loader.loadProfile).toHaveBeenCalledExactlyOnceWith(coreUrl('Bundle'), 'R4');
      },
    );

    it.each([
      ['DomainResource', 'Patient'], ['Resource', 'Bundle'],
    ] as const)('does not switch legitimate %s/%s controls to a concrete base', async (type, resourceType) => {
      const profile = definition(type, 'R4');
      const original = structuredClone(profile);
      const loader = { loadProfile: vi.fn(async () => { throw new Error('Unexpected concrete fallback'); }),
        getBaseResourceType: (url: string) => url.split('/').at(-1) };
      const issues = await new StructuralExecutor(loader as never).validate({ resource: { resourceType },
        resourceType, profileUrl: profile.url, fhirVersion: 'R4', structureDef: profile });
      expect(issues.some(issue => issue.code === 'structural-resource-type-mismatch')).toBe(false);
      expect(loader.loadProfile).not.toHaveBeenCalled();
      expect(profile).toEqual(original);
    });

    it('does not manufacture a declared R6 mismatch from the R5 model', async () => {
      const profile = definition('DomainResource', 'R5');
      const loader = { loadProfile: vi.fn(async () => null), getBaseResourceType: () => undefined };
      const issues = await new StructuralExecutor(loader as never).validate({ resource: { resourceType: 'Bundle' },
        resourceType: 'Bundle', profileUrl: profile.url, fhirVersion: 'R6', structureDef: profile });
      expect(issues.some(issue => issue.code === 'structural-resource-type-mismatch')).toBe(false);
      expect(loader.loadProfile).not.toHaveBeenCalled();
    });
  });
});

describe("structural-executor-helpers", () => {
  describe('isPrimitiveType', () => {
    it('classifies every FHIR primitive, including uuid, xhtml, and integer64', () => {
      // uuid missing here let value[x] complex-type resolution treat uuid as a
      // complex candidate and deep-walk Quantity values with the uuid SD.
      for (const code of ['uuid', 'xhtml', 'integer64', 'decimal', 'string', 'boolean']) {
        expect(isPrimitiveType(code)).toBe(true);
      }
      for (const code of ['Quantity', 'CodeableConcept', 'Reference']) {
        expect(isPrimitiveType(code)).toBe(false);
      }
    });
  });

  describe('structural executor value helpers', () => {
    it('treats primitive sidecar extensions as present values', () => {
      const identifier = {
        system: 'http://fhir.de/sid/gkv/kvid-10',
        _value: {
          extension: [{
            url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason',
            valueCode: 'masked',
          }],
        },
      };

      expect(getNestedValue(identifier, 'value')).toEqual(identifier._value);
    });

    it('resolves primitive sidecars through resource paths', () => {
      const patient = {
        resourceType: 'Patient',
        identifier: [{
          _value: {
            extension: [{
              url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason',
              valueCode: 'masked',
            }],
          },
        }],
      };

      expect(getDirectValue(patient, 'Patient.identifier.0.value')).toEqual(patient.identifier[0]._value);
    });

    it('resolves array child segments without reading Array prototype members', () => {
      const valueSet = {
        resourceType: 'ValueSet',
        compose: {
          include: [{
            system: 'http://loinc.org',
            concept: [{ code: 'LA2-8' }],
          }],
        },
      };

      expect(getDirectValue(valueSet, 'ValueSet.compose.include.system')).toEqual(['http://loinc.org']);
      expect(getDirectValue(valueSet, 'ValueSet.compose.include.filter')).toBeUndefined();
    });
  });
});

describe("structural-required-fields", () => {
  function structureDefinition(
    elements: unknown[],
  ): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url: 'https://example.org/StructureDefinition/TestPatient',
      type: 'Patient',
      snapshot: { element: elements },
    } as StructureDefinition;
  }

  function complexTypeValidator() {
    return {
      validateComplexTypeSubElements: vi.fn().mockResolvedValue([]),
    };
  }

  describe('validateRequiredSnapshotFields', () => {
    it('creates deterministic missing-field findings', async () => {
      const input = {
        resource: { resourceType: 'Patient' },
        structureDef: structureDefinition([{ path: 'Patient.name', min: 1 }]),
        profileUrl: 'https://example.org/StructureDefinition/TestPatient',
        getValueAtPath: () => undefined,
        fhirVersion: 'R4' as const,
        complexTypeValidator: complexTypeValidator() as never,
      };

      const first = await validateRequiredSnapshotFields(input);
      const second = await validateRequiredSnapshotFields(input);

      expect(first[0]?.id).toBe(second[0]?.id);
      expect(first[0]).toMatchObject({
        code: 'required-element-missing',
        path: 'Patient.name',
        profile: input.profileUrl,
      });
    });

    it('skips malformed snapshot entries and continues with valid definitions', async () => {
      const issues = await validateRequiredSnapshotFields({
        resource: { resourceType: 'Patient' },
        structureDef: structureDefinition([
          null,
          'invalid',
          { min: 1 },
          { path: 'Patient.name', min: 1 },
        ]),
        profileUrl: 'https://example.org/Profile',
        getValueAtPath: () => undefined,
        fhirVersion: 'R4',
        complexTypeValidator: complexTypeValidator() as never,
      });

      expect(issues).toHaveLength(1);
      expect(issues[0].path).toBe('Patient.name');
    });

    it('isolates one failing element and still validates later required fields', async () => {
      const validator = complexTypeValidator();
      validator.validateComplexTypeSubElements.mockImplementation(
        async (_value, _definition, path) => {
          if (path === 'Patient.name[0]') throw new Error('complex validation failed');
          return [];
        },
      );
      const issues = await validateRequiredSnapshotFields({
        resource: {
          resourceType: 'Patient',
          name: [{ family: 'Example' }],
        },
        structureDef: structureDefinition([
          { path: 'Patient.name', min: 1 },
          { path: 'Patient.birthDate', min: 1 },
        ]),
        profileUrl: 'https://example.org/Profile',
        getValueAtPath: () => undefined,
        fhirVersion: 'R4',
        complexTypeValidator: validator as never,
      });

      expect(issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          code: 'validation-error',
          path: 'Patient.name',
        }),
        expect.objectContaining({
          code: 'required-element-missing',
          path: 'Patient.birthDate',
        }),
      ]));
    });
  });
});

describe("structural-sanity-rules", () => {
  describe('structural sanity rules', () => {
    // Finland's blood pressure example leaves its note text as "".
    it('reports a primitive written as an empty string unless its sidecar carries extensions', () => {
      const issues = validateEmptyPrimitives({
        resourceType: 'Observation',
        note: [{ text: '' }],
        identifier: [{ system: 'urn:x', value: 'v', _value: { id: 'only-an-id' } }],
        category: [{ text: '', _text: { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }] } }],
        component: [{ code: { coding: [{ code: 'x' }] }, valueString: ' ' }],
        focus: [{ display: 'x' }],
      }, 'Observation');

      expect(issues.map(issue => [issue.code, issue.path, issue.severity])).toEqual([
        ['structural-empty-value', 'Observation.note[0].text', 'error'],
      ]);
    });

    it('reports each empty entry of a repeating primitive', () => {
      const issues = validateEmptyPrimitives({ resourceType: 'Patient', name: [{ given: ['', 'Anna', ''], _given: [null, null, { id: 'g' }] }] }, 'Patient');

      expect(issues.map(issue => issue.path)).toEqual(['Patient.name[0].given[0]', 'Patient.name[0].given[2]']);
    });

    it('rejects primitive sidecar entries beyond the value array', () => {
      const issues = validatePrimitiveSidecarArrayAlignment({
        resourceType: 'Patient',
        name: [{
          given: ['a'],
          _given: [{ id: 'test' }, null],
        }],
      }, 'Patient');

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'structural-primitive-array-alignment',
        path: 'Patient.name[0].given',
        severity: 'error',
      }));
    });

    it('rejects extensions on Resource.id', () => {
      const issues = validateResourceId({
        resourceType: 'Patient',
        id: 'patient-1',
        _id: {
          extension: [{
            url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason',
            valueCode: 'masked',
          }],
        },
      }, 'Patient');

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'structural-resource-id-extension',
        path: 'Patient.id',
        severity: 'error',
      }));
    });

    it('terminates safely when an in-memory resource graph contains a cycle', () => {
      const resource: Record<string, unknown> = {
        resourceType: 'Patient',
        name: [],
      };
      resource.self = resource;

      expect(validateNoEmptyArrays(resource, 'Patient')).toContainEqual(
        expect.objectContaining({ code: 'structural-empty-array', path: 'Patient.name' }),
      );
      expect(validateNoEmptyArrays({
        resourceType: 'Patient',
        name: [{ given: ['John'], _given: [] }],
      }, 'Patient')).toContainEqual(
        expect.objectContaining({ code: 'structural-empty-array', path: 'Patient.name[0].given' }),
      );
      expect(() => validateUniqueElementIds(resource, 'Patient')).not.toThrow();
      expect(() => validateWhitespaceOnlyPrimitives(resource, 'Patient')).not.toThrow();
      expect(() => validatePrimitiveSidecarArrayAlignment(resource, 'Patient')).not.toThrow();
      expect(() => validateContainedResourcesReferenced(resource, 'Patient')).not.toThrow();
    });

    it('reports null contained entries without dereferencing them', () => {
      const issues = validateContainedResourceIdsPresent({
        resourceType: 'Patient',
        contained: [null],
      }, 'Patient');

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'structural-contained-id-missing',
        path: 'Patient.contained[0]/*Resource/null*/',
      }));
    });

    it('flags a whitespace-only string containing exotic Unicode whitespace incl. NEL', () => {
      const issues = validateWhitespaceOnlyPrimitives({
        resourceType: 'Parameters',
        parameter: [{ name: 'allWS', valueString: '\t\n\u000b\u000c\r \u0085\u00a0\u2000\u3000' }],
      }, 'Parameters');

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'string-whitespace-only',
        path: 'Parameters.parameter[0].valueString',
        severity: 'warning',
      }));
    });

    it('emits information for ASCII whitespace in JSON and warning for XML resources', () => {
      const jsonPat = { resourceType: 'Patient', name: [{ text: ' ' }] };
      expect(validateWhitespaceOnlyPrimitives(jsonPat, 'Patient')).toContainEqual(expect.objectContaining({
        code: 'string-whitespace-only',
        path: 'Patient.name[0].text',
        severity: 'information',
      }));

      const xmlPat = { resourceType: 'Patient', name: [{ text: ' ' }] };
      recordResourceRawFormat(xmlPat, 'xml');
      expect(validateWhitespaceOnlyPrimitives(xmlPat, 'Patient')).toContainEqual(expect.objectContaining({
        code: 'string-whitespace-only',
        path: 'Patient.name[0].text',
        severity: 'warning',
      }));
    });

    it('warns once per string that carries XML-illegal control characters', () => {
      const issues = validateIllegalXmlCharacterPrimitives({
        resourceType: 'Parameters',
        parameter: [{ name: 'bad', valueString: 'a\u000bb\u000cc' }],
      }, 'Parameters');

      expect(issues).toHaveLength(1);
      expect(issues[0]).toEqual(expect.objectContaining({
        code: 'string-illegal-xml-chars',
        path: 'Parameters.parameter[0].valueString',
        severity: 'warning',
      }));
      expect(issues[0].message).toContain('[b, c] (hex values)');
    });

    it('does not flag tab, LF or CR as XML-illegal', () => {
      const issues = validateIllegalXmlCharacterPrimitives({
        resourceType: 'Parameters',
        parameter: [{ name: 'ok', valueString: 'line1\nline2\tend\r' }],
      }, 'Parameters');

      expect(issues).toEqual([]);
    });

    it('accepts a sidecar-only primitive carrying an arbitrary extension', () => {
      // US Core glascow-coma-score: `_questionnaire` alone with the
      // questionnaire-uri extension is legal FHIR JSON (primitive with
      // extensions but no value).
      const issues = validateOrphanPrimitiveSidecars({
        resourceType: 'QuestionnaireResponse',
        _questionnaire: {
          extension: [{
            url: 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-extension-questionnaire-uri',
            valueUri: 'https://example.org/gcs.pdf',
          }],
        },
      }, 'QuestionnaireResponse');

      expect(issues).toEqual([]);
    });

    it('accepts a sidecar-only primitive carrying only an element id', () => {
      const issues = validateOrphanPrimitiveSidecars({
        resourceType: 'Patient',
        _birthDate: { id: 'anchor-1' },
      }, 'Patient');

      expect(issues).toEqual([]);
    });

    it('flags a sidecar-only primitive with neither id nor extension', () => {
      const issues = validateOrphanPrimitiveSidecars({
        resourceType: 'Patient',
        _birthDate: { value: '1990-01-01' },
      }, 'Patient');

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'structural-orphan-primitive-extension',
        path: 'Patient.birthDate',
        severity: 'error',
      }));
    });

    it('accepts a contained resource that refers to its container with a bare hash', () => {
      const issues = validateContainedResourcesReferenced({
        resourceType: 'Organization',
        contained: [{
          resourceType: 'OrganizationAffiliation',
          id: 'affiliation',
          organization: { reference: '#' },
        }],
      }, 'Organization');

      expect(issues).toEqual([]);
    });

    it('reports unreferenced contained resources with a specific dom-3 code', () => {
      const issues = validateContainedResourcesReferenced({
        resourceType: 'Citation',
        contained: [{ resourceType: 'Organization', id: 'contributor0' }],
      }, 'Citation');

      expect(issues).toEqual([expect.objectContaining({
        code: 'structural-contained-not-referenced',
        severity: 'error',
        path: 'Citation.contained[0]',
        message: "The contained resource 'contributor0' is not referenced to from elsewhere in the containing resource nor does it refer to the containing resource",
        details: expect.objectContaining({
          constraintKey: 'dom-3',
          containedId: 'contributor0',
        }),
      })]);
    });

    it('recognizes narrative <img src="#id"/> as contained-resource usage and ignores HTML comments', () => {
      const referenced = validateContainedResourcesReferenced({
        resourceType: 'Composition',
        contained: [{ resourceType: 'Binary', id: 'imageResource' }],
        section: [{ text: { status: 'additional', div: '<div xmlns="http://www.w3.org/1999/xhtml"><img src="#imageResource" alt="an image"/></div>' } }],
      }, 'Composition');
      expect(referenced).toEqual([]);

      const commentedOnly = validateContainedResourcesReferenced({
        resourceType: 'Composition',
        contained: [{ resourceType: 'Binary', id: 'imageResource' }],
        section: [{ text: { status: 'additional', div: '<div xmlns="http://www.w3.org/1999/xhtml"><!-- <img src="#imageResource" alt="ignored"/> --></div>' } }],
      }, 'Composition');
      expect(commentedOnly).toHaveLength(1);
      expect(commentedOnly[0]?.code).toBe('structural-contained-not-referenced');
    });
  });
});

describe("unknown-property-walker", () => {
  describe('unknown-property-walker', () => {
    // Hand-crafted snapshot fragment — covers the BackboneElement, choice-type
    // and Resource cases the walker special-cases without requiring the full
    // FHIR core SDs at test time.
    const sd = {
      url: 'http://example.org/test-sd',
      snapshot: {
        element: [
          { path: 'TestRes' },
          { path: 'TestRes.id', type: [{ code: 'string' }] },
          { path: 'TestRes.name', type: [{ code: 'HumanName' }] },
          { path: 'TestRes.contact', type: [{ code: 'BackboneElement' }] },
          { path: 'TestRes.contact.id' },
          { path: 'TestRes.contact.relationship', type: [{ code: 'CodeableConcept' }] },
          { path: 'TestRes.contact.name', type: [{ code: 'HumanName' }] },
          { path: 'TestRes.contact.telecom', type: [{ code: 'ContactPoint' }] },
          { path: 'TestRes.contact.gender', type: [{ code: 'code' }] },
          { path: 'TestRes.value[x]', type: [{ code: 'Quantity' }, { code: 'string' }] },
          { path: 'TestRes.entry', type: [{ code: 'BackboneElement' }] },
          { path: 'TestRes.entry.resource', type: [{ code: 'Resource' }] },
        ],
      },
    } as any;

    const index = buildSnapshotIndex(sd);

    it('does not flag valid top-level resource keys', async () => {
      const issues = await detectUnknownProperties(
        { resourceType: 'TestRes', id: 'a', name: { family: 'Doe' } },
        index, 'TestRes', sd.url,
      );
      expect(issues).toHaveLength(0);
    });

    it('does not flag standard keys when a downloaded profile contains only a stub root element', async () => {
      const stubIndex = buildSnapshotIndex({
        url: 'http://example.org/stub-profile',
        snapshot: { element: [{ path: 'Consent' }] },
      } as any);

      const issues = await detectUnknownProperties(
        {
          resourceType: 'Consent',
          status: 'active',
          scope: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/consentscope', code: 'adr' }] },
          patient: { reference: 'Patient/example' },
        },
        stubIndex,
        'Consent',
        'http://example.org/stub-profile',
      );

      expect(issues).toHaveLength(0);
    });

    it('does not flag base resource keys when a profile snapshot is sparse', async () => {
      const sparsePatientIndex = buildSnapshotIndex({
        url: 'http://nictiz.nl/fhir/StructureDefinition/nl-core-Patient',
        snapshot: {
          element: [
            { path: 'Patient' },
            { path: 'Patient.extension', type: [{ code: 'Extension' }] },
          ],
        },
      } as any);

      const issues = await detectUnknownProperties(
        {
          resourceType: 'Patient',
          identifier: [{ system: 'http://fhir.nl/fhir/NamingSystem/bsn', value: '999911120' }],
          name: [{ family: 'Pietersen' }],
          telecom: [{ system: 'phone', value: '+31611234567' }],
          gender: 'female',
          birthDate: '1998-12-03',
          deceasedBoolean: false,
          multipleBirthBoolean: false,
        },
        sparsePatientIndex,
        'Patient',
        'http://nictiz.nl/fhir/StructureDefinition/nl-core-Patient',
      );

      expect(issues).toHaveLength(0);
    });

    it('uses the base resource snapshot when a profile snapshot omits inherited top-level elements', async () => {
      const sparseObservationIndex = buildSnapshotIndex({
        url: 'https://example.org/fhir/StructureDefinition/sparse-observation-profile',
        snapshot: {
          element: [
            { path: 'Observation' },
            { path: 'Observation.method', type: [{ code: 'CodeableConcept' }] },
            { path: 'Observation.value[x]', type: [{ code: 'Quantity' }] },
          ],
        },
      } as any);
      const sdLoader = {
        loadProfile: async (url: string) => {
          if (url !== 'http://hl7.org/fhir/StructureDefinition/Observation') {
            throw new Error(`Unexpected profile load: ${url}`);
          }
          return {
            url,
            snapshot: {
              element: [
                { path: 'Observation' },
                { path: 'Observation.status', type: [{ code: 'code' }] },
                { path: 'Observation.category', type: [{ code: 'CodeableConcept' }] },
                { path: 'Observation.code', type: [{ code: 'CodeableConcept' }] },
                { path: 'Observation.subject', type: [{ code: 'Reference' }] },
                { path: 'Observation.effective[x]', type: [{ code: 'Period' }] },
                { path: 'Observation.value[x]', type: [{ code: 'Quantity' }] },
              ],
            },
          };
        },
      } as any;

      const issues = await detectUnknownProperties(
        {
          resourceType: 'Observation',
          status: 'final',
          category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'vital-signs' }] }],
          code: { coding: [{ system: 'http://loinc.org', code: '8310-5' }] },
          subject: { reference: 'Patient/example' },
          effectivePeriod: { start: '2026-07-03T07:30:00Z' },
          method: { text: 'oral' },
          valueQuantity: { value: 37, system: 'http://unitsofmeasure.org', code: 'Cel' },
          statuz: 'typo',
        },
        sparseObservationIndex,
        'Observation',
        'https://example.org/fhir/StructureDefinition/sparse-observation-profile',
        makeWalkerDeps(sdLoader),
      );

      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'structural-unknown-element',
        path: 'Observation.statuz',
        severity: 'error',
      });
    });

    it('flags unknown top-level keys as error severity', async () => {
      const issues = await detectUnknownProperties(
        { resourceType: 'TestRes', namee: { family: 'Doe' } },
        index, 'TestRes', sd.url,
      );
      expect(issues).toHaveLength(1);
      expect(issues[0].code).toBe('structural-unknown-element');
      expect(issues[0].path).toBe('TestRes.namee');
      expect(issues[0].severity).toBe('error');
    });

    it('flags unknown fields inside primitive extension sidecars', async () => {
      const issues = await detectUnknownProperties(
        {
          resourceType: 'TestRes',
          id: 'a',
          _id: { fhir_comments: ['not a legal Element property'] },
        },
        index, 'TestRes', sd.url,
      );

      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'structural-unknown-element',
        path: 'TestRes.id',
        severity: 'error',
      });
    });

    it('accepts id and extension in primitive extension sidecars', async () => {
      const issues = await detectUnknownProperties(
        {
          resourceType: 'TestRes',
          id: 'a',
          _id: {
            id: 'primitive-element-id',
            extension: [{ url: 'http://example.org/ext', valueString: 'ok' }],
          },
        },
        index, 'TestRes', sd.url,
      );

      expect(issues).toHaveLength(0);
    });

    it('leaves malformed orphan sidecars to the canonical structural sanity diagnostic', async () => {
      const issues = await detectUnknownProperties(
        {
          resourceType: 'TestRes',
          _valueString: { value: 'not a legal primitive sidecar field' },
        },
        index, 'TestRes', sd.url,
      );

      expect(issues).toHaveLength(0);
    });

    it('flags nested unknown keys inside BackboneElements as warning', async () => {
      const issues = await detectUnknownProperties(
        {
          resourceType: 'TestRes',
          contact: [
            { relationship: { text: 'spouse' }, relationshp: { text: 'typo' } },
          ],
        },
        index, 'TestRes', sd.url,
      );
      expect(issues).toHaveLength(1);
      expect(issues[0].path).toBe('TestRes.contact[0].relationshp');
      expect(issues[0].severity).toBe('warning');
    });

    it('does not flag valid BackboneElement nested keys', async () => {
      const issues = await detectUnknownProperties(
        {
          resourceType: 'TestRes',
          contact: [
            { relationship: { text: 'spouse' }, name: { family: 'Doe' }, gender: 'female' },
          ],
        },
        index, 'TestRes', sd.url,
      );
      expect(issues).toHaveLength(0);
    });

    it('reports a JSON array where the base specification allows one value, at any depth', async () => {
      const baseSd = {
        url: 'http://example.org/base-sd',
        snapshot: {
          element: [
            { path: 'TestRes' },
            { path: 'TestRes.gender', type: [{ code: 'code' }], base: { path: 'TestRes.gender', max: '1' } },
            { path: 'TestRes.name', type: [{ code: 'HumanName' }], base: { path: 'TestRes.name', max: '*' }, max: '1' },
            { path: 'TestRes.contact', type: [{ code: 'Reference' }], base: { path: 'TestRes.contact', max: '1' } },
          ],
        },
      } as any;
      const referenceSd = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/Reference',
        snapshot: {
          element: [
            { path: 'Reference' },
            { path: 'Reference.identifier', type: [{ code: 'Identifier' }], base: { path: 'Reference.identifier', max: '1' } },
          ],
        },
      };
      const deps = makeWalkerDeps({
        loadProfile: async (url: string) => (url === referenceSd.url ? referenceSd : null),
      } as any, 'R4');

      const issues = await detectUnknownProperties(
        {
          resourceType: 'TestRes',
          meta: [{ versionId: '1' }],
          gender: ['male'],
          // A profile narrowing a repeating element to one value keeps it an array.
          name: [{ family: 'Doe' }],
          contact: { identifier: [{ value: '1' }] },
        },
        buildSnapshotIndex(baseSd), 'TestRes', baseSd.url, deps,
      );

      const shapeIssues = issues.filter(issue => issue.code === 'structural-validation-error');
      expect(shapeIssues.map(issue => [issue.path, issue.severity, issue.message])).toEqual([
        ['TestRes.meta', 'error', 'The property meta must be an Object, not an Array (at TestRes.meta)'],
        ['TestRes.gender', 'error', 'The property gender must be a JSON primitive, not an Array (at TestRes.gender)'],
        ['TestRes.contact.identifier', 'error',
          'The property identifier must be an Object, not an Array (at TestRes.contact.identifier)'],
      ]);
    });

    it('treats complex datatype children as opaque when no walker deps are provided', async () => {
      const issues = await detectUnknownProperties(
        {
          resourceType: 'TestRes',
          name: { family: 'Doe', faimly: 'typo-not-flagged' },
        },
        index, 'TestRes', sd.url,
      );
      expect(issues).toHaveLength(0);
    });

    it('descends into complex datatypes via the SDLoader and flags typos there', async () => {
      const humanNameSd = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/HumanName',
        snapshot: {
          element: [
            { path: 'HumanName' },
            { path: 'HumanName.family', type: [{ code: 'string' }] },
            { path: 'HumanName.given', type: [{ code: 'string' }] },
          ],
        },
      };
      const sdLoader = {
        loadProfile: async (url: string) =>
          url === 'http://hl7.org/fhir/StructureDefinition/HumanName' ? humanNameSd : null,
      } as any;
      const deps = makeWalkerDeps(sdLoader, 'R4');
      const issues = await detectUnknownProperties(
        { resourceType: 'TestRes', name: { family: 'Doe', faimly: 'typo' }, contact: [{ name: { faimly: 'nested typo' } }] },
        index, 'TestRes', sd.url, deps,
      );
      expect(issues.map(issue => issue.path)).toEqual(['TestRes.name.faimly', 'TestRes.contact[0].name.faimly']);
      expect(issues[0].severity).toBe('warning');
    });

    it('caches type indices so multiple uses of HumanName cost one SD load', async () => {
      let loadCount = 0;
      const humanNameSd = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/HumanName',
        snapshot: {
          element: [
            { path: 'HumanName' },
            { path: 'HumanName.family', type: [{ code: 'string' }] },
          ],
        },
      };
      const sdLoader = {
        loadProfile: async (url: string) => {
          if (url === 'http://hl7.org/fhir/StructureDefinition/HumanName') {
            loadCount++;
            return humanNameSd;
          }
          return null;
        },
      } as any;
      const deps = makeWalkerDeps(sdLoader, 'R4');
      await detectUnknownProperties(
        { resourceType: 'TestRes', name: { family: 'A' }, contact: [{ name: { family: 'B' } }] },
        index, 'TestRes', sd.url, deps,
      );
      expect(loadCount).toBe(1);
    });

    it('retries unresolved datatype profiles after packages become available', async () => {
      let available = false;
      const sdLoader = {
        loadProfile: vi.fn(async () => available ? {
          snapshot: {
            element: [
              { path: 'HumanName' },
              { path: 'HumanName.family', type: [{ code: 'string' }] },
            ],
          },
        } : null),
      } as any;
      const deps = makeWalkerDeps(sdLoader, 'R4');
      const resource = { resourceType: 'TestRes', name: { faimly: 'typo' } };

      expect(await detectUnknownProperties(resource, index, 'TestRes', sd.url, deps))
        .toHaveLength(0);
      available = true;
      expect(await detectUnknownProperties(resource, index, 'TestRes', sd.url, deps))
        .toContainEqual(expect.objectContaining({ path: 'TestRes.name.faimly' }));
      expect(sdLoader.loadProfile).toHaveBeenCalledTimes(2);
    });

    it('expands choice-type properties (value[x] -> valueString / valueQuantity)', async () => {
      expect(await detectUnknownProperties(
        { resourceType: 'TestRes', valueString: 'hello' }, index, 'TestRes', sd.url,
      )).toHaveLength(0);
      expect(await detectUnknownProperties(
        { resourceType: 'TestRes', valueQuantity: { value: 1 } }, index, 'TestRes', sd.url,
      )).toHaveLength(0);
      expect(await detectUnknownProperties(
        { resourceType: 'TestRes', valueBogus: 'x' }, index, 'TestRes', sd.url,
      )).toHaveLength(1);
    });

    it('expands complex choice-type properties such as definitionDataRequirement', async () => {
      const evidenceVariableIndex = buildSnapshotIndex({
        url: 'http://hl7.org/fhir/StructureDefinition/EvidenceVariable',
        snapshot: {
          element: [
            { path: 'EvidenceVariable' },
            { path: 'EvidenceVariable.characteristic', type: [{ code: 'BackboneElement' }] },
            {
              path: 'EvidenceVariable.characteristic.definition[x]',
              type: [{ code: 'DataRequirement' }, { code: 'Reference' }, { code: 'CodeableConcept' }],
            },
          ],
        },
      } as any);

      expect(await detectUnknownProperties(
        {
          resourceType: 'EvidenceVariable',
          characteristic: [{ definitionDataRequirement: { type: 'Coding' } }],
        },
        evidenceVariableIndex,
        'EvidenceVariable',
        'http://hl7.org/fhir/StructureDefinition/EvidenceVariable',
      )).toHaveLength(0);

      const issues = await detectUnknownProperties(
        {
          resourceType: 'EvidenceVariable',
          characteristic: [{ definitionBogus: { type: 'Coding' } }],
        },
        evidenceVariableIndex,
        'EvidenceVariable',
        'http://hl7.org/fhir/StructureDefinition/EvidenceVariable',
      );
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'structural-unknown-element',
        path: 'EvidenceVariable.characteristic[0].definitionBogus',
        severity: 'warning',
      });
    });

    it('does not load primitive choice suffixes as datatype StructureDefinitions', async () => {
      const planDefinitionIndex = buildSnapshotIndex({
        url: 'http://hl7.org/fhir/StructureDefinition/PlanDefinition',
        snapshot: {
          element: [
            { path: 'PlanDefinition' },
            { path: 'PlanDefinition.action', type: [{ code: 'BackboneElement' }] },
            {
              path: 'PlanDefinition.action.definition[x]',
              type: [{ code: 'canonical' }, { code: 'uri' }],
            },
          ],
        },
      } as any);
      const sdLoader = {
        loadProfile: vi.fn(async () => null),
      } as any;

      const issues = await detectUnknownProperties(
        {
          resourceType: 'PlanDefinition',
          action: [{ definitionCanonical: 'ActivityDefinition/example' }],
        },
        planDefinitionIndex,
        'PlanDefinition',
        'http://hl7.org/fhir/StructureDefinition/PlanDefinition',
        makeWalkerDeps(sdLoader, 'R4'),
      );

      expect(issues).toHaveLength(0);
      expect(sdLoader.loadProfile).not.toHaveBeenCalled();
    });

    it('skips primitive-extension sidecar keys (underscore prefix)', async () => {
      const issues = await detectUnknownProperties(
        { resourceType: 'TestRes', id: 'a', _id: { extension: [] } },
        index, 'TestRes', sd.url,
      );
      expect(issues).toHaveLength(0);
    });

    it('skips Resource-typed nested children (does not recurse into entry.resource)', async () => {
      const issues = await detectUnknownProperties(
        {
          resourceType: 'TestRes',
          entry: [
            { resource: { resourceType: 'Patient', bogus: 'not-flagged-here' } },
          ],
        },
        index, 'TestRes', sd.url,
      );
      expect(issues).toHaveLength(0);
    });

    it('does not let sliced resource children override Resource-typed Bundle.entry.resource', async () => {
      const bundleIndex = buildSnapshotIndex({
        url: 'http://example.org/StructureDefinition/bundle-eu-eps',
        snapshot: {
          element: [
            { id: 'Bundle', path: 'Bundle' },
            { id: 'Bundle.entry', path: 'Bundle.entry', type: [{ code: 'BackboneElement' }] },
            { id: 'Bundle.entry.fullUrl', path: 'Bundle.entry.fullUrl', type: [{ code: 'uri' }] },
            { id: 'Bundle.entry.resource', path: 'Bundle.entry.resource', type: [{ code: 'Resource' }] },
            { id: 'Bundle.entry:composition', path: 'Bundle.entry', sliceName: 'composition' },
            {
              id: 'Bundle.entry:composition.resource',
              path: 'Bundle.entry.resource',
              type: [{ code: 'Composition' }],
            },
            { id: 'Bundle.entry:patient', path: 'Bundle.entry', sliceName: 'patient' },
            {
              id: 'Bundle.entry:patient.resource',
              path: 'Bundle.entry.resource',
              type: [{ code: 'Patient' }],
            },
          ],
        },
      } as any);

      const issues = await detectUnknownProperties(
        {
          resourceType: 'Bundle',
          entry: [
            {
              fullUrl: 'urn:uuid:c1',
              resource: {
                resourceType: 'Composition',
                id: 'c1',
                status: 'final',
                title: 'European Patient Summary',
              },
            },
          ],
        },
        bundleIndex,
        'Bundle',
        'http://example.org/StructureDefinition/bundle-eu-eps',
      );

      expect(issues).toHaveLength(0);
    });

    it('skips contained (validated separately by engine recursion)', async () => {
      const issues = await detectUnknownProperties(
        {
          resourceType: 'TestRes',
          contained: [{ resourceType: 'Patient', bogus: 'not-flagged-here' }],
        },
        index, 'TestRes', sd.url,
      );
      expect(issues).toHaveLength(0);
    });

    it('terminates when an in-memory repeating element contains a cycle', async () => {
      const contact: unknown[] = [];
      contact.push(contact);

      await expect(detectUnknownProperties(
        { resourceType: 'TestRes', contact },
        index,
        'TestRes',
        sd.url,
      )).resolves.toEqual([]);
    });

    it('skips JSON-only single-valued array-shape errors on XML inputs while propagating rawFormat to nested resources', async () => {
      const nested = { resourceType: 'TestRes', gender: ['male'], bogusField: 'bad' };
      const bundle = {
        resourceType: 'Bundle',
        entry: [{ resource: nested }],
      };
      recordResourceRawFormat(bundle, 'xml');
      expect(getResourceRawFormat(nested)).toBe('xml');

      const baseSd = {
        url: 'http://example.org/test-res-xml',
        snapshot: {
          element: [
            { path: 'TestRes' },
            { path: 'TestRes.gender', max: '1', type: [{ code: 'code' }] },
          ],
        },
      };
      const issues = await detectUnknownProperties(
        nested,
        buildSnapshotIndex(baseSd),
        'TestRes',
        baseSd.url,
      );
      expect(issues.some(i => i.code === 'structural-validation-error')).toBe(false);
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'structural-unknown-element',
        path: 'TestRes.bogusField',
      }));
    });
  });
});
