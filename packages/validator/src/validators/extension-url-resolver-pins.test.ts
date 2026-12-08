/**
 * An extension the validated profile names resolves at the release that
 * profile's package depends on, and each release keeps its own cache entry.
 */
import { describe, expect, it, vi } from 'vitest';
import { ExtensionUrlResolver } from './extension-url-resolver';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader';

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
