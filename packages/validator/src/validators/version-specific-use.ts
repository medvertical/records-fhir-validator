/**
 * FHIR `version-specific-use` Extension Evaluator
 *
 * Evaluates `http://hl7.org/fhir/StructureDefinition/version-specific-use`
 * (`startFhirVersion` / `endFhirVersion`, inclusive at major.minor granularity)
 * used on `SearchParameter._base[]` and `ElementDefinition.type._targetProfile[]`.
 */

export const VERSION_SPECIFIC_USE_EXT_URL =
  'http://hl7.org/fhir/StructureDefinition/version-specific-use';

export type FhirReleaseFamily = 'R4' | 'R4B' | 'R5' | 'R6';

interface MajorMinor {
  major: number;
  minor: number;
}

export interface VersionSpecificRange {
  start?: MajorMinor;
  end?: MajorMinor;
}

export function releaseToMajorMinor(version: FhirReleaseFamily): MajorMinor {
  switch (version) {
    case 'R4': return { major: 4, minor: 0 };
    case 'R4B': return { major: 4, minor: 3 };
    case 'R5': return { major: 5, minor: 0 };
    case 'R6': return { major: 6, minor: 0 };
  }
}

export function getVersionSpecificRange(sidecarEntry: unknown): VersionSpecificRange | null {
  if (!isRecord(sidecarEntry) || !Array.isArray(sidecarEntry.extension)) return null;
  for (const ext of sidecarEntry.extension) {
    if (!isRecord(ext) || ext.url !== VERSION_SPECIFIC_USE_EXT_URL || !Array.isArray(ext.extension)) continue;
    let start: MajorMinor | undefined;
    let end: MajorMinor | undefined;
    for (const sub of ext.extension) {
      if (!isRecord(sub) || typeof sub.valueCode !== 'string') continue;
      if (sub.url === 'startFhirVersion') start = parseMajorMinor(sub.valueCode);
      else if (sub.url === 'endFhirVersion') end = parseMajorMinor(sub.valueCode);
    }
    if (start || end) return { start, end };
  }
  return null;
}

export function isVersionSpecificEntryApplicable(
  sidecarEntry: unknown,
  fhirVersion: FhirReleaseFamily,
): boolean {
  const range = getVersionSpecificRange(sidecarEntry);
  if (!range) return true;
  const current = releaseToMajorMinor(fhirVersion);
  if (range.start && compareMajorMinor(current, range.start) < 0) return false;
  if (range.end && compareMajorMinor(current, range.end) > 0) return false;
  return true;
}

export function filterVersionSpecificStrings(
  values: readonly string[],
  sidecar: unknown,
  fhirVersion: FhirReleaseFamily,
): string[] {
  const sidecars = Array.isArray(sidecar) ? sidecar : [];
  const active: string[] = [];
  for (let i = 0; i < values.length; i++) {
    const val = values[i];
    if (typeof val !== 'string' || !val) continue;
    if (isVersionSpecificEntryApplicable(sidecars[i], fhirVersion)) {
      active.push(val);
    }
  }
  return active;
}

export function applicableFhirFamiliesForSidecar(
  sidecarEntry: unknown,
  currentVersion: 'R4' | 'R5' | 'R6',
): Array<'R4' | 'R5' | 'R6'> {
  const range = getVersionSpecificRange(sidecarEntry);
  if (!range) return [currentVersion];
  const families: Array<'R4' | 'R5' | 'R6'> = [];
  for (const candidate of ['R4', 'R5', 'R6'] as const) {
    if (isVersionSpecificEntryApplicable(sidecarEntry, candidate)) {
      families.push(candidate);
    }
  }
  return families.length > 0 ? families : [currentVersion];
}

function parseMajorMinor(raw: string): MajorMinor | undefined {
  const match = raw.trim().match(/^(\d+)\.(\d+)/);
  if (!match) return undefined;
  return { major: Number.parseInt(match[1], 10), minor: Number.parseInt(match[2], 10) };
}

function compareMajorMinor(a: MajorMinor, b: MajorMinor): number {
  return a.major !== b.major ? a.major - b.major : a.minor - b.minor;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
