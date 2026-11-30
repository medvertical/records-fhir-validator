import { serialize } from 'node:v8';
import { isPreparedProfileDefinition, preparedDefinitionMetadataKey, profileDefinitionMetadataKey } from '../core/prepared-profile-definitions.js';
import { currentPreparedPackageBasis } from '../core/package-catalog-preparation.js';
import { isFullValidationDependencySnapshotActive } from '../validation-dependency-snapshot.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { definitionSourceIdentity } from '../core/profile-definition-metadata.js';
import { copyProfilePackageProvenance } from '../package/canonical-pin-provenance.js';
import type { ProfileReferenceSource } from '../core/profile-reference-pins.js';
import type { extractSlicingInfo } from './slice-info-extractor.js';

type Extractor = typeof extractSlicingInfo;
type Arguments = Parameters<Extractor>;
type Result = Awaited<ReturnType<Extractor>>;
type Descriptor = { kind: 'profile' | 'binding'; url: string }
  | { kind: 'owned'; url: string; source: ProfileReferenceSource };
type Dependency = Descriptor & { hash: string };
type Receipt = { value: unknown } | { error: unknown };
interface PreparedEntry { result: Result; dependencies: Dependency[]; bytes: number }
const MAX_ENTRIES = 64;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_ENTRY_BYTES = 2 * 1024 * 1024;

/** Derived metadata has no resource values, callbacks, or retained resolver capabilities. */
export class PreparedSlicingPlanCache {
  private readonly entries = new Map<string, PreparedEntry>();
  private bytes = 0;
  private generation = 0;

  clear(): void {
    this.generation++;
    this.entries.clear();
    this.bytes = 0;
  }

  async extract(prepare: Extractor, args: Arguments, family: string): Promise<Result> {
    if (!isPreparedProfileDefinition(args[1])
      || !(isFullValidationDependencySnapshotActive() || currentPreparedPackageBasis())) return prepare(...args);
    const generation = this.generation;
    const rootHash = profileDefinitionMetadataKey(args[1]);
    if (!rootHash) return prepare(...args);
    const key = JSON.stringify([rootHash, args[0], args[4], family, Boolean(args[2]), Boolean(args[3]), Boolean(args[5])]);
    const previous = this.entries.get(key);
    const reads = new PreparationReads(args);
    if (previous) {
      if (await reads.verify(previous.dependencies) && generation === this.generation
        && profileDefinitionMetadataKey(args[1]) === rootHash) {
        this.entries.delete(key);
        this.entries.set(key, previous);
        return previous.result;
      }
      if (this.entries.get(key) === previous) this.remove(key);
    }
    const result = await reads.prepare(prepare);
    if (generation === this.generation && profileDefinitionMetadataKey(args[1]) === rootHash && reads.complete()) {
      this.retain(key, result, reads.dependencies);
    }
    return result;
  }

  private remove(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.bytes -= entry.bytes;
  }

  private retain(key: string, result: Result, dependencies: Dependency[]): void {
    let bytes: number;
    try { bytes = serialize([result, dependencies]).byteLength; } catch { return; }
    if (bytes > MAX_ENTRY_BYTES) return;
    this.remove(key);
    while (this.entries.size >= MAX_ENTRIES || this.bytes + bytes > MAX_BYTES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.remove(oldest);
    }
    this.entries.set(key, { result, dependencies, bytes });
    this.bytes += bytes;
  }
}

class PreparationReads {
  readonly dependencies: Dependency[] = [];
  private readonly checked = new Map<string, Receipt[]>();
  private readonly observed: Array<{ value: unknown; hash: string; descriptor: Descriptor }> = [];
  private readonly hashes = new Map<string, string>();
  private usable = true;

  constructor(private readonly args: Arguments) {}

  async verify(dependencies: Dependency[]): Promise<boolean> {
    const observed: Array<{ value: unknown; hash: string; descriptor: Descriptor }> = [];
    for (const dependency of dependencies) {
      const receipt = await capture(() => this.resolve(dependency));
      const key = identity(dependency);
      if (key) this.checked.set(key, [...(this.checked.get(key) ?? []), receipt]);
      if ('error' in receipt || receipt.value == null || metadataKey(dependency, receipt.value) !== dependency.hash) return false;
      observed.push({ value: receipt.value, hash: dependency.hash, descriptor: dependency });
    }
    return unchanged(observed);
  }

  async prepare(extractor: Extractor): Promise<Result> {
    const [path, profile, resolver, bindings, slicingId, ownedResolver] = this.args;
    return extractor(path, profile, resolver ? url => this.read({ kind: 'profile', url }, () => resolver(url)) : resolver,
      bindings ? { loadValueSet: url => this.read({ kind: 'binding', url }, () => bindings.loadValueSet(url)) } : bindings,
      slicingId, ownedResolver ? (url, source) => this.read({ kind: 'owned', url, source }, () => ownedResolver(url, source)) : ownedResolver);
  }

  complete(): boolean {
    return this.usable && unchanged(this.observed);
  }

  private async read<T>(descriptor: Descriptor, resolve: () => Promise<T>): Promise<T> {
    const key = identity(descriptor);
    const previous = key ? this.checked.get(key)?.shift() : undefined;
    const receipt = previous ?? await capture(resolve);
    if ('error' in receipt) { this.usable = false; throw receipt.error; }
    const value = receipt.value as T;
    const hash = value == null ? undefined : metadataKey(descriptor, value);
    const owned = descriptor.kind === 'binding' || value && typeof value === 'object'
      && isPreparedProfileDefinition(value);
    if (!key || !hash || !owned) this.usable = false;
    else {
      if (this.hashes.has(key) && this.hashes.get(key) !== hash) this.usable = false;
      this.hashes.set(key, hash);
      this.dependencies.push({ ...descriptor, ...('source' in descriptor ? { source: copySource(descriptor.source) } : {}), hash });
      this.observed.push({ value, hash, descriptor });
    }
    return value;
  }

  private resolve(descriptor: Descriptor): Promise<unknown> {
    if (descriptor.kind === 'binding') return this.args[3]?.loadValueSet(descriptor.url) ?? Promise.resolve(null);
    if (descriptor.kind === 'owned') return this.args[5]?.(descriptor.url, descriptor.source) ?? Promise.resolve(null);
    return this.args[2]?.(descriptor.url) ?? Promise.resolve(null);
  }
}

function unchanged(observed: Array<{ value: unknown; hash: string; descriptor: Descriptor }>): boolean {
  return observed.every(entry => metadataKey(entry.descriptor, entry.value) === entry.hash);
}

function metadataKey(descriptor: Descriptor, value: unknown): string | undefined {
  return descriptor.kind === 'binding' ? preparedDefinitionMetadataKey(value)
    : value && typeof value === 'object' && !Array.isArray(value)
      ? profileDefinitionMetadataKey(value as StructureDefinition) : undefined;
}

async function capture(resolve: () => Promise<unknown>): Promise<Receipt> {
  try { return { value: await resolve() }; }
  catch (error) { return { error }; }
}

function identity(descriptor: Descriptor): string | undefined {
  try { return JSON.stringify([descriptor.kind, descriptor.url,
    'source' in descriptor ? definitionSourceIdentity(descriptor.source) : undefined]); }
  catch { return undefined; }
}

function copySource(source: ProfileReferenceSource): ProfileReferenceSource {
  const copied = { url: source.url, version: source.version };
  copyProfilePackageProvenance(source, copied);
  return Object.freeze(copied);
}
