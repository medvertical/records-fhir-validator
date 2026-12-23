import { DEFAULT_ENGINE_VALIDATION_SETTINGS_R4 as DEFAULT_VALIDATION_SETTINGS_R4, type ValidationIssue } from '@records-fhir/validation-types';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { cp, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { observePackageFileReads } from './fixtures/package-file-read-observer';
import { BatchValidationAbortedError } from '../batch-validator.js';
import { MultiAspectResourcePreparation } from '../multi-aspect-resource-preparation';
import { StructuralExecutor } from '../executors/structural-executor';
import { validateDeclaredProfiles } from '../multi-aspect-bundle-entry-validation.js';
import { CODE_INFERRED_SIGNPOST_CODE } from '../multi-aspect-validation-session';
import { clearPreparedPackageDefinitions, currentPreparedPackageBasis, isPackageCatalogPreparationActive, notifyPreparedPackageInstalled, onPreparedPackageBasisClosed, preparedPackageCatalog, PreparedProfileBasisChangedError, withoutPackageCatalogPreparation, withPackageCatalogPreparation } from '../package-catalog-preparation.js';
import { prepareFileProfileDefinition } from '../prepared-profile-definitions.js';
import { createProfileFallbackIssue, createProfileResourceTypeMismatchIssue, getIncompatibleProfileResourceType, loadProfileOrBase, suggestProfilesForUnresolvedCanonical } from '../profile-loader-utils';
import { profileDefinitionSourceKey, readPackageReference, resolveProfileReferenceAuthority, selectedProfileIdentity, selectedProfileLookup, snapshotTypeSource, withSelectedProfileDefinition } from '../profile-reference-package-inventory.js';
import { readProfileFileResult } from '../sd-loader-package-profile-reader';
import { scanPackageDirectory } from '../sd-loader-persistent-index';
import { clearProfileReferenceFallbackCatalog, readFallbackInventory } from '../sd-loader-policy-state';
import { SnapshotElementMerger } from '../snapshot-element-merger';
import { SnapshotGenerator } from '../snapshot-generator.js';
import { StructureDefinitionLoader } from '../structure-definition-loader.js';
import type { ElementDefinition, StructureDefinition } from '../structure-definition-types.js';
import { applyDeclaredProfileAttribution, applyDeclaredProfileAttributionToAspectResults, getValueAtPath, resolveDeclaredProfileSubstitution, type AspectResult, type MultiAspectValidateResult, type ValidateOneFn } from '../validation-utils';
import { RecordsValidator, withOptionalPackageCatalogPreparation } from '../validator-engine.js';
import { executeRecordsResourceValidation, prepareSingleResourceProfile, type RecordsSingleResourceValidationContext } from '../validator-initialization';
import { clearCanonicalPinCaches, lookupProfilePackageDirectory, recordProfilePackageProvenance } from '../../package/canonical-pin-context';
import { setProfileSource } from '../../persistence/profile-source';
import { captureValidationDependency, createValidationDependencySnapshot, ImmutableProfileMetadataScope, withBatchProfileMetadataCache, withProfileReferenceInventorySnapshot } from '../../validation-dependency-snapshot';
import { SlicingValidator } from '../../validators/slicing-validator';

describe("declared-abstract-profile-applicability", () => {
  type FhirVersion = 'R4' | 'R5' | 'R6';
  const coreUrl = (type: string) => 'http://hl7.org/fhir/StructureDefinition/' + type;
  const definition = (type: string, version: FhirVersion = 'R4'): StructureDefinition => ({
    resourceType: 'StructureDefinition', url: coreUrl(type), name: type, status: 'active',
    kind: 'resource', abstract: type === 'Resource' || type === 'DomainResource', type,
    fhirVersion: version === 'R4' ? '4.0.1' : version === 'R5' ? '5.0.0' : '6.0.0',
    snapshot: { element: [{ id: type, path: type }] },
  });
  const catalog = (...definitions: StructureDefinition[]) => ({
    loadProfile: vi.fn(async (url: string) => definitions.find(profile => profile.url === url) ?? null),
    getAvailableProfiles: () => definitions.map(profile => profile.url),
    getPackageSources: () => [],
    setProfileResolutionContext: vi.fn(),
  });

  describe('declared abstract resource profile compatibility', () => {
    it.each([
      ['R4', 'DomainResource', 'Bundle'], ['R4', 'DomainResource', 'Binary'],
      ['R4', 'DomainResource', 'Parameters'], ['R5', 'DomainResource', 'Bundle'],
      ['R5', 'DomainResource', 'Binary'], ['R5', 'DomainResource', 'Parameters'],
      ['R4', 'Resource', 'Identifier'], ['R5', 'Resource', 'Identifier'],
      ['R4', 'Resource', 'Resource'], ['R5', 'DomainResource', 'DomainResource'],
    ] as const)('rejects %s declared %s for %s using the actual family hierarchy', (version, type, resourceType) => {
      expect(getIncompatibleProfileResourceType(definition(type, version), resourceType, version)).toBe(type);
    });

    it.each([
      ['R4', 'DomainResource', 'Patient'], ['R5', 'DomainResource', 'Patient'],
      ['R5', 'DomainResource', 'ActorDefinition'], ['R4', 'Resource', 'Bundle'],
      ['R5', 'Resource', 'Binary'], ['R4', 'Resource', 'Parameters'],
    ] as const)('retains %s declared %s for its known subtype %s', (version, type, resourceType) => {
      expect(getIncompatibleProfileResourceType(definition(type, version), resourceType, version)).toBeUndefined();
    });

    it.each([
      ['R6', 'DomainResource', 'Bundle'], ['R6', 'DomainResource', 'Patient'],
      ['R4', 'DomainResource', 'ActorDefinition'], ['R4', 'Resource', 'SyntheticUnknown'],
    ] as const)('does not invent a mismatch for unknown %s ancestry %s/%s', (version, type, resourceType) => {
      expect(getIncompatibleProfileResourceType(definition(type, version), resourceType, version)).toBeUndefined();
    });

    it('retains root-path type inference without mutating the selected definition', () => {
      const profile = definition('DomainResource');
      Reflect.deleteProperty(profile, 'type');
      const before = structuredClone(profile);
      expect(getIncompatibleProfileResourceType(profile, 'Bundle', 'R4')).toBe('DomainResource');
      expect(profile).toEqual(before);
    });

    it.each(['empty', 'wrong-type', 'wrong-canonical', 'abstract', 'wrong-kind', 'wrong-family'] as const)(
      'rejects an unusable %s base after an incompatible declaration', async reason => {
        const declared = definition('DomainResource');
        const base = definition('Bundle');
        if (reason === 'empty') base.snapshot = { element: [] };
        if (reason === 'wrong-type') base.type = 'DomainResource';
        if (reason === 'wrong-canonical') base.url = 'https://example.test/StructureDefinition/OtherBundle';
        if (reason === 'abstract') base.abstract = true;
        if (reason === 'wrong-kind') base.kind = 'complex-type';
        if (reason === 'wrong-family') base.fhirVersion = '5.0.0';
        const sdLoader = {
          loadProfile: vi.fn(async (url: string) => url === declared.url ? declared : base),
        };
        const loaded = await loadProfileOrBase(sdLoader as never, {} as never, declared.url, 'Bundle', 'R4');
        expect(loaded).toEqual({ structureDef: null, declaredProfileUrl: declared.url,
          usedBaseFallback: false, incompatibleProfileType: 'DomainResource' });
      },
    );
  });

  describe('declared-type admission in maintained single and batch preparation', () => {
    it.each(['single', 'multi'] as const)('selects the concrete Bundle definition in %s preparation', async lane => {
      const declared = definition('DomainResource');
      const base = definition('Bundle');
      const sdLoader = catalog(declared, base);
      const resource = { resourceType: 'Bundle', meta: { profile: [declared.url] }, type: 'collection' };
      const snapshotGenerator = { generateSnapshot: vi.fn() };
      let selected: StructureDefinition | null;
      let mismatch: unknown;
      if (lane === 'single') {
        const result = await prepareSingleResourceProfile({ resource, explicitProfileUrl: declared.url,
          fhirVersion: 'R4', profileSourceContext: { fhirVersion: 'R4' } },
        { sdLoader: sdLoader as never, snapshotGenerator: snapshotGenerator as never });
        selected = result.structureDef;
        mismatch = result.profileFallbackIssue;
        expect(result.declaredProfileUrl).toBe(declared.url);
      } else {
        const preparation = new MultiAspectResourcePreparation({ settings: undefined, deps: {
          sdLoader: sdLoader as never, snapshotGenerator: snapshotGenerator as never,
          strictMode: false, fhirClient: undefined, profileCache: undefined, questionnaireRegistry: {} as never,
        } });
        const result = await preparation.prepare(resource, declared.url, 'R4');
        expect(result.kind).toBe('ready');
        if (result.kind !== 'ready') throw new Error('Concrete base preparation was not ready');
        selected = result.context.structureDef;
        mismatch = result.profileFallbackIssue;
        expect(result.context.profileUrl).toBe(declared.url);
        expect(result.context.settings).toBeUndefined();
      }
      expect(selected).toBe(base);
      expect(mismatch).toMatchObject({ code: 'structural-resource-type-mismatch', severity: 'error',
        path: 'meta.profile', details: { profile: declared.url, profileResourceType: 'DomainResource', resourceType: 'Bundle' } });
      expect(sdLoader.loadProfile.mock.calls.map(([url]) => url)).toEqual([declared.url, base.url]);
    });

    it.each([
      ['single', 'DomainResource', 'Patient'], ['multi', 'DomainResource', 'Patient'],
      ['single', 'Resource', 'Bundle'], ['multi', 'Resource', 'Bundle'],
    ] as const)('preserves %s legitimate %s/%s selection without a fallback', async (lane, type, resourceType) => {
      const profile = definition(type);
      const before = structuredClone(profile);
      const sdLoader = catalog(profile);
      const resource = { resourceType, meta: { profile: [profile.url] } };
      if (lane === 'single') {
        const result = await prepareSingleResourceProfile({ resource, explicitProfileUrl: profile.url,
          fhirVersion: 'R4', profileSourceContext: { fhirVersion: 'R4' } },
        { sdLoader: sdLoader as never, snapshotGenerator: {} as never });
        expect(result.structureDef).toBe(profile);
        expect(result.profileFallbackIssue).toBeNull();
      } else {
        const preparation = new MultiAspectResourcePreparation({ settings: undefined, deps: {
          sdLoader: sdLoader as never, snapshotGenerator: {} as never,
          strictMode: false, fhirClient: undefined, profileCache: undefined, questionnaireRegistry: {} as never,
        } });
        const result = await preparation.prepare(resource, profile.url, 'R4');
        expect(result.kind).toBe('ready');
        if (result.kind !== 'ready') throw new Error('Legitimate declaration preparation was not ready');
        expect(result.context.structureDef).toBe(profile);
        expect(result.profileFallbackIssue).toBeNull();
      }
      expect(sdLoader.loadProfile.mock.calls.map(([url]) => url)).toEqual([profile.url]);
      expect(profile).toEqual(before);
    });
  });
});

describe("declared-profile-attribution", () => {
  const BP_PROFILE_URL = 'http://hl7.org/fhir/StructureDefinition/bp';

  function bpStructureDef(): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url: BP_PROFILE_URL,
      name: 'Bp',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Observation',
      snapshot: {
        element: [
          { path: 'Observation' },
          // Base-spec minimum: the base already requires status.
          { path: 'Observation.status', min: 1, max: '1', base: { path: 'Observation.status', min: 1, max: '1' } },
          // Profile-imposed minimum: bp tightens category from 0..* to 1..*.
          { path: 'Observation.category', min: 1, max: '*', base: { path: 'Observation.category', min: 0, max: '*' } },
          // Slice entry repeating the path must not shadow the defining element.
          { path: 'Observation.category', sliceName: 'VSCat', min: 1, max: '1', base: { path: 'Observation.category', min: 0, max: '*' } },
          { path: 'Observation.value[x]', min: 0, max: '1', base: { path: 'Observation.value[x]', min: 0, max: '1' } },
        ],
      },
    };
  }

  function minIssue(overrides: Partial<ValidationIssue> = {}): ValidationIssue {
    return {
      id: 'structural-structural-cardinality-min-original',
      aspect: 'structural',
      severity: 'error',
      code: 'structural-cardinality-min',
      message: 'Observation.category has too few values: expected at least 1',
      path: 'Observation.category',
      profile: BP_PROFILE_URL,
      timestamp: new Date(),
      ...overrides,
    };
  }

  describe('resolveDeclaredProfileSubstitution', () => {
    it('confirms the applied profile is the primary declared meta.profile', () => {
      const resource = { resourceType: 'Observation', meta: { profile: [BP_PROFILE_URL] } };
      expect(resolveDeclaredProfileSubstitution(resource, BP_PROFILE_URL)).toBe(BP_PROFILE_URL);
    });

    it('returns null when the resource declares no profile', () => {
      expect(resolveDeclaredProfileSubstitution({ resourceType: 'Observation' }, BP_PROFILE_URL))
        .toBeNull();
    });

    it('returns null when a different profile was applied', () => {
      const resource = { resourceType: 'Observation', meta: { profile: [BP_PROFILE_URL] } };
      expect(resolveDeclaredProfileSubstitution(
        resource,
        'http://hl7.org/fhir/StructureDefinition/Observation',
      )).toBeNull();
    });
  });

  describe('applyDeclaredProfileAttribution', () => {
    it('relabels a profile-tightened minimum to the profile aspect with declared provenance', () => {
      const [attributed] = applyDeclaredProfileAttribution([minIssue()], BP_PROFILE_URL, bpStructureDef());

      expect(attributed.aspect).toBe('profile');
      expect(attributed.profile).toBe(BP_PROFILE_URL);
      expect(attributed.details).toMatchObject({
        profileSource: 'declared',
        declaredProfileUrl: BP_PROFILE_URL,
      });
      expect(attributed.id).not.toBe('structural-structural-cardinality-min-original');
      // The finding itself is untouched: same code, message, path, and severity.
      expect(attributed.severity).toBe('error');
      expect(attributed.code).toBe('structural-cardinality-min');
      expect(attributed.path).toBe('Observation.category');
    });

    it('keeps a base-spec minimum violation structural', () => {
      const baseViolation = minIssue({
        path: 'Observation.status',
        message: 'Observation.status has too few values: expected at least 1',
      });

      const [untouched] = applyDeclaredProfileAttribution([baseViolation], BP_PROFILE_URL, bpStructureDef());

      expect(untouched).toBe(baseViolation);
      expect(untouched.aspect).toBe('structural');
    });

    it('relabels slice-scoped minimums regardless of the base cardinality', () => {
      const sliceViolation = minIssue({
        path: 'Observation.component[0].code',
        details: { sliceName: 'systolic', expectedMin: 1, actualCount: 0 },
      });

      const [attributed] = applyDeclaredProfileAttribution([sliceViolation], BP_PROFILE_URL, bpStructureDef());

      expect(attributed.aspect).toBe('profile');
      expect(attributed.details).toMatchObject({ profileSource: 'declared', sliceName: 'systolic' });
    });

    it('leaves unknown paths, foreign-profile issues, and other aspects untouched', () => {
      const unknownPath = minIssue({ path: 'Observation.unmapped' });
      const foreignProfile = minIssue({ profile: 'https://example.org/StructureDefinition/other' });
      const terminology = minIssue({ aspect: 'terminology', code: 'terminology-code-invalid' });

      const attributed = applyDeclaredProfileAttribution(
        [unknownPath, foreignProfile, terminology],
        BP_PROFILE_URL,
        bpStructureDef(),
      );

      expect(attributed[0]).toBe(unknownPath);
      expect(attributed[1]).toBe(foreignProfile);
      expect(attributed[2]).toBe(terminology);
    });

    it('stays conservative when the snapshot carries no base cardinality metadata', () => {
      const noBaseMetadata: StructureDefinition = {
        ...bpStructureDef(),
        snapshot: { element: [{ path: 'Observation' }, { path: 'Observation.category', min: 1 }] },
      };

      const [untouched] = applyDeclaredProfileAttribution([minIssue()], BP_PROFILE_URL, noBaseMetadata);

      expect(untouched.aspect).toBe('structural');
    });
  });

  describe('applyDeclaredProfileAttributionToAspectResults', () => {
    function aspectResult(aspect: string, issues: ValidationIssue[]): AspectResult {
      return { aspect, issues, evidenceIssues: [...issues], validationTime: 1, isValid: false };
    }

    it('relabels the structural bucket in place without appending a signpost', () => {
      const structural = aspectResult('structural', [minIssue()]);
      const profile = aspectResult('profile', []);

      applyDeclaredProfileAttributionToAspectResults([structural, profile], BP_PROFILE_URL, bpStructureDef());

      expect(structural.issues[0].aspect).toBe('profile');
      expect(structural.issues[0].details).toMatchObject({ profileSource: 'declared' });
      expect(structural.evidenceIssues?.[0].aspect).toBe('profile');
      // No explanation issue is added — the user declared the profile.
      expect(profile.issues).toHaveLength(0);
      expect(profile.evidenceIssues).toHaveLength(0);
    });
  });
});

describe("declared-profile-attribution-pipeline", () => {
  const BP_PROFILE_URL = 'http://hl7.org/fhir/StructureDefinition/bp';

  function bpProfile(): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url: BP_PROFILE_URL,
      name: 'Bp',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Observation',
      snapshot: {
        element: [
          { path: 'Observation' },
          { path: 'Observation.status', min: 1, max: '1', base: { path: 'Observation.status', min: 1, max: '1' } },
          { path: 'Observation.category', min: 1, max: '*', base: { path: 'Observation.category', min: 0, max: '*' } },
        ],
      },
    };
  }

  function structuralMinIssue(path: string): ValidationIssue {
    return {
      aspect: 'structural',
      severity: 'error',
      code: 'structural-cardinality-min',
      message: `${path} has too few values: expected at least 1`,
      path,
      timestamp: new Date(),
    };
  }

  function pipelineContext(): RecordsSingleResourceValidationContext {
    const sdLoader = {
      loadProfile: vi.fn(async (url: string) => (url === BP_PROFILE_URL ? bpProfile() : null)),
      setProfileResolutionContext: vi.fn(),
      getAvailableProfiles: () => [BP_PROFILE_URL],
    } as unknown as StructureDefinitionLoader;
    return {
      sdLoader,
      profileCache: undefined as never,
      snapshotGenerator: {} as never,
      structuralExecutor: {
        validate: vi.fn(async () => [
          structuralMinIssue('Observation.category'),
          structuralMinIssue('Observation.status'),
        ]),
      } as never,
      profileExecutor: { validate: vi.fn(async () => []) } as never,
      terminologyExecutor: { validate: vi.fn(async () => []) } as never,
      invariantExecutor: { validate: vi.fn(async () => []) } as never,
      customRuleExecutor: { validate: vi.fn(async () => []) } as never,
      metadataExecutor: { validate: vi.fn(async () => []) } as never,
      referenceExecutor: { validate: vi.fn(async () => []) } as never,
      bestPracticeValidator: { validate: vi.fn(() => []) } as never,
      terminologyResourceValidator: { validate: vi.fn(() => []) } as never,
      strictMode: false,
      validateBundleEntriesIfNeeded: vi.fn(async () => []),
      validateContainedResourcesIfNeeded: vi.fn(async () => []),
      validateParametersResourcesIfNeeded: vi.fn(async () => []),
      validateAgainstProfile: vi.fn(async () => []),
    };
  }

  describe('declared profile attribution (single-resource pipeline)', () => {
    it('re-homes the profile-imposed minimum but keeps the base-spec violation structural', async () => {
      const issues = await executeRecordsResourceValidation(
        {
          resource: {
            resourceType: 'Observation',
            meta: { profile: [BP_PROFILE_URL] },
            code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] },
          },
          fhirVersion: 'R4',
        },
        pipelineContext(),
        Date.now(),
      );

      const categoryMinimum = issues.find(issue => issue.path === 'Observation.category');
      expect(categoryMinimum).toMatchObject({
        aspect: 'profile',
        severity: 'error',
        code: 'structural-cardinality-min',
        profile: BP_PROFILE_URL,
        details: expect.objectContaining({
          profileSource: 'declared',
          declaredProfileUrl: BP_PROFILE_URL,
        }),
      });

      const statusMinimum = issues.find(issue => issue.path === 'Observation.status');
      expect(statusMinimum).toMatchObject({
        aspect: 'structural',
        code: 'structural-cardinality-min',
      });
      expect(statusMinimum?.details ?? {}).not.toMatchObject({ profileSource: 'declared' });

      // The user declared the profile — no code-inference signpost fires.
      expect(issues.filter(issue => issue.code === CODE_INFERRED_SIGNPOST_CODE)).toHaveLength(0);
    });
  });
});

describe("declared-profile-content-reference", () => {
  // IG-publisher profile snapshots reference recursive content with the
  // absolute form "<sd-url>#Type.path" (the base spec uses local "#Type.path").
  // The expansion must resolve both, or nested content loses its element types
  // and primitive lints silently stop firing under declared profiles.
  const CONTENT_REF =
    'http://hl7.org/fhir/StructureDefinition/QuestionnaireResponse#QuestionnaireResponse.item';

  const sdcLikeProfile: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: 'http://example.org/fhir/StructureDefinition/sdc-like-questionnaireresponse',
    name: 'SdcLikeQuestionnaireResponse',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'QuestionnaireResponse',
    derivation: 'constraint',
    snapshot: {
      element: [
        element('QuestionnaireResponse', 0, '*'),
        element('QuestionnaireResponse.status', 1, '1', 'code'),
        element('QuestionnaireResponse.item', 0, '*', 'BackboneElement'),
        element('QuestionnaireResponse.item.linkId', 1, '1', 'string'),
        element('QuestionnaireResponse.item.text', 0, '1', 'string'),
        element('QuestionnaireResponse.item.answer', 0, '*', 'BackboneElement'),
        choiceElement('QuestionnaireResponse.item.answer.value[x]', ['boolean', 'decimal', 'string', 'Quantity']),
        contentReferenceElement('QuestionnaireResponse.item.answer.item'),
        contentReferenceElement('QuestionnaireResponse.item.item'),
      ],
    },
  };

  function element(path: string, min: number, max: string, type?: string): ElementDefinition {
    return { id: path, path, min, max, ...(type ? { type: [{ code: type }] } : {}) };
  }

  function choiceElement(path: string, types: string[]): ElementDefinition {
    return { id: path, path, min: 0, max: '1', type: types.map(code => ({ code })) };
  }

  function contentReferenceElement(path: string): ElementDefinition {
    return { id: path, path, min: 0, max: '*', contentReference: CONTENT_REF };
  }

  const mockSdLoader = {
    loadProfile: async () => sdcLikeProfile,
    getBaseResourceType: () => undefined,
  } as unknown as StructureDefinitionLoader;

  function questionnaireResponse(nestedAnswer: Record<string, unknown>) {
    return {
      resourceType: 'QuestionnaireResponse',
      status: 'completed',
      item: [{
        linkId: 'group',
        item: [{
          linkId: 'nested',
          answer: [nestedAnswer],
        }],
      }],
    };
  }

  async function validateAgainstProfile(resource: Record<string, unknown>) {
    const executor = new StructuralExecutor(mockSdLoader);
    return executor.validate(resource, {
      resource,
      resourceType: 'QuestionnaireResponse',
      profileUrl: sdcLikeProfile.url,
      structureDef: sdcLikeProfile,
      fhirVersion: 'R4',
      getValueAtPath,
    });
  }

  describe('declared-profile walk with absolute contentReference form', () => {
    it('flags an extreme decimal in a nested item.item.answer', async () => {
      const resource = questionnaireResponse({ valueDecimal: 1e300 });

      const issues = await validateAgainstProfile(resource);

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'decimal-value-out-of-range',
        path: 'QuestionnaireResponse.item[0].item[0].answer[0].valueDecimal',
      }));
    });

    it('flags whitespace padding on a nested item.item.answer string', async () => {
      const resource = questionnaireResponse({ valueString: ' padded answer ' });

      const issues = await validateAgainstProfile(resource);

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'string-whitespace-padding',
        path: 'QuestionnaireResponse.item[0].item[0].answer[0].valueString',
      }));
    });
  });
});

describe("declared-profile-narrative-merge", () => {
  const FIRST_PROFILE = 'https://example.org/StructureDefinition/PatientA';
  const SECOND_PROFILE = 'https://example.org/StructureDefinition/PatientB';
  const MESSAGE = 'A resource should have narrative for robust management';

  function narrative(id: string, changed: Partial<ValidationIssue> = {}): ValidationIssue {
    return {
      id, aspect: 'profile', code: 'dom-6', severity: 'information', message: MESSAGE,
      path: 'Patient.text', resourceType: 'Patient', profile: FIRST_PROFILE, ruleId: 'dom-6',
      details: { expression: 'text.exists()', source: FIRST_PROFILE, constraintKey: 'dom-6', originalSeverity: 'warning' },
      ...changed,
    };
  }

  function result(issues: ValidationIssue[], evidence = issues): MultiAspectValidateResult {
    const isValid = issues.every(issue => !['error', 'fatal'].includes(issue.severity));
    return { isValid, aspects: [{ aspect: 'profile', issues, evidenceIssues: evidence, validationTime: 1, isValid }] };
  }

  async function mergeTwo(primary: MultiAspectValidateResult, secondary: MultiAspectValidateResult) {
    const resource = { resourceType: 'Patient', id: 'declared-narrative', meta: { profile: [FIRST_PROFILE, SECOND_PROFILE] } };
    const before = JSON.stringify({ resource, primary, secondary });
    const validateOne = vi.fn<ValidateOneFn>().mockImplementation(async (_resource, profile) => {
      if (profile === FIRST_PROFILE) return primary;
      if (profile === SECOND_PROFILE) return secondary;
      throw new Error(`Unexpected declared profile ${profile}`);
    });
    const merged = await validateDeclaredProfiles(validateOne, undefined, resource, FIRST_PROFILE, 'R4', 0);
    expect(validateOne.mock.calls.map(call => call[1])).toEqual([FIRST_PROFILE, SECOND_PROFILE]);
    expect(validateOne).toHaveBeenNthCalledWith(1, resource, FIRST_PROFILE, 'R4', 0);
    expect(validateOne).toHaveBeenNthCalledWith(2, resource, SECOND_PROFILE, 'R4', 0, undefined, undefined, undefined, true);
    expect(JSON.stringify({ resource, primary, secondary })).toBe(before);
    expect(merged.aspects).toHaveLength(1);
    expect(merged.aspects[0].aspect).toBe('profile');
    return merged;
  }

  function expectSameOccurrences(actual: ValidationIssue[] | undefined, expected: ValidationIssue[]) {
    expect(actual).toEqual(expected);
    for (const [index, issue] of expected.entries()) {
      expect(actual![index]).toBe(issue);
      expect(actual![index].id).toBe(issue.id);
      expect(actual![index].details).toBe(issue.details);
    }
  }

  describe('declared profile narrative merge through the actual caller', () => {
    it('retains same-aspect custom findings with different expression, source and profile in final and evidence arrays', async () => {
      const first = narrative('first-custom');
      const second = narrative('second-custom', {
        profile: SECOND_PROFILE,
        details: { expression: 'text.`div`.exists()', source: SECOND_PROFILE, constraintKey: 'dom-6', originalSeverity: 'warning' },
      });
      const merged = await mergeTwo(result([first]), result([second]));
      expectSameOccurrences(merged.aspects[0].issues, [first, second]);
      expectSameOccurrences(merged.aspects[0].evidenceIssues, [first, second]);
    });

    it.each([
      ['expression', { details: { expression: 'text.`div`.exists()', source: FIRST_PROFILE, constraintKey: 'dom-6', originalSeverity: 'warning' } }],
      ['source', { details: { expression: 'text.exists()', source: SECOND_PROFILE, constraintKey: 'dom-6', originalSeverity: 'warning' } }],
      ['profile', { profile: SECOND_PROFILE }],
      ['advisory severity', { severity: 'warning' }],
      ['hard error', { severity: 'error', details: { expression: 'text.exists()', source: FIRST_PROFILE, constraintKey: 'dom-6', originalSeverity: 'warning', escalated: true } }],
      ['rule identity', { ruleId: 'custom-dom-6' }],
      ['occurrence', { path: 'Bundle.entry[1].resource/Patient.text' }],
    ] satisfies Array<[string, Partial<ValidationIssue>]>)(
      'preserves a distinct %s in both arrays', async (_label, changed) => {
        const first = narrative('first');
        const second = narrative('second', changed);
        const merged = await mergeTwo(result([first]), result([second]));
        expectSameOccurrences(merged.aspects[0].issues, [first, second]);
        expectSameOccurrences(merged.aspects[0].evidenceIssues, [first, second]);
        expect(merged.isValid).toBe(!('severity' in changed && changed.severity === 'error'));
      },
    );

    it('deduplicates an exact semantic repeat while preserving the first identity and every raw input', async () => {
      const first = narrative('first');
      const second = { ...first, id: 'second', timestamp: '2026-10-03T00:00:00.000Z' };
      const merged = await mergeTwo(result([first]), result([second]));
      expectSameOccurrences(merged.aspects[0].issues, [first]);
      expectSameOccurrences(merged.aspects[0].evidenceIssues, [first]);
    });

    it('keeps the information/info alias repeat contract', async () => {
      const first = narrative('first');
      const second = { ...first, id: 'second', severity: 'info' as const };
      const merged = await mergeTwo(result([first]), result([second]));
      expectSameOccurrences(merged.aspects[0].issues, [first]);
      expectSameOccurrences(merged.aspects[0].evidenceIssues, [first]);
    });

    it('preserves two indexed occurrences with the same narrative identity', async () => {
      const first = narrative('first', { path: 'Bundle.entry[0].resource/Patient.text' });
      const second = narrative('second', { path: 'Bundle.entry[1].resource/Patient.text' });
      const merged = await mergeTwo(result([first]), result([second]));
      expectSameOccurrences(merged.aspects[0].issues, [first, second]);
      expectSameOccurrences(merged.aspects[0].evidenceIssues, [first, second]);
    });

    it('preserves ordinary non-dom-6 strictest-severity merging independently in final and evidence arrays', async () => {
      const first = narrative('ordinary-first', { code: 'profile-constraint-violation', severity: 'warning' });
      const second = narrative('ordinary-second', { code: 'profile-constraint-violation', severity: 'error', profile: SECOND_PROFILE, details: { expression: 'custom', source: SECOND_PROFILE } });
      const firstEvidence = { ...first, id: 'evidence-first', severity: 'information' as const };
      const secondEvidence = { ...second, id: 'evidence-second', severity: 'warning' as const };
      const merged = await mergeTwo(result([first], [firstEvidence]), result([second], [secondEvidence]));
      expectSameOccurrences(merged.aspects[0].issues, [second]);
      expectSameOccurrences(merged.aspects[0].evidenceIssues, [secondEvidence]);
      expect(merged.isValid).toBe(false);
    });

    it('stops before a secondary declared profile without mutating the primary or resource', async () => {
      const resource = { resourceType: 'Patient', meta: { profile: [FIRST_PROFILE, SECOND_PROFILE] } };
      const primary = result([narrative('primary')]);
      const before = JSON.stringify({ resource, primary });
      const validateOne = vi.fn<ValidateOneFn>().mockResolvedValue(primary);
      const shouldStop = vi.fn(() => true);
      await expect(validateDeclaredProfiles(validateOne, shouldStop, resource, FIRST_PROFILE, 'R4', 0))
        .rejects.toBeInstanceOf(BatchValidationAbortedError);
      expect(validateOne).toHaveBeenCalledTimes(1);
      expect(validateOne).toHaveBeenCalledWith(resource, FIRST_PROFILE, 'R4', 0);
      expect(shouldStop).toHaveBeenCalledTimes(1);
      expect(JSON.stringify({ resource, primary })).toBe(before);
    });

    it('returns the unchanged primary result for repeated identical profile claims', async () => {
      const resource = { resourceType: 'Patient', meta: { profile: [FIRST_PROFILE, FIRST_PROFILE] } };
      const primary = result([narrative('primary')]);
      const before = JSON.stringify({ resource, primary });
      const validateOne = vi.fn<ValidateOneFn>().mockResolvedValue(primary);
      expect(await validateDeclaredProfiles(validateOne, undefined, resource, FIRST_PROFILE, 'R4', 0)).toBe(primary);
      expect(validateOne).toHaveBeenCalledTimes(1);
      expect(JSON.stringify({ resource, primary })).toBe(before);
    });
  });
});

describe("package-catalog-preparation", () => {
  describe('verified local definition basis', () => {
    it('reads usable metadata once and checks it again before returning', async () => {
      const read = vi.fn(async () => ({ version: '1' }));
      const cleanup = vi.fn();
      await withPackageCatalogPreparation(async () => {
        onPreparedPackageBasisClosed(cleanup);
        expect(currentPreparedPackageBasis()).toBeDefined();
        expect(await preparedPackageCatalog('definition', read)).toEqual({ version: '1' });
        await preparedPackageCatalog('definition', read);
        expect(read).toHaveBeenCalledTimes(1);
      });
      expect(read).toHaveBeenCalledTimes(2);
      expect(currentPreparedPackageBasis()).toBeUndefined();
      expect(cleanup).toHaveBeenCalledTimes(1);
    });

    it('preserves transient unknowns and errors without a hidden retry', async () => {
      const read = vi.fn<() => Promise<string | null>>().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('unavailable'))
        .mockResolvedValue('ready');
      await withPackageCatalogPreparation(async () => {
        expect(await preparedPackageCatalog('definition', read)).toBeNull();
        await expect(preparedPackageCatalog('definition', read)).rejects.toThrow('unavailable');
        expect(await preparedPackageCatalog('definition', read)).toBe('ready');
        await preparedPackageCatalog('definition', read);
        expect(read).toHaveBeenCalledTimes(3);
      });
      expect(read).toHaveBeenCalledTimes(4);
    });

    it('rejects changed content, availability, owner and invalidation epochs', async () => {
      const read = vi.fn().mockResolvedValueOnce('first').mockResolvedValue('second');
      await expect(withPackageCatalogPreparation(() => preparedPackageCatalog('definition', read)))
        .rejects.toBeInstanceOf(PreparedProfileBasisChangedError);
      await expect(withPackageCatalogPreparation(async () => {
        await preparedPackageCatalog('definition', async () => 'first');
        clearPreparedPackageDefinitions();
      })).rejects.toBeInstanceOf(PreparedProfileBasisChangedError);
      const owner = {};
      let current = owner;
      await expect(withPackageCatalogPreparation(async () => {
        await preparedPackageCatalog('definition', async () => 'first', { scope: owner, currentScope: () => current });
        current = {};
      })).rejects.toBeInstanceOf(PreparedProfileBasisChangedError);
    });

    it('separates concurrent scopes, owners, and caller copies', async () => {
      const read = vi.fn(async () => ({ value: 1 }));
      await Promise.all([1, 2].map(() => withPackageCatalogPreparation(async () => {
        const first = await preparedPackageCatalog('same', read, { scope: {}, copy: value => ({ ...value }) });
        first.value = 9;
        const owner = {};
        const value = await preparedPackageCatalog('same', read, { scope: owner, copy: value => ({ ...value }) });
        value.value = 7;
        expect((await preparedPackageCatalog('same', read, { scope: owner, copy: value => ({ ...value }) })).value).toBe(1);
      })));
      expect(read).toHaveBeenCalledTimes(8);
    });

    it('aborts during verification and releases the scope while a local read drains', async () => {
      const controller = new AbortController();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<string>();
      let calls = 0;
      const task = withPackageCatalogPreparation(() => preparedPackageCatalog('definition', async () => {
        if (++calls === 1) return 'first';
        entered.resolve();
        return release.promise;
      }), controller.signal);
      await entered.promise;
      controller.abort(new Error('stopped'));
      await expect(task).rejects.toThrow('stopped');
      release.resolve('first');
      await withPackageCatalogPreparation(() => preparedPackageCatalog('definition', async () => 'new'));
    });

    it('encodes each prepared entry only once when computing byte size and default fingerprint', async () => {
      const toJsonSpy = vi.fn(() => ({ version: '1' }));
      const entry = { toJSON: toJsonSpy };
      await withPackageCatalogPreparation(async () => {
        await preparedPackageCatalog('single-encode', async () => entry);
        // 1 during admit/encode + 1 during end-of-preparation verify (not 2 during admit).
        expect(toJsonSpy).toHaveBeenCalledTimes(1);
      });
      expect(toJsonSpy).toHaveBeenCalledTimes(2);
    });

    it('distinguishes intentional package installation from external basis changes and bypasses stale entries inside withoutPackageCatalogPreparation', async () => {
      let entries = [] as string[];
      const readDir = vi.fn(async () => [...entries]);

      await expect(withPackageCatalogPreparation(async () => {
        expect(await preparedPackageCatalog('directory:/cache', readDir)).toEqual([]);
        entries = ['hl7.fhir.uv.phd#2.0.0'];
        notifyPreparedPackageInstalled();
        // Fresh read inside withoutPackageCatalogPreparation sees the newly installed package.
        expect(await withoutPackageCatalogPreparation(() => preparedPackageCatalog('directory:/cache', readDir)))
          .toEqual(['hl7.fhir.uv.phd#2.0.0']);
      })).rejects.toMatchObject({ name: 'PreparedProfileBasisChangedError', reason: 'package-installed' });

      const externalRead = vi.fn().mockResolvedValueOnce('before').mockResolvedValue('after');
      await expect(withPackageCatalogPreparation(() => preparedPackageCatalog('definition', externalRead)))
        .rejects.toMatchObject({ name: 'PreparedProfileBasisChangedError', reason: 'source-changed' });
    });

    it('retries withOptionalPackageCatalogPreparation on package-installed but never on external source-changed', async () => {
      const resource = {
        resourceType: 'Observation',
        meta: { profile: ['http://hl7.org/fhir/uv/phd/StructureDefinition/PhdNumericObservation|2.0.0'] },
      };
      let installed = false;
      let attempts = 0;
      const readDir = vi.fn(async () => (installed ? ['hl7.fhir.uv.phd#2.0.0'] : []));

      const result = await withOptionalPackageCatalogPreparation([resource], {}, async () => {
        attempts += 1;
        const dirs = await preparedPackageCatalog('directory:/cache', readDir);
        if (dirs.length === 0) {
          installed = true;
          notifyPreparedPackageInstalled();
          return 'stale-result';
        }
        return `verified:${dirs[0]}`;
      });

      expect(result).toBe('verified:hl7.fhir.uv.phd#2.0.0');
      expect(attempts).toBe(2);
      // Attempt 1 read once (0 dirs), skipped verify on package-installed; Attempt 2 read + verified (2 reads) = 3 total.
      expect(readDir).toHaveBeenCalledTimes(3);

      // External basis changes must still reject without silent retry.
      const externalRead = vi.fn().mockResolvedValueOnce('v1').mockResolvedValue('v2');
      await expect(withOptionalPackageCatalogPreparation([resource], {}, async () => {
        await preparedPackageCatalog('external-profile', externalRead);
        return 'should-not-escape';
      })).rejects.toMatchObject({ name: 'PreparedProfileBasisChangedError', reason: 'source-changed' });

      // Repeated package-installed notifications are bounded and reject instead of looping forever.
      let loopAttempts = 0;
      await expect(withOptionalPackageCatalogPreparation([resource], {}, async () => {
        loopAttempts += 1;
        notifyPreparedPackageInstalled();
        return 'never-stable';
      })).rejects.toMatchObject({ name: 'PreparedProfileBasisChangedError', reason: 'package-installed' });
      expect(loopAttempts).toBe(5);
    });
  });
});

describe("package-profile-read-authority", () => {
  const roots: string[] = [];
  const canonical = 'https://read-authority.test/StructureDefinition/Target';
  const parentUrl = 'https://read-authority.test/StructureDefinition/Parent';
  const modes = ['replace', 'symlink', 'overwrite', 'directory'] as const;
  type Mode = typeof modes[number];
  const definition = (url = canonical, min = 1): StructureDefinition => ({ resourceType: 'StructureDefinition',
    url, version: '7.0.0', fhirVersion: '4.0.1', name: 'ReadAuthorityPatient', type: 'Patient', kind: 'resource',
    status: 'active', abstract: false, snapshot: { element: [
      { id: 'Patient', path: 'Patient', min: 0, max: '*' },
      { id: 'Patient.id', path: 'Patient.id', min: 0, max: '1', type: [{ code: 'id' }] },
      { id: 'Patient.active', path: 'Patient.active', min, max: '1', type: [{ code: 'boolean' }] },
    ] } });
  const indexBody = (filename = 'A.json') => JSON.stringify({ files: [{ resourceType: 'StructureDefinition',
    url: canonical, version: '7.0.0', filename }] });
  afterEach(async () => {
    vi.restoreAllMocks(); setProfileSource({}); clearCanonicalPinCaches();
    await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
  });
  async function fixture(indexed = true) {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'records-physical-read-'))); roots.push(root);
    const folder = join(root, 'example.targets#1.0.0', 'package'); const foreign = join(root, 'foreign');
    await fs.mkdir(folder, { recursive: true }); await fs.mkdir(foreign);
    await fs.writeFile(join(folder, 'package.json'), JSON.stringify({ name: 'example.targets', version: '1.0.0', fhirVersions: ['4.0.1'] }));
    const priorTime = new Date(Date.now() - 2_000);
    await fs.writeFile(join(folder, 'A.json'), JSON.stringify(definition()));
    await fs.utimes(join(folder, 'A.json'), priorTime, priorTime);
    await fs.writeFile(join(foreign, 'A.json'), JSON.stringify(definition(canonical, 0)));
    if (indexed) await fs.writeFile(join(folder, '.index.json'), indexBody());
    return { root, folder, foreign, file: join(folder, 'A.json') };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  async function change(f: Fixture, mode: Mode) {
    if (mode === 'overwrite') await fs.writeFile(f.file, JSON.stringify(definition(canonical, 0)));
    else if (mode === 'directory') { await fs.rename(f.folder, join(f.root, 'previous')); await fs.symlink(f.foreign, f.folder, 'dir'); }
    else if (mode === 'symlink') { await fs.rm(f.file); await fs.symlink(join(f.foreign, 'A.json'), f.file); }
    else await fs.rename(join(f.foreign, 'A.json'), f.file);
  }
  function afterStat(file: string, mutation: () => Promise<void>) {
    const stat = fs.stat; let triggered = false;
    vi.spyOn(fs, 'stat').mockImplementation(async (...args) => {
      const result = await stat(...args);
      if (!triggered && String(args[0]) === file) { triggered = true; await mutation(); }
      return result;
    });
    return () => triggered;
  }
  function beforeBytes(file: string, mutation: () => Promise<void>) {
    let triggered = false;
    const mutate = async () => { if (!triggered) { triggered = true; await mutation(); } };
    const readFile = fs.readFile.bind(fs);
    vi.spyOn(fs, 'readFile').mockImplementation(async (name: never, ...rest: never[]) => {
      if (String(name) === file) await mutate(); return readFile(name, ...rest);
    });
    const open = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (name: never, flags: never, ...rest: never[]) => {
      const handle = await open(name, flags, ...rest);
      if (String(name) === file) {
        const read = handle.read.bind(handle);
        vi.spyOn(handle, 'read').mockImplementation(async (...args: never[]) => { await mutate(); return read(...args); });
      }
      return handle;
    });
    return () => triggered;
  }
  const activeMin = (profile: StructureDefinition) => profile.snapshot?.element.find(element => element.path === 'Patient.active')?.min;

  describe('physical package profile and index authority', () => {
    it.each([0, 1])('keeps stable actual definition and hash for active min=%s', async min => {
      const f = await fixture(); const bytes = JSON.stringify(definition(canonical, min)); await fs.writeFile(f.file, bytes);
      expect(await readProfileFileResult(f.folder, 'A.json')).toEqual({ status: 'read', profile: definition(canonical, min),
        sha256: createHash('sha256').update(bytes).digest('hex') });
    });
    it('reuses only a verified profile while keeping returned definitions independent', async () => {
      const f = await fixture();
      const first = await readProfileFileResult(f.folder, 'A.json');
      expect(first.status).toBe('read');
      if (first.status !== 'read') return;
      first.profile.snapshot!.element[2].min = 0;
      const second = await readProfileFileResult(f.folder, 'A.json');
      expect(second).toMatchObject({ status: 'read', profile: definition() });
      await fs.writeFile(f.file, JSON.stringify(definition(canonical, 0)));
      expect(await readProfileFileResult(f.folder, 'A.json')).toMatchObject({ status: 'read', profile: definition(canonical, 0) });
    });
    it('refuses replacement between stat and open even with a prior verified profile', async () => {
      const f = await fixture();
      expect((await readProfileFileResult(f.folder, 'A.json')).status).toBe('read');
      const triggered = afterStat(f.file, () => change(f, 'replace'));
      expect(await readProfileFileResult(f.folder, 'A.json')).toMatchObject({ status: 'unavailable', cause: 'source-changed' });
      expect(triggered()).toBe(true);
    });
    it.each(modes)('refuses %s between stat and physical open', async mode => {
      const f = await fixture(); const triggered = afterStat(f.file, () => change(f, mode));
      expect(await readProfileFileResult(f.folder, 'A.json')).toMatchObject({ status: 'unavailable', cause: 'source-changed' });
      expect(triggered()).toBe(true);
    });
    it.each([...modes, 'growth'] as const)('refuses %s while reading checked bytes', async mode => {
      const f = await fixture(); const triggered = beforeBytes(f.file, () => mode === 'growth'
        ? fs.truncate(f.file, 32 * 1024 * 1024 + 1) : change(f, mode));
      expect(await readProfileFileResult(f.folder, 'A.json')).toMatchObject({ status: 'unavailable' });
      expect(triggered()).toBe(true);
    });
    it('accepts a stable inner leaf symlink and a stable package alias', async () => {
      const f = await fixture(); await fs.rename(f.file, join(f.folder, 'original.json'));
      await fs.symlink(join(f.folder, 'original.json'), f.file); const alias = join(f.root, 'alias'); await fs.symlink(f.folder, alias, 'dir');
      expect(await readProfileFileResult(alias, 'A.json')).toMatchObject({ status: 'read', profile: definition() });
    });
    it('keeps a foreign leaf unavailable instead of rebasing its package boundary', async () => {
      const f = await fixture(); await fs.rm(f.file); await fs.symlink(join(f.foreign, 'A.json'), f.file);
      expect(await readProfileFileResult(f.folder, 'A.json')).toEqual({ status: 'unavailable', cause: 'unsafe-file' });
    });
    it.each(['missing', 'malformed', 'identity'] as const)('keeps %s source unavailable', async mode => {
      const f = await fixture(); if (mode === 'missing') await fs.rm(f.file);
      else await fs.writeFile(f.file, mode === 'malformed' ? '{broken' : JSON.stringify({ resourceType: 'StructureDefinition', version: 7 }));
      expect(await readProfileFileResult(f.folder, 'A.json')).toMatchObject({ status: 'unavailable' });
    });
    it('retains the 32 MiB profile and 8 MiB index limits', async () => {
      const f = await fixture(); await fs.truncate(f.file, 32 * 1024 * 1024 + 1);
      expect(await readProfileFileResult(f.folder, 'A.json')).toEqual({ status: 'unavailable', cause: 'resource-too-large' });
      await fs.truncate(join(f.folder, '.index.json'), 8 * 1024 * 1024 + 1);
      expect(await readPackageReference(f.folder, canonical, 'R4')).toEqual({ status: 'unavailable', cause: 'index-unreadable' });
    });
    it.each([false, true].flatMap(indexed => modes.map(mode => ({ indexed, mode }))))('keeps $mode as U in actual references (indexed=$indexed)', async ({ indexed, mode }) => {
      const f = await fixture(indexed); const triggered = afterStat(f.file, () => change(f, mode));
      expect(await readPackageReference(f.folder, canonical, 'R4')).toMatchObject({ status: 'unavailable', cause: 'source-changed' });
      expect(triggered()).toBe(true);
    });
    it('refuses an index replaced after its own stat rather than selecting its different profile', async () => {
      const f = await fixture(); await fs.writeFile(join(f.folder, 'B.json'), JSON.stringify(definition(canonical, 0)));
      const replacement = join(f.foreign, '.index.json'); await fs.writeFile(replacement, indexBody('B.json'));
      const triggered = afterStat(join(f.folder, '.index.json'), () => fs.rename(replacement, join(f.folder, '.index.json')));
      expect(await readPackageReference(f.folder, canonical, 'R4')).toEqual({ status: 'unavailable', cause: 'source-changed' });
      expect(triggered()).toBe(true);
    });
    it('refuses a foreign index leaf while real absent indexes still use the actual fallback', async () => {
      const f = await fixture(); const index = join(f.folder, '.index.json'); const foreign = join(f.foreign, '.index.json');
      await fs.writeFile(foreign, indexBody()); await fs.rm(index); await fs.symlink(foreign, index);
      expect(await readPackageReference(f.folder, canonical, 'R4')).toEqual({ status: 'unavailable', cause: 'unsafe-file' });
      await fs.rm(index); const result = await readPackageReference(f.folder, canonical, 'R4');
      expect(result.status).toBe('found'); if (result.status === 'found') expect(activeMin(result.profile)).toBe(1);
    });
    it.each(['found', 'absent'] as const)('rechecks an unindexed catalog after a %s lookup', async status => {
      const f = await fixture(false);
      const requested = status === 'found' ? canonical : `${canonical}-other`;
      await expect(withPackageCatalogPreparation(async () => {
        expect(await readPackageReference(f.folder, requested, 'R4')).toMatchObject({ status });
        await fs.writeFile(join(f.folder, 'New.json'), JSON.stringify({ ...definition(requested), version: '8.0.0' }));
      })).rejects.toBeInstanceOf(PreparedProfileBasisChangedError);
    });
  });

  async function publicFixture(indexed: boolean) {
    const f = await fixture(indexed);
    const core = join(f.root, 'hl7.fhir.r4.core#4.0.1', 'package'); const owner = join(f.root, 'example.owner#1.0.0', 'package');
    await fs.mkdir(core, { recursive: true }); await fs.mkdir(owner, { recursive: true });
    await fs.writeFile(join(core, 'package.json'), JSON.stringify({ name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'] }));
    await fs.writeFile(join(core, 'StructureDefinition-Patient.json'), JSON.stringify({ ...definition('http://hl7.org/fhir/StructureDefinition/Patient', 0), version: '4.0.1' }));
    await fs.writeFile(join(owner, 'package.json'), JSON.stringify({ name: 'example.owner', version: '1.0.0', fhirVersions: ['4.0.1'], dependencies: { 'example.targets': '1.0.0' } }));
    await fs.writeFile(join(owner, 'Parent.json'), JSON.stringify({ ...definition(parentUrl), baseDefinition: canonical,
      snapshot: undefined, differential: { element: [{ id: 'Patient', path: 'Patient' }] } }));
    const validator = new RecordsValidator({ packageCachePath: f.root, bundledProfilesPath: f.root, autoDownload: false,
      prewarmProfileSource: false, enableCaching: false, terminologyPackageDirectories: [] }); await validator.waitForInitialization();
    return { ...f, validator };
  }
  describe('public physical profile-read P/N/U', () => {
    it.each(['single', 'multi'].flatMap(api => [false, true].map(indexed => ({ api, indexed }))))('$api indexed=$indexed retains U plus independent N and reads a changed source freshly', async ({ api, indexed }) => {
      const f = await publicFixture(indexed); const settings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4); settings.terminologyServers = []; settings.advisorRules = [];
      const resource = { resourceType: 'Patient', id: 'invalid id' }; const before = structuredClone(resource);
      const run = async () => api === 'single' ? f.validator.validate(resource, `${parentUrl}|7.0.0`, 'R4', settings)
        : (await f.validator.validateAspects(resource, { aspects: ['structural', 'profile'], profileUrl: `${parentUrl}|7.0.0`, settings, fhirVersion: 'R4' })).aspects.flatMap(aspect => aspect.issues);
      expect((await run()).some(issue => issue.code === 'structural-cardinality-min' && issue.path === 'Patient.active')).toBe(true);
      const triggered = afterStat(f.file, () => change(f, 'overwrite')); const unknown = await run(); expect(triggered()).toBe(true);
      expect(unknown.some(issue => issue.details?.validationComplete === false)).toBe(true);
      expect(unknown.some(issue => issue.code === 'structural-invalid-id' && issue.severity === 'error')).toBe(true);
      vi.restoreAllMocks(); const fresh = await run();
      expect(fresh.some(issue => issue.details?.validationComplete === false)).toBe(false);
      expect(fresh.some(issue => issue.code === 'structural-cardinality-min' && issue.path === 'Patient.active')).toBe(false);
      expect(fresh.some(issue => issue.code === 'structural-invalid-id')).toBe(true); expect(resource).toEqual(before);
      await fs.writeFile(f.file, JSON.stringify(definition()));
      expect((await run()).some(issue => issue.code === 'structural-cardinality-min' && issue.path === 'Patient.active')).toBe(true);
    });
  });

  describe('observed index disappearance and actual IG callback reads', () => {
    it.each(['leaf', 'directory'] as const)('keeps an already resolved missing index %s unavailable instead of declaring absence', async stage => {
      const f = await fixture(); const index = join(f.folder, '.index.json'); const realpath = fs.realpath; let triggered = false;
      vi.spyOn(fs, 'realpath').mockImplementation(async (...args) => {
        const result = await realpath(...args);
        if (!triggered && String(args[0]) === index) {
          triggered = true;
          if (stage === 'leaf') await fs.rm(index);
          else await fs.rename(f.folder, join(f.root, 'removed'));
        }
        return result;
      });
      expect(await readPackageReference(f.folder, canonical, 'R4')).toMatchObject({ status: 'unavailable', cause: 'source-changed' });
      expect(triggered).toBe(true);
    });
    it.each(modes)('does not publish %s definition bytes through the actual IG callback', async mode => {
      const f = await fixture(false); const triggered = afterStat(f.file, () => change(f, mode));
      const callback = vi.fn(); const available = new Set<string>(); await scanPackageDirectory(f.folder, available, callback);
      expect(triggered()).toBe(true); expect(callback).not.toHaveBeenCalled(); expect(available.has(canonical)).toBe(false);
    });
    it('keeps stable indexless IG callback P/N bytes and its actual canonical identities', async () => {
      const f = await fixture(false); const callback = vi.fn(); const available = new Set<string>();
      await scanPackageDirectory(f.folder, available, callback);
      expect(callback).toHaveBeenCalledWith(definition()); expect(available).toEqual(new Set([canonical, `${canonical}|7.0.0`]));
    });
  });

  it('refuses same-path package owner replacement before an index can be declared absent', async () => {
    const f = await fixture(); const stat = fs.stat; let triggered = false;
    vi.spyOn(fs, 'stat').mockImplementation(async (...args) => {
      const result = await stat(...args);
      if (!triggered && [f.folder, join(f.folder, '.index.json')].includes(String(args[0]))) {
        triggered = true; await fs.rename(f.folder, join(f.root, 'previous-owner')); await fs.mkdir(f.folder);
        await fs.writeFile(f.file, JSON.stringify(definition(canonical, 0)));
      }
      return result;
    });
    expect(await readPackageReference(f.folder, canonical, 'R4')).toMatchObject({ status: 'unavailable', cause: 'source-changed' });
    expect(triggered).toBe(true);
  });

  it.each(['inside', 'foreign'] as const)('does not declare an existing dangling %s index link absent', async target => {
    const f = await fixture(false); const index = join(f.folder, '.index.json');
    await fs.symlink(join(target === 'inside' ? f.folder : f.foreign, 'missing-index.json'), index);
    expect((await fs.lstat(index)).isSymbolicLink()).toBe(true);
    expect(await readPackageReference(f.folder, canonical, 'R4')).toMatchObject({ status: 'unavailable', cause: 'unsafe-file' });
    await fs.rm(index);
    expect(await readPackageReference(f.folder, canonical, 'R4')).toMatchObject({ status: 'found', profile: definition() });
  });
});

describe("profile-loader-resource-type", () => {
  describe('profile resource type compatibility', () => {
    it('falls back to the resource base profile when a declared profile targets another resource type', async () => {
      const patientProfile = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient',
        type: 'Patient',
        snapshot: { element: [{ path: 'Patient' }] },
      };
      const practitionerBase = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/Practitioner',
        type: 'Practitioner',
        kind: 'resource',
        abstract: false,
        snapshot: { element: [{ path: 'Practitioner' }] },
      };
      const sdLoader = {
        loadProfile: vi.fn(async (url: string) => {
          if (url === patientProfile.url) return patientProfile;
          if (url === practitionerBase.url) return practitionerBase;
          return null;
        }),
      };

      const result = await loadProfileOrBase(
        sdLoader as any,
        {} as any,
        patientProfile.url,
        'Practitioner',
        'R4',
      );

      expect(result.structureDef).toBe(practitionerBase);
      expect(result.usedBaseFallback).toBe(true);
      expect(result.incompatibleProfileType).toBe('Patient');
    });

    it('emits one clear mismatch issue instead of profile-driven structural noise', () => {
      const issue = createProfileResourceTypeMismatchIssue(
        'http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient',
        'Practitioner',
        'Patient',
      );

      expect(issue).toMatchObject({
        aspect: 'structural',
        severity: 'error',
        code: 'structural-resource-type-mismatch',
        path: 'meta.profile',
        details: {
          profileResourceType: 'Patient',
          resourceType: 'Practitioner',
        },
      });
      expect(issue.message).toContain('validated against base Practitioner instead');
      expect(issue.id).toBe(createProfileResourceTypeMismatchIssue(
        'http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient',
        'Practitioner',
        'Patient',
      ).id);
    });

    it('suggests near-matching local profiles for unresolved canonicals', () => {
      const unresolved = 'https://www.medizininformatik-initiative.de/fhir/ext/modul-icu/StructureDefinition/mii-pr-icu-bilanz-abnahme-haemofiltration-einzelmesswerte';
      const available = [
        'https://www.medizininformatik-initiative.de/fhir/ext/modul-icu/StructureDefinition/mii-pr-icu-bilanz-ausfuhr-haemofiltration-einzelmesswerte',
        'https://www.medizininformatik-initiative.de/fhir/ext/modul-icu/StructureDefinition/mii-pr-icu-muv-herzfrequenz',
        'http://hl7.org/fhir/StructureDefinition/Observation',
      ];

      expect(suggestProfilesForUnresolvedCanonical(unresolved, available)).toEqual([
        'https://www.medizininformatik-initiative.de/fhir/ext/modul-icu/StructureDefinition/mii-pr-icu-bilanz-ausfuhr-haemofiltration-einzelmesswerte',
      ]);

      const issue = createProfileFallbackIssue(unresolved, 'Observation', {
        getAvailableProfiles: () => available,
      });

      expect(issue.details).toMatchObject({
        profile: unresolved,
        resourceType: 'Observation',
        baseProfile: 'http://hl7.org/fhir/StructureDefinition/Observation',
        validatedAgainstBase: true,
        suggestedProfiles: [
          'https://www.medizininformatik-initiative.de/fhir/ext/modul-icu/StructureDefinition/mii-pr-icu-bilanz-ausfuhr-haemofiltration-einzelmesswerte',
        ],
      });
      expect(issue.id).toBe(createProfileFallbackIssue(unresolved, 'Observation', {
        getAvailableProfiles: () => available,
      }).id);
    });
  });
});

describe("profile-reference-alternatives", () => {
  const sourceUrl = 'https://example.test/StructureDefinition/AlternativeSource';
  const profileUrl = (name: string) => `https://example.test/StructureDefinition/${name}`;
  const roots: string[] = [];
  afterEach(async () => {
    setProfileSource({}); clearCanonicalPinCaches();
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });
  const element = (id: string, extra: Partial<ElementDefinition> = {}): ElementDefinition =>
    ({ id, path: id.replace(/:[^.]+/g, ''), ...extra });
  const definition = (url: string, type: string, elements: ElementDefinition[], differential = false): StructureDefinition => ({
    resourceType: 'StructureDefinition', url, id: url.split('/').pop()!, name: 'AuthorityControl', version: '7.0.0',
    fhirVersion: '4.0.1', type, kind: type === 'Patient' ? 'resource' : 'complex-type', abstract: false,
    status: 'active', derivation: 'constraint',
    ...(differential ? { differential: { element: elements } } : { snapshot: { element: elements } }),
  });
  async function store() {
    const root = await mkdtemp(join(tmpdir(), 'records-alternative-authority-')); roots.push(root);
    const writePackage = async (name: string, version: string, profiles: StructureDefinition[], dependencies = {}) => {
      const folder = join(root, `${name}#${version}`, 'package'); await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'package.json'), JSON.stringify({ name, version, dependencies }));
      await writeFile(join(folder, '.index.json'), JSON.stringify({ files: profiles.map((profile) => ({
        filename: `StructureDefinition-${profile.id}.json`, resourceType: 'StructureDefinition', url: profile.url, version: profile.version,
      })) }));
      await Promise.all(profiles.map((profile) => writeFile(join(folder, `StructureDefinition-${profile.id}.json`), JSON.stringify(profile))));
    };
    return { root, writePackage };
  }
  const failureCodes = ['profile-slice-min-cardinality', 'profile-slice-closed-unmatched', 'profile-slice-fixed-value-mismatch', 'profile-slice-pattern-mismatch'];

  describe('Actual profile alternatives and inherited definitions', () => {
    it.each(['slicing', 'single', 'multi'] as const)('retains OR P/N/U and local negative evidence through %s', async api => {
      const { root, writePackage } = await store();
      const identifier = (url: string, fixed: string) => definition(url, 'Identifier', [element('Identifier'),
        element('Identifier.system', { min: 1, max: '1', type: [{ code: 'uri' }], fixedUri: fixed })]);
      const selected = (local = false, neighbour = false) => definition(sourceUrl, 'Patient', [element('Patient'),
        element('Patient.identifier', { min: 0, max: '*', type: [{ code: 'Identifier' }],
          slicing: { discriminator: [{ type: 'profile', path: '$this' }], rules: 'closed' } }),
        element('Patient.identifier:owned', { sliceName: 'owned', min: 1, max: '1',
          type: [{ code: 'Identifier', profile: [profileUrl('A'), profileUrl('B')] }] }),
        ...(local ? [element('Patient.identifier:owned.system', { fixedUri: 'https://example.test/local' })] : []),
        ...(neighbour ? [element('Patient.identifier:neighbour', { sliceName: 'neighbour', min: 0, max: '*', type: [{ code: 'Identifier' }] })] : []),
      ]);
      await writePackage('example.source', '3.0.0', [selected(), identifier(profileUrl('A'), 'https://example.test/x')], { 'example.alternative': '1.0.0' });
      await writePackage('example.alternative', '1.0.0', [identifier(profileUrl('B'), 'https://example.test/y')]);
      const validator = new RecordsValidator({ packageCachePath: root, bundledProfilesPath: root, autoDownload: false,
        prewarmProfileSource: false, terminologyPackageDirectories: [], enableCaching: false });
      await validator.waitForInitialization();
      const settings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4); settings.terminologyServers = []; settings.advisorRules = [];
      const loader = validator.getSdLoader();
      const slicing = new SlicingValidator();
      slicing.setTypeProfileResolver((url, family, source) => loader.loadReferencedProfile(url, source, family));
      for (const scenario of [
        { release: '9.0.0', system: 'x', unknown: true, negative: false },
        { release: '9.0.0', system: 'x', unknown: true, negative: false, count: 2 },
        { release: '9.0.0', system: 'y', unknown: true, negative: false },
        { release: '1.0.0', system: 'y', unknown: false, negative: false },
        { release: '1.0.0', system: 'z', unknown: false, negative: true },
        { release: '9.0.0', system: 'y', unknown: true, negative: false, neighbour: true },
        { release: '9.0.0', system: 'y', unknown: true, negative: true, local: true },
        { release: '9.0.0', system: 'x', unknown: true, negative: false },
      ]) {
        await writePackage('example.source', '3.0.0', [selected(scenario.local, scenario.neighbour), identifier(profileUrl('A'), 'https://example.test/x')], { 'example.alternative': '1.0.0' });
        loader.clearCache(); clearCanonicalPinCaches();
        settings.packageDownload.pinnedVersions = { 'example.alternative': scenario.release };
        loader.setPackageVersionPins(settings.packageDownload.pinnedVersions);
        const source = await loader.loadProfile(`${sourceUrl}|7.0.0`, 'R4');
        if (!source) throw new Error('Actual alternative source not loaded');
        const instances = Array.from({ length: scenario.count ?? 1 }, () => ({ system: `https://example.test/${scenario.system}`, value: 'fixture' }));
        for (let warm = 0; warm < 2; warm++) {
          const resource = { resourceType: 'Patient', identifier: instances };
          const issues = api === 'slicing' ? await slicing.validateSlicing(instances, 'Patient.identifier', source)
            : api === 'single' ? await validator.validate(resource, `${sourceUrl}|7.0.0`, 'R4', settings)
              : (await validator.validateAspects(resource, { aspects: ['structural', 'profile'], settings,
                fhirVersion: 'R4', profileUrl: `${sourceUrl}|7.0.0` })).aspects.flatMap(aspect => aspect.issues);
          expect(issues.some(issue => issue.code === 'profile-reference-unavailable'), JSON.stringify(scenario)).toBe(scenario.unknown);
          expect(issues.some(issue => failureCodes.includes(issue.code ?? '')), JSON.stringify(scenario)).toBe(scenario.negative);
          expect(issues.some(issue => issue.code === 'profile-slice-max-cardinality'), JSON.stringify(scenario)).toBe(scenario.count === 2);
        }
        if (api === 'slicing') expect((await slicing.validateSlicing([], 'Patient.identifier', source))
          .some(issue => issue.code === 'profile-slice-min-cardinality')).toBe(true);
      }
    });

    it.each([['R4', 'R5'], ['R5', 'R4']] as const)('isolates snapshot cache for requested families %s then %s', async (...order) => {
      const { root, writePackage } = await store();
      for (const family of ['R4', 'R5'] as const) {
        const core = { ...definition('http://hl7.org/fhir/StructureDefinition/Encounter', 'Encounter', [element('Encounter'),
          element('Encounter.class', { min: family === 'R4' ? 1 : 0, max: family === 'R4' ? '1' : '*' })]),
          fhirVersion: family === 'R4' ? '4.0.1' : '5.0.0', version: family === 'R4' ? '4.0.1' : '5.0.0' };
        await writePackage(`hl7.fhir.${family.toLowerCase()}.core`, core.version, [core]);
      }
      const loader = new StructureDefinitionLoader(root, root, { autoDownload: false, prewarmProfileSource: false });
      await loader.waitForInitialization();
      const generator = new SnapshotGenerator(loader);
      const derived = { ...definition(profileUrl('DerivedEncounter'), 'Encounter', [element('Encounter')], true),
        fhirVersion: undefined, baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Encounter' };
      for (const family of [...order, ...order]) {
        const snapshot = await generator.generateSnapshot(derived, { fhirVersion: family });
        expect(snapshot.find(candidate => candidate.path === 'Encounter.class')?.min).toBe(family === 'R4' ? 1 : 0);
      }
    });

    it.each(['single', 'multi'] as const)('checks inherited required subextensions in warm %s P/N/U controls', async api => {
      const { root, writePackage } = await store();
      const extUrl = profileUrl('NestedExtension');
      const baseUrl = profileUrl('NestedBase');
      const base = (min: number) => definition(baseUrl, 'Extension', [element('Extension'),
        element('Extension.url', { min: 1, max: '1', type: [{ code: 'uri' }] }),
        element('Extension.extension', { min: 0, max: '*', type: [{ code: 'Extension' }],
          slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'closed' } }),
        element('Extension.extension:required', { sliceName: 'required', min, max: '1', type: [{ code: 'Extension' }] }),
        element('Extension.extension:required.url', { fixedUri: 'required', min: 1, max: '1' }),
        element('Extension.extension:required.value[x]', { min: 1, max: '1', type: [{ code: 'boolean' }] }),
      ]);
      const derived = { ...definition(extUrl, 'Extension', [element('Extension'),
        element('Extension.extension:other', { sliceName: 'other', min: 0, max: '1', type: [{ code: 'Extension' }] }),
        element('Extension.extension:other.url', { fixedUri: 'other', min: 1, max: '1' }),
        element('Extension.extension:other.value[x]', { min: 1, max: '1', type: [{ code: 'boolean' }] }),
      ], true), baseDefinition: baseUrl, context: [{ type: 'element' as const, expression: 'Patient' }] };
      const source = definition(sourceUrl, 'Patient', [element('Patient'),
        element('Patient.extension', { min: 0, max: '*', type: [{ code: 'Extension', profile: [extUrl] }] })]);
      await writePackage('example.source', '3.0.0', [source, derived], { 'example.nestedbase': '1.0.0' });
      await writePackage('example.nestedbase', '1.0.0', [base(1)]);
      await writePackage('example.nestedbase', '2.0.0', [base(0)]);
      const validator = new RecordsValidator({ packageCachePath: root, bundledProfilesPath: root, autoDownload: false,
        prewarmProfileSource: false, terminologyPackageDirectories: [], enableCaching: false });
      await validator.waitForInitialization();
      const settings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4); settings.terminologyServers = []; settings.advisorRules = [];
      for (const release of ['1.0.0', '2.0.0', '9.0.0', '1.0.0']) {
        settings.packageDownload.pinnedVersions = { 'example.nestedbase': release };
        for (const presence of ['absent-array', 'absent-required', 'required'] as const) for (let warm = 0; warm < 2; warm++) {
          const present = presence === 'required';
          const nested = [{ url: 'other', valueBoolean: false }, ...(present ? [{ url: 'required', valueBoolean: true }] : [])];
          const resource = { resourceType: 'Patient', extension: [{ url: extUrl, ...(presence === 'absent-array' ? {} : { extension: nested }) }] };
          const issues = api === 'single' ? await validator.validate(resource, `${sourceUrl}|7.0.0`, 'R4', settings)
            : (await validator.validateAspects(resource, { aspects: ['structural', 'profile'], settings,
              fhirVersion: 'R4', profileUrl: `${sourceUrl}|7.0.0` })).aspects.flatMap(aspect => aspect.issues);
          expect(issues.some(issue => issue.code === 'profile-extension-min-cardinality')).toBe(release === '1.0.0' && !present);
          expect(issues.some(issue => issue.code === 'profile-reference-unavailable')).toBe(release === '9.0.0');
          if (release === '9.0.0') expect(issues.filter(issue => issue.code === 'profile-reference-unavailable')).toEqual(expect.arrayContaining([
            expect.objectContaining({ details: expect.objectContaining({ validationComplete: false, validationStatus: 'incomplete',
              source: { name: 'example.source', version: '3.0.0' }, dependency: { name: 'example.nestedbase', version: '9.0.0' },
              cause: 'dependency-missing' }) }),
          ]));
          expect(issues.some(issue => issue.code === 'profile-extension-subextension-invalid')).toBe(false);
        }
      }
    });


    it.each(['optional-value-absent', 'optional-slice-absent', 'optional-slice-other'] as const)(
      'retains U instead of a local false N for %s', async scenario => {
        const { root, writePackage } = await store();
        const local = scenario === 'optional-value-absent'
          ? [element('Patient.identifier:owned.system', { min: 0, max: '1', fixedUri: 'https://example.test/local' })]
          : [element('Patient.identifier:owned.extension', { min: 0, max: '*', type: [{ code: 'Extension' }],
            slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' } }),
          element('Patient.identifier:owned.extension:optional', { sliceName: 'optional', min: 0, max: '1', type: [{ code: 'Extension' }] }),
          element('Patient.identifier:owned.extension:optional.url', { fixedUri: 'optional', min: 1, max: '1' })];
        const source = definition(sourceUrl, 'Patient', [element('Patient'),
          element('Patient.identifier', { min: 0, max: '*', type: [{ code: 'Identifier' }],
            slicing: { discriminator: [{ type: 'profile', path: '$this' }], rules: 'closed' } }),
          element('Patient.identifier:owned', { sliceName: 'owned', min: 1, max: '1',
            type: [{ code: 'Identifier', profile: [profileUrl('A'), profileUrl('B')] }] }), ...local]);
        const known = definition(profileUrl('A'), 'Identifier', [element('Identifier'),
          element('Identifier.system', { min: 1, max: '1', fixedUri: 'https://example.test/x' })]);
        await writePackage('example.source', '3.0.0', [source, known], { 'example.missing': '1.0.0' });
        const loader = new StructureDefinitionLoader(root, root, { autoDownload: false, prewarmProfileSource: false });
        await loader.waitForInitialization();
        const selected = await loader.loadProfile(`${sourceUrl}|7.0.0`, 'R4');
        if (!selected) throw new Error('Optional constraint source not loaded');
        const slicing = new SlicingValidator();
        slicing.setTypeProfileResolver((url, family, parent) => loader.loadReferencedProfile(url, parent, family));
        const value = { value: 'fixture', ...(scenario === 'optional-slice-other' ? { extension: [{ url: 'other', valueBoolean: true }] } : {}) };
        for (let warm = 0; warm < 2; warm++) {
          const issues = await slicing.validateSlicing([value], 'Patient.identifier', selected);
          expect(issues.some(issue => issue.code === 'profile-reference-unavailable')).toBe(true);
          expect(issues.filter(issue => failureCodes.includes(issue.code ?? ''))).toEqual([]);
        }
      });

  });
});

describe("profile-reference-authority", () => {
  const parentUrl = 'https://example.test/StructureDefinition/Referrer';
  const targetUrl = 'https://example.test/StructureDefinition/DependentPatient';
  const roots: string[] = [];
  afterEach(async () => {
    setProfileSource({}); clearCanonicalPinCaches();
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));

  });
  function definition(url: string, min: number, differential = false) {
    const element = [{ id: 'Patient', path: 'Patient', min: 0, max: '*' },
      { id: 'Patient.active', path: 'Patient.active', min, max: '1', type: [{ code: 'boolean' }] }];
    return { resourceType: 'StructureDefinition' as const, id: url.split('/').pop()!, url,
      version: '7.0.0', fhirVersion: '4.0.1', name: 'PatientProfile', status: 'active', abstract: false,
      kind: 'resource', type: 'Patient', derivation: 'constraint',
      baseDefinition: differential ? targetUrl : 'http://hl7.org/fhir/StructureDefinition/Patient',
      ...(differential ? { differential: { element: [element[0]] } } : { snapshot: { element } }) };
  }
  async function fixture(dependency = '1.0.0', missingFile = false, min = 1) {
    const root = await mkdtemp(join(tmpdir(), 'records-reference-authority-')); roots.push(root);
    const writePackage = async (name: string, release: string, sd: StructureDefinition, dependencies = {}, absent = false) => {
      const folder = join(root, `${name}#${release}`, 'package'); await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'package.json'), JSON.stringify({ name, version: release, fhirVersions: ['4.0.1'], dependencies }));
      await writeFile(join(folder, '.index.json'), JSON.stringify({ 'index-version': 2,
        files: [{ filename: 'StructureDefinition-Patient.json', resourceType: 'StructureDefinition', url: sd.url, version: sd.version }] }));
      if (!absent) await writeFile(join(folder, 'StructureDefinition-Patient.json'), JSON.stringify(sd));
    };
    await writePackage('example.referrer', '3.0.0', definition(parentUrl, 0, true), { 'example.dependency': dependency });
    await writePackage('example.dependency', '1.0.0', definition(targetUrl, min), {}, missingFile);
    await writePackage('example.foreign', '9.0.0', definition(targetUrl, min === 1 ? 0 : 1));
    const core = { ...definition('http://hl7.org/fhir/StructureDefinition/Patient', 0), version: '4.0.1' };
    await writePackage('hl7.fhir.r4.core', '4.0.1', core);
    const validator = new RecordsValidator({ packageCachePath: root, bundledProfilesPath: root, autoDownload: false,
      prewarmProfileSource: false, terminologyPackageDirectories: [], enableCaching: false });
    await validator.waitForInitialization();
    const parent = await validator.getSdLoader().loadProfile(`${parentUrl}|7.0.0`, 'R4');
    if (!parent) throw new Error('Original package referrer not loaded');
    return { validator, parent, root, writePackage };
  }
  const incomplete = (issues: Array<{ details?: Record<string, unknown> }>) => issues.some(issue =>
    issue.details?.validationComplete === false || issue.details?.validationStatus === 'incomplete');

  describe('Actual package authority of profile references', () => {
    it('keeps a selected actual definition despite a host definition with equal canonical and business version', async () => {
      const { validator, parent } = await fixture('1.0.0', false, 0);
      setProfileSource({ getStructureDefinition: async url => url.split('|')[0] === targetUrl ? definition(targetUrl, 1) : null });
      expect(validator.getSdLoader().registerExternalProfile(definition(targetUrl, 1), 'R4')).toBe(true);
      const selected = await validator.getSdLoader().loadReferencedProfile(targetUrl, parent, 'R4');
      expect(selected?.snapshot?.element.find(element => element.path === 'Patient.active')?.min).toBe(0);
    });
    it.each(['1.0.4', '1.0.0-ballot', 'current'])('does not replace unavailable literal dependency %s', async release => {
      const { validator, parent } = await fixture(release);
      await expect(validator.getSdLoader().loadReferencedProfile(targetUrl, parent, 'R4'))
        .rejects.toMatchObject({ name: 'ProfileReferenceUnavailableError' });
    });
    it('does not use a foreign same-version definition when the selected index file is missing', async () => {
      const { validator, parent } = await fixture('1.0.0', true);
      await expect(validator.getSdLoader().loadReferencedProfile(targetUrl, parent, 'R4'))
        .rejects.toMatchObject({ name: 'ProfileReferenceUnavailableError' });
    });
    it.each(['single', 'multi'] as const)('retains unavailable dependency evidence in %s captured warm validation', async api => {
      const { validator } = await fixture('1.0.4');
      const settings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4); settings.terminologyServers = []; settings.advisorRules = [];
      const snapshot = createValidationDependencySnapshot();
      await snapshot.run(async () => {
        for (let repeat = 0; repeat < 2; repeat++) {
          const resource = { resourceType: 'Patient' };
          const result = api === 'single' ? await validator.validate(resource, `${parentUrl}|7.0.0`, 'R4', settings)
            : (await validator.validateAspects(resource, { aspects: ['structural', 'profile'], settings,
              fhirVersion: 'R4', profileUrl: `${parentUrl}|7.0.0` })).aspects.flatMap(aspect => aspect.issues);
          expect(incomplete(result)).toBe(true);
          expect(result.filter(issue => issue.code === 'profile-reference-unavailable')).toEqual([
            expect.objectContaining({ details: expect.objectContaining({ validationComplete: false,
              validationStatus: 'incomplete', source: { name: 'example.referrer', version: '3.0.0' },
              dependency: { name: 'example.dependency', version: '1.0.4' }, cause: 'dependency-missing' }) }),
          ]);
          expect(result.some(issue => issue.code === 'structural-cardinality-min' && issue.path === 'Patient.active')).toBe(false);
        }
      });
    });
    it.each(['single', 'multi'] as const)('checks genuine selected P/N for exact, short and wildcard dependency in %s', async api => {
      for (const release of ['1.0.0', '1.0', '1.0.x']) {
        const { validator } = await fixture(release);
        const settings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4); settings.terminologyServers = []; settings.advisorRules = [];
        for (const captured of [false, true]) {
          const snapshot = createValidationDependencySnapshot();
          const run = async () => {
            for (let repeat = 0; repeat < 2; repeat++) for (const order of [[false, true], [true, false]]) for (const present of order) {
              const resource = { resourceType: 'Patient', ...(present ? { active: false } : {}) };
              const issues = api === 'single' ? await validator.validate(resource, `${parentUrl}|7.0.0`, 'R4', settings)
                : (await validator.validateAspects(resource, { aspects: ['structural', 'profile'], settings,
                  fhirVersion: 'R4', profileUrl: `${parentUrl}|7.0.0` })).aspects.flatMap(aspect => aspect.issues);
              const cardinality = issues.filter(issue => issue.code === 'structural-cardinality-min' && issue.path === 'Patient.active');
              expect(cardinality.length > 0).toBe(!present);
              expect(incomplete(issues)).toBe(false);
            }
          };
          await (captured ? snapshot.run(run) : run());
        }
      }
    });
    it('retains selected authority for an explicitly versioned reference despite a foreign warm cache', async () => {
      const { validator, parent } = await fixture('1.0.0', false, 0);
      validator.getSdLoader().registerExternalProfile(definition(targetUrl, 1), 'R4');
      const selected = await validator.getSdLoader().loadReferencedProfile(`${targetUrl}|7.0.0`, parent, 'R4');
      expect(selected?.snapshot?.element.find(element => element.path === 'Patient.active')?.min).toBe(0);
    });
    it('keeps unscoped host and serialized referrers on the existing global resolution path', async () => {
      const { validator, parent } = await fixture('1.0.4', false, 0);
      validator.getSdLoader().registerExternalProfile(definition(targetUrl, 1), 'R4');
      const unscoped = JSON.parse(JSON.stringify(parent)) as typeof parent;
      for (const source of [unscoped, { url: parentUrl, version: '7.0.0' }, undefined]) {
        const selected = await validator.getSdLoader().loadReferencedProfile(targetUrl, source, 'R4');
        expect(selected?.snapshot?.element.find(element => element.path === 'Patient.active')?.min).toBe(1);
      }
    });
    it('retains a source-package hit even when its later dependency is unavailable', async () => {
      const { validator, parent } = await fixture('1.0.4');
      expect((await validator.getSdLoader().loadReferencedProfile(parentUrl, parent, 'R4'))?.url).toBe(parentUrl);
    });
    it('does not use later direct content when an earlier dependency is unavailable', async () => {
      const { validator, parent, writePackage } = await fixture('1.0.4');
      await writePackage('example.referrer', '3.0.0', definition(parentUrl, 0, true),
        { 'example.missing': '1.0.0', 'example.dependency': '1.0.0' });
      clearCanonicalPinCaches();
      await expect(validator.getSdLoader().loadReferencedProfile(targetUrl, parent, 'R4'))
        .rejects.toMatchObject({ name: 'ProfileReferenceUnavailableError', receipt: { cause: 'dependency-missing' } });
    });
    it('uses a later direct hit before an earlier direct dependency missing transitive branch', async () => {
      const { validator, parent, writePackage } = await fixture();
      await writePackage('example.first', '1.0.0', definition('https://example.test/StructureDefinition/First', 0),
        { 'example.missing': '1.0.0' });
      await writePackage('example.referrer', '3.0.0', definition(parentUrl, 0, true),
        { 'example.first': '1.0.0', 'example.dependency': '1.0.0' });
      clearCanonicalPinCaches();
      expect((await validator.getSdLoader().loadReferencedProfile(targetUrl, parent, 'R4'))?.snapshot?.element
        .find(element => element.path === 'Patient.active')?.min).toBe(1);
    });

    it('replays the already-read dependency in a capture and reads fresh content outside it', async () => {
      const { validator, parent, root } = await fixture();
      const snapshot = createValidationDependencySnapshot();
      await snapshot.run(async () => {
        expect((await validator.getSdLoader().loadReferencedProfile(targetUrl, parent, 'R4'))?.snapshot?.element[1].min).toBe(1);
        await writeFile(join(root, 'example.dependency#1.0.0', 'package', 'StructureDefinition-Patient.json'),
          JSON.stringify(definition(targetUrl, 0)));
        expect((await validator.getSdLoader().loadReferencedProfile(targetUrl, parent, 'R4'))?.snapshot?.element[1].min).toBe(1);
      });
      expect((await validator.getSdLoader().loadReferencedProfile(targetUrl, parent, 'R4'))?.snapshot?.element[1].min).toBe(0);
    });
    it.each(['invalid-json', 'invalid-dependency', 'wrong-identity'] as const)('retains %s manifest opacity', async variant => {
      const { validator, parent, root } = await fixture();
      const parsed = { name: 'example.dependency', version: '1.0.0', fhirVersions: ['4.0.1'],
        dependencies: variant === 'invalid-dependency' ? { 'example.opaque': 42 } : {} };
      if (variant === 'wrong-identity') parsed.name = 'example.other';
      await writeFile(join(root, 'example.dependency#1.0.0', 'package', 'package.json'),
        variant === 'invalid-json' ? '{' : JSON.stringify(parsed));
      await expect(validator.getSdLoader().loadReferencedProfile(targetUrl, parent, 'R4'))
        .rejects.toMatchObject({ name: 'ProfileReferenceUnavailableError' });
    });
    it('retains an opaque earlier store copy instead of selecting a later readable equal release', async () => {
      const { parent, root } = await fixture();
      const later = await mkdtemp(join(tmpdir(), 'records-reference-later-')); roots.push(later);
      await cp(join(root, 'example.dependency#1.0.0'), join(later, 'example.dependency#1.0.0'), { recursive: true });
      await writeFile(join(root, 'example.dependency#1.0.0', 'package', 'package.json'), '{');
      expect(await resolveProfileReferenceAuthority(targetUrl, parent, { storeDirs: [root, later], packageVersionPins: {} }, 'R4'))
        .toMatchObject({ status: 'unavailable', receipt: { cause: 'manifest-unreadable' } });
    });
    it('keeps the actual source copy even when an earlier equal source release exists', async () => {
      const { parent, root } = await fixture();
      const earlier = await mkdtemp(join(tmpdir(), 'records-reference-earlier-')); roots.push(earlier);
      await cp(join(root, 'example.referrer#3.0.0'), join(earlier, 'example.referrer#3.0.0'), { recursive: true });
      await writeFile(join(earlier, 'example.referrer#3.0.0', 'package', 'package.json'), JSON.stringify({
        name: 'example.referrer', version: '3.0.0', dependencies: { 'example.missing': '1.0.0' } }));
      expect(await resolveProfileReferenceAuthority(targetUrl, parent, { storeDirs: [earlier, root], packageVersionPins: {} }, 'R4'))
        .toMatchObject({ status: 'selected', profile: { snapshot: { element: [expect.anything(), expect.objectContaining({ min: 1 })] } } });
    });
    it('reads a selected dependency in the supported flat package layout', async () => {
      const { validator, parent, root } = await fixture();
      const folder = join(root, 'example.dependency#1.0.0');
      for (const file of ['package.json', '.index.json', 'StructureDefinition-Patient.json']) {
        await rename(join(folder, 'package', file), join(folder, file));
      }
      await rm(join(folder, 'package'), { recursive: true });
      expect((await validator.getSdLoader().loadReferencedProfile(targetUrl, parent, 'R4'))?.snapshot?.element[1].min).toBe(1);
    });
    it('reads the supported example definition only after proving the selected root absent', async () => {
      const { validator, parent, root } = await fixture();
      const folder = join(root, 'example.dependency#1.0.0', 'package');
      await mkdir(join(folder, 'example'));
      await cp(join(folder, '.index.json'), join(folder, 'example', '.index.json'));
      await cp(join(folder, 'StructureDefinition-Patient.json'), join(folder, 'example', 'StructureDefinition-Patient.json'));
      await writeFile(join(folder, '.index.json'), JSON.stringify({ files: [] }));
      await rm(join(folder, 'StructureDefinition-Patient.json'));
      expect((await validator.getSdLoader().loadReferencedProfile(targetUrl, parent, 'R4'))?.snapshot?.element[1].min).toBe(1);
      await writeFile(join(folder, 'StructureDefinition-Root.json'), JSON.stringify(definition(targetUrl, 0)));
      expect((await validator.getSdLoader().loadReferencedProfile(targetUrl, parent, 'R4'))?.snapshot?.element[1].min).toBe(0);
    });
    it.each(['missing-example-file', 'escaping-symlink', 'false-index-version'] as const)('does not conceal %s', async variant => {
      const { validator, parent, root } = await fixture();
      const folder = join(root, 'example.dependency#1.0.0', 'package');
      if (variant === 'missing-example-file') {
        await mkdir(join(folder, 'example')); await cp(join(folder, '.index.json'), join(folder, 'example', '.index.json'));
        await writeFile(join(folder, '.index.json'), JSON.stringify({ files: [] }));
        await rm(join(folder, 'StructureDefinition-Patient.json'));
      } else if (variant === 'escaping-symlink') {
        await rm(join(folder, 'StructureDefinition-Patient.json'));
        await symlink(join(root, 'example.foreign#9.0.0', 'package', 'StructureDefinition-Patient.json'), join(folder, 'StructureDefinition-Patient.json'));
      } else await writeFile(join(folder, '.index.json'), JSON.stringify({ files: [{ filename: 'StructureDefinition-Patient.json',
        resourceType: 'StructureDefinition', url: targetUrl, version: '9.9.9' }] }));
      await expect(validator.getSdLoader().loadReferencedProfile(targetUrl, parent, 'R4'))
        .rejects.toMatchObject({ name: 'ProfileReferenceUnavailableError' });
    });

    it('masks an outer package selection inside an unscoped inner definition', async () => {
      const { validator, parent } = await fixture('1.0.0', false, 0);
      const owned = await validator.getSdLoader().loadReferencedProfile(targetUrl, parent, 'R4');
      if (!owned) throw new Error('Selected fixture unavailable');
      const host = definition(targetUrl, 1);
      validator.getSdLoader().registerExternalProfile(host, 'R4');
      const nested = await withSelectedProfileDefinition(owned, 'R4', () =>
        withSelectedProfileDefinition(host, 'R4', () => validator.getSdLoader().loadProfile(targetUrl, 'R4')));
      expect(nested?.snapshot?.element[1].min).toBe(1);
      expect((await withSelectedProfileDefinition(owned, 'R4', () => validator.getSdLoader().loadProfile(targetUrl, 'R4')))
        ?.snapshot?.element[1].min).toBe(0);
    });

    it.each(['single', 'multi'] as const)('keeps actual extension P/N/U on repeated %s public validation', async api => {
      const extUrl = 'https://example.test/StructureDefinition/OwnedBoolean';
      for (const dependency of ['1.0.0', '1.0.4']) {
        const { root, writePackage } = await fixture(dependency);
        const parent = { ...definition(parentUrl, 0), snapshot: { element: [
          { id: 'Patient', path: 'Patient', min: 0, max: '*' },
          { id: 'Patient.extension', path: 'Patient.extension', min: 0, max: '*', type: [{ code: 'Extension', profile: [extUrl] }] },
        ] } };
        const extension: StructureDefinition = { ...definition(extUrl, 0), kind: 'complex-type', type: 'Extension',
          context: [{ type: 'element', expression: 'Patient' }], snapshot: { element: [
            { id: 'Extension', path: 'Extension', min: 0, max: '*' },
            { id: 'Extension.url', path: 'Extension.url', min: 1, max: '1', fixedUri: extUrl, type: [{ code: 'uri' }] },
            { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 1, max: '1', type: [{ code: 'boolean' }] },
          ] } };
        await writePackage('example.referrer', '3.0.0', parent, { 'example.dependency': dependency });
        await writePackage('example.dependency', '1.0.0', extension);
        await writePackage('example.foreign', '9.0.0', { ...extension, snapshot: { element: [
          extension.snapshot!.element[0], extension.snapshot!.element[1],
          { ...extension.snapshot!.element[2], type: [{ code: 'string' }] },
        ] } });
        clearCanonicalPinCaches();
        const validator = new RecordsValidator({ packageCachePath: root, bundledProfilesPath: root, autoDownload: false,
          prewarmProfileSource: false, terminologyPackageDirectories: [], enableCaching: false });
        await validator.waitForInitialization();
        const settings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4); settings.terminologyServers = []; settings.advisorRules = [];
        await createValidationDependencySnapshot().run(async () => {
          for (let repeat = 0; repeat < 2; repeat++) for (const valid of [true, false, true]) {
            const resource = { resourceType: 'Patient', extension: [{ url: extUrl, ...(valid ? { valueBoolean: false } : { valueString: 'invalid' }) }] };
            const issues = api === 'single' ? await validator.validate(resource, `${parentUrl}|7.0.0`, 'R4', settings)
              : (await validator.validateAspects(resource, { aspects: ['structural', 'profile'], settings,
                fhirVersion: 'R4', profileUrl: `${parentUrl}|7.0.0` })).aspects.flatMap(aspect => aspect.issues);
            if (dependency === '1.0.4') {
              expect(issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'profile-reference-unavailable',
                details: expect.objectContaining({ validationComplete: false, cause: 'dependency-missing',
                  source: { name: 'example.referrer', version: '3.0.0' }, dependency: { name: 'example.dependency', version: '1.0.4' } }) })]));
              expect(issues.filter(issue => issue.code === 'profile-extension-wrong-value-type')).toEqual([]);
            } else {
              expect(issues.some(issue => issue.code === 'profile-extension-wrong-value-type')).toBe(!valid);
              expect(incomplete(issues)).toBe(false);
            }
          }
        });
      }
    });

    it('does not issue own provenance to a foreign symlinked example directory', async () => {
      const { validator, parent, root } = await fixture();
      const folder = join(root, 'example.dependency#1.0.0', 'package');
      await writeFile(join(folder, '.index.json'), JSON.stringify({ files: [] }));
      await rm(join(folder, 'StructureDefinition-Patient.json'));
      await symlink(join(root, 'example.foreign#9.0.0', 'package'), join(folder, 'example'));
      await expect(validator.getSdLoader().loadReferencedProfile(targetUrl, parent, 'R4'))
        .rejects.toMatchObject({ name: 'ProfileReferenceUnavailableError', receipt: { cause: 'unsafe-file' } });
    });
    it.each(['single', 'multi'] as const)('separates differential snapshots across warm dependency pin P/N/U in %s', async api => {
      const { validator, writePackage } = await fixture();
      await writePackage('example.dependency', '2.0.0', definition(targetUrl, 0));
      const settings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4); settings.terminologyServers = []; settings.advisorRules = [];
      for (const order of [['1.0.0', '2.0.0', '9.0.0', '1.0.0'], ['2.0.0', '1.0.0', '9.0.0', '2.0.0']]) {
        for (const release of order) {
          settings.packageDownload.pinnedVersions = { 'example.dependency': release };
          for (let repeat = 0; repeat < 2; repeat++) {
            const issues = api === 'single' ? await validator.validate({ resourceType: 'Patient' }, `${parentUrl}|7.0.0`, 'R4', settings)
              : (await validator.validateAspects({ resourceType: 'Patient' }, { aspects: ['structural', 'profile'], settings,
                fhirVersion: 'R4', profileUrl: `${parentUrl}|7.0.0` })).aspects.flatMap(aspect => aspect.issues);
            expect(issues.some(issue => issue.code === 'structural-cardinality-min' && issue.path === 'Patient.active')).toBe(release === '1.0.0');
            expect(issues.some(issue => issue.code === 'profile-reference-unavailable')).toBe(release === '9.0.0');
            expect(incomplete(issues)).toBe(release === '9.0.0');
          }
        }
      }
    });
    it('retains possible datatype slice membership for U and an independently missing finite minimum', async () => {
      const { root, writePackage } = await fixture('1.0.4');
      const selected = { ...definition(parentUrl, 0), baseDefinition: undefined, differential: undefined, snapshot: { element: [
        { id: 'Patient', path: 'Patient', min: 0, max: '*' },
        { id: 'Patient.identifier', path: 'Patient.identifier', min: 0, max: '*',
          slicing: { discriminator: [{ type: 'profile', path: '$this' }], rules: 'closed' } },
        { id: 'Patient.identifier:owned', path: 'Patient.identifier', sliceName: 'owned', min: 1, max: '1',
          type: [{ code: 'Identifier', profile: [targetUrl] }] },
      ] } } as StructureDefinition;
      await writePackage('example.referrer', '3.0.0', selected, { 'example.dependency': '1.0.4' });
      const loader = new StructureDefinitionLoader(root, root, { autoDownload: false, prewarmProfileSource: false });
      const profile = await loader.loadProfile(`${parentUrl}|7.0.0`, 'R4');
      if (!profile) throw new Error('Actual slicing fixture not loaded');
      const slicing = new SlicingValidator();
      slicing.setTypeProfileResolver((url, family, source) => loader.loadReferencedProfile(url, source, family));
      const identifier = { system: 'https://example.test/id', value: 'fixture' };
      for (let repeat = 0; repeat < 2; repeat++) {
        const issues = await slicing.validateSlicing([identifier], 'Patient.identifier', profile);
        expect(issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'profile-reference-unavailable',
          details: expect.objectContaining({ validationComplete: false, cause: 'dependency-missing' }) })]));
        expect(issues.filter(issue => ['profile-slice-min-cardinality', 'profile-slice-closed-unmatched'].includes(issue.code ?? ''))).toEqual([]);
        const empty = await slicing.validateSlicing([], 'Patient.identifier', profile);
        expect(empty.some(issue => issue.code === 'profile-slice-min-cardinality')).toBe(true);
      }
    });

    it.each(['single', 'multi'] as const)('retains differential extension authority across warm P/N/U pins in %s', async api => {
      const { root, writePackage } = await fixture();
      const extUrl = 'https://example.test/StructureDefinition/DifferentialExtension';
      const baseUrl = 'https://example.test/StructureDefinition/BaseExtension';
      const parent: StructureDefinition = { ...definition(parentUrl, 0), snapshot: undefined,
        differential: { element: [{ id: 'Patient', path: 'Patient' },
          { id: 'Patient.extension', path: 'Patient.extension', min: 0, max: '*', type: [{ code: 'Extension', profile: [extUrl] }] }] } };
      const base: StructureDefinition = { ...definition(baseUrl, 0), type: 'Extension', kind: 'complex-type',
        snapshot: { element: [{ id: 'Extension', path: 'Extension' },
          { id: 'Extension.url', path: 'Extension.url', min: 1, max: '1', type: [{ code: 'uri' }] },
          { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 1, max: '1', type: [{ code: 'boolean' }] }] } };
      const ext: StructureDefinition = { ...base, url: extUrl, snapshot: undefined, baseDefinition: baseUrl,
        context: [{ type: 'element', expression: 'Patient' }], differential: { element: [{ id: 'Extension', path: 'Extension' }] } };
      await writePackage('example.referrer', '3.0.0', parent, { 'example.dependency': '1.0.0' });
      await writeFile(join(root, 'example.referrer#3.0.0', 'package', 'StructureDefinition-Extension.json'), JSON.stringify(ext));
      await writePackage('example.dependency', '1.0.0', base);
      await writePackage('example.dependency', '2.0.0', { ...base, snapshot: { element: [
        base.snapshot!.element[0], base.snapshot!.element[1], { ...base.snapshot!.element[2], type: [{ code: 'string' }] },
      ] } });
      const validator = new RecordsValidator({ packageCachePath: root, bundledProfilesPath: root, autoDownload: false,
        prewarmProfileSource: false, terminologyPackageDirectories: [], enableCaching: false });
      await validator.waitForInitialization();
      const settings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4); settings.terminologyServers = []; settings.advisorRules = [];
      const resource = { resourceType: 'Patient', extension: [{ url: extUrl, valueBoolean: false }] };
      for (const release of ['1.0.0', '2.0.0', '9.0.0', '1.0.0', '9.0.0', '2.0.0']) {
        settings.packageDownload.pinnedVersions = { 'example.dependency': release };
        for (let repeat = 0; repeat < 2; repeat++) {
          const issues = api === 'single' ? await validator.validate(resource, `${parentUrl}|7.0.0`, 'R4', settings)
            : (await validator.validateAspects(resource, { aspects: ['structural', 'profile'], settings,
              fhirVersion: 'R4', profileUrl: `${parentUrl}|7.0.0` })).aspects.flatMap(aspect => aspect.issues);
          expect(issues.some(issue => issue.code === 'profile-extension-wrong-value-type')).toBe(release === '2.0.0');
          expect(issues.some(issue => issue.code === 'profile-reference-unavailable')).toBe(release === '9.0.0');
          expect(incomplete(issues)).toBe(release === '9.0.0');
        }
      }
    });

    it('keeps same-object datatype P/U/N membership separate across warm selected pins', async () => {
      const { root, writePackage } = await fixture();
      const source: StructureDefinition = { ...definition(parentUrl, 0), snapshot: { element: [
        { id: 'Patient', path: 'Patient', min: 0, max: '*' },
        { id: 'Patient.identifier', path: 'Patient.identifier', min: 0, max: '*',
          slicing: { discriminator: [{ type: 'profile', path: '$this' }], rules: 'closed' } },
        { id: 'Patient.identifier:owned', path: 'Patient.identifier', sliceName: 'owned', min: 1, max: '1',
          type: [{ code: 'Identifier', profile: [targetUrl] }] },
      ] } };
      const identifierProfile = (system: string): StructureDefinition => ({ ...definition(targetUrl, 0), type: 'Identifier', kind: 'complex-type',
        snapshot: { element: [{ id: 'Identifier', path: 'Identifier' },
          { id: 'Identifier.system', path: 'Identifier.system', min: 1, max: '1', type: [{ code: 'uri' }], fixedUri: system }] } });
      await writePackage('example.referrer', '3.0.0', source, { 'example.dependency': '1.0.0' });
      await writePackage('example.dependency', '1.0.0', identifierProfile('https://example.test/valid'));
      await writePackage('example.dependency', '2.0.0', identifierProfile('https://example.test/other'));
      const loader = new StructureDefinitionLoader(root, root, { autoDownload: false, prewarmProfileSource: false });
      const profile = await loader.loadProfile(`${parentUrl}|7.0.0`, 'R4');
      if (!profile) throw new Error('Actual slicing source not loaded');
      const slicing = new SlicingValidator();
      slicing.setTypeProfileResolver((url, family, parent) => loader.loadReferencedProfile(url, parent, family));
      const instance = { system: 'https://example.test/valid', value: 'fixture' };
      for (const release of ['1.0.0', '9.0.0', '2.0.0', '1.0.0']) {
        loader.setPackageVersionPins({ 'example.dependency': release });
        for (let repeat = 0; repeat < 2; repeat++) {
          const issues = await slicing.validateSlicing([instance], 'Patient.identifier', profile);
          expect(issues.some(issue => issue.code === 'profile-reference-unavailable')).toBe(release === '9.0.0');
          expect(issues.some(issue => ['profile-slice-pattern-mismatch', 'profile-slice-min-cardinality', 'profile-slice-closed-unmatched']
            .includes(issue.code ?? ''))).toBe(release === '2.0.0');
        }
      }
    });

  });
});

describe("profile-reference-inventory", () => {
  const roots: string[] = [];
  const parentUrl = 'https://inventory.test/StructureDefinition/Parent';
  const firstUrl = 'https://inventory.test/StructureDefinition/First';
  const secondUrl = 'https://inventory.test/StructureDefinition/Second';
  const definition = (url: string, min = 0): StructureDefinition => ({ resourceType: 'StructureDefinition',
    url, version: '7.0.0', fhirVersion: '4.0.1', name: 'InventoryPatient', type: 'Patient',
    status: 'active', abstract: false, kind: 'resource', snapshot: { element: [
      { id: 'Patient', path: 'Patient', min: 0, max: '*' },
      { id: 'Patient.active', path: 'Patient.active', min, max: '1', type: [{ code: 'boolean' }] },
    ] } });
  const settings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
  settings.terminologyServers = []; settings.advisorRules = [];
  afterEach(async () => {
    vi.restoreAllMocks(); setProfileSource({}); clearCanonicalPinCaches(); clearProfileReferenceFallbackCatalog();
    await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
  });
  async function directory() {
    const root = await fs.mkdtemp(join(tmpdir(), 'records-inventory-')); roots.push(root); return fs.realpath(root);
  }
  async function packageFolder(root: string, name: string, profiles: StructureDefinition[], indexed: boolean, dependencies = {}, release = '1.0.0') {
    const folder = join(root, `${name}#${release}`, 'package'); await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(join(folder, 'package.json'), JSON.stringify({ name, version: release, dependencies, fhirVersions: ['4.0.1'] }));
    for (const [position, profile] of profiles.entries()) await fs.writeFile(join(folder, `StructureDefinition-${position}.json`), JSON.stringify(profile));
    if (indexed) await fs.writeFile(join(folder, '.index.json'), JSON.stringify({ files: profiles.map((profile, position) => ({
      resourceType: 'StructureDefinition', url: profile.url, version: profile.version, filename: `StructureDefinition-${position}.json`,
    })) }));
    return folder;
  }
  async function fixture() {
    const root = await directory();
    await packageFolder(root, 'example.owner', [definition(parentUrl)], true, { 'example.targets': '1.0.0' });
    const targetFolder = await packageFolder(root, 'example.targets', [definition(firstUrl, 0), definition(secondUrl, 1)], false);
    await fs.writeFile(join(targetFolder, '.index.json'), JSON.stringify({ files: [] }));
    await fs.writeFile(join(targetFolder, 'Bundle.json'), JSON.stringify({ resourceType: 'Bundle', entry: [{ marker: 'synthetic' }] }));
    const loader = new StructureDefinitionLoader(root, root, { autoDownload: false, prewarmProfileSource: false });
    await loader.waitForInitialization();
    const parent = await loader.loadProfile(`${parentUrl}|7.0.0`, 'R4');
    if (!parent) throw new Error('Actual package parent was not loaded');
    return { root, loader, parent, targetFolder };
  }
  const min = (profile: StructureDefinition | null) => profile?.snapshot?.element[1].min;
  const unavailable = { name: 'ProfileReferenceUnavailableError', receipt: {
    source: { name: 'example.owner', version: '1.0.0' }, dependency: { name: 'example.targets', version: '1.0.0' },
  } };

  describe('actual profile inventories within one validation request', () => {
    it('shares admitted SDK batch metadata and continues host admission and profile checks on every call', async () => {
      const { root, targetFolder } = await fixture();
      const parentFolder = join(root, 'example.owner#1.0.0', 'package');
      await fs.writeFile(join(parentFolder, 'StructureDefinition-0.json'), JSON.stringify({
        ...definition(parentUrl), baseDefinition: secondUrl, snapshot: undefined,
        differential: { element: [{ id: 'Patient', path: 'Patient' }] },
      }));
      await packageFolder(root, 'hl7.fhir.r4.core', [{ ...definition('http://hl7.org/fhir/StructureDefinition/Patient'),
        version: '4.0.1' }], true, {}, '4.0.1');
      const admission = vi.fn(async () => {}), profileCheck = vi.fn(async () => {});
      setProfileSource({ assertTerminologySnapshot: admission, assertSnapshotProfileClaims: async () => {},
        assertSnapshotProfile: profileCheck });
      const frozenSettings = structuredClone(settings);
      frozenSettings.terminologyResolution!.snapshot = { sha256: 'a'.repeat(64) };
      const validator = new RecordsValidator({ packageCachePath: root, bundledProfilesPath: root,
        autoDownload: false, prewarmProfileSource: false, enableCaching: false, terminologyPackageDirectories: [] });
      await validator.waitForInitialization();
      const reads = observePackageFileReads();
      const publish = vi.fn(() => { expect(isPackageCatalogPreparationActive()).toBe(false); });
      const batch = () => validator.validateBatch([{ resourceType: 'Patient', id: 'synthetic-batch' }], {
        profileUrl: `${parentUrl}|7.0.0`, settings: frozenSettings, fhirVersion: 'R4',
        aspects: ['structural', 'profile'], onResourceValidated: publish,
      });
      await batch();
      const firstCheckCount = profileCheck.mock.calls.length;
      await batch();
      expect(reads.filter(name => resolve(name) === resolve(join(targetFolder, 'Bundle.json')))).toHaveLength(1);
      expect(admission).toHaveBeenCalledTimes(2);
      expect(publish).toHaveBeenCalledTimes(2);
      expect(profileCheck.mock.calls.length).toBeGreaterThan(firstCheckCount);
      profileCheck.mockRejectedValueOnce(new Error('snapshot profile changed'));
      await expect(batch()).rejects.toThrow('snapshot profile changed');
    });
    it('reuses admitted generation metadata across callback batches but still verifies selected file bytes', async () => {
      const { loader, parent, targetFolder } = await fixture();
      const generation = new ImmutableProfileMetadataScope();
      const read = () => generation.run(loader.getDependencyCaptureScope(), () => withBatchProfileMetadataCache(() =>
        withProfileReferenceInventorySnapshot(() => loader.loadReferencedProfile(firstUrl, parent, 'R4'))));
      const reads = observePackageFileReads();
      expect(min(await read())).toBe(0);
      expect(min(await read())).toBe(0);
      const inventoryReads = () => reads.filter(name => resolve(name) === resolve(join(targetFolder, 'Bundle.json'))).length;
      expect(inventoryReads()).toBe(1);
      await fs.writeFile(join(targetFolder, 'StructureDefinition-0.json'), JSON.stringify(definition(firstUrl, 2)));
      await expect(read()).rejects.toMatchObject({ receipt: { cause: 'source-changed' } });
      loader.clearCache();
      expect(min(await read())).toBe(2);
      expect(inventoryReads()).toBe(2);
    });
    it('keeps the first package read separate from concurrent and later snapshot readers', async () => {
      const { loader, parent } = await fixture();
      await withProfileReferenceInventorySnapshot(async () => {
        const [first, concurrent] = await Promise.all([
          loader.loadReferencedProfile(firstUrl, parent, 'R4'),
          loader.loadReferencedProfile(firstUrl, parent, 'R4'),
        ]);
        expect(min(first)).toBe(0);
        expect(min(concurrent)).toBe(0);
        first!.snapshot!.element[1].min = 7;
        expect(min(concurrent)).toBe(0);
        const later = await loader.loadReferencedProfile(firstUrl, parent, 'R4');
        expect(min(later)).toBe(0);
        later!.snapshot!.element[1].min = 8;
        expect(min(await loader.loadReferencedProfile(firstUrl, parent, 'R4'))).toBe(0);
      });
      expect(min(await withProfileReferenceInventorySnapshot(() =>
        loader.loadReferencedProfile(firstUrl, parent, 'R4')))).toBe(0);
    });

    it('reuses a complete fallback catalog across requests and clears it with the loader', async () => {
      const { loader, parent, targetFolder } = await fixture();
      const reads = observePackageFileReads();
      expect(min(await withProfileReferenceInventorySnapshot(() => loader.loadReferencedProfile(firstUrl, parent, 'R4')))).toBe(0);
      expect(min(await withProfileReferenceInventorySnapshot(() => loader.loadReferencedProfile(secondUrl, parent, 'R4')))).toBe(1);
      const count = () => reads.filter(name => resolve(name) === resolve(join(targetFolder, 'Bundle.json'))).length;
      expect(count()).toBe(1);
      loader.clearCache();
      expect(min(await withProfileReferenceInventorySnapshot(() => loader.loadReferencedProfile(firstUrl, parent, 'R4')))).toBe(0);
      expect(count()).toBe(2);
    });

    it('keeps callback-batch scans separate from the cross-batch catalog', async () => {
      const { loader, parent, targetFolder } = await fixture();
      const reads = observePackageFileReads();
      expect(min(await withBatchProfileMetadataCache(() => withProfileReferenceInventorySnapshot(() =>
        loader.loadReferencedProfile(firstUrl, parent, 'R4'))))).toBe(0);
      expect(min(await withProfileReferenceInventorySnapshot(() => loader.loadReferencedProfile(secondUrl, parent, 'R4')))).toBe(1);
      const count = reads.filter(name => resolve(name) === resolve(join(targetFolder, 'Bundle.json'))).length;
      expect(count).toBe(2);
    });

    it('does not repopulate a cleared catalog from a scan already in flight', async () => {
      const { targetFolder } = await fixture();
      const reads = observePackageFileReads();
      const readdir = fs.readdir.bind(fs);
      let enter!: () => void;
      let release!: () => void;
      const entered = new Promise<void>(resolveEntered => { enter = resolveEntered; });
      const blocked = new Promise<void>(resolveBlocked => { release = resolveBlocked; });
      let delayed = false;
      vi.spyOn(fs, 'readdir').mockImplementation(async (...args) => {
        const result = await readdir(...args);
        if (!delayed && resolve(String(args[0])) === resolve(targetFolder)) {
          delayed = true;
          enter();
          await blocked;
        }
        return result;
      });
      const first = readFallbackInventory(targetFolder);
      await entered;
      clearProfileReferenceFallbackCatalog();
      release();
      expect((await first).status).toBe('read');
      expect((await readFallbackInventory(targetFolder)).status).toBe('read');
      expect(reads.filter(name => resolve(name) === resolve(join(targetFolder, 'Bundle.json')))).toHaveLength(2);
    });

    it('rebuilds the catalog after in-place content changes or new unindexed files', async () => {
      const { loader, parent, targetFolder } = await fixture();
      expect(min(await withProfileReferenceInventorySnapshot(() => loader.loadReferencedProfile(firstUrl, parent, 'R4')))).toBe(0);
      await fs.writeFile(join(targetFolder, 'StructureDefinition-1.json'), JSON.stringify(definition(secondUrl, 0)));
      expect(min(await withProfileReferenceInventorySnapshot(() => loader.loadReferencedProfile(secondUrl, parent, 'R4')))).toBe(0);
      const addedUrl = 'https://inventory.test/StructureDefinition/Added';
      await fs.writeFile(join(targetFolder, 'StructureDefinition-added.json'), JSON.stringify(definition(addedUrl, 1)));
      expect(min(await withProfileReferenceInventorySnapshot(() => loader.loadReferencedProfile(addedUrl, parent, 'R4')))).toBe(1);
      await fs.writeFile(join(targetFolder, 'broken.json'), '{broken');
      await expect(withProfileReferenceInventorySnapshot(() => loader.loadReferencedProfile('https://inventory.test/absent', parent, 'R4')))
        .rejects.toMatchObject({ name: 'ProfileReferenceUnavailableError', receipt: { cause: 'resource-unreadable' } });
    });
    it('shares an index-miss scan for distinct canonicals, preserves actual P/N and detaches returned definitions', async () => {
      const { loader, parent, targetFolder } = await fixture();
      const reads = observePackageFileReads(); const snapshot = createValidationDependencySnapshot();
      await snapshot.run(async () => {
        const first = await loader.loadReferencedProfile(firstUrl, parent, 'R4'); expect(min(first)).toBe(0);
        first!.snapshot!.element[1].min = 9;
        expect(min(await loader.loadReferencedProfile(secondUrl, parent, 'R4'))).toBe(1);
        expect(min(await loader.loadReferencedProfile(firstUrl, parent, 'R4'))).toBe(0);
      });
      const count = (file: string) => reads.filter(name => resolve(name) === resolve(join(targetFolder, file))).length;
      expect(count('Bundle.json')).toBe(1);
      expect(count('.index.json')).toBe(1);
      expect(count('StructureDefinition-0.json')).toBe(2);
      expect(count('StructureDefinition-1.json')).toBe(2);
      expect(snapshot.evidence().status).toBe('captured');
    });
    it('returns typed unknown for changed selected bytes with equal identity, and reads the change in a fresh request', async () => {
      const { loader, parent, targetFolder } = await fixture(); const snapshot = createValidationDependencySnapshot();
      await snapshot.run(async () => {
        expect(min(await loader.loadReferencedProfile(firstUrl, parent, 'R4'))).toBe(0);
        await fs.writeFile(join(targetFolder, 'StructureDefinition-1.json'), JSON.stringify(definition(secondUrl, 0)));
        await expect(loader.loadReferencedProfile(secondUrl, parent, 'R4')).rejects.toMatchObject({
          ...unavailable, receipt: { ...unavailable.receipt, cause: 'source-changed' },
        });
      });
      expect(min(await withProfileReferenceInventorySnapshot(() => loader.loadReferencedProfile(secondUrl, parent, 'R4')))).toBe(0);
    });
    it('keeps a selected file change visible as unknown across resources sharing batch metadata', async () => {
      const { loader, parent, targetFolder } = await fixture();
      await withBatchProfileMetadataCache(async () => {
        expect(min(await withProfileReferenceInventorySnapshot(() => loader.loadReferencedProfile(firstUrl, parent, 'R4')))).toBe(0);
        await fs.writeFile(join(targetFolder, 'StructureDefinition-1.json'), JSON.stringify(definition(secondUrl, 0)));
        await expect(withProfileReferenceInventorySnapshot(() => loader.loadReferencedProfile(secondUrl, parent, 'R4')))
          .rejects.toMatchObject({ ...unavailable, receipt: { ...unavailable.receipt, cause: 'source-changed' } });
      });
      expect(min(await withProfileReferenceInventorySnapshot(() => loader.loadReferencedProfile(secondUrl, parent, 'R4')))).toBe(0);
    });
    it('keeps targeted index hits independent of malformed unindexed files while an index miss remains unknown', async () => {
      const { loader, parent, targetFolder } = await fixture();
      await fs.writeFile(join(targetFolder, '.index.json'), JSON.stringify({ files: [{ resourceType: 'StructureDefinition',
        url: firstUrl, version: '7.0.0', filename: 'StructureDefinition-0.json' }] }));
      await fs.writeFile(join(targetFolder, 'broken.json'), '{broken');
      await createValidationDependencySnapshot().run(async () => {
        expect(min(await loader.loadReferencedProfile(firstUrl, parent, 'R4'))).toBe(0);
        await expect(loader.loadReferencedProfile(secondUrl, parent, 'R4')).rejects.toMatchObject({
          ...unavailable, receipt: { ...unavailable.receipt, cause: 'resource-unreadable' },
        });
      });
    });
    it.each([false, true])('refuses to rebase a package-directory symlink after captured files (indexed=%s)', async indexed => {
      const { loader, parent, root, targetFolder } = await fixture();
      if (indexed) await fs.writeFile(join(targetFolder, '.index.json'), JSON.stringify({ files: [firstUrl, secondUrl].map((url, position) => ({
        resourceType: 'StructureDefinition', url, version: '7.0.0', filename: `StructureDefinition-${position}.json`,
      })) }));
      const oldFolder = join(root, 'old-targets'); const replacement = await directory();
      await fs.writeFile(join(replacement, 'StructureDefinition-1.json'), JSON.stringify(definition(secondUrl, 0)));
      await createValidationDependencySnapshot().run(async () => {
        expect(min(await loader.loadReferencedProfile(firstUrl, parent, 'R4'))).toBe(0);
        await fs.rename(targetFolder, oldFolder); await fs.symlink(replacement, targetFolder, 'dir');
        await expect(loader.loadReferencedProfile(secondUrl, parent, 'R4')).rejects.toMatchObject({
          ...unavailable, receipt: { ...unavailable.receipt, cause: 'source-changed' },
        });
      });
    });
    it('refuses a cached example directory retargeted outside its original package before a different canonical lookup', async () => {
      const { loader, parent, targetFolder } = await fixture();
      await fs.rm(join(targetFolder, 'StructureDefinition-0.json')); await fs.rm(join(targetFolder, 'StructureDefinition-1.json'));
      const example = join(targetFolder, 'example'); await fs.mkdir(example);
      await fs.writeFile(join(example, '.index.json'), JSON.stringify({ files: [{ resourceType: 'StructureDefinition',
        url: firstUrl, filename: 'StructureDefinition-0.json' }] }));
      await fs.writeFile(join(example, 'StructureDefinition-0.json'), JSON.stringify(definition(firstUrl)));
      const foreign = await directory(); await fs.writeFile(join(foreign, 'StructureDefinition-1.json'), JSON.stringify(definition(secondUrl)));
      await createValidationDependencySnapshot().run(async () => {
        expect(min(await loader.loadReferencedProfile(firstUrl, parent, 'R4'))).toBe(0);
        await fs.rm(example, { recursive: true }); await fs.symlink(foreign, example, 'dir');
        await expect(loader.loadReferencedProfile(secondUrl, parent, 'R4')).rejects.toMatchObject({
          ...unavailable, receipt: { ...unavailable.receipt, cause: 'source-changed' },
        });
      });
    });
    it('separates new loader owners within an explicit snapshot', async () => {
      const { loader, parent, targetFolder } = await fixture();
      await createValidationDependencySnapshot().run(async () => {
        expect(min(await loader.loadReferencedProfile(firstUrl, parent, 'R4'))).toBe(0);
        await fs.writeFile(join(targetFolder, 'StructureDefinition-1.json'), JSON.stringify(definition(secondUrl, 0)));
        loader.setPackageVersionPins({ 'example.targets': '1.0.0' });
        expect(min(await loader.loadReferencedProfile(secondUrl, parent, 'R4'))).toBe(0);
      });
    });
    it.each(['single', 'multi'] as const)('creates fresh resource captures for public %s calls and retains an explicit outer capture', async api => {
      const { root, targetFolder } = await fixture();
      const core = { ...definition('http://hl7.org/fhir/StructureDefinition/Patient'), version: '4.0.1' };
      const coreFolder = await packageFolder(root, 'hl7.fhir.r4.core', [core], true, {}, '4.0.1');
      await fs.rename(join(coreFolder, 'StructureDefinition-0.json'), join(coreFolder, 'StructureDefinition-Patient.json'));
      await fs.writeFile(join(coreFolder, '.index.json'), JSON.stringify({ files: [{ resourceType: 'StructureDefinition',
        url: core.url, version: core.version, filename: 'StructureDefinition-Patient.json' }] }));
      const parentFolder = join(root, 'example.owner#1.0.0', 'package');
      const parent = { ...definition(parentUrl), baseDefinition: secondUrl, snapshot: undefined,
        differential: { element: [{ id: 'Patient', path: 'Patient' }] } };
      await fs.writeFile(join(parentFolder, 'StructureDefinition-0.json'), JSON.stringify(parent));
      const validator = new RecordsValidator({ packageCachePath: root, bundledProfilesPath: root, autoDownload: false,
        prewarmProfileSource: false, enableCaching: false, terminologyPackageDirectories: [] });
      await validator.waitForInitialization();
      const run = async () => {
        const resource = { resourceType: 'Patient' };
        return api === 'single' ? validator.validate(resource, `${parentUrl}|7.0.0`, 'R4', settings)
          : (await validator.validateAspects(resource, { aspects: ['structural', 'profile'], profileUrl: `${parentUrl}|7.0.0`,
            settings, fhirVersion: 'R4' })).aspects.flatMap(aspect => aspect.issues);
      };
      const hasMin = (issues: Awaited<ReturnType<typeof run>>) => issues.some(issue => issue.code === 'structural-cardinality-min' && issue.path === 'Patient.active');
      const hasUnknown = (issues: Awaited<ReturnType<typeof run>>) => issues.some(issue => issue.details?.validationComplete === false);
      for (const requirement of [1, 0, 'broken', 1] as const) {
        await fs.writeFile(join(targetFolder, 'StructureDefinition-1.json'), requirement === 'broken' ? '{broken' : JSON.stringify(definition(secondUrl, requirement)));
        const issues = await run(); expect(hasMin(issues)).toBe(requirement === 1); expect(hasUnknown(issues)).toBe(requirement === 'broken');
      }
      await createValidationDependencySnapshot().run(async () => {
        expect(hasMin(await run())).toBe(true);
        await fs.writeFile(join(targetFolder, 'StructureDefinition-1.json'), JSON.stringify(definition(secondUrl, 0)));
        expect(hasMin(await run())).toBe(true);
      });
      expect(hasMin(await run())).toBe(false);
    });
    it('keeps root operation captures isolated while an explicitly supplied snapshot keeps its evidence and limits', async () => {
      const read = () => captureValidationDependency('profile', 'resource-boundary-control', 'same', async () => ({ marker: ++sequence }));
      let sequence = 0;
      const calls = await Promise.all([withProfileReferenceInventorySnapshot(read), withProfileReferenceInventorySnapshot(read)]);
      expect(calls.map(call => call.marker).sort()).toEqual([1, 2]);
      const outer = createValidationDependencySnapshot();
      await outer.run(async () => {
        expect(await withProfileReferenceInventorySnapshot(read)).toEqual({ marker: 3 });
        expect(await withProfileReferenceInventorySnapshot(read)).toEqual({ marker: 3 });
      });
      expect(outer.evidence()).toMatchObject({ status: 'captured', profileCount: 1 });
    });
    it('leaves ordinary profile and terminology lookups outside the implicit inventory capture', async () => {
      let sequence = 0;
      const read = (kind: 'profile' | 'terminology') => captureValidationDependency(kind,
        kind === 'profile' ? 'load-profile' : 'loadCodeSystem', 'same', async () => ({ marker: ++sequence }));
      await withProfileReferenceInventorySnapshot(async () => {
        expect(await read('profile')).toEqual({ marker: 1 }); expect(await read('profile')).toEqual({ marker: 2 });
        expect(await read('terminology')).toEqual({ marker: 3 }); expect(await read('terminology')).toEqual({ marker: 4 });
      });
      const outer = createValidationDependencySnapshot();
      await outer.run(async () => {
        expect(await withProfileReferenceInventorySnapshot(() => read('terminology'))).toEqual({ marker: 5 });
        expect(await withProfileReferenceInventorySnapshot(() => read('terminology'))).toEqual({ marker: 5 });
      });
      expect(outer.evidence()).toMatchObject({ status: 'unattested', terminologyCount: 1, profileCount: 0 });
    });
    it('retains the explicit entry limit and fails visibly instead of truncating dependencies', async () => {
      const outer = createValidationDependencySnapshot();
      await outer.run(async () => {
        for (let key = 0; key < 4096; key++) await captureValidationDependency('profile', 'inventory-limit-control', key, async () => key);
        await expect(withProfileReferenceInventorySnapshot(() => captureValidationDependency('profile',
          'inventory-limit-control', 4096, async () => 4096))).rejects.toThrow('Validation dependency snapshot is too large');
      });
      expect(outer.evidence()).toMatchObject({ status: 'unattested', profileCount: 4096, reason: expect.stringContaining('entry limit') });
    });

    it('skips per-file stat/readdir on warm hits for large watched directories and detects additions, directory symlinks, and watch invalidation', async () => {
      const root = await directory();
      const folder = join(root, 'example.large#1.0.0', 'package');
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(join(folder, 'package.json'), JSON.stringify({ name: 'example.large', version: '1.0.0', fhirVersions: ['4.0.1'] }));
      for (let i = 0; i < 70; i++) {
        await fs.writeFile(join(folder, `StructureDefinition-${i}.json`), JSON.stringify(definition(`https://large.test/StructureDefinition/P${i}`, i)));
      }
      const first = await readFallbackInventory(folder);
      expect(first.status).toBe('read');
      if (first.status !== 'read') return;
      expect(first.profiles).toHaveLength(70);

      const readdirSpy = vi.spyOn(fs, 'readdir');
      const lstatSpy = vi.spyOn(fs, 'lstat');
      const second = await readFallbackInventory(folder);
      expect(second).toEqual(first);
      expect(readdirSpy).not.toHaveBeenCalled();
      expect(lstatSpy).not.toHaveBeenCalled();

      // Adding a file updates directorySignature synchronously and triggers rescan.
      const addedUrl = 'https://large.test/StructureDefinition/Added';
      await fs.writeFile(join(folder, 'StructureDefinition-added.json'), JSON.stringify(definition(addedUrl, 1)));
      const third = await readFallbackInventory(folder);
      expect(third.status).toBe('read');
      if (third.status === 'read') {
        expect(third.profiles).toHaveLength(71);
        expect(third.profiles.some(p => p.sd.url === addedUrl)).toBe(true);
      }

      // Replacing the directory with a symlink is detected synchronously via realpath.
      const oldFolder = join(root, 'old-large');
      const replacement = await directory();
      await fs.writeFile(join(replacement, 'StructureDefinition-0.json'), JSON.stringify(definition('https://large.test/StructureDefinition/Replaced', 0)));
      await fs.rename(folder, oldFolder);
      await fs.symlink(replacement, folder, 'dir');
      const fourth = await readFallbackInventory(folder);
      expect(fourth.status).toBe('read');
      if (fourth.status === 'read') {
        expect(fourth.profiles.map(p => p.sd.url)).toEqual(['https://large.test/StructureDefinition/Replaced']);
      }
    });

    it('reuses an already-populated cross-batch catalog inside withBatchProfileMetadataCache without re-scanning', async () => {
      const { loader, parent, targetFolder } = await fixture();
      const reads = observePackageFileReads();
      expect(min(await withProfileReferenceInventorySnapshot(() => loader.loadReferencedProfile(firstUrl, parent, 'R4')))).toBe(0);
      expect(min(await withBatchProfileMetadataCache(() => withProfileReferenceInventorySnapshot(() =>
        loader.loadReferencedProfile(secondUrl, parent, 'R4'))))).toBe(1);
      const count = reads.filter(name => resolve(name) === resolve(join(targetFolder, 'Bundle.json'))).length;
      expect(count).toBe(1);
    });

  });
});

describe("profile-reference-inventory-budget", () => {
  const roots: string[] = [];
  const sourceUrl = 'https://budget.test/StructureDefinition/Source';
  const url = (name: string) => `https://budget.test/StructureDefinition/${name}`;
  afterEach(async () => {
    setProfileSource({}); clearCanonicalPinCaches();
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });
  function definition(canonical: string, type: string): StructureDefinition {
    return { resourceType: 'StructureDefinition', url: canonical, version: '7.0.0', fhirVersion: '4.0.1',
      name: 'BudgetFixture', kind: type === 'Patient' ? 'resource' : 'complex-type', abstract: false, status: 'active', type };
  }

  it.each(['single', 'multi'] as const)('keeps genuine membership and exposes the unchanged profile capture byte limit through %s', async api => {
    const root = await mkdtemp(join(tmpdir(), 'records-inventory-budget-')); roots.push(root);
    const folder = join(root, 'example.budget#1.0.0', 'package'); await mkdir(folder, { recursive: true });
    const source = { ...definition(sourceUrl, 'Patient'), snapshot: { element: [
      { id: 'Patient', path: 'Patient' },
      { id: 'Patient.active', path: 'Patient.active', min: 1, max: '1', type: [{ code: 'boolean' }] },
      { id: 'Patient.identifier', path: 'Patient.identifier', min: 0, max: '*', type: [{ code: 'Identifier' }],
        slicing: { discriminator: [{ type: 'profile' as const, path: '$this' }], rules: 'closed' as const } },
      { id: 'Patient.identifier:owned', path: 'Patient.identifier', sliceName: 'owned', min: 1, max: '1',
        type: [{ code: 'Identifier', profile: ['A', 'B', 'C'].map(url) }] },
    ] } };
    const targets = ['A', 'B', 'C'].map(name => ({ ...definition(url(name), 'Identifier'), snapshot: { element: [
      { id: 'Identifier', path: 'Identifier' },
      { id: 'Identifier.system', path: 'Identifier.system', min: 1, max: '1', fixedUri: `https://budget.test/${name}`, type: [{ code: 'uri' }] },
    ] } }));
    const profiles = [source, ...targets];
    await writeFile(join(folder, 'package.json'), JSON.stringify({ name: 'example.budget', version: '1.0.0', fhirVersions: ['4.0.1'] }));
    await writeFile(join(folder, '.index.json'), JSON.stringify({ files: profiles.map((profile, position) => ({
      resourceType: 'StructureDefinition', url: profile.url, version: profile.version, filename: `StructureDefinition-${position}.json`,
    })) }));
    const writeTargets = async (large: boolean) => {
      for (const [position, profile] of targets.entries()) await writeFile(join(folder, `StructureDefinition-${position + 1}.json`),
        JSON.stringify({ ...profile, ...(large ? { description: 'synthetic'.padEnd(23 * 1024 * 1024, 'x') } : {}) }));
    };
    await writeFile(join(folder, 'StructureDefinition-0.json'), JSON.stringify(source)); await writeTargets(false);
    const validator = new RecordsValidator({ packageCachePath: root, bundledProfilesPath: root, autoDownload: false,
      prewarmProfileSource: false, terminologyPackageDirectories: [], enableCaching: false });
    await validator.waitForInitialization();
    const settings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4); settings.terminologyServers = []; settings.advisorRules = [];
    const run = async (system: string, active = true) => {
      const resource = { resourceType: 'Patient', ...(active ? { active: false } : {}), identifier: [{ system: `https://budget.test/${system}`, value: 'synthetic' }] };
      return api === 'single' ? validator.validate(resource, `${sourceUrl}|7.0.0`, 'R4', settings)
        : (await validator.validateAspects(resource, { profileUrl: `${sourceUrl}|7.0.0`, fhirVersion: 'R4',
          aspects: ['structural', 'profile'], settings })).aspects.flatMap(aspect => aspect.issues);
    };
    const failures = ['profile-slice-min-cardinality', 'profile-slice-closed-unmatched'];
    expect((await run('C')).some(issue => failures.includes(issue.code ?? ''))).toBe(false);
    expect((await run('none')).some(issue => failures.includes(issue.code ?? ''))).toBe(true);
    await writeTargets(true); validator.getSdLoader().clearCache();
    const unknown = await run('C', false);
    expect(unknown).toContainEqual(expect.objectContaining({ code: 'profile-reference-unavailable',
      details: expect.objectContaining({ validationComplete: false, validationStatus: 'incomplete',
        source: { name: 'example.budget', version: '1.0.0' }, cause: 'dependency-snapshot-limit' }) }));
    expect(unknown).toContainEqual(expect.objectContaining({ code: 'structural-cardinality-min', path: 'Patient.active' }));
    expect(unknown.some(issue => failures.includes(issue.code ?? ''))).toBe(false);
  }, 60_000);

  it.each(['single', 'multi'] as const)('keeps unscoped host profiles outside implicit budgets and exposes explicit limits through %s', async api => {
    const root = await mkdtemp(join(tmpdir(), 'records-host-budget-')); roots.push(root);
    const source = { ...definition(sourceUrl, 'Patient'), snapshot: { element: [
      { id: 'Patient', path: 'Patient' },
      { id: 'Patient.active', path: 'Patient.active', min: 1, max: '1', type: [{ code: 'boolean' }] },
      { id: 'Patient.identifier', path: 'Patient.identifier', min: 0, max: '*', type: [{ code: 'Identifier' }],
        slicing: { discriminator: [{ type: 'profile' as const, path: '$this' }], rules: 'closed' as const } },
      { id: 'Patient.identifier:owned', path: 'Patient.identifier', sliceName: 'owned', min: 1, max: '1',
        type: [{ code: 'Identifier', profile: ['A', 'B', 'C'].map(url) }] },
    ] } };
    const targets = ['A', 'B', 'C'].map(name => ({ ...definition(url(name), 'Identifier'),
      description: 'synthetic'.padEnd(23 * 1024 * 1024, 'x'), snapshot: { element: [
        { id: 'Identifier', path: 'Identifier' },
        { id: 'Identifier.system', path: 'Identifier.system', min: 1, max: '1', fixedUri: `https://budget.test/${name}`, type: [{ code: 'uri' }] },
      ] } }));
    const profiles = new Map([source, ...targets].map(profile => [profile.url, profile]));
    setProfileSource({ findByUrl: async canonical => profiles.get(canonical.split('|')[0]) ?? null });
    const validator = new RecordsValidator({ packageCachePath: root, bundledProfilesPath: root, autoDownload: false,
      prewarmProfileSource: false, terminologyPackageDirectories: [], enableCaching: false });
    await validator.waitForInitialization();
    const settings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4); settings.terminologyServers = []; settings.advisorRules = [];
    const run = async (system: string, active = true) => {
      const resource = { resourceType: 'Patient', ...(active ? { active: false } : {}), identifier: [{ system: `https://budget.test/${system}`, value: 'synthetic' }] };
      return api === 'single' ? validator.validate(resource, `${sourceUrl}|7.0.0`, 'R4', settings)
        : (await validator.validateAspects(resource, { profileUrl: `${sourceUrl}|7.0.0`, fhirVersion: 'R4',
          aspects: ['structural', 'profile'], settings })).aspects.flatMap(aspect => aspect.issues);
    };
    const failures = ['profile-slice-min-cardinality', 'profile-slice-closed-unmatched'];
    const positive = await run('C');
    expect(positive.some(issue => failures.includes(issue.code ?? ''))).toBe(false);
    expect(positive.some(issue => issue.details?.validationComplete === false)).toBe(false);
    const negative = await run('none');
    expect(negative.some(issue => failures.includes(issue.code ?? ''))).toBe(true);
    expect(negative.some(issue => issue.details?.validationComplete === false)).toBe(false);
    validator.getSdLoader().clearCache();
    const outer = createValidationDependencySnapshot();
    const unknown = await outer.run(() => run('C', false));
    const limit = unknown.find(issue => issue.code === 'profile-reference-unavailable' && issue.details?.cause === 'dependency-snapshot-limit');
    expect(limit).toMatchObject({ details: { validationComplete: false, validationStatus: 'incomplete' } });
    expect(limit?.details).not.toHaveProperty('source'); expect(limit?.details).not.toHaveProperty('dependency');
    expect(unknown).toContainEqual(expect.objectContaining({ code: 'structural-cardinality-min', path: 'Patient.active' }));
    expect(unknown.some(issue => failures.includes(issue.code ?? ''))).toBe(false);
    expect(outer.evidence().status).toBe('unattested');
  }, 60_000);
});

describe("snapshot-cache-dependency-parity", () => {
  function definition(url: string): StructureDefinition {
    return { resourceType: 'StructureDefinition', url, version: '1.0.0', name: 'Patient',
      status: 'active', kind: 'resource', abstract: false, type: 'Patient', fhirVersion: '4.0.1' };
  }

  function fixture(includeTypeProfile = true) {
    const child = { ...definition('http://example.test/Patient'),
      baseDefinition: 'http://example.test/BasePatient',
      differential: { element: [{ id: 'Patient.active', path: 'Patient.active', min: 1 }] } };
    recordProfilePackageProvenance(child, 'example.child#1.0.0', '/synthetic/child/package');
    let baseDirectory = '/synthetic/base-a/package';
    let baseMin = 0;
    let owner = {};
    const loadReferencedProfile = vi.fn(async () => {
      const base = { ...definition(child.baseDefinition), snapshot: { element: [
        { id: 'Patient', path: 'Patient', min: 0, max: '*' },
        { id: 'Patient.name', path: 'Patient.name', min: baseMin, max: '*', type: [{ code: 'HumanName', profile: includeTypeProfile ? ['http://example.test/Name'] : [] }] },
        { id: 'Patient.active', path: 'Patient.active', min: 0, max: '1', type: [{ code: 'boolean' }] },
      ] } };
      recordProfilePackageProvenance(base, 'example.base#1.0.0', baseDirectory);
      return base;
    });
    const loader = { loadReferencedProfile, getDependencyCaptureScope: () => owner } as unknown as StructureDefinitionLoader;
    return { child, generator: new SnapshotGenerator(loader), loadReferencedProfile,
      changeBase: (minimum: number) => { baseMin = minimum; },
      changeAuthority: () => { baseDirectory = '/synthetic/base-b/package'; },
      changeOwner: () => { owner = {}; },
    };
  }

  describe('generated package snapshots retain their complete dependency basis', () => {
    it('reuses a prepared snapshot only after rereading unchanged dependencies, and detaches returned elements', async () => {
      const { generator, child, loadReferencedProfile } = fixture();
      const first = await generator.generateSnapshot(child, { fhirVersion: 'R4' });
      first.find(element => element.path === 'Patient.active')!.min = 0;
      const second = await generator.generateSnapshot(child, { fhirVersion: 'R4' });
      expect(second.find(element => element.path === 'Patient.active')?.min).toBe(1);
      second.find(element => element.path === 'Patient.active')!.min = 2;
      expect((await generator.generateSnapshot(child, { fhirVersion: 'R4' }))
        .find(element => element.path === 'Patient.active')?.min).toBe(1);
      expect(loadReferencedProfile).toHaveBeenCalledTimes(3);
      expect(generator.getCacheStats().size).toBe(1);
    });

    it('rebuilds when parent bytes change at the same canonical and package version', async () => {
      const { generator, child, changeBase } = fixture();
      expect((await generator.generateSnapshot(child)).find(element => element.path === 'Patient.name')?.min).toBe(0);
      changeBase(1);
      expect((await generator.generateSnapshot(child)).find(element => element.path === 'Patient.name')?.min).toBe(1);
      expect(generator.getCacheStats().size).toBe(2);
    });

    it('keeps inherited type-profile authority when equal JSON comes from a different package directory', async () => {
      const { generator, child, changeAuthority } = fixture();
      const first = await generator.generateSnapshot(child);
      changeAuthority();
      const second = await generator.generateSnapshot(child);
      const sourceDirectory = (elements: typeof first) => lookupProfilePackageDirectory(
        snapshotTypeSource(elements.find(element => element.path === 'Patient.name')!.type![0], child));
      expect(sourceDirectory(first)).toBe('/synthetic/base-a/package');
      expect(sourceDirectory(second)).toBe('/synthetic/base-b/package');
      expect(generator.getCacheStats().size).toBe(2);
    });

    it('separates family, resolution owner, and constraint application', async () => {
      const { generator, child, changeOwner } = fixture();
      await generator.generateSnapshot(child, { fhirVersion: 'R4' });
      await generator.generateSnapshot(child, { fhirVersion: 'R5' });
      await generator.generateSnapshot(child, { fhirVersion: 'R4', applyConstraints: false });
      changeOwner();
      await generator.generateSnapshot(child, { fhirVersion: 'R4' });
      expect(generator.getCacheStats().size).toBe(4);
    });

    it('retains changed parent authority even on types with empty profile reference arrays', async () => {
      const { generator, child, changeAuthority } = fixture(false);
      const first = await generator.generateSnapshot(child);
      changeAuthority();
      const second = await generator.generateSnapshot(child);
      const sourceDirectory = (elements: typeof first) => lookupProfilePackageDirectory(
        snapshotTypeSource(elements.find(element => element.path === 'Patient.name')!.type![0], child));
      expect(sourceDirectory(first)).toBe('/synthetic/base-a/package');
      expect(sourceDirectory(second)).toBe('/synthetic/base-b/package');
    });

    it('does not retain a missing parent as a completed snapshot', async () => {
      const { generator, child, loadReferencedProfile } = fixture();
      loadReferencedProfile.mockResolvedValueOnce(null as never);
      await generator.generateSnapshot(child);
      expect(generator.getCacheStats().size).toBe(0);
      await generator.generateSnapshot(child);
      expect(generator.getCacheStats().size).toBe(1);
    });

    it('reads selected identity without exposing the owned definition and keeps lookup copies detached', async () => {
      const { child } = fixture();
      const sourceKey = profileDefinitionSourceKey(child);
      await withSelectedProfileDefinition(child, 'R4', async () => {
        const identity = selectedProfileIdentity(child.url, 'R4');
        expect(identity).toEqual({ key: sourceKey, type: 'Patient' });
        expect(selectedProfileIdentity(child.url, 'R5')).toBeUndefined();
        expect(selectedProfileIdentity('http://example.test/Other', 'R4')).toBeUndefined();
        const copy = selectedProfileLookup(child.url, 'R4')!.profile;
        copy.differential!.element[0].min = 0;
        expect(selectedProfileLookup(child.url, 'R4')!.profile.differential!.element[0].min).toBe(1);
        expect(selectedProfileIdentity(child.url, 'R4')).toEqual(identity);
      }, sourceKey);
    });

    it('reuses deep-frozen prepared definitions across selectedProfileLookup without structuredClone', async () => {
      const { child } = fixture();
      const prepared = prepareFileProfileDefinition(child);
      const sourceKey = profileDefinitionSourceKey(prepared);
      await withSelectedProfileDefinition(prepared, 'R4', async () => {
        const first = selectedProfileLookup(prepared.url, 'R4')!.profile;
        const second = selectedProfileLookup(prepared.url, 'R4')!.profile;
        expect(first).not.toBe(second);
        expect(first.differential!.element[0]).toBe(prepared.differential!.element[0]);
        expect(second.differential!.element[0]).toBe(prepared.differential!.element[0]);
        expect(Object.isFrozen(first.differential!.element[0])).toBe(true);
        expect(() => {
          first.differential!.element[0].min = 0;
        }).toThrow(TypeError);
        first.version = 'mutated-top-level';
        expect(selectedProfileLookup(prepared.url, 'R4')!.profile.version).toBe('1.0.0');
      }, sourceKey);
    });
  });
});

describe("snapshot-element-merger", () => {
  const el = (path: string, extra: Partial<ElementDefinition> = {}): ElementDefinition =>
    ({ id: path, path, min: 0, max: '*', ...extra }) as ElementDefinition;

  const basePatient: ElementDefinition[] = [
    el('Patient'),
    el('Patient.identifier'),
    el('Patient.identifier.use'),
    el('Patient.identifier.system'),
    el('Patient.active'),
    el('Patient.name'),
    el('Patient.name.family'),
    el('Patient.contact'),
    el('Patient.contact.telecom'),
    el('Patient.contact.gender'),
  ];

  function order(elements: ElementDefinition[]): string[] {
    return elements.map(element => element.id ?? element.path ?? '');
  }

  describe('SnapshotElementMerger element order', () => {
    const merger = new SnapshotElementMerger();

    it('keeps base order and places slices after the sliced element, in declared order', () => {
      const snapshot = merger.merge(basePatient, [
        el('Patient.identifier', { slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'open' } } as never),
        el('Patient.identifier', { id: 'Patient.identifier:nhs', sliceName: 'nhs', min: 1, max: '1' }),
        el('Patient.identifier.system', { id: 'Patient.identifier:nhs.system', min: 1 }),
        el('Patient.identifier', { id: 'Patient.identifier:local', sliceName: 'local' }),
        el('Patient.identifier.value', { id: 'Patient.identifier:local.value', min: 1 }),
        el('Patient.name', { min: 1 }),
      ], false);

      expect(order(snapshot)).toEqual([
        'Patient',
        'Patient.identifier',
        'Patient.identifier.use',
        'Patient.identifier.system',
        'Patient.identifier:nhs',
        'Patient.identifier:nhs.system',
        'Patient.identifier:local',
        'Patient.identifier:local.value',
        'Patient.active',
        'Patient.name',
        'Patient.name.family',
        'Patient.contact',
        'Patient.contact.telecom',
        'Patient.contact.gender',
      ]);
      expect(snapshot.find(element => element.id === 'Patient.name')?.min).toBe(1);
    });

    it('does not sort slices alphabetically', () => {
      const snapshot = merger.merge(basePatient, [
        el('Patient.identifier', { id: 'Patient.identifier:zulu', sliceName: 'zulu' }),
        el('Patient.identifier', { id: 'Patient.identifier:alpha', sliceName: 'alpha' }),
      ], false);

      expect(order(snapshot).slice(1, 6)).toEqual([
        'Patient.identifier',
        'Patient.identifier.use',
        'Patient.identifier.system',
        'Patient.identifier:zulu',
        'Patient.identifier:alpha',
      ]);
    });

    it('preserves inherited slice order and discriminators when the differential only closes slicing', () => {
      const discriminator = [{ type: 'value', path: 'system' }] as const;
      const inherited = { rules: 'open', ordered: true, discriminator: [...discriminator] } as const;
      const snapshot = merger.merge(
        [el('Patient'), el('Patient.identifier', { slicing: { ...inherited } })],
        [el('Patient.identifier', { slicing: { rules: 'closed' } })],
        false,
      );
      expect(snapshot[1].slicing).toEqual({ ...inherited, rules: 'closed' });
    });

    it('retains an inherited ValueSet when only the binding strength changes', () => {
      const valueSet = 'https://example.test/ValueSet/identifier-use';
      const snapshot = merger.merge(
        [el('Patient'), el('Patient.identifier.use', { binding: { strength: 'required', valueSet } })],
        [el('Patient.identifier.use', { binding: { strength: 'preferred' } })],
        false,
      );
      expect(snapshot[1].binding).toEqual({ strength: 'preferred', valueSet });
    });

    it('places an added child inside its parent subtree instead of at the end', () => {
      const snapshot = merger.merge(basePatient, [
        el('Patient.contact.telecom.extension', { min: 1 }),
      ], false);

      expect(order(snapshot).slice(-3)).toEqual([
        'Patient.contact.telecom',
        'Patient.contact.telecom.extension',
        'Patient.contact.gender',
      ]);
    });

    it('merges a second differential entry for an added path into the same element', () => {
      const snapshot = merger.merge(basePatient, [
        el('Patient.contact.telecom.extension', { min: 1 }),
        el('Patient.contact.telecom.extension', { max: '3' }),
      ], false);

      const added = snapshot.filter(element => element.path === 'Patient.contact.telecom.extension');
      expect(added).toHaveLength(1);
      expect(added[0]).toMatchObject({ min: 1, max: '3' });
    });

    it('appends an element whose parent the base does not know', () => {
      const snapshot = merger.merge(basePatient, [el('Patient.unknownParent.child')], false);

      expect(order(snapshot).at(-1)).toBe('Patient.unknownParent.child');
    });
  });
});

describe("snapshot-inherited-content-reference", () => {
  describe('SnapshotGenerator inherited local contentReference qualification', () => {
    it('qualifies inherited #Type.path contentReferences with baseProfile.url so top-level profile patterns do not leak into recursive children', async () => {
      const baseParameters: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/Parameters',
        name: 'Parameters',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Parameters',
        fhirVersion: '4.0.1',
        snapshot: {
          element: [
            { id: 'Parameters', path: 'Parameters', min: 0, max: '*' },
            { id: 'Parameters.parameter', path: 'Parameters.parameter', min: 0, max: '*', type: [{ code: 'BackboneElement' }] },
            { id: 'Parameters.parameter.name', path: 'Parameters.parameter.name', min: 1, max: '1', type: [{ code: 'string' }] },
            { id: 'Parameters.parameter.part', path: 'Parameters.parameter.part', min: 0, max: '*', contentReference: '#Parameters.parameter' },
          ],
        },
      };

      const derivedProfile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/member-match-parameters',
        name: 'MemberMatchParameters',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Parameters',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Parameters',
        derivation: 'constraint',
        fhirVersion: '4.0.1',
        differential: {
          element: [
            { id: 'Parameters.parameter.name', path: 'Parameters.parameter.name', patternString: 'MemberBundle' },
          ],
        },
      };

      const fakeLoader = {
        loadReferencedProfile: async (url: string) =>
          url === baseParameters.url ? baseParameters : null,
        getDependencyCaptureScope: () => undefined,
      } as unknown as StructureDefinitionLoader;

      const generator = new SnapshotGenerator(fakeLoader);
      const snapshot = await generator.generateSnapshot(derivedProfile, { fhirVersion: 'R4' });
      const partEl = snapshot.find(el => el.path === 'Parameters.parameter.part');
      expect(partEl?.contentReference).toBe('http://hl7.org/fhir/StructureDefinition/Parameters#Parameters.parameter');
    });
  });
});
