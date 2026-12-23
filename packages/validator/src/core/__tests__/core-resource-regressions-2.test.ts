import { DEFAULT_ENGINE_VALIDATION_SETTINGS_R4 as DEFAULT_VALIDATION_SETTINGS_R4, type ValidationIssue, type EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import fs from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ProfileCache } from '../../cache/profile-cache';
import { createIsolatedCoreValidationFixture, expectOwnCoreProfilesResolved } from './isolated-core-validation-fixture.js';
import { canonicalNarrative, generatedNarrative, narrativeDetails, ownedPair, PATIENT_PROFILE, patientDefinition, patientWithoutNarrative } from './patient-narrative-fixtures.js';
import { validationIssue as issue } from './validation-issue-test-builders.js';
import { BatchValidationAbortedError } from '../batch-validator';
import type { CodeInferredProfileMatch } from '../code-inferred-profiles';
import { resolveContextQuestionnaire } from '../context-questionnaire-resolution';
import { ProfileExecutor } from '../executors/profile-executor.js';
import { StructuralExecutor } from '../executors/structural-executor';
import { getImplementationGuideGlobalProfiles, SupportingResourceRegistry, validateImplementationGuideDependsOn } from '../implementation-guide-conformance.js';
import { appendContainedResourceValidationResults, validateContainedResourceTree } from '../multi-aspect-aspect-execution';
import { appendBundleEntryValidationResults, type MultiAspectDeps } from '../multi-aspect-bundle-entry-validation';
import { createProfileConformanceCheck } from '../multi-aspect-profile-conformance';
import { validateReferenceTargetProfileConformance } from '../multi-aspect-target-profile-conformance';
import { appendParametersResourceValidationResults, applyCodeInferredAttributionToAspectResults, applyCodeInferredProfileAttribution, CODE_INFERRED_SIGNPOST_CODE, createCodeInferredProfileSignpostIssue, isBaseResourceStructureDefinition, mandatedProfileAdditions, mandatedProfileBeside, resolveCodeInferredProfileMatch } from '../multi-aspect-validation-session';
import { collectParametersEmbeddedResources, rebaseParametersEmbeddedIssue, validateParametersResourceTree } from '../parameters-resource-validation.js';
import { loadProfileForValidation, loadProfileWithSnapshot } from '../profile-loader-utils';
import { QuestionnaireContextRegistry } from '../questionnaire-context-registry';
import { SnapshotGenerator } from '../snapshot-generator';
import { StructureDefinitionLoader } from '../structure-definition-loader';
import type { StructureDefinition } from '../structure-definition-types.js';
import { carryPatientNarrativeOrigins, reconcilePatientNarrativeIssues, recordPatientNarrativeOrigins } from '../validation-issue-dedupe-rule-predicates.js';
import { dedupeExactIssues, dedupeIssues, dedupeIssuesWithTrace, dedupeResourceTreeIssues, mergeDeclaredProfileIssues } from '../validation-issue-dedupe.js';
import { getValueAtPath, normalizeIssuesByAspect, type AspectResult, type ValidateOneFn } from '../validation-utils.js';
import { RecordsValidator } from '../validator-engine.js';
import { executeRecordsResourceValidation, type RecordsSingleResourceValidationContext } from '../validator-initialization';
import { bindingPinSource, clearCanonicalPinCaches, derivePackagePinContext, resolvePinnedCanonicalSource, withPinnedCanonicalSource } from '../../package/canonical-pin-context';
import { getProfileSource, setProfileSource, type ProfileSource } from '../../persistence';
import { applyBestPracticeSeverity } from '../../strictness/strictness-filter.js';
import { createValidationDependencySnapshot } from '../../validation-dependency-snapshot';
import { loadConceptMapCodeSystems, validateConceptMapResource } from '../../validators/conceptmap-resource-validator';
import { NarrativeValidator } from '../../validators/narrative-validator.js';
import { ReferenceTargetValidator } from '../../validators/reference-target-validator';
import { prepareValidatedProfileConformance } from '../../validators/slice-validated-conformance';
import { ValueSetCache } from '../../validators/valueset-cache';
import { ValueSetPackageLoader } from '../../validators/valueset-package-loader';
import { rankedDeclarationsForCanonical, ValueSetPackageResourceAccess } from '../../validators/valueset-package-resource-access';
import { clearPackageCanonicalIndex } from '../../validators/valueset-package-search';
import { ValueSetValidator } from '../../validators/valueset-validator';

describe("captured-profile-resolution-scope", () => {
  const canonical = 'https://example.test/StructureDefinition/ScopePatient';
  const roots: string[] = [];
  afterEach(async () => {
    setProfileSource({});
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });
  const definition = (min: number, version = '7.0.0'): StructureDefinition => ({
    resourceType: 'StructureDefinition', url: canonical, version, fhirVersion: '4.0.1', type: 'Patient',
    kind: 'resource', derivation: 'constraint', snapshot: { element: [
      { id: 'Patient', path: 'Patient', min: 0, max: '*' },
      { id: 'Patient.active', path: 'Patient.active', min, max: '1', type: [{ code: 'boolean' }] },
    ] },
  });
  const required = (profile: StructureDefinition | null) => profile?.snapshot?.element[1]?.min;
  async function store(min: number, versions = ['7.0.0']) {
    const root = await mkdtemp(join(tmpdir(), 'records-profile-scope-')); roots.push(root);
    for (const [index, version] of versions.entries()) {
      const name = 'example.scope', release = `${index + 1}.0.0`;
      const folder = join(root, `${name}#${release}`, 'package'); await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'package.json'), JSON.stringify({ name, version: release, fhirVersions: ['4.0.1'] }));
      await writeFile(join(folder, 'StructureDefinition-Patient.json'), JSON.stringify(definition(min + index, version)));
      await writeFile(join(folder, '.index.json'), JSON.stringify({ 'index-version': 2, files: [{
        resourceType: 'StructureDefinition', url: canonical, version, filename: 'StructureDefinition-Patient.json',
      }] }));
    }
    return root;
  }
  async function loader(first: string, second = first) {
    const result = new StructureDefinitionLoader(second, first, { autoDownload: false, prewarmProfileSource: false });
    await result.waitForInitialization(); return result;
  }
  function reader(sdLoader: StructureDefinitionLoader, api: 'direct' | 'snapshot' | 'validation') {
    const cache = new ProfileCache(), generator = new SnapshotGenerator(sdLoader);
    return (url = canonical) => api === 'direct' ? sdLoader.loadProfile(url, 'R4')
      : api === 'snapshot' ? loadProfileWithSnapshot(sdLoader, cache, generator, url, 'R4')
        : loadProfileForValidation(sdLoader, generator, url, 'R4', cache);
  }

  describe('captured profile resolution ownership', () => {
    for (const api of ['direct', 'snapshot', 'validation'] as const) {
      it(`${api} keeps actual ordered stores separate for identical canonical and business version`, async () => {
        const a = await store(0), b = await store(1);
        const left = reader(await loader(a, b), api), right = reader(await loader(b, a), api);
        const snapshot = createValidationDependencySnapshot();
        await snapshot.run(async () => {
          expect(required(await left(`${canonical}|7.0.0`))).toBe(0);
          expect(required(await right(`${canonical}|7.0.0`))).toBe(1);
          expect(required(await left(`${canonical}|7.0.0`))).toBe(0);
        });
      });

      it(`${api} respects canonical pin changes and keeps an unavailable selected edition missing`, async () => {
        const sdLoader = await loader(await store(0, ['7.0.0', '8.0.0']));
        const read = reader(sdLoader, api), snapshot = createValidationDependencySnapshot();
        await snapshot.run(async () => {
          sdLoader.setPinnedCanonicals(new Map([[canonical, `${canonical}|7.0.0`]]));
          expect(required(await read())).toBe(0);
          sdLoader.setPinnedCanonicals(new Map([[canonical, `${canonical}|8.0.0`]]));
          expect(required(await read())).toBe(1);
          sdLoader.setPinnedCanonicals(new Map([[canonical, ` ${canonical}|8.0.0`]]));
          expect(await read()).toBeNull();
          sdLoader.setPinnedCanonicals(new Map([[canonical, '']]));
          expect(await read()).toBeNull();
          sdLoader.setPinnedCanonicals(new Map([[canonical, `${canonical}|9.0.0`]]));
          expect(await read()).toBeNull();
          expect(required(await read(`${canonical}|7.0.0`))).toBe(0);
          sdLoader.setPinnedCanonicals(new Map([[canonical, `${canonical}|7.0.0`]]));
          expect(required(await read())).toBe(0);
        });
      });

      it(`${api} sees replacement external definitions with the same canonical and version`, async () => {
        const sdLoader = await loader(await store(0));
        const read = reader(sdLoader, api), snapshot = createValidationDependencySnapshot();
        await snapshot.run(async () => {
          expect(sdLoader.registerExternalProfile(definition(1))).toBe(true);
          expect(required(await read())).toBe(1);
          expect(sdLoader.registerExternalProfile(definition(0))).toBe(true);
          expect(required(await read())).toBe(0);
          sdLoader.clearExternalProfiles();
          expect(required(await read(`${canonical}|7.0.0`))).toBe(0);
        });
      });

      it(`${api} stops reusing a replaced host source through both capture and warm loader cache`, async () => {
        const sdLoader = await loader(await store(9));
        const read = reader(sdLoader, api), snapshot = createValidationDependencySnapshot();
        const first = vi.fn(async () => definition(0)), second = vi.fn(async () => definition(1));
        await snapshot.run(async () => {
          setProfileSource({ findByUrl: first }); expect(required(await read())).toBe(0);
          setProfileSource({ findByUrl: second }); expect(required(await read())).toBe(1);
        });
        expect(required(await read())).toBe(1);
        expect(first).toHaveBeenCalledTimes(1); expect(second).toHaveBeenCalledTimes(1);
      });
    }

    it('binds a held host proxy to the source installation that supplied it', async () => {
      const snapshot = createValidationDependencySnapshot();
      await snapshot.run(async () => {
        const left = vi.fn(async () => definition(0)), right = vi.fn(async () => definition(1));
        setProfileSource({ resolveProfile: left }); const held = getProfileSource();
        expect(required(await held.resolveProfile!(canonical, undefined, undefined))).toBe(0);
        setProfileSource({ resolveProfile: right });
        expect(required(await getProfileSource().resolveProfile!(canonical, undefined, undefined))).toBe(1);
        expect(required(await held.resolveProfile!(canonical, undefined, undefined))).toBe(0);
        expect(left).toHaveBeenCalledTimes(1); expect(right).toHaveBeenCalledTimes(1);
      });
    });

    it('binds the initiating host before the unscoped pipeline resumes', async () => {
      const sdLoader = await loader(await store(9));
      const snapshot = createValidationDependencySnapshot();
      const first = vi.fn(async () => definition(0)), second = vi.fn(async () => definition(1));
      await snapshot.run(async () => {
        setProfileSource({ findByUrl: first }); const pending = sdLoader.loadProfile(canonical);
        setProfileSource({ findByUrl: second });
        expect(required(await pending)).toBe(0);
        expect(required(await sdLoader.loadProfile(canonical))).toBe(1);
      });
      expect(first).toHaveBeenCalledTimes(1); expect(second).toHaveBeenCalledTimes(1);
      expect(snapshot.evidence()).toMatchObject({ status: 'unattested' });
    });

    it.each([false, true])('separates a nested old host binding from a new global host (%s)', async capture => {
      const sdLoader = await loader(await store(9)), trigger = `${canonical}Trigger`;
      let entered!: () => void, release!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      setProfileSource({ findByUrl: async url => {
        if (url === trigger) {
          entered(); await gate;
          return { ...definition(required(await sdLoader.loadProfile(canonical))!), url: trigger };
        }
        return definition(0);
      } });
      const snapshot = createValidationDependencySnapshot();
      const execute = async () => {
        const old = sdLoader.loadProfile(trigger); await started;
        setProfileSource({ findByUrl: async () => definition(1) });
        expect(required(await sdLoader.loadProfile(canonical))).toBe(1);
        release(); expect(required(await old)).toBe(0);
        expect(required(await sdLoader.loadProfile(canonical))).toBe(1);
      };
      if (capture) await snapshot.run(execute); else await execute();
      if (capture) expect(snapshot.evidence()).toMatchObject({ status: 'unattested' });
    });

    it('binds asynchronous host follow-ups in a direct tenant override', async () => {
      const sdLoader = await loader(await store(9)), generator = new SnapshotGenerator(sdLoader);
      let entered!: () => void, release!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      setProfileSource({ findByUrl: async () => definition(0), resolveProfile: async () => {
        entered(); await gate;
        return getProfileSource().findByUrl!(canonical);
      } });
      const snapshot = createValidationDependencySnapshot();
      await snapshot.run(async () => {
        const old = loadProfileForValidation(sdLoader, generator, canonical, 'R4', undefined, undefined, { organizationId: 1 });
        await started; setProfileSource({ findByUrl: async () => definition(1) });
        release(); expect(required(await old)).toBe(0);
      });
      expect(snapshot.evidence()).toMatchObject({ status: 'unattested' });
    });

    it('binds pending lookup inputs before a following scope change', async () => {
      const sdLoader = await loader(await store(9));
      const resolveProfile = vi.fn<NonNullable<ProfileSource['resolveProfile']>>(async (_url, _version, _settings, context) => definition(context!.organizationId!));
      setProfileSource({ resolveProfile });
      const snapshot = createValidationDependencySnapshot();
      await snapshot.run(async () => {
        sdLoader.setProfileResolutionContext({ organizationId: 1 });
        const pending = sdLoader.loadProfile(canonical);
        sdLoader.setProfileResolutionContext({ organizationId: 2 });
        expect(required(await pending)).toBe(1);
        expect(required(await sdLoader.loadProfile(canonical))).toBe(2);
      });
      expect(resolveProfile.mock.calls.map(call => call[3]!.organizationId)).toEqual([1, 2]);
      expect(snapshot.evidence()).toMatchObject({ status: 'unattested', reason: expect.stringContaining('owner changed') });
    });

    it('does not join an old-policy pending filesystem lookup after a policy change', async () => {
      const sdLoader = await loader(await store(0, ['7.0.0', '8.0.0']));
      const read = reader(sdLoader, 'direct'), snapshot = createValidationDependencySnapshot();
      await snapshot.run(async () => {
        sdLoader.setPackageVersionPins({ 'example.scope': '1.0.0' });
        const old = read();
        sdLoader.setPackageVersionPins({ 'example.scope': '2.0.0' });
        const current = read();
        expect(required(await old)).toBe(0);
        expect(required(await current)).toBe(1);
        expect(required(await read())).toBe(1);
      });
      expect(snapshot.evidence()).toMatchObject({ status: 'unattested' });
    });

    it('keeps equal re-applied settings within the same private reuse scope', async () => {
      const sdLoader = await loader(await store(0));
      const settings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
      sdLoader.setProfileResolutionContext({ organizationId: 1 }, settings);
      const scope = sdLoader.getDependencyCaptureScope();
      sdLoader.setProfileResolutionContext({ organizationId: 1 }, structuredClone(settings));
      expect(sdLoader.getDependencyCaptureScope()).toBe(scope);
    });

    it('copies host resolution settings and tenant scope supplied by the caller', async () => {
      const sdLoader = await loader(await store(9));
      const settings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4), context = { organizationId: 1 };
      const resolveProfile = vi.fn<NonNullable<ProfileSource['resolveProfile']>>(async () => definition(0)); setProfileSource({ resolveProfile });
      sdLoader.setProfileResolutionContext(context, settings);
      const original = structuredClone(settings);
      settings.advisorRules = []; settings.performance.batchSize = 123; context.organizationId = 2;
      const snapshot = createValidationDependencySnapshot();
      await snapshot.run(() => sdLoader.loadProfile(canonical));
      expect(resolveProfile.mock.calls[0][2]).toEqual(original);
      expect(resolveProfile.mock.calls[0][3]).toMatchObject({ organizationId: 1 });
    });
  });
});

describe("code-inferred-profile-attribution", () => {
  const BP_PROFILE_URL = 'http://hl7.org/fhir/StructureDefinition/bp';

  const BP_MATCH: CodeInferredProfileMatch = {
    profileUrl: BP_PROFILE_URL,
    system: 'http://loinc.org',
    code: '8480-6',
  };

  function systolicObservation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      resourceType: 'Observation',
      status: 'final',
      code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] },
      ...overrides,
    };
  }

  function cardinalityIssue(overrides: Partial<ValidationIssue> = {}): ValidationIssue {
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

  describe('resolveCodeInferredProfileMatch', () => {
    it('confirms the applied profile came from the code-inference table', () => {
      expect(resolveCodeInferredProfileMatch(systolicObservation(), BP_PROFILE_URL))
        .toEqual(BP_MATCH);
    });

    it('returns null when the resource declares the profile itself', () => {
      const declared = systolicObservation({ meta: { profile: [BP_PROFILE_URL] } });
      expect(resolveCodeInferredProfileMatch(declared, BP_PROFILE_URL)).toBeNull();
    });

    it('returns null when a different profile was applied', () => {
      expect(resolveCodeInferredProfileMatch(
        systolicObservation(),
        'http://hl7.org/fhir/StructureDefinition/Observation',
      )).toBeNull();
    });
  });

  describe('createCodeInferredProfileSignpostIssue', () => {
    it('mirrors the HL7 reference validator signpost wording for bp / 8480-6', () => {
      const signpost = createCodeInferredProfileSignpostIssue(BP_MATCH);
      expect(signpost.message).toBe(
        'Validate Observation against the Blood pressure systolic and diastolic profile '
        + '(http://hl7.org/fhir/StructureDefinition/bp) which is required by the FHIR '
        + 'specification because the LOINC code 8480-6 was found',
      );
      expect(signpost).toMatchObject({
        aspect: 'profile',
        severity: 'info',
        code: CODE_INFERRED_SIGNPOST_CODE,
        profile: BP_PROFILE_URL,
        details: expect.objectContaining({
          profileSource: 'code-inferred',
          inferredFromSystem: 'http://loinc.org',
          inferredFromCode: '8480-6',
        }),
      });
    });
  });

  describe('applyCodeInferredProfileAttribution', () => {
    it('relabels structural constraint failures to the profile aspect with attribution details', () => {
      const [attributed] = applyCodeInferredProfileAttribution([cardinalityIssue()], BP_MATCH);

      expect(attributed.aspect).toBe('profile');
      expect(attributed.profile).toBe(BP_PROFILE_URL);
      expect(attributed.details).toMatchObject({
        profileSource: 'code-inferred',
        inferredProfileUrl: BP_PROFILE_URL,
        inferredFromCode: '8480-6',
      });
      expect(attributed.id).not.toBe('structural-structural-cardinality-min-original');
      // The finding itself is untouched: same code, message, path, and severity.
      expect(attributed.severity).toBe('error');
      expect(attributed.code).toBe('structural-cardinality-min');
      expect(attributed.message).toBe('Observation.category has too few values: expected at least 1');
    });

    it('keeps non-structural issues in their aspect but records the profile provenance', () => {
      const [attributed] = applyCodeInferredProfileAttribution([
        cardinalityIssue({ aspect: 'terminology', code: 'terminology-code-invalid' }),
      ], BP_MATCH);

      expect(attributed.aspect).toBe('terminology');
      expect(attributed.details).toMatchObject({ profileSource: 'code-inferred' });
    });

    it('leaves best-practice hints and foreign-profile issues untouched', () => {
      const bestPractice = cardinalityIssue({
        severity: 'information',
        code: 'best-practice-category',
        details: { bestPractice: true },
        tags: ['best-practice'],
      });
      const foreignProfile = cardinalityIssue({
        profile: 'https://example.org/StructureDefinition/other',
      });

      const attributed = applyCodeInferredProfileAttribution([bestPractice, foreignProfile], BP_MATCH);

      expect(attributed[0]).toBe(bestPractice);
      expect(attributed[1]).toBe(foreignProfile);
    });
  });

  describe('applyCodeInferredAttributionToAspectResults', () => {
    function aspectResult(aspect: string, issues: ValidationIssue[]): AspectResult {
      return { aspect, issues, evidenceIssues: [...issues], validationTime: 1, isValid: false };
    }

    it('relabels the structural bucket and appends the signpost to the profile bucket', () => {
      const structural = aspectResult('structural', [cardinalityIssue()]);
      const profile = aspectResult('profile', [cardinalityIssue({
        aspect: 'profile',
        code: 'profile-slice-count',
        message: 'Slice systolic: minimum 1 occurrence required',
      })]);

      applyCodeInferredAttributionToAspectResults([structural, profile], BP_MATCH, 'R4');

      expect(structural.issues[0].aspect).toBe('profile');
      expect(structural.issues[0].details).toMatchObject({ profileSource: 'code-inferred' });
      expect(structural.evidenceIssues?.[0].aspect).toBe('profile');
      const signposts = profile.issues.filter(issue => issue.code === CODE_INFERRED_SIGNPOST_CODE);
      expect(signposts).toHaveLength(1);
      expect(signposts[0].schemaVersion).toBe('R4');
      expect(profile.evidenceIssues?.some(issue => issue.code === CODE_INFERRED_SIGNPOST_CODE)).toBe(true);
    });

    it('does nothing when no profile bucket was collected', () => {
      const structural = aspectResult('structural', [cardinalityIssue()]);

      applyCodeInferredAttributionToAspectResults([structural], BP_MATCH, 'R4');

      expect(structural.issues[0].aspect).toBe('structural');
    });
  });
});

describe("code-inferred-signpost-pipeline", () => {
  const BP_PROFILE_URL = 'http://hl7.org/fhir/StructureDefinition/bp';
  const BASE_OBSERVATION_URL = 'http://hl7.org/fhir/StructureDefinition/Observation';

  function profile(url: string): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url,
      name: 'Observation',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Observation',
      snapshot: { element: [{ path: 'Observation' }] },
    };
  }

  function observation(code: string, meta?: Record<string, unknown>): Record<string, unknown> {
    return {
      resourceType: 'Observation',
      status: 'final',
      code: { coding: [{ system: 'http://loinc.org', code }] },
      ...(meta ? { meta } : {}),
    };
  }

  /** The structural executor reports the bp-imposed minimum only when bp is applied. */
  function bpAwareStructuralExecutor() {
    return {
      validate: vi.fn(async (_resource: unknown, context: { structureDef: StructureDefinition }) =>
        context.structureDef.url === BP_PROFILE_URL
          ? [{
            aspect: 'structural',
            severity: 'error',
            code: 'structural-cardinality-min',
            message: 'Observation.category has too few values: expected at least 1',
            path: 'Observation.category',
            timestamp: new Date(),
          } satisfies ValidationIssue]
          : []),
    };
  }

  function bpAwareProfileExecutor() {
    return {
      validate: vi.fn(async (context: { structureDef: StructureDefinition }) =>
        context.structureDef.url === BP_PROFILE_URL
          ? [{
            aspect: 'profile',
            severity: 'error',
            code: 'profile-slice-count',
            message: 'Slice systolic: minimum 1 occurrence required',
            path: 'Observation.component',
            timestamp: new Date(),
          } satisfies ValidationIssue]
          : []),
    };
  }

  function pipelineContext(profiles: StructureDefinition[]): RecordsSingleResourceValidationContext {
    const byUrl = new Map(profiles.map(candidate => [candidate.url, candidate]));
    const sdLoader = {
      loadProfile: vi.fn(async (url: string) => byUrl.get(url) ?? null),
      setProfileResolutionContext: vi.fn(),
      getAvailableProfiles: () => [...byUrl.keys()],
    } as unknown as StructureDefinitionLoader;
    const context: RecordsSingleResourceValidationContext = {
      sdLoader,
      profileCache: undefined as never,
      snapshotGenerator: {} as never,
      structuralExecutor: bpAwareStructuralExecutor() as never,
      profileExecutor: bpAwareProfileExecutor() as never,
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
      validateAgainstProfile: (resource, profileUrl, fhirVersion) =>
        executeRecordsResourceValidation({ resource, profileUrl, fhirVersion }, context, Date.now()),
    };
    return context;
  }

  async function runPipeline(
    resource: Record<string, unknown>,
    profiles: StructureDefinition[],
  ): Promise<ValidationIssue[]> {
    return executeRecordsResourceValidation(
      { resource, fhirVersion: 'R4' },
      pipelineContext(profiles),
      Date.now(),
    );
  }

  describe('code-inferred profile signpost and attribution (single-resource pipeline)', () => {
    it('applies the mandated profile beside a different declared profile', async () => {
      const declared = 'urn:declared-observation';
      const issues = await runPipeline(observation('8480-6', { profile: [declared] }),
        [profile(declared), profile(BP_PROFILE_URL)]);

      expect(issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'structural-cardinality-min', profile: BP_PROFILE_URL }),
        expect.objectContaining({ code: 'profile-slice-count', profile: BP_PROFILE_URL }),
      ]));
    });

    it('propagates a failed mandated-profile pass to the validation error boundary', async () => {
      const declared = 'urn:declared-observation';
      const context = pipelineContext([profile(declared)]);
      const failure = new Error('profile evaluator failed');
      context.validateAgainstProfile = async () => { throw failure; };

      await expect(executeRecordsResourceValidation({
        resource: observation('8480-6', { profile: [declared] }), fhirVersion: 'R4',
      }, context, Date.now())).rejects.toBe(failure);
    });

    it('signposts bp for a systolic 8480-6 Observation and attributes its errors to the profile aspect', async () => {
      const issues = await runPipeline(observation('8480-6'), [profile(BP_PROFILE_URL)]);

      const signposts = issues.filter(issue => issue.code === CODE_INFERRED_SIGNPOST_CODE);
      expect(signposts).toHaveLength(1);
      expect(signposts[0].severity).toBe('info');
      expect(signposts[0].message).toContain(BP_PROFILE_URL);
      expect(signposts[0].message).toContain('the LOINC code 8480-6 was found');

      const cardinality = issues.find(issue => issue.code === 'structural-cardinality-min');
      expect(cardinality).toMatchObject({
        aspect: 'profile',
        severity: 'error',
        profile: BP_PROFILE_URL,
        details: expect.objectContaining({ profileSource: 'code-inferred' }),
      });

      const slice = issues.find(issue => issue.code === 'profile-slice-count');
      expect(slice).toMatchObject({
        aspect: 'profile',
        profile: BP_PROFILE_URL,
        details: expect.objectContaining({ profileSource: 'code-inferred' }),
      });
    });

    it('does not signpost or apply bp for the diastolic-only 8462-4 Observation', async () => {
      // Deliberate upstream parity: 8462-4 is absent from the reference
      // validator's implied-profiles table, so base Observation applies.
      const issues = await runPipeline(
        observation('8462-4'),
        [profile(BASE_OBSERVATION_URL), profile(BP_PROFILE_URL)],
      );

      expect(issues.filter(issue => issue.code === CODE_INFERRED_SIGNPOST_CODE)).toHaveLength(0);
      expect(issues.filter(issue => issue.code === 'structural-cardinality-min')).toHaveLength(0);
      expect(issues.filter(issue => issue.code === 'profile-slice-count')).toHaveLength(0);
    });

    it('does not signpost a resource that declares its profile in meta.profile', async () => {
      const issues = await runPipeline(
        observation('8480-6', { profile: [BP_PROFILE_URL] }),
        [profile(BP_PROFILE_URL)],
      );

      expect(issues.filter(issue => issue.code === CODE_INFERRED_SIGNPOST_CODE)).toHaveLength(0);
      // The bp findings still fire — only the code-inference signpost is absent.
      expect(issues.some(issue => issue.code === 'structural-cardinality-min')).toBe(true);
    });
  });
});

describe("context-questionnaire-resolution", () => {
  describe('resolveContextQuestionnaire', () => {
    afterEach(() => {
      setProfileSource({});
    });

    it('resolves a versioned Questionnaire canonical from the tenant package source', async () => {
      const questionnaire = {
        resourceType: 'Questionnaire',
        id: 'phq-9',
        url: 'https://example.org/Questionnaire/phq-9',
        version: '2026.3.0',
        status: 'active',
      };
      const findCanonicalResource = vi.fn().mockResolvedValue(questionnaire);
      setProfileSource({ findCanonicalResource });

      const resolved = await resolveContextQuestionnaire(
        {
          resourceType: 'QuestionnaireResponse',
          questionnaire: `${questionnaire.url}|${questionnaire.version}`,
        },
        new QuestionnaireContextRegistry(),
        { organizationId: 7, serverId: 314, fhirVersion: 'R4' },
      );

      expect(resolved).toBe(questionnaire);
      expect(findCanonicalResource).toHaveBeenCalledWith(
        questionnaire.url,
        'Questionnaire',
        questionnaire.version,
        { organizationId: 7, serverId: 314, fhirVersion: 'R4' },
      );
    });

    it('falls back to a Questionnaire an installed IG package ships, examples included', async () => {
      const store = fs.mkdtempSync(path.join(os.tmpdir(), 'questionnaire-packages-'));
      const questionnaire = {
        resourceType: 'Questionnaire',
        id: 'phq9',
        url: 'http://example.org/fhir/ig/Questionnaire/phq9',
        version: '1.0.0',
        status: 'active',
      };
      const packageDir = path.join(store, 'example.ig#1.0.0', 'package');
      fs.mkdirSync(packageDir, { recursive: true });
      fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({
        name: 'example.ig', version: '1.0.0', fhirVersions: ['4.0.1'],
      }));
      fs.writeFileSync(path.join(packageDir, 'Questionnaire-phq9.json'), JSON.stringify(questionnaire));
      setProfileSource({ packageDirectories: [store], findCanonicalResource: vi.fn().mockResolvedValue(null) });

      const example = { ...questionnaire, id: 'gad7', url: 'http://example.org/fhir/ig/Questionnaire/gad7' };
      fs.mkdirSync(path.join(packageDir, 'example'));
      fs.writeFileSync(path.join(packageDir, 'example', 'Questionnaire-gad7.json'), JSON.stringify(example));

      try {
        for (const expected of [questionnaire, example]) {
          await expect(resolveContextQuestionnaire(
            { resourceType: 'QuestionnaireResponse', questionnaire: expected.url },
            new QuestionnaireContextRegistry(),
            { organizationId: 7, serverId: 314, fhirVersion: 'R4' },
          )).resolves.toEqual(expected);
        }
        // The canonical's tail names a file only when it is a FHIR id.
        await expect(resolveContextQuestionnaire(
          { resourceType: 'QuestionnaireResponse', questionnaire: 'http://example.org/Questionnaire/..%2F..%2Fx' },
          new QuestionnaireContextRegistry(),
          { organizationId: 7, serverId: 314, fhirVersion: 'R4' },
        )).resolves.toBeUndefined();
      } finally {
        fs.rmSync(store, { recursive: true, force: true });
      }
    });

    it('rejects a host resource with a mismatching canonical identity', async () => {
      setProfileSource({
        findCanonicalResource: vi.fn().mockResolvedValue({
          resourceType: 'Questionnaire',
          url: 'https://example.org/Questionnaire/other',
        }),
      });

      await expect(resolveContextQuestionnaire(
        {
          resourceType: 'QuestionnaireResponse',
          questionnaire: 'https://example.org/Questionnaire/requested',
        },
        new QuestionnaireContextRegistry(),
        { organizationId: 7, serverId: 314, fhirVersion: 'R4' },
      )).resolves.toBeUndefined();
    });

    it('prefers a Questionnaire carried in the same Bundle over registry and package lookups', async () => {
      const questionnaireUrn = 'urn:uuid:bc52dbf4-fd67-52e3-ba75-731a76805872';
      const bundledQuestionnaire = { resourceType: 'Questionnaire', status: 'active' };
      const findCanonicalResource = vi.fn().mockResolvedValue(null);
      setProfileSource({ findCanonicalResource });
      const resolveBundleCanonical = vi.fn((canonical: string, resourceType: string) => (
        canonical === questionnaireUrn && resourceType === 'Questionnaire' ? bundledQuestionnaire : null
      ));

      const resolved = await resolveContextQuestionnaire(
        { resourceType: 'QuestionnaireResponse', questionnaire: questionnaireUrn },
        new QuestionnaireContextRegistry(),
        { organizationId: 7, serverId: 314, fhirVersion: 'R4' },
        resolveBundleCanonical,
      );

      expect(resolved).toBe(bundledQuestionnaire);
      expect(findCanonicalResource).not.toHaveBeenCalled();
    });

    it('falls back to the registry when the Bundle carries no matching Questionnaire', async () => {
      const registered = {
        resourceType: 'Questionnaire',
        url: 'https://example.org/Questionnaire/registered',
        status: 'active',
      };
      const registry = new QuestionnaireContextRegistry();
      registry.register(registered);

      const resolved = await resolveContextQuestionnaire(
        { resourceType: 'QuestionnaireResponse', questionnaire: registered.url },
        registry,
        { organizationId: 7, serverId: 314, fhirVersion: 'R4' },
        () => null,
      );

      expect(resolved).toBe(registered);
    });

    it('keeps a contained questionnaire reference with the response instead of the Bundle', async () => {
      const contained = { resourceType: 'Questionnaire', id: 'inline', status: 'active' };
      const resolveBundleCanonical = vi.fn(() => ({ resourceType: 'Questionnaire', status: 'draft' }));

      const resolved = await resolveContextQuestionnaire(
        { resourceType: 'QuestionnaireResponse', questionnaire: '#inline', contained: [contained] },
        new QuestionnaireContextRegistry(),
        { organizationId: 7, serverId: 314, fhirVersion: 'R4' },
        resolveBundleCanonical,
      );

      expect(resolved).toBe(contained);
      expect(resolveBundleCanonical).not.toHaveBeenCalled();
    });

    it('falls through a registered foreign edition to the actual matching host edition', async () => {
      const canonical = 'https://example.org/Questionnaire/registry-host-edition-control';
      const matching = { resourceType: 'Questionnaire', url: canonical, version: '1.0.0', status: 'active' };
      const foreign = { ...matching, version: '2.0.0' };
      const registry = new QuestionnaireContextRegistry();
      registry.register(foreign);
      const findCanonicalResource = vi.fn().mockResolvedValue(matching);
      setProfileSource({ findCanonicalResource });
      const context = { organizationId: 7, serverId: 314, fhirVersion: 'R4' as const };

      await expect(resolveContextQuestionnaire(
        { resourceType: 'QuestionnaireResponse', questionnaire: `${canonical}|1.0.0` },
        registry,
        context,
      )).resolves.toBe(matching);
      expect(findCanonicalResource).toHaveBeenCalledWith(canonical, 'Questionnaire', '1.0.0', context);
    });

    it('falls through a registered foreign edition to the matching installed package edition', async () => {
      const store = fs.mkdtempSync(path.join(os.tmpdir(), 'questionnaire-registry-fallback-'));
      const canonical = 'https://example.org/Questionnaire/registry-package-edition-control';
      const matching = { resourceType: 'Questionnaire', id: 'registry-package-edition-control', url: canonical, version: '1.0.0', status: 'active' };
      const foreign = { ...matching, version: '2.0.0' };
      const registry = new QuestionnaireContextRegistry();
      registry.register(foreign);
      const packageDir = path.join(store, 'example.registry-editions#1.0.0', 'package');
      fs.mkdirSync(path.join(packageDir, 'example'), { recursive: true });
      fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({
        name: 'example.registry-editions', version: '1.0.0', fhirVersions: ['4.0.1'],
      }));
      fs.writeFileSync(path.join(packageDir, 'example', 'Questionnaire-registry-package-edition-control.json'), JSON.stringify(matching));
      const findCanonicalResource = vi.fn().mockResolvedValue(null);
      setProfileSource({ packageDirectories: [store], findCanonicalResource });

      try {
        await expect(resolveContextQuestionnaire(
          { resourceType: 'QuestionnaireResponse', questionnaire: `${canonical}|1.0.0` },
          registry,
          { organizationId: 7, serverId: 314, fhirVersion: 'R4' },
        )).resolves.toEqual(matching);
        expect(findCanonicalResource).toHaveBeenCalledWith(canonical, 'Questionnaire', '1.0.0', {
          organizationId: 7, serverId: 314, fhirVersion: 'R4',
        });
      } finally {
        fs.rmSync(store, { recursive: true, force: true });
      }
    });

    it('keeps an unavailable requested edition unresolved with foreign registry and package bodies', async () => {
      const store = fs.mkdtempSync(path.join(os.tmpdir(), 'questionnaire-registry-unavailable-'));
      const canonical = 'https://example.org/Questionnaire/registry-unavailable-edition-control';
      const foreign = { resourceType: 'Questionnaire', id: 'registry-unavailable-edition-control', url: canonical, version: '2.0.0', status: 'active' };
      const registry = new QuestionnaireContextRegistry();
      registry.register(foreign);
      const packageDir = path.join(store, 'example.registry-unavailable#2.0.0', 'package');
      fs.mkdirSync(path.join(packageDir, 'example'), { recursive: true });
      fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({
        name: 'example.registry-unavailable', version: '2.0.0', fhirVersions: ['4.0.1'],
      }));
      fs.writeFileSync(path.join(packageDir, 'example', 'Questionnaire-registry-unavailable-edition-control.json'), JSON.stringify(foreign));
      const findCanonicalResource = vi.fn().mockResolvedValue(foreign);
      setProfileSource({ packageDirectories: [store], findCanonicalResource });

      try {
        await expect(resolveContextQuestionnaire(
          { resourceType: 'QuestionnaireResponse', questionnaire: `${canonical}|1.0.0` },
          registry,
          { organizationId: 7, serverId: 314, fhirVersion: 'R4' },
        )).resolves.toBeUndefined();
        expect(findCanonicalResource).toHaveBeenCalledWith(canonical, 'Questionnaire', '1.0.0', {
          organizationId: 7, serverId: 314, fhirVersion: 'R4',
        });
      } finally {
        fs.rmSync(store, { recursive: true, force: true });
      }
    });

    it('bounds registered questionnaire aliases with LRU eviction', () => {
      const registry = new QuestionnaireContextRegistry(2);
      registry.register({
        resourceType: 'Questionnaire',
        url: 'https://example.org/Questionnaire/first',
      });
      registry.register({
        resourceType: 'Questionnaire',
        url: 'https://example.org/Questionnaire/second',
      });
      expect(registry.get('https://example.org/Questionnaire/first')).not.toBeNull();

      registry.register({
        resourceType: 'Questionnaire',
        url: 'https://example.org/Questionnaire/third',
      });

      expect(registry.get('https://example.org/Questionnaire/second')).toBeNull();
      expect(registry.get('https://example.org/Questionnaire/first')).not.toBeNull();
      expect(registry.get('https://example.org/Questionnaire/third')).not.toBeNull();
    });

    // US Core 7.0.0 QuestionnaireResponse/hunger-vital-sign-example: US Core
    // 9.0.0 rewords the items of the Questionnaire it names without a version.
    it('reads an unversioned Questionnaire in the release of the IG profile the response declares', async () => {
      const store = fs.mkdtempSync(path.join(os.tmpdir(), 'questionnaire-releases-'));
      const url = 'http://hl7.org/fhir/us/core/Questionnaire/hunger-vital-sign-example';
      for (const version of ['7.0.0', '9.0.0']) {
        const packageDir = path.join(store, `hl7.fhir.us.core#${version}`, 'package');
        fs.mkdirSync(path.join(packageDir, 'example'), { recursive: true });
        fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({
          name: 'hl7.fhir.us.core', version, fhirVersions: ['4.0.1'],
        }));
        fs.writeFileSync(path.join(packageDir, 'example', 'Questionnaire-hunger-vital-sign-example.json'), JSON.stringify({
          resourceType: 'Questionnaire', id: 'hunger-vital-sign-example', url, version, status: 'active',
        }));
      }
      setProfileSource({ packageDirectories: [store], findCanonicalResource: vi.fn().mockResolvedValue(null) });
      const resolveFor = (profile?: string) => resolveContextQuestionnaire(
        { resourceType: 'QuestionnaireResponse', questionnaire: url, ...(profile ? { meta: { profile: [profile] } } : {}) },
        new QuestionnaireContextRegistry(),
        { organizationId: 7, serverId: 314, fhirVersion: 'R4' },
      );

      try {
        await expect(resolveFor('http://hl7.org/fhir/us/core/StructureDefinition/us-core-questionnaireresponse|7.0.0'))
          .resolves.toMatchObject({ version: '7.0.0' });
        await expect(resolveFor()).resolves.toMatchObject({ version: '9.0.0' });
        // A profile from another IG says nothing about this Questionnaire's release.
        await expect(resolveFor('http://example.org/fhir/StructureDefinition/response|7.0.0'))
          .resolves.toMatchObject({ version: '9.0.0' });
      } finally {
        fs.rmSync(store, { recursive: true, force: true });
      }
    });
  });
});

describe("dependency-pinned-profile-references", () => {
  const TYPE_SYSTEM = 'http://example.org/CodeSystem/identifier-type';
  const KVID = 'http://example.org/basis/StructureDefinition/identifier-kvid-10';
  const ISIK_V2_PATIENT = 'http://example.org/isik/v2/StructureDefinition/Patient';
  const ISIP_PATIENT = 'http://example.org/isip/StructureDefinition/Pflegeempfaenger';

  const patient = {
    resourceType: 'Patient',
    id: 'pflegeempfaenger',
    meta: { profile: [ISIP_PATIENT] },
    identifier: [{
      type: { coding: [{ system: TYPE_SYSTEM, code: 'GKV' }] },
      system: 'http://example.org/sid/kvid-10',
      value: 'A123456789',
    }],
  };

  describe('dependency-pinned profile references', () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
      clearCanonicalPinCaches();
      await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })));
      tempDirs.length = 0;
    });

    async function validateAgainstStore(basisReleases: string[]): Promise<ValidationIssue[]> {
      const store = await mkdtemp(path.join(tmpdir(), 'records-dependency-pins-'));
      tempDirs.push(store);
      await writeIsipChain(store, basisReleases);
      const validator = new RecordsValidator({ packageCachePath: store, autoDownload: false });
      await validator.waitForInitialization();
      const result = await validator.validate(patient, undefined, 'R4');
      const issues = Array.isArray(result) ? result : (result as { issues?: Array<{ code?: string }> }).issues ?? [];
      return issues as ValidationIssue[];
    }

    it('keeps the unavailable original literal visible with both Basis releases installed', async () => {
      const issues = await validateAgainstStore(['1.4.0', '1.5.4']);
      expect(issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'profile-reference-unavailable',
        details: expect.objectContaining({ validationComplete: false, dependency: { name: 'example.isik', version: '2.0.4' } }) })]));
      expect(issues.map(issue => issue.code)).not.toContain('profile-slice-pattern-mismatch');
    }, 60_000);

    it('keeps the unavailable original literal visible without inventing a newest-release violation', async () => {
      const issues = await validateAgainstStore(['1.5.4']);
      expect(issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'profile-reference-unavailable',
        details: expect.objectContaining({ validationComplete: false, dependency: { name: 'example.isik', version: '2.0.4' } }) })]));
      expect(issues.map(issue => issue.code)).not.toContain('profile-slice-pattern-mismatch');
    }, 60_000);
  });

  async function writeIsipChain(store: string, basisReleases: string[]): Promise<void> {
    await writePackage(store, 'example.isip', '1.0.2', { 'example.isik': '2.0.4' }, [profile({
      url: ISIP_PATIENT,
      version: '1.0.2',
      type: 'Patient',
      baseDefinition: ISIK_V2_PATIENT,
      elements: [
        { id: 'Patient', path: 'Patient' },
        { id: 'Patient.identifier:VersichertenId-GKV.value', path: 'Patient.identifier.value', min: 1 },
      ],
    })]);
    await writePackage(store, 'example.isik', '2.0.0', { 'example.basis': '1.4.0' }, [profile({
      url: ISIK_V2_PATIENT,
      version: '2.0.0',
      type: 'Patient',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
      elements: [
        { id: 'Patient', path: 'Patient' },
        {
          id: 'Patient.identifier',
          path: 'Patient.identifier',
          slicing: { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'open' },
          min: 1,
        },
        {
          id: 'Patient.identifier:VersichertenId-GKV',
          path: 'Patient.identifier',
          sliceName: 'VersichertenId-GKV',
          min: 0,
          max: '1',
          type: [{ code: 'Identifier', profile: [KVID] }],
          patternIdentifier: { type: { coding: [{ system: TYPE_SYSTEM, code: 'GKV' }] } },
        },
      ],
    })]);
    for (const release of basisReleases) {
      await writePackage(store, 'example.basis', release, {}, [profile({
        url: KVID,
        version: release,
        type: 'Identifier',
        kind: 'complex-type',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Identifier',
        elements: [
          { id: 'Identifier', path: 'Identifier' },
          {
            id: 'Identifier.type',
            path: 'Identifier.type',
            min: 1,
            patternCodeableConcept: {
              coding: [{ system: TYPE_SYSTEM, code: release.startsWith('1.4.') ? 'GKV' : 'KVZ10' }],
            },
          },
        ],
      })]);
    }
  }

  function profile(input: {
    url: string;
    version: string;
    type: string;
    kind?: string;
    baseDefinition: string;
    elements: Array<Record<string, unknown>>;
  }): Record<string, unknown> {
    return {
      resourceType: 'StructureDefinition',
      id: input.url.split('/').pop(),
      url: input.url,
      version: input.version,
      name: input.url.split('/').pop()!.replace(/[^A-Za-z0-9]/g, ''),
      status: 'active',
      kind: input.kind ?? 'resource',
      abstract: false,
      type: input.type,
      baseDefinition: input.baseDefinition,
      derivation: 'constraint',
      fhirVersion: '4.0.1',
      differential: { element: input.elements },
    };
  }

  async function writePackage(
    store: string,
    name: string,
    version: string,
    dependencies: Record<string, string>,
    resources: Array<Record<string, unknown>>,
  ): Promise<void> {
    const packageDir = path.join(store, `${name}#${version}`, 'package');
    await mkdir(packageDir, { recursive: true });
    await writeFile(path.join(packageDir, 'package.json'), JSON.stringify({
      name,
      version,
      fhirVersions: ['4.0.1'],
      dependencies: { 'hl7.fhir.r4.core': '4.0.1', ...dependencies },
    }));
    for (const resource of resources) {
      await writeFile(
        path.join(packageDir, `StructureDefinition-${String(resource.id)}.json`),
        JSON.stringify(resource),
      );
    }
  }
});

describe("embedded-validation-drain", () => {
  const children = [{ resourceType: 'Patient', id: 'first' }, { resourceType: 'Patient', id: 'second' }];
  const contained = { resourceType: 'Observation', contained: children };
  const parameters = { resourceType: 'Parameters', parameter: children.map(resource => ({ name: 'child', resource })) };

  function deferred() {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((complete, fail) => { resolve = complete; reject = fail; });
    return { promise, resolve, reject };
  }

  function aspectValidator(validateChild: () => Promise<void>) {
    return async () => {
      await validateChild();
      return { isValid: true, aspects: [] };
    };
  }

  function legacyOptions(validateChild: () => Promise<void>) {
    return { recursionDepth: 0, maxDepth: 3, validate: async () => { await validateChild(); return []; } };
  }

  const paths: Array<{ name: string; run(validateChild: () => Promise<void>): Promise<unknown> }> = [
    { name: 'multi-aspect contained', run: validate => appendContainedResourceValidationResults(
      contained, 'R4', 0, aspectValidator(validate), [], undefined, undefined,
    ) },
    { name: 'multi-aspect Parameters', run: validate => appendParametersResourceValidationResults(
      parameters, 'R4', 0, aspectValidator(validate), [], undefined, undefined,
    ) },
    { name: 'multi-aspect Bundle chunk', run: validate => appendBundleEntryValidationResults(
      { resourceType: 'Bundle', type: 'collection', entry: [...children, { resourceType: 'Patient', id: 'later' }]
        .map(resource => ({ resource })) },
      'R4', 0, aspectValidator(validate), [], undefined,
      issues => ({ resultIssues: issues, evidenceIssues: issues }),
    ) },
    { name: 'legacy contained', run: validate => validateContainedResourceTree(contained, legacyOptions(validate)) },
    { name: 'legacy Parameters', run: validate => validateParametersResourceTree(parameters, legacyOptions(validate)) },
  ];

  describe.each(paths)('$name cancellation drains admitted children', ({ run }) => {
    afterEach(() => vi.unstubAllEnvs());

    it('waits for the second child before rejecting the first abort and never starts another chunk', async () => {
      vi.stubEnv('VALIDATION_BUNDLE_ENTRY_CONCURRENCY', '2');
      const first = deferred();
      const second = deferred();
      const abort = new BatchValidationAbortedError();
      let started = 0;
      let settled = false;
      const observed = run(() => (++started === 1 ? first.promise : second.promise))
        .then(() => { settled = true; return undefined; }, error => { settled = true; return error; });
      expect(started).toBe(2);
      first.reject(abort);
      await new Promise<void>(resolve => setImmediate(resolve));
      const settledBeforeDrain = settled;
      second.resolve();
      expect(await observed).toBe(abort);
      expect(settledBeforeDrain).toBe(false);
      expect(started).toBe(2);
    });
  });

  // The reference validator evaluates dom-6 as `(%rootResource != $this) or text.div.exists()`.
  describe('narrative advice for contained resources', () => {
    const narrativeless = (resourceType: string) => ({
      isValid: true,
      aspects: [{ aspect: 'profile', validationTime: 0, isValid: true, issues: [
        { aspect: 'profile', severity: 'warning' as const, code: 'dom-6', path: `${resourceType}.text`, message: 'A resource should have narrative' },
        { aspect: 'profile', severity: 'error' as const, code: 'required', path: `${resourceType}.name`, message: 'name required' },
      ] }],
    });

    it('is left out, as a contained resource is not the resource validated', async () => {
      const aspects: Parameters<typeof appendContainedResourceValidationResults>[4] = [];
      await appendContainedResourceValidationResults(contained, 'R4', 0, async () => narrativeless('Patient'), aspects, undefined, undefined);
      expect(aspects.flatMap(aspect => aspect.issues).map(issue => issue.code)).toEqual(['required', 'required']);

      const legacy = await validateContainedResourceTree(contained, {
        recursionDepth: 0, maxDepth: 3, validate: async () => narrativeless('Patient').aspects[0].issues,
      });
      expect(legacy.map(issue => issue.code)).toEqual(['required', 'required']);
    });
  });
});

describe("ig-global-and-parameters-profile", () => {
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
});

describe("mandated-profile-pass", () => {
  const systolic = {
    resourceType: 'Observation',
    status: 'final',
    code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] },
  };

  const issue = (code: string, message: string, path = 'Observation.component'): ValidationIssue => ({
    severity: 'error', code, path, message, aspect: 'structural',
  } as ValidationIssue);

  describe('mandatedProfileBeside', () => {
    it('names the profile the code requires next to a declared one', () => {
      expect(mandatedProfileBeside(systolic, 'http://hl7.org/fhir/StructureDefinition/vitalsigns'))
        .toBe('http://hl7.org/fhir/StructureDefinition/bp');
    });

    it('names it next to the base canonical too', () => {
      expect(mandatedProfileBeside(systolic, 'http://hl7.org/fhir/StructureDefinition/Observation'))
        .toBe('http://hl7.org/fhir/StructureDefinition/bp');
    });

    it('uses the selected edition instead of also applying an unversioned mandated profile', () => {
      const pinned = 'http://hl7.org/fhir/StructureDefinition/bp|4.0.0';
      expect(mandatedProfileBeside({ ...systolic, meta: { profile: [pinned] } },
        'http://hl7.org/fhir/StructureDefinition/vitalsigns')).toBe(pinned);
    });

    it('names nothing once the mandated profile is the applied one', () => {
      expect(mandatedProfileBeside(systolic, 'http://hl7.org/fhir/StructureDefinition/bp')).toBeNull();
      expect(mandatedProfileBeside(systolic, 'http://hl7.org/fhir/StructureDefinition/bp|4.0.1')).toBeNull();
    });

    it('names nothing for a resource whose code mandates no profile', () => {
      const laboratory = {
        resourceType: 'Observation',
        code: { coding: [{ system: 'http://loinc.org', code: '718-7' }] },
      };
      expect(mandatedProfileBeside(laboratory, 'http://hl7.org/fhir/StructureDefinition/Observation')).toBeNull();
      expect(mandatedProfileBeside({ resourceType: 'Patient' }, 'x')).toBeNull();
    });
  });

  describe('mandatedProfileAdditions', () => {
    it('retains conformance failures downgraded by strictness policy', () => {
      const downgraded = { ...issue('structural-cardinality-min', 'too few'),
        severity: 'warning' as const, rawSeverity: 'error' as const };
      expect(mandatedProfileAdditions([], [downgraded], 'urn:mandated'))
        .toEqual([{ ...downgraded, profile: 'urn:mandated' }]);
    });

    it('preserves distinct missing slices at the same element', () => {
      const slice = (name: string) => ({ ...issue('profile-slice-min-cardinality', `Missing ${name}`),
        aspect: 'profile' as const, details: { sliceName: name } });
      expect(mandatedProfileAdditions([slice('systolic')], [slice('systolic'), slice('diastolic')], 'urn:bp'))
        .toMatchObject([{ details: { sliceName: 'diastolic' } }]);
    });

    it('keeps active evidence beside an earlier suppressed copy', () => {
      const constraint = issue('structural-cardinality-min', 'too few');
      expect(mandatedProfileAdditions([{ ...constraint, disposition: 'suppressed' }], [constraint], 'urn:bp'))
        .toHaveLength(1);
    });

    it('contributes only what the applied profile did not report', () => {
      const reported = [issue('structural-cardinality-min', 'too few values')];
      const additions = mandatedProfileAdditions(
        reported,
        [
          issue('structural-cardinality-min', 'too few values'),
          issue('profile-slice-min-cardinality', 'BPCode', 'Observation.code.coding'),
        ],
        'http://hl7.org/fhir/StructureDefinition/bp',
      );
      expect(additions.map(added => added.code)).toEqual(['profile-slice-min-cardinality']);
    });

    it('attributes an addition to the mandated profile, leaving a stated one alone', () => {
      const [attributed, stated] = mandatedProfileAdditions(
        [],
        [
          issue('structural-cardinality-min', 'too few values'),
          {
            ...issue('profile-slice-min-cardinality', 'BPCode', 'Observation.code.coding'),
            profile: 'urn:already-stated',
          },
        ],
        'http://hl7.org/fhir/StructureDefinition/bp',
      );
      expect(attributed.profile).toBe('http://hl7.org/fhir/StructureDefinition/bp');
      expect(stated.profile).toBe('urn:already-stated');
    });

    it('leaves everything the mandated profile does not constrain out', () => {
      const additions = mandatedProfileAdditions(
        [],
        [
          { ...issue('terminology-codesystem-unresolvable', 'unverified'), severity: 'warning', aspect: 'terminology' },
          { ...issue('terminology-binding-required-code', 'not in value set'), aspect: 'terminology' },
          { ...issue('profile-slice-open-unmatched', 'no slice'), severity: 'information', aspect: 'profile' },
        ] as ValidationIssue[],
        'http://hl7.org/fhir/StructureDefinition/bp',
      );
      expect(additions).toEqual([]);
    });

    it('keeps one copy when the mandated pass repeats itself', () => {
      const additions = mandatedProfileAdditions(
        [],
        [issue('structural-cardinality-min', 'too few values'), issue('structural-cardinality-min', 'too few values')],
        'http://hl7.org/fhir/StructureDefinition/bp',
      );
      expect(additions).toHaveLength(1);
    });

    it('retains mandated terminology binding warnings/errors when primary pass fell back to base SD', () => {
      const extensibleWarning = {
        severity: 'warning',
        code: 'terminology-binding-extensible',
        path: 'Observation.component[0].code',
        message: 'Not in Vital Signs value set',
        aspect: 'terminology',
      } as ValidationIssue;
      const unverifiedInfo = {
        severity: 'information',
        code: 'terminology-codesystem-unverified',
        path: 'Observation.code.coding[0].code',
        message: 'Could not verify locally',
        aspect: 'terminology',
      } as ValidationIssue;
      const preferredInfo = {
        severity: 'info',
        code: 'terminology-binding-preferred',
        path: 'Observation.category[1]',
        message: 'Not in preferred value set',
        aspect: 'terminology',
      } as ValidationIssue;

      expect(mandatedProfileAdditions([], [extensibleWarning, unverifiedInfo, preferredInfo],
        'http://hl7.org/fhir/StructureDefinition/heartrate', { includeTerminologyBindings: true }))
        .toEqual([{ ...extensibleWarning, profile: 'http://hl7.org/fhir/StructureDefinition/heartrate' }]);

      expect(mandatedProfileAdditions([], [extensibleWarning],
        'http://hl7.org/fhir/StructureDefinition/heartrate')).toEqual([]);
    });
  });

  describe('isBaseResourceStructureDefinition', () => {
    it('matches versioned and unversioned base resource definitions only', () => {
      expect(isBaseResourceStructureDefinition(
        { url: 'http://hl7.org/fhir/StructureDefinition/Observation' }, 'Observation',
      )).toBe(true);
      expect(isBaseResourceStructureDefinition(
        { url: 'http://hl7.org/fhir/StructureDefinition/Observation|4.0.1' }, 'Observation',
      )).toBe(true);
      expect(isBaseResourceStructureDefinition(
        { url: 'http://hl7.org/fhir/uv/phd/StructureDefinition/PhdNumericObservation|2.0.0' }, 'Observation',
      )).toBe(false);
      expect(isBaseResourceStructureDefinition(undefined, 'Observation')).toBe(false);
    });
  });
});

describe("merge-declared-profile-extensions", () => {
  const RECOMMENDED_ACTION = 'http://hl7.org/fhir/uv/genomics-reporting/StructureDefinition/recommended-action';

  describe('mergeDeclaredProfileIssues extension selector deduplication', () => {
    it('merges an indexed extension issue and a url-selected duplicate across declared profiles without collapsing distinct repeats', () => {
      const existing = [
        issue({
          aspect: 'structural',
          code: 'reference-target-type-invalid',
          severity: 'error',
          path: 'DiagnosticReport.extension[0].value.ofType(Reference)',
          resourceType: 'DiagnosticReport',
          message: "The type 'Patient' implied by the reference URL Patient/aaa is not a valid Target for this element (must be one of [Task])",
          details: { actualTarget: 'Patient', allowedTargets: ['Task'], reference: 'Patient/aaa' },
        }),
        issue({
          aspect: 'structural',
          code: 'reference-target-type-invalid',
          severity: 'error',
          path: 'DiagnosticReport.extension[1].value.ofType(Reference)',
          resourceType: 'DiagnosticReport',
          message: "The type 'Patient' implied by the reference URL Patient/bbb is not a valid Target for this element (must be one of [Task])",
          details: { actualTarget: 'Patient', allowedTargets: ['Task'], reference: 'Patient/bbb' },
        }),
      ];

      const incoming = [
        issue({
          aspect: 'structural',
          code: 'reference-target-type-invalid',
          severity: 'error',
          path: `DiagnosticReport.extension[url='${RECOMMENDED_ACTION}'].value.ofType(Reference)`,
          resourceType: 'DiagnosticReport',
          message: "The type 'Patient' implied by the reference URL Patient/aaa is not a valid Target for this element (must be one of [Task])",
          details: { actualTarget: 'Patient', allowedTargets: ['Task'], reference: 'Patient/aaa' },
        }),
        issue({
          aspect: 'structural',
          code: 'reference-target-type-invalid',
          severity: 'error',
          path: `DiagnosticReport.extension[url='${RECOMMENDED_ACTION}'].value.ofType(Reference)`,
          resourceType: 'DiagnosticReport',
          message: "The type 'Patient' implied by the reference URL Patient/bbb is not a valid Target for this element (must be one of [Task])",
          details: { actualTarget: 'Patient', allowedTargets: ['Task'], reference: 'Patient/bbb' },
        }),
      ];

      mergeDeclaredProfileIssues(existing, incoming);

      expect(existing).toHaveLength(2);
      expect(existing.map(item => item.path)).toEqual([
        'DiagnosticReport.extension[0].value.ofType(Reference)',
        'DiagnosticReport.extension[1].value.ofType(Reference)',
      ]);
    });

    it('prefers the indexed extension path when the url-selected profile runs first', () => {
      const existing = [
        issue({
          aspect: 'structural',
          code: 'reference-target-type-invalid',
          severity: 'error',
          path: `DiagnosticReport.extension[url='${RECOMMENDED_ACTION}'].value.ofType(Reference)`,
          resourceType: 'DiagnosticReport',
          message: "The type 'Patient' implied by the reference URL Patient/aaa is not a valid Target for this element (must be one of [Task])",
        }),
      ];
      const incoming = [
        issue({
          aspect: 'structural',
          code: 'reference-target-type-invalid',
          severity: 'error',
          path: 'DiagnosticReport.extension[0].value.ofType(Reference)',
          resourceType: 'DiagnosticReport',
          message: "The type 'Patient' implied by the reference URL Patient/aaa is not a valid Target for this element (must be one of [Task])",
        }),
      ];

      mergeDeclaredProfileIssues(existing, incoming);

      expect(existing).toHaveLength(1);
      expect(existing[0].path).toBe('DiagnosticReport.extension[0].value.ofType(Reference)');
    });

    it('keeps distinct indexed sibling extensions even when they share the same message', () => {
      const existing = [
        issue({
          aspect: 'structural',
          code: 'profile-extension-missing-value',
          severity: 'error',
          path: 'DiagnosticReport.extension[0]',
          resourceType: 'DiagnosticReport',
          message: 'Extension requires a value',
        }),
      ];
      const incoming = [
        issue({
          aspect: 'structural',
          code: 'profile-extension-missing-value',
          severity: 'error',
          path: 'DiagnosticReport.extension[1]',
          resourceType: 'DiagnosticReport',
          message: 'Extension requires a value',
        }),
      ];

      mergeDeclaredProfileIssues(existing, incoming);

      expect(existing).toHaveLength(2);
    });

    it('keeps distinct invalid references reported on repeated url-selected extensions during dedupeIssues', () => {
      const deduped = dedupeIssues([
        issue({
          aspect: 'structural',
          code: 'reference-target-type-invalid',
          severity: 'error',
          path: `DiagnosticReport.extension[url='${RECOMMENDED_ACTION}'].value.ofType(Reference)`,
          resourceType: 'DiagnosticReport',
          message: "The type 'Patient' implied by the reference URL Patient/aaa is not a valid Target for this element (must be one of [Task])",
          details: { actualTarget: 'Patient', allowedTargets: ['Task'], reference: 'Patient/aaa' },
        }),
        issue({
          aspect: 'structural',
          code: 'reference-target-type-invalid',
          severity: 'error',
          path: `DiagnosticReport.extension[url='${RECOMMENDED_ACTION}'].value.ofType(Reference)`,
          resourceType: 'DiagnosticReport',
          message: "The type 'Patient' implied by the reference URL Patient/bbb is not a valid Target for this element (must be one of [Task])",
          details: { actualTarget: 'Patient', allowedTargets: ['Task'], reference: 'Patient/bbb' },
        }),
      ]);

      expect(deduped).toHaveLength(2);
    });
  });
});

describe("mustsupport-strictness", () => {
  /**
   * Mocks and Setup
   */
  const mockSdLoader = {
      loadProfile: async () => ({
          resourceType: 'StructureDefinition',
          url: 'http://example.org/StructureDefinition/TestPatient',
          snapshot: {
              element: [
                  {
                      path: 'Patient',
                      min: 0,
                      max: '*'
                  },
                  {
                      path: 'Patient.identifier',
                      min: 0,
                      max: '*',
                      mustSupport: true
                  }
              ]
          }
      })
  } as unknown as StructureDefinitionLoader;

  describe('MustSupport Strictness', () => {
      let executor: StructuralExecutor;

      beforeAll(() => {
          executor = new StructuralExecutor(mockSdLoader);
      });

      it('should report warning by default (standard strictness)', async () => {
          const resource = {
              resourceType: 'Patient',
              id: 'test'
              // Missing identifier
          };

          const issues = await executor.validate(resource, {
              resource,
              resourceType: 'Patient',
              structureDef: await mockSdLoader.loadProfile(''),
              fhirVersion: 'R4',
              getValueAtPath,
              settings: {
                  validationStrictness: 'standard'
              }
          });

          const mustSupportIssue = issues.find(i => i.code === 'profile-mustsupport-missing');
          expect(mustSupportIssue).toBeDefined();
      });

      it('should report warning for strict strictness', async () => {
          const resource = {
              resourceType: 'Patient',
              id: 'test'
          };

          const issues = await executor.validate(resource, {
              resource,
              resourceType: 'Patient',
              structureDef: await mockSdLoader.loadProfile(''),
              fhirVersion: 'R4',
              getValueAtPath,
              settings: {
                  validationStrictness: 'strict'
              }
          });

          const mustSupportIssue = issues.find(i => i.code === 'profile-mustsupport-missing');
          expect(mustSupportIssue).toBeDefined();
      });

      it('should report info for compatibility strictness', async () => {
          const resource = {
              resourceType: 'Patient',
              id: 'test'
          };

          const issues = await executor.validate(resource, {
              resource,
              resourceType: 'Patient',
              structureDef: await mockSdLoader.loadProfile(''),
              fhirVersion: 'R4',
              getValueAtPath,
              settings: {
                  validationStrictness: 'compatibility'
              }
          });

          const mustSupportIssue = issues.find(i => i.code === 'profile-mustsupport-missing');
          expect(mustSupportIssue).toBeDefined();
      });

      it('should default to warning if no settings provided', async () => {
          const resource = {
              resourceType: 'Patient',
              id: 'test'
          };

          const issues = await executor.validate(resource, {
              resource,
              resourceType: 'Patient',
              structureDef: await mockSdLoader.loadProfile(''),
              fhirVersion: 'R4',
              getValueAtPath
              // No settings
          });

          const mustSupportIssue = issues.find(i => i.code === 'profile-mustsupport-missing');
          expect(mustSupportIssue).toBeDefined();
      });

      it('applies contextual MustSupport skips on the direct snapshot path', async () => {
          const resource = {
              resourceType: 'Encounter',
              id: 'ambulatory',
              status: 'finished',
              class: {
                  system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode',
                  code: 'AMB'
              }
          };
          const structureDef = {
              resourceType: 'StructureDefinition',
              url: 'http://example.org/StructureDefinition/TestEncounter',
              snapshot: {
                  element: [
                      { path: 'Encounter' },
                      { path: 'Encounter.hospitalization', min: 0, max: '1', mustSupport: true }
                  ]
              }
          };

          const issues = await executor.validate(resource, {
              resource,
              resourceType: 'Encounter',
              structureDef,
              fhirVersion: 'R4',
              getValueAtPath,
              settings: {
                  validationStrictness: 'standard'
              }
          });

          expect(issues).not.toContainEqual(expect.objectContaining({
              code: 'profile-mustsupport-missing',
              path: 'Encounter.hospitalization'
          }));
      });
  });
});

describe("parameters-resource-validation", () => {
  const issueFixture = (overrides: Partial<ValidationIssue>): ValidationIssue => ({
    id: 'issue-1',
    aspect: 'structural',
    severity: 'warning',
    code: 'date-year-implausible',
    message: 'implausible year',
    path: 'Patient.birthDate',
    resourceType: 'Patient',
    ...overrides,
  } as ValidationIssue);

  describe('collectParametersEmbeddedResources', () => {
    it('collects parameter[].resource entries with their instance paths', () => {
      const parameters = {
        resourceType: 'Parameters',
        parameter: [
          { name: 'MemberPatient', resource: { resourceType: 'Patient', id: 'p1' } },
          { name: 'flag', valueBoolean: true },
          { name: 'OldCoverage', resource: { resourceType: 'Coverage', id: 'c1' } },
        ],
      };

      const collected = collectParametersEmbeddedResources(parameters);

      expect(collected.map(entry => entry.pathPrefix)).toEqual([
        'Parameters.parameter[0].resource',
        'Parameters.parameter[2].resource',
      ]);
      expect(collected[0].profileUrl).toBe('http://hl7.org/fhir/StructureDefinition/Patient');
    });

    it('collects resources nested inside parameter parts', () => {
      const parameters = {
        resourceType: 'Parameters',
        parameter: [{
          name: 'match',
          part: [
            { name: 'item', resource: { resourceType: 'Patient', id: 'nested' } },
          ],
        }],
      };

      const collected = collectParametersEmbeddedResources(parameters);

      expect(collected.map(entry => entry.pathPrefix)).toEqual([
        'Parameters.parameter[0].part[0].resource',
      ]);
    });

    it('returns nothing for non-Parameters resources', () => {
      expect(collectParametersEmbeddedResources({ resourceType: 'Patient' })).toEqual([]);
      expect(collectParametersEmbeddedResources(null)).toEqual([]);
    });
  });

  describe('rebaseParametersEmbeddedIssue', () => {
    it('rewrites the issue path under the parameter resource prefix', () => {
      const rebased = rebaseParametersEmbeddedIssue(
        issueFixture({ path: 'Patient.birthDate' }),
        'Parameters.parameter[0].resource',
        { resourceType: 'Patient', id: 'p1' },
      );

      expect(rebased.path).toBe('Parameters.parameter[0].resource.birthDate');
      expect(rebased.resourceType).toBe('Parameters');
      expect(rebased.details).toMatchObject({
        embeddedResourceType: 'Patient',
        embeddedResourceId: 'p1',
        originalPath: 'Patient.birthDate',
      });
    });

    it('maps a root-level path onto the prefix itself', () => {
      const rebased = rebaseParametersEmbeddedIssue(
        issueFixture({ path: 'Patient' }),
        'Parameters.parameter[1].resource',
        { resourceType: 'Patient' },
      );

      expect(rebased.path).toBe('Parameters.parameter[1].resource');
    });
  });

  describe('validateParametersResourceTree', () => {
    it('validates every embedded resource and drops metadata-aspect noise', async () => {
      const parameters = {
        resourceType: 'Parameters',
        parameter: [
          { name: 'MemberPatient', resource: { resourceType: 'Patient', birthDate: '2140-12-25' } },
        ],
      };

      const issues = await validateParametersResourceTree(parameters, {
        recursionDepth: 0,
        maxDepth: 3,
        validate: async () => [
          issueFixture({ path: 'Patient.birthDate' }),
          issueFixture({ aspect: 'metadata', code: 'missing-meta', path: 'meta' }),
        ],
      });

      expect(issues.map(issue => issue.code)).toEqual(['date-year-implausible']);
      expect(issues[0].path).toBe('Parameters.parameter[0].resource.birthDate');
    });

    it('stops recursing at the embedded-resource depth limit', async () => {
      const parameters = {
        resourceType: 'Parameters',
        parameter: [{ name: 'p', resource: { resourceType: 'Patient' } }],
      };

      const issues = await validateParametersResourceTree(parameters, {
        recursionDepth: 3,
        maxDepth: 3,
        validate: async () => [issueFixture({})],
      });

      expect(issues).toEqual([]);
    });
  });
});

describe("patient-dom6-public-owner", () => {
  const profileUrl = 'https://records.test/StructureDefinition/active-patient';
  const modes = [
    { strict: false, cap: 'inherit' }, { strict: true, cap: 'inherit' },
    { strict: false, cap: 'info' }, { strict: true, cap: 'info' },
  ] as const;

  function definition(): StructureDefinition {
    return {
      resourceType: 'StructureDefinition', url: profileUrl, name: 'ControlledActivePatient',
      status: 'active', kind: 'resource', abstract: false, type: 'Patient', fhirVersion: '4.0.1',
      snapshot: { element: [
        { id: 'Patient', path: 'Patient', min: 0, max: '*', constraint: [{ key: 'dom-6', severity: 'error',
          human: 'Controlled Patient must be active', expression: 'active = true', source: profileUrl }] },
        { id: 'Patient.id', path: 'Patient.id', min: 0, max: '1', type: [{ code: 'id' }] },
        { id: 'Patient.active', path: 'Patient.active', min: 0, max: '1', type: [{ code: 'boolean' }] },
        { id: 'Patient.text', path: 'Patient.text', min: 0, max: '1', type: [{ code: 'Narrative' }] },
        { id: 'Patient.text.status', path: 'Patient.text.status', min: 0, max: '1', type: [{ code: 'code' }] },
        { id: 'Patient.text.div', path: 'Patient.text.div', min: 0, max: '1', type: [{ code: 'xhtml' }] },
      ] },
    };
  }

  function settings(strict: boolean, cap: 'inherit' | 'info'): ValidationSettings {
    const baseline = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
    if (!baseline.packageDownload) throw new Error('Maintained R4 defaults must declare package download policy');
    return {
      ...baseline, terminologyServers: [], profileSources: { simplifier: false, packageRegistry: false },
      packageDownload: { ...baseline.packageDownload, autoDownload: false },
      terminologyResolution: { ...baseline.terminologyResolution, strategy: 'local-only' },
      validationStrictness: strict ? 'strict' : 'standard', bestPracticeSeverity: 'warning', advisorRules: [],
      aspects: { ...baseline.aspects,
        structural: { enabled: true, engine: 'records', severity: cap },
        profile: { enabled: true, engine: 'records', severity: 'inherit' },
        terminology: { ...baseline.aspects.terminology, enabled: false },
        reference: { ...baseline.aspects.reference, enabled: false },
        invariant: { ...baseline.aspects.invariant, enabled: false },
        custom_rule: { ...baseline.aspects.custom_rule, enabled: false },
        metadata: { ...baseline.aspects.metadata, enabled: false },
      },
    };
  }

  interface Observation {
    phase: 'single' | 'batch'; selected: StructureDefinition; selectedBefore: string;
    selectedAfterExecutor: string; selectedAfterPublication?: string;
    profileUrl: string; strictMode: boolean; issues: ValidationIssue[];
    returnedBytes: string; afterPublicationBytes?: string;
  }

  function failures(issues: ValidationIssue[]): ValidationIssue[] {
    return issues.filter(issue => issue.code === 'dom-6' && issue.ruleId === 'dom-6');
  }

  describe('real public dom-6 owner beside present Narrative with no div', () => {
    for (const mode of modes) {
      it.each([false, true])(`observes active=%s with strict=${mode.strict} and structural cap=${mode.cap}`, async active => {
        const cache = await mkdtemp(join(tmpdir(), 'records-dom6-public-owner-'));
        const validator = new RecordsValidator({ packageCachePath: cache, bundledProfilesPath: null,
          terminologyPackageDirectories: [], prewarmProfileSource: false, autoDownload: false,
          enableCaching: false, strictMode: mode.strict, timeout: 30_000 });
        const selected = definition();
        const selectedBytes = JSON.stringify(selected);
        const resource = { resourceType: 'Patient', id: 'controlled-active', active, text: { status: 'generated' } };
        const resourceBytes = JSON.stringify(resource);
        const observations: Observation[] = [];
        let phase: Observation['phase'] = 'single';
        const original = ProfileExecutor.prototype.validate;
        const spy = vi.spyOn(ProfileExecutor.prototype, 'validate').mockImplementation(async function (this: ProfileExecutor, context) {
          const selectedBefore = JSON.stringify(context.structureDef);
          const issues = await original.call(this, context);
          observations.push({ phase, selected: context.structureDef, selectedBefore,
            selectedAfterExecutor: JSON.stringify(context.structureDef), profileUrl: context.profileUrl,
            strictMode: context.strictMode, issues, returnedBytes: JSON.stringify(issues) });
          return issues;
        });
        const finishObservation = () => {
          for (const row of observations.filter(row => row.phase === phase)) {
            row.afterPublicationBytes = JSON.stringify(row.issues);
            row.selectedAfterPublication = JSON.stringify(row.selected);
          }
        };
        try {
          await validator.waitForInitialization();
          expect(validator.getSdLoader().registerExternalProfile(selected, 'R4')).toBe(true);
          const effective = settings(mode.strict, mode.cap);
          const single = await validator.validate(resource, profileUrl, 'R4', effective);
          finishObservation();
          phase = 'batch';
          const results = await validator.validateBatch([resource], { fhirVersion: 'R4', profileUrl,
            aspects: ['structural', 'profile'], settings: effective, maxConcurrency: 1 });
          finishObservation();
          const batch = results.get(resource);
          if (!batch || Array.isArray(batch)) throw new Error('Expected actual public multi-aspect result');
          const publishedBatch = batch.aspects.flatMap(aspect => aspect.issues);
          const evidence = batch.aspects.flatMap(aspect => aspect.evidenceIssues ?? []);
          console.info('DOM6_PUBLIC_OWNER_OBSERVATION', JSON.stringify({ mode, resource, selected,
            observations, single, batch }));

          expect.soft(observations.map(row => row.phase), 'actual producer call phases').toEqual(['single', 'batch']);
          for (const row of observations) {
            expect.soft(row.selectedBefore, 'selected SD before executor').toBe(selectedBytes);
            expect.soft(row.selectedAfterExecutor, 'selected SD after executor').toBe(selectedBytes);
            expect.soft(row.selectedAfterPublication, 'selected SD after publication').toBe(selectedBytes);
            expect.soft(row.profileUrl, 'actual context profile URL').toBe(profileUrl);
            expect.soft(row.strictMode, 'actual context strict mode').toBe(mode.strict);
            expect.soft(row.afterPublicationBytes, 'actual returned array unchanged').toBe(row.returnedBytes);
            const produced = failures(row.issues);
            expect.soft(produced, 'real raw constraint occurrence').toHaveLength(active ? 0 : 1);
            if (!active) expect.soft(produced[0], 'raw severity independent of cap').toMatchObject({
              severity: 'error', aspect: 'structural', profile: profileUrl,
              details: { expression: 'active = true', originalSeverity: 'error', escalated: false },
            });
          }
          expect.soft(batch.structureDef, 'batch selected SD body').toEqual(selected);
          expect.soft(JSON.stringify(resource), 'synthetic input unchanged').toBe(resourceBytes);
          for (const issues of [single, publishedBatch]) {
            expect.soft(issues.some(issue => ['profile-not-found', 'profile-not-resolved', 'internal-error',
              'profile-constraint-evaluation-error', 'validation-error'].includes(issue.code ?? '')), 'no selection/evaluation substitution').toBe(false);
            expect.soft(issues.filter(issue => issue.code === 'narrative-missing-div'), 'independent missing-div occurrence').toHaveLength(1);
            expect.soft(failures(issues), 'independent dom-6 publication occurrence').toHaveLength(active ? 0 : 1);
          }
          if (!active) {
            const rawSingle = failures(observations.find(row => row.phase === 'single')?.issues ?? [])[0];
            const rawBatch = failures(observations.find(row => row.phase === 'batch')?.issues ?? [])[0];
            expect.soft(failures(single)[0], 'single harderror publication').toMatchObject({
              severity: mode.cap === 'info' ? 'info' : 'error', aspect: 'structural',
            });
            expect.soft(failures(publishedBatch)[0], 'batch configured publication severity').toMatchObject({
              severity: mode.cap === 'info' ? 'info' : 'error', aspect: 'structural', rawSeverity: 'error',
            });
            expect.soft(failures(evidence)[0], 'evidence retains actual hard raw cause').toMatchObject({
              rawSeverity: 'error', details: { expression: 'active = true', originalSeverity: 'error', escalated: false },
            });
            expect.soft(failures(single)[0]?.id, 'single actual issue identity').toBe(rawSingle?.id);
            expect.soft(failures(publishedBatch)[0]?.id, 'batch actual issue identity').toBe(rawBatch?.id);
            const { causalEvidence, ...publishedDetails } = narrativeDetails(failures(single)[0]);
            expect.soft(publishedDetails, 'single actual details preserved').toEqual(rawSingle?.details);
            expect.soft(causalEvidence, 'single published evidence identity').toMatchObject({ code: 'dom-6', ruleId: 'dom-6' });
          } else {
            expect.soft(failures(evidence), 'passing expression creates no canonical evidence').toHaveLength(0);
          }
          expect.soft(batch.isValid, 'uncapped failures invalid; configured info cap advisory').toBe(mode.cap === 'info');
        } finally {
          spy.mockRestore();
          await rm(cache, { recursive: true, force: true });
        }
      }, 120_000);
    }
  });
});

describe("patient-narrative-identity-boundaries", () => {
  function publishedPair(canonical = canonicalNarrative(), generated = generatedNarrative()) {
    const raw = ownedPair(canonical, generated);
    return carryPatientNarrativeOrigins([raw], applyBestPracticeSeverity(raw, 'warning'));
  }

  function expectIndependent(canonical: ValidationIssue, generated = generatedNarrative()) {
    const published = publishedPair(canonical, generated);
    expect(reconcilePatientNarrativeIssues(published, patientDefinition(), 'R4')).toEqual(published);
  }

  describe('Patient narrative identity boundaries', () => {
    it.each([
      ['custom expression', { details: { expression: 'text.exists()', constraintKey: 'dom-6', originalSeverity: 'warning' } }],
      ['custom constraint source', { details: { expression: 'text.`div`.exists()', constraintKey: 'dom-6', originalSeverity: 'warning', source: 'https://example.org/custom' } }],
      ['different policy message', { message: 'A separate policy explanation' }],
      ['different profile', { profile: 'https://example.org/custom-patient' }],
      ['missing profile', { profile: undefined }],
      ['nested occurrence', { path: 'Bundle.entry[0].resource/Patient.text' }],
      ['different rule owner', { ruleId: 'custom-dom-6' }],
      ['different resource type', { resourceType: 'Condition', path: 'Condition.text' }],
    ] satisfies Array<[string, Partial<ValidationIssue>]>)(
      'preserves %s beside actual generated advice', (_label, changed) => {
        expectIndependent({ ...canonicalNarrative(), ...changed });
      },
    );

    it('preserves two nested lookalikes even with matching nested paths', () => {
      const path = 'Bundle.entry[0].resource/Patient.text';
      expectIndependent({ ...canonicalNarrative(), path }, { ...generatedNarrative(), path });
    });

    it.each(['expression', 'source', 'human', 'severity'] as const)(
      'requires the selected definition to retain canonical %s', field => {
        const definition = patientDefinition();
        const constraint = definition.snapshot!.element[0].constraint![0];
        if (field === 'severity') constraint.severity = 'error';
        else constraint[field] = 'custom';
        const issues = publishedPair();
        expect(reconcilePatientNarrativeIssues(issues, definition, 'R4')).toEqual(issues);
      },
    );

    it('requires one known root constraint and a supported selected version', () => {
      const missing = patientDefinition();
      missing.snapshot!.element[0].constraint = [];
      const multiple = patientDefinition();
      multiple.snapshot!.element[0].constraint!.push({ ...multiple.snapshot!.element[0].constraint![0] });
      const unknown = patientDefinition();
      delete unknown.fhirVersion;
      const wrongVersion = patientDefinition();
      wrongVersion.fhirVersion = '6.0.0';
      for (const definition of [missing, multiple, unknown, wrongVersion, undefined]) {
        const issues = publishedPair();
        expect(reconcilePatientNarrativeIssues(issues, definition, 'R4')).toEqual(issues);
      }
      const issues = publishedPair();
      expect(reconcilePatientNarrativeIssues(issues, wrongVersion, 'R4')).toEqual(issues);
      expect(reconcilePatientNarrativeIssues(issues, patientDefinition(), 'R6')).toEqual(issues);
      expect(reconcilePatientNarrativeIssues(issues, patientDefinition('R5'), 'R4')).toEqual(issues);
      expect(reconcilePatientNarrativeIssues(issues, patientDefinition(), undefined)).toEqual(issues);
    });

    it.each([undefined, null, 4, '', 'R4', '4.bad', '5.bad', '7.0.0'])(
      'preserves advice for unknown or malformed selected version %s even with an explicit request', version => {
        for (const release of ['R4', 'R5'] as const) {
          const definition = patientDefinition(release);
          definition.fhirVersion = version;
          const issues = publishedPair();
          expect(reconcilePatientNarrativeIssues(issues, definition, release)).toEqual(issues);
        }
      },
    );

    it('accepts source-less normative DomainResource but preserves source-less custom Patient', () => {
      const definition = patientDefinition();
      delete definition.snapshot!.element[0].constraint![0].source;
      const issues = publishedPair();
      expect(reconcilePatientNarrativeIssues(issues, definition, 'R4')).toEqual(issues);
      definition.url = 'http://hl7.org/fhir/StructureDefinition/DomainResource';
      definition.type = 'DomainResource';
      definition.snapshot!.element[0].path = 'DomainResource';
      expect(reconcilePatientNarrativeIssues(issues, definition, 'R4')).toEqual([issues[0]]);
    });

    it('keeps Condition and Observation canonical warnings independently', () => {
      for (const resourceType of ['Condition', 'Observation']) {
        const canonical = { ...canonicalNarrative(), resourceType, path: `${resourceType}.text` };
        const issues = publishedPair(canonical);
        const definition = patientDefinition();
        definition.type = resourceType;
        definition.snapshot!.element[0].path = resourceType;
        expect(reconcilePatientNarrativeIssues(issues, definition, 'R4')).toEqual(issues);
      }
    });
  });

  describe('dom-6 dedupe preserves distinct findings', () => {
    it.each([dedupeIssues, dedupeExactIssues, dedupeResourceTreeIssues])(
      'retains changed expression, source, profile, aspect and occurrence with %s', dedupe => {
        const original = canonicalNarrative();
        const variants: ValidationIssue[] = [
          original,
          { ...original, id: 'expression', details: { ...narrativeDetails(original), expression: 'text.exists()' } },
          { ...original, id: 'source', details: { ...narrativeDetails(original), source: 'https://example.org/custom' } },
          { ...original, id: 'profile', profile: 'https://example.org/custom-patient' },
          { ...original, id: 'aspect', aspect: 'profile' },
          { ...original, id: 'nested-one', path: 'Bundle.entry[0].resource/Patient.text' },
          { ...original, id: 'nested-two', path: 'Bundle.entry[1].resource/Patient.text' },
          { ...original, id: 'contained-one', path: 'Patient.contained[0].text' },
          { ...original, id: 'contained-two', path: 'Patient.contained[1].text' },
        ];
        const before = JSON.stringify(variants);
        expect(dedupe(variants)).toEqual(variants);
        expect(JSON.stringify(variants)).toBe(before);
        expect(dedupe([original, { ...original, id: 'exact-copy' }])).toEqual([original]);
      },
    );
  });
});

describe("patient-narrative-missing-div-ownership", () => {
  function missingDiv(overrides: Partial<ValidationIssue> = {}): ValidationIssue {
    const returned = new NarrativeValidator().validateNarrative({
      ...patientWithoutNarrative, text: { status: 'generated' },
    }, 'Patient');
    const actual = returned.find(issue => issue.code === 'narrative-missing-div');
    if (!actual) throw new Error('The actual narrative owner must report the missing div');
    return { ...actual, profile: PATIENT_PROFILE, ...overrides };
  }

  function expectRetained(issues: ValidationIssue[]): void {
    const before = JSON.stringify(issues);
    const result = dedupeIssuesWithTrace(issues);
    expect(result.issues).toEqual(issues);
    result.issues.forEach((issue, index) => expect(issue).toBe(issues[index]));
    expect(result.suppressions.some(row => row.ruleId === 'narrative-text-over-dom6')).toBe(false);
    expect(JSON.stringify(issues)).toBe(before);
  }

  interface BoundaryCase {
    label: string;
    issue: () => ValidationIssue;
    missing?: () => ValidationIssue;
    owner?: 'generated' | 'canonical';
    loseReceipt?: boolean;
  }

  const boundaries: BoundaryCase[] = [
    { label: 'a different profile constraint expression', owner: 'canonical', issue: () => {
      const actual = canonicalNarrative();
      return { ...actual, details: { ...narrativeDetails(actual), expression: 'text.exists()' } };
    } },
    { label: 'a different constraint source signal', owner: 'canonical', issue: () => {
      const actual = canonicalNarrative();
      return { ...actual, details: { ...narrativeDetails(actual), source: 'https://example.org/custom' } };
    } },
    { label: 'a different constraint profile', owner: 'canonical', issue: () => ({
      ...canonicalNarrative(), profile: 'https://example.org/custom-patient',
    }) },
    { label: 'a strict canonical error', owner: 'canonical', issue: () => canonicalNarrative(true) },
    { label: 'a canonical warning', owner: 'canonical', issue: () => canonicalNarrative() },
    { label: 'an unowned generated lookalike', issue: () => generatedNarrative() },
    { label: 'a generator receipt lost through a plain array copy', owner: 'generated', loseReceipt: true, issue: () => generatedNarrative() },
    { label: 'a generated row governed to error', owner: 'generated', issue: () => ({ ...generatedNarrative(), severity: 'error' }) },
    { label: 'a generated row governed to fatal', owner: 'generated', issue: () => ({ ...generatedNarrative(), severity: 'fatal' }) },
    { label: 'an explicit policy message override', owner: 'generated', issue: () => ({ ...generatedNarrative(), message: 'A separate policy explanation' }) },
    { label: 'a missing div under a different profile', owner: 'generated', issue: () => generatedNarrative(),
      missing: () => missingDiv({ profile: 'https://example.org/other-patient' }) },
    { label: 'a missing div on a different resource type', owner: 'generated', issue: () => generatedNarrative(),
      missing: () => missingDiv({ resourceType: 'Condition', path: 'Condition.text' }) },
  ];

  describe('Missing div suppression respects actual Patient narrative ownership', () => {
    it.each(boundaries)('retains $label', boundary => {
      const issue = boundary.issue();
      const missing = boundary.missing?.() ?? missingDiv();
      const issues = recordPatientNarrativeOrigins([issue, missing], {
        generated: boundary.owner === 'generated' ? [issue] : [],
        canonical: boundary.owner === 'canonical' ? [issue] : [],
      });
      expectRetained(boundary.loseReceipt ? [...issues] : issues);
    });

    it.each(['information', 'info', 'warning'] as const)(
      'suppresses only a real generated %s row at the same occurrence', severity => {
        const generated = { ...generatedNarrative(), severity };
        const missing = missingDiv();
        for (const ordered of [[generated, missing], [missing, generated]]) {
          const issues = recordPatientNarrativeOrigins(ordered, { generated: [generated] });
          const before = JSON.stringify(issues);
          const result = dedupeIssuesWithTrace(issues);
          expect(result.issues).toEqual([missing]);
          expect(result.issues[0]).toBe(missing);
          expect(result.suppressions).toEqual([{ ruleId: 'narrative-text-over-dom6', issue: generated }]);
          expect(result.suppressions[0].issue).toBe(generated);
          expect(JSON.stringify(issues)).toBe(before);
        }
      },
    );

    it('retains distinct indexed resource occurrences', () => {
      const generated = { ...generatedNarrative(), path: 'Bundle.entry[1].resource/Patient.text' };
      const missing = missingDiv({ path: 'Bundle.entry[0].resource/Patient.text' });
      expectRetained(recordPatientNarrativeOrigins([generated, missing], { generated: [generated] }));
    });

    it('retains ambiguous shared canonical and generated ownership', () => {
      const generated = generatedNarrative();
      expectRetained(recordPatientNarrativeOrigins([generated, missingDiv()], {
        generated: [generated], canonical: [generated],
      }));
    });

    it('retains a conflicting concrete details path', () => {
      const generated = generatedNarrative();
      expectRetained(recordPatientNarrativeOrigins([
        generated, missingDiv({ details: { fieldPath: 'Patient.contained[0].text' } }),
      ], { generated: [generated] }));
    });

    it('retains generated advice without a concrete missing-div finding', () => {
      const generated = generatedNarrative();
      expectRetained(recordPatientNarrativeOrigins([generated], { generated: [generated] }));
    });

    it('retains a custom business rule with its actual distinct issue code', () => {
      const custom: ValidationIssue = {
        ...canonicalNarrative(true), code: 'custom-rule-violation', aspect: 'custom_rule',
        ruleId: 'dom-6', path: 'Patient.text',
      };
      expectRetained([custom, missingDiv()]);
    });

    it('keeps batch invalidity when a separate hard dom-6 fails beside capped narrative output', () => {
      const canonical = canonicalNarrative(true);
      const missing = missingDiv({ severity: 'information' });
      const raw = recordPatientNarrativeOrigins([canonical, missing], { canonical: [canonical] });
      const published = carryPatientNarrativeOrigins([raw], [...raw]);
      const aspects = normalizeIssuesByAspect([{
        aspect: 'structural', validationTime: 0, isValid: false,
        issues: published, evidenceIssues: raw,
      }], patientDefinition(), 'R4');
      expect(aspects.flatMap(aspect => aspect.issues)).toContain(canonical);
      expect(aspects.every(aspect => aspect.isValid)).toBe(false);
      expect(aspects.flatMap(aspect => aspect.evidenceIssues ?? [])).toEqual(raw);
    });
  });
});

describe("primitive-tree-coverage", () => {
  /**
   * Every primitive in the resource tree must reach format validation, the
   * year-plausibility lint, and the string-whitespace lint — including
   * top-level primitives of standalone resources and resources embedded in
   * Parameters.parameter[].resource (mutation-testing blind spot).
   */
  describe('primitive tree coverage', () => {
    let validator: RecordsValidator;
    let fixture: Awaited<ReturnType<typeof createIsolatedCoreValidationFixture>>;

    afterAll(async () => { await fixture?.dispose(); });

    beforeAll(async () => {
      fixture = await createIsolatedCoreValidationFixture({ enableCaching: true, strictMode: false });
      validator = fixture.validator;
    }, 120_000);

    it('warns on an implausible year in a standalone Patient.birthDate', async () => {
      const issues = await validator.validate(
        { resourceType: 'Patient', id: 'p1', birthDate: '2140-01-01' },
        'http://hl7.org/fhir/StructureDefinition/Patient',
        'R4',
      );

      expectOwnCoreProfilesResolved(issues);
      expect(issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          code: 'date-year-implausible',
          severity: 'warning',
          path: 'Patient.birthDate',
        }),
      ]));
    }, 120_000);

    it('reports a format error for a leading-space dateTime in a choice element', async () => {
      const issues = await validator.validate(
        {
          resourceType: 'DiagnosticReport',
          id: 'd1',
          status: 'final',
          code: { coding: [{ system: 'http://loinc.org', code: '58410-2' }] },
          effectiveDateTime: ' 2013-04-02T09:30:10+01:00',
        },
        'http://hl7.org/fhir/StructureDefinition/DiagnosticReport',
        'R4',
      );

      expectOwnCoreProfilesResolved(issues);
      expect(issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          code: 'structural-invalid-format',
          severity: 'error',
          path: 'DiagnosticReport.effectiveDateTime',
        }),
      ]));
    }, 120_000);

    it('warns on whitespace padding in a top-level Organization.name', async () => {
      const issues = await validator.validate(
        { resourceType: 'Organization', id: 'o1', name: ' Sana Klinikum ', active: true },
        'http://hl7.org/fhir/StructureDefinition/Organization',
        'R4',
      );

      expectOwnCoreProfilesResolved(issues);
      expect(issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          code: 'string-whitespace-padding',
          severity: 'warning',
          path: 'Organization.name',
        }),
      ]));
    }, 120_000);

    const memberMatchParameters = {
      resourceType: 'Parameters',
      id: 'member-match',
      parameter: [{
        name: 'MemberPatient',
        resource: {
          resourceType: 'Patient',
          id: 'p1',
          gender: 'female',
          birthDate: '2140-12-25',
        },
      }],
    };

    it('validates resources embedded in Parameters.parameter[].resource', async () => {
      const issues = await validator.validate(
        memberMatchParameters,
        'http://hl7.org/fhir/StructureDefinition/Parameters',
        'R4',
      );

      expectOwnCoreProfilesResolved(issues);
      expect(issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          code: 'date-year-implausible',
          severity: 'warning',
          path: 'Parameters.parameter[0].resource.birthDate',
          resourceType: 'Parameters',
        }),
      ]));
      expect(issues.some(issue =>
        issue.code === 'missing-meta'
        && issue.path?.startsWith('Parameters.parameter[0]')
      )).toBe(false);
    }, 120_000);

    it('runs the same Parameters recursion in the multi-aspect batch path', async () => {
      const resultMap = await validator.validateBatch([memberMatchParameters], {
        fhirVersion: 'R4',
        profileUrl: 'http://hl7.org/fhir/StructureDefinition/Parameters',
        maxConcurrency: 1,
        aspects: ['structural', 'profile', 'reference', 'metadata'],
        settings: { validationStrictness: 'standard', aspects: {} },
      });
      const result = resultMap.get(memberMatchParameters) as {
        aspects: Array<{ aspect: string; issues: Array<{ code?: string; path?: string }> }>;
      };
      const issues = result.aspects.flatMap(aspect => aspect.issues);

      expectOwnCoreProfilesResolved(issues);
      expect(issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          code: 'date-year-implausible',
          path: 'Parameters.parameter[0].resource.birthDate',
        }),
      ]));
      expect(issues.some(issue =>
        issue.code === 'missing-meta'
        && issue.path?.startsWith('Parameters.parameter[0]')
      )).toBe(false);
    }, 120_000);
  });
});

describe("release-review-regressions", () => {
  const folders: string[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    clearCanonicalPinCaches();
    clearPackageCanonicalIndex();
    for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
  });

  it('a second validation cannot reuse an undecidable slice verdict from the first', async () => {
    const url = 'https://review.test/StructureDefinition/patient';
    const patient = { resourceType: 'Patient' };
    const slice = { sliceName: 'patient', path: 'Bundle.entry', min: 0, max: '*',
      childTypes: new Map([['resource', [{ code: 'Resource', profile: [url] }]]]) };
    const slicing = { discriminator: [{ type: 'profile', path: 'resource' }], rules: 'open' } as const;
    const options = [patient].map(resource => ({ resource }));
    const resolve = async () => ({ type: 'Patient' });
    const first = await prepareValidatedProfileConformance(options, [slice], { ...slicing, discriminator: [...slicing.discriminator] }, resolve, async () => false);
    expect(first[0].validatedProfileConformance?.(patient, [url])).toBe(false);
    const second = await prepareValidatedProfileConformance(options, [slice], { ...slicing, discriminator: [...slicing.discriminator] }, resolve, async () => undefined);
    expect(second[0].validatedProfileConformance?.(patient, [url])).toBeUndefined();
  });

  it('an executor failure is not proof of profile non-conformance', async () => {
    const validateOne: ValidateOneFn = async () => ({ isValid: false, aspects: [{
      aspect: 'profile', isValid: false, validationTime: 0,
      issues: [{ code: 'internal-error', severity: 'error', message: 'executor unavailable' }],
    }] });
    const check = createProfileConformanceCheck({
      sdLoader: { loadProfile: async () => ({ type: 'Patient' }) } as unknown as MultiAspectDeps['sdLoader'],
      validateOne, fhirVersion: 'R4', recursionDepth: 0,
    })!;
    await expect(check({ resourceType: 'Patient' }, 'https://review.test/patient')).resolves.toBeUndefined();
  });

  it('a missing alternative target profile leaves the OR condition undecided', async () => {
    const a = 'https://review.test/StructureDefinition/patient-a';
    const b = 'https://review.test/StructureDefinition/patient-b';
    const issues = await validateReferenceTargetProfileConformance({
      resource: { resourceType: 'Observation', subject: { reference: 'Patient/1' } },
      structureDef: { resourceType: 'StructureDefinition', type: 'Observation', snapshot: { element: [{
        id: 'Observation.subject', path: 'Observation.subject', type: [{ code: 'Reference', targetProfile: [a, b] }],
      }] } } as StructureDefinition,
      referenceTargetValidator: new ReferenceTargetValidator(),
      resolveReference: () => ({ resourceType: 'Patient', id: '1' }),
      conformsTo: async (_resource, profile) => profile === a ? false : undefined,
    });
    expect(issues.filter(issue => issue.code === 'reference-target-profile-noncompliant')).toEqual([]);
  });

  it('another IG cannot overwrite the dependency source of an in-flight lookup', async () => {
    const store = await mkdtemp(path.join(tmpdir(), 'records-release-review-'));
    folders.push(store);
    const canonical = 'https://review.test/ValueSet/shared';
    const a = 'https://review.test/a/StructureDefinition/Patient';
    const b = 'https://review.test/b/StructureDefinition/Patient';
    const packages = [
      { name: 'review.a', dependencies: { 'review.codes-a': '1.0.0' }, resourceType: 'StructureDefinition', url: a },
      { name: 'review.b', dependencies: { 'review.codes-b': '1.0.0' }, resourceType: 'StructureDefinition', url: b },
      { name: 'review.codes-a', dependencies: {}, resourceType: 'ValueSet', url: canonical },
      { name: 'review.codes-b', dependencies: {}, resourceType: 'ValueSet', url: canonical },
    ];
    for (const pkg of packages) {
      const folder = path.join(store, `${pkg.name}#1.0.0`, 'package');
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, 'package.json'), JSON.stringify({ name: pkg.name, version: '1.0.0', dependencies: pkg.dependencies, fhirVersions: ['4.0.1'] }));
      await writeFile(path.join(folder, 'resource.json'), JSON.stringify({ resourceType: pkg.resourceType, url: pkg.url, version: '1.0.0', title: pkg.name,
        expansion: { contains: [{ system: 'https://review.test/codes', code: pkg.name }] } }));
      await writeFile(path.join(folder, '.index.json'), JSON.stringify({ files: [{ filename: 'resource.json', resourceType: pkg.resourceType, url: pkg.url, version: '1.0.0' }] }));
    }
    const contexts = await Promise.all(['review.a', 'review.b'].map(name =>
      derivePackagePinContext([store], { name, version: '1.0.0' })));
    const pins = await Promise.all(contexts.map(context => resolvePinnedCanonicalSource([store], context!, canonical, 'R4')));
    const loader = new ValueSetPackageLoader(new ValueSetCache(), new ValueSetPackageResourceAccess([store]));
    for (let round = 0; round < 2; round++) {
      await Promise.all(pins.map((pin, index) => withPinnedCanonicalSource(pin!, async () => {
        const ranked = await rankedDeclarationsForCanonical([store], 'ValueSet', canonical, '4', '1.0.0');
        expect(ranked?.[0]?.declaration.packageName).toBe(`review.codes-${index ? 'b' : 'a'}#1.0.0`);
        const loaded = await loader.loadValueSetResource(`${canonical}|1.0.0`, 'R4');
        expect(loaded).toMatchObject({ title: `review.codes-${index ? 'b' : 'a'}` });
      })));
    }
    vi.spyOn(ValueSetPackageResourceAccess.prototype, 'getPackageDirectories').mockReturnValue([store]);
    const validator = new ValueSetValidator();
    validator.setResolutionConfig({ strategy: 'local-only' });
    for (let round = 0; round < 2; round++) {
      const results = await Promise.all(pins.map(pin => validator.validateBinding('review.codes-a', {
        strength: 'required', valueSet: `${canonical}|1.0.0`, [bindingPinSource]: pin!,
      }, 'Patient.gender', { fhirVersion: 'R4' })));
      expect(results[0].filter(issue => issue.severity === 'error')).toEqual([]);
      expect(results[1].some(issue => issue.code === 'terminology-binding-required-code')).toBe(true);
    }

  });

  it('ConceptMap groups using different versions of one CodeSystem keep both versions', async () => {
    const system = 'https://review.test/CodeSystem/example';
    vi.spyOn(ValueSetPackageLoader.prototype, 'loadCodeSystem').mockImplementation(async (_url, _major, version) => ({
      resourceType: 'CodeSystem', url: system, version, content: 'complete',
      concept: [{ code: version === '1' ? 'old-code' : 'new-code' }],
    }));
    const conceptMap = { resourceType: 'ConceptMap', group: [
      { source: system, sourceVersion: '1', element: [{ code: 'old-code' }] },
      { source: system, sourceVersion: '2', element: [{ code: 'new-code' }] },
    ] };
    const codeSystems = await loadConceptMapCodeSystems(conceptMap, 'R4');
    const issues = validateConceptMapResource(conceptMap, undefined, codeSystems);
    expect(issues.filter(issue => issue.severity === 'error')).toEqual([]);
  });

  it('ConceptMap source and target preserve inline canonical versions', async () => {
    const url = 'https://review.test/CodeSystem/versions';
    const systems = new Map([
      [`${url}|1`, { resourceType: 'CodeSystem' as const, url, version: '1', content: 'complete' as const, concept: [{ code: 'old' }] }],
      [`${url}|2`, { resourceType: 'CodeSystem' as const, url, version: '2', content: 'complete' as const, concept: [{ code: 'new' }] }],
    ]);
    const issues = validateConceptMapResource({ resourceType: 'ConceptMap', group: [{
      source: `${url}|1`, target: `${url}|2`, element: [{ code: 'old', target: [{ code: 'new' }] }],
    }] }, undefined, systems);
    expect(issues.filter(issue => issue.severity === 'error')).toEqual([]);
  });

  it('ConceptMap does not judge an unavailable version using an unversioned cached definition', () => {
    const url = 'https://review.test/CodeSystem/versions';
    const cache = new ValueSetCache();
    cache.setCodeSystem(url, { resourceType: 'CodeSystem', url, version: '1', content: 'complete', concept: [{ code: 'old' }] });
    const issues = validateConceptMapResource({ resourceType: 'ConceptMap', group: [{
      source: url, sourceVersion: '2', element: [{ code: 'new' }],
    }] }, cache);
    expect(issues.filter(issue => issue.code === 'tx-conceptmap-source-code-invalid')).toEqual([]);
  });
});
