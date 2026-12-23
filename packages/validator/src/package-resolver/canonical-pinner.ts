import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface PinnedCanonical {
  url: string;
  version: string;
  sourcePackage: string;
  resolvedBy: 'status-active' | 'terminology-priority' | 'core-priority' | 'version-highest' | 'override-pin' | 'only-candidate';
}

export interface CanonicalCandidate {
  url: string;
  version: string;
  sourcePackage: string;
  status?: 'active' | 'draft' | 'retired' | 'unknown';
  content?: string;
  hasExpansion?: boolean;
  hasCompose?: boolean;
}

export interface LockFile {
  version: 1;
  generatedAt: string;
  generatedBy: string;
  algorithm: 'community-standard-v1';
  packages: string[];
  pinnedCanonicals: Record<string, PinnedCanonical>;
  treeShakenCount: number;
  totalCanonicals: number;
  retainedCanonicals: number;
  overrides: PinOverride[];
}

export type PinOverrideAction = 'skip' | 'pin' | 'replace';

export interface PinOverride {
  action: PinOverrideAction;
  package?: string;
  canonical?: string;
  version?: string;
  replaceWith?: string;
}

export type VersionAlgorithm = 'semver' | 'integer' | 'date' | 'alphabetic';

export function generateLockFile(
  pinned: Map<string, PinnedCanonical>,
  packages: string[],
  overrides: PinOverride[],
  totalBeforeShaking: number,
  appVersion: string,
): LockFile {
  const pinnedObj: Record<string, PinnedCanonical> = Object.create(null) as Record<string, PinnedCanonical>;
  for (const [key, value] of pinned) {
    Object.defineProperty(pinnedObj, key, {
      configurable: true,
      enumerable: true,
      value,
      writable: true,
    });
  }

  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    generatedBy: `Records ${appVersion}`,
    algorithm: 'community-standard-v1',
    packages: [...packages].sort(),
    pinnedCanonicals: pinnedObj,
    treeShakenCount: totalBeforeShaking - pinned.size,
    totalCanonicals: totalBeforeShaking,
    retainedCanonicals: pinned.size,
    overrides,
  };
}

export function lockFileHash(lockFile: LockFile): string {
  const { generatedAt: _, generatedBy: __, ...stable } = lockFile;
  return createHash('sha256')
    .update(JSON.stringify(stable))
    .digest('hex')
    .substring(0, 16);
}

/**
 * Resource types whose `url` field is the canonical the validator
 * resolves at runtime. Everything else (Bundle, Patient, examples) is
 * skipped so we don't pollute the candidate map with non-canonical
 * resources.
 */
const CANONICAL_RESOURCE_TYPES = new Set([
  'StructureDefinition',
  'ValueSet',
  'CodeSystem',
  'ConceptMap',
  'NamingSystem',
  'SearchParameter',
  'OperationDefinition',
  'CapabilityStatement',
  'ImplementationGuide',
  'MessageDefinition',
  'GraphDefinition',
  'Questionnaire',
  'ActivityDefinition',
  'PlanDefinition',
  'Library',
  'Measure',
]);

const VALID_STATUS = new Set(['active', 'draft', 'retired', 'unknown']);
const MAX_CANONICAL_FILE_BYTES = 64 * 1024 * 1024;
const MAX_CANONICAL_URL_LENGTH = 4_096;
const MAX_VERSION_LENGTH = 255;

export interface CollectorOptions {
  /** Package search root list in priority order. */
  searchPaths: string[];
  /** When set, the collector skips packages it cannot find on disk silently. */
  skipMissing?: boolean;
  /** Include the installed dependency closure declared by each package manifest. */
  includeDependencies?: boolean;
}

export interface CollectorResult {
  candidatesByUrl: Map<string, CanonicalCandidate[]>;
  /** Total number of candidate entries (sum across all URLs) before any pinning. */
  totalCandidates: number;
  /** Packages that were requested but could not be located on disk. */
  missingPackages: string[];
  /** Packages that were located but contained no canonical resources. */
  emptyPackages: string[];
}

/**
 * Resolve `name#version` to an absolute package directory under one of
 * the configured search roots. Returns `null` if no root contains the
 * package.
 */
function resolvePackageDir(packageId: string, searchPaths: string[]): string | null {
  if (!isSafePackageId(packageId)) return null;

  for (const root of searchPaths) {
    const candidate = resolveContainedDirectory(root, packageId, 'package');
    if (candidate) {
      return candidate;
    }
    // Some packages place the resources at the root, not under `package/`.
    const flat = resolveContainedDirectory(root, packageId);
    if (flat) {
      const flatHasPackageJson = fs.existsSync(path.join(flat, 'package.json'));
      if (flatHasPackageJson) return flat;
    }
  }
  return null;
}

function isSafePackageId(packageId: string): boolean {
  if (!packageId || packageId.length > 255 || packageId.includes('\0') || path.isAbsolute(packageId)) {
    return false;
  }
  return packageId.split(/[\\/]/).every(segment => segment !== '' && segment !== '.' && segment !== '..');
}

function resolveContainedDirectory(root: string, ...segments: string[]): string | null {
  try {
    const realRoot = fs.realpathSync(root);
    const candidate = path.join(realRoot, ...segments);
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory()) return null;

    const realCandidate = fs.realpathSync(candidate);
    const relative = path.relative(realRoot, realCandidate);
    if (relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
      return realCandidate;
    }
  } catch {
    return null;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readDependencyPackageIds(dir: string): string[] {
  const manifestPath = path.join(dir, 'package.json');
  if (!fs.existsSync(manifestPath)) return [];
  const manifest: unknown = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
  if (!isRecord(manifest) || manifest.dependencies === undefined) return [];
  if (!isRecord(manifest.dependencies)) throw new Error(`Invalid package dependencies: ${manifestPath}`);
  return Object.entries(manifest.dependencies).sort(([a], [b]) => a.localeCompare(b)).map(([name, version]) => {
    if (typeof version !== 'string' || !version.trim() || !isSafePackageId(`${name}#${version}`)) {
      throw new Error(`Invalid package dependency ${name}: ${manifestPath}`);
    }
    return `${name}#${version}`;
  });
}

/** Read one JSON file and emit a CanonicalCandidate if it carries a canonical URL. */
function readCandidate(filePath: string, sourcePackage: string): CanonicalCandidate | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const rt = parsed.resourceType;
  if (typeof rt !== 'string' || !CANONICAL_RESOURCE_TYPES.has(rt)) return null;
  const url = parsed.url;
  const version = parsed.version;
  if (
    typeof url !== 'string'
    || !url.trim()
    || url.length > MAX_CANONICAL_URL_LENGTH
    || typeof version !== 'string'
    || !version.trim()
    || version.length > MAX_VERSION_LENGTH
  ) return null;

  const status = typeof parsed.status === 'string' && VALID_STATUS.has(parsed.status)
    ? (parsed.status as CanonicalCandidate['status'])
    : 'unknown';

  const result: CanonicalCandidate = {
    url,
    version,
    sourcePackage,
    status,
  };
  if (typeof parsed.content === 'string') result.content = parsed.content;
  if (isRecord(parsed.expansion)) result.hasExpansion = true;
  if (isRecord(parsed.compose)) result.hasCompose = true;
  return result;
}

/**
 * Walk the given `package/` directory non-recursively (HL7 NPM
 * convention places all resources at the top level) and collect
 * canonical candidates. Returns the candidates plus a flag indicating
 * whether the package contributed any.
 */
function collectFromPackageDir(
  dir: string,
  sourcePackage: string,
): { candidates: CanonicalCandidate[]; nonEmpty: boolean } {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return { candidates: [], nonEmpty: false };
  }

  const candidates: CanonicalCandidate[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    if (entry === 'package.json' || entry === '.index.json') continue;
    const full = path.join(dir, entry);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > MAX_CANONICAL_FILE_BYTES) continue;

    const candidate = readCandidate(full, sourcePackage);
    if (candidate) candidates.push(candidate);
  }

  return { candidates, nonEmpty: candidates.length > 0 };
}

/**
 * Top-level collector. Given a list of `name#version` package ids,
 * returns the candidate map ready for `pinCanonicals()`.
 */
export function collectCanonicalCandidates(
  packages: string[],
  options: CollectorOptions,
): CollectorResult {
  const searchPaths = options.searchPaths;
  const candidatesByUrl = new Map<string, CanonicalCandidate[]>();
  const missingPackages: string[] = [];
  const emptyPackages: string[] = [];
  let totalCandidates = 0;

  const queue = [...packages];
  const visited = new Set<string>();
  for (const pkg of queue) {
    if (visited.has(pkg)) continue;
    visited.add(pkg);
    const dir = resolvePackageDir(pkg, searchPaths);
    if (!dir) {
      missingPackages.push(pkg);
      continue;
    }

    if (options.includeDependencies) queue.push(...readDependencyPackageIds(dir));

    const { candidates, nonEmpty } = collectFromPackageDir(dir, pkg);
    if (!nonEmpty) {
      emptyPackages.push(pkg);
      continue;
    }

    for (const c of candidates) {
      const list = candidatesByUrl.get(c.url) ?? [];
      list.push(c);
      candidatesByUrl.set(c.url, list);
      totalCandidates++;
    }
  }

  return { candidatesByUrl, totalCandidates, missingPackages, emptyPackages };
}

export interface CanonicalGraph {
  outgoingRefs: Map<string, Set<string>>;
}

export function treeShake(
  pinned: Map<string, PinnedCanonical>,
  roots: string[],
  graph: CanonicalGraph,
): Map<string, PinnedCanonical> {
  if (roots.length === 0) return pinned;

  const retained = new Set<string>();
  const queue = [...roots];

  while (queue.length > 0) {
    const url = queue.pop()!;

    // Find all pinned entries matching this URL (any version)
    for (const [key, entry] of pinned) {
      if (entry.url === url && !retained.has(key)) {
        retained.add(key);

        // Walk outgoing references from this canonical
        const refs = graph.outgoingRefs.get(url);
        if (refs) {
          for (const ref of refs) {
            queue.push(ref);
          }
        }
      }
    }
  }

  const result = new Map<string, PinnedCanonical>();
  for (const [key, entry] of pinned) {
    if (retained.has(key)) {
      result.set(key, entry);
    }
  }

  return result;
}

/**
 * Extract outgoing canonical references from a FHIR resource JSON.
 * Checks fields that contain canonical references per the FHIR spec:
 * - StructureDefinition: baseDefinition, type, targetProfile, profile
 * - ValueSet: compose.include[].system, compose.include[].valueSet
 * - CodeSystem: valueSet
 * - SearchParameter: base, expression
 */
export function extractOutgoingRefs(resource: Record<string, unknown>): string[] {
  const refs: string[] = [];

  function collectCanonicals(obj: unknown, depth: number): void {
    if (depth > 10) return;
    if (obj === null || obj === undefined) return;

    if (typeof obj === 'string') {
      // Canonical URLs look like http(s)://... — skip plain strings
      if (obj.startsWith('http://') || obj.startsWith('https://')) {
        // Strip version suffix for the reference (pinning adds it back)
        const bare = obj.split('|')[0];
        refs.push(bare);
      }
      return;
    }

    if (Array.isArray(obj)) {
      for (const item of obj) collectCanonicals(item, depth + 1);
      return;
    }

    if (typeof obj === 'object') {
      const record = obj as Record<string, unknown>;
      // Only walk fields known to contain canonical references
      const canonicalFields = [
        'baseDefinition', 'targetProfile', 'profile', 'valueSet',
        'system', 'reference', 'url', 'canonical',
      ];
      for (const field of canonicalFields) {
        if (field in record) collectCanonicals(record[field], depth + 1);
      }
      // Walk nested structures
      if (record.type && Array.isArray(record.type)) collectCanonicals(record.type, depth + 1);
      if (record.element && Array.isArray(record.element)) {
        for (const el of record.element as Record<string, unknown>[]) {
          if (el.type) collectCanonicals(el.type, depth + 1);
          if (el.binding) collectCanonicals(el.binding, depth + 1);
        }
      }
      if (record.compose) collectCanonicals(record.compose, depth + 1);
      if (record.include && Array.isArray(record.include)) collectCanonicals(record.include, depth + 1);
      if (record.exclude && Array.isArray(record.exclude)) collectCanonicals(record.exclude, depth + 1);
      if (record.extension && Array.isArray(record.extension)) collectCanonicals(record.extension, depth + 1);
      if (record.differential) collectCanonicals(record.differential, depth + 1);
      if (record.snapshot) collectCanonicals(record.snapshot, depth + 1);
    }
  }

  collectCanonicals(resource, 0);

  // Deduplicate
  return [...new Set(refs)];
}

const SEMVER_REGEX = /^(\d+)\.(\d+)\.(\d+)(?:-([a-zA-Z0-9.-]+))?(?:\+[a-zA-Z0-9.-]+)?$/;
const INTEGER_REGEX = /^\d{6,}$/;
const DIGITS_REGEX = /^\d+$/;
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

const ALGORITHM_PRECEDENCE: Record<VersionAlgorithm, number> = {
  alphabetic: 0,
  integer: 1,
  date: 2,
  semver: 3,
};

export function detectVersionAlgorithm(version: string): VersionAlgorithm {
  if (SEMVER_REGEX.test(version)) return 'semver';
  if (INTEGER_REGEX.test(version)) return 'integer';
  if (DATE_REGEX.test(version)) return 'date';
  return 'alphabetic';
}

export function compareVersions(a: string, b: string, algorithm?: VersionAlgorithm): number {
  if (a === b) return 0;

  if (!algorithm) {
    const algoA = detectVersionAlgorithm(a);
    const algoB = detectVersionAlgorithm(b);
    if (algoA !== algoB) {
      return ALGORITHM_PRECEDENCE[algoA] - ALGORITHM_PRECEDENCE[algoB];
    }
    return compareWithAlgorithm(a, b, algoA);
  }

  return compareWithAlgorithm(a, b, algorithm);
}

function compareWithAlgorithm(a: string, b: string, algo: VersionAlgorithm): number {
  switch (algo) {
    case 'semver':
      return compareSemver(a, b);
    case 'integer':
      return compareInteger(a, b);
    case 'date':
      return compareDate(a, b);
    case 'alphabetic':
      return a.localeCompare(b);
  }
}

function compareInteger(a: string, b: string): number {
  const validA = DIGITS_REGEX.test(a);
  const validB = DIGITS_REGEX.test(b);
  if (!validA && !validB) return a.localeCompare(b);
  if (validA !== validB) return validA ? 1 : -1;
  const diff = BigInt(a) - BigInt(b);
  return diff < 0n ? -1 : diff > 0n ? 1 : 0;
}

function compareDate(a: string, b: string): number {
  const timeA = DATE_REGEX.test(a) ? Date.parse(`${a}T00:00:00Z`) : Number.NaN;
  const timeB = DATE_REGEX.test(b) ? Date.parse(`${b}T00:00:00Z`) : Number.NaN;
  const validA = Number.isFinite(timeA);
  const validB = Number.isFinite(timeB);
  if (!validA && !validB) return a.localeCompare(b);
  if (validA !== validB) return validA ? 1 : -1;
  return timeA - timeB;
}

function compareSemver(a: string, b: string): number {
  const matchA = a.match(SEMVER_REGEX);
  const matchB = b.match(SEMVER_REGEX);

  if (!matchA && !matchB) return a.localeCompare(b);
  if (Boolean(matchA) !== Boolean(matchB)) return matchA ? 1 : -1;
  if (!matchA || !matchB) return 0;

  const major = Number(matchA[1]) - Number(matchB[1]);
  if (major !== 0) return major;

  const minor = Number(matchA[2]) - Number(matchB[2]);
  if (minor !== 0) return minor;

  const patch = Number(matchA[3]) - Number(matchB[3]);
  if (patch !== 0) return patch;

  // Pre-release: absent > present (4.0.1 > 4.0.1-alpha)
  if (!matchA[4] && matchB[4]) return 1;
  if (matchA[4] && !matchB[4]) return -1;
  if (matchA[4] && matchB[4]) return comparePrerelease(matchA[4], matchB[4]);

  return 0;
}

function comparePrerelease(a: string, b: string): number {
  const left = a.split('.');
  const right = b.split('.');
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index++) {
    const leftPart = left[index];
    const rightPart = right[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (leftPart === rightPart) continue;

    const leftNumeric = /^\d+$/.test(leftPart);
    const rightNumeric = /^\d+$/.test(rightPart);
    if (leftNumeric && rightNumeric) {
      const normalizedLeft = leftPart.replace(/^0+(?=\d)/, '');
      const normalizedRight = rightPart.replace(/^0+(?=\d)/, '');
      if (normalizedLeft.length !== normalizedRight.length) {
        return normalizedLeft.length - normalizedRight.length;
      }
      return normalizedLeft.localeCompare(normalizedRight);
    }
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return leftPart.localeCompare(rightPart);
  }
  return 0;
}

export function selectHighestVersion(versions: string[]): string | undefined {
  if (versions.length === 0) return undefined;
  if (versions.length === 1) return versions[0];

  return [...versions].sort((a, b) => compareVersions(b, a))[0];
}

const STATUS_PRIORITY: Record<string, number> = {
  active: 0,
  draft: 1,
  retired: 2,
  unknown: 3,
};

const EXAMPLE_PACKAGE_PATTERN = /\.examples(?:[@#].*)?$/;
const COREXML_PACKAGE_PATTERN = /\.corexml(?:[@#].*)?$/;

function isExcluded(candidate: CanonicalCandidate, allowPartialContent = false): boolean {
  if (candidate.hasExpansion && !candidate.hasCompose) return true;
  if (EXAMPLE_PACKAGE_PATTERN.test(candidate.sourcePackage)) return true;
  if (COREXML_PACKAGE_PATTERN.test(candidate.sourcePackage)) return true;
  if (candidate.content && candidate.content !== 'complete') {
    if (!allowPartialContent || (candidate.content !== 'not-present' && candidate.content !== 'fragment')) {
      return true;
    }
  }
  return false;
}

function isTerminologyPackage(pkg: string): boolean {
  return pkg.startsWith('hl7.terminology');
}

function isCorePackage(pkg: string): boolean {
  return /^hl7\.fhir\.\w+\.core/.test(pkg);
}

function selectCandidate(
  candidates: CanonicalCandidate[],
): { selected: CanonicalCandidate; resolvedBy: PinnedCanonical['resolvedBy'] } | null {
  const complete = candidates.filter(c => !isExcluded(c, false));
  const eligible = complete.length > 0 ? complete : candidates.filter(c => !isExcluded(c, true));
  if (eligible.length === 0) return null;
  if (eligible.length === 1) {
    return { selected: eligible[0], resolvedBy: 'only-candidate' };
  }

  // Stage 1: Status — prefer active
  const byStatus = [...eligible].sort(
    (a, b) => (STATUS_PRIORITY[a.status || 'unknown'] ?? 3) - (STATUS_PRIORITY[b.status || 'unknown'] ?? 3),
  );
  const bestStatus = byStatus[0].status || 'unknown';
  const statusGroup = byStatus.filter(c => (c.status || 'unknown') === bestStatus);
  if (statusGroup.length === 1) {
    return { selected: statusGroup[0], resolvedBy: 'status-active' };
  }

  // Stage 2: Terminology package priority
  const termCandidates = statusGroup.filter(c => isTerminologyPackage(c.sourcePackage));
  if (termCandidates.length === 1) {
    return { selected: termCandidates[0], resolvedBy: 'terminology-priority' };
  }
  const pool2 = termCandidates.length > 0 ? termCandidates : statusGroup;

  // Stage 3: Core package priority
  const coreCandidates = pool2.filter(c => isCorePackage(c.sourcePackage));
  if (coreCandidates.length === 1) {
    return { selected: coreCandidates[0], resolvedBy: 'core-priority' };
  }
  const pool3 = coreCandidates.length > 0 ? coreCandidates : pool2;

  // Stage 4: Highest version
  const sorted = [...pool3].sort((a, b) => {
    const byVersion = compareVersions(b.version, a.version);
    if (byVersion !== 0) return byVersion;
    const byPackage = a.sourcePackage.localeCompare(b.sourcePackage);
    if (byPackage !== 0) return byPackage;
    return a.url.localeCompare(b.url);
  });
  return { selected: sorted[0], resolvedBy: 'version-highest' };
}

export function pinCanonicals(
  candidatesByUrl: Map<string, CanonicalCandidate[]>,
  overrides: PinOverride[] = [],
  unresolvedErrors?: string[],
): Map<string, PinnedCanonical> {
  const pinned = new Map<string, PinnedCanonical>();

  // Apply skip overrides — remove entire packages from candidate pool
  const skippedPackages = new Set(
    overrides.filter(o => o.action === 'skip' && o.package).map(o => o.package!),
  );

  // Apply pin overrides first — these take precedence
  const pinOverrides = new Map<string, PinOverride>();
  for (const o of overrides) {
    if (o.action === 'pin' && o.canonical && o.version) {
      pinOverrides.set(o.canonical, o);
    }
  }

  // Apply replace overrides
  const replaceMap = new Map<string, string>();
  for (const o of overrides) {
    if (o.action === 'replace' && o.canonical && o.replaceWith) {
      replaceMap.set(o.canonical, o.replaceWith);
    }
  }

  for (const [url, candidates] of candidatesByUrl) {
    // Check replace
    if (replaceMap.has(url)) {
      const replacement = replaceMap.get(url)!;
      const replacementCandidates = candidatesByUrl.get(replacement);
      if (replacementCandidates) {
        const result = selectCandidate(
          replacementCandidates.filter(c => !skippedPackages.has(c.sourcePackage)),
        );
        if (result) {
          pinned.set(`${url}|${result.selected.version}`, {
            url,
            version: result.selected.version,
            sourcePackage: result.selected.sourcePackage,
            resolvedBy: 'override-pin',
          });
        }
      }
      continue;
    }

    const filtered = candidates.filter(c => !skippedPackages.has(c.sourcePackage));

    // Check explicit pin (still respects skip overrides and exclusion rules)
    const pinOverride = pinOverrides.get(url);
    if (pinOverride) {
      const hasFullContentCandidate = filtered.some(c => !isExcluded(c, false));
      const matchingVersion = filtered.filter(
        c => !isExcluded(c, !hasFullContentCandidate)
          && c.version === pinOverride.version
          && (!pinOverride.package || c.sourcePackage === pinOverride.package),
      );
      const selected = matchingVersion.length > 0 ? selectCandidate(matchingVersion)?.selected : undefined;
      if (selected) {
        pinned.set(`${url}|${selected.version}`, {
          url,
          version: selected.version,
          sourcePackage: selected.sourcePackage,
          resolvedBy: 'override-pin',
        });
        continue;
      }
      unresolvedErrors?.push(`Unresolved pin override for ${url}|${pinOverride.version}`);
    }

    // Standard 4-stage selection
    const result = selectCandidate(filtered);
    if (result) {
      pinned.set(`${url}|${result.selected.version}`, {
        url,
        version: result.selected.version,
        sourcePackage: result.selected.sourcePackage,
        resolvedBy: result.resolvedBy,
      });
    }
  }

  return pinned;
}
