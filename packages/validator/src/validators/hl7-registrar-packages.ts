import type { ValidationIssue } from '@records-fhir/validation-types';
import { promises as fs, type Dirent } from 'node:fs';
import * as path from 'node:path';
import { createValidationIssue } from '../issues/index.js';
import { resolveValueSetPackageDirectories } from './valueset-package-resource-access.js';
import { comparePackageVersions, type ValueSet } from './valueset-types.js';

/**
 * HL7 Terminology and the core specification register what HL7 names: its
 * identifier systems and the OIDs of its international code systems.
 */
const REGISTRAR_PACKAGE = /^(hl7\.terminology(?:\.r\d+)?|hl7\.fhir\.r\d+b?\.core)#(.+)$/;
const EXAMPLE_PACKAGE = /^hl7\.fhir\.r\d+b?\.examples(?:#|$)/i;
const SKIP_VALUESET_OID_SCAN_PACKAGE = /^(?:us\.nlm\.vsac|hl7\.terminology(?:\.r\d+)?|hl7\.fhir\.r\d+b?\.(?:core|examples))(?:#|$)/i;

/**
 * HL7 international core/THO OID arcs (`2.16.840.1.113883.{4,5,6,12,18}.*`)
 * remain owned exclusively by HL7 Terminology and FHIR core packages so third-party
 * IGs cannot relabel HL7 v2/v3/external table OIDs to local URLs. Affiliate and
 * national OIDs (e.g. `1.2.40.*` AT, `2.16.756.*` CH, `1.2.276.*` DE, and HL7
 * affiliate `.2.*`/`.3.*` arcs) resolve from any installed package.
 */
const HL7_INTERNATIONAL_REGISTRAR_OID = /^urn:oid:2\.16\.840\.1\.113883\.(?:4|5|6|12|18)\./;
const AT_CORE_VALUESET_SYSTEM_OID_EXT = /\/StructureDefinition\/at-core-ext-valueset-systemoid(?:$|\|)/;

const MAX_CODESYSTEM_OID_BYTES = 5 * 1024 * 1024;
const MAX_VALUESET_OID_BYTES = 2 * 1024 * 1024;
const INDEX_BATCH_SIZE = 32;
const FILE_BATCH_SIZE = 48;

/**
 * The package roots of the newest installed release of each registrar.
 * Retired entries stay in HL7 Terminology, so the newest release holds them all.
 */
export async function newestRegistrarPackages(directories: readonly string[]): Promise<string[]> {
  const newest = new Map<string, { version: string; packageRoot: string }>();
  for (const directory of directories) {
    let entries: string[];
    try {
      entries = await fs.readdir(directory);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const match = entry.match(REGISTRAR_PACKAGE);
      if (!match) continue;
      const current = newest.get(match[1]);
      if (current && comparePackageVersions(match[2], current.version) <= 0) continue;
      const packageRoot = await packageRootOf(path.join(directory, entry));
      if (packageRoot) newest.set(match[1], { version: match[2], packageRoot });
    }
  }
  return [...newest.values()].map(({ packageRoot }) => packageRoot).sort();
}

async function packageRootOf(packageDir: string): Promise<string | null> {
  for (const candidate of [path.join(packageDir, 'package'), packageDir]) {
    try {
      if ((await fs.stat(path.join(candidate, 'package.json'))).isFile()) return candidate;
    } catch { /* try the other layout */ }
  }
  return null;
}

let namespaces: { signature: string; bases: Promise<readonly string[]> } | undefined;

/**
 * Whether `system` sits in the CodeSystem space of an HL7 package that is
 * installed — HL7 Terminology (`http://terminology.hl7.org/CodeSystem/…`) or an
 * IG under `http://hl7.org/fhir/…`. Only there does a missing definition mean
 * the URL is wrong rather than that its package is absent. A misspelt segment
 * (`…/codesystem/consentscope`) still names that space.
 */
export async function inInstalledHl7CodeSystemSpace(
  system: string,
  directories: readonly string[] = resolveValueSetPackageDirectories(),
): Promise<boolean> {
  if (!system.startsWith('http://terminology.hl7.org/') && !system.startsWith('http://hl7.org/fhir/')) return false;
  const bases = await installedHl7CanonicalBases(directories);
  const lowerSystem = system.toLowerCase();
  return bases.some(base => lowerSystem.startsWith(`${base.toLowerCase()}/codesystem/`));
}

/** The canonical bases of the installed HL7 IGs and of HL7 Terminology. */
export async function installedHl7CanonicalBases(directories: readonly string[]): Promise<readonly string[]> {
  const packageDirs: string[] = [];
  for (const directory of directories) {
    try {
      for (const entry of await fs.readdir(directory)) {
        if (entry.includes('#')) packageDirs.push(path.join(directory, entry));
      }
    } catch { /* an absent store holds nothing */ }
  }
  const signature = packageDirs.sort().join('\n');
  if (namespaces?.signature !== signature) {
    namespaces = { signature, bases: readHl7CanonicalBases(packageDirs) };
  }
  return namespaces.bases;
}

async function readHl7CanonicalBases(packageDirs: readonly string[]): Promise<readonly string[]> {
  const bases = new Set<string>();
  for (const packageDir of packageDirs) {
    const packageRoot = await packageRootOf(packageDir);
    if (!packageRoot) continue;
    try {
      const manifest = JSON.parse(await fs.readFile(path.join(packageRoot, 'package.json'), 'utf8')) as { canonical?: unknown };
      const canonical = typeof manifest.canonical === 'string' ? manifest.canonical.replace(/\/$/, '') : '';
      if (canonical === 'http://terminology.hl7.org'
        || (canonical.startsWith('http://hl7.org/fhir/') && canonical.length > 'http://hl7.org/fhir/'.length)) {
        bases.add(canonical);
      }
    } catch { /* a package without a readable manifest declares no namespace */ }
  }
  return [...bases];
}

function normalizeOidUri(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.startsWith('urn:oid:') && trimmed.length > 'urn:oid:'.length) return trimmed;
  if (/^[0-2](?:\.(?:0|[1-9][0-9]*))+$/.test(trimmed)) return `urn:oid:${trimmed}`;
  return undefined;
}

/**
 * Extracts OID -> canonical CodeSystem URL pairs declared via HL7 Austria's
 * `at-core-ext-valueset-systemoid` extension on `ValueSet.compose.{include,exclude}`
 * or `ValueSet.expansion.contains`.
 */
export function extractValueSetSystemOidMappings(resource: unknown): Map<string, Set<string>> {
  const mappings = new Map<string, Set<string>>();
  if (!isRecord(resource) || resource.resourceType !== 'ValueSet') return mappings;

  const recordEntry = (entry: Record<string, unknown>): void => {
    const rawSystem = typeof entry.system === 'string' ? entry.system.split('|')[0]?.trim() : undefined;
    if (!rawSystem || rawSystem.startsWith('urn:oid:')) return;
    const extensionLists = [
      Array.isArray(entry.extension) ? entry.extension : [],
      isRecord(entry._system) && Array.isArray(entry._system.extension) ? entry._system.extension : [],
    ];
    for (const extensions of extensionLists) {
      for (const ext of extensions) {
        if (!isRecord(ext) || typeof ext.url !== 'string' || !AT_CORE_VALUESET_SYSTEM_OID_EXT.test(ext.url)) continue;
        const oid = normalizeOidUri(ext.valueOid ?? ext.valueUri ?? ext.valueString);
        if (!oid) continue;
        const canonicals = mappings.get(oid) ?? new Set<string>();
        canonicals.add(rawSystem);
        mappings.set(oid, canonicals);
      }
    }
  };

  if (isRecord(resource.compose)) {
    for (const part of ['include', 'exclude'] as const) {
      const entries = resource.compose[part];
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (isRecord(entry)) recordEntry(entry);
      }
    }
  }

  const walkContains = (items: unknown, visited: WeakSet<object>): void => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (!isRecord(item) || visited.has(item)) continue;
      visited.add(item);
      recordEntry(item);
      if (Array.isArray(item.contains)) walkContains(item.contains, visited);
    }
  };
  if (isRecord(resource.expansion)) {
    walkContains(resource.expansion.contains, new WeakSet<object>());
  }

  return mappings;
}

/**
 * A ValueSet names the code systems it draws on by their canonical URL. An
 * OID registered for a code system with another canonical
 * (`urn:oid:2.16.840.1.113883.5.1008` for v3-NullFlavor, or national ELGA/DACH
 * CodeSystem OIDs) is an identifier, not that URL, and is rejected in
 * `compose.include` and `compose.exclude`. A code system whose canonical is its
 * OID (CDC Race & Ethnicity, Swiss EPR OID CodeSystems) is named correctly that way.
 */
export async function validateValueSetIncludeSystemOids(
  resource: unknown,
  directories: readonly string[] = resolveValueSetPackageDirectories(),
): Promise<ValidationIssue[]> {
  if (!isRecord(resource) || resource.resourceType !== 'ValueSet' || !isRecord(resource.compose)) return [];
  const issues: ValidationIssue[] = [];
  for (const part of ['include', 'exclude'] as const) {
    const entries = resource.compose[part];
    if (!Array.isArray(entries)) continue;
    for (const [index, entry] of entries.entries()) {
      const system = isRecord(entry) ? entry.system : undefined;
      if (typeof system !== 'string' || !system.startsWith('urn:oid:')) continue;
      const canonicals = await canonicalsForCodeSystemOid(system, directories);
      if (canonicals.length === 0) continue;
      issues.push(createValidationIssue({
        code: 'tx-valueset-compose-system-oid',
        path: `ValueSet.compose.${part}[${index}]`,
        resourceType: 'ValueSet',
        customMessage: canonicals.length === 1
          ? `It is not valid to refer to a CodeSystem by an identifier like this '${system}' - use '${canonicals[0]}'`
          : `It is not valid to refer to a CodeSystem by an identifier like this '${system}', `
            + `and the identifier matches to multiple CodeSystem resources (${canonicals.join(',')})`,
        severityOverride: 'error',
        details: { system, canonicals },
      }));
    }
  }
  return issues;
}

type OidRegistry = { byOid: Map<string, Set<string>>; selfNamed: Set<string> };

let registry: { signature: string; oids: Promise<OidRegistry> } | undefined;

export function clearCodeSystemOidRegistryCache(): void {
  registry = undefined;
}

/**
 * The canonical URLs of the code systems registered under `oid` across installed
 * HL7 and national packages (including `at-core-ext-valueset-systemoid`), or `[]`
 * when `oid` is self-named (`CodeSystem.url === oid`) or unknown.
 */
export async function canonicalsForCodeSystemOid(
  oid: string,
  directories: readonly string[] = resolveValueSetPackageDirectories(),
  additionalValueSets?: readonly (ValueSet | null | undefined)[],
): Promise<string[]> {
  const normalizedOid = normalizeOidUri(oid);
  if (!normalizedOid) return [];

  const collected = new Set<string>();
  if (additionalValueSets) {
    for (const vs of additionalValueSets) {
      if (!vs) continue;
      for (const canonical of extractValueSetSystemOidMappings(vs).get(normalizedOid) ?? []) {
        collected.add(canonical);
      }
    }
  }

  const packages = await discoverOidPackages(directories);
  if (packages.length > 0) {
    const signature = packages.map(pkg => `${pkg.packageRoot}@${pkg.mtimeTag}:${pkg.isHl7Registrar ? '1' : '0'}`).join('\n');
    if (registry?.signature !== signature) {
      registry = { signature, oids: collectOids(packages) };
    }
    const { byOid, selfNamed } = await registry.oids;
    if (selfNamed.has(normalizedOid)) return [];
    for (const canonical of byOid.get(normalizedOid) ?? []) {
      collected.add(canonical);
    }
  }

  return [...collected].sort();
}

interface SelectedOidPackage {
  readonly entryName: string;
  readonly baseName: string;
  readonly version?: string;
  readonly storeRank: number;
  readonly packageRoot: string;
  readonly isHl7Registrar: boolean;
  readonly mtimeTag: string;
}

async function discoverOidPackages(directories: readonly string[]): Promise<SelectedOidPackage[]> {
  const selected = new Map<string, SelectedOidPackage>();
  for (const [storeRank, directory] of directories.entries()) {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || EXAMPLE_PACKAGE.test(entry.name)) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const fullDir = path.join(directory, entry.name);
      const packageRoot = await packageRootOf(fullDir);
      if (!packageRoot) continue;
      let mtimeTag = '0';
      try {
        mtimeTag = String(Math.trunc((await fs.stat(packageRoot)).mtimeMs));
      } catch {
        continue;
      }

      const registrarMatch = entry.name.match(REGISTRAR_PACKAGE);
      const hashIdx = entry.name.indexOf('#');
      const baseName = registrarMatch ? registrarMatch[1]! : (hashIdx >= 0 ? entry.name.slice(0, hashIdx) : entry.name);
      const version = registrarMatch ? registrarMatch[2] : (hashIdx >= 0 ? entry.name.slice(hashIdx + 1) : undefined);
      const key = version ? baseName : `${baseName}@store:${storeRank}`;
      const previous = selected.get(key);
      if (previous) {
        const cmp = comparePackageVersions(version, previous.version);
        if (cmp < 0 || (cmp === 0 && storeRank >= previous.storeRank)) continue;
      }
      selected.set(key, {
        entryName: entry.name,
        baseName,
        version,
        storeRank,
        packageRoot,
        isHl7Registrar: Boolean(registrarMatch),
        mtimeTag,
      });
    }
  }
  return [...selected.values()].sort((a, b) => a.packageRoot.localeCompare(b.packageRoot));
}

async function collectOids(packages: readonly SelectedOidPackage[]): Promise<OidRegistry> {
  const byOid = new Map<string, Set<string>>();
  const selfNamed = new Set<string>();
  const seenRegistrarUrls = new Set<string>();
  const seenOtherUrls = new Set<string>();
  const codeSystemTasks: Array<{ filePath: string; isHl7Registrar: boolean }> = [];
  const valueSetFiles: string[] = [];

  const registerOid = (oid: string, canonical: string, isHl7Registrar: boolean): void => {
    if (!isHl7Registrar && HL7_INTERNATIONAL_REGISTRAR_OID.test(oid)) return;
    const set = byOid.get(oid) ?? new Set<string>();
    set.add(canonical);
    byOid.set(oid, set);
  };

  for (let offset = 0; offset < packages.length; offset += INDEX_BATCH_SIZE) {
    const chunk = packages.slice(offset, offset + INDEX_BATCH_SIZE);
    const results = await Promise.all(chunk.map(async pkg => ({
      pkg,
      files: await packageTerminologyFiles(pkg.packageRoot, !SKIP_VALUESET_OID_SCAN_PACKAGE.test(pkg.entryName)),
    })));
    for (const { pkg, files } of results) {
      for (const cs of files.codeSystems) {
        if (cs.url && cs.url.startsWith('urn:oid:')) {
          selfNamed.add(cs.url);
          continue;
        }
        if (cs.url) {
          const seen = pkg.isHl7Registrar ? seenRegistrarUrls : seenOtherUrls;
          if (seen.has(cs.url) && !pkg.isHl7Registrar) continue;
          seen.add(cs.url);
        }
        codeSystemTasks.push({ filePath: cs.filePath, isHl7Registrar: pkg.isHl7Registrar });
      }
      for (const vsPath of files.valueSets) valueSetFiles.push(vsPath);
    }
  }

  for (let offset = 0; offset < codeSystemTasks.length; offset += FILE_BATCH_SIZE) {
    const chunk = codeSystemTasks.slice(offset, offset + FILE_BATCH_SIZE);
    await Promise.all(chunk.map(async ({ filePath, isHl7Registrar }) => {
      const codeSystem = await readJsonFiltered(filePath, MAX_CODESYSTEM_OID_BYTES, 'urn:oid:');
      if (!codeSystem || codeSystem.resourceType !== 'CodeSystem' || typeof codeSystem.url !== 'string') return;
      if (codeSystem.url.startsWith('urn:oid:')) {
        selfNamed.add(codeSystem.url);
        return;
      }
      for (const identifier of Array.isArray(codeSystem.identifier) ? codeSystem.identifier : []) {
        const oid = isRecord(identifier) ? normalizeOidUri(identifier.value) : undefined;
        if (oid) registerOid(oid, codeSystem.url, isHl7Registrar);
      }
    }));
  }

  for (let offset = 0; offset < valueSetFiles.length; offset += FILE_BATCH_SIZE) {
    const chunk = valueSetFiles.slice(offset, offset + FILE_BATCH_SIZE);
    await Promise.all(chunk.map(async filePath => {
      const valueSet = await readJsonFiltered(filePath, MAX_VALUESET_OID_BYTES, 'at-core-ext-valueset-systemoid');
      if (!valueSet) return;
      for (const [oid, canonicals] of extractValueSetSystemOidMappings(valueSet)) {
        for (const canonical of canonicals) registerOid(oid, canonical, false);
      }
    }));
  }

  return { byOid, selfNamed };
}

async function packageTerminologyFiles(
  packageRoot: string,
  includeValueSets: boolean,
): Promise<{ codeSystems: Array<{ filePath: string; url?: string }>; valueSets: string[] }> {
  const index = await readJsonFiltered(path.join(packageRoot, '.index.json'), 8 * 1024 * 1024);
  if (index && Array.isArray(index.files) && index.files.length > 0) {
    const codeSystems: Array<{ filePath: string; url?: string }> = [];
    const valueSets: string[] = [];
    for (const file of index.files) {
      if (!isRecord(file) || typeof file.filename !== 'string') continue;
      if (file.resourceType === 'CodeSystem') {
        codeSystems.push({
          filePath: path.join(packageRoot, file.filename),
          ...(typeof file.url === 'string' ? { url: file.url } : {}),
        });
      } else if (includeValueSets && file.resourceType === 'ValueSet') {
        valueSets.push(path.join(packageRoot, file.filename));
      }
    }
    return { codeSystems, valueSets };
  }
  try {
    const names = await fs.readdir(packageRoot);
    return {
      codeSystems: names
        .filter(name => name.startsWith('CodeSystem-') && name.endsWith('.json'))
        .map(name => ({ filePath: path.join(packageRoot, name) })),
      valueSets: includeValueSets
        ? names
            .filter(name => name.startsWith('ValueSet-') && name.endsWith('.json'))
            .map(name => path.join(packageRoot, name))
        : [],
    };
  } catch {
    return { codeSystems: [], valueSets: [] };
  }
}

async function readJsonFiltered(
  filePath: string,
  maxBytes: number,
  requiredSubstring?: string,
): Promise<Record<string, unknown> | null> {
  try {
    const stats = await fs.stat(filePath);
    if (!stats.isFile() || stats.size > maxBytes) return null;
    const raw = await fs.readFile(filePath, 'utf8');
    if (requiredSubstring && !raw.includes(requiredSubstring)) return null;
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
