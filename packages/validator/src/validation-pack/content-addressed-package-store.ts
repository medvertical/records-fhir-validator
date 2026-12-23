import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as tar from 'tar';
import {
  MAX_ARCHIVE_ENTRIES,
  MAX_ARCHIVE_TOTAL_BYTES,
  isIgnorablePackageArchiveMetadata,
  isSafePackageArchiveEntry,
  isSafePackageId,
  isSafePackageVersion,
} from '../package/package-artifact-policy.js';
import { resolveDefaultBundledProfilesPath } from '../core/sd-loader-bundled-path.js';

export interface StoredPackageArtifact {
  id: string;
  version: string;
  sha256: string;
  artifactDir: string;
  packageDir: string;
  reused: boolean;
}

export interface MaterializedPackView {
  viewKey: string;
  viewDir: string;
  packageCount: number;
}

interface StoredIntegrityManifest {
  id: string;
  version: string;
  sha256: string;
  extractedAt: string;
  indexed?: boolean;
}

const SHA256_PATTERN = /^[a-f0-9]{64}$/;

export function sha256Buffer(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function assertValidSha256(value: string): void {
  if (!SHA256_PATTERN.test(value)) {
    throw new Error(`Invalid package sha256 digest: ${value}`);
  }
}

function assertSafePackageIdentity(id: string, version: string): void {
  if (!isSafePackageId(id) || !isSafePackageVersion(version)) {
    throw new Error(`Unsafe package identity: ${id}#${version}`);
  }
}

/**
 * Store a FHIR package `.tgz` into a content-addressed directory:
 *   `<storeRoot>/by-sha256/<sha256>/package/...`
 *
 * Different builds of the same `name#version` (e.g. a gematik snapshot-enriched
 * package vs. a Simplifier differential-only package) have distinct digests and
 * never collide.
 */
export async function storePackageArchive(params: {
  storeRoot: string;
  id: string;
  version: string;
  tgzBytes: Uint8Array;
  expectedSha256?: string;
}): Promise<StoredPackageArtifact> {
  const { storeRoot, id, version, tgzBytes, expectedSha256 } = params;
  assertSafePackageIdentity(id, version);
  const sha256 = sha256Buffer(tgzBytes);
  if (expectedSha256 && expectedSha256 !== sha256) {
    throw new Error(`Package archive sha256 mismatch for ${id}#${version}: expected ${expectedSha256}, got ${sha256}`);
  }

  const byShaDir = path.join(storeRoot, 'by-sha256');
  const artifactDir = path.join(byShaDir, sha256);
  const packageDir = path.join(artifactDir, 'package');
  const integrityPath = path.join(artifactDir, '.integrity.json');

  const existing = await readIntegrityManifest(integrityPath);
  if (existing && existing.sha256 === sha256 && await directoryExists(packageDir)) {
    if (!existing.indexed) {
      await ensurePackageIndexJson(packageDir);
      await fs.writeFile(integrityPath, `${JSON.stringify({ ...existing, indexed: true }, null, 2)}\n`, 'utf8');
    }
    return { id, version, sha256, artifactDir, packageDir, reused: true };
  }

  await fs.mkdir(byShaDir, { recursive: true });
  const stagingDir = path.join(byShaDir, `.staging-${sha256.slice(0, 12)}-${randomBytes(4).toString('hex')}`);
  await fs.mkdir(stagingDir, { recursive: true });

  try {
    await extractBoundedTarball(tgzBytes, stagingDir);
    const stagedPackageDir = path.join(stagingDir, 'package');
    if (!await directoryExists(stagedPackageDir)) {
      // Some archives unpack directly at root instead of `package/`; normalize layout.
      await normalizeFlatPackageLayout(stagingDir, stagedPackageDir);
    }
    await ensurePackageIndexJson(stagedPackageDir);
    const manifest: StoredIntegrityManifest = {
      id,
      version,
      sha256,
      extractedAt: new Date().toISOString(),
      indexed: true,
    };
    await fs.writeFile(path.join(stagingDir, '.integrity.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    try {
      await fs.rename(stagingDir, artifactDir);
    } catch (error: unknown) {
      if (await directoryExists(packageDir)) {
        await fs.rm(stagingDir, { recursive: true, force: true });
        return { id, version, sha256, artifactDir, packageDir, reused: true };
      }
      throw error;
    }

    return { id, version, sha256, artifactDir, packageDir, reused: false };
  } catch (error) {
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

const CORE_PACKAGE_BY_RELEASE: Record<'R4' | 'R5' | 'R6', { id: string; version: string }> = {
  R4: { id: 'hl7.fhir.r4.core', version: '4.0.1' },
  R5: { id: 'hl7.fhir.r5.core', version: '5.0.0' },
  R6: { id: 'hl7.fhir.r6.core', version: '6.0.0-ballot4' },
};

async function linkIdempotentDir(targetDir: string, linkPath: string): Promise<void> {
  try {
    const existing = await fs.readlink(linkPath);
    if (existing === targetDir) return;
    await fs.rm(linkPath, { recursive: true, force: true });
  } catch {
    // Link absent; create below.
  }
  await fs.symlink(targetDir, linkPath, 'dir').catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
}

/**
 * Materialize an isolated FHIR package store view for a compiled pack:
 *   `<storeRoot>/views/<packId>-<viewKey>/<id>#<version> -> ../../by-sha256/<sha256>`
 * Also links the single matching core FHIR package when available so core R4/R5/R6
 * ValueSets remain resolvable without exposing unrelated bundled IGs.
 */
export async function materializePackPackageView(params: {
  storeRoot: string;
  packId: string;
  packages: ReadonlyArray<{ id: string; version: string; sha256: string }>;
  fhirVersion?: 'R4' | 'R5' | 'R6';
  includeBundledCorePackage?: boolean;
}): Promise<MaterializedPackView> {
  const { storeRoot, packId, packages, fhirVersion = 'R4', includeBundledCorePackage = true } = params;
  if (!/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(packId)) {
    throw new Error(`Unsafe packId '${packId}'`);
  }
  const normalized = [...packages]
    .map(pkg => {
      assertSafePackageIdentity(pkg.id, pkg.version);
      assertValidSha256(pkg.sha256);
      return pkg;
    })
    .sort((left, right) => left.id.localeCompare(right.id) || left.version.localeCompare(right.version));

  const viewKey = createHash('sha256')
    .update(JSON.stringify({
      fhirVersion,
      includeBundledCorePackage,
      packages: normalized.map(pkg => `${pkg.id}#${pkg.version}@${pkg.sha256}`),
    }))
    .digest('hex');
  const viewsRoot = path.join(storeRoot, 'views');
  const viewDir = path.join(viewsRoot, `${packId}-${viewKey.slice(0, 16)}`);

  await fs.mkdir(viewDir, { recursive: true });
  for (const pkg of normalized) {
    const targetDir = path.join(storeRoot, 'by-sha256', pkg.sha256);
    if (!await directoryExists(path.join(targetDir, 'package'))) {
      throw new Error(`Content-addressed package missing from store: ${pkg.id}#${pkg.version}@${pkg.sha256}`);
    }
    const linkPath = path.join(viewDir, `${pkg.id}#${pkg.version}`);
    await linkIdempotentDir(path.relative(viewDir, targetDir), linkPath);
  }

  if (includeBundledCorePackage) {
    const core = CORE_PACKAGE_BY_RELEASE[fhirVersion];
    const alreadyPresent = normalized.some(pkg => pkg.id === core.id);
    const bundledRoot = resolveDefaultBundledProfilesPath();
    if (!alreadyPresent && bundledRoot) {
      const coreDir = path.join(bundledRoot, `${core.id}#${core.version}`);
      if (await directoryExists(path.join(coreDir, 'package'))) {
        await linkIdempotentDir(coreDir, path.join(viewDir, `${core.id}#${core.version}`));
      }
    }
  }

  return { viewKey, viewDir, packageCount: normalized.length };
}

async function extractBoundedTarball(tgzBytes: Uint8Array, destination: string): Promise<void> {
  const tempTarball = path.join(destination, '.temp-tarball.tgz');
  await fs.writeFile(tempTarball, tgzBytes);
  try {
    const audit = { entryCount: 0, totalBytes: 0, unsafeEntryFound: false };
    await tar.extract({
      file: tempTarball,
      cwd: destination,
      strict: true,
      preservePaths: false,
      preserveOwner: false,
      filter: (entryPath, entry) => {
        const entryType = 'type' in entry ? entry.type : undefined;
        const entrySize = typeof entry.size === 'number' ? entry.size : undefined;
        audit.entryCount += 1;
        audit.totalBytes += entrySize ?? 0;
        if (isIgnorablePackageArchiveMetadata(entryPath, entryType, entrySize)) return false;
        if (
          audit.entryCount > MAX_ARCHIVE_ENTRIES
          || audit.totalBytes > MAX_ARCHIVE_TOTAL_BYTES
          || !isSafePackageArchiveEntry(entryPath, entryType, entrySize)
        ) {
          audit.unsafeEntryFound = true;
          return false;
        }
        return true;
      },
    });
    if (audit.unsafeEntryFound) {
      throw new Error('Package archive contains an unsafe entry or exceeds safety bounds');
    }
  } finally {
    await fs.rm(tempTarball, { force: true }).catch(() => undefined);
  }
}

async function ensurePackageIndexJson(packageDir: string): Promise<void> {
  const indexPath = path.join(packageDir, '.index.json');
  try {
    if ((await fs.stat(indexPath)).isFile()) return;
  } catch {
    // Package omitted `.index.json`; synthesize a standard FHIR index so
    // non-prefixed ValueSet/CodeSystem/StructureDefinition files resolve.
  }
  const entries = (await fs.readdir(packageDir)).sort();
  const files: Array<{
    filename: string;
    resourceType: string;
    id?: string;
    url?: string;
    version?: string;
    kind?: string;
    type?: string;
  }> = [];
  for (const filename of entries) {
    if (!filename.endsWith('.json') || filename === 'package.json' || filename.startsWith('.')) continue;
    const fullPath = path.join(packageDir, filename);
    try {
      const info = await fs.stat(fullPath);
      if (!info.isFile() || info.size > 16 * 1024 * 1024) continue;
      const parsed = JSON.parse(await fs.readFile(fullPath, 'utf8')) as Record<string, unknown>;
      if (typeof parsed.resourceType !== 'string' || !parsed.resourceType) continue;
      files.push({
        filename,
        resourceType: parsed.resourceType,
        ...(typeof parsed.id === 'string' ? { id: parsed.id } : {}),
        ...(typeof parsed.url === 'string' ? { url: parsed.url } : {}),
        ...(typeof parsed.version === 'string' ? { version: parsed.version } : {}),
        ...(typeof parsed.kind === 'string' ? { kind: parsed.kind } : {}),
        ...(typeof parsed.type === 'string' ? { type: parsed.type } : {}),
      });
    } catch {
      // Ignore non-FHIR or unreadable JSON files.
    }
  }
  await fs.writeFile(indexPath, JSON.stringify({ 'index-version': 1, files }), 'utf8');
}

async function normalizeFlatPackageLayout(stagingDir: string, packageDir: string): Promise<void> {
  const entries = await fs.readdir(stagingDir);
  await fs.mkdir(packageDir, { recursive: true });
  for (const entry of entries) {
    if (entry === 'package' || entry === '.integrity.json') continue;
    await fs.rename(path.join(stagingDir, entry), path.join(packageDir, entry));
  }
}

async function readIntegrityManifest(manifestPath: string): Promise<StoredIntegrityManifest | null> {
  try {
    const raw = await fs.readFile(manifestPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<StoredIntegrityManifest>;
    if (typeof parsed.sha256 === 'string' && SHA256_PATTERN.test(parsed.sha256)) {
      return parsed as StoredIntegrityManifest;
    }
    return null;
  } catch {
    return null;
  }
}

async function directoryExists(target: string): Promise<boolean> {
  try {
    return (await fs.stat(target)).isDirectory();
  } catch {
    return false;
  }
}
