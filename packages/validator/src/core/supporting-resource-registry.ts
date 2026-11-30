import type { FhirResourceRecord } from '../reference/bundle-reference-types.js';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';

const DEFAULT_MAX_SUPPORTING_ENTRIES = 1024;

/**
 * In-memory registry for supporting canonical FHIR resources supplied alongside
 * a validation run (Library, Measure, ConceptMap, ImplementationGuide, StructureMap).
 */
export class SupportingResourceRegistry {
  private readonly entries: BoundedLruCache<string, FhirResourceRecord>;
  private readonly byType = new Map<string, FhirResourceRecord[]>();

  constructor(maxEntries = DEFAULT_MAX_SUPPORTING_ENTRIES) {
    this.entries = new BoundedLruCache(maxEntries);
  }

  register(resource: unknown): boolean {
    if (!isRecord(resource) || typeof resource.resourceType !== 'string' || resource.resourceType.length === 0) {
      return false;
    }
    const rt = resource.resourceType;
    const aliases: string[] = [];
    if (typeof resource.url === 'string' && resource.url.length > 0) {
      aliases.push(resource.url);
    }
    if (typeof resource.id === 'string' && resource.id.length > 0) {
      aliases.push(`${rt}/${resource.id}`, `#${resource.id}`);
    }
    if (aliases.length === 0) return false;

    for (const alias of aliases) {
      this.entries.set(`${rt}|${alias}`, resource);
      if (typeof resource.version === 'string' && resource.version.length > 0) {
        this.entries.set(`${rt}|${alias}|${resource.version}`, resource);
      }
    }

    const list = this.byType.get(rt) ?? [];
    const existingIdx = list.findIndex(item =>
      (typeof resource.url === 'string' && item.url === resource.url && item.version === resource.version)
      || (typeof resource.id === 'string' && item.id === resource.id && !resource.url),
    );
    if (existingIdx >= 0) {
      list[existingIdx] = resource;
    } else {
      list.push(resource);
    }
    this.byType.set(rt, list);
    return true;
  }

  get(resourceType: string, canonicalOrRef: string | undefined | null): FhirResourceRecord | null {
    if (!canonicalOrRef) return null;
    const exact = this.entries.get(`${resourceType}|${canonicalOrRef}`);
    if (exact) return exact;
    const [base, version] = canonicalOrRef.split('|');
    const found = this.entries.get(`${resourceType}|${base}`);
    if (!found || (version && found.version !== version)) return null;
    return found;
  }

  getAll(resourceType: string): FhirResourceRecord[] {
    return this.byType.get(resourceType) ?? [];
  }

  clear(): void {
    this.entries.clear();
    this.byType.clear();
  }
}

function isRecord(value: unknown): value is FhirResourceRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
