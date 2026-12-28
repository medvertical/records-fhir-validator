import { constants, promises as fs, type BigIntStats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { isSafePackageId, resolveContainedPackagePath, resolveContainedTemporaryPath } from './package-artifact-policy.js';

export interface KnownPackageMatch {
  packageId: string;
  pattern: string;
}

interface ParsedProfileCanonical {
  hostname: string;
  path: string;
  version?: string;
}

interface PackagePattern {
  packageId: string;
  name: string;
  matches(canonical: ParsedProfileCanonical): boolean;
}

const STATIC_PACKAGE_PATTERNS: PackagePattern[] = [
  packagePattern('hl7.fhir.us.davinci-pdex-plan-net', 'Da Vinci PDEX Plan-Net', canonical =>
    isHost(canonical, 'hl7.org') && hasPathPrefix(canonical, '/fhir/us/davinci-pdex-plan-net/')),
  packagePattern('hl7.fhir.us.davinci-pdex', 'Da Vinci PDEX', canonical =>
    isHost(canonical, 'hl7.org') && hasPathPrefix(canonical, '/fhir/us/davinci-pdex/')),
  packagePattern('hl7.fhir.us.davinci-pas', 'Da Vinci PAS', canonical =>
    isHost(canonical, 'hl7.org') && hasPathPrefix(canonical, '/fhir/us/davinci-pas/')),
  packagePattern('hl7.fhir.us.davinci-crd', 'Da Vinci CRD', canonical =>
    isHost(canonical, 'hl7.org') && hasPathPrefix(canonical, '/fhir/us/davinci-crd/')),
  packagePattern('hl7.fhir.us.davinci-dtr', 'Da Vinci DTR', canonical =>
    isHost(canonical, 'hl7.org') && hasPathPrefix(canonical, '/fhir/us/davinci-dtr/')),
  packagePattern('hl7.fhir.us.davinci-cdex', 'Da Vinci CDex', canonical =>
    isHost(canonical, 'hl7.org') && hasPathPrefix(canonical, '/fhir/us/davinci-cdex/')),
  packagePattern('hl7.fhir.us.davinci-hrex', 'Da Vinci HRex', canonical =>
    isHost(canonical, 'hl7.org') && hasPathPrefix(canonical, '/fhir/us/davinci-hrex/')),
  packagePattern('hl7.fhir.us.davinci-atr', 'Da Vinci ATR', canonical =>
    isHost(canonical, 'hl7.org') && hasPathPrefix(canonical, '/fhir/us/davinci-atr/')),
  packagePattern('hl7.fhir.us.carin-bb', 'CARIN Blue Button', canonical =>
    isHost(canonical, 'hl7.org') && hasPathPrefix(canonical, '/fhir/us/carin-bb/')),
  packagePattern('hl7.fhir.us.mcode', 'mCODE Oncology', canonical =>
    isHost(canonical, 'hl7.org') && hasPathPrefix(canonical, '/fhir/us/mcode/')),
  packagePattern('hl7.fhir.us.qicore', 'QI-Core', canonical =>
    isHost(canonical, 'hl7.org') && hasPathPrefix(canonical, '/fhir/us/qicore/')),
  packagePattern('hl7.fhir.us.core', 'US Core', canonical =>
    isHost(canonical, 'hl7.org') && hasPathPrefix(canonical, '/fhir/us/core/')),
  packagePattern('us.nlm.vsac', 'NLM VSAC', canonical =>
    (isHost(canonical, 'cts.nlm.nih.gov') && hasPathPrefix(canonical, '/fhir/'))
    || (isHost(canonical, 'fhir.org') && hasPathPrefix(canonical, '/packages/us.nlm.vsac/'))),
  packagePattern('us.cdc.phinvads', 'CDC PHINVADS', canonical =>
    (isHost(canonical, 'phinvads.cdc.gov') && hasPathPrefix(canonical, '/fhir/'))
    || (isHost(canonical, 'fhir.org') && hasPathPrefix(canonical, '/packages/us.cdc.phinvads/'))),
  packagePattern('hl7.fhir.uv.sdc', 'HL7 SDC', canonical =>
    isHost(canonical, 'hl7.org') && hasPathPrefix(canonical, '/fhir/uv/sdc/')),
  packagePattern('uk.core.r4.v2', 'UK Core', canonical =>
    isHost(canonical, 'fhir.hl7.org.uk') || isHost(canonical, 'fhir.uk')),
  packagePattern('nictiz.fhir.nl.r4.nl-core', 'Nictiz NL R4', canonical =>
    isHost(canonical, 'nictiz.nl') && hasPathPrefix(canonical, '/fhir/')),
  packagePattern('de.fhir.medication', 'German Medication IG', canonical =>
    isHost(canonical, 'ig.fhir.de') && hasPathPrefix(canonical, '/igs/medication/')),
  packagePattern('de.einwilligungsmanagement', 'German Consent Management', canonical =>
    isHost(canonical, 'fhir.de') && hasPathSegment(canonical, 'consentmanagement')),
  packagePattern('de.basisprofil.r4', 'German Basisprofile', canonical =>
    isHost(canonical, 'fhir.de')),
  packagePattern('de.gematik.isip', 'ISiP', canonical =>
    isHost(canonical, 'gematik.de') && hasPathSegment(canonical, 'isip')),
  packagePattern('de.gematik.erezept-eu.r4', 'gematik eRezept EU', canonical =>
    isHost(canonical, 'gematik.de') && hasPathSegment(canonical, 'erp-eu')),
  packagePattern('de.gematik.erezept-patientenrechnung.r4', 'gematik eRezept Patientenrechnung', canonical =>
    isHost(canonical, 'gematik.de') && hasPathSegment(canonical, 'erpchrg')),
  packagePattern('de.gematik.erezept-workflow.r4', 'gematik eRezept Workflow', canonical =>
    isHost(canonical, 'gematik.de') && hasPathSegment(canonical, 'erp')),
  packagePattern('de.gematik.epa.medication', 'gematik ePA Medication', canonical =>
    isHost(canonical, 'gematik.de') && hasPathSegment(canonical, 'epa-medication')),
  packagePattern('de.gematik.epa', 'gematik ePA', canonical =>
    isHost(canonical, 'gematik.de') && hasPathSegment(canonical, 'epa')),
  packagePattern('de.gematik.ti', 'gematik TI', canonical =>
    isHost(canonical, 'gematik.de') && hasPathSegment(canonical, 'ti')),
  packagePattern('de.gematik.fhir.directory', 'gematik TI-Directory', canonical =>
    isHost(canonical, 'gematik.de') && hasPathSegment(canonical, 'directory')),
  packagePattern('de.gematik.vsdm2', 'gematik VSDM 2', canonical =>
    isHost(canonical, 'gematik.de') && hasPathSegment(canonical, 'vsdm2')),
  packagePattern('de.gematik.terminology', 'gematik Terminology', canonical =>
    isHost(canonical, 'gematik.de') && hasPathSegment(canonical, 'terminology')),
  packagePattern('de.abda.erezeptabgabedatenpkv', 'ABDA eRezept Abgabedaten PKV', canonical =>
    isHost(canonical, 'fhir.abda.de') &&
    hasPathSegment(canonical, 'erezeptabgabedaten') &&
    canonical.path.includes('/dav-pkv-')),
  packagePattern('de.abda.erezeptabgabedaten', 'ABDA eRezept Abgabedaten', canonical =>
    isHost(canonical, 'fhir.abda.de') && hasPathSegment(canonical, 'erezeptabgabedaten')),
  packagePattern('de.gkvsv.erezeptabrechnungsdaten', 'GKV-SV eRezept Abrechnungsdaten', canonical =>
    isHost(canonical, 'fhir.gkvsv.de')),
  packagePattern('kbv.ita.eau', 'KBV eAU', canonical =>
    isHost(canonical, 'fhir.kbv.de') &&
    canonical.path.includes('/structuredefinition/kbv_') &&
    canonical.path.includes('_eau_')),
  packagePattern('kbv.ita.for', 'KBV FOR', canonical =>
    isHost(canonical, 'fhir.kbv.de') &&
    canonical.path.includes('/structuredefinition/kbv_') &&
    canonical.path.includes('_for_')),
  packagePattern('kbv.ita.erp', 'KBV eRezept', canonical =>
    isHost(canonical, 'fhir.kbv.de') &&
    canonical.path.includes('/structuredefinition/kbv_') &&
    canonical.path.includes('_erp_')),
  packagePattern('kbv.basis', 'KBV Basis', canonical =>
    isHost(canonical, 'fhir.kbv.de')),
  packagePattern('ch.fhir.ig.ch-core', 'Swiss FHIR IG', canonical =>
    isHost(canonical, 'fhir.ch') && hasPathPrefix(canonical, '/ig/ch-core/')),
  packagePattern('ch.fhir.ig.ch-ips', 'Swiss FHIR IG', canonical =>
    isHost(canonical, 'fhir.ch') && hasPathPrefix(canonical, '/ig/ch-ips/')),
  packagePattern('ch.fhir.ig.ch-emed', 'Swiss FHIR IG', canonical =>
    isHost(canonical, 'fhir.ch') && hasPathPrefix(canonical, '/ig/ch-emed/')),
  packagePattern('ch.fhir.ig.ch-epr-fhir', 'Swiss FHIR IG', canonical =>
    isHost(canonical, 'fhir.ch') && hasPathPrefix(canonical, '/ig/ch-epr-fhir/')),
  packagePattern('ch.fhir.ig.ch-lab-order', 'Swiss FHIR IG', canonical =>
    isHost(canonical, 'fhir.ch') && hasPathPrefix(canonical, '/ig/ch-lab-order/')),
  packagePattern('ch.fhir.ig.ch-orf', 'Swiss FHIR IG', canonical =>
    isHost(canonical, 'fhir.ch') && hasPathPrefix(canonical, '/ig/ch-orf/')),
  packagePattern('ch.fhir.ig.ch-term', 'Swiss FHIR IG', canonical =>
    isHost(canonical, 'fhir.ch') && hasPathPrefix(canonical, '/ig/ch-term/')),
  packagePattern('hl7.at.fhir.core.r5', 'HL7 Austria Core R5', canonical =>
    isHost(canonical, 'fhir.hl7.at') &&
    (hasPathPrefix(canonical, '/core/r5/') || hasPathPrefix(canonical, '/r5-core/') || hasPathPrefix(canonical, '/hl7.at.fhir.core.r5/'))),
  packagePattern('hl7.at.fhir.core.r4', 'HL7 Austria Core R4', canonical =>
    (isHost(canonical, 'hl7.at') &&
      (hasPathPrefix(canonical, '/fhir/hl7atcoreprofiles/') || hasPathPrefix(canonical, '/fhir/core/'))) ||
    (isHost(canonical, 'fhir.hl7.at') &&
      (hasPathPrefix(canonical, '/core/r4/') || hasPathPrefix(canonical, '/r4-core/') || hasPathPrefix(canonical, '/hl7.at.fhir.core.r4/')))),
  packagePattern('hl7.fhir.au.ereq', 'Australian eRequesting', canonical =>
    isHost(canonical, 'hl7.org.au') && hasPathPrefix(canonical, '/fhir/ereq/')),
  packagePattern('hl7.fhir.au.base', 'Australian Base', canonical =>
    isHost(canonical, 'hl7.org.au')),
  packagePattern('hl7.fhir.eu.eps', 'HL7 Europe EPS', canonical =>
    isHost(canonical, 'hl7.eu') && hasPathPrefix(canonical, '/fhir/eps/')),
  packagePattern('hl7.fhir.eu.laboratory', 'HL7 Europe Laboratory', canonical =>
    isHost(canonical, 'hl7.eu') && hasPathPrefix(canonical, '/fhir/laboratory/')),
  packagePattern('hl7.fhir.eu.hdr', 'HL7 Europe Hospital Discharge Report', canonical =>
    isHost(canonical, 'hl7.eu') && hasPathPrefix(canonical, '/fhir/hdr/')),
  packagePattern('hl7.fhir.eu.imaging', 'HL7 Europe Imaging', canonical =>
    isHost(canonical, 'hl7.eu') && hasPathPrefix(canonical, '/fhir/imaging/')),
  packagePattern('hl7.fhir.eu.mpd', 'HL7 Europe MPD', canonical =>
    isHost(canonical, 'hl7.eu') && hasPathPrefix(canonical, '/fhir/mpd/')),
  packagePattern('hl7.fhir.eu.extensions.r4', 'HL7 Europe Extensions R4', canonical =>
    isHost(canonical, 'hl7.eu') && hasPathPrefix(canonical, '/fhir/extensions/')),
  packagePattern('hl7.fhir.eu.base', 'HL7 Europe Base', canonical =>
    isHost(canonical, 'hl7.eu') && hasPathPrefix(canonical, '/fhir/base/')),
  packagePattern('xtehr.eu.ehds.models', 'Xt-EHR EHDS Models', canonical =>
    isHost(canonical, 'xt-ehr.eu') && hasPathPrefix(canonical, '/fhir/models/')),
  packagePattern('il.fhir.r4.dgmc', 'Israel DGMC', canonical =>
    isHost(canonical, 'fhir.dgmc.health.gov.il')),
  packagePattern('il.hdp.fhir.r4', 'Israel HDP', canonical =>
    isHost(canonical, 'hdp.fhir.health.gov.il')),
  packagePattern('il.core.fhir.r4', 'Israel Core', canonical =>
    isHost(canonical, 'fhir.health.gov.il')),
  packagePattern('hl7.fhir.ca.baseline', 'Canadian Baseline', canonical =>
    isHost(canonical, 'hl7.org') && hasPathPrefix(canonical, '/fhir/ca/')),
  packagePattern('who.fhir.anc-cds', 'WHO ANC-CDS', canonical =>
    isHost(canonical, 'fhir.org') && hasPathPrefix(canonical, '/guides/who/anc-cds/')),
];

export function detectKnownPackageForProfile(profileUrl: string): KnownPackageMatch | null {
  const canonical = parseProfileCanonical(profileUrl);
  if (!canonical) return null;

  for (const pattern of STATIC_PACKAGE_PATTERNS) {
    if (pattern.matches(canonical)) {
      return { packageId: pattern.packageId, pattern: pattern.name };
    }
  }

  if (isHost(canonical, 'gematik.de') && hasPathSegment(canonical, 'isik')) {
    return {
      packageId: detectIsikPackage(canonical),
      pattern: 'ISiK',
    };
  }

  const swissIgMatch = isHost(canonical, 'fhir.ch')
    ? canonical.path.match(/^\/ig\/(ch-[a-z0-9]+(?:-[a-z0-9]+)*)\//)
    : null;
  if (swissIgMatch?.[1]) {
    const packageId = `ch.fhir.ig.${swissIgMatch[1]}`;
    if (!isSafePackageId(packageId)) return null;
    return {
      packageId,
      pattern: 'Swiss FHIR IG',
    };
  }

  const austrianElgaMatch = isHost(canonical, 'fhir.hl7.at')
    ? canonical.path.match(/^\/elga\/([a-z0-9]+(?:-[a-z0-9]+)*)\/(r[456])\//)
      ?? canonical.path.match(/^\/hl7\.at\.fhir\.elga\.([a-z0-9]+(?:-[a-z0-9]+)*)\.(r[456])\//)
    : isHost(canonical, 'hl7.at')
      ? canonical.path.match(/^\/fhir\/elga\/([a-z0-9]+(?:-[a-z0-9]+)*)\/(?:(r[456])\/)?/)
      : null;
  if (austrianElgaMatch?.[1]) {
    const release = austrianElgaMatch[2] ?? 'r4';
    const packageId = `hl7.at.fhir.elga.${austrianElgaMatch[1]}.${release}`;
    if (!isSafePackageId(packageId)) return null;
    return {
      packageId,
      pattern: 'Austrian ELGA IG',
    };
  }

  const hl7UsMatch = isHost(canonical, 'hl7.org')
    ? canonical.path.match(/^\/fhir\/us\/([^/]+)\//)
    : null;
  if (hl7UsMatch?.[1]) {
    const packageId = `hl7.fhir.us.${hl7UsMatch[1]}`;
    if (!isSafePackageId(packageId)) return null;
    return {
      packageId,
      pattern: 'generic HL7 US',
    };
  }

  const hl7UvMatch = isHost(canonical, 'hl7.org')
    ? canonical.path.match(/^\/fhir\/uv\/([^/]+)\//)
    : null;
  if (hl7UvMatch?.[1]) {
    const packageId = `hl7.fhir.uv.${hl7UvMatch[1]}`;
    if (!isSafePackageId(packageId)) return null;
    return {
      packageId,
      pattern: 'generic HL7 UV',
    };
  }

  if (isHost(canonical, 'medizininformatik-initiative.de')) {
    const packageId = detectMiiPackage(canonical);
    if (!packageId) return null;
    return {
      packageId,
      pattern: 'MII',
    };
  }

  return null;
}

export function isResolvableProfileCanonical(profileUrl: string): boolean {
  return parseProfileCanonical(profileUrl) !== null;
}

function parseProfileCanonical(profileUrl: string): ParsedProfileCanonical | null {
  const raw = profileUrl.trim();
  if (!raw || raw.length > 8192 || /[\0\r\n]/.test(raw)) return null;
  const separatorIndex = raw.indexOf('|');
  const canonicalUrl = separatorIndex < 0 ? raw : raw.slice(0, separatorIndex);
  const version = separatorIndex < 0 ? undefined : raw.slice(separatorIndex + 1);
  if (!canonicalUrl || version === '' || version?.includes('|')) return null;

  try {
    const parsed = new URL(canonicalUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password || parsed.port) return null;
    return {
      hostname: parsed.hostname.toLowerCase(),
      path: parsed.pathname.toLowerCase(),
      version: version?.toLowerCase(),
    };
  } catch {
    return null;
  }
}

function detectIsikPackage(canonical: ParsedProfileCanonical): string {
  const legacyModuleBySegment: Array<[string, string]> = [
    ['vitalparameter', 'de.gematik.isik-vitalparameter'],
    ['medikation', 'de.gematik.isik-medikation'],
    ['labor', 'de.gematik.isik-labor'],
    ['dokumentenaustausch', 'de.gematik.isik-dokumentenaustausch'],
    ['terminplanung', 'de.gematik.isik-terminplanung'],
    ['abrechnung', 'de.gematik.isik-abrechnung'],
    ['basismodul', 'de.gematik.isik-basismodul'],
  ];
  if (/\/isik\/v[1-3]\//.test(canonical.path)) {
    for (const [segment, packageId] of legacyModuleBySegment) {
      if (hasPathSegment(canonical, segment)) return packageId;
    }
    return 'de.gematik.isik-basismodul';
  }
  if (canonical.version && /^[1-4](?:\.|$)/.test(canonical.version)) {
    return 'de.gematik.isik-basismodul';
  }
  return 'de.gematik.isik';
}

function detectMiiPackage(canonical: ParsedProfileCanonical): string | null {
  const isMii2026 = canonical.version?.startsWith('2026.') === true
    || canonical.version?.startsWith('2027.') === true
    || canonical.path.includes('/2026/')
    || canonical.path.includes('/2027/');
  if (isMii2026 && hasAnyPathSegment(canonical, ['modul-person', 'modul-diagnose', 'modul-prozedur', 'modul-fall'])) {
    return 'de.medizininformatikinitiative.kerndatensatz.base';
  }

  const packageByModule: Array<[string[], string]> = [
    [['modul-base'], 'de.medizininformatikinitiative.kerndatensatz.base'],
    [['modul-meta'], 'de.medizininformatikinitiative.kerndatensatz.meta'],
    [['modul-person'], 'de.medizininformatikinitiative.kerndatensatz.person'],
    [['modul-labor'], 'de.medizininformatikinitiative.kerndatensatz.laborbefund'],
    [['modul-diagnose'], 'de.medizininformatikinitiative.kerndatensatz.diagnose'],
    [['modul-prozedur'], 'de.medizininformatikinitiative.kerndatensatz.prozedur'],
    [['modul-fall'], 'de.medizininformatikinitiative.kerndatensatz.fall'],
    [['modul-medikation'], 'de.medizininformatikinitiative.kerndatensatz.medikation'],
    [['modul-consent', 'consent'], 'de.medizininformatikinitiative.kerndatensatz.consent'],
    [['modul-bildgebung', 'bildgebung'], 'de.medizininformatikinitiative.kerndatensatz.bildgebung'],
    [['modul-biobank', 'biobank'], 'de.medizininformatikinitiative.kerndatensatz.biobank'],
    [['modul-molgen', 'molgen'], 'de.medizininformatikinitiative.kerndatensatz.molgen'],
    [['modul-onko', 'modul-onkologie', 'onkologie'], 'de.medizininformatikinitiative.kerndatensatz.onkologie'],
    [['modul-patho', 'patho'], 'de.medizininformatikinitiative.kerndatensatz.patho'],
    [['modul-icu', 'icu', 'intensivmedizin'], 'de.medizininformatikinitiative.kerndatensatz.icu'],
    [['modul-pro'], 'de.medizininformatikinitiative.kerndatensatz.pros'],
    [['modul-dokument'], 'de.medizininformatikinitiative.kerndatensatz.dokument'],
    [['modul-kardio', 'kardiologie'], 'de.medizininformatikinitiative.kerndatensatz.kardiologie'],
    [['modul-lungenfunktion'], 'de.medizininformatikinitiative.kerndatensatz.lungenfunktion'],
    [['modul-seltene'], 'de.medizininformatikinitiative.kerndatensatz.seltene'],
    [['modul-soziodemographie'], 'de.medizininformatikinitiative.kerndatensatz.soziodemographie'],
    [['modul-studie'], 'de.medizininformatikinitiative.kerndatensatz.studie'],
    [['modul-symptom'], 'de.medizininformatikinitiative.kerndatensatz.symptom'],
  ];
  for (const [segments, packageId] of packageByModule) {
    if (hasAnyPathSegment(canonical, segments)) return packageId;
  }
  if (canonical.path.includes('molekulargenetisch')) {
    return 'de.medizininformatikinitiative.kerndatensatz.molgen';
  }
  if (hasPathPrefix(canonical, '/fhir/core/structuredefinition/')) {
    return isMii2026
      ? 'de.medizininformatikinitiative.kerndatensatz.base'
      : 'de.medizininformatikinitiative.kerndatensatz.person';
  }
  return null;
}

function packagePattern(
  packageId: string,
  name: string,
  matches: PackagePattern['matches'],
): PackagePattern {
  return { packageId, name, matches };
}

function isHost(canonical: ParsedProfileCanonical, domain: string): boolean {
  return canonical.hostname === domain || canonical.hostname.endsWith(`.${domain}`);
}

function hasPathPrefix(canonical: ParsedProfileCanonical, prefix: string): boolean {
  return canonical.path.startsWith(prefix);
}

function hasPathSegment(canonical: ParsedProfileCanonical, segment: string): boolean {
  return canonical.path.split('/').includes(segment);
}

function hasAnyPathSegment(canonical: ParsedProfileCanonical, segments: string[]): boolean {
  return segments.some(segment => hasPathSegment(canonical, segment));
}

export const SD_LOADER_INDEX_FILENAME = 'sdloader-profile-index.json';

export async function invalidatePackageProfileIndex(cachePath: string): Promise<void> {
  try {
    await fs.unlink(path.join(cachePath, SD_LOADER_INDEX_FILENAME));
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }
}

export interface PackageDirectoryOperations {
  access(targetPath: string): Promise<void>;
  mkdtemp(prefix: string): Promise<string>;
  rename(oldPath: string, newPath: string): Promise<void>;
  rm(targetPath: string, options: { recursive: true; force: true }): Promise<void>;
}

const defaultOperations: PackageDirectoryOperations = {
  access: targetPath => fs.access(targetPath),
  mkdtemp: prefix => fs.mkdtemp(prefix),
  rename: (oldPath, newPath) => fs.rename(oldPath, newPath),
  rm: (targetPath, options) => fs.rm(targetPath, options),
};

export async function replaceInstalledPackageDirectory(params: {
  cachePath: string;
  packageId: string;
  version: string;
  replacementPath: string;
  operations?: PackageDirectoryOperations;
}): Promise<void> {
  const {
    cachePath,
    packageId,
    version,
    replacementPath,
    operations = defaultOperations,
  } = params;
  const targetPath = resolveContainedPackagePath(cachePath, packageId, version);
  assertContainedReplacementPath(cachePath, packageId, replacementPath);

  if (!await pathExists(targetPath, operations)) {
    await operations.rename(replacementPath, targetPath);
    return;
  }

  const backupPath = await operations.mkdtemp(
    resolveContainedTemporaryPath(cachePath, `${packageId}-backup`),
  );
  await operations.rm(backupPath, { recursive: true, force: true });
  await operations.rename(targetPath, backupPath);

  try {
    await operations.rename(replacementPath, targetPath);
  } catch (replacementError) {
    try {
      await operations.rename(backupPath, targetPath);
    } catch {
      throw new Error('Package replacement and rollback failed');
    }
    throw replacementError;
  }

  await operations.rm(backupPath, { recursive: true, force: true }).catch(() => undefined);
}

async function pathExists(
  targetPath: string,
  operations: PackageDirectoryOperations,
): Promise<boolean> {
  try {
    await operations.access(targetPath);
    return true;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw error;
  }
}

function assertContainedReplacementPath(
  cachePath: string,
  packageId: string,
  replacementPath: string,
): void {
  const root = path.resolve(cachePath);
  const replacement = path.resolve(replacementPath);
  if (
    path.dirname(replacement) !== root
    || !path.basename(replacement).startsWith(`.temp-${packageId}-`)
  ) {
    throw new Error('Replacement package path escapes the cache root');
  }
}

export type PackageFileRead = { status: 'read'; bytes: Buffer; boundary: string; signature: string }
  | { status: 'absent'; boundary: string }
  | { status: 'unavailable'; cause: 'unsafe-file' | 'resource-too-large' | 'source-changed' };

/** Bind the size, identity and bytes of a package file to one physical read. */
export async function readStablePackageFile(
  directory: string, filename: string, maxBytes: number, expectedBoundary?: string,
): Promise<PackageFileRead> {
  const boundary = await fs.realpath(directory);
  if (expectedBoundary !== undefined && boundary !== expectedBoundary)
    return { status: 'unavailable', cause: 'source-changed' };
  const owner = await fs.stat(boundary, { bigint: true }).catch((error: unknown) => {
    if (hasErrorCode(error, ['ENOENT', 'ELOOP', 'ESTALE'])) return null;
    throw error;
  });
  if (!owner) return { status: 'unavailable', cause: 'source-changed' };
  const candidate = path.resolve(directory, filename);
  let file: string;
  try { file = await fs.realpath(candidate); } catch (error: unknown) {
    if (!hasErrorCode(error, ['ENOENT'])) throw error;
    if (!await isAbsentLeaf(candidate)) return { status: 'unavailable', cause: 'unsafe-file' };
    return await sameDirectoryOwner(directory, boundary, owner)
      ? { status: 'absent', boundary } : { status: 'unavailable', cause: 'source-changed' };
  }
  const relative = path.relative(boundary, file);
  if (!owner.isDirectory() || !relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    return { status: 'unavailable', cause: 'unsafe-file' };
  try {
    const prior = await fs.stat(file, { bigint: true });
    if (!prior.isFile() || prior.size > BigInt(maxBytes))
      return { status: 'unavailable', cause: 'resource-too-large' };
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      .catch((error: unknown) => {
        if (hasErrorCode(error, ['ENOENT', 'ELOOP', 'ESTALE'])) return null;
        throw error;
      });
    if (!handle) return { status: 'unavailable', cause: 'source-changed' };
    try {
      if (!sameFile(prior, await handle.stat({ bigint: true }))) return { status: 'unavailable', cause: 'source-changed' };
      const bytes = await readBoundBytes(handle, Number(prior.size));
      if (bytes.length > maxBytes) return { status: 'unavailable', cause: 'resource-too-large' };
      if (BigInt(bytes.length) !== prior.size || !sameFile(prior, await handle.stat({ bigint: true })))
        return { status: 'unavailable', cause: 'source-changed' };
      if (await fs.realpath(directory) !== boundary || await fs.realpath(candidate) !== file
        || !sameOwner(owner, await fs.stat(boundary, { bigint: true }))
        || !sameFile(prior, await fs.stat(file, { bigint: true })))
        return { status: 'unavailable', cause: 'source-changed' };
      return { status: 'read', bytes, boundary, signature: packageFileSignature(file, prior) };
    } finally { await handle.close(); }
  } catch (error: unknown) {
    if (hasErrorCode(error, ['ENOENT', 'ELOOP', 'ESTALE'])) return { status: 'unavailable', cause: 'source-changed' };
    throw error;
  }
}

/** The same physical identity fields accepted by the stable reader, including the resolved path. */
export function packageFileSignature(file: string, stats: BigIntStats): string {
  return `${file}:${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
}

async function readBoundBytes(handle: FileHandle, priorSize: number): Promise<Buffer> {
  // One extra byte detects growth without an unbounded read to EOF.
  const buffer = Buffer.allocUnsafe(priorSize + 1);
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return buffer.subarray(0, length);
}

async function isAbsentLeaf(candidate: string): Promise<boolean> {
  // Broken links are existing leaves, not evidence of an absent index.
  try { await fs.lstat(candidate); return false; }
  catch (error: unknown) { if (hasErrorCode(error, ['ENOENT'])) return true; throw error; }
}

async function sameDirectoryOwner(directory: string, boundary: string, owner: BigIntStats): Promise<boolean> {
  try { return await fs.realpath(directory) === boundary && sameOwner(owner, await fs.stat(boundary, { bigint: true })); }
  catch { return false; }
}

function sameOwner(a: BigIntStats, b: BigIntStats): boolean { return a.dev === b.dev && a.ino === b.ino; }
function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.isFile() && b.isFile() && sameOwner(a, b) && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
function hasErrorCode(error: unknown, codes: string[]): boolean {
  return error !== null && typeof error === 'object' && 'code' in error
    && typeof error.code === 'string' && codes.includes(error.code);
}
