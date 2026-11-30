import type { StructureDefinition } from '../core/structure-definition-types.js';
import type { ProfileReferenceSource, StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import { extractExtensionContexts, type NormalizedExtensionContext } from './extension-context-matching.js';
import { loadExtensionProfile, rethrowUnavailableProfile } from './extension-profile-cache.js';

export class ExtensionUrlResolver {
  private readonly inFlightLoads = new Map<string, Promise<StructureDefinition | null>>();
  constructor(private readonly sdLoader: StructureDefinitionLoader) {}

  /** A loader failure leaves extension existence undetermined. Required dependency failures propagate their receipt. */
  async resolveKnown(url: string, family: 'R4' | 'R5' | 'R6', source?: ProfileReferenceSource): Promise<'resolvable' | 'unresolvable' | 'undetermined'> {
    try { return await this.loadDefinition(url, family, source) ? 'resolvable' : 'unresolvable'; }
    catch (error: unknown) { rethrowUnavailableProfile(error); return 'undetermined'; }
  }

  async getDeclaredContexts(url: string, family: 'R4' | 'R5' | 'R6', source?: ProfileReferenceSource): Promise<NormalizedExtensionContext[] | null> {
    let definition: StructureDefinition | null;
    try { definition = await this.loadDefinition(url, family, source); }
    catch (error: unknown) { rethrowUnavailableProfile(error); return null; }
    return this.getDeclaredContextsForDefinition(definition);
  }

  getDeclaredContextsForDefinition(definition: StructureDefinition | null, _family?: 'R4' | 'R5' | 'R6'): NormalizedExtensionContext[] | null {
    return definition ? extractExtensionContexts(definition) : null;
  }

  async loadDefinition(url: string, family: 'R4' | 'R5' | 'R6', source?: ProfileReferenceSource): Promise<StructureDefinition | null> {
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

  private async loadDefinitionUncached(url: string, family: 'R4' | 'R5' | 'R6', source?: ProfileReferenceSource): Promise<StructureDefinition | null> {
    const definition = await loadExtensionProfile(this.sdLoader, url, source, family);
    if (definition || family === 'R4' || !url.startsWith('http://hl7.org/fhir/StructureDefinition/')) return definition;
    // Some well-known HL7 extensions ship in R4 core but not later core packages.
    return loadExtensionProfile(this.sdLoader, url, source, 'R4');
  }
}
