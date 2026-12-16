import { promises as fs, Dirent } from 'fs';
import * as path from 'path';
import { logger } from '../logger.js';
import { reportUnreadablePackageStore } from '../package/package-store-diagnostics.js';
import { preparedPackageCatalog } from '../core/package-catalog-preparation.js';
import {
  readPackageDeclarations,
  type CanonicalDeclaration,
} from './valueset-package-canonical-reader.js';
import {
  canonicalIndexFingerprint,
  clearCanonicalIndexFile,
  readCanonicalIndex,
  writeCanonicalIndex,
  type CanonicalIndexFingerprint,
} from './valueset-canonical-index-store.js';

/**
 * Which packages can hold a given ValueSet or CodeSystem canonical.
 *
 * Without this, a canonical the stores do not have costs a full pass over every
 * installed package — measured at 648 ms against 53 bundled packages, against
 * 26–39 ms for one that is found. The negative cache keeps each canonical from
 * paying twice, but a resource family that touches a dozen unknown canonicals
 * pays seconds before it validates anything.
 *
 * The index answers both cases from one pass: a hit names the one package to
 * read, a miss is an empty set. It is built from the standard `.index.json`
 * where a package ships one and by reading the package's own files where it
 * does not, so a package without an index does not quietly become a package
 * that is always scanned.
 */

export type { CanonicalDeclaration };

const INDEXED_RESOURCE_TYPES = new Set(['ValueSet', 'CodeSystem']);

function bareCanonical(canonical: string): string {
  const separator = canonical.indexOf('|');
  return separator < 0 ? canonical : canonical.slice(0, separator);
}

/** Beyond this the index stops paying for itself and the caller scans instead. */
const MAX_INDEXED_CANONICALS = 200_000;

type BuiltIndex = {
  /** `<resourceType>|<canonical>` to the declarations of it. */
  byCanonical: Map<string, CanonicalDeclaration[]>;
  /** Packages whose contents could not be enumerated; always candidates. */
  opaquePackages: Set<string>;
};

export class PackageCanonicalIndex {
  private current: {
    signature: string;
    building: Promise<BuiltIndex | null> | null;
    index: BuiltIndex | null;
  } | null = null;

  /**
   * The packages that may hold `canonical`, or null when no index could be
   * built — the caller then searches as it did before.
   */
  async packagesFor(
    rootDirectories: readonly string[],
    resourceType: string,
    canonical: string,
  ): Promise<ReadonlySet<string> | null> {
    if (!INDEXED_RESOURCE_TYPES.has(resourceType)) return null;
    const built = await this.ensure(rootDirectories);
    if (!built) return null;

    // Callers ask for `url|version`; the index keys on the bare canonical,
    // because the version is decided by reading the candidates, not by picking
    // the package.
    const declared = built.byCanonical.get(`${resourceType}|${bareCanonical(canonical)}`);
    if (!declared) return built.opaquePackages;
    const packages = new Set(declared.map(declaration => declaration.packageName));
    for (const opaque of built.opaquePackages) packages.add(opaque);
    return packages;
  }

  /**
   * Where each package says the canonical lives. A caller that trusts this can
   * open the one file it needs instead of trying well-known filenames in every
   * package — `CodeSystem-v3-ActCode.json` alone was opened eight times, 1.45 MB
   * each, only to read its `url`.
   *
   * Null when no index covers these stores, or when a package that could not be
   * indexed might also hold the canonical — the caller then searches as before.
   */
  async declarationsFor(
    rootDirectories: readonly string[],
    resourceType: string,
    canonical: string,
  ): Promise<readonly CanonicalDeclaration[] | null> {
    if (!INDEXED_RESOURCE_TYPES.has(resourceType)) return null;
    const built = await this.ensure(rootDirectories);
    if (!built || built.opaquePackages.size > 0) return null;
    return built.byCanonical.get(`${resourceType}|${bareCanonical(canonical)}`) ?? [];
  }

  /**
   * All declarations explicitly recorded in the index for `canonical`, even when
   * unrelated sibling packages are opaque. Callers checking positive existence
   * can trust these entries without discarding them due to an opaque neighbor.
   */
  async knownDeclarationsFor(
    rootDirectories: readonly string[],
    resourceType: string,
    canonical: string,
  ): Promise<readonly CanonicalDeclaration[] | null> {
    if (!INDEXED_RESOURCE_TYPES.has(resourceType)) return null;
    const built = await this.ensure(rootDirectories);
    if (!built) return null;
    return built.byCanonical.get(`${resourceType}|${bareCanonical(canonical)}`) ?? [];
  }

  clear(): void {
    this.current = null;
  }

  /** Drops the stored copy as well, for a store that changed under the process. */
  async clearPersisted(rootDirectories: readonly string[]): Promise<void> {
    this.clear();
    await clearCanonicalIndexFile(rootDirectories);
  }

  private async ensure(rootDirectories: readonly string[]): Promise<BuiltIndex | null> {
    const signature = await preparedPackageCatalog(`terminology-catalog:${JSON.stringify(rootDirectories)}`,
      () => directorySetSignature(rootDirectories));
    if (signature === null) return null;
    if (this.current?.signature === signature) {
      if (this.current.building) return this.current.building;
      if (this.current.index) return this.current.index;
    }

    const generation = { signature, building: null as Promise<BuiltIndex | null> | null, index: null as BuiltIndex | null };
    this.current = generation;
    generation.building = loadOrBuildIndex(rootDirectories, () => this.current === generation).then(built => {
      // A clear or another build revokes this generation, even if the next
      // stores have the same signature. Never relabel a foreign warm index.
      if (this.current === generation) {
        generation.index = built;
        generation.building = null;
      }
      return built;
    }).catch(error => {
      logger.debug('[PackageCanonicalIndex] Index build failed; falling back to a full scan', {
        errorType: error instanceof Error ? 'error' : typeof error,
      });
      if (this.current === generation) this.current = null;
      return null;
    });
    return generation.building;
  }

}

/**
 * Cheap enough to recompute per lookup — 53 package directories stat in about
 * 0.3 ms — and it is what keeps an installed or replaced package from being
 * answered out of a stale index.
 *
 * Only the packages count. Signing the store's own bookkeeping files would make
 * this index invalidate itself: writing the persisted copy into a store changed
 * the signature that had just been computed, so every process rebuilt once and
 * then re-read the stored file.
 */
async function directorySetSignature(rootDirectories: readonly string[]): Promise<string | null> {
  const parts: string[] = [];
  for (const rootDir of rootDirectories) {
    for (const entry of await readEntries(rootDir, 'PackageCanonicalIndex')) {
      if (!isPackageEntry(entry)) continue;
      const packagePath = path.join(rootDir, entry.name);
      try {
        const stats = await fs.stat(packagePath, { bigint: true });
        parts.push(`${entry.name}:${stats.mtimeNs}:${stats.ino}`);
      } catch {
        return null;
      }
    }
  }
  return parts.length === 0 ? null : parts.sort().join('|');
}

function isPackageEntry(entry: Dirent): boolean {
  return !entry.name.startsWith('.') && (entry.isDirectory() || entry.isSymbolicLink());
}

/**
 * A stored index describes the same packages or it is ignored: building it
 * reads 82 MB across every package, the file is 5.9 MB and parses in 14 ms.
 * Writing it back is best effort — a read-only store just rebuilds each start.
 */
async function loadOrBuildIndex(rootDirectories: readonly string[], canPublish: () => boolean): Promise<BuiltIndex | null> {
  let fingerprint: CanonicalIndexFingerprint | null = null;
  try {
    fingerprint = await canonicalIndexFingerprint(rootDirectories);
    const stored = await readCanonicalIndex(rootDirectories, fingerprint);
    if (stored) return stored;
  } catch (error) {
    logger.debug('[PackageCanonicalIndex] Stored index unusable; rebuilding', {
      errorType: error instanceof Error ? 'error' : typeof error,
    });
  }

  const built = fingerprint && rootDirectories.length > 1
    ? await combineRootIndexes(rootDirectories, fingerprint)
    : await buildIndex(rootDirectories);
  if (built && fingerprint && process.env.RECORDS_PERSIST_TERMINOLOGY_INDEX === 'true') {
    await writeCanonicalIndex(rootDirectories, fingerprint, built, canPublish);
  }
  return built;
}

/** Build-time indexes of immutable stores remain useful beside a changing writable cache. */
async function combineRootIndexes(
  roots: readonly string[], fingerprint: CanonicalIndexFingerprint,
): Promise<BuiltIndex | null> {
  const combined: BuiltIndex = { byCanonical: new Map(), opaquePackages: new Set() };
  for (const [offset, root] of roots.entries()) {
    const basis = [fingerprint[offset]];
    const stored = await readCanonicalIndex([root], basis);
    const part = stored ?? await buildIndex([root], true);
    if (!part) {
      // A nonempty root that could not be indexed must keep the normal scan fallback.
      if (basis[0].packages.length) return null;
      continue;
    }
    for (const opaque of part.opaquePackages) combined.opaquePackages.add(opaque);
    for (const [canonical, declarations] of part.byCanonical) {
      const existing = combined.byCanonical.get(canonical) ?? [];
      for (const declaration of declarations) if (!declares(existing, declaration)) existing.push(declaration);
      combined.byCanonical.set(canonical, existing);
      if (combined.byCanonical.size > MAX_INDEXED_CANONICALS) return null;
    }
  }
  return combined.byCanonical.size ? combined : null;
}

/** Explicit package preparation; runtime lookup keeps the same manifest and source selection checks. */
export async function preparePackageCanonicalIndex(root: string, signal?: AbortSignal): Promise<number> {
  signal?.throwIfAborted();
  const roots = [path.resolve(root)];
  const before = await canonicalIndexFingerprint(roots);
  const built = await buildIndex(roots);
  signal?.throwIfAborted();
  const after = await canonicalIndexFingerprint(roots);
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Packages changed during canonical index preparation');
  if (built) await writeCanonicalIndex(roots, after, built, () => !signal?.aborted);
  signal?.throwIfAborted();
  return built?.byCanonical.size ?? 0;
}

const BUILD_INDEX_CONCURRENCY = 16;

async function buildIndex(rootDirectories: readonly string[], allowEmpty = false): Promise<BuiltIndex | null> {
  const byCanonical = new Map<string, CanonicalDeclaration[]>();
  const opaquePackages = new Set<string>();
  let canonicals = 0;

  for (const rootDir of rootDirectories) {
    const entries = (await readEntries(rootDir, 'PackageCanonicalIndex'))
      .sort((left, right) => left.name.localeCompare(right.name));
    for (let offset = 0; offset < entries.length; offset += BUILD_INDEX_CONCURRENCY) {
      const chunk = entries.slice(offset, offset + BUILD_INDEX_CONCURRENCY);
      const chunkResults = await Promise.all(chunk.map(async entry => {
        const packageRoot = await resolvePackageRoot(rootDir, entry);
        if (!packageRoot) return null;
        return {
          name: entry.name,
          resolved: await readPackageDeclarations(packageRoot, entry.name),
        };
      }));

      for (const item of chunkResults) {
        if (!item) continue;
        if (!item.resolved) {
          opaquePackages.add(item.name);
          continue;
        }
        for (const [key, declaration] of item.resolved) {
          const declarations = byCanonical.get(key);
          if (declarations) {
            if (!declares(declarations, declaration)) declarations.push(declaration);
            continue;
          }
          byCanonical.set(key, [declaration]);
          canonicals += 1;
          if (canonicals > MAX_INDEXED_CANONICALS) {
            logger.info('[PackageCanonicalIndex] Store holds more canonicals than the index covers');
            return null;
          }
        }
      }
    }
  }

  if (byCanonical.size === 0 && !allowEmpty) return null;
  return { byCanonical, opaquePackages };
}

/**
 * The bundled store is reachable through a symlinked second root and its
 * packages are installed in `~/.fhir/packages` as well, so one package is
 * enumerated two or three times. The declarations are identical and the reader
 * resolves the package by name across roots, so keeping the repeats only made
 * the stored index three times larger and read the same file three times.
 */
function declares(declarations: CanonicalDeclaration[], candidate: CanonicalDeclaration): boolean {
  return declarations.some(declaration =>
    declaration.packageName === candidate.packageName
    && declaration.filename === candidate.filename
    && declaration.version === candidate.version);
}

async function readEntries(directory: string, operation: string): Promise<Dirent[]> {
  try {
    return await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    reportUnreadablePackageStore(operation, directory, error);
    return [];
  }
}

// Dirent.isDirectory() is false for a symlink, and the bundled stores use them.
async function resolvePackageRoot(rootDir: string, entry: Dirent): Promise<string | null> {
  const base = path.join(rootDir, entry.name);
  if (!entry.isDirectory() && !entry.isSymbolicLink()) return null;
  for (const candidate of [path.join(base, 'package'), base]) {
    try {
      if ((await fs.stat(candidate)).isDirectory()) return candidate;
    } catch { /* try the next layout */ }
  }
  return null;
}
