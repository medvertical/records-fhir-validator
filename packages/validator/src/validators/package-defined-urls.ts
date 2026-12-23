import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const DEFINED_URLS_INDEX_FILENAME = '.package-defined-urls-index.json';
export const MIN_PERSISTED_DEFINED_URL_FOLDERS = 20;
const INDEX_VERSION = 1;
const MAX_INDEX_BYTES = 32 * 1024 * 1024;

export type PersistedDefinedUrlsPayload = {
  urls: Map<string, Set<string>>;
  exampleCodeSystems: Set<string>;
  namingSystemUrls?: Set<string>;
};

type SerializedDefinedUrlsIndex = {
  version: number;
  signature: string;
  folderStamps: Array<[string, string]>;
  urls: Array<[string, string[]]>;
  exampleCodeSystems: string[];
  namingSystemUrls?: string[];
};

const pendingWrites = new Map<string, Promise<void>>();

/**
 * Load a persisted defined-URL index if it exists and matches every current
 * package folder and `.index.json` stat stamp.
 */
export async function readPersistedDefinedUrls(
  normalizedDirs: readonly string[],
  signature: string,
  folderStamps: readonly [string, string][],
): Promise<PersistedDefinedUrlsPayload | null> {
  if (folderStamps.length < MIN_PERSISTED_DEFINED_URL_FOLDERS) return null;
  for (const directory of normalizedDirs) {
    const payload = await readFrom(path.join(directory, DEFINED_URLS_INDEX_FILENAME), signature, folderStamps);
    if (payload) return payload;
  }
  return null;
}

/**
 * Atomically persist the defined-URL index to the first writable package store,
 * never leaking temporary-store indexes into lasting stores.
 */
export async function writePersistedDefinedUrls(
  normalizedDirs: readonly string[],
  signature: string,
  folderStamps: readonly [string, string][],
  urls: ReadonlyMap<string, ReadonlySet<string>>,
  exampleCodeSystems: ReadonlySet<string>,
  namingSystemUrls?: ReadonlySet<string>,
): Promise<void> {
  if (folderStamps.length < MIN_PERSISTED_DEFINED_URL_FOLDERS) return;
  const serialized: SerializedDefinedUrlsIndex = {
    version: INDEX_VERSION,
    signature,
    folderStamps: [...folderStamps],
    urls: [...urls.entries()].map(([url, versions]) => [url, [...versions]]),
    exampleCodeSystems: [...exampleCodeSystems],
    ...(namingSystemUrls ? { namingSystemUrls: [...namingSystemUrls] } : {}),
  };
  const body = JSON.stringify(serialized);
  for (const destination of writableDestinations(normalizedDirs)) {
    try {
      await withFileOperation(destination, async () => {
        const tmp = `${destination}.${process.pid}.${randomUUID()}.tmp`;
        try {
          await fs.writeFile(tmp, body, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
          await fs.rename(tmp, destination);
        } finally {
          await fs.unlink(tmp).catch(() => undefined);
        }
      });
      return;
    } catch {
      /* read-only or unavailable store; try next */
    }
  }
}

async function readFrom(
  indexPath: string,
  signature: string,
  folderStamps: readonly [string, string][],
): Promise<PersistedDefinedUrlsPayload | null> {
  let parsed: SerializedDefinedUrlsIndex;
  try {
    const stats = await fs.stat(indexPath);
    if (!stats.isFile() || stats.size > MAX_INDEX_BYTES) return null;
    parsed = JSON.parse(await fs.readFile(indexPath, 'utf8')) as SerializedDefinedUrlsIndex;
  } catch {
    return null;
  }
  if (!parsed || parsed.version !== INDEX_VERSION || parsed.signature !== signature) return null;
  if (!sameFolderStamps(parsed.folderStamps, folderStamps)) return null;
  if (!Array.isArray(parsed.urls) || !Array.isArray(parsed.exampleCodeSystems)) return null;

  const urls = new Map<string, Set<string>>();
  for (const row of parsed.urls) {
    if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' || !Array.isArray(row[1])) {
      return null;
    }
    const versions = new Set<string>();
    for (const version of row[1]) {
      if (typeof version !== 'string') return null;
      versions.add(version);
    }
    urls.set(row[0], versions);
  }
  const exampleCodeSystems = new Set<string>();
  for (const item of parsed.exampleCodeSystems) {
    if (typeof item !== 'string') return null;
    exampleCodeSystems.add(item);
  }
  let namingSystemUrls: Set<string> | undefined;
  if (parsed.namingSystemUrls !== undefined) {
    if (!Array.isArray(parsed.namingSystemUrls)) return null;
    namingSystemUrls = new Set<string>();
    for (const item of parsed.namingSystemUrls) {
      if (typeof item !== 'string') return null;
      namingSystemUrls.add(item);
    }
  }
  return { urls, exampleCodeSystems, ...(namingSystemUrls ? { namingSystemUrls } : {}) };
}

function sameFolderStamps(
  stored: unknown,
  current: readonly [string, string][],
): boolean {
  if (!Array.isArray(stored) || stored.length !== current.length) return false;
  for (let i = 0; i < current.length; i++) {
    const entry = stored[i] as unknown;
    if (!Array.isArray(entry) || entry.length !== 2) return false;
    if (entry[0] !== current[i][0] || entry[1] !== current[i][1]) return false;
  }
  return true;
}

function writableDestinations(normalizedDirs: readonly string[]): string[] {
  const eligible = normalizedDirs.some(isTemporaryDirectory)
    ? normalizedDirs.filter(isTemporaryDirectory)
    : normalizedDirs;
  return eligible.map(dir => path.join(dir, DEFINED_URLS_INDEX_FILENAME));
}

function isTemporaryDirectory(directory: string): boolean {
  const temporaryRoot = path.resolve(os.tmpdir());
  const candidate = path.resolve(directory);
  return candidate === temporaryRoot || candidate.startsWith(`${temporaryRoot}${path.sep}`);
}

async function withFileOperation<T>(destination: string, operation: () => Promise<T>): Promise<T> {
  const dir = await fs.realpath(path.dirname(destination)).catch(() => path.resolve(path.dirname(destination)));
  const identity = path.join(dir, path.basename(destination));
  const previous = pendingWrites.get(identity) ?? Promise.resolve();
  const next = previous.then(operation);
  const settled = next.then(() => undefined, () => undefined);
  pendingWrites.set(identity, settled);
  try {
    return await next;
  } finally {
    if (pendingWrites.get(identity) === settled) pendingWrites.delete(identity);
  }
}

/**
 * The definitions the reference validator loads from a package — its own and
 * its examples — are those of the types ValidatorUtils.loaderForVersion names
 * (plus the guide itself). A Library, Measure or PlanDefinition an IG
 * publishes is not among them, so a URL naming one does not resolve.
 */
const LOADED_TYPES = new Set([
  'CapabilityStatement', 'StructureDefinition', 'ValueSet', 'CodeSystem', 'SearchParameter',
  'OperationDefinition', 'Questionnaire', 'ConceptMap', 'StructureMap', 'NamingSystem', 'ImplementationGuide',
]);
const FOLDERS = ['package', path.join('package', 'example')];
const INDEX_SCAN_CONCURRENCY = 32;
const STAMP_CONCURRENCY = 64;
const FILE_READ_CONCURRENCY = 32;
const NAMING_SYSTEM_CONCURRENCY = 128;
const MAX_CACHED_SIGNATURES = 16;
const MAX_CACHED_FOLDERS = 2_048;
// An R4 NamingSystem has no url; R5's travels in a cross-version extension.
const NAMING_SYSTEM_URL = /^http:\/\/hl7\.org\/fhir\/\d\.\d\/StructureDefinition\/extension-NamingSystem\.url$/;

type Versions = Map<string, Set<string>>;
type IndexEntry = { filename: string; resourceType?: string; url?: string; version?: string };
type Indexed = {
  urls: Versions;
  exampleCodeSystems: ReadonlySet<string>;
  namingSystemFiles: readonly string[];
  persistedNamingSystemUrls?: ReadonlySet<string>;
  normalizedDirs: readonly string[];
  folderStamps: readonly [string, string][];
};

// Bounded LRU caches keyed by installed package folders so alternating directory scopes never thrash.
const indexedCache = new Map<string, Promise<Indexed>>();
const namingSystemsCache = new Map<string, Promise<ReadonlySet<string>>>();
const folderEntriesCache = new Map<string, { stamp: string; entries: IndexEntry[] }>();

function getLru<K, V>(cache: Map<K, V>, key: K): V | undefined {
  const value = cache.get(key);
  if (value === undefined) return undefined;
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function setLru<K, V>(cache: Map<K, V>, key: K, value: V, maxEntries: number): V {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return value;
}

/**
 * Whether an installed package defines the URL in the version asked for — exactly, or by its
 * major.minor release — or registers it as a NamingSystem's own URL or uri identifier.
 */
export async function isPackageDefinedUrl(url: string, version: string | undefined, directories: readonly string[]): Promise<boolean> {
  const { signature, loaded } = await packageIndexes(directories);
  const { urls, exampleCodeSystems, namingSystemFiles, persistedNamingSystemUrls, normalizedDirs, folderStamps } = await loaded;
  const versions = urls.get(url);
  if (versions && definesVersion(versions, version)) return true;
  let pending = getLru(namingSystemsCache, signature);
  if (!pending) {
    const loader = persistedNamingSystemUrls
      ? Promise.resolve(persistedNamingSystemUrls)
      : loadAndPersistNamingSystemUrls(normalizedDirs, signature, folderStamps, urls, exampleCodeSystems, namingSystemFiles);
    pending = setLru(namingSystemsCache, signature, loader, MAX_CACHED_SIGNATURES);
  }
  return (await pending).has(url);
}

/**
 * Code systems a package publishes only among its examples, in any namespace:
 * the reference validator loads them with the package (MedMorph's
 * `us-ph-usage-context-type`).
 */
export async function exampleCodeSystemUrls(directories: readonly string[]): Promise<ReadonlySet<string>> {
  const { loaded } = await packageIndexes(directories);
  return (await loaded).exampleCodeSystems;
}

function definesVersion(versions: ReadonlySet<string>, version: string | undefined): boolean {
  if (version === undefined || versions.has('') || versions.has(version)) return true;
  return /^\d+\.\d+$/.test(version) && [...versions].some(known => known.startsWith(`${version}.`));
}

async function packageIndexes(directories: readonly string[]): Promise<{ signature: string; loaded: Promise<Indexed> }> {
  const normalizedDirs = [...new Set(directories.map(dir => path.resolve(dir)))].sort();
  const sources: Array<{ directory: string; packages: string[] }> = [];
  for (const directory of normalizedDirs) {
    try {
      const packages = (await fs.readdir(directory)).filter(name => name.includes('#')).sort();
      if (packages.length) sources.push({ directory, packages });
    } catch { /* an absent store holds nothing */ }
  }
  const signature = JSON.stringify(sources);
  let loaded = getLru(indexedCache, signature);
  if (!loaded) {
    const folders = [...new Set(sources.flatMap(({ directory, packages }) =>
      packages.flatMap(name => FOLDERS.map(folder => path.join(directory, name, folder)))))].sort();
    loaded = setLru(indexedCache, signature, readIndexes(folders, normalizedDirs, signature), MAX_CACHED_SIGNATURES);
  }
  return { signature, loaded };
}

async function computeFolderStamps(folders: readonly string[]): Promise<Array<[string, string]>> {
  const result: Array<[string, string]> = [];
  for (let offset = 0; offset < folders.length; offset += STAMP_CONCURRENCY) {
    const chunk = folders.slice(offset, offset + STAMP_CONCURRENCY);
    const stamps = await Promise.all(chunk.map(async folder => [path.resolve(folder), await folderStamp(folder)] as const));
    for (const [resolved, stamp] of stamps) {
      if (stamp !== null) result.push([resolved, stamp]);
    }
  }
  return result;
}

async function readIndexes(
  folders: readonly string[],
  normalizedDirs: readonly string[],
  signature: string,
): Promise<Indexed> {
  const folderStamps = await computeFolderStamps(folders);
  const persisted = await readPersistedDefinedUrls(normalizedDirs, signature, folderStamps);
  if (persisted?.namingSystemUrls) {
    return {
      urls: persisted.urls,
      exampleCodeSystems: persisted.exampleCodeSystems,
      namingSystemFiles: [],
      persistedNamingSystemUrls: persisted.namingSystemUrls,
      normalizedDirs,
      folderStamps,
    };
  }

  const stampsByFolder = new Map<string, string>(folderStamps);
  const urls: Versions = new Map();
  const exampleCodeSystems = new Set<string>();
  const namingSystemFiles: string[] = [];
  const activeFolders = folderStamps.map(([resolved]) => resolved);
  for (let offset = 0; offset < activeFolders.length; offset += INDEX_SCAN_CONCURRENCY) {
    const group = activeFolders.slice(offset, offset + INDEX_SCAN_CONCURRENCY);
    const inventories = await Promise.all(
      group.map(folder => folderEntriesWithStamp(folder, stampsByFolder.get(folder) ?? null)),
    );
    for (const [index, entries] of inventories.entries()) {
      const folder = group[index];
      const examples = path.basename(folder) === 'example';
      for (const entry of entries) {
        if (!entry.resourceType || !LOADED_TYPES.has(entry.resourceType)) continue;
        if (entry.resourceType === 'NamingSystem') namingSystemFiles.push(path.join(folder, entry.filename));
        if (!entry.url) continue;
        const url = entry.url.split('|')[0];
        if (examples && entry.resourceType === 'CodeSystem') exampleCodeSystems.add(url);
        const versions = urls.get(url) ?? new Set<string>();
        versions.add(entry.version ?? '');
        urls.set(url, versions);
      }
    }
  }

  if (folderStamps.length >= MIN_PERSISTED_DEFINED_URL_FOLDERS) {
    await writePersistedDefinedUrls(normalizedDirs, signature, folderStamps, urls, exampleCodeSystems).catch(() => undefined);
  }

  return { urls, exampleCodeSystems, namingSystemFiles, normalizedDirs, folderStamps };
}

async function loadAndPersistNamingSystemUrls(
  normalizedDirs: readonly string[],
  signature: string,
  folderStamps: readonly [string, string][],
  urls: ReadonlyMap<string, ReadonlySet<string>>,
  exampleCodeSystems: ReadonlySet<string>,
  files: readonly string[],
): Promise<ReadonlySet<string>> {
  const namingUrls = await namingSystemUrls(files);
  if (folderStamps.length >= MIN_PERSISTED_DEFINED_URL_FOLDERS) {
    await writePersistedDefinedUrls(
      normalizedDirs, signature, folderStamps, urls, exampleCodeSystems, namingUrls,
    ).catch(() => undefined);
  }
  return namingUrls;
}

async function folderStamp(folder: string): Promise<string | null> {
  try {
    const dirStat = await fs.stat(folder, { bigint: true });
    if (!dirStat.isDirectory()) return null;
    const indexStat = await fs.stat(path.join(folder, '.index.json'), { bigint: true }).catch(() => null);
    const dirKey = `${dirStat.dev}:${dirStat.ino}:${dirStat.mtimeNs}:${dirStat.ctimeNs}`;
    const indexKey = indexStat?.isFile() ? `${indexStat.size}:${indexStat.mtimeNs}:${indexStat.ctimeNs}` : 'absent';
    return `${dirKey}|${indexKey}`;
  } catch {
    return null;
  }
}

async function folderEntriesWithStamp(folder: string, stamp: string | null): Promise<IndexEntry[]> {
  const key = path.resolve(folder);
  if (stamp === null) return [];
  const cached = getLru(folderEntriesCache, key);
  if (cached && cached.stamp === stamp) return cached.entries;
  const entries = await folderEntries(key);
  setLru(folderEntriesCache, key, { stamp, entries }, MAX_CACHED_FOLDERS);
  return entries;
}

async function folderEntries(folder: string): Promise<IndexEntry[]> {
  try {
    const index = JSON.parse(await fs.readFile(path.join(folder, '.index.json'), 'utf8')) as { files?: unknown };
    if (Array.isArray(index.files)) return index.files.flatMap(indexEntry);
  } catch { /* read the resources themselves */ }
  let files: string[];
  try {
    files = (await fs.readdir(folder)).filter(name => name.endsWith('.json') && !name.startsWith('.') && name !== 'package.json');
  } catch {
    return [];
  }
  const entries: IndexEntry[] = [];
  for (let offset = 0; offset < files.length; offset += FILE_READ_CONCURRENCY) {
    const chunk = files.slice(offset, offset + FILE_READ_CONCURRENCY);
    const parsedChunk = await Promise.all(chunk.map(async filename => {
      try {
        const resource = JSON.parse(await fs.readFile(path.join(folder, filename), 'utf8')) as Record<string, unknown>;
        return indexEntry({ ...resource, filename });
      } catch {
        /* a file that does not parse defines nothing */
        return [];
      }
    }));
    for (const parsed of parsedChunk) entries.push(...parsed);
  }
  return entries;
}

function indexEntry(value: unknown): IndexEntry[] {
  if (!value || typeof value !== 'object') return [];
  const { filename, resourceType, url, version } = value as Record<string, unknown>;
  if (typeof filename !== 'string') return [];
  return [{
    filename,
    ...(typeof resourceType === 'string' ? { resourceType } : {}),
    ...(typeof url === 'string' ? { url } : {}),
    ...(typeof version === 'string' ? { version } : {}),
  }];
}

/** The NamingSystems' own URLs and the uri identifiers they register. */
async function namingSystemUrls(files: readonly string[]): Promise<ReadonlySet<string>> {
  const uniqueFiles = [...new Set(files.map(file => path.resolve(file)))];
  const urls = new Set<string>();
  for (let offset = 0; offset < uniqueFiles.length; offset += NAMING_SYSTEM_CONCURRENCY) {
    const chunk = uniqueFiles.slice(offset, offset + NAMING_SYSTEM_CONCURRENCY);
    await Promise.all(chunk.map(async file => {
      try {
        const namingSystem = JSON.parse(await fs.readFile(file, 'utf8')) as { extension?: unknown; uniqueId?: unknown };
        for (const extension of Array.isArray(namingSystem.extension) ? namingSystem.extension : []) {
          const { url, valueUri } = (extension ?? {}) as { url?: unknown; valueUri?: unknown };
          if (typeof url === 'string' && NAMING_SYSTEM_URL.test(url) && typeof valueUri === 'string') urls.add(valueUri);
        }
        for (const uniqueId of Array.isArray(namingSystem.uniqueId) ? namingSystem.uniqueId : []) {
          const { type, value } = (uniqueId ?? {}) as { type?: unknown; value?: unknown };
          if (type === 'uri' && typeof value === 'string') urls.add(value);
        }
      } catch { /* an unreadable NamingSystem registers nothing */ }
    }));
  }
  return urls;
}

export function clearPackageDefinedUrlCachesForTesting(): void {
  indexedCache.clear();
  namingSystemsCache.clear();
  folderEntriesCache.clear();
}
