import { promises as fs, type Dirent } from 'node:fs';
import * as path from 'node:path';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { normalizeKnownCodeSystemCanonical } from './code-system-validation-evidence.js';
import { comparePackageVersions, type CodeSystem, type CodeSystemConcept } from './valueset-types.js';

export interface SupplementDesignationLabel {
  readonly value: string;
  readonly language?: string;
}

interface SupplementConceptMap {
  readonly exact: ReadonlyMap<string, readonly SupplementDesignationLabel[]>;
  readonly folded: ReadonlyMap<string, readonly SupplementDesignationLabel[]>;
}

interface SupplementIndex {
  readonly byBaseCanonical: ReadonlyMap<string, readonly string[]>;
}

const EXAMPLE_PACKAGE_PATTERN = /^hl7\.fhir\.r\d+[ab]?\.examples$/i;
const MAX_SUPPLEMENT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_UNINDEXED_JSON_SCAN = 200;
const INDEX_BATCH_SIZE = 32;
const FILE_BATCH_SIZE = 48;

const attachedByCodeSystem = new WeakMap<CodeSystem, { signature: string; concepts: SupplementConceptMap | null }>();
const explicitByCodeSystem = new WeakMap<CodeSystem, SupplementConceptMap>();
const parsedByScopeAndBase = new BoundedLruCache<string, Promise<SupplementConceptMap | null>>(512);

let cachedSupplementIndex: { signature: string; index: Promise<SupplementIndex> } | undefined;

export function clearCodeSystemSupplementCache(): void {
  cachedSupplementIndex = undefined;
  parsedByScopeAndBase.clear();
}

/**
 * Programmatically attach one or more in-memory CodeSystem supplements to a
 * base CodeSystem without mutating or unfreezing the base CodeSystem object.
 */
export function attachCodeSystemSupplements(
  codeSystem: CodeSystem,
  supplements: readonly CodeSystem[],
): void {
  if (!codeSystem || typeof codeSystem.url !== 'string' || !codeSystem.url) return;
  const normalizedBase = normalizeKnownCodeSystemCanonical(codeSystem.url.split('|')[0]);
  const exact = new Map<string, SupplementDesignationLabel[]>();
  const folded = new Map<string, SupplementDesignationLabel[]>();
  for (const supplement of supplements) {
    collectFromSupplement(supplement, normalizedBase, codeSystem.version, exact, folded);
  }
  if (exact.size > 0) {
    explicitByCodeSystem.set(codeSystem, freezeConceptMap(exact, folded));
  }
}

/**
 * Discover and attach concept designations from installed `CodeSystem`
 * supplements (`content: 'supplement'`, `supplements: baseCanonical`) for the
 * given base `CodeSystem`. Never mutates `codeSystem` so frozen definitions
 * remain eligible for `ImmutableCodeSystemCache`.
 */
export async function attachInstalledSupplements(
  codeSystem: CodeSystem,
  packageDirectories: readonly string[],
): Promise<void> {
  if (
    !codeSystem
    || typeof codeSystem.url !== 'string'
    || !codeSystem.url
    || codeSystem.content === 'supplement'
    || Boolean(codeSystem.supplements)
    || packageDirectories.length === 0
  ) {
    return;
  }

  const packages = await discoverNewestPackages(packageDirectories);
  if (packages.length === 0) return;

  const signature = packages.map(pkg => `${pkg.packageDir}@${pkg.mtimeTag}`).join('\n');
  const existing = attachedByCodeSystem.get(codeSystem);
  if (existing?.signature === signature) return;

  const normalizedBase = normalizeKnownCodeSystemCanonical(codeSystem.url.split('|')[0]);
  const scopeKey = `${signature}\0${normalizedBase}\0${codeSystem.version ?? ''}`;
  let pending = parsedByScopeAndBase.get(scopeKey);
  if (!pending) {
    pending = loadSupplementsForBase(normalizedBase, codeSystem.version, signature, packages);
    parsedByScopeAndBase.set(scopeKey, pending);
  }
  const concepts = await pending;
  attachedByCodeSystem.set(codeSystem, { signature, concepts });
}

/**
 * Synchronous O(1) lookup of supplement designations previously attached to
 * `codeSystem` for `conceptCode`.
 */
export function getSupplementDesignations(
  codeSystem: CodeSystem,
  conceptCode: string,
): readonly SupplementDesignationLabel[] {
  if (!codeSystem || !conceptCode) return [];
  const explicit = lookupInConceptMap(explicitByCodeSystem.get(codeSystem), codeSystem, conceptCode);
  const attached = lookupInConceptMap(attachedByCodeSystem.get(codeSystem)?.concepts ?? undefined, codeSystem, conceptCode);
  if (explicit.length === 0) return attached;
  if (attached.length === 0) return explicit;
  return [...explicit, ...attached];
}

function lookupInConceptMap(
  map: SupplementConceptMap | undefined,
  codeSystem: CodeSystem,
  conceptCode: string,
): readonly SupplementDesignationLabel[] {
  if (!map) return [];
  if (codeSystem.caseSensitive === true) {
    return map.exact.get(conceptCode) ?? [];
  }
  return map.exact.get(conceptCode) ?? map.folded.get(conceptCode.toLowerCase()) ?? [];
}

interface SelectedPackage {
  readonly baseName: string;
  readonly version?: string;
  readonly storeRank: number;
  readonly packageDir: string;
  readonly mtimeTag: string;
}

async function discoverNewestPackages(packageDirectories: readonly string[]): Promise<SelectedPackage[]> {
  const byName = new Map<string, SelectedPackage>();
  for (const [storeRank, rootDir] of packageDirectories.entries()) {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(rootDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const hashIdx = entry.name.indexOf('#');
      const baseName = hashIdx >= 0 ? entry.name.slice(0, hashIdx) : entry.name;
      const version = hashIdx >= 0 ? entry.name.slice(hashIdx + 1) : undefined;
      if (EXAMPLE_PACKAGE_PATTERN.test(baseName)) continue;

      const fullPath = path.join(rootDir, entry.name);
      let mtimeTag = '0';
      try {
        const stats = await fs.stat(fullPath);
        if (!stats.isDirectory()) continue;
        mtimeTag = String(Math.trunc(stats.mtimeMs));
      } catch {
        continue;
      }

      const key = version ? baseName : `${baseName}@store:${storeRank}`;
      const previous = byName.get(key);
      if (!previous) {
        byName.set(key, { baseName, version, storeRank, packageDir: fullPath, mtimeTag });
        continue;
      }
      const cmp = comparePackageVersions(version, previous.version);
      if (cmp > 0 || (cmp === 0 && storeRank < previous.storeRank)) {
        byName.set(key, { baseName, version, storeRank, packageDir: fullPath, mtimeTag });
      }
    }
  }
  return [...byName.values()].sort((a, b) => a.packageDir.localeCompare(b.packageDir));
}

async function getSupplementIndex(
  signature: string,
  packages: readonly SelectedPackage[],
): Promise<SupplementIndex> {
  if (cachedSupplementIndex?.signature !== signature) {
    cachedSupplementIndex = { signature, index: buildSupplementIndex(packages) };
  }
  return cachedSupplementIndex.index;
}

async function buildSupplementIndex(packages: readonly SelectedPackage[]): Promise<SupplementIndex> {
  const byBase = new Map<string, string[]>();
  const unknownFiles: string[] = [];
  const seenUrls = new Set<string>();

  const addForBase = (rawBase: string, filePath: string): void => {
    const base = normalizeKnownCodeSystemCanonical(rawBase.split('|')[0]);
    if (!base) return;
    const list = byBase.get(base);
    if (list) {
      if (!list.includes(filePath)) list.push(filePath);
    } else {
      byBase.set(base, [filePath]);
    }
  };

  for (let offset = 0; offset < packages.length; offset += INDEX_BATCH_SIZE) {
    const chunk = packages.slice(offset, offset + INDEX_BATCH_SIZE);
    const scanned = await Promise.all(chunk.map(pkg => scanPackageForSupplementCandidates(pkg.packageDir)));
    for (const item of scanned) {
      if (!item) continue;
      for (const declared of item.declaredSupplements) {
        addForBase(declared.supplements, declared.filePath);
      }
      for (const candidate of item.unknownCandidates) {
        if (candidate.url) {
          if (seenUrls.has(candidate.url)) continue;
          seenUrls.add(candidate.url);
        }
        unknownFiles.push(candidate.filePath);
      }
    }
  }

  for (let offset = 0; offset < unknownFiles.length; offset += FILE_BATCH_SIZE) {
    const chunk = unknownFiles.slice(offset, offset + FILE_BATCH_SIZE);
    const probed = await Promise.all(chunk.map(probeSupplementTarget));
    for (const hit of probed) {
      if (hit) addForBase(hit.supplements, hit.filePath);
    }
  }

  return { byBaseCanonical: byBase };
}

interface PackageScanResult {
  declaredSupplements: Array<{ filePath: string; supplements: string }>;
  unknownCandidates: Array<{ filePath: string; url?: string }>;
}

async function scanPackageForSupplementCandidates(packageDir: string): Promise<PackageScanResult | null> {
  const packageRoot = await resolvePackageRoot(packageDir);
  if (!packageRoot) return null;

  const declaredSupplements: PackageScanResult['declaredSupplements'] = [];
  const unknownCandidates: PackageScanResult['unknownCandidates'] = [];

  try {
    const rawIndex = await fs.readFile(path.join(packageRoot, '.index.json'), 'utf8');
    const parsed: unknown = JSON.parse(rawIndex);
    if (isRecord(parsed) && Array.isArray(parsed.files) && parsed.files.length > 0) {
      for (const rawFile of parsed.files) {
        if (!isRecord(rawFile) || rawFile.resourceType !== 'CodeSystem' || typeof rawFile.filename !== 'string') {
          continue;
        }
        const filePath = path.join(packageRoot, rawFile.filename);
        const url = typeof rawFile.url === 'string' ? rawFile.url : undefined;
        if (typeof rawFile.supplements === 'string' && rawFile.supplements.length > 0) {
          declaredSupplements.push({ filePath, supplements: rawFile.supplements });
        } else if (rawFile.content === 'supplement' || rawFile.content === undefined || rawFile.content === null) {
          unknownCandidates.push({ filePath, url });
        }
      }
      return { declaredSupplements, unknownCandidates };
    }
  } catch {
    // Fall back to directory listing when .index.json is absent or unreadable.
  }

  try {
    const jsonNames = (await fs.readdir(packageRoot))
      .filter(name => name.endsWith('.json') && name !== 'package.json' && name !== '.index.json');
    const selected = jsonNames.length <= MAX_UNINDEXED_JSON_SCAN
      ? jsonNames
      : jsonNames.filter(name => name.startsWith('CodeSystem-'));
    for (const name of selected) {
      unknownCandidates.push({ filePath: path.join(packageRoot, name) });
    }
  } catch {
    return null;
  }
  return { declaredSupplements, unknownCandidates };
}

async function resolvePackageRoot(packageDir: string): Promise<string | null> {
  for (const candidate of [path.join(packageDir, 'package'), packageDir]) {
    try {
      if ((await fs.stat(candidate)).isDirectory()) return candidate;
    } catch {
      // Try bare layout next.
    }
  }
  return null;
}

async function probeSupplementTarget(filePath: string): Promise<{ filePath: string; supplements: string } | null> {
  try {
    const stats = await fs.stat(filePath);
    if (!stats.isFile() || stats.size > MAX_SUPPLEMENT_FILE_BYTES) return null;
    const raw = await fs.readFile(filePath, 'utf8');
    if (!raw.includes('"supplement"')) return null;
    const parsed: unknown = JSON.parse(raw);
    if (
      isRecord(parsed)
      && parsed.resourceType === 'CodeSystem'
      && parsed.content === 'supplement'
      && typeof parsed.supplements === 'string'
      && parsed.supplements.length > 0
    ) {
      return { filePath, supplements: parsed.supplements };
    }
  } catch {
    return null;
  }
  return null;
}

async function loadSupplementsForBase(
  normalizedBase: string,
  baseVersion: string | undefined,
  signature: string,
  packages: readonly SelectedPackage[],
): Promise<SupplementConceptMap | null> {
  const index = await getSupplementIndex(signature, packages);
  const files = index.byBaseCanonical.get(normalizedBase);
  if (!files || files.length === 0) return null;

  const loaded = await Promise.all(files.map(readSupplementCodeSystem));
  const exact = new Map<string, SupplementDesignationLabel[]>();
  const folded = new Map<string, SupplementDesignationLabel[]>();

  for (const supplement of loaded) {
    if (supplement) collectFromSupplement(supplement, normalizedBase, baseVersion, exact, folded);
  }
  return exact.size > 0 ? freezeConceptMap(exact, folded) : null;
}

async function readSupplementCodeSystem(filePath: string): Promise<CodeSystem | null> {
  try {
    const stats = await fs.stat(filePath);
    if (!stats.isFile() || stats.size > MAX_SUPPLEMENT_FILE_BYTES) return null;
    const parsed: unknown = JSON.parse(await fs.readFile(filePath, 'utf8'));
    return isRecord(parsed) && parsed.resourceType === 'CodeSystem'
      ? (parsed as unknown as CodeSystem)
      : null;
  } catch {
    return null;
  }
}

function collectFromSupplement(
  supplement: CodeSystem,
  expectedBase: string,
  baseVersion: string | undefined,
  exact: Map<string, SupplementDesignationLabel[]>,
  folded: Map<string, SupplementDesignationLabel[]>,
): void {
  if (
    !supplement
    || supplement.resourceType !== 'CodeSystem'
    || supplement.content !== 'supplement'
    || typeof supplement.supplements !== 'string'
    || hasUnknownModifiers(supplement)
  ) {
    return;
  }
  const [suppBase, suppTargetVersion] = supplement.supplements.split('|');
  if (normalizeKnownCodeSystemCanonical(suppBase) !== expectedBase) return;
  if (suppTargetVersion && baseVersion && suppTargetVersion !== baseVersion) return;
  if (!Array.isArray(supplement.concept)) return;

  const defaultLang = typeof supplement.language === 'string' && supplement.language.trim()
    ? supplement.language.trim()
    : undefined;
  walkSupplementConcepts(supplement.concept, defaultLang, exact, folded, new WeakSet<object>());
}

function walkSupplementConcepts(
  concepts: readonly CodeSystemConcept[],
  defaultLang: string | undefined,
  exact: Map<string, SupplementDesignationLabel[]>,
  folded: Map<string, SupplementDesignationLabel[]>,
  visited: WeakSet<object>,
): void {
  for (const rawConcept of concepts) {
    if (!isRecord(rawConcept) || visited.has(rawConcept) || hasUnknownModifiers(rawConcept)) continue;
    visited.add(rawConcept);

    const code = typeof rawConcept.code === 'string' ? rawConcept.code : undefined;
    if (code) {
      const labels: SupplementDesignationLabel[] = [];
      if (defaultLang && typeof rawConcept.display === 'string' && rawConcept.display.trim()) {
        labels.push({ value: rawConcept.display, language: defaultLang });
      }
      if (Array.isArray(rawConcept.designation)) {
        for (const rawDesignation of rawConcept.designation) {
          if (!isRecord(rawDesignation) || hasUnknownModifiers(rawDesignation)) continue;
          const value = typeof rawDesignation.value === 'string' ? rawDesignation.value : undefined;
          if (!value || !value.trim()) continue;
          const language = typeof rawDesignation.language === 'string' && rawDesignation.language.trim()
            ? rawDesignation.language.trim()
            : defaultLang;
          labels.push(language ? { value, language } : { value });
        }
      }
      if (labels.length > 0) {
        appendLabels(exact, code, labels);
        appendLabels(folded, code.toLowerCase(), labels);
      }
    }

    if (Array.isArray(rawConcept.concept)) {
      walkSupplementConcepts(rawConcept.concept as readonly CodeSystemConcept[], defaultLang, exact, folded, visited);
    }
  }
}

function appendLabels(
  target: Map<string, SupplementDesignationLabel[]>,
  key: string,
  incoming: readonly SupplementDesignationLabel[],
): void {
  const bucket = target.get(key) ?? [];
  for (const item of incoming) {
    if (!bucket.some(existing => existing.value === item.value && existing.language === item.language)) {
      bucket.push(item);
    }
  }
  target.set(key, bucket);
}

function freezeConceptMap(
  exact: Map<string, SupplementDesignationLabel[]>,
  folded: Map<string, SupplementDesignationLabel[]>,
): SupplementConceptMap {
  const frozenExact = new Map<string, readonly SupplementDesignationLabel[]>();
  for (const [k, v] of exact) frozenExact.set(k, Object.freeze(v.map(entry => Object.freeze({ ...entry }))));
  const frozenFolded = new Map<string, readonly SupplementDesignationLabel[]>();
  for (const [k, v] of folded) frozenFolded.set(k, Object.freeze(v.map(entry => Object.freeze({ ...entry }))));
  return Object.freeze({ exact: frozenExact, folded: frozenFolded });
}

function hasUnknownModifiers(raw: unknown): boolean {
  if (!isRecord(raw)) return true;
  return raw.implicitRules !== undefined
    || (raw.modifierExtension !== undefined
      && (!Array.isArray(raw.modifierExtension) || raw.modifierExtension.length > 0));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
