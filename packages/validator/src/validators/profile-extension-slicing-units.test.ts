import { describe, expect, it, vi } from 'vitest';
import { currentPreparedPackageBasis, withPackageCatalogPreparation } from '../core/package-catalog-preparation.js';
import { copyPreparedProfileDefinition, leasePreparedProfileDefinition, PreparedProfileDefinitions } from '../core/prepared-profile-definitions.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { recordProfilePackageProvenance } from '../package/canonical-pin-context.js';
import { createValidationDependencySnapshot } from '../validation-dependency-snapshot.js';
import { validateUniversalExtensionRules, type ExtensionValidationContext } from './extension-universal-rules';
import { ExtensionUrlResolver } from './extension-validator';
import type { extractSlicingInfo } from './slice-info-extractor.js';
import { clearSlicingPreparationScopes, resolvePreparedTypeProfile, withSlicingPreparation } from './slice-preparation-scope.js';
import { PreparedSlicingPlanCache } from './slicing-validator.js';

describe("extension-resolution-undetermined", () => {
  const context: ExtensionValidationContext = {
    resource: { resourceType: 'Patient', id: 'p1' },
    profileSD: { resourceType: 'StructureDefinition' } as ExtensionValidationContext['profileSD'],
    strictMode: false,
    fhirVersion: 'R4',
    profileUrl: 'https://acme.test/fhir/StructureDefinition/patient',
    getValueAtPath: () => undefined,
  };

  // A registry-domain URL, because those are the ones expected to resolve.
  const URL = 'http://hl7.org/fhir/StructureDefinition/patient-birthPlace';

  function runRules(
    extensionType: 'extension' | 'modifierExtension',
    resolution: 'resolvable' | 'unresolvable' | 'undetermined',
  ) {
    return validateUniversalExtensionRules({
      extension: { url: URL, valueString: 'x' },
      extensionType,
      path: `Patient.${extensionType}[0]`,
      knownUrls: new Set<string>(),
      context,
      visited: new Set<string>(),
      depth: 0,
      maxNestedExtensionDepth: 5,
      resolveExtensionUrl: async () => resolution,
      getDeclaredContexts: async () => null,
      site: { resourceType: 'Patient', elementPath: 'Patient', attachment: 'resource-root' as const },
    });
  }

  describe('extension URL resolution that could not be determined', () => {
    it('does not report a modifierExtension as not-found on a loader failure', async () => {
      const issues = await runRules('modifierExtension', 'undetermined');
      expect(issues.map(issue => issue.code)).not.toContain('profile-extension-not-found');
      expect(issues).toEqual(expect.arrayContaining([expect.objectContaining({
        code: 'profile-extension-validation-error', severity: 'error',
        details: expect.objectContaining({ validationComplete: false, checkOutcome: 'execution-failure' }),
      })]));
    });

    it('does not report a plain extension as not-found either', async () => {
      const issues = await runRules('extension', 'undetermined');
      expect(issues.map(issue => issue.code)).not.toContain('profile-extension-not-found');
      expect(issues).toEqual(expect.arrayContaining([expect.objectContaining({
        code: 'profile-extension-validation-error', severity: 'information',
        details: expect.objectContaining({ validationComplete: false }),
      })]));
    });

    it('still reports a genuinely unresolvable modifierExtension as an error', async () => {
      const issues = await runRules('modifierExtension', 'unresolvable');
      const notFound = issues.filter(issue => issue.code === 'profile-extension-not-found');
      expect(notFound).toHaveLength(1);
      expect(notFound[0].severity).toBe('error');
      expect(notFound[0].details).toMatchObject({ checkOutcome: 'unverified', validationComplete: false });
    });

    it('stays quiet for an extension that resolves', async () => {
      const issues = await runRules('extension', 'resolvable');
      expect(issues.map(issue => issue.code)).not.toContain('profile-extension-not-found');
    });
  });

  describe('ExtensionUrlResolver.resolveKnown', () => {
    const url = 'http://example.org/StructureDefinition/thing';

    function resolverWith(loadProfile: () => Promise<unknown>): ExtensionUrlResolver {
      return new ExtensionUrlResolver({ loadProfile } as unknown as StructureDefinitionLoader);
    }

    it('separates a loader failure from a definition that is not there', async () => {
      await expect(resolverWith(() => Promise.reject(new Error('io')))
        .resolveKnown(url, 'R4')).resolves.toBe('undetermined');
      await expect(resolverWith(() => Promise.resolve(null))
        .resolveKnown(url, 'R4')).resolves.toBe('unresolvable');
      await expect(resolverWith(() => Promise.resolve({ resourceType: 'StructureDefinition' }))
        .resolveKnown(url, 'R4')).resolves.toBe('resolvable');
    });

    it('does not cache an undetermined answer as resolvable', async () => {
      let attempt = 0;
      const resolver = resolverWith(() => {
        attempt += 1;
        return attempt === 1 ? Promise.reject(new Error('io')) : Promise.resolve(null);
      });

      await expect(resolver.resolveKnown(url, 'R4')).resolves.toBe('undetermined');
      await expect(resolver.resolveKnown(url, 'R4')).resolves.toBe('unresolvable');
    });
  });
});

describe("extension-url-resolver-pins", () => {
  const EXTENSION = 'http://example.org/StructureDefinition/ext';
  const OLD_PROFILE = { url: 'http://example.org/StructureDefinition/old-profile', version: '1.0.0' };
  const NEW_PROFILE = { url: 'http://example.org/StructureDefinition/new-profile', version: '2.0.0' };

  function definition(version: string, expression: string) {
    return {
      resourceType: 'StructureDefinition',
      url: EXTENSION,
      version,
      context: [{ type: 'element', expression }],
    };
  }

  function loaderFor(definitions: Record<string, unknown>) {
    const loadProfile = vi.fn(async (url: string) => definitions[url] ?? null);
    const pinProfileReference = vi.fn(async (url: string, source?: { url?: string }) =>
      source?.url === OLD_PROFILE.url ? `${url}|1.0.0` : url);
    return {
      loader: { loadProfile, pinProfileReference } as unknown as StructureDefinitionLoader,
      loadProfile,
    };
  }

  describe('ExtensionUrlResolver dependency pins', () => {
    it('reads current contexts after same-version edits and isolates returned arrays', async () => {
      const current = definition('1.0.0', 'Patient');
      const { loader } = loaderFor({ [EXTENSION]: current });
      const resolver = new ExtensionUrlResolver(loader);
      const first = await resolver.getDeclaredContexts(EXTENSION, 'R4');
      first![0].expression = 'mutated by caller';
      expect(await resolver.getDeclaredContexts(EXTENSION, 'R4')).toEqual([{ type: 'element', expression: 'Patient' }]);
      current.context[0].expression = 'Observation';
      expect(await resolver.getDeclaredContexts(EXTENSION, 'R4')).toEqual([{ type: 'element', expression: 'Observation' }]);
    });

    it('reads the declared contexts of the release the referencing profile depends on', async () => {
      const { loader } = loaderFor({
        [`${EXTENSION}|1.0.0`]: definition('1.0.0', 'Patient'),
        [EXTENSION]: definition('2.0.0', 'Observation'),
      });
      const resolver = new ExtensionUrlResolver(loader);

      const pinned = await resolver.getDeclaredContexts(EXTENSION, 'R4', OLD_PROFILE);
      const unpinned = await resolver.getDeclaredContexts(EXTENSION, 'R4', NEW_PROFILE);

      expect(pinned?.map(context => context.expression)).toEqual(['Patient']);
      expect(unpinned?.map(context => context.expression)).toEqual(['Observation']);
    });

    it('falls back to the unversioned canonical when the pinned release does not load', async () => {
      const { loader, loadProfile } = loaderFor({ [EXTENSION]: definition('2.0.0', 'Observation') });
      const resolver = new ExtensionUrlResolver(loader);

      await expect(resolver.resolveKnown(EXTENSION, 'R4', OLD_PROFILE)).resolves.toBe('resolvable');
      expect(loadProfile.mock.calls.map(([url]) => url)).toEqual([`${EXTENSION}|1.0.0`, EXTENSION]);
    });

    it('does not fall back to R4 core for retired HL7 extensions in R5, but still falls back for R6', async () => {
      const retiredUrl = 'http://hl7.org/fhir/StructureDefinition/valueset-system';
      const loadProfile = vi.fn(async (url: string, version?: string) =>
        url === retiredUrl && version === 'R4' ? definition('4.0.1', 'ValueSet.compose.include.system') : null);
      const resolver = new ExtensionUrlResolver({ loadProfile } as unknown as StructureDefinitionLoader);

      await expect(resolver.resolveKnown(retiredUrl, 'R5')).resolves.toBe('unresolvable');
      expect(loadProfile).toHaveBeenCalledTimes(1);
      expect(loadProfile).toHaveBeenCalledWith(retiredUrl, 'R5');

      await expect(resolver.resolveKnown(retiredUrl, 'R6')).resolves.toBe('resolvable');
      expect(loadProfile).toHaveBeenCalledWith(retiredUrl, 'R6');
      expect(loadProfile).toHaveBeenCalledWith(retiredUrl, 'R4');
    });
  });
});

describe("prepared-slicing-plan", () => {
  type Extractor = typeof extractSlicingInfo;
  const definition = (url = 'https://example.test/Parent', min = 0): StructureDefinition => ({
    resourceType: 'StructureDefinition', url, version: '1', type: 'Identifier',
    snapshot: { element: [{ id: 'Identifier', path: 'Identifier', min, max: '*' }] },
  });
  function setup() {
    const definitions = new PreparedProfileDefinitions();
    const root = copyPreparedProfileDefinition(definitions.prepare(definition()));
    const source = vi.fn(async () => definitions.prepare(definition('https://example.test/Child', 1)) as StructureDefinition | null);
    const extract = vi.fn<Extractor>(async (path, profile, resolve) => {
      const child = await resolve!('https://example.test/Child');
      return { slicing: { rules: 'open' }, slices: [{ sliceName: 'slice', path,
        min: (child?.snapshot?.element[0].min ?? -1) + (profile.snapshot?.element[0].min ?? 0), max: '*' }] };
    });
    const args: Parameters<Extractor> = ['Identifier', root, source, null];
    const prepared = new PreparedSlicingPlanCache();
    const cache = {
      extract: (...input: Parameters<PreparedSlicingPlanCache['extract']>) =>
        createValidationDependencySnapshot({ requireProfileLookup: false }).run(() => prepared.extract(...input)),
      clear: () => prepared.clear(),
    };
    return { root, source, extract, args, cache };
  }

  describe('prepared slicing plans', () => {
    it('reuses only derived metadata while refreshing its dependency reads', async () => {
      const { cache, args, extract, source } = setup();
      const first = await cache.extract(extract, args, 'R4');
      expect(await cache.extract(extract, args, 'R4')).toBe(first);
      expect(extract).toHaveBeenCalledTimes(1);
      expect(source).toHaveBeenCalledTimes(2);
    });

    it('rebuilds from the response that invalidated the plan without another lookup', async () => {
      const { cache, args, extract, source } = setup();
      await cache.extract(extract, args, 'R4');
      source.mockResolvedValue(definition('https://example.test/Child', 3));
      expect((await cache.extract(extract, args, 'R4'))?.slices[0].min).toBe(3);
      expect(source).toHaveBeenCalledTimes(2);
      expect(extract).toHaveBeenCalledTimes(2);
    });

    it('does not hide a transient unavailable result behind a retry', async () => {
      const { cache, args, extract, source } = setup();
      await cache.extract(extract, args, 'R4');
      source.mockResolvedValueOnce(null).mockResolvedValue(definition('https://example.test/Child', 3));
      expect((await cache.extract(extract, args, 'R4'))?.slices[0].min).toBe(-1);
      expect(source).toHaveBeenCalledTimes(2);
      expect((await cache.extract(extract, args, 'R4'))?.slices[0].min).toBe(3);
      expect(source).toHaveBeenCalledTimes(3);
    });

    it('preserves repeated binding reads, including changes within one extraction', async () => {
      const { cache, args, extract } = setup();
      const codes = vi.fn(async () => ['one']);
      args[3] = { loadValueSet: codes };
      extract.mockImplementation(async (path, _profile, _resolver, bindings) => {
        const first = await bindings!.loadValueSet('https://example.test/ValueSet');
        const second = await bindings!.loadValueSet('https://example.test/ValueSet');
        return { slicing: { rules: 'open' }, slices: [{ sliceName: 'slice', path, min: 0, max: '*', pattern: [first, second] }] };
      });
      await cache.extract(extract, args, 'R4');
      codes.mockResolvedValueOnce(['one']).mockResolvedValueOnce(['two']);
      expect((await cache.extract(extract, args, 'R4'))?.slices[0].pattern).toEqual([['one'], ['two']]);
      expect(codes).toHaveBeenCalledTimes(4);
      await cache.extract(extract, args, 'R4');
      expect(extract).toHaveBeenCalledTimes(3);
    });

    it('separates model families, slice scopes and issued package contexts', async () => {
      const { cache, args, extract } = setup();
      await cache.extract(extract, args, 'R4');
      await cache.extract(extract, args, 'R5');
      args[4] = 'Identifier:second';
      await cache.extract(extract, args, 'R4');
      recordProfilePackageProvenance(args[1], 'example.ig#2', '/packages/example.ig#2/package');
      await cache.extract(extract, args, 'R4');
      expect(extract).toHaveBeenCalledTimes(4);
    });

    it('rechecks mutable root metadata after awaiting dependent definitions', async () => {
      const { cache, args, root, extract, source } = setup();
      await cache.extract(extract, args, 'R4');
      const waiting = Promise.withResolvers<StructureDefinition>();
      source.mockReturnValueOnce(waiting.promise);
      const result = cache.extract(extract, args, 'R4');
      root.snapshot = { element: [{ ...root.snapshot!.element[0], min: 4 }] };
      waiting.resolve(definition('https://example.test/Child', 1));
      expect((await result)?.slices[0].min).toBe(5);
      expect(source).toHaveBeenCalledTimes(2);
    });

    it('keeps mutable root and dependency metadata out of retained plans', async () => {
      const { cache, args, extract, source } = setup();
      const mutable = definition('https://example.test/Child', 1);
      source.mockResolvedValue(mutable);
      await cache.extract(extract, args, 'R4');
      mutable.snapshot!.element[0].min = 3;
      expect((await cache.extract(extract, args, 'R4'))?.slices[0].min).toBe(3);
      expect(extract).toHaveBeenCalledTimes(2);
      args[1] = definition();
      await cache.extract(extract, args, 'R4');
      await cache.extract(extract, args, 'R4');
      expect(extract).toHaveBeenCalledTimes(4);
    });

    it('does not repopulate a cleared cache from an earlier preparation', async () => {
      const { cache, args, extract, source } = setup();
      const waiting = Promise.withResolvers<StructureDefinition>();
      source.mockReturnValueOnce(waiting.promise);
      const first = cache.extract(extract, args, 'R4');
      cache.clear();
      waiting.resolve(definition('https://example.test/Child', 1));
      await first;
      await cache.extract(extract, args, 'R4');
      expect(extract).toHaveBeenCalledTimes(2);
    });
  });
});

describe("slice-preparation-scope", () => {
  const definition = (min = 1): StructureDefinition => ({ resourceType: 'StructureDefinition', url: 'https://example.test/Child',
    version: '1', type: 'Identifier', snapshot: { element: [{ path: 'Identifier', min, max: '*' }] } });
  const parent = { url: 'https://example.test/Parent', version: '1' };

  describe('slicing preparation scope', () => {
    it('keeps ordinary and unleased host lookups live', async () => {
      const definitions = new PreparedProfileDefinitions();
      const read = vi.fn().mockResolvedValueOnce(definition(1)).mockResolvedValueOnce(definition(2));
      await withPackageCatalogPreparation(() => withSlicingPreparation(async () => {
        const first = await resolvePreparedTypeProfile(read, definitions, 'https://example.test/Child', 'R4', parent);
        const second = await resolvePreparedTypeProfile(read, definitions, 'https://example.test/Child', 'R4', parent);
        expect(first!.snapshot!.element[0].min).toBe(1);
        expect(second!.snapshot!.element[0].min).toBe(2);
        expect(read).toHaveBeenCalledTimes(2);
      }));
    });

    it('shares successful selection only within the current explicit basis', async () => {
      const definitions = new PreparedProfileDefinitions();
      const prepared = definitions.prepare(definition());
      const read = vi.fn(async () => leasePreparedProfileDefinition(prepared, currentPreparedPackageBasis()!) as StructureDefinition);
      for (let repeat = 0; repeat < 2; repeat++) await withPackageCatalogPreparation(async () => {
        for (let resource = 0; resource < 3; resource++) await withSlicingPreparation(async () => {
          const first = await resolvePreparedTypeProfile(read, definitions, 'https://example.test/Child', 'R4', parent);
          expect(await resolvePreparedTypeProfile(read, definitions, 'https://example.test/Child', 'R4', parent)).toBe(first);
        });
      });
      expect(read).toHaveBeenCalledTimes(2);
    });

    it('does not reuse an active selection after explicit cache invalidation', async () => {
      const definitions = new PreparedProfileDefinitions();
      const prepared = definitions.prepare(definition());
      const read = vi.fn(async () => leasePreparedProfileDefinition(prepared, currentPreparedPackageBasis()!) as StructureDefinition);
      await withPackageCatalogPreparation(() => withSlicingPreparation(async () => {
        await resolvePreparedTypeProfile(read, definitions, 'https://example.test/Child', 'R4', parent);
        clearSlicingPreparationScopes(read);
        await resolvePreparedTypeProfile(read, definitions, 'https://example.test/Child', 'R4', parent);
        expect(read).toHaveBeenCalledTimes(2);
      }));
    });

    it('keeps a different validator\'s initialization and invalidation separate', async () => {
      const definitions = new PreparedProfileDefinitions();
      const prepared = definitions.prepare(definition());
      const read = vi.fn(async () => leasePreparedProfileDefinition(prepared, currentPreparedPackageBasis()!) as StructureDefinition);
      await withPackageCatalogPreparation(async () => {
        await withSlicingPreparation(() => resolvePreparedTypeProfile(read, definitions, 'https://example.test/Child', 'R4', parent));
        clearSlicingPreparationScopes(null);
        clearSlicingPreparationScopes(async () => null);
        await withSlicingPreparation(() => resolvePreparedTypeProfile(read, definitions, 'https://example.test/Child', 'R4', parent));
        expect(read).toHaveBeenCalledTimes(1);
      });
    });

    it('retains unavailable outcomes and separates model and parent contexts', async () => {
      const definitions = new PreparedProfileDefinitions();
      const prepared = definitions.prepare(definition());
      const read = vi.fn().mockResolvedValueOnce(null).mockImplementation(async () =>
        leasePreparedProfileDefinition(prepared, currentPreparedPackageBasis()!) as StructureDefinition);
      await withPackageCatalogPreparation(() => withSlicingPreparation(async () => {
        expect(await resolvePreparedTypeProfile(read, definitions, 'https://example.test/Child', 'R4', parent)).toBeNull();
        await resolvePreparedTypeProfile(read, definitions, 'https://example.test/Child', 'R4', parent);
        await resolvePreparedTypeProfile(read, definitions, 'https://example.test/Child', 'R5', parent);
        await resolvePreparedTypeProfile(read, definitions, 'https://example.test/Child', 'R4', { ...parent, version: '2' });
        expect(read).toHaveBeenCalledTimes(4);
      }));
    });
  });
});
