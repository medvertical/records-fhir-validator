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
