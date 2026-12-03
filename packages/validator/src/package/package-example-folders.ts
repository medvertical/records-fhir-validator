import { promises as fs } from 'node:fs';
import * as path from 'node:path';

/**
 * Conformance resources an installed package ships among its examples: CPG
 * keeps the code systems and profiles its examples use (`chf-codes`,
 * `chf-egfr`) in `package/example` only. The reference validator loads every
 * folder of a package it installs, so these definitions exist for it. Callers
 * consult them only for a canonical that no package root declares.
 */
export type ExampleFolderDeclaration = { file: string; resourceType: string; url: string; version?: string };

const INDEXED_TYPES = new Set(['CodeSystem', 'ValueSet', 'StructureDefinition']);
const MAX_CACHED_DIRECTORY_SETS = 16;
const PACKAGE_READ_CONCURRENCY = 32;

const cachedIndexes = new Map<string, Promise<Map<string, ExampleFolderDeclaration[]>>>();

export async function exampleFolderDeclarations(
  directories: readonly string[],
  resourceType: string,
  canonical: string,
): Promise<ExampleFolderDeclaration[]> {
  return (await exampleFolderIndex(directories)).get(`${resourceType}|${canonical.split('|')[0]}`) ?? [];
}

export async function readExampleFolderResource<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** Rebuilt when a store gains or loses a package, which changes its mtime. */
async function exampleFolderIndex(directories: readonly string[]): Promise<Map<string, ExampleFolderDeclaration[]>> {
  const normalized = [...new Set(directories.map(directory => path.resolve(directory)))].sort();
  const stamps = await Promise.all(normalized.map(directory =>
    fs.stat(directory).then(stat => `${directory}@${stat.mtimeMs}`, () => `${directory}@-`)));
  const key = stamps.join('\n');
  const existing = cachedIndexes.get(key);
  if (existing) {
    cachedIndexes.delete(key);
    cachedIndexes.set(key, existing);
    return existing;
  }
  const index = buildIndex(normalized);
  cachedIndexes.set(key, index);
  while (cachedIndexes.size > MAX_CACHED_DIRECTORY_SETS) {
    const oldest = cachedIndexes.keys().next().value;
    if (oldest === undefined) break;
    cachedIndexes.delete(oldest);
  }
  return index;
}

async function buildIndex(directories: readonly string[]): Promise<Map<string, ExampleFolderDeclaration[]>> {
  const index = new Map<string, ExampleFolderDeclaration[]>();
  const folders: string[] = [];
  for (const directory of directories) {
    const packages = await fs.readdir(directory).catch(() => [] as string[]);
    for (const packageName of packages.sort()) {
      folders.push(path.join(directory, packageName, 'package', 'example'));
    }
  }
  for (let offset = 0; offset < folders.length; offset += PACKAGE_READ_CONCURRENCY) {
    const chunk = folders.slice(offset, offset + PACKAGE_READ_CONCURRENCY);
    const results = await Promise.all(chunk.map(readFolderIndex));
    for (const declarations of results) {
      for (const declaration of declarations) {
        const key = `${declaration.resourceType}|${declaration.url}`;
        const existing = index.get(key);
        if (existing) existing.push(declaration);
        else index.set(key, [declaration]);
      }
    }
  }
  return index;
}

async function readFolderIndex(folder: string): Promise<ExampleFolderDeclaration[]> {
  const parsed = await readExampleFolderResource<{ files?: Array<Record<string, unknown>> }>(
    path.join(folder, '.index.json'),
  );
  return (parsed?.files ?? []).flatMap(entry => {
    const { filename, resourceType, url, version } = entry;
    return typeof filename === 'string' && typeof url === 'string'
      && typeof resourceType === 'string' && INDEXED_TYPES.has(resourceType)
      ? [{ file: path.join(folder, filename), resourceType, url, ...(typeof version === 'string' ? { version } : {}) }]
      : [];
  });
}
