import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { compareVersions } from './canonical-pinner.js';

export const MAX_PACKAGE_CLOSURE_SIZE = 128;
const MAX_PACKAGE_MANIFEST_BYTES = 1024 * 1024;
const MAX_INTEGRITY_FILE_BYTES = 16 * 1024;
const SAFE_CLOSURE_PKG_ID_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/;
const SAFE_CLOSURE_PKG_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/;
const FLOATING_CLOSURE_VERSIONS = new Set(['current', 'dev', 'latest']);
const FORBIDDEN_CLOSURE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SHA256_DIGEST_RE = /^[a-f0-9]{64}$/;

export interface ResolvedPackageClosureEntry {
  id: string;
  version: string;
  pin: string;
  direct: boolean;
  dependencies: Record<string, string>;
  manifestSha256?: string;
  tarballSha256?: string;
}

export interface PackageDependencyClosureOptions {
  searchPaths: readonly string[];
  maxPackages?: number;
  tarballDigests?: Readonly<Record<string, string>>;
}

export interface PackageDependencyClosureResult {
  packages: ResolvedPackageClosureEntry[];
  missingPackages: string[];
  closureSha256: string;
  truncated: boolean;
}

export interface PackageClosureLockfile<TFhirVersion extends string = string> {
  schema: 'records.validator.cli-package-lock.v1';
  lockVersion: 1;
  validatorVersion: string;
  fhirVersion: TFhirVersion;
  closureSha256: string;
  rootPackages: string[];
  packages: ResolvedPackageClosureEntry[];
  missingPackages?: string[];
  truncated?: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidClosurePackageName(value: string): boolean {
  return !FORBIDDEN_CLOSURE_KEYS.has(value)
    && SAFE_CLOSURE_PKG_ID_RE.test(value)
    && !value.includes('..')
    && !value.endsWith('.')
    && !value.includes('#');
}

function isValidClosurePackageVersion(value: string): boolean {
  return SAFE_CLOSURE_PKG_VERSION_RE.test(value)
    && !value.includes('..')
    && !value.includes('#');
}

interface InspectedPackageManifest {
  manifestSha256: string;
  dependencies: Record<string, string>;
  tarballSha256?: string;
}

function inspectInstalledPackageManifest(
  id: string,
  version: string,
  searchPaths: readonly string[],
): InspectedPackageManifest | null {
  const dirName = `${id}#${version}`;
  for (const root of searchPaths) {
    const resolvedRoot = path.resolve(root);
    const pkgDir = path.resolve(resolvedRoot, dirName);
    if (path.dirname(pkgDir) !== resolvedRoot || !fs.existsSync(pkgDir)) continue;

    for (const manifestPath of [path.join(pkgDir, 'package', 'package.json'), path.join(pkgDir, 'package.json')]) {
      let stat: fs.Stats;
      try {
        stat = fs.statSync(manifestPath);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size > MAX_PACKAGE_MANIFEST_BYTES) continue;

      let manifestBytes: Buffer;
      let parsed: unknown;
      try {
        manifestBytes = fs.readFileSync(manifestPath);
        parsed = JSON.parse(manifestBytes.toString('utf8'));
      } catch {
        continue;
      }
      if (!isPlainRecord(parsed)) continue;
      if (typeof parsed.name === 'string' && parsed.name !== id) continue;
      if (typeof parsed.version === 'string' && parsed.version !== version) continue;

      const dependencies: Record<string, string> = {};
      if (isPlainRecord(parsed.dependencies)) {
        const sortedDeps = Object.entries(parsed.dependencies).sort(([a], [b]) => a.localeCompare(b));
        for (const [depId, rawDepVer] of sortedDeps) {
          if (typeof rawDepVer !== 'string') continue;
          const depVer = rawDepVer.trim();
          if (
            !FLOATING_CLOSURE_VERSIONS.has(depVer.toLowerCase())
            && isValidClosurePackageName(depId)
            && isValidClosurePackageVersion(depVer)
          ) {
            Object.defineProperty(dependencies, depId, {
              value: depVer,
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
        }
      }

      let tarballSha256: string | undefined;
      const integrityPath = path.join(pkgDir, '.integrity.json');
      try {
        const integrityStat = fs.statSync(integrityPath);
        if (integrityStat.isFile() && integrityStat.size <= MAX_INTEGRITY_FILE_BYTES) {
          const integrity = JSON.parse(fs.readFileSync(integrityPath, 'utf8')) as unknown;
          if (isPlainRecord(integrity) && typeof integrity.sha256 === 'string' && SHA256_DIGEST_RE.test(integrity.sha256)) {
            tarballSha256 = integrity.sha256;
          }
        }
      } catch {
        /* optional CAS integrity file */
      }

      return {
        manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),
        dependencies,
        ...(tarballSha256 ? { tarballSha256 } : {}),
      };
    }
  }
  return null;
}

/**
 * Deterministically resolve the transitive `package.json` `dependencies`
 * closure of pinned root packages using BFS capped at `MAX_PACKAGE_CLOSURE_SIZE` (128),
 * recording SHA-256 manifest and optional tarball integrity digests.
 */
export function resolveTransitivePackageClosure(
  rootPins: Readonly<Record<string, string>>,
  options: PackageDependencyClosureOptions,
): PackageDependencyClosureResult {
  const maxPackages = Math.min(
    Math.max(1, options.maxPackages ?? MAX_PACKAGE_CLOSURE_SIZE),
    MAX_PACKAGE_CLOSURE_SIZE,
  );
  const directPins = new Set<string>();
  const queue: Array<{ id: string; version: string; direct: boolean }> = [];

  const sortedRoots = Object.entries(rootPins).sort(
    ([idA, verA], [idB, verB]) => idA.localeCompare(idB) || compareVersions(verA, verB),
  );
  for (const [id, rawVersion] of sortedRoots) {
    const version = typeof rawVersion === 'string' ? rawVersion.trim() : '';
    if (!isValidClosurePackageName(id) || !isValidClosurePackageVersion(version)) {
      throw new Error(`Unsafe package pin '${String(id)}#${String(rawVersion)}'`);
    }
    const pin = `${id}#${version}`;
    directPins.add(pin);
    queue.push({ id, version, direct: true });
  }

  const entriesByPin = new Map<string, ResolvedPackageClosureEntry>();
  const missingSet = new Set<string>();
  let truncated = false;

  while (queue.length > 0) {
    const current = queue.shift()!;
    const pin = `${current.id}#${current.version}`;
    if (entriesByPin.has(pin) || missingSet.has(pin)) continue;

    const inspected = inspectInstalledPackageManifest(current.id, current.version, options.searchPaths);
    const rawTarballDigest = options.tarballDigests && Object.hasOwn(options.tarballDigests, pin)
      ? options.tarballDigests[pin]
      : undefined;
    const suppliedTarballSha = typeof rawTarballDigest === 'string' && SHA256_DIGEST_RE.test(rawTarballDigest)
      ? rawTarballDigest
      : undefined;

    if (!inspected && !current.direct && !suppliedTarballSha) {
      missingSet.add(pin);
      continue;
    }

    if (entriesByPin.size >= maxPackages) {
      truncated = true;
      break;
    }

    const tarballSha256 = inspected?.tarballSha256 ?? suppliedTarballSha;
    entriesByPin.set(pin, {
      id: current.id,
      version: current.version,
      pin,
      direct: directPins.has(pin),
      dependencies: inspected?.dependencies ?? {},
      ...(inspected?.manifestSha256 ? { manifestSha256: inspected.manifestSha256 } : {}),
      ...(tarballSha256 ? { tarballSha256 } : {}),
    });

    if (inspected) {
      for (const [depId, depVer] of Object.entries(inspected.dependencies)) {
        const depPin = `${depId}#${depVer}`;
        if (!entriesByPin.has(depPin) && !missingSet.has(depPin)) {
          queue.push({ id: depId, version: depVer, direct: false });
        }
      }
    }
  }

  const packages = [...entriesByPin.values()].sort(
    (a, b) => a.id.localeCompare(b.id) || compareVersions(a.version, b.version),
  );
  const missingPackages = [...missingSet].sort((a, b) => a.localeCompare(b));
  const closureSha256 = createHash('sha256').update(JSON.stringify(packages)).digest('hex');

  return {
    packages,
    missingPackages,
    closureSha256,
    truncated,
  };
}

export function writePackageClosureLockfile<TFhirVersion extends string>(
  lockfilePath: string,
  params: {
    rootPins: Readonly<Record<string, string>>;
    fhirVersion: TFhirVersion;
    validatorVersion: string;
    closure: PackageDependencyClosureResult;
  },
): PackageClosureLockfile<TFhirVersion> {
  if (!lockfilePath || !lockfilePath.trim() || lockfilePath.includes('\0')) {
    throw new Error('Invalid lockfile output path');
  }
  const resolvedTarget = path.resolve(lockfilePath);
  if (resolvedTarget.split(path.sep).includes('.git')) {
    throw new Error('Refusing to write lockfile inside a .git directory');
  }
  try {
    const existing = fs.lstatSync(resolvedTarget);
    if (existing.isSymbolicLink()) throw new Error(`Refusing to overwrite symbolic link '${resolvedTarget}'`);
    if (existing.isDirectory()) throw new Error(`Lockfile target '${resolvedTarget}' is a directory`);
    if (!existing.isFile()) throw new Error(`Lockfile target '${resolvedTarget}' is not a regular file`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  const parentDir = path.dirname(resolvedTarget);
  fs.mkdirSync(parentDir, { recursive: true });
  if (!fs.statSync(parentDir).isDirectory()) {
    throw new Error(`Lockfile parent '${parentDir}' is not a directory`);
  }

  const rootPackages = Object.entries(params.rootPins)
    .map(([id, version]) => `${id}#${version}`)
    .sort((a, b) => a.localeCompare(b));
  const lockfile: PackageClosureLockfile<TFhirVersion> = {
    schema: 'records.validator.cli-package-lock.v1',
    lockVersion: 1,
    validatorVersion: params.validatorVersion,
    fhirVersion: params.fhirVersion,
    closureSha256: params.closure.closureSha256,
    rootPackages,
    packages: params.closure.packages,
    ...(params.closure.missingPackages.length > 0 ? { missingPackages: params.closure.missingPackages } : {}),
    ...(params.closure.truncated ? { truncated: true } : {}),
  };

  const tempPath = path.join(parentDir, `.records-lock.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(lockfile, null, 2)}\n`, { encoding: 'utf8', mode: 0o644, flag: 'wx' });
    fs.renameSync(tempPath, resolvedTarget);
  } catch (err) {
    try { fs.rmSync(tempPath, { force: true }); } catch { /* best-effort temp cleanup */ }
    throw err;
  }
  return lockfile;
}
