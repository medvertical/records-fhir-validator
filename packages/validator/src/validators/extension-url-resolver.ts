import type { StructureDefinition } from '../core/structure-definition-types.js';
import type { ProfileReferenceSource, StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import {
  checkExtensionVersionRestriction,
  extractExtensionContexts,
  type ExtensionVersionRestriction,
  type NormalizedExtensionContext,
} from './extension-context-matching.js';
import { loadExtensionProfile, rethrowUnavailableProfile } from './extension-profile-cache.js';
import type { FhirReleaseFamily } from './version-specific-use.js';

function toEngineFamily(family: FhirReleaseFamily): 'R4' | 'R5' | 'R6' {
  return family === 'R4B' ? 'R4' : family;
}

export class ExtensionUrlResolver {
  private readonly inFlightLoads = new Map<string, Promise<StructureDefinition | null>>();
  constructor(private readonly sdLoader: StructureDefinitionLoader) {}

  /** A loader failure leaves extension existence undetermined. Required dependency failures propagate their receipt. */
  async resolveKnown(url: string, family: FhirReleaseFamily, source?: ProfileReferenceSource): Promise<'resolvable' | 'unresolvable' | 'undetermined'> {
    try { return await this.loadDefinition(url, family, source) ? 'resolvable' : 'unresolvable'; }
    catch (error: unknown) { rethrowUnavailableProfile(error); return 'undetermined'; }
  }

  async getDeclaredContexts(url: string, family: FhirReleaseFamily, source?: ProfileReferenceSource): Promise<NormalizedExtensionContext[] | null> {
    let definition: StructureDefinition | null;
    try { definition = await this.loadDefinition(url, family, source); }
    catch (error: unknown) { rethrowUnavailableProfile(error); return null; }
    return this.getDeclaredContextsForDefinition(definition, family);
  }

  getDeclaredContextsForDefinition(definition: StructureDefinition | null, family?: FhirReleaseFamily): NormalizedExtensionContext[] | null {
    return definition ? extractExtensionContexts(definition, family) : null;
  }

  getVersionRestrictionForDefinition(definition: StructureDefinition | null, family: FhirReleaseFamily): ExtensionVersionRestriction | null {
    return definition ? checkExtensionVersionRestriction(definition, family) : null;
  }

  async loadDefinition(url: string, family: FhirReleaseFamily, source?: ProfileReferenceSource): Promise<StructureDefinition | null> {
    if (source) return this.loadDefinitionUncached(url, family, source);
    const inFlightKey = `${family}|${url}`;
    const existing = this.inFlightLoads.get(inFlightKey);
    if (existing) return existing;
    const pending = this.loadDefinitionUncached(url, family, undefined).finally(() => {
      if (this.inFlightLoads.get(inFlightKey) === pending) {
        this.inFlightLoads.delete(inFlightKey);
      }
    });
    this.inFlightLoads.set(inFlightKey, pending);
    return pending;
  }

  private async loadDefinitionUncached(url: string, family: FhirReleaseFamily, source?: ProfileReferenceSource): Promise<StructureDefinition | null> {
    const engineFamily = toEngineFamily(family);
    const definition = await loadExtensionProfile(this.sdLoader, url, source, engineFamily);
    // R5 ships its own extensions pack (`hl7.fhir.uv.extensions.r5`), so R4-only
    // retired extensions (e.g. `valueset-system`) must not leak into R5.
    // Only R6 still lacks a dedicated bundled extensions pack.
    if (definition || engineFamily !== 'R6' || !url.startsWith('http://hl7.org/fhir/StructureDefinition/')) return definition;
    return loadExtensionProfile(this.sdLoader, url, source, 'R4');
  }
}
