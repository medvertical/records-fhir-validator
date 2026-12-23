import { DEFAULT_ENGINE_VALIDATION_SETTINGS_R4 as DEFAULT_VALIDATION_SETTINGS_R4, type ValidationIssue } from '@records-fhir/validation-types';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProfileCache } from '../../cache/profile-cache.js';
import * as choicePaths from '../choice-type-path';
import type { MultiAspectDeps } from '../multi-aspect-bundle-entry-validation.js';
import { createProfileConformanceCheck } from '../multi-aspect-profile-conformance.js';
import { validateReferenceTargetProfileConformance } from '../multi-aspect-target-profile-conformance.js';
import { PreparedProfileBasisChangedError, withPackageCatalogPreparation } from '../package-catalog-preparation.js';
import { copyPreparedProfileDefinition, prepareFileProfileDefinition } from '../prepared-profile-definitions';
import { bindPreparedProfileRules, compileProfileRules } from '../prepared-profile-rules';
import { clearProfileCanonicalSuggestionCache, suggestProfilesForUnresolvedCanonical } from '../profile-conformance-reuse';
import { createProfileFallbackIssue, loadProfileForValidation, loadProfileWithSnapshot, preloadProfiles, ProfileWarmupCoordinator } from '../profile-loader-utils.js';
import { cloneSnapshotElements, recordSnapshotTypeSources, snapshotTargetProfileSource, snapshotTypeSource } from '../profile-reference-package-inventory.js';
import { cacheDownloadedProfile, loadFromLocalCache, loadProfilesBatchWithCache, profileMatchesCanonical } from '../sd-loader-filesystem';
import { AutoDownloadState, checkDatabaseCache, loadExampleFolderProfile, loadProfile, resolveTenantProfileFromSource, type LoadProfileContext } from '../sd-loader-load';
import { clearPackageProfileIdentityCache, readProfileFileIdentityResult, readProfileFileResult } from '../sd-loader-package-profile-reader.js';
import { ProfileVersionAliases, type ProfileVersionAlias } from '../sd-loader-runtime';
import { SnapshotElementMerger } from '../snapshot-element-merger.js';
import { SnapshotGenerator } from '../snapshot-generator.js';
import { storeExternalProfile, StructureDefinitionLoader } from '../structure-definition-loader';
import { profileCanonicalAliasIssue, type ElementDefinition, type StructureDefinition } from '../structure-definition-types';
import { applyDeclaredProfileAttribution, type ValidateOneFn } from '../validation-utils';
import { RecordsValidator } from '../validator-engine';
import { clearCanonicalPinCaches, copyProfilePackageProvenance, lookupProfilePackageProvenance, recordProfilePackageProvenance } from '../../package/canonical-pin-context';
import { setProfileSource } from '../../persistence';
import { captureValidationDependency, withBatchProfileMetadataCache } from '../../validation-dependency-snapshot.js';
import { loadEmbeddedExtensionResourceScope } from '../../validators/extension-group-resolver';
import { ReferenceTargetValidator } from '../../validators/reference-target-validator.js';

describe("package-profile-identity-read", () => {
  const roots: string[] = [];
  const canonical = 'https://identity.test/StructureDefinition/Patient';
  const definition = (url = canonical, min = 0) => ({ resourceType: 'StructureDefinition', url,
    version: '1.0.0', fhirVersion: '4.0.1', snapshot: { element: [{ path: 'Patient.active', min }] } });
  async function fixture() {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'records-profile-identity-')));
    roots.push(root);
    const file = join(root, 'Profile.json');
    const raw = JSON.stringify(definition());
    await fs.writeFile(file, raw);
    return { root, file, raw, read: () => readProfileFileIdentityResult(root, 'Profile.json') };
  }
  afterEach(async () => {
    vi.restoreAllMocks(); clearPackageProfileIdentityCache();
    await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
  });

  describe('content-addressed profile identity projection', () => {
    it('reuses parsing only, returning detached metadata after each fresh physical read', async () => {
      const f = await fixture(); const parse = vi.spyOn(JSON, 'parse'); const open = vi.spyOn(fs, 'open');
      const first = await f.read();
      expect(first).toEqual({ status: 'read', sha256: createHash('sha256').update(f.raw).digest('hex'),
        profile: { resourceType: 'StructureDefinition', url: canonical, version: '1.0.0', fhirVersion: '4.0.1' } });
      if (first.status === 'read') first.profile.url = 'mutated-by-caller';
      expect(await f.read()).toMatchObject({ status: 'read', profile: { url: canonical } });
      expect(parse.mock.calls.filter(([raw]) => raw === f.raw)).toHaveLength(1);
      expect(open).toHaveBeenCalledTimes(2);
      await fs.rm(f.file);
      expect(await f.read()).toMatchObject({ status: 'unavailable' });
    });

    it('hashes changed body bytes even when URL and business version stay equal', async () => {
      const f = await fixture(); const before = await f.read();
      await fs.writeFile(f.file, JSON.stringify(definition(canonical, 1)));
      const after = await f.read();
      expect(after).toMatchObject({ status: 'read', profile: { url: canonical, version: '1.0.0' } });
      if (before.status !== 'read' || after.status !== 'read') throw new Error('Expected readable identities');
      expect(after.sha256).not.toBe(before.sha256);
      await fs.writeFile(f.file, '{broken');
      expect(await f.read()).toEqual({ status: 'unavailable', cause: 'resource-unreadable' });
      await fs.writeFile(f.file, JSON.stringify({ ...definition(), version: 7 }));
      expect(await f.read()).toEqual({ status: 'unavailable', cause: 'identity-mismatch' });
    });

    it('never interprets a cached non-profile as evidence about new file content', async () => {
      const f = await fixture(); const raw = JSON.stringify({ resourceType: 'CodeSystem', concept: [{ code: 'synthetic' }] });
      await fs.writeFile(f.file, raw); const parse = vi.spyOn(JSON, 'parse');
      expect(await f.read()).toEqual({ status: 'not-profile' });
      expect(await f.read()).toEqual({ status: 'not-profile' });
      expect(parse.mock.calls.filter(([body]) => body === raw)).toHaveLength(1);
      await fs.writeFile(f.file, f.raw);
      expect(await f.read()).toMatchObject({ status: 'read', profile: { url: canonical } });
    });

    it('keeps warm metadata subordinate to physical ownership and mid-read checks', async () => {
      const f = await fixture(); await f.read();
      const stat = fs.stat; let changed = false;
      vi.spyOn(fs, 'stat').mockImplementation(async (...args) => {
        const result = await stat(...args);
        if (!changed && String(args[0]) === f.file) {
          changed = true;
          await fs.writeFile(f.file, JSON.stringify(definition(canonical, 1)));
        }
        return result;
      });
      expect(await f.read()).toEqual({ status: 'unavailable', cause: 'source-changed' });
      expect(changed).toBe(true); vi.restoreAllMocks();
      await fs.writeFile(f.file, f.raw); await f.read();
      const foreign = await fs.mkdtemp(join(tmpdir(), 'records-foreign-profile-')); roots.push(foreign);
      await fs.writeFile(join(foreign, 'Profile.json'), f.raw);
      await fs.rm(f.file); await fs.symlink(join(foreign, 'Profile.json'), f.file);
      expect(await f.read()).toEqual({ status: 'unavailable', cause: 'unsafe-file' });
    });

    it('clears retained syntax projections through the loader profile-cache lifecycle', async () => {
      const f = await fixture();
      const loader = new StructureDefinitionLoader(f.root, f.root, { autoDownload: false, prewarmProfileSource: false });
      await loader.waitForInitialization(); await f.read(); const parse = vi.spyOn(JSON, 'parse');
      await f.read(); expect(parse.mock.calls.filter(([raw]) => raw === f.raw)).toHaveLength(0);
      loader.clearCache(); await f.read();
      expect(parse.mock.calls.filter(([raw]) => raw === f.raw)).toHaveLength(1);
    });

    it('does not retain oversized canonical metadata', async () => {
      const f = await fixture(); const raw = JSON.stringify(definition(`${canonical}/${'x'.repeat(3_000)}`));
      await fs.writeFile(f.file, raw); const parse = vi.spyOn(JSON, 'parse');
      expect((await f.read()).status).toBe('read'); expect((await f.read()).status).toBe('read');
      expect(parse.mock.calls.filter(([body]) => body === raw)).toHaveLength(2);
    });
  });
});

describe("prepared-package-metadata-capture", () => {
  const operation = 'profile-reference-installed-manifests';
  const manifest = (version: string) => [{ ref: { name: 'example.ig', version: '1' }, canonical: 'https://example.test',
    fhirVersions: ['4.0.1'], dependencies: [{ name: 'example.dependency', version }], storeRank: 0 }];

  describe('prepared dependency metadata capture', () => {
    it('checks package dependency metadata before accepting a batch', async () => {
      let current = manifest('1');
      const read = vi.fn(async () => structuredClone(current));
      await expect(withBatchProfileMetadataCache(() => withPackageCatalogPreparation(async () => {
        const original = await captureValidationDependency('profile', operation, ['/packages'], read);
        current = manifest('2');
        expect(await captureValidationDependency('profile', operation, ['/packages'], read)).toEqual(original);
        expect(read).toHaveBeenCalledTimes(1);
      }))).rejects.toBeInstanceOf(PreparedProfileBasisChangedError);
      expect(read).toHaveBeenCalledTimes(2);
    });

    it('keeps unavailable manifest candidates fresh', async () => {
      const unavailable = [{ ref: { name: 'example.ig', version: '1' }, storeRank: 0,
        packageDirectory: '/packages/example.ig#1', unavailableCause: 'manifest-unreadable' }];
      const read = vi.fn(async () => unavailable);
      await withBatchProfileMetadataCache(() => withPackageCatalogPreparation(async () => {
        await captureValidationDependency('profile', operation, ['/packages'], read);
        await captureValidationDependency('profile', operation, ['/packages'], read);
      }));
      expect(read).toHaveBeenCalledTimes(2);
    });
  });
});

describe("prepared-package-profile-reads", () => {
  let directory: string;
  const bytes = (min = 1) => JSON.stringify({ resourceType: 'StructureDefinition', url: 'https://example.test/Patient',
    version: '1', type: 'Patient', snapshot: { element: [{ path: 'Patient', min, max: '*' }] } });
  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'records-prepared-definitions-')); });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  describe('prepared package profile reads', () => {
    it('owns file templates independently from caller roots', async () => {
      await writeFile(join(directory, 'profile.json'), bytes());
      await withPackageCatalogPreparation(async () => {
        const first = await readProfileFileResult(directory, 'profile.json');
        if (first.status !== 'read') throw new Error('Expected profile');
        first.profile.url = 'https://changed.test/Patient';
        const second = await readProfileFileResult(directory, 'profile.json');
        if (second.status !== 'read') throw new Error('Expected profile');
        expect(second.profile.url).toBe('https://example.test/Patient');
        expect(Object.isFrozen(second.profile.snapshot!.element[0])).toBe(true);
      });
    });

    it.each(['replace', 'remove', 'outside-link'] as const)('refuses changed %s input before publication', async mutation => {
      const file = join(directory, 'profile.json');
      await writeFile(file, bytes());
      const outside = await mkdtemp(join(tmpdir(), 'records-outside-definition-'));
      try {
        await expect(withPackageCatalogPreparation(async () => {
          expect((await readProfileFileResult(directory, 'profile.json')).status).toBe('read');
          if (mutation === 'replace') await writeFile(file, bytes(2));
          else {
            await unlink(file);
            if (mutation === 'outside-link') {
              await writeFile(join(outside, 'profile.json'), bytes());
              await symlink(join(outside, 'profile.json'), file);
            }
          }
        })).rejects.toBeInstanceOf(PreparedProfileBasisChangedError);
      } finally { await rm(outside, { recursive: true, force: true }); }
    });

    it('refreshes missing definitions in the same operation', async () => {
      await withPackageCatalogPreparation(async () => {
        expect((await readProfileFileResult(directory, 'profile.json')).status).toBe('unavailable');
        await writeFile(join(directory, 'profile.json'), bytes());
        expect((await readProfileFileResult(directory, 'profile.json')).status).toBe('read');
      });
    });
  });
});

describe("prepared-profile-attribution", () => {
  const canonical = 'https://example.test/Observation';
  const issue = (path = 'Observation.valueString'): ValidationIssue => ({
    id: 'test', aspect: 'structural', severity: 'error', code: 'structural-cardinality-min',
    message: 'Missing value', path, profile: canonical,
  });
  const profile = (elements: ElementDefinition[]): StructureDefinition => ({
    resourceType: 'StructureDefinition', url: canonical, type: 'Observation', snapshot: { element: elements },
  });
  const choice = (min: number, baseMin: number): ElementDefinition => ({
    path: 'Observation.value[x]', min, base: { path: 'Observation.value[x]', min: baseMin },
  });
  const aspect = (definition: StructureDefinition) => applyDeclaredProfileAttribution([issue()], canonical, definition)[0].aspect;

  describe('prepared declared-profile attribution', () => {
    it('uses installed minima through owned copies without rebuilding snapshot paths', () => {
      const original = profile([{ path: 'Observation' }, choice(1, 0)]);
      const plan = compileProfileRules(original);
      const owned = prepareFileProfileDefinition(original);
      bindPreparedProfileRules(owned, plan);
      const copy = copyPreparedProfileDefinition(owned);
      const normalize = vi.spyOn(choicePaths, 'normalizeChoiceTypePath');
      try {
        expect(aspect(owned)).toBe('profile');
        expect(aspect(copy)).toBe('profile');
        expect(normalize.mock.calls.map(([path]) => path)).toEqual(['Observation.valueString', 'Observation.valueString']);
      } finally { normalize.mockRestore(); }
    });

    it('preserves the first unsliced normalized choice definition, even when its minimum is not tightened', () => {
      const concrete = { ...choice(0, 0), path: 'Observation.valueString' };
      const namedSlice = { ...choice(1, 0), sliceName: 'named' };
      expect(aspect(prepareFileProfileDefinition(profile([namedSlice, concrete, choice(1, 0)])))).toBe('structural');
      expect(aspect(prepareFileProfileDefinition(profile([namedSlice, choice(1, 0), concrete])))).toBe('profile');
    });

    it('does not reuse plans for shallowly frozen host definitions with mutable inherited metadata', () => {
      const element = choice(1, 0);
      const inherited = element.base as { min: number };
      Object.freeze(element);
      const definition = profile(Object.freeze([element]) as unknown as ElementDefinition[]);
      expect(aspect(definition)).toBe('profile');
      inherited.min = 1;
      expect(aspect(definition)).toBe('structural');
    });

    it('replans changed content under the same canonical and does not retain caller-owned plan arrays', () => {
      const original = profile([choice(1, 0)]);
      const plan = compileProfileRules(original);
      const owned = prepareFileProfileDefinition(original);
      bindPreparedProfileRules(owned, plan);
      Object.assign(plan, { declaredMinimums: [] });
      expect(aspect(owned)).toBe('profile');
      expect(aspect(prepareFileProfileDefinition(profile([choice(1, 1)])))).toBe('structural');
    });
  });
});

describe("profile-batch-preloader", () => {
  describe('preloadProfiles', () => {
    it('reuses cached snapshots on repeat batch runs without mutating frozen StructureDefinitions', async () => {
      const profileUrl = 'https://example.test/fhir/StructureDefinition/FrozenDiffProfile';
      const frozenDiffProfile: StructureDefinition = Object.freeze({
        resourceType: 'StructureDefinition',
        id: 'FrozenDiffProfile',
        url: profileUrl,
        name: 'FrozenDiffProfile',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Encounter',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Encounter',
        differential: Object.freeze({
          element: Object.freeze([Object.freeze({ id: 'Encounter', path: 'Encounter' })]),
        }),
      }) as StructureDefinition;

      const cacheStore = new Map<string, unknown>();
      const profileCache = {
        get: (key: string) => cacheStore.get(key),
        set: (key: string, value: unknown) => {
          cacheStore.set(key, value);
        },
        delete: (key: string) => cacheStore.delete(key),
      } as unknown as ProfileCache;

      const sdLoader = {
        resolveProfileUrl: (url: string) => url,
        matchesProfileRequest: () => true,
        loadProfilesBatch: vi.fn(async () => new Map([[profileUrl, frozenDiffProfile]])),
        cacheProfile: vi.fn(),
      } as unknown as StructureDefinitionLoader;

      const snapshotGenerator = {
        generateSnapshot: vi.fn(async () => [
          { id: 'Encounter', path: 'Encounter', min: 0, max: '*' },
        ]),
      } as unknown as SnapshotGenerator;

      await expect(
        preloadProfiles(sdLoader, profileCache, snapshotGenerator, [profileUrl], 'R4'),
      ).resolves.toBeUndefined();
      expect(snapshotGenerator.generateSnapshot).toHaveBeenCalledTimes(1);

      await expect(
        preloadProfiles(sdLoader, profileCache, snapshotGenerator, [profileUrl], 'R4'),
      ).resolves.toBeUndefined();
      expect(snapshotGenerator.generateSnapshot).toHaveBeenCalledTimes(1);
    });
  });
});

describe("profile-canonical-alias", () => {
  const usCoreCoverage = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-coverage',
    name: 'USCoreCoverageProfile',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Coverage',
  } as StructureDefinition;

  describe('profileCanonicalAliasIssue', () => {
    it('warns at the declaring meta.profile entry when only an alias resolved the profile', () => {
      const misspelt = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-Coverage';
      const resource = {
        resourceType: 'Coverage',
        meta: { profile: ['http://hl7.org/fhir/us/carin-bb/StructureDefinition/C4BB-Coverage|2.0.0', misspelt] },
      };

      expect(profileCanonicalAliasIssue(resource, 'Coverage', misspelt, usCoreCoverage)).toEqual(expect.objectContaining({
        code: 'profile-canonical-alias',
        severity: 'warning',
        path: 'Coverage.meta.profile[1]',
        message: `Profile reference '${misspelt}' does not match a published canonical; validated against ${usCoreCoverage.url}`,
      }));
    });

    it('stays quiet for the published canonical and for profiles resolved by other means', () => {
      const resource = { resourceType: 'Coverage', meta: { profile: [usCoreCoverage.url] } };

      expect(profileCanonicalAliasIssue(resource, 'Coverage', usCoreCoverage.url, usCoreCoverage)).toBeNull();
      expect(profileCanonicalAliasIssue(resource, 'Coverage', `${usCoreCoverage.url}|7.0.0`, usCoreCoverage)).toBeNull();
      expect(profileCanonicalAliasIssue(
        resource, 'Coverage', 'http://example.org/fhir/StructureDefinition/local-coverage', usCoreCoverage,
      )).toBeNull();
    });
  });
});

describe("profile-canonical-suggestions", () => {
  const namespace = 'http://hl7.eu/fhir/eps/StructureDefinition/';

  describe('unresolved profile reference guidance', () => {
    it('offers the published case without treating it as the declared canonical', () => {
      const requested = `${namespace}medicationStatement-eu-eps`;
      const published = `${namespace}MedicationStatement-eu-eps`;
      expect(suggestProfilesForUnresolvedCanonical(requested, [requested, published])).toEqual([published]);
      const issue = createProfileFallbackIssue(requested, 'MedicationStatement', {
        getAvailableProfiles: () => [published],
      });
      expect(issue).toMatchObject({ code: 'profile-not-resolved', profile: requested, details: {
        validationComplete: false, profileApplicationStatus: 'not-applied', suggestedProfiles: [published],
        fixHint: expect.stringContaining(published),
      } });
    });

    it('retains concrete candidate versions when the requested R4 business version is absent', () => {
      const url = 'https://fhir.kbv.de/StructureDefinition/KBV_PR_ERP_Bundle';
      expect(suggestProfilesForUnresolvedCanonical(`${url}|1.4`, [url, `${url}|1.4`, `${url}|1.4.4`]))
        .toEqual([`${url}|1.4.4`]);
    });

    it('keeps suggestions inside the same publisher namespace and bounded', () => {
      const requested = `${namespace}medicationStatement-eu-eps`;
      expect(suggestProfilesForUnresolvedCanonical(requested, [
        'http://another.example/StructureDefinition/MedicationStatement-eu-eps',
        `${namespace}MedicationStatement-eu-eps`, `${namespace}MedicationStatement-eu-eps`,
        `${namespace}medicationRequest-eu-eps`,
      ], 1)).toEqual([`${namespace}MedicationStatement-eu-eps`]);
    });

    it('memoizes suggestions across equivalent fresh arrays, invalidates on catalog updates, and preserves pre-filter parity', () => {
      clearProfileCanonicalSuggestionCache();
      const kbv = 'https://fhir.kbv.de/StructureDefinition/';
      const requested = `${kbv}KBV_PR_ERP_Prescription`;
      const close = `${kbv}KBV_PR_ERP_Prescriptions`;
      const distantLength = `${kbv}KBV_PR_ERP_Medication_Compounding_Ingredient_Very_Long_Name`;
      const unrelated = `${kbv}KBV_CS_SFB_Care_Type`;
      const available = [close, distantLength, unrelated];

      const first = suggestProfilesForUnresolvedCanonical(requested, [...available]);
      expect(first).toEqual([close]);

      // Mutating returned array does not poison memoized cache on subsequent fresh-array calls.
      first.push('mutated');
      expect(suggestProfilesForUnresolvedCanonical(requested, [...available])).toEqual([close]);
      expect(suggestProfilesForUnresolvedCanonical(requested, [...available], 0)).toEqual([]);

      // Adding a closer match invalidates the catalog key immediately.
      const exactCase = `${kbv}kbv_pr_erp_prescription`;
      expect(suggestProfilesForUnresolvedCanonical(requested, [...available, exactCase], 2))
        .toEqual([exactCase, close]);
    });
  });
});

describe("profile-conformance-completeness", () => {
  const profileUrl = 'http://example.test/StructureDefinition/completeness-Organization';
  const incomplete = (code: string): ValidationIssue => ({
    id: code, aspect: 'profile', severity: 'information', code, message: code,
    details: { validationComplete: false },
  });
  const completed = (issues: ValidationIssue[] = []): Awaited<ReturnType<ValidateOneFn>> => ({
    isValid: !issues.some(issue => ['error', 'fatal'].includes(issue.severity)),
    aspects: [{ aspect: 'profile', issues, validationTime: 0, isValid: true }],
  });
  const scope = (validateOne: ValidateOneFn, onIncomplete: (issue: ValidationIssue) => void) => ({
    sdLoader: { loadProfile: async () => ({ url: profileUrl, type: 'Organization' }) } as unknown as MultiAspectDeps['sdLoader'],
    fhirVersion: 'R4' as const, recursionDepth: 0, validateOne, onIncomplete,
  });

  describe('profile conformance completeness reporting', () => {
    it('propagates the nested blocker without presenting unrelated informational findings as its root cause', async () => {
      const onIncomplete = vi.fn();
      const validateOne = vi.fn<ValidateOneFn>(async () => completed([
        { id: 'dom-6', aspect: 'profile', severity: 'information', code: 'dom-6', message: 'Narrative is recommended' },
        { ...incomplete('profile-conformance-incomplete'), details: { validationComplete: false,
          causes: ['profile-conformance-incomplete'], rootCauses: ['datatype-owner-context-unavailable'] } },
      ]));
      await expect(createProfileConformanceCheck(scope(validateOne, onIncomplete))!(
        { resourceType: 'Organization' }, profileUrl)).resolves.toBeUndefined();
      expect(onIncomplete).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({
        rootCauses: ['datatype-owner-context-unavailable'],
      }) }));
    });
    it.each(['terminology-codesystem-unverified', 'profile-slice-validation-incomplete'])(
      'reports %s as unknown information and rechecks a completed verdict', async code => {
        const onIncomplete = vi.fn();
        const validateOne = vi.fn<ValidateOneFn>(async () => completed([incomplete(code)]));
        const check = createProfileConformanceCheck(scope(validateOne, onIncomplete))!;
        const resource = { resourceType: 'Organization' };
        await expect(check(resource, profileUrl)).resolves.toBeUndefined();
        expect(onIncomplete).toHaveBeenCalledWith(expect.objectContaining({
          code: 'profile-conformance-incomplete', severity: 'info',
          details: { validationComplete: false, profile: profileUrl, causes: [code], rootCauses: [code] },
        }));
        validateOne.mockResolvedValue(completed());
        await expect(check(resource, profileUrl)).resolves.toBe(true);
        await expect(check(resource, profileUrl)).resolves.toBe(true);
        expect(validateOne).toHaveBeenCalledTimes(3);
      },
    );

    it.each(['error', 'fatal'] as const)('retains independently proved %s with incomplete information', async severity => {
      const onIncomplete = vi.fn();
      const validateOne = vi.fn<ValidateOneFn>(async () => completed([
        { ...incomplete('structural-cardinality-min'), severity, details: undefined },
        incomplete('terminology-codesystem-unverified'),
      ]));
      const check = createProfileConformanceCheck(scope(validateOne, onIncomplete))!;
      await expect(check({ resourceType: 'Organization' }, profileUrl)).resolves.toBe(false);
      expect(onIncomplete).toHaveBeenCalledWith(expect.objectContaining({
        code: 'profile-conformance-incomplete', severity: 'info',
        details: expect.objectContaining({ validationComplete: false }),
      }));
    });

    it.each(['internal-error', 'validation-error'])(
      'preserves returned %s execution evidence as an error', async code => {
        const onIncomplete = vi.fn();
        const validateOne = vi.fn<ValidateOneFn>(async () => completed([
          { ...incomplete(code), severity: 'error' }, incomplete('terminology-codesystem-unverified'),
        ]));
        await expect(createProfileConformanceCheck(scope(validateOne, onIncomplete))!(
          { resourceType: 'Organization' }, profileUrl,
        )).resolves.toBeUndefined();
        expect(onIncomplete).toHaveBeenCalledWith(expect.objectContaining({
          code: 'validation-error', severity: 'error',
          details: expect.objectContaining({ validationComplete: false }),
        }));
      },
    );
  });
});

describe("profile-definition-request-identity", () => {
  const canonical = 'https://example.test/StructureDefinition/EditionPatient';
  const roots: string[] = [];
  const definition = (version = '2026.0.0', url = canonical, fhirVersion = '4.0.1', active = true): StructureDefinition => ({
    resourceType: 'StructureDefinition', id: `patient-${version}`, url, version, fhirVersion, name: 'EditionPatient',
    status: 'active', kind: 'resource', abstract: false, type: 'Patient', derivation: 'constraint',
    snapshot: { element: [{ id: 'Patient', path: 'Patient', min: 0, max: '*' },
      { id: 'Patient.active', path: 'Patient.active', min: 0, max: '1', type: [{ code: 'boolean' }], fixedBoolean: active }] },
  });
  const context = (cache = new Map<string, StructureDefinition>()): LoadProfileContext => ({
    availableProfiles: new Set(), packageSources: [], cache, profileLoadPromises: new Map(), autoDownload: false, autoDownloadState: new AutoDownloadState(),
    registryClient: {} as never, packageDownloader: {} as never, allowedPackages: [], packageVersionPins: {},
    profileSourcesConfig: { simplifier: false, packageRegistry: false }, resolvePinnedCanonical: url => url,
  });
  async function store(profiles: StructureDefinition[], examples = false) {
    const root = await mkdtemp(path.join(tmpdir(), 'records-profile-identity-')); roots.push(root);
    const release = String(profiles[0].fhirVersion); const family = release.startsWith('5.') ? 'r5' : 'r4';
    const folder = path.join(root, 'test.profile-editions#1.0.0', 'package', ...(examples ? ['example'] : []));
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(root, 'test.profile-editions#1.0.0', 'package', 'package.json'),
      JSON.stringify({ name: 'test.profile-editions', version: '1.0.0', fhirVersions: [release] }));
    await Promise.all(profiles.map((profile, index) => writeFile(path.join(folder, `StructureDefinition-${index}.json`), JSON.stringify(profile))));
    await writeFile(path.join(folder, '.index.json'), JSON.stringify({ 'index-version': 2, files: profiles.map((profile, index) => ({
      filename: `StructureDefinition-${index}.json`, resourceType: 'StructureDefinition', url: profile.url, version: profile.version,
    })) }));
    const core = definition(release, 'http://hl7.org/fhir/StructureDefinition/Patient', release);
    delete core.snapshot!.element[1].fixedBoolean;
    const coreFolder = path.join(root, `hl7.fhir.${family}.core#${release}`, 'package'); await mkdir(coreFolder, { recursive: true });
    await writeFile(path.join(coreFolder, 'package.json'), JSON.stringify({ name: `hl7.fhir.${family}.core`, version: release, fhirVersions: [release] }));
    await writeFile(path.join(coreFolder, 'StructureDefinition-Patient.json'), JSON.stringify(core));
    await writeFile(path.join(coreFolder, '.index.json'), JSON.stringify({ 'index-version': 2,
      files: [{ filename: 'StructureDefinition-Patient.json', resourceType: 'StructureDefinition', url: core.url, version: core.version }] }));
    return root;
  }
  afterEach(async () => {
    setProfileSource({}); clearCanonicalPinCaches(); vi.restoreAllMocks();
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  describe('a requested definition is fulfilled by its actual identity', () => {
    it.each([
      ['full-version-miss', definition('2026.0.3'), `${canonical}|2026.0.0`],
      ['missing-version', { ...definition(), version: undefined }, `${canonical}|2026.0.0`],
      ['wrong-canonical', definition('2026.0.0', `${canonical}-other`), canonical],
      ['URI-case', definition('2026.0.0', canonical.toLowerCase()), canonical],
      ['literal-business-version', definition('2.7.0'), `${canonical}|2.7`],
      ['wrong-FHIR', definition('2026.0.0', canonical, '5.0.0'), canonical],
      ['unsupported-FHIR', definition('2026.0.0', canonical, '3.0.2'), canonical],
      ['malformed-FHIR', definition('2026.0.0', canonical, '4.invalid'), canonical],
      ['empty-request', definition(), ''],
      ['whitespace-canonical', definition(), `${canonical} `],
      ['double-pipe', definition(), `${canonical}|2026.0.0|2026.0.0`],
      ['empty-edition', definition(), `${canonical}|`],
      ['whitespace-edition', definition(), `${canonical}| 2026.0.0`],
      ['label-miss', definition('2026.0.0-ballot2'), `${canonical}|2026.0.0-ballot1`],
    ] as const)('rejects %s without attesting an alternative', (_kind, profile, requested) => {
      expect(profileMatchesCanonical(profile, requested, 'R4')).toBe(false);
    });
    it('preserves an exact author-managed short version and an absent optional FHIR field', () => {
      expect(profileMatchesCanonical({ ...definition('2.7'), fhirVersion: undefined }, `${canonical}|2.7`, 'R4')).toBe(true);
    });
    it('allows an R5 partial selection without equating a full edition with another patch', () => {
      expect(profileMatchesCanonical(definition('2.7.3', canonical, '5.0.0'), `${canonical}|2.7`, 'R5')).toBe(true);
      expect(profileMatchesCanonical(definition('2.7.3-draft', canonical, '5.0.0'), `${canonical}|2.7`, 'R5')).toBe(true);
      expect(profileMatchesCanonical(definition('2.7.3', canonical, '5.0.0'), `${canonical}|2.7.0`, 'R5')).toBe(false);
    });
    it.each(['https://www.medizininformatik-initiative.de/fhir/ext/modul-icu/StructureDefinition/mii-pr-icu-ect-bilanz',
      'http://hl7.org/fhir/us/core/StructureDefinition/us-core-genderidentity'])('keeps an undocumented canonical alias unresolved: %s', requested => {
      const actual = requested.includes('modul-icu') ? requested.replace('-ect-', '-') : requested.replace('genderidentity', 'genderIdentity');
      expect(profileMatchesCanonical(definition('1.0.0', actual), requested, 'R4')).toBe(false);
      expect(profileMatchesCanonical(definition('1.0.0', actual), actual, 'R4')).toBe(true);
    });
    it('keeps genuine cross-version extension identity rather than changing its source-release URL', () => {
      const url = 'http://hl7.org/fhir/5.0/StructureDefinition/extension-AuditEvent.category';
      expect(profileMatchesCanonical(definition('1.0.0', url), url, 'R4')).toBe(true);
    });
    it.each([false, true])('takes the exact package edition independent of package file order (%s)', async reverse => {
      const profiles = [definition('2026.0.0'), definition('2026.0.3', canonical, '4.0.1', false)];
      const root = await store(reverse ? profiles.reverse() : profiles);
      await expect(loadFromLocalCache(`${canonical}|2026.0.0`, [root], 'R4')).resolves.toMatchObject({ version: '2026.0.0' });
      await expect(loadFromLocalCache(`${canonical}|2026.0.2`, [root], 'R4')).resolves.toBeNull();
      await expect(loadFromLocalCache(canonical, [root], 'R4')).resolves.toMatchObject({ version: '2026.0.3' });
    });
    it.each([false, true])('does not replace a full edition in package or example storage (%s)', async examples => {
      const root = await store([definition('2026.0.3')], examples);
      const load = examples ? loadExampleFolderProfile : loadFromLocalCache;
      await expect(load(`${canonical}|2026.0.0`, [root], 'R4')).resolves.toBeNull();
      await expect(load(canonical, [root], 'R4')).resolves.toMatchObject({ version: '2026.0.3' });
    });
    it('selects a genuine R5 partial package edition and retains full misses', async () => {
      const root = await store([definition('2.7.1', canonical, '5.0.0'), definition('2.7.3', canonical, '5.0.0')]);
      await expect(loadFromLocalCache(`${canonical}|2.7`, [root], 'R5')).resolves.toMatchObject({ version: '2.7.3' });
      await expect(loadFromLocalCache(`${canonical}|2.7.0`, [root], 'R5')).resolves.toBeNull();
    });
    it.each([definition('2026.0.3'), definition('2026.0.0', `${canonical}-other`), definition('2026.0.0', canonical, '5.0.0')])('does not trust a mismatched loader memory hit ($url | $version)', async cached => {
        const requested = `${canonical}|2026.0.0`; const ctx = context(new Map([[`${requested}:R4`, cached]]));
        await expect(loadProfile(ctx, requested, 'R4')).resolves.toBeNull();
      });
    it('does not permit a configured edition pin to change the original canonical', async () => {
      const other = `${canonical}-other`; const ctx = context(new Map([[`${other}|2026.0.0:R4`, definition('2026.0.0', other)]]));
      ctx.resolvePinnedCanonical = () => `${other}|2026.0.0`;
      await expect(loadProfile(ctx, canonical, 'R4')).resolves.toBeNull();
    });
    it('revalidates both cached and newly returned batch identities', async () => {
      const requested = `${canonical}|2026.0.0`; const wrong = definition('2026.0.3');
      const cache = new Map([[`${requested}:R4`, wrong]]);
      const result = await loadProfilesBatchWithCache({ urls: [requested], fhirVersion: 'R4', cache,
        resolvePinnedCanonical: url => url, loadProfile: vi.fn().mockResolvedValue(wrong) });
      expect(result.size).toBe(0);
    });
    it.each(['cached', 'loaded'] as const)('does not trust %s snapshot identity', async mode => {
      const requested = `${canonical}|2026.0.0`; const cache = new ProfileCache();
      if (mode === 'cached') cache.set(`${requested}:R4:snapshot`, definition('2026.0.3'));
      const loader = { loadProfile: vi.fn().mockResolvedValue(mode === 'loaded' ? definition('2026.0.3') : null) };
      const generator = { generateSnapshot: vi.fn() };
      await expect(loadProfileWithSnapshot(loader as never, cache, generator as never, requested, 'R4')).resolves.toBeNull();
      await expect(loadProfileForValidation(loader as never, generator as never, requested, 'R4', cache)).resolves.toBeNull();
      expect(generator.generateSnapshot).not.toHaveBeenCalled();
    });
    it('uses the current package snapshot without a derived-cache write, and generates a withdrawn snapshot', async () => {
      const withSnapshot = definition();
      const replacement = definition(withSnapshot.version, canonical, '4.0.1', false);
      const differential = { ...replacement, snapshot: undefined, baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
        differential: { element: [{ path: 'Patient.active', min: 1 }] } };
      for (const profile of [withSnapshot, replacement, differential]) {
        recordProfilePackageProvenance(profile, 'example.profile#1.0.0');
      }
      const loader = { loadProfile: vi.fn().mockResolvedValueOnce(withSnapshot)
        .mockResolvedValueOnce(replacement).mockResolvedValueOnce(differential) };
      const cache = new ProfileCache();
      const generator = { generateSnapshot: vi.fn().mockResolvedValue(differential.differential.element) };

      expect(await loadProfileWithSnapshot(loader as never, cache, generator as never, canonical, 'R4')).toBe(withSnapshot);
      expect(await loadProfileForValidation(loader as never, generator as never, canonical, 'R4', cache)).toBe(replacement);
      expect(cache.getStats().size).toBe(0);
      expect(generator.generateSnapshot).not.toHaveBeenCalled();

      const generated = await loadProfileForValidation(loader as never, generator as never, canonical, 'R4', cache);
      expect(generated?.snapshot?.element).toEqual(differential.differential.element);
      expect(generator.generateSnapshot).toHaveBeenCalledTimes(1);
      expect(cache.getStats().size).toBe(1);
    });
    it.each([false, true])('public Single/Multi use exact P/N and preserve U in one runtime (%s)', async unknownFirst => {
      const root = await store([definition('2026.0.0'), definition('2026.0.3', canonical, '4.0.1', false)]);
      const validator = new RecordsValidator({ packageCachePath: root, bundledProfilesPath: root, autoDownload: false,
        prewarmProfileSource: false, terminologyPackageDirectories: [], enableCaching: true });
      await validator.waitForInitialization();
      expect(await validator.isProfileSupported(`${canonical}|2026.0.0`, 'R4')).toBe(true);
      const kinds = unknownFirst ? ['unknown', 'positive', 'negative'] : ['positive', 'negative', 'unknown'];
      for (const kind of kinds) {
        const resource = { resourceType: 'Patient', active: kind !== 'negative' };
        const requested = `${canonical}|${kind === 'unknown' ? '2026.0.2' : '2026.0.0'}`;
        const single = await validator.validate(resource, requested, 'R4');
        const multi = await validator.validateAspects(resource, { profileUrl: requested, fhirVersion: 'R4', aspects: ['structural', 'profile'],
          settings: DEFAULT_VALIDATION_SETTINGS_R4 });
        for (const issues of [single, multi.aspects.flatMap(aspect => aspect.issues)]) {
          const errors = issues.filter(issue => issue.severity === 'error');
          if (kind === 'unknown') {
            expect(issues.some(issue => issue.details?.validationComplete === false || issue.code.includes('unverified'))).toBe(true);
            expect(errors).toEqual([]);
          } else if (kind === 'negative') expect(errors.some(issue => issue.code === 'profile-fixed-value-mismatch' && issue.path.endsWith('active')), JSON.stringify(errors)).toBe(true);
          else expect(errors).toEqual([]);
        }
      }
    });
    it.each(['external', 'download', 'database', 'tenant', 'preloader'] as const)(
      '%s rejects wrong identities and can subsequently fulfill the exact request', async way => {
        const requested = `${canonical}|2026.0.0`;
        const cache = new Map<string, StructureDefinition>(); const availableProfiles = new Set<string>();
        const externalProfileCacheKeys = new Set<string>(); const profileLoadPromises = new Map();
        const candidate = { current: definition('2026.0.3') };
        setProfileSource({ findByUrl: async () => candidate.current, resolveProfile: async () => candidate.current });
        const invoke = async () => {
          if (way === 'external') return storeExternalProfile({ url: requested, profile: candidate.current, fhirVersion: 'R4',
            cache, availableProfiles, externalProfileCacheKeys, profileLoadPromises });
          if (way === 'download') return cacheDownloadedProfile(requested, candidate.current,
            { cache, availableProfiles, fhirVersion: 'R4' } as never);
          if (way === 'database') return checkDatabaseCache(requested, 'R4');
          if (way === 'tenant') return resolveTenantProfileFromSource(requested, 'R4', { organizationId: 11 });
          const snapshots = new ProfileCache();
          await preloadProfiles({ loadProfilesBatch: async () => new Map([[requested, candidate.current]]),
            cacheProfile: vi.fn() } as never, snapshots, { generateSnapshot: vi.fn() } as never, [requested], 'R4');
          return snapshots.get(`${requested}:R4:snapshot`) ?? null;
        };
        for (const wrong of [definition('2026.0.3'), definition('2026.0.0', `${canonical}-other`),
          definition('2026.0.0', canonical, '5.0.0'), definition('2026.0.0', canonical, '3.0.2')]) {
          candidate.current = wrong;
          expect(await invoke()).toBe(way === 'external' ? false : null);
          expect(cache.size).toBe(0); expect(availableProfiles.size).toBe(0);
        }
        candidate.current = definition(); expect(await invoke()).toBeTruthy();
      });
    it.each(['with-snapshot', 'for-validation', 'preloader'] as const)(
      '%s uses the selected bare definition rather than a foreign snapshot edition', async way => {
        const selected = { ...definition('2026.0.0'), snapshot: undefined,
          differential: definition().snapshot, baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient' };
        const snapshots = new ProfileCache(); const key = `${canonical}:R4:snapshot`;
        snapshots.set(key, definition('2026.0.3', canonical, '4.0.1', false));
        const generator = { generateSnapshot: vi.fn().mockResolvedValue(definition().snapshot!.element) };
        const loader = { loadProfile: vi.fn().mockResolvedValue(selected), loadProfilesBatch: async () => new Map([[canonical, selected]]) };
        if (way === 'with-snapshot') await loadProfileWithSnapshot(loader as never, snapshots, generator as never, canonical, 'R4');
        else if (way === 'for-validation') await loadProfileForValidation(loader as never, generator as never, canonical, 'R4', snapshots);
        else await preloadProfiles(loader as never, snapshots, generator as never, [canonical], 'R4');
        expect(generator.generateSnapshot).toHaveBeenCalledWith(selected, { fhirVersion: 'R4' });
        expect(snapshots.get(key)).toMatchObject({ version: '2026.0.0', snapshot: { element: definition().snapshot!.element } });
      });
    it('reflects canonical pin changes and missing editions through the public snapshot API in one runtime', async () => {
      const root = await store([definition('2026.0.0'), definition('2026.0.3', canonical, '4.0.1', false)]);
      const validator = new RecordsValidator({ packageCachePath: root, bundledProfilesPath: root, autoDownload: false,
        prewarmProfileSource: false, terminologyPackageDirectories: [], enableCaching: true });
      await validator.waitForInitialization();
      for (const version of ['2026.0.0', '2026.0.3', '2026.0.2', '2026.0.0']) {
        validator.setPinnedCanonicals(new Map([[canonical, `${canonical}|${version}`]]));
        const loaded = await validator.loadProfileWithSnapshot(canonical, 'R4');
        if (version === '2026.0.2') expect(loaded).toBeNull();
        else expect(loaded).toMatchObject({ url: canonical, version,
          snapshot: { element: definition(version, canonical, '4.0.1', version !== '2026.0.3').snapshot!.element } });
        await expect(validator.loadProfileWithSnapshot(`${canonical}|2026.0.0`, 'R4')).resolves.toMatchObject({ version: '2026.0.0' });
      }
    });

    it.each(['R5', 'R6'] as const)('keeps major/minor partial selection and rejects malformed release metadata under %s', family => {
      const release = family === 'R5' ? '5.0.0' : '6.0.0-ballot3';
      const profile = definition('2.7.3-draft', canonical, release);
      expect(profileMatchesCanonical(profile, `${canonical}|2`, family)).toBe(true);
      expect(profileMatchesCanonical(profile, `${canonical}|2.7`, family)).toBe(true);
      expect(profileMatchesCanonical(profile, `${canonical}|2.8`, family)).toBe(false);
      expect(profileMatchesCanonical(profile, `${canonical}|2.7.0`, family)).toBe(false);
      expect(profileMatchesCanonical({ ...profile, fhirVersion: `${family.slice(1)}.invalid` }, canonical, family)).toBe(false);
      expect(profileMatchesCanonical({ ...profile, fhirVersion: `${family.slice(1)}.` }, canonical, family)).toBe(false);
    });
    it('keeps a tenant pin miss authoritative even when the host could supply a different bare edition', async () => {
      const root = await store([definition('2026.0.3')]);
      const validator = new RecordsValidator({ packageCachePath: root, bundledProfilesPath: root, autoDownload: false,
        prewarmProfileSource: false, terminologyPackageDirectories: [], enableCaching: true });
      await validator.waitForInitialization();
      const resolveProfile = vi.fn(async (_url: string, version?: string) =>
        version === '2026.0.0' ? null : definition('2026.0.3'));
      setProfileSource({ resolveProfile });
      const loader = validator.getSdLoader(); loader.setProfileResolutionContext({ organizationId: 11 });
      validator.setPinnedCanonicals(new Map([[canonical, `${canonical}|2026.0.0`]]));
      await expect(loadProfileForValidation(loader, {} as never, canonical, 'R4', new ProfileCache())).resolves.toBeNull();
      expect(resolveProfile.mock.calls.every(([, version]) => version === '2026.0.0')).toBe(true);
      validator.setPinnedCanonicals(new Map([[canonical, `${canonical}|2026.0.3`]]));
      await expect(loadProfileForValidation(loader, {} as never, canonical, 'R4', new ProfileCache())).resolves.toMatchObject({ version: '2026.0.3' });
      validator.setPinnedCanonicals(new Map([[canonical, `${canonical}|2026.0.0`]]));
      const scoped = new ProfileCache(); scoped.set(`${canonical}:R4:snapshot`, definition('2026.0.3'));
      await expect(loadProfileForValidation(loader, {} as never, canonical, 'R4', scoped)).resolves.toBeNull();
    });

  });
});

describe("profile-package-provenance-isolation", () => {
  const parentUrl = 'http://example.org/parity/StructureDefinition/Parent';
  const childUrl = 'http://example.org/parity/StructureDefinition/Child';
  const ownedRoots: string[] = [];

  afterEach(async () => {
    clearCanonicalPinCaches();
    await Promise.all(ownedRoots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  async function fixture(ownerVersion: string) {
    const root = await mkdtemp(path.join(tmpdir(), 'records-package-origin-'));
    ownedRoots.push(root);
    const packages = path.join(root, 'packages');
    const bundled = path.join(root, 'bundled');
    await mkdir(bundled);
    await writePackage(packages, 'example.owner', ownerVersion, { 'example.child': ownerVersion }, parentUrl, '1.0.0');
    await writePackage(packages, 'example.child', '1.0.0', {}, childUrl, '1.0.0');
    await writePackage(packages, 'example.child', '2.0.0', {}, childUrl, '2.0.0');
    const loader = new StructureDefinitionLoader(packages, bundled, { autoDownload: false, prewarmProfileSource: false });
    await loader.waitForInitialization();
    const parent = await loader.loadProfile(`${parentUrl}|1.0.0`, 'R4');
    if (!parent) throw new Error('Fixture parent unavailable');
    return { loader, parent };
  }

  async function writePackage(
    store: string, name: string, version: string, dependencies: Record<string, string>, url: string, businessVersion: string,
  ) {
    const directory = path.join(store, `${name}#${version}`, 'package');
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'package.json'), JSON.stringify({ name, version, fhirVersions: ['4.0.1'], dependencies }));
    const definition = {
      resourceType: 'StructureDefinition', id: businessVersion, url, version: businessVersion, name: 'Profile',
      status: 'active', kind: 'resource', abstract: false, type: 'Patient', fhirVersion: '4.0.1',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient', derivation: 'constraint',
      snapshot: { element: [{ id: 'Patient', path: 'Patient', min: 0, max: '*' }] },
    };
    await writeFile(path.join(directory, 'StructureDefinition-Profile.json'), JSON.stringify(definition));
  }

  describe('package provenance of independent loaded profiles', () => {
    it('retains the first loader dependency after a second loader resolves equal canonical and business version', async () => {
      const first = await fixture('1.0.0');
      expect((await first.loader.loadReferencedProfile(childUrl, first.parent, 'R4'))?.version).toBe('1.0.0');
      const second = await fixture('2.0.0');
      expect((await second.loader.loadReferencedProfile(childUrl, second.parent, 'R4'))?.version).toBe('2.0.0');
      expect((await first.loader.loadReferencedProfile(childUrl, first.parent, 'R4'))?.version).toBe('1.0.0');
    });

    it('does not give a host profile the provenance of an unrelated installed profile with equal canonical and version', async () => {
      const installed = await fixture('1.0.0');
      const host = { url: parentUrl, version: '1.0.0' };
      expect((await installed.loader.loadReferencedProfile(childUrl, host, 'R4'))?.version).toBe('2.0.0');
    });

    it('preserves another loader origin when one loader clears its profile cache', async () => {
      const retained = await fixture('1.0.0');
      const cleared = await fixture('2.0.0');
      cleared.loader.clearCache();
      expect((await retained.loader.loadReferencedProfile(childUrl, retained.parent, 'R4'))?.version).toBe('1.0.0');
    });

    it('preserves package origin across the shallow snapshots used by validator callers', async () => {
      const first = await fixture('1.0.0');
      const snapshot = { ...first.parent };
      await fixture('2.0.0');
      expect((await first.loader.loadReferencedProfile(childUrl, snapshot, 'R4'))?.version).toBe('1.0.0');
    });

    it.each([['1.0.0', '2.0.0'], ['2.0.0', '1.0.0']])('isolates concurrent lookups in order %s then %s', async (a, b) => {
      const first = await fixture(a);
      const second = await fixture(b);
      for (let round = 0; round < 2; round++) {
        const profiles = await Promise.all([first, second].map(({ loader, parent }) => loader.loadReferencedProfile(childUrl, parent, 'R4')));
        expect(profiles.map(profile => profile?.version)).toEqual([a, b]);
      }
    });

    it('treats a serialized host/DB copy as unpinned without modifying FHIR JSON', async () => {
      const installed = await fixture('1.0.0');
      const serialized = JSON.stringify(installed.parent);
      const host = JSON.parse(serialized) as typeof installed.parent;
      expect((await installed.loader.loadReferencedProfile(childUrl, host, 'R4'))?.version).toBe('2.0.0');
      expect(JSON.stringify(installed.parent)).toBe(serialized);
      expect(Object.keys(installed.parent)).not.toContain('profilePackageOrigin');
    });
  });
});

describe("profile-version-aliases", () => {
  const url = 'http://example.org/StructureDefinition/edition-patient';
  const sourceUrl = 'http://example.org/StructureDefinition/source-patient';
  const alias: ProfileVersionAlias = { requested: `${url}|1.3`, resolved: `${url}|1.3.1`,
    packageId: 'example.edition#1.3.1', fhirVersion: 'R4', reason: 'Explicit test package edition binding' };
  const pins = { 'example.edition': '1.3.1', 'example.source': '2.0.0' };
  const folders: string[] = [];
  afterEach(async () => { setProfileSource({}); clearCanonicalPinCaches(); await Promise.all(folders.splice(0).map(p => rm(p, { recursive: true, force: true }))); });

  async function store(dependency = true) {
    const root = await mkdtemp(join(tmpdir(), 'records-profile-edition-')); folders.push(root);
    for (const [name, version, dependencies, canonical] of [
      ['example.edition', '1.3.1', {}, url],
      ['example.source', '2.0.0', dependency ? { 'example.edition': '1.3.1' } : {}, sourceUrl],
    ] as const) {
      const folder = join(root, `${name}#${version}`, 'package'); await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'package.json'), JSON.stringify({ name, version, fhirVersions: ['4.0.1'], dependencies }));
      await writeFile(join(folder, 'patient.json'), JSON.stringify({ resourceType: 'StructureDefinition', url: canonical,
        version, name: 'EditionPatient', status: 'active', kind: 'resource', abstract: false, type: 'Patient',
        fhirVersion: '4.0.1', derivation: 'constraint', baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
        snapshot: { element: [{ id: 'Patient', path: 'Patient' },
          { id: 'Patient.active', path: 'Patient.active', min: 1, max: '1', type: [{ code: 'boolean' }] }] } }));
    }
    return root;
  }
  function loader(root: string, aliases: readonly ProfileVersionAlias[] = [alias]) {
    return new StructureDefinitionLoader(root, null, { profileVersionAliases: aliases, packageVersionPins: pins,
      autoDownload: false, prewarmProfileSource: false, preloadPackageInventory: false });
  }

  describe('explicit package-bound profile edition aliases', () => {
    it('keeps the generic R4 lookup exact without an explicit binding', async () => {
      const l = loader(await store(), []);
      expect(await l.loadProfile(alias.requested)).toBeNull();
      expect(await l.loadProfile(alias.resolved)).toMatchObject({ version: '1.3.1' });
    });
    it('retains actual business version and issued provenance through lookup, snapshots and batch loading', async () => {
      const l = loader(await store()); const profile = await l.loadProfile(alias.requested);
      expect(profile).toMatchObject({ url, version: '1.3.1' });
      expect(lookupProfilePackageProvenance(profile!)).toEqual({ name: 'example.edition', version: '1.3.1' });
      expect(l.matchesProfileRequest(profile!, alias.requested, 'R4')).toBe(true);
      expect((await l.loadProfilesBatch([alias.requested])).get(alias.requested)).toMatchObject({ version: '1.3.1' });
      expect(await l.loadProfile(`${url}|1.2`)).toBeNull();
      expect(await l.loadProfile(alias.requested, 'R5')).toBeNull();
    });
    it('permits an explicitly named major edition without relaxing other editions', async () => {
      const major = { ...alias, requested: `${url}|1` };
      const l = loader(await store(), [major]);
      expect(await l.loadProfile(major.requested)).toMatchObject({ version: '1.3.1' });
      expect(await l.loadProfile(`${url}|1.3`)).toBeNull();
      expect(await l.loadProfile(`${url}|2`)).toBeNull();
    });
    it('resolves an explicit dependency reference within the referrer package closure', async () => {
      const l = loader(await store());const source = await l.loadProfile(`${sourceUrl}|2.0.0`);
      expect(lookupProfilePackageProvenance(source!)).toEqual({ name: 'example.source', version: '2.0.0' });
      expect(await l.loadReferencedProfile(alias.requested, source)).toMatchObject({ version: '1.3.1' });
      expect(await l.referencedProfileUrl(alias.requested, source)).toBe(alias.resolved);
    });
    it('refuses to borrow the same pinned alias package outside the source dependency closure', async () => {
      const l = loader(await store(false));const source = await l.loadProfile(`${sourceUrl}|2.0.0`);
      expect(source).not.toBeNull();
      expect(lookupProfilePackageProvenance(source!)).toEqual({ name: 'example.source', version: '2.0.0' });
      expect(await l.loadReferencedProfile(alias.requested, source)).toBeNull();
    });
    it('does not let a host definition without package provenance attest the configured alias', async () => {
      const l = loader(await store());const profile = await l.loadProfile(alias.resolved);
      const unissued = JSON.parse(JSON.stringify(profile)); setProfileSource({ findByUrl: async () => unissued });
      expect(await l.loadProfile(alias.requested)).toBeNull();
    });
    it('leaves tenant host resolution exact and does not fall back to a global alias', async () => {
      const l = loader(await store()); setProfileSource({ resolveProfile: async () => null });
      l.setProfileResolutionContext({ organizationId: 17 });
      expect(l.resolveProfileUrl(alias.requested, 'R4')).toBe(alias.requested);
      expect(await l.loadProfile(alias.requested)).toBeNull();
    });
    it('resolves explicit tenant-owned module aliases when allowScopedProfileVersionAliases is enabled', async () => {
      const root = await store();
      const unissuedHostCopy = JSON.parse(JSON.stringify(await loader(root).loadProfile(alias.resolved)));
      const l = new StructureDefinitionLoader(root, null, {
        profileVersionAliases: [alias], allowScopedProfileVersionAliases: true, packageVersionPins: pins,
        autoDownload: false, prewarmProfileSource: false, preloadPackageInventory: false,
      });
      setProfileSource({ resolveProfile: async () => null, findByUrl: async () => unissuedHostCopy });
      l.setProfileResolutionContext({ organizationId: 17 });
      expect(l.resolveProfileUrl(alias.requested, 'R4')).toBe(alias.resolved);
      const loaded = await l.loadProfile(alias.requested);
      expect(loaded).toMatchObject({ url, version: '1.3.1' });
      expect(lookupProfilePackageProvenance(loaded!)).toEqual({ name: 'example.edition', version: '1.3.1' });
    });
    it('does not mutate the caller binding or accept conflicting package pins', async () => {
      const configured = { ...alias }; const l = loader(await store(), [configured]); configured.resolved = `${url}|1.3.9`;
      expect((await l.loadProfile(alias.requested))?.version).toBe('1.3.1');
      expect(() => new ProfileVersionAliases([alias], { 'example.edition': '9.0.0' })).toThrow('exact pinned package');
    });
    it('deactivates a mapping after its package pin changes', async () => {
      const l = loader(await store()); expect(await l.loadProfile(alias.requested)).not.toBeNull();
      l.setPackageVersionPins({ ...pins, 'example.edition': '1.3.9' });
      expect(l.resolveProfileUrl(alias.requested, 'R4')).toBe(alias.requested);
      expect(await l.loadProfile(alias.requested)).toBeNull();
    });
    it('retains ordinary unversioned pins independently of edition aliases', async () => {
      const l = loader(await store(), []); l.setPinnedCanonicals(new Map([[url, alias.resolved]]));
      expect(await l.loadProfile(url)).toMatchObject({ version: '1.3.1' });
    });
    it.each([
      { ...alias, resolved: 'http://example.org/other|1.3.1' },
      { ...alias, resolved: `${url}|1.4.1` },
      { ...alias, requested: `${url}|1.3.0` },
      { ...alias, requested: 'http://hl7.org/fhir/StructureDefinition/Patient|4.0', resolved: 'http://hl7.org/fhir/StructureDefinition/Patient|4.0.1' },
    ])('refuses unsupported or cross-canonical mappings: $requested -> $resolved', binding => {
      expect(() => new ProfileVersionAliases([binding], pins)).toThrow();
    });
    it('retains verified edition identity when embedded resource extension scopes are loaded', async () => {
      const l = loader(await store());const parent = (await l.loadProfile(`${sourceUrl}|2.0.0`))!;
      const context = { resource: { resourceType: 'Bundle' }, profileSD: parent, profileUrl: parent.url,
        strictMode: true, fhirVersion: 'R4' as const, getValueAtPath: () => undefined };
      const resource = { resourceType: 'Patient', meta: { profile: [alias.requested] } };
      const valid = await loadEmbeddedExtensionResourceScope(resource, 'Bundle.entry[0].resource', context, l);
      expect(valid.incomplete).toBe(false);
      expect(valid.profiles).toContainEqual(expect.objectContaining({ url, version: '1.3.1' }));
      const unknown = await loadEmbeddedExtensionResourceScope({ ...resource, meta: { profile: [`${url}|1.3.99`] } },
        'Bundle.entry[0].resource', context, l);
      expect(unknown.incomplete).toBe(true);
      expect(unknown.profiles).toEqual([]);
      const unbound = await loadEmbeddedExtensionResourceScope(resource, 'Bundle.entry[0].resource', context, loader(await store(), []));
      expect(unbound.incomplete).toBe(true);
      expect(unbound.profiles).toEqual([]);
    });
    it('runs actual profile constraints while leaving the declared input unchanged', async () => {
      const root = await store();const validator = new RecordsValidator({ packageCachePath: root, bundledProfilesPath: null,
        packageVersionPins: pins, profileVersionAliases: [alias], autoDownload: false, prewarmProfileSource: false,
        preloadPackageInventory: false });await validator.waitForInitialization();
      const positive = { resourceType: 'Patient', meta: { profile: [alias.requested] }, active: true };
      const valid = await validator.validate(positive, undefined, 'R4');
      expect(valid.filter(i => i.severity === 'error' || i.severity === 'fatal')).toEqual([]);
      const invalid = await validator.validate({ resourceType: 'Patient', meta: { profile: [alias.requested] } }, undefined, 'R4');
      expect(invalid).toContainEqual(expect.objectContaining({ code: 'structural-cardinality-min', path: 'Patient.active' }));
      expect(positive.meta.profile).toEqual([alias.requested]);
    });
  });
});

describe("profile-warmup-coordinator", () => {
  describe('ProfileWarmupCoordinator', () => {
    it('coalesces concurrent warmups and runs once per owner', async () => {
      const coordinator = new ProfileWarmupCoordinator();
      const warmup = vi.fn().mockResolvedValue({ warmedUp: 3, timeMs: 1 });

      await expect(Promise.all([
        coordinator.runOnce(warmup),
        coordinator.runOnce(warmup),
      ])).resolves.toEqual([
        { warmedUp: 3, timeMs: 1 },
        { warmedUp: 3, timeMs: 1 },
      ]);
      await expect(coordinator.runOnce(warmup)).resolves.toBeNull();
      expect(warmup).toHaveBeenCalledTimes(1);
    });

    it('isolates owners and supports explicit lifecycle reset', async () => {
      const first = new ProfileWarmupCoordinator();
      const second = new ProfileWarmupCoordinator();
      const warmup = vi.fn().mockResolvedValue({ warmedUp: 0, timeMs: 0 });

      await first.runOnce(warmup);
      await second.runOnce(warmup);
      first.reset();
      await first.runOnce(warmup);

      expect(warmup).toHaveBeenCalledTimes(3);
    });
  });
});

describe("snapshot-target-profile-authority", () => {
  const inherited = 'https://example.test/StructureDefinition/Inherited';
  const override = 'https://example.test/StructureDefinition/Override';
  const source = (name: string) => {
    const identity = { url: `https://example.test/StructureDefinition/${name}`, version: '7.0.0' };
    recordProfilePackageProvenance(identity, `${name}#1.0.0`); return identity;
  };
  const element = (profile: string[], targetProfile: string[]): ElementDefinition => ({
    id: 'Observation.subject', path: 'Observation.subject', type: [{ code: 'Reference', profile, targetProfile }],
  });

  describe('Independent issued type.profile and type.targetProfile authority', () => {
    it.each(['profile', 'targetProfile'] as const)('keeps inherited authority of the other field when %s is overridden', field => {
      const base = source('base'), child = source('child');
      const baseElements = [element([inherited], [inherited])];
      const differential: ElementDefinition[] = [{ id: 'Observation.subject', path: 'Observation.subject',
        type: [{ code: 'Reference', [field]: [override] }] }];
      const before = JSON.stringify([baseElements, differential]);
      recordSnapshotTypeSources(baseElements, base); recordSnapshotTypeSources(differential, child);
      const snapshot = new SnapshotElementMerger().merge(baseElements, differential, true);
      const copy = cloneSnapshotElements(snapshot)[0].type![0];
      expect(lookupProfilePackageProvenance(snapshotTypeSource(copy, child)))
        .toEqual({ name: field === 'profile' ? 'child' : 'base', version: '1.0.0' });
      expect(lookupProfilePackageProvenance(snapshotTargetProfileSource(copy, child)))
        .toEqual({ name: field === 'targetProfile' ? 'child' : 'base', version: '1.0.0' });
      expect(JSON.stringify([baseElements, differential])).toBe(before);
      const whole = { snapshot: { element: snapshot } }; const detached = structuredClone(whole);
      copyProfilePackageProvenance(whole, detached);
      expect(lookupProfilePackageProvenance(snapshotTargetProfileSource(detached.snapshot.element[0].type![0], child)))
        .toEqual({ name: field === 'targetProfile' ? 'child' : 'base', version: '1.0.0' });
    });

    it('rejects changed target-profile authority without retiring the independent profile authority', () => {
      const base = source('base'), child = source('child'); const elements = [element([inherited], [inherited])];
      recordSnapshotTypeSources(elements, base); const type = elements[0].type![0];
      type.targetProfile = [override];
      expect(snapshotTargetProfileSource(type, child)).toBe(child);
      expect(lookupProfilePackageProvenance(snapshotTypeSource(type, child))).toEqual({ name: 'base', version: '1.0.0' });
    });

    it.each([true, undefined, false] as const)('preserves same-canonical issued alternatives with second verdict %s', async second => {
      const base = source('base'), child = source('child');
      const firstElements = [element([], [inherited])], secondElements = [element([], [inherited])];
      recordSnapshotTypeSources(firstElements, base); recordSnapshotTypeSources(secondElements, child);
      const sd = { resourceType: 'StructureDefinition', url: child.url, type: 'Observation', snapshot: { element: [{
        id: 'Observation.subject', path: 'Observation.subject', type: [firstElements[0].type![0], secondElements[0].type![0]],
      }] } } as StructureDefinition;
      const calls: string[] = [];
      const issues = await validateReferenceTargetProfileConformance({
        resource: { resourceType: 'Observation', subject: { reference: '#own' } }, structureDef: sd,
        referenceTargetValidator: new ReferenceTargetValidator(), resolveReference: () => ({ resourceType: 'Patient' }),
        conformsTo: async (_target, canonical, definer) => {
          expect(canonical).toBe(inherited); const origin = definer && lookupProfilePackageProvenance(definer);
          calls.push(origin?.name ?? 'unknown'); return origin?.name === 'base' ? false : second;
        },
      });
      expect(calls).toEqual(['base', 'child']);
      expect(issues.filter(issue => issue.code === 'reference-target-profile-noncompliant')).toHaveLength(second === false ? 1 : 0);
    });

    it('clones snapshot elements with mutation isolation, undefined-key omission, and provenance parity', () => {
      const base = source('base');
      const elements: ElementDefinition[] = [
        { id: 'Patient', path: 'Patient', min: 0, max: '*', short: undefined },
        element([inherited], [override]),
      ];
      recordSnapshotTypeSources(elements, base);
      const cloned = cloneSnapshotElements(elements);
      expect(cloned).not.toBe(elements);
      expect('short' in cloned[0]).toBe(false);
      expect(lookupProfilePackageProvenance(snapshotTypeSource(cloned[1].type![0], source('fallback')))).toEqual({ name: 'base', version: '1.0.0' });
      expect(lookupProfilePackageProvenance(snapshotTargetProfileSource(cloned[1].type![0], source('fallback')))).toEqual({ name: 'base', version: '1.0.0' });
      cloned[0].min = 1;
      cloned[1].type![0].code = 'Identifier';
      expect(elements[0].min).toBe(0);
      expect(elements[1].type![0].code).toBe('Reference');
      expect(lookupProfilePackageProvenance(snapshotTypeSource(elements[1].type![0], source('fallback')))).toEqual({ name: 'base', version: '1.0.0' });
    });
  });
});

describe("snapshot-type-profile-expansion", () => {
  const element = (id: string, extra: Partial<ElementDefinition> = {}) =>
    ({ id, path: id.replace(/:[^.]+/g, ''), ...extra }) as ElementDefinition;

  const definition = (url: string, type: string, baseDefinition: string, elements: ElementDefinition[], snapshot = false) =>
    ({ resourceType: 'StructureDefinition', url, type, baseDefinition, ...(snapshot ? { snapshot: { element: elements } } : { differential: { element: elements } }) }) as StructureDefinition;

  // KBV's practitioner (differential only) slices identifier by type.coding.code;
  // the codes live in de.basisprofil's identifier profiles, also differential only.
  const definitions = new Map<string, StructureDefinition>([
    ['http://hl7.org/fhir/StructureDefinition/Identifier', definition('http://hl7.org/fhir/StructureDefinition/Identifier', 'Identifier', '', [
      element('Identifier'), element('Identifier.type', { type: [{ code: 'CodeableConcept' }] }),
      element('Identifier.type.coding', { type: [{ code: 'Coding' }] }), element('Identifier.type.coding.system'),
      element('Identifier.type.coding.code'), element('Identifier.system'), element('Identifier.value'),
    ], true)],
    ['http://hl7.org/fhir/StructureDefinition/Practitioner', definition('http://hl7.org/fhir/StructureDefinition/Practitioner', 'Practitioner', '', [
      element('Practitioner'), element('Practitioner.identifier', { type: [{ code: 'Identifier' }] }), element('Practitioner.active'),
    ], true)],
    ['http://fhir.de/StructureDefinition/identifier-efn|0.9.12', definition('http://fhir.de/StructureDefinition/identifier-efn', 'Identifier', 'http://hl7.org/fhir/StructureDefinition/Identifier', [
      element('Identifier'),
      element('Identifier.type.coding', { slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'open' } }),
      element('Identifier.type.coding:DN-Type', { sliceName: 'DN-Type', min: 1, max: '1' }),
      element('Identifier.type.coding:DN-Type.system', { fixedUri: 'http://terminology.hl7.org/CodeSystem/v2-0203' }),
      element('Identifier.type.coding:DN-Type.code', { fixedCode: 'DN' }),
    ])],
    ['https://fhir.kbv.de/StructureDefinition/KBV_PR_Base_Practitioner', definition('https://fhir.kbv.de/StructureDefinition/KBV_PR_Base_Practitioner', 'Practitioner', 'http://hl7.org/fhir/StructureDefinition/Practitioner', [
      element('Practitioner.identifier', { slicing: { discriminator: [{ type: 'value', path: 'type.coding.code' }], rules: 'open' } }),
      element('Practitioner.identifier:EFN', { sliceName: 'EFN', max: '1', type: [{ code: 'Identifier', profile: ['http://fhir.de/StructureDefinition/identifier-efn|0.9.12'] }] }),
      element('Practitioner.identifier:EFN.type.coding', { min: 1 }),
    ])],
    ['https://fhir.kbv.de/StructureDefinition/KBV_PR_MIO_Vaccination_Practitioner', definition('https://fhir.kbv.de/StructureDefinition/KBV_PR_MIO_Vaccination_Practitioner', 'Practitioner', 'https://fhir.kbv.de/StructureDefinition/KBV_PR_Base_Practitioner', [
      element('Practitioner.identifier:EFN', { sliceName: 'EFN' }),
      element('Practitioner.identifier:EFN.type.coding'),
      element('Practitioner.identifier:EFN.type.coding:DN-Type', { sliceName: 'DN-Type' }),
      element('Practitioner.identifier:EFN.type.coding:DN-Type.userSelected', { max: '0' }),
    ])],
  ]);

  describe('snapshots of profiles whose slices take a profiled type', () => {
    it('hang the type profile\'s elements below the slice once the differential walks into it', async () => {
      const loader = new StructureDefinitionLoader();
      vi.spyOn(loader, 'loadReferencedProfile').mockImplementation(async (url: string) => structuredClone(definitions.get(url) ?? null));
      const generator = new SnapshotGenerator(loader);

      const snapshot = await generator.generateSnapshot(structuredClone(definitions.get('https://fhir.kbv.de/StructureDefinition/KBV_PR_MIO_Vaccination_Practitioner')!));
      const ids = snapshot.map(item => item.id);

      expect(new Set(ids).size).toBe(ids.length);
      expect(snapshot.find(item => item.id === 'Practitioner.identifier:EFN.type.coding:DN-Type.code')).toMatchObject({
        path: 'Practitioner.identifier.type.coding.code',
        fixedCode: 'DN',
      });
      expect(snapshot.find(item => item.id === 'Practitioner.identifier:EFN.type.coding')).toMatchObject({ min: 1 });
      expect(snapshot.find(item => item.id === 'Practitioner.identifier:EFN.type.coding:DN-Type.userSelected')).toMatchObject({ max: '0' });
      expect(ids.indexOf('Practitioner.identifier:EFN.value')).toBeGreaterThan(ids.indexOf('Practitioner.identifier:EFN'));
      expect(ids.indexOf('Practitioner.active')).toBeGreaterThan(ids.indexOf('Practitioner.identifier:EFN.value'));
    });

    // A Bundle validates its entries concurrently: one generation must not
    // skip the type profile another is still expanding and cache that result.
    it('expand the type profile in concurrent generations alike', async () => {
      const loader = new StructureDefinitionLoader();
      vi.spyOn(loader, 'loadReferencedProfile').mockImplementation(async (url: string) => {
        await new Promise(resolve => setTimeout(resolve, 5));
        return structuredClone(definitions.get(url) ?? null);
      });
      const generator = new SnapshotGenerator(loader);
      const profile = definitions.get('https://fhir.kbv.de/StructureDefinition/KBV_PR_MIO_Vaccination_Practitioner')!;

      const snapshots = await Promise.all([
        generator.generateSnapshot(structuredClone(profile), { cacheResults: false }),
        generator.generateSnapshot(structuredClone(definitions.get('https://fhir.kbv.de/StructureDefinition/KBV_PR_Base_Practitioner')!), { cacheResults: false }),
      ]);

      for (const snapshot of snapshots) {
        expect(snapshot.find(item => item.id === 'Practitioner.identifier:EFN.type.coding:DN-Type.code')).toMatchObject({ fixedCode: 'DN' });
      }
    });
  });
});
