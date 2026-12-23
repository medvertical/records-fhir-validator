import { DEFAULT_ENGINE_VALIDATION_SETTINGS_R4 as DEFAULT_VALIDATION_SETTINGS_R4, VALIDATION_ASPECTS, type ValidationIssue, type EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { promises as fs } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectSemanticAspectResult, resolveSemanticAspectPlan } from '../multi-aspect-profile-conformance';
import { preparedPackageCatalog, withPackageCatalogPreparation } from '../package-catalog-preparation.js';
import { copyPreparedProfileDefinition, definitionContentHash, leasePreparedProfileDefinition, preparedProfileBasis, preparedProfileDefinitionKey, PreparedProfileDefinitions, prepareFileProfileDefinition, profileDefinitionMetadataKey, sealPreparedProfileDefinition } from '../prepared-profile-definitions.js';
import { isUsableResourceBaseProfile, loadProfileForValidation, loadProfileWithSnapshot } from '../profile-loader-utils';
import { clearProfileReferencePackageIndexCache, readPackageReference, setProfileReferencePackageIndexCacheMaxEntriesForTesting, snapshotTypeSource, withSelectedProfileDefinition } from '../profile-reference-package-inventory';
import { sanitizeProfile } from '../sd-loader-filesystem.js';
import { clearProfileReferenceFallbackCatalog } from '../sd-loader-policy-state';
import { SnapshotElementMerger } from '../snapshot-element-merger.js';
import { SnapshotGenerator } from '../snapshot-generator';
import { StructureDefinitionLoader } from '../structure-definition-loader.js';
import type { ElementDefinition, StructureDefinition } from '../structure-definition-types.js';
import { getDeclaredProfiles, getPrimaryDeclaredProfile, type MultiAspectValidateResult } from '../validation-utils';
import type { RecordsValidatorComponents } from '../validator-engine-components';
import { RecordsValidator } from '../validator-engine';
import { recordNumberSource } from '../../input/fhir-xml-node-converter.js';
import { clearCanonicalPinCaches, copyProfilePackageProvenance, elementTypeProfileSource, lookupProfilePackageProvenance, recordElementTypeProfileSource, recordProfilePackageProvenance } from '../../package/canonical-pin-context';
import { setProfileSource } from '../../persistence';
import { captureValidationDependency, createValidationDependencySnapshot, withBatchProfileMetadataCache, withProfileReferenceInventorySnapshot } from '../../validation-dependency-snapshot';
import { createProfileBindingSelector } from '../../validators/profile-binding-selection.js';
import { SlicingValidator } from '../../validators/slicing-validator.js';
import { ValueSetCache } from '../../validators/valueset-cache.js';
import { ValueSetValidator } from '../../validators/valueset-validator.js';

describe("declared-profile-missing-base-publication", () => {
  const domainUrl = 'http://hl7.org/fhir/StructureDefinition/DomainResource';
  const bundleUrl = 'http://hl7.org/fhir/StructureDefinition/Bundle';
  const domain = (): StructureDefinition => ({
    resourceType: 'StructureDefinition', url: domainUrl, name: 'DomainResource', status: 'active',
    kind: 'resource', abstract: true, type: 'DomainResource', fhirVersion: '4.0.1',
    snapshot: { element: [{ id: 'DomainResource', path: 'DomainResource' },
      { id: 'DomainResource.forbidden', path: 'DomainResource.forbidden', min: 1, max: '1' }] },
  });
  const bundle = (): StructureDefinition => ({
    resourceType: 'StructureDefinition', url: bundleUrl, name: 'Bundle', status: 'active',
    kind: 'resource', abstract: false, type: 'Bundle', fhirVersion: '4.0.1',
    snapshot: { element: [{ id: 'Bundle', path: 'Bundle' }, { id: 'Bundle.type', path: 'Bundle.type', min: 1, max: '1' }] },
  });
  const failureModes = ['absent', 'wrong-type', 'wrong-canonical', 'abstract', 'wrong-kind', 'empty', 'wrong-family', 'throw'] as const;
  type FailureMode = typeof failureModes[number];

  function rejectedBase(mode: FailureMode): StructureDefinition | null {
    if (mode === 'throw') throw new Error('Synthetic concrete base store failure');
    if (mode === 'absent') return null;
    const selected = bundle();
    if (mode === 'wrong-type') selected.type = 'DomainResource';
    if (mode === 'wrong-canonical') selected.url = 'https://example.test/OtherBundle';
    if (mode === 'abstract') selected.abstract = true;
    if (mode === 'wrong-kind') selected.kind = 'complex-type';
    if (mode === 'empty') selected.snapshot = { element: [] };
    if (mode === 'wrong-family') selected.fhirVersion = '5.0.0';
    return selected;
  }

  function assertPublishedFailure(issues: ValidationIssue[], mode: FailureMode): void {
    expect(issues.map(issue => issue.code).sort()).toEqual([
      'profile-not-found', 'structural-resource-type-mismatch', ...(mode === 'throw' ? ['profile-unreadable'] : []),
    ].sort());
    expect(issues).toContainEqual(expect.objectContaining({ code: 'structural-resource-type-mismatch',
      severity: 'error', aspect: 'structural', schemaVersion: 'R4', path: 'meta.profile',
      details: { profile: domainUrl, profileResourceType: 'DomainResource', resourceType: 'Bundle',
        validatedAgainstBase: false, validationComplete: false } }));
    expect(issues.some(issue => issue.path === 'DomainResource.forbidden')).toBe(false);
    expect(issues.some(issue => issue.code === 'validation-error')).toBe(false);
  }

  function assertIncompleteMulti(result: MultiAspectValidateResult, mode: FailureMode): void {
    assertPublishedFailure(result.aspects.flatMap(aspect => aspect.issues), mode);
    expect(result.isValid).toBe(false);
    expect(result.structureDef).toBeUndefined();
    expect(VALIDATION_ASPECTS.every(aspect => result.aspects.some(selected => selected.aspect === aspect && !selected.isValid))).toBe(true);
    expect(result.aspects.find(aspect => aspect.aspect === 'structural')?.evidenceIssues).toContainEqual(
      expect.objectContaining({ code: 'structural-resource-type-mismatch' }),
    );
  }

  function assertSubsetFailure(result: MultiAspectValidateResult, requested: 'structural' | 'terminology', mode: FailureMode): void {
    expect(result.aspects.map(aspect => aspect.aspect)).toEqual([requested]);
    expect(result.isValid).toBe(false);
    expect(result.structureDef).toBeUndefined();
    const selected = result.aspects[0];
    expect(selected.isValid).toBe(false);
    expect(selected.issues.map(issue => issue.code).sort()).toEqual(requested === 'structural'
      ? ['structural-resource-type-mismatch', ...(mode === 'throw' ? ['profile-unreadable'] : [])].sort() : []);
    expect(selected.issues.every(issue => issue.aspect === requested)).toBe(true);
    expect(selected.evidenceIssues).toContainEqual(expect.objectContaining({ aspect: 'structural', severity: 'error',
      code: 'structural-resource-type-mismatch', schemaVersion: 'R4',
      details: { profile: domainUrl, profileResourceType: 'DomainResource', resourceType: 'Bundle',
        validatedAgainstBase: false, validationComplete: false } }));
  }

  describe('known declaration mismatch survives real public missing-base boundaries', () => {
    it.each(failureModes)('retains mismatch and missing/unreadable diagnostics when the base is %s', async mode => {
      const directory = await mkdtemp(join(tmpdir(), 'declared-base-publication-'));
      const packagePath = join(directory, 'hl7.fhir.r4.core#4.0.1', 'package');
      await mkdir(packagePath, { recursive: true });
      await writeFile(join(packagePath, 'package.json'), JSON.stringify({ name: 'hl7.fhir.r4.core', version: '4.0.1',
        type: 'fhir.core', fhirVersions: ['4.0.1'] }));
      await writeFile(join(packagePath, 'StructureDefinition-DomainResource.json'), JSON.stringify(domain()));
      const validator = new RecordsValidator({ packageCachePath: directory, bundledProfilesPath: null,
        autoDownload: false, prewarmProfileSource: false, terminologyPackageDirectories: [], enableCaching: false });
      try {
        await validator.waitForInitialization();
        const sdLoader = validator.getSdLoader();
        const originalLoad = sdLoader.loadProfile.bind(sdLoader);
        const load = vi.spyOn(sdLoader, 'loadProfile').mockImplementation((url, version) =>
          url === bundleUrl ? Promise.resolve().then(() => rejectedBase(mode)) : originalLoad(url, version));
        const components = Reflect.get(validator, 'components') as RecordsValidatorComponents;
        const calls = [vi.spyOn(components.structuralExecutor, 'validate'), vi.spyOn(components.profileExecutor, 'validate'),
          vi.spyOn(components.terminologyExecutor, 'validate'), vi.spyOn(components.invariantExecutor, 'validate'),
          vi.spyOn(components.referenceExecutor, 'validate'), vi.spyOn(components.customRuleExecutor, 'validate'),
          vi.spyOn(components.metadataExecutor, 'validate'), vi.spyOn(components.bestPracticeValidator, 'validate'),
          vi.spyOn(components.terminologyResourceValidator, 'validate')];
        const resource = { resourceType: 'Bundle', id: 'synthetic-negative', type: 'collection', meta: { profile: [domainUrl] } };

        const single = await validator.validate(resource, domainUrl, 'R4');
        assertPublishedFailure(single, mode);
        const batch = await validator.validateBatch([resource], { fhirVersion: 'R4', profileUrl: domainUrl });
        const batchIssues = batch.get(resource);
        expect(Array.isArray(batchIssues)).toBe(true);
        assertPublishedFailure(batchIssues as ValidationIssue[], mode);

        const multi = await validator.validateAspects(resource, { fhirVersion: 'R4', profileUrl: domainUrl,
          aspects: VALIDATION_ASPECTS, settings: {} as ValidationSettings });
        assertIncompleteMulti(multi, mode);
        const multiBatch = await validator.validateBatch([resource], { fhirVersion: 'R4', profileUrl: domainUrl,
          aspects: VALIDATION_ASPECTS, settings: {} as ValidationSettings });
        const multiBatchResult = multiBatch.get(resource);
        expect(multiBatchResult).toBeDefined();
        expect(Array.isArray(multiBatchResult)).toBe(false);
        assertIncompleteMulti(multiBatchResult as MultiAspectValidateResult, mode);
        for (const requested of ['structural', 'terminology'] as const) {
          const subset = await validator.validateAspects(resource, { fhirVersion: 'R4', profileUrl: domainUrl,
            aspects: [requested], settings: {} as ValidationSettings });
          assertSubsetFailure(subset, requested, mode);
          const subsetBatch = await validator.validateBatch([resource], { fhirVersion: 'R4', profileUrl: domainUrl,
            aspects: [requested], settings: {} as ValidationSettings });
          assertSubsetFailure(subsetBatch.get(resource) as MultiAspectValidateResult, requested, mode);
        }
        expect(load).toHaveBeenCalledWith(domainUrl, 'R4');
        expect(load).toHaveBeenCalledWith(bundleUrl, 'R4');
        expect(calls.every(call => call.mock.calls.length === 0)).toBe(true);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  });

  describe('missing-base evidence projection stays bounded to a proved mismatch', () => {
    it('keeps suppressed structural cause evidence without publishing its unrequested bucket or finding', () => {
      const cause: ValidationIssue = { aspect: 'structural', severity: 'error', disposition: 'suppressed',
        code: 'structural-resource-type-mismatch', message: 'Known incompatible declaration',
        details: { validatedAgainstBase: false, validationComplete: false } };
      const projected = projectSemanticAspectResult({ isValid: false, aspects: [{ aspect: 'structural', issues: [],
        evidenceIssues: [cause], validationTime: 0, isValid: false }] }, resolveSemanticAspectPlan(['terminology']));
      expect(projected).toMatchObject({ isValid: false, aspects: [{ aspect: 'terminology', issues: [],
        evidenceIssues: [cause], isValid: false }] });
      expect(projected.aspects).toHaveLength(1);
      expect(projected.aspects[0].evidenceIssues?.[0]).toBe(cause);
      expect(cause.aspect).toBe('structural');
    });

    it('keeps existing generic-only missing-definition projection failure', () => {
      expect(() => projectSemanticAspectResult({ isValid: false, aspects: [{ aspect: 'profile',
        issues: [{ aspect: 'profile', severity: 'error', code: 'profile-not-found', message: 'Unavailable' }], validationTime: 0, isValid: false }] },
      resolveSemanticAspectPlan(['structural', 'profile']))).toThrow('aspect could not be completed');
    });

    it('does not infer a publication family when the genuine base omits fhirVersion', () => {
      const base = bundle();
      Reflect.deleteProperty(base, 'fhirVersion');
      expect(isUsableResourceBaseProfile(base, 'Bundle', 'R4')).toBe(true);
      expect(isUsableResourceBaseProfile(base, 'Bundle', 'R6')).toBe(true);
    });

    it.each([['4.0.1', 'R5'], ['5.0.0', 'R4'], ['6.0.0', 'R4']] as const)(
      'rejects the explicit wrong family %s for %s', (publication, requested) => {
        const base = bundle();
        base.fhirVersion = publication;
        expect(isUsableResourceBaseProfile(base, 'Bundle', requested)).toBe(false);
      },
    );
  });
});

describe("declared-profile-utils", () => {
  describe('declared profile utilities', () => {
    it('accepts a single canonical without indexing it as a string', () => {
      const canonical = 'https://example.org/StructureDefinition/patient';

      expect(getPrimaryDeclaredProfile({
        meta: { profile: canonical },
      })).toBe(canonical);
    });

    it('filters malformed entries and deduplicates canonicals in order', () => {
      expect(getDeclaredProfiles({
        meta: {
          profile: [
            null,
            'https://example.org/StructureDefinition/one',
            42,
            '',
            'https://example.org/StructureDefinition/one',
            'https://example.org/StructureDefinition/two',
          ],
        },
      })).toEqual([
        'https://example.org/StructureDefinition/one',
        'https://example.org/StructureDefinition/two',
      ]);
    });

    it('returns no profiles for malformed resources and metadata', () => {
      expect(getDeclaredProfiles(null)).toEqual([]);
      expect(getDeclaredProfiles({ meta: [] })).toEqual([]);
      expect(getDeclaredProfiles({ meta: { profile: { canonical: 'invalid' } } })).toEqual([]);
    });
  });
});

describe("package-catalog-preparation-perf", () => {
  const MAX_ENTRY_BYTES = 2 * 1024 * 1024;

  function referenceEncodedBytes(value: unknown): number | undefined {
    try {
      const raw = JSON.stringify(value, (_key, item: unknown) => item instanceof Map ? [...item] : item);
      return raw === undefined ? undefined : Buffer.byteLength(raw);
    } catch {
      return undefined;
    }
  }

  function deepFreeze<T>(value: T): T {
    if (value && typeof value === 'object') {
      for (const child of Object.values(value)) deepFreeze(child);
      Object.freeze(value);
    }
    return value;
  }

  describe('package-catalog-preparation byte-counting and zero-stringify fast path', () => {
    it('never calls JSON.stringify when options.fingerprint is provided', async () => {
      const stringifySpy = vi.spyOn(JSON, 'stringify');
      try {
        const frozenProfile = deepFreeze({
          resourceType: 'StructureDefinition',
          url: 'https://example.org/fhir/StructureDefinition/PerfTest',
          snapshot: {
            element: Array.from({ length: 100 }, (_, i) => ({
              id: `Observation.el${i}`,
              path: `Observation.el${i}`,
              short: `Element ${i} with äöü and "quotes"`,
              min: 0,
              max: '1',
            })),
          },
        });
        const entry = { status: 'read' as const, sha256: 'abc123', profile: frozenProfile };
        const mapEntry = new Map<string, unknown>([['a', [1, 2, 'ä']], ['b', { nested: true }]]);
        const readProfile = vi.fn(async () => entry);
        const readMap = vi.fn(async () => mapEntry);

        await withPackageCatalogPreparation(async () => {
          const first = await preparedPackageCatalog('profile:perf', readProfile, {
            fingerprint: v => v.sha256,
            verifyFingerprint: async () => entry.sha256,
          });
          const second = await preparedPackageCatalog('profile:perf', readProfile, {
            fingerprint: v => v.sha256,
            verifyFingerprint: async () => entry.sha256,
          });
          expect(first).toBe(entry);
          expect(second).toBe(entry);

          await preparedPackageCatalog('map:perf', readMap, {
            fingerprint: () => 'map-fp',
            verifyFingerprint: async () => 'map-fp',
          });
          await preparedPackageCatalog('map:perf', readMap, {
            fingerprint: () => 'map-fp',
            verifyFingerprint: async () => 'map-fp',
          });
        });

        expect(readProfile).toHaveBeenCalledTimes(1);
        expect(readMap).toHaveBeenCalledTimes(1);
        expect(stringifySpy).not.toHaveBeenCalled();
      } finally {
        stringifySpy.mockRestore();
      }
    });

    it('enforces exact single-byte MAX_ENTRY_BYTES parity across unicode, escapes, Maps, toJSON, omitted values, and boxed primitives', async () => {
      const selfReturningToJson = { a: 1, toJSON() { return this; } };
      const mapToJson = { toJSON: () => new Map([['m', 'ä']]) };
      const keyAwareToJson = { toJSON(k: string) { return `key:${k}`; } };
      const complexPayload = {
        ascii: 'hello',
        escapes: 'quote"slash\\bs\bff\fnl\ncr\rtab\tvt\x0bnul\x00del\x7f',
        utf8: 'äöüß漢字😀🚀𝄞𠀀',
        loneSurrogates: '\ud800\udbff\udc00\udfff\ud83d\ud83d\ude00',
        nums: [0, -0, 1, -42, 999_999_999, 1_000_000_000, 3.14159, 1e22, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
        bools: [true, false, null],
        omittedObj: { a: undefined, b: () => 1, c: Symbol('s'), keep: 1 },
        omittedArr: [undefined, () => 1, Symbol('s')],
        emptyMap: new Map(),
        filledMap: new Map<unknown, unknown>([
          ['k1', 'v1'],
          [undefined, () => 1],
          ['nested', new Map([['inner', 'ä']])],
        ]),
        date: new Date('2026-01-01T00:00:00.000Z'),
        selfToJson: selfReturningToJson,
        mapToJson,
        keyAware: keyAwareToJson,
        keyAwareArr: [keyAwareToJson],
        omittedToJson: { toJSON: () => undefined },
        boxedNum: new Number(42),
        boxedStr: new String('ä"\\'),
        boxedBool: new Boolean(false),
      };

      const key = 'edge-key-äöü';
      const keyBytes = Buffer.byteLength(key);
      const basePayload = { pad: '', payload: complexPayload };
      const baseBytes = referenceEncodedBytes(basePayload)!;
      const exactPadLen = MAX_ENTRY_BYTES - keyBytes - baseBytes;
      expect(exactPadLen).toBeGreaterThan(0);

      const exactFit = { pad: 'x'.repeat(exactPadLen), payload: complexPayload };
      expect(referenceEncodedBytes(exactFit)! + keyBytes).toBe(MAX_ENTRY_BYTES);

      const oneByteOver = { pad: 'x'.repeat(exactPadLen + 1), payload: complexPayload };
      expect(referenceEncodedBytes(oneByteOver)! + keyBytes).toBe(MAX_ENTRY_BYTES + 1);

      // Exact MAX_ENTRY_BYTES MUST be admitted and cached (read called once).
      const readExact = vi.fn(async () => exactFit);
      await withPackageCatalogPreparation(async () => {
        await preparedPackageCatalog(key, readExact, {
          fingerprint: () => 'fp-exact',
          verifyFingerprint: async () => 'fp-exact',
        });
        await preparedPackageCatalog(key, readExact, {
          fingerprint: () => 'fp-exact',
          verifyFingerprint: async () => 'fp-exact',
        });
      });
      expect(readExact).toHaveBeenCalledTimes(1);

      // MAX_ENTRY_BYTES + 1 MUST NOT be cached (read called twice).
      const readOver = vi.fn(async () => oneByteOver);
      await withPackageCatalogPreparation(async () => {
        await preparedPackageCatalog(key, readOver, {
          fingerprint: () => 'fp-over',
          verifyFingerprint: async () => 'fp-over',
        });
        await preparedPackageCatalog(key, readOver, {
          fingerprint: () => 'fp-over',
          verifyFingerprint: async () => 'fp-over',
        });
      });
      expect(readOver).toHaveBeenCalledTimes(2);
    });

    it('rejects caching circular structures, BigInts, throwing getters/toJSON, and omitted roots when fingerprinted', async () => {
      const cyclicObj: Record<string, unknown> = {};
      cyclicObj.self = cyclicObj;

      const cyclicArr: unknown[] = [];
      cyclicArr.push(cyclicArr);

      const cyclicMap = new Map<unknown, unknown>();
      cyclicMap.set('self', cyclicMap);

      const throwingGetter = {
        get boom() {
          throw new Error('getter failed');
        },
      };
      const throwingToJson = {
        toJSON() {
          throw new Error('toJSON failed');
        },
      };

      const uncacheableCases: unknown[] = [
        cyclicObj,
        cyclicArr,
        cyclicMap,
        123n,
        { big: 123n },
        Object(123n),
        new Map<unknown, unknown>([[123n, 'x']]),
        () => 'fn',
        Symbol('sym'),
        { toJSON: () => undefined },
        throwingGetter,
        throwingToJson,
      ];

      for (let i = 0; i < uncacheableCases.length; i++) {
        const sample = uncacheableCases[i];
        const read = vi.fn(async () => sample);
        await withPackageCatalogPreparation(async () => {
          const a = await preparedPackageCatalog(`bad:${i}`, read, {
            admit: () => true,
            fingerprint: () => `fp-${i}`,
            verifyFingerprint: async () => `fp-${i}`,
          });
          const b = await preparedPackageCatalog(`bad:${i}`, read, {
            admit: () => true,
            fingerprint: () => `fp-${i}`,
            verifyFingerprint: async () => `fp-${i}`,
          });
          expect(a).toBe(sample);
          expect(b).toBe(sample);
        });
        // Because sample is unserializable, it is never stored in preparation.entries.
        expect(read).toHaveBeenCalledTimes(2);
      }
    });

    it('enforces the 32 MiB total MAX_BYTES budget across fingerprinted entries', async () => {
      const chunkPayload = { data: 'a'.repeat(2_000_000) }; // ~2,000,011 bytes (~1.91 MiB each; 16 fit in 32 MiB, 17th exceeds 32 MiB)
      const reads: Array<ReturnType<typeof vi.fn>> = [];
      await withPackageCatalogPreparation(async () => {
        for (let i = 0; i < 17; i++) {
          const read = vi.fn(async () => chunkPayload);
          reads.push(read);
          await preparedPackageCatalog(`chunk:${i}`, read, {
            fingerprint: () => `fp-${i}`,
            verifyFingerprint: async () => `fp-${i}`,
          });
          await preparedPackageCatalog(`chunk:${i}`, read, {
            fingerprint: () => `fp-${i}`,
            verifyFingerprint: async () => `fp-${i}`,
          });
        }
      });
      for (let i = 0; i < 16; i++) expect(reads[i]).toHaveBeenCalledTimes(1);
      expect(reads[16]).toHaveBeenCalledTimes(2);
    });

    it('never stale-caches mutable children, Proxies, getters, or Maps inside frozen wrappers', async () => {
      const key = 'mutable-in-frozen';
      const mutableChild = { pad: 'a' };
      const shallowFrozen = Object.freeze({ child: mutableChild });

      // First run fits comfortably -> cached (read called once).
      const readSmall = vi.fn(async () => shallowFrozen);
      await withPackageCatalogPreparation(async () => {
        await preparedPackageCatalog(key, readSmall, {
          fingerprint: () => 'fp-1',
          verifyFingerprint: async () => 'fp-1',
        });
        await preparedPackageCatalog(key, readSmall, {
          fingerprint: () => 'fp-1',
          verifyFingerprint: async () => 'fp-1',
        });
      });
      expect(readSmall).toHaveBeenCalledTimes(1);

      // Mutate child to exceed MAX_ENTRY_BYTES -> must NOT be cached in next preparation.
      mutableChild.pad = 'x'.repeat(MAX_ENTRY_BYTES);
      const readLarge = vi.fn(async () => shallowFrozen);
      await withPackageCatalogPreparation(async () => {
        await preparedPackageCatalog(key, readLarge, {
          fingerprint: () => 'fp-2',
          verifyFingerprint: async () => 'fp-2',
        });
        await preparedPackageCatalog(key, readLarge, {
          fingerprint: () => 'fp-2',
          verifyFingerprint: async () => 'fp-2',
        });
      });
      expect(readLarge).toHaveBeenCalledTimes(2);

      // Frozen Proxy whose trap grows past MAX_ENTRY_BYTES must also reflect new size.
      let proxyStr = 'small';
      const proxy = new Proxy(Object.freeze({ get data() { return undefined; } }), {
        get(_target, prop) {
          return prop === 'data' ? proxyStr : undefined;
        },
      });
      expect(Object.isFrozen(proxy)).toBe(true);
      const readProxy1 = vi.fn(async () => proxy);
      await withPackageCatalogPreparation(async () => {
        await preparedPackageCatalog('proxy-key', readProxy1, {
          fingerprint: () => 'p-1',
          verifyFingerprint: async () => 'p-1',
        });
        await preparedPackageCatalog('proxy-key', readProxy1, {
          fingerprint: () => 'p-1',
          verifyFingerprint: async () => 'p-1',
        });
      });
      expect(readProxy1).toHaveBeenCalledTimes(1);

      proxyStr = 'y'.repeat(MAX_ENTRY_BYTES);
      const readProxy2 = vi.fn(async () => proxy);
      await withPackageCatalogPreparation(async () => {
        await preparedPackageCatalog('proxy-key', readProxy2, {
          fingerprint: () => 'p-2',
          verifyFingerprint: async () => 'p-2',
        });
        await preparedPackageCatalog('proxy-key', readProxy2, {
          fingerprint: () => 'p-2',
          verifyFingerprint: async () => 'p-2',
        });
      });
      expect(readProxy2).toHaveBeenCalledTimes(2);
    });
  });
});

describe("prepared-profile-definitions", () => {
  const profile = (): StructureDefinition => ({ resourceType: 'StructureDefinition', url: 'https://example.test/Identifier',
    version: '1', type: 'Identifier', snapshot: { element: [
      { id: 'Identifier', path: 'Identifier', type: [{ code: 'Identifier', profile: ['https://example.test/Child'] }] },
      { id: 'Identifier.system', path: 'Identifier.system', min: 1, max: '1' },
    ] } });

  describe('owned profile definitions', () => {
    it('owns exact copies and leaves caller metadata mutable', () => {
      const input = profile();
      input.snapshot!.element[0].constraint = [{ key: 'pd-1', severity: 'error', human: 'contact', expression: 'telecom or endpoint' }];
      const definitions = new PreparedProfileDefinitions();
      const prepared = definitions.prepare(input);
      expect(prepared).not.toBe(input);
      expect(prepared.snapshot!.element[0].constraint![0].expression).toBe('telecom or endpoint');
      expect(input.snapshot!.element[0].constraint![0].expression).toBe('telecom or endpoint');
      expect(definitions.prepare(input)).toBe(prepared);
      expect(definitions.owns(prepared)).toBe(true);
      input.snapshot!.element[1].min = 2;
      expect(prepared.snapshot!.element[1].min).toBe(1);
      expect(definitions.prepare(input).snapshot!.element[1].min).toBe(2);
    });

    it('isolates reference origins between file lookups while sharing immutable content', () => {
      const template = prepareFileProfileDefinition(profile());
      const first = copyPreparedProfileDefinition(template);
      const second = copyPreparedProfileDefinition(template);
      expect(first.snapshot!.element[1]).toBe(second.snapshot!.element[1]);
      expect(first.snapshot!.element[0].type![0]).not.toBe(second.snapshot!.element[0].type![0]);
      const before = preparedProfileDefinitionKey(first);
      recordProfilePackageProvenance(first, 'example.ig#1', '/packages/example.ig#1/package');
      recordElementTypeProfileSource(first.snapshot!.element[0].type![0], first);
      expect(preparedProfileDefinitionKey(first)).not.toBe(before);
      expect(preparedProfileDefinitionKey(second)).toBe(before);
      expect(elementTypeProfileSource(second.snapshot!.element[0].type![0])).toBeUndefined();
      first.version = '2';
      expect(preparedProfileDefinitionKey(first)).toBeUndefined();
      Object.freeze(first);
      expect(preparedProfileDefinitionKey(first)).toBeUndefined();
      expect(second.version).toBe('1');
    });

    it('retains issued provenance and detaches the referencing source', () => {
      const input = profile();
      const source = { url: 'https://example.test/Parent', version: '1' };
      recordProfilePackageProvenance(input, 'example.ig#1', '/packages/example.ig#1/package');
      recordProfilePackageProvenance(source, 'example.parent#2', '/packages/example.parent#2/package');
      recordElementTypeProfileSource(input.snapshot!.element[0].type![0], source);
      const prepared = new PreparedProfileDefinitions().prepare(input);
      expect(lookupProfilePackageProvenance(prepared)).toEqual({ name: 'example.ig', version: '1' });
      const copiedSource = elementTypeProfileSource(prepared.snapshot!.element[0].type![0]);
      expect(copiedSource).not.toBe(source);
      source.version = 'changed';
      expect(copiedSource?.version).toBe('1');
      expect(lookupProfilePackageProvenance(copiedSource!)).toEqual({ name: 'example.parent', version: '2' });
    });

    it('declines unsupported inputs without invoking accessors', () => {
      const input = profile();
      const get = vi.fn(() => 2);
      Object.defineProperty(input.snapshot!.element[1], 'min', { get, enumerable: true });
      const definitions = new PreparedProfileDefinitions();
      expect(definitions.prepare(input)).toBe(input);
      expect(get).not.toHaveBeenCalled();
      const proxy = new Proxy(profile(), { get: () => { throw new Error('not inspected'); } });
      expect(definitions.prepare(proxy)).toBe(proxy);
      const oversized = { ...profile(), description: 'x'.repeat(2 * 1024 * 1024 + 1) };
      expect(definitions.prepare(oversized)).toBe(oversized);
    });

    it('leaves lexical number metadata on its original path', () => {
      const input = profile();
      recordNumberSource(input.snapshot!.element[1], 'min', '1.0', 1);
      expect(new PreparedProfileDefinitions().prepare(input)).toBe(input);
    });

    it('applies loader corrections at the original phase without mutating prepared input', () => {
      const input = profile();
      input.snapshot!.element[0].constraint = [{ key: 'pd-1', severity: 'error', human: 'contact', expression: 'telecom or endpoint' }];
      const prepared = new PreparedProfileDefinitions().prepare(input);
      expect(prepared.snapshot!.element[0].constraint![0].expression).toBe('telecom or endpoint');
      const sanitized = sanitizeProfile(prepared);
      expect(sanitized.snapshot!.element[0].constraint![0].expression).toBe('telecom.exists() or endpoint.exists()');
      expect(prepared.snapshot!.element[0].constraint![0].expression).toBe('telecom or endpoint');
      expect(sanitizeProfile(sanitized)).toBe(sanitized);
      expect(preparedProfileDefinitionKey(sanitized)).toBeDefined();
    });

    it('keeps selection leases separate from interning immutable bodies', () => {
      const definitions = new PreparedProfileDefinitions();
      const prepared = definitions.prepare(profile());
      const basis = {};
      const leased = leasePreparedProfileDefinition(prepared, basis) as StructureDefinition;
      expect(preparedProfileBasis(leased)).toBe(basis);
      expect(preparedProfileBasis(prepared)).toBeUndefined();
      definitions.clear();
      expect(definitions.prepare(profile())).not.toBe(prepared);
    });

    it('seals prepared definitions without deep cloning and enforces deep-freeze immutability', () => {
      const template = prepareFileProfileDefinition(profile());
      expect(sealPreparedProfileDefinition(template)).toBe(template);

      const copied = copyPreparedProfileDefinition(template);
      expect(Object.isFrozen(copied)).toBe(false);
      const sealed = sealPreparedProfileDefinition(copied);
      expect(Object.isFrozen(sealed)).toBe(true);
      expect(Object.isFrozen(sealed.snapshot)).toBe(true);
      expect(Object.isFrozen(sealed.snapshot!.element)).toBe(true);
      expect(Object.isFrozen(sealed.snapshot!.element[1])).toBe(true);
      expect(sealed.snapshot!.element[1]).toBe(template.snapshot!.element[1]);
      expect(() => {
        (sealed.snapshot!.element[1] as { min?: number }).min = 99;
      }).toThrow(TypeError);

      const noTypeRefs: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'https://example.test/Plain',
        version: '1',
        type: 'Patient',
        snapshot: { element: [{ id: 'Patient', path: 'Patient', min: 0, max: '*' }] },
      };
      const plainTemplate = prepareFileProfileDefinition(noTypeRefs);
      const plainCopy = copyPreparedProfileDefinition(plainTemplate);
      expect(plainCopy).not.toBe(plainTemplate);
      expect(plainCopy.snapshot).toBe(plainTemplate.snapshot);
      expect(Object.isFrozen(plainCopy.snapshot!.element[0])).toBe(true);
    });

    it('produces identical canonical hashes across frozen, unfrozen, new-Array, and decoded forms', () => {
      const unfrozen = profile();
      const frozen = structuredClone(unfrozen);
      Object.freeze(frozen.snapshot!.element[0].type);
      Object.freeze(frozen.snapshot!.element);
      Object.freeze(frozen);

      const allocated = profile();
      const allocatedTypes = new Array<{ code: string; profile: string[] }>(1);
      allocatedTypes[0] = { code: 'Identifier', profile: ['https://example.test/Child'] };
      allocated.snapshot!.element[0].type = allocatedTypes;

      const hashUnfrozen = definitionContentHash(unfrozen);
      expect(hashUnfrozen).toBeDefined();
      expect(definitionContentHash(frozen)).toBe(hashUnfrozen);
      expect(definitionContentHash(allocated)).toBe(hashUnfrozen);

      const decoded = prepareFileProfileDefinition(profile());
      expect(preparedProfileDefinitionKey(decoded)).toBe(profileDefinitionMetadataKey(profile()));
    });
  });
});

describe("profile-loader-utils", () => {
  // ============================================================================
  // Helpers
  // ============================================================================

  function makeSD(overrides: Partial<StructureDefinition> = {}): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      id: 'test-sd',
      url: 'http://example.org/StructureDefinition/TestProfile',
      name: 'TestProfile',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
      derivation: 'constraint',
      snapshot: { element: [{ id: 'Patient', path: 'Patient' }] },
      ...overrides,
    } as unknown as StructureDefinition;
  }

  function makeMocks() {
    const sdLoader = {
      loadProfile: vi.fn<[string, string], Promise<StructureDefinition | null>>(),
    };
    const profileCache = {
      get: vi.fn<[string], StructureDefinition | null>(),
      set: vi.fn<[string, StructureDefinition], void>(),
      delete: vi.fn(),
    };
    const snapshotGenerator = {
      generateSnapshot: vi.fn<[StructureDefinition], Promise<StructureDefinition['snapshot']['element'] | null>>(),
    };
    const fhirClient = {
      searchResources: vi.fn<[string, Record<string, string>, number?, Record<string, unknown>?], Promise<{ entry?: Array<{ resource: StructureDefinition }> }>>(),
    };
    return { sdLoader, profileCache, snapshotGenerator, fhirClient };
  }

  const PROFILE_URL = 'http://example.org/StructureDefinition/TestProfile';
  const FHIR_VERSION = 'R4' as const;
  const CACHE_KEY = `${PROFILE_URL}:${FHIR_VERSION}:snapshot`;

  // ============================================================================
  // loadProfileWithSnapshot
  // ============================================================================

  describe('loadProfileWithSnapshot', () => {
    let mocks: ReturnType<typeof makeMocks>;

    beforeEach(() => {
      mocks = makeMocks();
    });

    it('selects the current source definition before accepting a cached snapshot', async () => {
      const sd = makeSD();
      mocks.profileCache.get.mockReturnValue(sd);
      mocks.sdLoader.loadProfile.mockResolvedValue(sd);

      const result = await loadProfileWithSnapshot(
        mocks.sdLoader as any,
        mocks.profileCache as any,
        mocks.snapshotGenerator as any,
        PROFILE_URL,
        FHIR_VERSION,
      );

      expect(result).toBe(sd);
      expect(mocks.sdLoader.loadProfile).toHaveBeenCalledWith(PROFILE_URL, FHIR_VERSION);
      expect(mocks.fhirClient.searchResources).not.toHaveBeenCalled();
    });

    it('falls through to loader (L3) on cache miss with no client', async () => {
      const sd = makeSD();
      mocks.profileCache.get.mockReturnValue(null);
      mocks.sdLoader.loadProfile.mockResolvedValue(sd);

      const result = await loadProfileWithSnapshot(
        mocks.sdLoader as any,
        mocks.profileCache as any,
        mocks.snapshotGenerator as any,
        PROFILE_URL,
        FHIR_VERSION,
      );

      expect(result).toBe(sd);
      expect(mocks.sdLoader.loadProfile).toHaveBeenCalledWith(PROFILE_URL, FHIR_VERSION);
      // Profile already has a snapshot — no snapshot generation needed
      expect(mocks.snapshotGenerator.generateSnapshot).not.toHaveBeenCalled();
    });

    it('ignores FHIR client as a profile source and uses loader', async () => {
      const clientSd = makeSD({ id: 'from-client' });
      const loaderSd = makeSD({ id: 'from-loader' });
      mocks.profileCache.get.mockReturnValue(null);
      mocks.fhirClient.searchResources.mockResolvedValue({
        entry: [{ resource: clientSd }],
      });
      mocks.sdLoader.loadProfile.mockResolvedValue(loaderSd);

      const result = await loadProfileWithSnapshot(
        mocks.sdLoader as any,
        mocks.profileCache as any,
        mocks.snapshotGenerator as any,
        PROFILE_URL,
        FHIR_VERSION,
        mocks.fhirClient as any,
      );

      expect(result).toBe(loaderSd);
      expect(mocks.fhirClient.searchResources).not.toHaveBeenCalled();
      expect(mocks.sdLoader.loadProfile).toHaveBeenCalledWith(PROFILE_URL, FHIR_VERSION);
    });

    it('does not load core FHIR StructureDefinitions from the target server', async () => {
      const coreUrl = 'http://hl7.org/fhir/StructureDefinition/Encounter';
      const loaderSd = makeSD({ id: 'r4-encounter', url: coreUrl, type: 'Encounter', fhirVersion: '4.0.1' } as any);
      mocks.profileCache.get.mockReturnValue(null);
      mocks.fhirClient.searchResources.mockResolvedValue({
        entry: [{ resource: makeSD({ id: 'r5-encounter-from-server', url: coreUrl, type: 'Encounter', fhirVersion: '5.0.0' } as any) }],
      });
      mocks.sdLoader.loadProfile.mockResolvedValue(loaderSd);

      const result = await loadProfileWithSnapshot(
        mocks.sdLoader as any,
        mocks.profileCache as any,
        mocks.snapshotGenerator as any,
        coreUrl,
        FHIR_VERSION,
        mocks.fhirClient as any,
      );

      expect(result).toBe(loaderSd);
      expect(mocks.fhirClient.searchResources).not.toHaveBeenCalled();
      expect(mocks.sdLoader.loadProfile).toHaveBeenCalledWith(coreUrl, FHIR_VERSION);
    });

    it('ignores FHIR client profiles from the wrong FHIR version', async () => {
      const r5ClientSd = makeSD({ id: 'from-client-r5', fhirVersion: '5.0.0' } as any);
      const r4LoaderSd = makeSD({ id: 'from-loader-r4', fhirVersion: '4.0.1' } as any);
      mocks.profileCache.get.mockReturnValue(null);
      mocks.fhirClient.searchResources.mockResolvedValue({
        entry: [{ resource: r5ClientSd }],
      });
      mocks.sdLoader.loadProfile.mockResolvedValue(r4LoaderSd);

      const result = await loadProfileWithSnapshot(
        mocks.sdLoader as any,
        mocks.profileCache as any,
        mocks.snapshotGenerator as any,
        PROFILE_URL,
        FHIR_VERSION,
        mocks.fhirClient as any,
      );

      expect(result).toBe(r4LoaderSd);
      expect(mocks.sdLoader.loadProfile).toHaveBeenCalledWith(PROFILE_URL, FHIR_VERSION);
    });

    it('falls back to loader when FHIR client returns empty bundle', async () => {
      const loaderSd = makeSD({ id: 'from-loader' });
      mocks.profileCache.get.mockReturnValue(null);
      mocks.fhirClient.searchResources.mockResolvedValue({ entry: [] });
      mocks.sdLoader.loadProfile.mockResolvedValue(loaderSd);

      const result = await loadProfileWithSnapshot(
        mocks.sdLoader as any,
        mocks.profileCache as any,
        mocks.snapshotGenerator as any,
        PROFILE_URL,
        FHIR_VERSION,
        mocks.fhirClient as any,
      );

      expect(result).toBe(loaderSd);
      expect(mocks.sdLoader.loadProfile).toHaveBeenCalled();
    });

    it('falls back to loader when FHIR client throws', async () => {
      const loaderSd = makeSD({ id: 'from-loader' });
      mocks.profileCache.get.mockReturnValue(null);
      mocks.fhirClient.searchResources.mockRejectedValue(new Error('Network error'));
      mocks.sdLoader.loadProfile.mockResolvedValue(loaderSd);

      const result = await loadProfileWithSnapshot(
        mocks.sdLoader as any,
        mocks.profileCache as any,
        mocks.snapshotGenerator as any,
        PROFILE_URL,
        FHIR_VERSION,
        mocks.fhirClient as any,
      );

      expect(result).toBe(loaderSd);
    });

    it('returns null when all sources fail', async () => {
      mocks.profileCache.get.mockReturnValue(null);
      mocks.sdLoader.loadProfile.mockResolvedValue(null);

      const result = await loadProfileWithSnapshot(
        mocks.sdLoader as any,
        mocks.profileCache as any,
        mocks.snapshotGenerator as any,
        PROFILE_URL,
        FHIR_VERSION,
      );

      expect(result).toBeNull();
    });

    it('generates snapshot when profile only has differential', async () => {
      const sdWithDiff = makeSD({
        snapshot: undefined,
        differential: { element: [{ id: 'Patient', path: 'Patient' }] },
      } as any);
      const generatedElements = [{ id: 'Patient', path: 'Patient' }];

      mocks.profileCache.get.mockReturnValue(null);
      mocks.sdLoader.loadProfile.mockResolvedValue(sdWithDiff);
      mocks.snapshotGenerator.generateSnapshot.mockResolvedValue(generatedElements as any);

      const result = await loadProfileWithSnapshot(
        mocks.sdLoader as any,
        mocks.profileCache as any,
        mocks.snapshotGenerator as any,
        PROFILE_URL,
        FHIR_VERSION,
      );

      expect(result).not.toBeNull();
      expect(result!.snapshot).toEqual({ element: generatedElements });
      expect(mocks.profileCache.set).toHaveBeenCalledWith(CACHE_KEY, result);
    });

    it('caches profiles that already have snapshots', async () => {
      const sd = makeSD();
      mocks.profileCache.get.mockReturnValue(null);
      mocks.sdLoader.loadProfile.mockResolvedValue(sd);

      await loadProfileWithSnapshot(
        mocks.sdLoader as any,
        mocks.profileCache as any,
        mocks.snapshotGenerator as any,
        PROFILE_URL,
        FHIR_VERSION,
      );

      expect(mocks.profileCache.set).toHaveBeenCalledWith(CACHE_KEY, sd);
    });
  });

  // ============================================================================
  // loadProfileForValidation
  // ============================================================================

  describe('loadProfileForValidation', () => {
    let mocks: ReturnType<typeof makeMocks>;

    beforeEach(() => {
      mocks = makeMocks();
      setProfileSource({});
    });

    afterEach(() => setProfileSource({}));

    it('selects the current source definition with a warm snapshot cache', async () => {
      const sd = makeSD();
      mocks.profileCache.get.mockReturnValue(sd);
      mocks.sdLoader.loadProfile.mockResolvedValue(sd);

      const result = await loadProfileForValidation(
        mocks.sdLoader as any,
        mocks.snapshotGenerator as any,
        PROFILE_URL,
        FHIR_VERSION,
        mocks.profileCache as any,
      );

      expect(result).toBe(sd);
      expect(mocks.sdLoader.loadProfile).toHaveBeenCalledWith(PROFILE_URL, FHIR_VERSION);
    });

    it('works without a profile cache', async () => {
      const sd = makeSD();
      mocks.sdLoader.loadProfile.mockResolvedValue(sd);

      const result = await loadProfileForValidation(
        mocks.sdLoader as any,
        mocks.snapshotGenerator as any,
        PROFILE_URL,
        FHIR_VERSION,
        // no profileCache
      );

      expect(result).toBe(sd);
    });

    it('returns null when profile not found anywhere', async () => {
      mocks.sdLoader.loadProfile.mockResolvedValue(null);

      const result = await loadProfileForValidation(
        mocks.sdLoader as any,
        mocks.snapshotGenerator as any,
        PROFILE_URL,
        FHIR_VERSION,
      );

      expect(result).toBeNull();
    });

    it('resolves an explicitly supplied tenant scope through its scoped host source', async () => {
      const profile = makeSD({ fhirVersion: '4.0.1' } as any);
      const resolveProfile = vi.fn().mockResolvedValue(profile);
      setProfileSource({ resolveProfile });
      mocks.sdLoader.loadProfile.mockResolvedValue(null);

      const result = await loadProfileForValidation(
        mocks.sdLoader as any,
        mocks.snapshotGenerator as any,
        PROFILE_URL,
        FHIR_VERSION,
        mocks.profileCache as any,
        undefined,
        { organizationId: 17, serverId: 23, fhirVersion: FHIR_VERSION },
        { profileSources: { simplifier: false, packageRegistry: true } } as any,
      );

      expect(result).toBe(profile);
      expect(resolveProfile).toHaveBeenCalledWith(
        PROFILE_URL,
        undefined,
        { profileSources: { simplifier: false, packageRegistry: true } },
        { organizationId: 17, serverId: 23, fhirVersion: FHIR_VERSION },
      );
    });

    it('rejects a tenant fallback profile from another FHIR release', async () => {
      setProfileSource({
        resolveProfile: vi.fn().mockResolvedValue(
          makeSD({ fhirVersion: '5.0.0' } as any),
        ),
      });
      mocks.sdLoader.loadProfile.mockResolvedValue(null);

      const result = await loadProfileForValidation(
        mocks.sdLoader as any,
        mocks.snapshotGenerator as any,
        PROFILE_URL,
        FHIR_VERSION,
        undefined,
        undefined,
        { organizationId: 17, serverId: 23, fhirVersion: FHIR_VERSION },
      );

      expect(result).toBeNull();
    });

    it('generates snapshot for differential-only profile and returns null on failure', async () => {
      const sdWithDiff = makeSD({
        snapshot: undefined,
        differential: { element: [{ id: 'Patient', path: 'Patient' }] },
      } as any);

      mocks.sdLoader.loadProfile.mockResolvedValue(sdWithDiff);
      // Snapshot generation returns empty array → failure path
      mocks.snapshotGenerator.generateSnapshot.mockResolvedValue([] as any);

      const result = await loadProfileForValidation(
        mocks.sdLoader as any,
        mocks.snapshotGenerator as any,
        PROFILE_URL,
        FHIR_VERSION,
      );

      expect(result).toBeNull();
    });

    it('materializes a snapshot without mutating a frozen profile cache entry', async () => {
      const frozenDifferential = Object.freeze(makeSD({
        snapshot: undefined,
        differential: { element: [{ id: 'Patient', path: 'Patient' }] },
      } as any));
      const generatedElements = [
        { id: 'Patient', path: 'Patient' },
        { id: 'Patient.identifier', path: 'Patient.identifier' },
      ];
      mocks.sdLoader.loadProfile.mockResolvedValue(frozenDifferential);
      mocks.snapshotGenerator.generateSnapshot.mockResolvedValue(generatedElements as any);

      const result = await loadProfileForValidation(
        mocks.sdLoader as any,
        mocks.snapshotGenerator as any,
        PROFILE_URL,
        FHIR_VERSION,
        mocks.profileCache as any,
      );

      expect(result).not.toBe(frozenDifferential);
      expect(result?.snapshot?.element).toEqual(generatedElements);
      expect(frozenDifferential.snapshot).toBeUndefined();
      expect(mocks.profileCache.set).toHaveBeenCalledWith(CACHE_KEY, result);
    });

    it('ignores FHIR client as a profile source during validation loading', async () => {
      const clientSd = makeSD({ id: 'from-client' });
      const loaderSd = makeSD({ id: 'from-loader' });
      mocks.fhirClient.searchResources.mockResolvedValue({
        entry: [{ resource: clientSd }],
      });
      mocks.sdLoader.loadProfile.mockResolvedValue(loaderSd);

      const result = await loadProfileForValidation(
        mocks.sdLoader as any,
        mocks.snapshotGenerator as any,
        PROFILE_URL,
        FHIR_VERSION,
        undefined,
        mocks.fhirClient as any,
      );

      expect(result).toBe(loaderSd);
      expect(mocks.fhirClient.searchResources).not.toHaveBeenCalled();
      expect(mocks.sdLoader.loadProfile).toHaveBeenCalledWith(PROFILE_URL, FHIR_VERSION);
    });

    it('falls back to loader when FHIR client returns wrong FHIR version', async () => {
      const r5ClientSd = makeSD({ id: 'from-client-r5', fhirVersion: '5.0.0' } as any);
      const r4LoaderSd = makeSD({ id: 'from-loader-r4', fhirVersion: '4.0.1' } as any);
      mocks.fhirClient.searchResources.mockResolvedValue({
        entry: [{ resource: r5ClientSd }],
      });
      mocks.sdLoader.loadProfile.mockResolvedValue(r4LoaderSd);

      const result = await loadProfileForValidation(
        mocks.sdLoader as any,
        mocks.snapshotGenerator as any,
        PROFILE_URL,
        FHIR_VERSION,
        undefined,
        mocks.fhirClient as any,
      );

      expect(result).toBe(r4LoaderSd);
      expect(mocks.sdLoader.loadProfile).toHaveBeenCalledWith(PROFILE_URL, FHIR_VERSION);
    });
  });
});

describe("profile-reference-package-index-cache", () => {
  const roots: string[] = [];
  const firstUrl = 'https://index-cache.test/StructureDefinition/First';
  const secondUrl = 'https://index-cache.test/StructureDefinition/Second';

  function definition(url: string, min = 1, version = '1.0.0'): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url,
      version,
      fhirVersion: '4.0.1',
      name: 'IndexCachePatient',
      type: 'Patient',
      kind: 'resource',
      status: 'active',
      abstract: false,
      snapshot: {
        element: [
          { id: 'Patient', path: 'Patient', min: 0, max: '*' },
          { id: 'Patient.active', path: 'Patient.active', min, max: '1', type: [{ code: 'boolean' }] },
        ],
      },
    };
  }

  function activeMin(profile: StructureDefinition): number | undefined {
    return profile.snapshot?.element.find(element => element.path === 'Patient.active')?.min;
  }

  async function createTempRoot(): Promise<string> {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'records-pkg-index-cache-')));
    roots.push(root);
    return root;
  }

  async function createPackageDir(
    root: string,
    name: string,
    entries: Array<{ resourceType: string; url?: string; version?: string; filename?: string }> | null,
    profiles: Array<{ filename: string; sd: StructureDefinition }> = [],
  ): Promise<string> {
    const folder = join(root, name, 'package');
    await fs.mkdir(folder, { recursive: true });
    for (const profile of profiles) {
      await fs.writeFile(join(folder, profile.filename), JSON.stringify(profile.sd));
    }
    if (entries !== null) {
      await fs.writeFile(join(folder, '.index.json'), JSON.stringify({ 'index-version': 2, files: entries }));
    }
    return folder;
  }

  function observeIndexOpens(targetIndexPath?: string): { count: () => number; paths: string[] } {
    const paths: string[] = [];
    const origOpen = fs.open.bind(fs);
    const expected = targetIndexPath ? resolve(targetIndexPath) : undefined;
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const file = resolve(String(args[0]));
      if (expected ? file === expected : file.endsWith(`${join('', '.index.json')}`)) {
        paths.push(file);
      }
      return origOpen(...args);
    });
    return { count: () => paths.length, paths };
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    setProfileReferencePackageIndexCacheMaxEntriesForTesting();
    clearProfileReferencePackageIndexCache();
    clearProfileReferenceFallbackCatalog();
    await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
  });

  describe('profile-reference-package-inventory .index.json cache and canonical index', () => {
    it('serves repeated lookups with zero repeated .index.json file opens and reloads after cache clear', async () => {
      const root = await createTempRoot();
      const folder = await createPackageDir(
        root,
        'example.cached#1.0.0',
        [
          { resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-first.json' },
          { resourceType: 'StructureDefinition', url: secondUrl, version: '1.0.0', filename: 'SD-second.json' },
        ],
        [
          { filename: 'SD-first.json', sd: definition(firstUrl, 0) },
          { filename: 'SD-second.json', sd: definition(secondUrl, 1) },
        ],
      );

      const opens = observeIndexOpens(join(folder, '.index.json'));

      const first = await readPackageReference(folder, firstUrl, 'R4', undefined, false);
      expect(first.status).toBe('found');
      if (first.status === 'found') expect(activeMin(first.profile)).toBe(0);
      expect(opens.count()).toBe(1);

      // Repeated direct calls and separate per-resource inventory snapshots reuse the cached index.
      const second = await readPackageReference(folder, secondUrl, 'R4', undefined, false);
      expect(second.status).toBe('found');
      if (second.status === 'found') expect(activeMin(second.profile)).toBe(1);

      for (let i = 0; i < 5; i++) {
        const snapResult = await withProfileReferenceInventorySnapshot(() =>
          readPackageReference(folder, i % 2 === 0 ? firstUrl : secondUrl, 'R4', undefined, false),
        );
        expect(snapResult.status).toBe('found');
      }
      expect(opens.count()).toBe(1);

      clearProfileReferencePackageIndexCache();
      const afterClear = await readPackageReference(folder, firstUrl, 'R4', undefined, false);
      expect(afterClear.status).toBe('found');
      expect(opens.count()).toBe(2);
    });

    it('uses O(1) canonical URL map lookup without linear Array.prototype.filter scans and preserves multi-version selection', async () => {
      const root = await createTempRoot();
      const entries: Array<{ resourceType: string; url?: string; version?: string; filename?: string }> = [];
      for (let i = 0; i < 1500; i++) {
        entries.push({
          resourceType: i % 2 === 0 ? 'StructureDefinition' : 'ValueSet',
          url: `https://index-cache.test/Resource/Filler-${i}`,
          version: '1.0.0',
          filename: `Filler-${i}.json`,
        });
      }
      // Add two versions of the same canonical URL + a prototype-named URL + an entry missing filename.
      entries.push(
        { resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-v1.json' },
        { resourceType: 'StructureDefinition', url: firstUrl, version: '2.0.0', filename: 'SD-v2.json' },
        { resourceType: 'StructureDefinition', url: 'https://index-cache.test/NoFile', version: '1.0.0' },
        { resourceType: 'ValueSet', url: firstUrl, version: '9.0.0', filename: 'VS-ignored.json' },
      );

      const folder = await createPackageDir(root, 'example.large#1.0.0', entries, [
        { filename: 'SD-v1.json', sd: definition(firstUrl, 0, '1.0.0') },
        { filename: 'SD-v2.json', sd: definition(firstUrl, 1, '2.0.0') },
      ]);

      // Warm the index cache.
      const warm = await readPackageReference(folder, firstUrl, 'R4', undefined, false);
      expect(warm.status).toBe('found');
      if (warm.status === 'found') {
        expect(warm.profile.version).toBe('2.0.0');
        expect(activeMin(warm.profile)).toBe(1);
      }

      // Verify O(1) map lookup does not scan index.files via Array.prototype.filter on hits.
      const filterSpy = vi.spyOn(Array.prototype, 'filter');
      const hitDirect = await readPackageReference(folder, `${firstUrl}|1.0.0`, 'R4', undefined, false);
      expect(hitDirect.status).toBe('found');
      if (hitDirect.status === 'found') {
        expect(hitDirect.profile.version).toBe('1.0.0');
        expect(activeMin(hitDirect.profile)).toBe(0);
      }

      const hitSnapshot = await withProfileReferenceInventorySnapshot(() =>
        readPackageReference(folder, firstUrl, 'R4', undefined, false),
      );
      expect(hitSnapshot.status).toBe('found');
      if (hitSnapshot.status === 'found') expect(hitSnapshot.profile.version).toBe('2.0.0');

      // No filter call should have iterated over the 1500+ index.files array.
      const largeFilterCalls = filterSpy.mock.contexts.filter(
        ctx => Array.isArray(ctx) && ctx.length >= 1500,
      );
      expect(largeFilterCalls).toHaveLength(0);
      filterSpy.mockRestore();

      // Missing filename on a declared StructureDefinition still returns index-unreadable.
      expect(
        await readPackageReference(folder, 'https://index-cache.test/NoFile', 'R4', undefined, false),
      ).toEqual({ status: 'unavailable', cause: 'index-unreadable' });

      // Prototype property names do not collide with Map lookups.
      expect(await readPackageReference(folder, 'constructor', 'R4', undefined, false)).toEqual({
        status: 'absent',
      });
    });

    it('invalidates cached .index.json immediately on in-place modification, corruption, or deletion', async () => {
      const root = await createTempRoot();
      const folder = await createPackageDir(
        root,
        'example.mutate#1.0.0',
        [{ resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-a.json' }],
        [
          { filename: 'SD-a.json', sd: definition(firstUrl, 0) },
          { filename: 'SD-b.json', sd: definition(firstUrl, 1) },
        ],
      );
      const indexPath = join(folder, '.index.json');
      const opens = observeIndexOpens(indexPath);

      const initial = await readPackageReference(folder, firstUrl, 'R4', undefined, false);
      expect(initial.status).toBe('found');
      if (initial.status === 'found') expect(activeMin(initial.profile)).toBe(0);
      expect(opens.count()).toBe(1);

      // 1. In-place modification of .index.json to point at SD-b.json (same byte length!).
      await fs.writeFile(
        indexPath,
        JSON.stringify({
          'index-version': 2,
          files: [{ resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-b.json' }],
        }),
      );
      const modified = await readPackageReference(folder, firstUrl, 'R4', undefined, false);
      expect(modified.status).toBe('found');
      if (modified.status === 'found') expect(activeMin(modified.profile)).toBe(1);
      expect(opens.count()).toBe(2);

      // Unchanged after modification -> hits cache again.
      expect((await readPackageReference(folder, firstUrl, 'R4', undefined, false)).status).toBe('found');
      expect(opens.count()).toBe(2);

      // 2. Corrupting .index.json invalidates cache and returns index-unreadable (never stale).
      await fs.writeFile(indexPath, '{corrupted');
      expect(await readPackageReference(folder, firstUrl, 'R4', undefined, false)).toEqual({
        status: 'unavailable',
        cause: 'index-unreadable',
      });
      expect(opens.count()).toBe(3);

      // 3. Restoring then deleting .index.json transitions cleanly to fallback read and caches absence.
      await fs.writeFile(
        indexPath,
        JSON.stringify({
          'index-version': 2,
          files: [{ resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-a.json' }],
        }),
      );
      const restored = await readPackageReference(folder, firstUrl, 'R4', undefined, false);
      expect(restored.status).toBe('found');
      if (restored.status === 'found') expect(activeMin(restored.profile)).toBe(0);

      await fs.rm(indexPath);
      await fs.rm(join(folder, 'SD-a.json'));
      const afterDelete = await readPackageReference(folder, firstUrl, 'R4', undefined, false);
      expect(afterDelete.status).toBe('found');
      if (afterDelete.status === 'found') expect(activeMin(afterDelete.profile)).toBe(1);
    });

    it('rejects escaping and dangling .index.json symlinks even after a valid index was cached', async () => {
      const root = await createTempRoot();
      const foreign = join(root, 'foreign');
      await fs.mkdir(foreign, { recursive: true });
      const foreignIndex = join(foreign, '.index.json');
      await fs.writeFile(
        foreignIndex,
        JSON.stringify({
          'index-version': 2,
          files: [{ resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-first.json' }],
        }),
      );

      const folder = await createPackageDir(
        root,
        'example.symlink#1.0.0',
        [{ resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-first.json' }],
        [{ filename: 'SD-first.json', sd: definition(firstUrl, 1) }],
      );
      const indexPath = join(folder, '.index.json');

      // Warm the cache on a valid regular .index.json.
      expect((await readPackageReference(folder, firstUrl, 'R4', undefined, false)).status).toBe('found');

      // Replace .index.json with a symlink escaping outside the package boundary.
      await fs.rm(indexPath);
      await fs.symlink(foreignIndex, indexPath);
      expect(await readPackageReference(folder, firstUrl, 'R4', undefined, false)).toEqual({
        status: 'unavailable',
        cause: 'unsafe-file',
      });

      // Replace with a dangling symlink inside the package boundary.
      await fs.rm(indexPath);
      await fs.symlink(join(folder, 'nonexistent-index.json'), indexPath);
      expect(await readPackageReference(folder, firstUrl, 'R4', undefined, false)).toEqual({
        status: 'unavailable',
        cause: 'unsafe-file',
      });

      // Stable inner symlink inside the package boundary is accepted, cached, and invalidated when its target changes.
      await fs.rm(indexPath);
      const innerTarget = join(folder, 'real-index.json');
      await fs.writeFile(
        innerTarget,
        JSON.stringify({
          'index-version': 2,
          files: [{ resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-first.json' }],
        }),
      );
      await fs.symlink(innerTarget, indexPath);
      const opens = observeIndexOpens(innerTarget);
      expect((await readPackageReference(folder, firstUrl, 'R4', undefined, false)).status).toBe('found');
      expect((await readPackageReference(folder, firstUrl, 'R4', undefined, false)).status).toBe('found');
      expect(opens.count()).toBe(1);

      // Mutating the inner symlink target invalidates the cache immediately.
      await fs.writeFile(join(folder, 'SD-second.json'), JSON.stringify(definition(secondUrl, 0)));
      await fs.writeFile(
        innerTarget,
        JSON.stringify({
          'index-version': 2,
          files: [{ resourceType: 'StructureDefinition', url: secondUrl, version: '1.0.0', filename: 'SD-second.json' }],
        }),
      );
      const updated = await readPackageReference(folder, secondUrl, 'R4', undefined, false);
      expect(updated.status).toBe('found');
      if (updated.status === 'found') expect(activeMin(updated.profile)).toBe(0);
      expect(opens.count()).toBe(2);
    });

    it('invalidates cached index when a directory symlink alias is retargeted or the directory is replaced in place', async () => {
      const root = await createTempRoot();
      const pkgA = await createPackageDir(
        root,
        'example.a#1.0.0',
        [{ resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-a.json' }],
        [{ filename: 'SD-a.json', sd: definition(firstUrl, 0) }],
      );
      const pkgB = await createPackageDir(
        root,
        'example.b#1.0.0',
        [{ resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-b.json' }],
        [{ filename: 'SD-b.json', sd: definition(firstUrl, 1) }],
      );
      const alias = join(root, 'package-alias');
      await fs.symlink(pkgA, alias, 'dir');

      const fromA = await readPackageReference(alias, firstUrl, 'R4', undefined, false);
      expect(fromA.status).toBe('found');
      if (fromA.status === 'found') expect(activeMin(fromA.profile)).toBe(0);

      // Retarget alias to pkgB -> cache must miss and read from pkgB.
      await fs.rm(alias);
      await fs.symlink(pkgB, alias, 'dir');
      const fromB = await readPackageReference(alias, firstUrl, 'R4', undefined, false);
      expect(fromB.status).toBe('found');
      if (fromB.status === 'found') expect(activeMin(fromB.profile)).toBe(1);

      // Same-path directory replacement (new inode at same path).
      const replaced = join(root, 'replaced-owner');
      await fs.rename(pkgB, replaced);
      await fs.mkdir(pkgB, { recursive: true });
      await fs.writeFile(join(pkgB, 'SD-c.json'), JSON.stringify(definition(firstUrl, 0)));
      await fs.writeFile(
        join(pkgB, '.index.json'),
        JSON.stringify({
          'index-version': 2,
          files: [{ resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-c.json' }],
        }),
      );
      const afterReplace = await readPackageReference(alias, firstUrl, 'R4', undefined, false);
      expect(afterReplace.status).toBe('found');
      if (afterReplace.status === 'found') expect(activeMin(afterReplace.profile)).toBe(0);
    });

    it('caches absent .index.json results and invalidates immediately when .index.json appears or becomes a dangling link', async () => {
      const root = await createTempRoot();
      const folder = await createPackageDir(root, 'example.absent#1.0.0', null, [
        { filename: 'SD-first.json', sd: definition(firstUrl, 0) },
      ]);
      const indexPath = resolve(join(folder, '.index.json'));

      const origRealpath = fs.realpath.bind(fs);
      let indexRealpathProbes = 0;
      vi.spyOn(fs, 'realpath').mockImplementation(async (...args) => {
        if (resolve(String(args[0])) === indexPath) indexRealpathProbes++;
        return origRealpath(...args);
      });
      const opens = observeIndexOpens(indexPath);

      // First lookup misses the cache and probes .index.json through readStablePackageFile.
      const first = await readPackageReference(folder, firstUrl, 'R4', undefined, false);
      expect(first.status).toBe('found');
      if (first.status === 'found') expect(activeMin(first.profile)).toBe(0);
      expect(indexRealpathProbes).toBe(1);
      expect(opens.count()).toBe(0);

      // Subsequent lookups hit the cached absent entry without re-entering readStablePackageFile.
      for (let i = 0; i < 4; i++) {
        const again = await readPackageReference(folder, firstUrl, 'R4', undefined, false);
        expect(again.status).toBe('found');
      }
      expect(indexRealpathProbes).toBe(1);
      expect(opens.count()).toBe(0);

      // Creating a dangling symlink invalidates the absent cache and rejects as unsafe-file.
      await fs.symlink(join(folder, 'missing-target.json'), indexPath);
      expect(await readPackageReference(folder, firstUrl, 'R4', undefined, false)).toEqual({
        status: 'unavailable',
        cause: 'unsafe-file',
      });

      // Replacing with a real .index.json transitions cleanly to a cached read entry.
      await fs.rm(indexPath);
      await fs.writeFile(join(folder, 'SD-second.json'), JSON.stringify(definition(secondUrl, 1)));
      await fs.writeFile(
        indexPath,
        JSON.stringify({
          'index-version': 2,
          files: [{ resourceType: 'StructureDefinition', url: secondUrl, version: '1.0.0', filename: 'SD-second.json' }],
        }),
      );
      const created = await readPackageReference(folder, secondUrl, 'R4', undefined, false);
      expect(created.status).toBe('found');
      if (created.status === 'found') expect(activeMin(created.profile)).toBe(1);
      expect(opens.count()).toBe(1);

      // Subsequent lookup hits the newly cached read entry (0 extra opens).
      expect((await readPackageReference(folder, secondUrl, 'R4', undefined, false)).status).toBe('found');
      expect(opens.count()).toBe(1);
    });

    it('does not repopulate a cleared cache from an in-flight .index.json read', async () => {
      const root = await createTempRoot();
      const folder = await createPackageDir(
        root,
        'example.inflight#1.0.0',
        [{ resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-first.json' }],
        [{ filename: 'SD-first.json', sd: definition(firstUrl, 1) }],
      );
      const indexPath = resolve(join(folder, '.index.json'));

      const origOpen = fs.open.bind(fs);
      let enter!: () => void;
      let release!: () => void;
      const entered = new Promise<void>(resolveEntered => { enter = resolveEntered; });
      const blocked = new Promise<void>(resolveBlocked => { release = resolveBlocked; });
      let openCount = 0;

      vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
        if (resolve(String(args[0])) === indexPath) {
          openCount++;
          if (openCount === 1) {
            enter();
            await blocked;
          }
        }
        return origOpen(...args);
      });

      const firstPromise = readPackageReference(folder, firstUrl, 'R4', undefined, false);
      await entered;
      clearProfileReferencePackageIndexCache();
      release();

      expect((await firstPromise).status).toBe('found');
      expect(openCount).toBe(1);

      // Because cache was cleared while the first read was in flight, the next call must re-read.
      expect((await readPackageReference(folder, firstUrl, 'R4', undefined, false)).status).toBe('found');
      expect(openCount).toBe(2);
      // And now it is cached for subsequent calls.
      expect((await readPackageReference(folder, firstUrl, 'R4', undefined, false)).status).toBe('found');
      expect(openCount).toBe(2);
    });

    it('enforces bounded LRU eviction and preserves dependency snapshot serialization parity', async () => {
      const root = await createTempRoot();

      // 1. Verify dependency snapshot serialization hash parity between cold and warm cache hits.
      const parityFolder = await createPackageDir(
        root,
        'example.parity#1.0.0',
        [
          { resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-first.json' },
          { resourceType: 'StructureDefinition', url: secondUrl, version: '1.0.0', filename: 'SD-second.json' },
        ],
        [
          { filename: 'SD-first.json', sd: definition(firstUrl, 0) },
          { filename: 'SD-second.json', sd: definition(secondUrl, 1) },
        ],
      );

      clearProfileReferencePackageIndexCache();
      const coldSnapshot = createValidationDependencySnapshot();
      await coldSnapshot.run(async () => {
        expect((await readPackageReference(parityFolder, firstUrl, 'R4', undefined, false)).status).toBe('found');
        // Second lookup in the same snapshot replays the captured PackageIndex cleanly.
        expect((await readPackageReference(parityFolder, secondUrl, 'R4', undefined, false)).status).toBe('found');
      });

      const warmSnapshot = createValidationDependencySnapshot();
      await warmSnapshot.run(async () => {
        expect((await readPackageReference(parityFolder, firstUrl, 'R4', undefined, false)).status).toBe('found');
        expect((await readPackageReference(parityFolder, secondUrl, 'R4', undefined, false)).status).toBe('found');
      });

      const coldEvidence = coldSnapshot.evidence();
      const warmEvidence = warmSnapshot.evidence();
      expect(coldEvidence.status).toBe('captured');
      expect(warmEvidence.status).toBe('captured');
      expect(warmEvidence.hash).toBe(coldEvidence.hash);

      // 2. Verify bounded LRU eviction cleanly evicts the oldest entry when exceeding capacity.
      clearProfileReferencePackageIndexCache();
      setProfileReferencePackageIndexCacheMaxEntriesForTesting(16);
      const folders: string[] = [];
      for (let i = 0; i < 20; i++) {
        const folder = await createPackageDir(
          root,
          `lru-pkg-${i}#1.0.0`,
          [{ resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-first.json' }],
          [{ filename: 'SD-first.json', sd: definition(firstUrl, 1) }],
        );
        folders.push(folder);
      }

      const opens = observeIndexOpens();
      for (const folder of folders) {
        expect((await readPackageReference(folder, firstUrl, 'R4', undefined, false)).status).toBe('found');
      }
      expect(opens.count()).toBe(20);

      // Most recently used entry (19) is still cached -> 0 new opens.
      expect((await readPackageReference(folders[19], firstUrl, 'R4', undefined, false)).status).toBe('found');
      expect(opens.count()).toBe(20);

      // Oldest entry (0) was evicted -> 1 new open.
      expect((await readPackageReference(folders[0], firstUrl, 'R4', undefined, false)).status).toBe('found');
      expect(opens.count()).toBe(21);
    });

    it('skips fallback scans on misses when .index.json accounts for all files, and falls back once an unlisted file appears', async () => {
      const root = await createTempRoot();
      const folder = await createPackageDir(
        root,
        'example.complete-index#1.0.0',
        [
          { resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-first.json' },
          { resourceType: 'CodeSystem', url: 'https://index-cache.test/CodeSystem/cs', version: '1.0.0', filename: 'CS.json' },
        ],
        [
          { filename: 'SD-first.json', sd: definition(firstUrl, 0) },
          { filename: 'CS.json', sd: { resourceType: 'CodeSystem', url: 'https://index-cache.test/CodeSystem/cs' } as unknown as StructureDefinition },
        ],
      );

      const opens = observeIndexOpens(join(folder, 'CS.json'));
      const miss = await readPackageReference(folder, secondUrl, 'R4', undefined, false);
      expect(miss).toEqual({ status: 'absent' });
      expect(opens.count()).toBe(0);

      // Adding an unlisted file changes directorySignature, invalidates completeness, and discovers it via fallback.
      await fs.writeFile(join(folder, 'SD-unlisted.json'), JSON.stringify(definition(secondUrl, 1)));
      const added = await readPackageReference(folder, secondUrl, 'R4', undefined, false);
      expect(added.status).toBe('found');
      if (added.status === 'found') expect(activeMin(added.profile)).toBe(1);
      expect(opens.count()).toBeGreaterThanOrEqual(1);
    });

    it('preserves verified index completeness across snapshot, batch metadata, and prepared catalog clones without fallback scans', async () => {
      const root = await createTempRoot();
      const folder = await createPackageDir(
        root,
        'example.snapshot-complete#1.0.0',
        [
          { resourceType: 'StructureDefinition', url: firstUrl, version: '1.0.0', filename: 'SD-first.json' },
          { resourceType: 'CodeSystem', url: 'https://index-cache.test/CodeSystem/cs', version: '1.0.0', filename: 'CS.json' },
        ],
        [
          { filename: 'SD-first.json', sd: definition(firstUrl, 0) },
          { filename: 'CS.json', sd: { resourceType: 'CodeSystem', url: 'https://index-cache.test/CodeSystem/cs' } as unknown as StructureDefinition },
        ],
      );

      const thirdUrl = 'https://index-cache.test/StructureDefinition/Third';
      const fourthUrl = 'https://index-cache.test/StructureDefinition/Fourth';
      const csOpens = observeIndexOpens(join(folder, 'CS.json'));

      // 1. Multiple misses inside the same inventory snapshot (reusing cloned snapshot entry) must skip fallback scans.
      await withProfileReferenceInventorySnapshot(async () => {
        expect(await readPackageReference(folder, secondUrl, 'R4', undefined, false)).toEqual({ status: 'absent' });
        expect(await readPackageReference(folder, thirdUrl, 'R4', undefined, false)).toEqual({ status: 'absent' });
        expect(await readPackageReference(folder, fourthUrl, 'R4', undefined, false)).toEqual({ status: 'absent' });
      });
      expect(csOpens.count()).toBe(0);

      // 2. Full dependency snapshot replays preserve completeness and maintain cold/warm evidence hash parity.
      clearProfileReferencePackageIndexCache();
      const coldSnapshot = createValidationDependencySnapshot();
      await coldSnapshot.run(async () => {
        expect(await readPackageReference(folder, secondUrl, 'R4', undefined, false)).toEqual({ status: 'absent' });
        expect(await readPackageReference(folder, thirdUrl, 'R4', undefined, false)).toEqual({ status: 'absent' });
      });
      const warmSnapshot = createValidationDependencySnapshot();
      await warmSnapshot.run(async () => {
        expect(await readPackageReference(folder, secondUrl, 'R4', undefined, false)).toEqual({ status: 'absent' });
        expect(await readPackageReference(folder, thirdUrl, 'R4', undefined, false)).toEqual({ status: 'absent' });
      });
      expect(csOpens.count()).toBe(0);
      expect(warmSnapshot.evidence().hash).toBe(coldSnapshot.evidence().hash);

      // 3. Batch metadata cache and prepared package catalog clones also retain completeness across repeated misses.
      await withBatchProfileMetadataCache(async () => {
        expect(await readPackageReference(folder, secondUrl, 'R4', undefined, false)).toEqual({ status: 'absent' });
        expect(await readPackageReference(folder, thirdUrl, 'R4', undefined, false)).toEqual({ status: 'absent' });
      });
      await withPackageCatalogPreparation(async () => {
        expect(await readPackageReference(folder, secondUrl, 'R4', undefined, false)).toEqual({ status: 'absent' });
        expect(await readPackageReference(folder, thirdUrl, 'R4', undefined, false)).toEqual({ status: 'absent' });
      });
      expect(csOpens.count()).toBe(0);

      // 4. An incomplete index (unlisted JSON file) still falls back on repeated misses inside the same snapshot.
      await fs.writeFile(join(folder, 'SD-unlisted.json'), JSON.stringify(definition(thirdUrl, 1)));
      await withProfileReferenceInventorySnapshot(async () => {
        expect(await readPackageReference(folder, secondUrl, 'R4', undefined, false)).toEqual({ status: 'absent' });
        const found = await readPackageReference(folder, thirdUrl, 'R4', undefined, false);
        expect(found.status).toBe('found');
        if (found.status === 'found') expect(activeMin(found.profile)).toBe(1);
      });
      expect(csOpens.count()).toBeGreaterThanOrEqual(1);
    });
  });
});

describe("snapshot-choice-type-slicing", () => {
  const choicePath = 'Medication.ingredient.item[x]';
  const conceptId = `${choicePath}:itemCodeableConcept`;
  const referenceId = `${choicePath}:itemReference`;
  const valueSet = 'https://example.test/ValueSet/choice-binding';
  const system = 'https://example.test/CodeSystem/choice-binding';
  const required = { strength: 'required' as const, valueSet: `${valueSet}|1.0.0` };
  let loader: StructureDefinitionLoader;
  let root: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'records-choice-snapshot-'));
    const cache = path.join(root, 'packages'); const bundled = path.join(root, 'bundled');
    await mkdir(cache); await mkdir(bundled);
    loader = new StructureDefinitionLoader(cache, bundled, { autoDownload: false, prewarmProfileSource: false });
    await loader.waitForInitialization();
  });
  afterAll(async () => {
    loader?.clearCache();
    if (root) await rm(root, { recursive: true, force: true });
  });

  function base(): ElementDefinition[] {
    return [{ id: 'Medication', path: 'Medication', min: 0, max: '*' },
      { id: 'Medication.ingredient', path: 'Medication.ingredient', min: 0, max: '*', type: [{ code: 'BackboneElement' }] },
      { id: choicePath, path: choicePath, min: 0, max: '1', type: [{ code: 'Reference' }, { code: 'CodeableConcept' }] }];
  }
  function differential(both = true): ElementDefinition[] {
    return [
      ...(both ? [{ id: referenceId, path: choicePath, sliceName: 'itemReference', min: 0, max: '1', type: [{ code: 'Reference' }] }] : []),
      { id: conceptId, path: choicePath, sliceName: 'itemCodeableConcept', min: 0, max: '1', type: [{ code: 'CodeableConcept' }] },
      { id: `${conceptId}.coding`, path: `${choicePath}.coding`, min: 0, max: '*', type: [{ code: 'Coding' }], binding: required },
    ];
  }
  function profile(elements: ElementDefinition[]): StructureDefinition {
    return { resourceType: 'StructureDefinition', url: 'https://example.test/StructureDefinition/choice-binding',
      name: 'ChoiceBinding', status: 'active', kind: 'resource', abstract: false, type: 'Medication',
      fhirVersion: '4.0.1', snapshot: { element: elements } };
  }
  async function select(elements: ElementDefinition[], code = 'allowed') {
    const concept = { coding: [{ system, code }] };
    const resource = { resourceType: 'Medication', ingredient: [{ itemCodeableConcept: concept }] };
    const fullPath = 'Medication.ingredient[0].itemCodeableConcept.coding[0]';
    const selected = await createProfileBindingSelector({ profile: profile(elements), rootResource: resource,
      basePath: 'Medication.ingredient[0].itemCodeableConcept', value: concept, fhirVersion: 'R4', loader })(undefined, fullPath);
    return { selected, coding: concept.coding[0], fullPath };
  }
  async function membership(code: string, available = true) {
    const elements = new SnapshotElementMerger().merge(base(), differential(), true);
    const result = await select(elements, code);
    expect(result.selected.issues).toEqual([]);
    expect(result.selected.binding).toEqual(required);
    const validator = new ValueSetValidator(new ValueSetCache(), undefined, []);
    validator.setResolutionConfig({ strategy: 'local-only', servers: [], serverUrl: '',
      reportUnverifiedBindings: true, strictUnverifiedRequiredBindings: false });
    if (available) {
      expect(validator.registerExternalTerminologyResource({ resourceType: 'CodeSystem', url: system,
        version: '1.0.0', status: 'active', content: 'complete', caseSensitive: true,
        concept: [{ code: 'allowed' }, { code: 'outside' }] }, 'R4')).toBe(true);
      expect(validator.registerExternalTerminologyResource({ resourceType: 'ValueSet', url: valueSet,
        version: '1.0.0', status: 'active', compose: { include: [{ system, version: '1.0.0', concept: [{ code: 'allowed' }] }] } }, 'R4')).toBe(true);
    }
    try {
      return await validator.validateBinding(result.coding, result.selected.binding, result.fullPath, { fhirVersion: 'R4' });
    } finally { validator.clearCache(); }
  }

  // These are new minimal metadata contracts; they do not reconstruct the original Medication input.
  describe('prepared disjoint choice type slices', () => {
    it('prepares closed type slicing only with complete actual type coverage and preserves inputs', () => {
      const parent = base(); const variants = differential();
      const before = JSON.stringify({ parent, variants });
      const elements = new SnapshotElementMerger().merge(parent, variants, true);
      expect(elements.find(element => element.id === choicePath)?.slicing).toEqual({
        discriminator: [{ type: 'type', path: '$this' }], ordered: false, rules: 'closed' });
      expect(elements.find(element => element.id === choicePath)?.type).toEqual(parent[2].type);
      expect(JSON.stringify({ parent, variants })).toBe(before);
      expect(elements.map(element => element.id)).toEqual([...parent.map(element => element.id), ...variants.map(element => element.id)]);
    });

    it('keeps unspecified allowed Reference values valid through open choice slicing', async () => {
      const parent = base(); const elements = new SnapshotElementMerger().merge(parent, differential(false), true);
      expect(elements.find(element => element.id === choicePath)?.slicing?.rules).toBe('open');
      expect(elements.find(element => element.id === choicePath)?.type).toEqual(parent[2].type);
      const reference = { reference: 'Medication/own-control' };
      const validator = new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } });
      const issues = await validator.validateSlicing([reference], choicePath, profile(elements), null, choicePath, 'R4');
      expect(issues).toEqual([expect.objectContaining({ code: 'profile-slice-open-unmatched',
        severity: 'information', path: `${choicePath}[0]` })]);
      expect(issues.some(issue => issue.severity === 'error' || issue.severity === 'fatal'
        || issue.details?.validationComplete === false || issue.details?.validationStatus === 'incomplete')).toBe(false);
    });

    it('P: selects the new required choice binding and accepts an own member', async () => {
      expect(await membership('allowed')).toEqual([]);
    });
    it('N: preserves rejection by the selected new required binding', async () => {
      const issues = await membership('outside');
      expect(issues).toContainEqual(expect.objectContaining({ code: 'terminology-binding-required', severity: 'error' }));
      expect(issues.some(issue => issue.details?.validationComplete === false)).toBe(false);
    });
    it('U: preserves unavailable terminology after conclusive choice selection', async () => {
      const issues = await membership('allowed', false);
      expect(issues).toHaveLength(1);
      expect(issues).toContainEqual(expect.objectContaining({ code: 'terminology-binding-unverified', severity: 'information',
        details: expect.objectContaining({ validationStatus: 'incomplete', reason: 'binding-unverified',
          terminologyDiagnostic: expect.objectContaining({ cause: 'empty-expansion', localExpansion: 'none',
            serverAttempts: [], serverSkipped: 'delegation-disabled', packageScope: 'none' }) }) }));
      expect(issues.some(issue => issue.severity === 'error' || issue.severity === 'fatal')).toBe(false);
    });

    it('preserves explicit slicing and cannot infer a nonchoice, same-type or typeless group', async () => {
      const explicit = base(); explicit[2].slicing = { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'openAtEnd', ordered: true };
      const actual = new SnapshotElementMerger().merge(explicit, differential(), false);
      expect(actual.find(element => element.id === choicePath)?.slicing).toEqual(explicit[2].slicing);
      for (const qualification of ['nonchoice', 'same-type', 'typeless', 'foreign-type'] as const) {
        const parent = base(); const variants = differential();
        if (qualification === 'nonchoice') {
          for (const element of [...parent, ...variants]) {
            element.path = element.path.replace('[x]', ''); element.id = element.id?.replace('[x]', '');
          }
        }
        if (qualification === 'same-type') variants[0].type = [{ code: 'CodeableConcept' }];
        if (qualification === 'typeless') delete variants[0].type;
        if (qualification === 'foreign-type') variants[0].type = [{ code: 'Quantity' }];
        const elements = new SnapshotElementMerger().merge(parent, variants, false);
        expect(elements.find(element => element.id === parent[2].id)?.slicing, qualification).toBeUndefined();
        if (qualification === 'nonchoice') continue;
        const selected = (await select(elements)).selected;
        expect(selected.binding, qualification).toBeUndefined();
        expect(selected.issues.some(issue => issue.details?.reason === 'binding-slice-membership-unverified'), qualification).toBe(true);
      }
    });

    it('uses the exact containing slice scope and leaves duplicate bases and Extension value policy unchanged', () => {
      const parent = base(); const variants = differential();
      for (const element of [...parent.slice(1), ...variants]) element.id = element.id?.replace('Medication.ingredient', 'Medication.ingredient:ownScope');
      const nested = new SnapshotElementMerger().merge(parent, variants, false);
      expect(nested.find(element => element.id === parent[2].id)?.slicing?.rules).toBe('closed');
      const duplicatedBase = base(); duplicatedBase.push(structuredClone(duplicatedBase[2]));
      expect(new SnapshotElementMerger().merge(duplicatedBase, differential(), false)
        .filter(element => element.id === choicePath).every(element => element.slicing === undefined)).toBe(true);
      for (const malformed of [undefined, null, 'not-an-array', {}, [{ code: '' }], [{ code: ' ' }]]) {
        const partial = base(); partial[2].type = malformed as ElementDefinition['type'];
        expect(new SnapshotElementMerger().merge(partial, [], false)[2].slicing).toBeUndefined();
      }
      const invalidParent = base(); const invalidVariants = differential();
      invalidParent[2].type = [{ code: 17 }, { code: 18 }] as unknown as ElementDefinition['type'];
      invalidVariants[0].type = [{ code: 17 }] as unknown as ElementDefinition['type'];
      invalidVariants[1].type = [{ code: 18 }] as unknown as ElementDefinition['type'];
      expect(new SnapshotElementMerger().merge(invalidParent, invalidVariants, false)[2].slicing).toBeUndefined();
      const pathless = base(); delete (pathless[2] as Partial<ElementDefinition>).path;
      expect(new SnapshotElementMerger().merge(pathless, [], false)[2].slicing).toBeUndefined();
      pathless[2].path = 17 as unknown as string;
      expect(new SnapshotElementMerger().merge(pathless, [], false)[2].slicing).toBeUndefined();
      const extension = [{ id: 'Extension.value[x]', path: 'Extension.value[x]', type: [{ code: 'string' }, { code: 'boolean' }] }];
      const extensionSlice = [{ id: 'Extension.value[x]:valueString', path: 'Extension.value[x]', sliceName: 'valueString', type: [{ code: 'string' }] }];
      expect(new SnapshotElementMerger().merge(extension, extensionSlice, false)[0]).toEqual(extension[0]);
      for (const element of [...extension, ...extensionSlice]) {
        element.path = element.path.replace('Extension.', 'Observation.extension.');
        element.id = element.id.replace('Extension.', 'Observation.extension.');
      }
      expect(new SnapshotElementMerger().merge(extension, extensionSlice, false)[0]).toEqual(extension[0]);
    });
  });
});

describe("snapshot-definer-authority", () => {
  const canonical = 'https://example.test/StructureDefinition/OwnedIdentifier';
  const baseUrl = 'https://example.test/StructureDefinition/BasePatient';
  const childUrl = 'https://example.test/StructureDefinition/ChildPatient';
  const roots: string[] = [];
  afterEach(async () => {
    clearCanonicalPinCaches();
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });
  const element = (id: string, extra: Partial<ElementDefinition> = {}): ElementDefinition =>
    ({ id, path: id.replace(/:[^.]+/g, ''), ...extra });
  function profile(url: string, type: string, elements: ElementDefinition[], baseDefinition?: string): StructureDefinition {
    return { resourceType: 'StructureDefinition', url, version: '7.0.0', fhirVersion: '4.0.1', name: 'OwnedProfile',
      status: 'active', kind: type === 'Patient' ? 'resource' : 'complex-type', abstract: false, type,
      ...(baseDefinition ? { baseDefinition, differential: { element: elements } } : { snapshot: { element: elements } }) };
  }
  async function fixture(mode: 'inherited' | 'override' | 'both' | 'grandchild' | 'public' = 'inherited', baseDependency = '1.0.0') {
    const root = await mkdtemp(join(tmpdir(), 'records-snapshot-definer-')); roots.push(root);
    const writePackage = async (name: string, release: string, definitions: StructureDefinition[], dependencies = {}) => {
      const directory = join(root, `${name}#${release}`, 'package'); await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'package.json'), JSON.stringify({ name, version: release, fhirVersions: ['4.0.1'], dependencies }));
      await writeFile(join(directory, '.index.json'), JSON.stringify({ 'index-version': 2, files: definitions.map((sd, index) =>
        ({ filename: `StructureDefinition-${index}.json`, resourceType: sd.resourceType, url: sd.url, version: sd.version })) }));
      await Promise.all(definitions.map((sd, index) => writeFile(join(directory, `StructureDefinition-${index}.json`), JSON.stringify(sd))));
    };
    for (const [release, fixedString] of [['1.0.0', 'BASE'], ['2.0.0', 'CHILD'], ['9.0.0', 'FOREIGN']])
      await writePackage('example.identifier', release, [profile(canonical, 'Identifier', [
        element('Identifier'), element('Identifier.value', { min: 1, max: '1', fixedString, type: [{ code: 'string' }] }),
      ])]);
    await writePackage('hl7.fhir.r4.core', '4.0.1', [{ ...profile('http://hl7.org/fhir/StructureDefinition/Patient', 'Patient', [
      element('Patient'), element('Patient.identifier', { type: [{ code: 'Identifier' }] }),
    ]), version: '4.0.1' }]);
    const inheritedId = mode === 'public' ? 'Patient.identifier' : 'Patient.identifier:inherited';
    const slice = mode === 'public' ? {} : { sliceName: 'inherited' };
    await writePackage('example.base', '1.0.0', [profile(baseUrl, 'Patient', [element('Patient'),
      element(inheritedId, { ...slice, type: [{ code: 'Identifier', profile: [canonical] }] }),
    ])], { 'example.identifier': baseDependency });
    const explicit = mode === 'override' ? { type: [{ code: 'Identifier', profile: [canonical] }] } : {};
    const children = [element(inheritedId, { ...slice, mustSupport: true, ...explicit })];
    if (mode !== 'grandchild') children.push(element(`${inheritedId}.value`, { mustSupport: true }));
    if (mode === 'both') children.push(
      element('Patient.identifier:explicit', { sliceName: 'explicit', type: [{ code: 'Identifier', profile: [canonical] }] }),
      element('Patient.identifier:explicit.value', { mustSupport: true }));
    const child = profile(childUrl, 'Patient', children, baseUrl);
    await writePackage('example.child', '1.0.0', [child], { 'example.base': '1.0.0', 'example.identifier': '2.0.0' });
    let selectedUrl = childUrl;
    if (mode === 'grandchild') {
      selectedUrl = `${childUrl}Grandchild`;
      await writePackage('example.grandchild', '1.0.0', [profile(selectedUrl, 'Patient', [
        element('Patient.identifier:inherited', { sliceName: 'inherited', short: 'Grandchild constraint' }),
        element('Patient.identifier:inherited.value', { min: 1 }),
      ], childUrl)], { 'example.child': '1.0.0', 'example.identifier': '9.0.0' });
    }
    const loader = new StructureDefinitionLoader(root, root, { autoDownload: false, prewarmProfileSource: false });
    await loader.waitForInitialization();
    const selected = await loader.loadProfile(`${selectedUrl}|7.0.0`, 'R4');
    if (!selected) throw new Error('Actual installed fixture unavailable');
    return { root, writePackage, loader, selected, generator: new SnapshotGenerator(loader) };
  }
  const value = (snapshot: ElementDefinition[], slice = 'inherited') =>
    snapshot.find(item => item.id === `Patient.identifier:${slice}.value`);

  describe('actual defining package of inherited type profile expansion', () => {
    it.each([{ label: 'null entry', types: [null] }, { label: 'object container', types: {} },
      { label: 'scalar entry', types: [42] }, { label: 'scalar profile', types: [{ code: 'Identifier', profile: 42 }] }])('preserves a supplied snapshot with an unrelated malformed $label during metadata stamping', async ({ types }) => {
      const elements = [element('Patient'), element('Patient.identifier'), element('Patient.active', { min: 1 })];
      Reflect.set(elements[1], 'type', types);
      const supplied = profile('https://example.test/StructureDefinition/RawSnapshot', 'Patient', elements);
      const bytes = JSON.stringify(supplied);
      const generator = new SnapshotGenerator(new StructureDefinitionLoader(undefined, null, { autoDownload: false, prewarmProfileSource: false }));
      expect(await generator.generateSnapshot(supplied)).toBe(supplied.snapshot!.element);
      expect(JSON.stringify(supplied)).toBe(bytes);
    });
    it('loads an inherited type through its base package rather than the derived dependency', async () => {
      const { loader, selected, generator } = await fixture();
      const reads = vi.spyOn(loader, 'loadReferencedProfile');
      const bytes = JSON.stringify(selected);
      const snapshot = await generator.generateSnapshot(selected, { fhirVersion: 'R4' });
      expect(value(snapshot)).toMatchObject({ fixedString: 'BASE', min: 1, mustSupport: true });
      const typeRead = reads.mock.calls.find(([url]) => url === canonical);
      expect(lookupProfilePackageProvenance(typeRead?.[1] ?? {})).toEqual({ name: 'example.base', version: '1.0.0' });
      expect(JSON.stringify(selected)).toBe(bytes);
    });
    it('uses the derived package for an explicit type profile override with the same canonical', async () => {
      const { selected, generator } = await fixture('override');
      expect(value(await generator.generateSnapshot(selected))).toMatchObject({ fixedString: 'CHILD', min: 1 });
    });
    it('uses the same inferred legacy slice scope for selection and expansion', async () => {
      const loaded = await fixture('override');
      const selected: StructureDefinition = {
        ...loaded.selected,
        differential: {
          ...loaded.selected.differential!,
          element: loaded.selected.differential!.element.map(({ id: _id, ...rest }) => ({ ...rest })),
        },
      };
      copyProfilePackageProvenance(loaded.selected, selected);
      expect(value(await loaded.generator.generateSnapshot(selected))).toMatchObject({ fixedString: 'CHILD', mustSupport: true });
    });
    it('does not resolve an unused unavailable base reference after an explicit override', async () => {
      const { selected, generator } = await fixture('override', '1.0.4');
      expect(value(await generator.generateSnapshot(selected))).toMatchObject({ fixedString: 'CHILD' });
    });
    it('inherits the base definer when a differential repeats only the type code', async () => {
      const loaded = await fixture();
      const selected = structuredClone(loaded.selected);
      selected.differential!.element[0].type = [{ code: 'Identifier' }];
      expect(value(await loaded.generator.generateSnapshot(selected))).toMatchObject({ fixedString: 'BASE' });
    });
    it('expands an inherited profiled type when only its child is in the differential', async () => {
      const loaded = await fixture();
      const selected = structuredClone(loaded.selected);
      selected.differential!.element.shift();
      expect(value(await loaded.generator.generateSnapshot(selected))).toMatchObject({ fixedString: 'BASE', mustSupport: true });
    });
    it('keeps two equal canonicals from distinct defining packages separate in one snapshot', async () => {
      const { selected, generator } = await fixture('both');
      const snapshot = await generator.generateSnapshot(selected);
      expect(value(snapshot)).toMatchObject({ fixedString: 'BASE' });
      expect(value(snapshot, 'explicit')).toMatchObject({ fixedString: 'CHILD' });
    });
    it('retains the actual definer through an intermediate generated snapshot', async () => {
      const { selected, generator } = await fixture('grandchild');
      expect(value(await generator.generateSnapshot(selected))).toMatchObject({ fixedString: 'BASE', min: 1 });
    });
    it('retains unavailable defining dependency evidence instead of borrowing a derived hit', async () => {
      const { selected, generator } = await fixture('inherited', '1.0.4');
      await expect(generator.generateSnapshot(selected)).rejects.toMatchObject({ name: 'ProfileReferenceUnavailableError',
        receipt: { source: { name: 'example.base', version: '1.0.0' }, dependency: { name: 'example.identifier', version: '1.0.4' } } });
    });
    it('loads an explicit different edition of the defining Extension canonical', async () => {
      const { loader, generator, writePackage } = await fixture();
      const extensionUrl = 'https://example.test/StructureDefinition/EditionExtension';
      const derivedUrl = `${extensionUrl}Child`;
      await writePackage('example.extension-base', '1.0.0', [profile(extensionUrl, 'Extension', [
        element('Extension'), element('Extension.extension', { type: [{ code: 'Extension', profile: [`${extensionUrl}|8.0.0`] }] }),
      ])], { 'example.extension-next': '1.0.0' });
      await writePackage('example.extension-next', '1.0.0', [{ ...profile(extensionUrl, 'Extension', [
        element('Extension'), element('Extension.value[x]', { min: 1, fixedString: 'EDITION8', type: [{ code: 'string' }] }),
      ]), version: '8.0.0' }]);
      await writePackage('example.extension-child', '1.0.0', [profile(derivedUrl, 'Extension', [
        element('Extension.extension'), element('Extension.extension.value[x]', { mustSupport: true }),
      ], `${extensionUrl}|7.0.0`)], { 'example.extension-base': '1.0.0' });
      clearCanonicalPinCaches();
      const selected = await loader.loadProfile(`${derivedUrl}|7.0.0`, 'R4');
      if (!selected) throw new Error('Actual edition fixture unavailable');
      const snapshot = await generator.generateSnapshot(selected);
      expect(snapshot.find(item => item.id === 'Extension.extension.value[x]')).toMatchObject({ fixedString: 'EDITION8', min: 1 });
    });
    it('preserves the definer through selected and captured copies of a generated intermediate snapshot', async () => {
      const { loader, selected, generator } = await fixture('grandchild');
      const child = await loader.loadReferencedProfile(childUrl, selected, 'R4');
      if (!child) throw new Error('Actual intermediate unavailable');
      const materialized = { ...child, snapshot: { element: await generator.generateSnapshot(child) } };
      const bytes = JSON.stringify(materialized);
      const capture = createValidationDependencySnapshot();
      await capture.run(async () => {
        for (let repeat = 0; repeat < 2; repeat++) {
          const copied = await captureValidationDependency('profile', 'generated-intermediate', [childUrl], () =>
            withSelectedProfileDefinition(materialized, 'R4', () => loader.loadProfile(`${childUrl}|7.0.0`, 'R4')));
          if (!copied?.snapshot) throw new Error('Detached intermediate unavailable');
          const type = copied.snapshot.element[1].type![0];
          const source = snapshotTypeSource(type, copied);
          expect(lookupProfilePackageProvenance(source)).toEqual({ name: 'example.base', version: '1.0.0' });
          expect((await loader.loadReferencedProfile(canonical, source, 'R4'))?.snapshot?.element[1].fixedString).toBe('BASE');
          expect(JSON.stringify(copied)).toBe(bytes);
          const changed = structuredClone(copied);
          changed.snapshot!.element[1].id = 'Patient.identifier:different';
          copyProfilePackageProvenance(copied, changed);
          expect(lookupProfilePackageProvenance(snapshotTypeSource(changed.snapshot!.element[1].type![0], changed)))
            .toEqual({ name: 'example.child', version: '1.0.0' });
        }
      });
    });
    it.each(['single', 'multi'] as const)('keeps public %s P/N/U tied to the inherited package in warm and captured calls', async api => {
      for (const dependency of ['1.0.0', '1.0.4']) {
        const { root } = await fixture('public', dependency);
        const validator = new RecordsValidator({ packageCachePath: root, bundledProfilesPath: root, autoDownload: false,
          prewarmProfileSource: false, terminologyPackageDirectories: [], enableCaching: false });
        await validator.waitForInitialization();
        const settings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4); settings.terminologyServers = []; settings.advisorRules = [];
        for (const captured of [false, true]) {
          const run = async () => {
            for (const order of [['BASE', 'CHILD'], ['CHILD', 'BASE']]) for (const fixedString of order) {
              const resource = { resourceType: 'Patient', identifier: [{ value: fixedString }] };
              const input = JSON.stringify([resource, settings]);
              const issues = api === 'single' ? await validator.validate(resource, `${childUrl}|7.0.0`, 'R4', settings)
                : (await validator.validateAspects(resource, { aspects: ['structural', 'profile'], settings,
                  fhirVersion: 'R4', profileUrl: `${childUrl}|7.0.0` })).aspects.flatMap(aspect => aspect.issues);
              const fixed = issues.filter(issue => issue.code === 'profile-fixed-value-mismatch');
              expect(fixed.length > 0).toBe(dependency === '1.0.0' && fixedString === 'CHILD');
              const unavailable = issues.filter(issue => issue.code === 'profile-reference-unavailable');
              expect(unavailable.length > 0).toBe(dependency === '1.0.4');
              if (dependency === '1.0.4') expect(unavailable.every(issue => issue.details?.validationComplete === false)).toBe(true);
              expect(JSON.stringify([resource, settings])).toBe(input);
            }
          };
          await (captured ? createValidationDependencySnapshot().run(run) : run());
        }
      }
    });
    it('keeps the defining dependency on repeated generation after warming a foreign canonical', async () => {
      const { loader, selected, generator } = await fixture();
      expect((await loader.loadReferencedProfile(canonical, selected, 'R4'))?.snapshot?.element[1].fixedString).toBe('CHILD');
      for (let repeat = 0; repeat < 2; repeat++) expect(value(await generator.generateSnapshot(selected))).toMatchObject({ fixedString: 'BASE' });
    });
  });
});

describe("snapshot-generator", () => {
  describe('SnapshotGenerator', () => {
    let sdLoader: StructureDefinitionLoader;
    let generator: SnapshotGenerator;
    
    beforeEach(() => {
      sdLoader = new StructureDefinitionLoader();
      generator = new SnapshotGenerator(sdLoader);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });
    
    describe('generateSnapshot', () => {
      it('should return existing snapshot if present', async () => {
        const profileWithSnapshot: StructureDefinition = {
          resourceType: 'StructureDefinition',
          url: 'http://example.org/Profile',
          name: 'TestProfile',
          status: 'active',
          kind: 'resource',
          abstract: false,
          type: 'Patient',
          snapshot: {
            element: [
              { id: 'Patient', path: 'Patient', min: 0, max: '*' } as ElementDefinition
            ]
          }
        };
        
        const snapshot = await generator.generateSnapshot(profileWithSnapshot);
        
        expect(snapshot).toEqual(profileWithSnapshot.snapshot!.element);
      });
      
      it('should handle profile with no base definition', async () => {
        const profileWithoutBase: StructureDefinition = {
          resourceType: 'StructureDefinition',
          url: 'http://example.org/Profile',
          name: 'TestProfile',
          status: 'active',
          kind: 'resource',
          abstract: false,
          type: 'Patient',
          differential: {
            element: [
              { id: 'Patient', path: 'Patient', min: 0, max: '*' } as ElementDefinition
            ]
          }
        };
        
        const snapshot = await generator.generateSnapshot(profileWithoutBase);
        
        // Should return differential as fallback
        expect(snapshot).toEqual(profileWithoutBase.differential!.element);
      });
      
      it('should cache generated snapshots', async () => {
        vi.spyOn(sdLoader, 'loadReferencedProfile').mockResolvedValue({
          resourceType: 'StructureDefinition',
          url: 'http://hl7.org/fhir/StructureDefinition/Patient',
          name: 'Patient',
          status: 'active',
          kind: 'resource',
          abstract: false,
          type: 'Patient',
          snapshot: {
            element: [
              { id: 'Patient', path: 'Patient', min: 0, max: '*' } as ElementDefinition,
            ],
          },
        } as StructureDefinition);

        const profile: StructureDefinition = {
          resourceType: 'StructureDefinition',
          url: 'http://example.org/CachedProfile',
          name: 'CachedProfile',
          status: 'active',
          kind: 'resource',
          abstract: false,
          type: 'Patient',
          baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
          differential: {
            element: [
              { id: 'Patient', path: 'Patient', min: 1, max: '1' } as ElementDefinition
            ]
          }
        };
        
        // First call
        const snapshot1 = await generator.generateSnapshot(profile, { cacheResults: true });
        
        // Second call (should use cache)
        const snapshot2 = await generator.generateSnapshot(profile, { cacheResults: true });
        
        expect(snapshot1).toEqual(snapshot2);
        
        const stats = generator.getCacheStats();
        expect(stats.size).toBeGreaterThan(0);
      });

      it('keeps inherited slice cardinality separate from base element cardinality', async () => {
        const baseProfile: StructureDefinition = {
          resourceType: 'StructureDefinition',
          url: 'http://example.org/Profile/BaseObservation',
          name: 'BaseObservation',
          status: 'active',
          kind: 'resource',
          abstract: false,
          type: 'Observation',
          baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Observation',
          differential: {
            element: [
              {
                id: 'Observation.code.coding',
                path: 'Observation.code.coding',
                min: 1,
                slicing: {
                  discriminator: [{ type: 'pattern', path: '$this' }],
                  rules: 'open',
                },
              } as ElementDefinition,
              {
                id: 'Observation.code.coding:sct',
                path: 'Observation.code.coding',
                sliceName: 'sct',
                min: 0,
                max: '*',
                patternCoding: { system: 'http://snomed.info/sct' },
              } as ElementDefinition,
              {
                id: 'Observation.code.coding:ieee',
                path: 'Observation.code.coding',
                sliceName: 'ieee',
                min: 0,
                max: '*',
                patternCoding: { system: 'urn:iso:std:iso:11073:10101' },
              } as ElementDefinition,
            ],
          },
        };

        const childProfile: StructureDefinition = {
          resourceType: 'StructureDefinition',
          url: 'http://example.org/Profile/CardiacOutput',
          name: 'CardiacOutput',
          status: 'active',
          kind: 'resource',
          abstract: false,
          type: 'Observation',
          baseDefinition: baseProfile.url,
          differential: {
            element: [
              {
                id: 'Observation.code.coding',
                path: 'Observation.code.coding',
                min: 2,
              } as ElementDefinition,
              {
                id: 'Observation.code.coding:ieee',
                path: 'Observation.code.coding',
                sliceName: 'ieee',
                min: 1,
                max: '1',
                patternCoding: {
                  system: 'urn:iso:std:iso:11073:10101',
                  code: '150276',
                },
              } as ElementDefinition,
            ],
          },
        };

        const observationCore: StructureDefinition = {
          resourceType: 'StructureDefinition',
          url: 'http://hl7.org/fhir/StructureDefinition/Observation',
          name: 'Observation',
          status: 'active',
          kind: 'resource',
          abstract: false,
          type: 'Observation',
          snapshot: {
            element: [
              { id: 'Observation', path: 'Observation', min: 0, max: '*' } as ElementDefinition,
              { id: 'Observation.code.coding', path: 'Observation.code.coding', min: 0, max: '*' } as ElementDefinition,
            ],
          },
        };

        vi.spyOn(sdLoader, 'loadReferencedProfile').mockImplementation(async (url: string) => {
          if (url === childProfile.baseDefinition) return baseProfile;
          if (url === baseProfile.baseDefinition) return observationCore;
          return null;
        });

        const snapshot = await generator.generateSnapshot(childProfile, { cacheResults: false });
        const baseCoding = snapshot.find(e => e.id === 'Observation.code.coding' && !e.sliceName);
        const ieeeSlice = snapshot.find(e => e.id === 'Observation.code.coding:ieee');

        expect(baseCoding?.min).toBe(2);
        expect(ieeeSlice?.min).toBe(1);
        expect(ieeeSlice?.patternCoding).toEqual({
          system: 'urn:iso:std:iso:11073:10101',
          code: '150276',
        });
      });

      it('merges nested slices by id instead of path and repeated slice name', async () => {
        const baseProfile: StructureDefinition = {
          resourceType: 'StructureDefinition',
          url: 'http://example.org/Profile/BaseBloodPressure',
          name: 'BaseBloodPressure',
          status: 'active',
          kind: 'resource',
          abstract: false,
          type: 'Observation',
          snapshot: {
            element: [
              { id: 'Observation', path: 'Observation', min: 0, max: '*' } as ElementDefinition,
              {
                id: 'Observation.component:SystolicBP.code.coding:loinc',
                path: 'Observation.component.code.coding',
                sliceName: 'loinc',
                min: 1,
                max: '1',
                patternCoding: { system: 'http://loinc.org', code: '8480-6' },
              } as ElementDefinition,
              {
                id: 'Observation.component:meanBP.code.coding:loinc',
                path: 'Observation.component.code.coding',
                sliceName: 'loinc',
                min: 1,
                max: '1',
                patternCoding: { system: 'http://loinc.org', code: '8478-0' },
              } as ElementDefinition,
            ],
          },
        };

        const childProfile: StructureDefinition = {
          resourceType: 'StructureDefinition',
          url: 'http://example.org/Profile/LeftAtrialPressure',
          name: 'LeftAtrialPressure',
          status: 'active',
          kind: 'resource',
          abstract: false,
          type: 'Observation',
          baseDefinition: baseProfile.url,
          differential: {
            element: [
              {
                id: 'Observation.component:SystolicBP.code.coding:loinc',
                path: 'Observation.component.code.coding',
                sliceName: 'loinc',
                min: 1,
                max: '1',
                patternCoding: { system: 'http://loinc.org', code: '60989-1' },
              } as ElementDefinition,
              {
                id: 'Observation.component:meanBP.code.coding:loinc',
                path: 'Observation.component.code.coding',
                sliceName: 'loinc',
                min: 1,
                max: '1',
                patternCoding: { system: 'http://loinc.org', code: '8399-8' },
              } as ElementDefinition,
            ],
          },
        };

        vi.spyOn(sdLoader, 'loadReferencedProfile').mockResolvedValue(baseProfile);

        const snapshot = await generator.generateSnapshot(childProfile, { cacheResults: false });
        const systolicLoinc = snapshot.find(e => e.id === 'Observation.component:SystolicBP.code.coding:loinc');
        const meanLoinc = snapshot.find(e => e.id === 'Observation.component:meanBP.code.coding:loinc');

        expect(systolicLoinc?.patternCoding).toEqual({ system: 'http://loinc.org', code: '60989-1' });
        expect(meanLoinc?.patternCoding).toEqual({ system: 'http://loinc.org', code: '8399-8' });
      });

      it('keeps id-less legacy slice children scoped to their preceding slice', async () => {
        const baseProfile: StructureDefinition = {
          resourceType: 'StructureDefinition',
          url: 'http://hl7.org/fhir/StructureDefinition/Patient',
          name: 'Patient',
          status: 'active',
          kind: 'resource',
          abstract: false,
          type: 'Patient',
          snapshot: {
            element: [
              { id: 'Patient', path: 'Patient' } as ElementDefinition,
              { id: 'Patient.telecom', path: 'Patient.telecom', min: 0, max: '*' } as ElementDefinition,
              { id: 'Patient.telecom.system', path: 'Patient.telecom.system', min: 0, max: '1' } as ElementDefinition,
            ],
          },
        };
        const profile: StructureDefinition = {
          resourceType: 'StructureDefinition',
          url: 'http://example.org/legacy-slices',
          name: 'LegacySlices',
          status: 'active',
          kind: 'resource',
          abstract: false,
          type: 'Patient',
          baseDefinition: baseProfile.url,
          differential: {
            element: [
              { path: 'Patient.telecom', slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'open' } } as ElementDefinition,
              { path: 'Patient.telecom', sliceName: 'phone' } as ElementDefinition,
              { path: 'Patient.telecom.system', fixedCode: 'phone' } as ElementDefinition,
              { path: 'Patient.telecom', sliceName: 'email' } as ElementDefinition,
              { path: 'Patient.telecom.system', fixedCode: 'email' } as ElementDefinition,
            ],
          },
        };
        vi.spyOn(sdLoader, 'loadReferencedProfile').mockResolvedValue(baseProfile);

        const snapshot = await generator.generateSnapshot(profile, { cacheResults: false });

        expect(snapshot).toEqual(expect.arrayContaining([
          expect.objectContaining({ id: 'Patient.telecom:phone.system', fixedCode: 'phone' }),
          expect.objectContaining({ id: 'Patient.telecom:email.system', fixedCode: 'email' }),
        ]));
        expect(snapshot.find(element => element.id === 'Patient.telecom.system')?.fixedCode).toBeUndefined();
      });

      it('preserves primitive value presence rules from a differential', async () => {
        const baseProfile: StructureDefinition = {
          resourceType: 'StructureDefinition',
          url: 'http://hl7.org/fhir/StructureDefinition/Patient',
          name: 'Patient', status: 'active', kind: 'resource', abstract: false, type: 'Patient',
          snapshot: { element: [
            { id: 'Patient', path: 'Patient' } as ElementDefinition,
            {
              id: 'Patient.active', path: 'Patient.active', type: [{ code: 'boolean' }],
              extension: [{ url: 'http://example.org/base-rule', valueString: 'base' }],
            },
          ] },
        };
        const ruleUrl =
          'http://hl7.org/fhir/5.0/StructureDefinition/extension-ElementDefinition.mustHaveValue';
        const profile: StructureDefinition = {
          ...baseProfile,
          url: 'http://example.org/PatientWithRequiredActiveValue',
          baseDefinition: baseProfile.url,
          snapshot: undefined,
          differential: { element: [{
            id: 'Patient.active',
            path: 'Patient.active',
            extension: [{ url: ruleUrl, valueBoolean: true }],
            mustHaveValue: true,
            valueAlternatives: ['http://example.org/allowed-absence'],
          }] },
        } as StructureDefinition;
        vi.spyOn(sdLoader, 'loadReferencedProfile').mockResolvedValue(baseProfile);

        const snapshot = await generator.generateSnapshot(profile, { cacheResults: false });
        const active = snapshot.find(element => element.path === 'Patient.active');

        expect(active).toMatchObject({
          extension: [
            { url: 'http://example.org/base-rule', valueString: 'base' },
            { url: ruleUrl, valueBoolean: true },
          ],
          mustHaveValue: true,
          valueAlternatives: ['http://example.org/allowed-absence'],
        });
      });
      
      it('should clear cache', () => {
        generator.clearCache();
        
        const stats = generator.getCacheStats();
        expect(stats.size).toBe(0);
        expect(stats.profiles).toEqual([]);
      });

      it('evicts every versioned cache entry for a canonical profile URL', async () => {
        const baseProfile: StructureDefinition = {
          resourceType: 'StructureDefinition',
          url: 'http://hl7.org/fhir/StructureDefinition/Patient',
          name: 'Patient',
          status: 'active',
          kind: 'resource',
          abstract: false,
          type: 'Patient',
          snapshot: { element: [{ id: 'Patient', path: 'Patient' } as ElementDefinition] },
        };
        vi.spyOn(sdLoader, 'loadReferencedProfile').mockResolvedValue(baseProfile);
        const canonical = 'http://example.org/Profile/shared';

        await generator.generateSnapshot({
          ...baseProfile,
          url: canonical,
          version: '1.0.0',
          baseDefinition: baseProfile.url,
          snapshot: undefined,
          differential: { element: [{ id: 'Patient', path: 'Patient', min: 1 }] },
        } as StructureDefinition);
        await generator.generateSnapshot({
          ...baseProfile,
          url: canonical,
          version: '2.0.0',
          baseDefinition: baseProfile.url,
          snapshot: undefined,
          differential: { element: [{ id: 'Patient', path: 'Patient', min: 1 }] },
        } as StructureDefinition);

        expect(generator.getCacheStats().size).toBe(2);
        expect(generator.evict(canonical)).toBe(true);
        expect(generator.getCacheStats().size).toBe(0);
      });
    });
  });
});
