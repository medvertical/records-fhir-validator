import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import {
  lookupProfilePackageDirectory,
  lookupProfilePackageProvenance,
  recordProfilePackageProvenance,
} from '../package/canonical-pin-provenance.js';
import { readStablePackageFile } from '../package/package-file-read-authority.js';
import {
  currentPreparedPackageBasis,
  isPackageCatalogPreparationActive,
  preparedPackageCatalog,
  preparedPackageCatalogBasis,
} from './package-catalog-preparation.js';
import {
  copyPreparedProfileDefinition,
  isPreparedProfileDefinition,
  preparedProfileBasis,
  prepareFileProfileDefinition,
  sealPreparedProfileDefinition,
} from './prepared-profile-definitions.js';
import type { StructureDefinition } from './structure-definition-types.js';

export interface LocalProfileMatch {
  sd: StructureDefinition;
  packageName: string;
  packageDirectory: string;
  filename: string;
  sha256?: string;
}

interface VerifiedLocalProfileEntry {
  packageName: string;
  packageDirectory: string;
  filename: string;
  filePath: string;
  fileSignature: string;
  indexPath?: string;
  indexSignature?: string;
  sourceDirSignatures: Array<{ dir: string; signature: string | null }>;
  sha256: string;
  sd: StructureDefinition;
}

const MAX_VERIFIED_LOCAL_PROFILES = 1024;

/** Stat-validated cache for local package profiles to avoid warm disk/JSON churn. */
export class VerifiedLocalProfileCache {
  private readonly entries = new BoundedLruCache<string, VerifiedLocalProfileEntry>(MAX_VERIFIED_LOCAL_PROFILES);
  private readonly pending = new Map<string, Promise<LocalProfileMatch | null>>();

  constructor(private readonly onStalePackageDirectory?: (packageDirectory: string) => void) {}

  runSingleFlight(
    key: string,
    loader: () => Promise<LocalProfileMatch | null>,
  ): Promise<LocalProfileMatch | null> {
    const existing = this.pending.get(key);
    if (existing) return existing;
    const promise = loader().finally(() => {
      if (this.pending.get(key) === promise) {
        this.pending.delete(key);
      }
    });
    this.pending.set(key, promise);
    return promise;
  }

  async get(
    key: string,
    onStale?: (packageDirectory: string) => void,
    options?: { copy?: boolean },
  ): Promise<LocalProfileMatch | null> {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (await safeStatSignature(entry.filePath) !== entry.fileSignature) {
      this.entries.delete(key);
      this.onStalePackageDirectory?.(entry.packageDirectory);
      onStale?.(entry.packageDirectory);
      return null;
    }
    if (entry.indexPath && await safeStatSignature(entry.indexPath) !== entry.indexSignature) {
      this.entries.delete(key);
      this.onStalePackageDirectory?.(entry.packageDirectory);
      onStale?.(entry.packageDirectory);
      return null;
    }
    for (const sourceDir of entry.sourceDirSignatures) {
      if (await safeStatSignature(sourceDir.dir) !== sourceDir.signature) {
        this.entries.delete(key);
        return null;
      }
    }
    const sd = options?.copy === false ? entry.sd : copyPreparedProfileDefinition(entry.sd);
    if (!lookupProfilePackageProvenance(sd)) {
      recordProfilePackageProvenance(sd, entry.packageName, entry.packageDirectory);
    }
    return {
      sd,
      packageName: entry.packageName,
      packageDirectory: entry.packageDirectory,
      filename: entry.filename,
      sha256: entry.sha256,
    };
  }

  async set(
    key: string,
    match: LocalProfileMatch & { sha256: string },
    packageSources: readonly string[],
  ): Promise<StructureDefinition | undefined> {
    const filePath = path.join(match.packageDirectory, match.filename);
    const fileSignature = await safeStatSignature(filePath);
    if (!fileSignature) return undefined;
    const indexPath = path.join(match.packageDirectory, '.index.json');
    const indexSignature = await safeStatSignature(indexPath);
    const sourceDirSignatures = await Promise.all(
      packageSources.map(async dir => ({ dir, signature: await safeStatSignature(dir) })),
    );
    const prepared = prepareCachedProfileDefinition(match.sd, match.packageName, match.packageDirectory);
    this.entries.set(key, {
      packageName: match.packageName,
      packageDirectory: match.packageDirectory,
      filename: match.filename,
      filePath,
      fileSignature,
      ...(indexSignature ? { indexPath, indexSignature } : {}),
      sourceDirSignatures,
      sha256: match.sha256,
      sd: prepared,
    });
    return prepared;
  }

  clear(): void {
    this.pending.clear();
    this.entries.clear();
  }
}

export function needsPreparationBasisRefresh(profile: StructureDefinition): boolean {
  if (!isPackageCatalogPreparationActive()) return false;
  if (!lookupProfilePackageDirectory(profile)) return false;
  const basis = currentPreparedPackageBasis();
  return basis !== undefined && preparedProfileBasis(profile) !== basis;
}

export function buildLocalProfileCacheKey(
  url: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  selectedCorePackageId: string | undefined,
  packageVersionPins: Record<string, string>,
  packageSources: readonly string[],
): string {
  const sortedPins = Object.entries(packageVersionPins).sort(([left], [right]) => left.localeCompare(right));
  return JSON.stringify([url, fhirVersion, selectedCorePackageId ?? '', sortedPins, packageSources.map(src => path.resolve(src))]);
}

export async function resolveCachedLocalProfile(
  localKey: string,
  verifiedCache: VerifiedLocalProfileCache,
  packageSources: readonly string[],
  search: () => Promise<LocalProfileMatch | null>,
  onStalePackageDirectory?: (packageDirectory: string) => void,
): Promise<StructureDefinition | null> {
  const resolveRawMatch = async (): Promise<LocalProfileMatch | null> => {
    return verifiedCache.runSingleFlight(localKey, async () => {
      const cached = await verifiedCache.get(localKey, onStalePackageDirectory, { copy: false });
      if (cached) return cached;
      const loaded = await search();
      if (loaded?.sha256) {
        const prepared = await verifiedCache.set(localKey, { ...loaded, sha256: loaded.sha256 }, packageSources);
        if (prepared) return { ...loaded, sd: prepared };
      }
      return loaded;
    });
  };

  if (!isPackageCatalogPreparationActive()) {
    const match = await resolveRawMatch();
    if (!match) return null;
    if (!isPreparedProfileDefinition(match.sd)) return match.sd;
    const copy = copyPreparedProfileDefinition(match.sd);
    if (!lookupProfilePackageProvenance(copy)) {
      recordProfilePackageProvenance(copy, match.packageName, match.packageDirectory);
    }
    return copy;
  }

  const prepKey = `local-cache:${localKey}`;
  let resolvedMatch: LocalProfileMatch | null = null;
  const entry = await preparedPackageCatalog(
    prepKey,
    async () => {
      resolvedMatch = await resolveRawMatch();
      if (!resolvedMatch?.sha256) return resolvedMatch;
      return {
        ...resolvedMatch,
        sd: prepareCachedProfileDefinition(
          resolvedMatch.sd,
          resolvedMatch.packageName,
          resolvedMatch.packageDirectory,
        ),
      };
    },
    {
      admit: value => Boolean(value?.sha256),
      fingerprint: value => value?.sha256,
      verifyFingerprint: async () => {
        if (!resolvedMatch) return undefined;
        const current = await readStablePackageFile(resolvedMatch.packageDirectory, resolvedMatch.filename, 32 * 1024 * 1024);
        return current.status === 'read' ? createHash('sha256').update(current.bytes).digest('hex') : undefined;
      },
    },
  );
  if (!entry) return null;
  const copy = copyPreparedProfileDefinition(entry.sd, preparedPackageCatalogBasis(prepKey, entry));
  if (!lookupProfilePackageProvenance(copy)) {
    recordProfilePackageProvenance(copy, entry.packageName, entry.packageDirectory);
  }
  return copy;
}

function prepareCachedProfileDefinition(
  sd: StructureDefinition,
  packageName: string,
  packageDirectory: string,
): StructureDefinition {
  if (isPreparedProfileDefinition(sd)) {
    const origin = lookupProfilePackageProvenance(sd);
    if (
      Object.isFrozen(sd)
      && origin
      && lookupProfilePackageDirectory(sd) === packageDirectory
      && `${origin.name}#${origin.version}` === packageName
    ) {
      return sealPreparedProfileDefinition(sd);
    }
    const copy = copyPreparedProfileDefinition(sd);
    recordProfilePackageProvenance(copy, packageName, packageDirectory);
    return sealPreparedProfileDefinition(copy);
  }
  const cloned = structuredClone(sd);
  recordProfilePackageProvenance(cloned, packageName, packageDirectory);
  return prepareFileProfileDefinition(cloned);
}

async function safeStatSignature(targetPath: string): Promise<string | null> {
  try {
    const stats = await fs.stat(targetPath, { bigint: true });
    return `${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}:${stats.size}`;
  } catch {
    return null;
  }
}
