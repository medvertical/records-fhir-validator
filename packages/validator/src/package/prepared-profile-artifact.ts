import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { compileProfileRules, type PreparedProfileRules } from '../core/prepared-profile-rules.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { readStablePackageFile, packageFileSignature } from './package-file-read-authority.js';

const ARTIFACT = '.records-prepared-profiles.json';
const KEY = '.records-profile-preparation-key';
const MAX_BYTES = 2 * 1024 * 1024;
const SCHEMA = 'records.prepared-profile-metadata.v2';
interface ProfileMetadata {
  sha256: string;
  identity: { resourceType: 'StructureDefinition'; url: string; version?: string; fhirVersion?: string };
  rules: PreparedProfileRules;
}
interface ProfileArtifact {
  schema: typeof SCHEMA;
  compiler: string;
  manifest: string;
  profiles: Array<[string, ProfileMetadata]>;
}
const artifacts = new BoundedLruCache<string, { signature: string; profiles: Map<string, ProfileMetadata> }>(8);
let compiler: Promise<string> | undefined;

/** Compiler bytes and the validator edition bind the data format even between unreleased builds. */
function compilerIdentity(): Promise<string> {
  return compiler ??= (async () => {
    const extension = path.extname(fileURLToPath(import.meta.url));
    const files = [new URL(`prepared-profile-artifact${extension}`, import.meta.url),
      new URL(`../core/prepared-profile-rules${extension}`, import.meta.url),
      new URL(`../core/prepared-profile-attribution${extension}`, import.meta.url),
      new URL(`../core/choice-type-path${extension}`, import.meta.url), new URL('../../package.json', import.meta.url)];
    const hash = createHash('sha256').update(SCHEMA);
    for (const file of files) hash.update(await fs.readFile(file));
    return hash.digest('hex');
  })();
}

/** Explicit installation/preparation writes only authenticated metadata, outside the extracted package. */
export async function prepareInstalledProfileMetadata(packageDirectory: string, signal?: AbortSignal): Promise<number> {
  signal?.throwIfAborted();
  const root = await fs.realpath(packageDirectory);
  const content = path.join(root, 'package');
  const manifest = await readStablePackageFile(content, 'package.json', MAX_BYTES);
  if (manifest.status !== 'read') throw new Error('Cannot prepare an unreadable package manifest');
  const profiles: ProfileArtifact['profiles'] = [];
  for (const entry of await fs.readdir(content, { withFileTypes: true })) {
    signal?.throwIfAborted();
    if (!entry.isFile() || !entry.name.endsWith('.json') || ['package.json', '.index.json'].includes(entry.name)) continue;
    const source = await readStablePackageFile(content, entry.name, 32 * 1024 * 1024);
    if (source.status !== 'read') continue;
    let profile: StructureDefinition;
    try { profile = JSON.parse(source.bytes.toString('utf8').replace(/^\uFEFF/, '')) as StructureDefinition; } catch { continue; }
    if (profile?.resourceType !== 'StructureDefinition' || typeof profile.url !== 'string'
      || (profile.version !== undefined && typeof profile.version !== 'string')
      || (profile.fhirVersion !== undefined && typeof profile.fhirVersion !== 'string')) continue;
    profiles.push([entry.name, { sha256: digest(source.bytes), identity: { resourceType: 'StructureDefinition', url: profile.url,
      ...(profile.version === undefined ? {} : { version: profile.version }),
      ...(profile.fhirVersion === undefined ? {} : { fhirVersion: profile.fhirVersion }) }, rules: compileProfileRules(profile) }]);
  }
  profiles.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  const payload = JSON.stringify({ schema: SCHEMA, compiler: await compilerIdentity(), manifest: digest(manifest.bytes), profiles });
  if (Buffer.byteLength(payload) > MAX_BYTES - 256) throw new Error('Prepared profile metadata exceeds its size limit');
  signal?.throwIfAborted();
  const key = await installationKey(path.dirname(root));
  const current = await readStablePackageFile(content, 'package.json', MAX_BYTES, manifest.boundary);
  if (current.status !== 'read' || digest(current.bytes) !== digest(manifest.bytes)) throw new Error('Package changed during preparation');
  const envelope = JSON.stringify({ payload, mac: sign(key, payload) });
  if (Buffer.byteLength(envelope) > MAX_BYTES) throw new Error('Prepared profile metadata exceeds its size limit');
  const temporary = path.join(root, `${ARTIFACT}.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, envelope, { flag: 'wx', mode: 0o600 });
    signal?.throwIfAborted();
    await fs.rename(temporary, path.join(root, ARTIFACT));
    artifacts.delete(root);
  } finally { await fs.rm(temporary, { force: true }); }
  return profiles.length;
}

/** A cache hit still requires fresh source bytes from the normal physical file reader. */
export async function readPreparedProfileMetadata(content: string, filename: string, sha256: string): Promise<ProfileMetadata | undefined> {
  if (path.basename(content) !== 'package' || path.basename(filename) !== filename) return undefined;
  const root = path.dirname(content);
  try {
    const locations = [path.join(root, ARTIFACT), path.join(path.dirname(root), KEY), path.join(content, 'package.json')];
    const stats = await Promise.all(locations.map(location => fs.lstat(location, { bigint: true })));
    if (stats.some(stat => !stat.isFile() || stat.isSymbolicLink()) || stats[0].size > BigInt(MAX_BYTES)
      || stats[1].size !== 32n || stats[2].size > BigInt(MAX_BYTES)) return undefined;
    const signature = stats.map((stat, index) => packageFileSignature(locations[index], stat)).join('\n');
    let known = artifacts.get(root);
    if (known?.signature !== signature) {
      const [artifact, key, manifest] = await Promise.all([
        readStablePackageFile(root, ARTIFACT, MAX_BYTES),
        readStablePackageFile(path.dirname(root), KEY, 32),
        readStablePackageFile(content, 'package.json', MAX_BYTES),
      ]);
      if (artifact.status !== 'read' || key.status !== 'read' || key.bytes.length !== 32 || manifest.status !== 'read') return undefined;
      const envelope: unknown = JSON.parse(artifact.bytes.toString('utf8'));
      if (!record(envelope) || typeof envelope.payload !== 'string' || typeof envelope.mac !== 'string'
        || !/^[a-f0-9]{64}$/.test(envelope.mac)
        || !timingSafeEqual(Buffer.from(envelope.mac, 'hex'), Buffer.from(sign(key.bytes, envelope.payload), 'hex'))) return undefined;
      const parsed: unknown = JSON.parse(envelope.payload);
      if (!validArtifact(parsed) || parsed.compiler !== await compilerIdentity() || parsed.manifest !== digest(manifest.bytes)) return undefined;
      known = { signature, profiles: new Map(parsed.profiles) };
      artifacts.set(root, known);
    }
    const metadata = known.profiles.get(filename);
    return metadata?.sha256 === sha256 ? metadata : undefined;
  } catch { return undefined; }
}

async function installationKey(root: string): Promise<Buffer> {
  const key = randomBytes(32);
  try {
    const handle = await fs.open(path.join(root, KEY), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try { await handle.writeFile(key); } finally { await handle.close(); }
    return key;
  } catch (error: unknown) {
    if (!record(error) || error.code !== 'EEXIST') throw error;
    const metadata = await fs.lstat(path.join(root, KEY));
    if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error('Invalid profile preparation key');
    const existing = await readStablePackageFile(root, KEY, 32);
    if (existing.status !== 'read' || existing.bytes.length !== 32) throw new Error('Invalid profile preparation key');
    return existing.bytes;
  }
}

function validArtifact(value: unknown): value is ProfileArtifact {
  if (!record(value) || value.schema !== SCHEMA || typeof value.compiler !== 'string' || typeof value.manifest !== 'string'
    || !Array.isArray(value.profiles) || value.profiles.length > 10_000) return false;
  const names = new Set<string>();
  return value.profiles.every(entry => {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || path.basename(entry[0]) !== entry[0]
      || names.has(entry[0]) || !validMetadata(entry[1])) return false;
    names.add(entry[0]);
    return true;
  });
}
function validMetadata(value: unknown): value is ProfileMetadata {
  if (!record(value) || typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256)
    || !record(value.identity) || value.identity.resourceType !== 'StructureDefinition' || typeof value.identity.url !== 'string'
    || (value.identity.version !== undefined && typeof value.identity.version !== 'string')
    || (value.identity.fhirVersion !== undefined && typeof value.identity.fhirVersion !== 'string') || !record(value.rules)) return false;
  const rules = value.rules;
  if (rules.declaredMinimums !== undefined && (!Array.isArray(rules.declaredMinimums)
    || rules.declaredMinimums.length > 32_768 || !rules.declaredMinimums.every((entry: unknown, offset: number) =>
      Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && entry[0].length <= 8_192
      && Number.isSafeInteger(entry[1]) && entry[1] >= 0 && entry[1] < 32_768
      && (offset === 0 || entry[1] > Number((rules.declaredMinimums as unknown[][])[offset - 1][1]))))) return false;
  return ['snapshot', 'differential'].every(section => {
    const indices: unknown = rules[section];
    return indices === undefined || Array.isArray(indices) && indices.length <= 32_768
      && indices.every((index: unknown, offset: number) => Number.isSafeInteger(index) && Number(index) >= 0
        && Number(index) < 32_768 && (offset === 0 || Number(index) > Number(indices[offset - 1])));
  });
}
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function digest(bytes: Buffer): string { return createHash('sha256').update(bytes).digest('hex'); }
function sign(key: Buffer, payload: string): string { return createHmac('sha256', key).update(payload).digest('hex'); }
