import type SnapshotShape from './unm49-provider-snapshot.json';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { getProfileSource, getProfileSourceCaptureScope } from '../persistence/profile-source.js';
import { captureValidationDependency } from '../validation-dependency-snapshot.js';
import { normalizeKnownCodeSystemCanonical, verifiedCodeSystemResult, type CodeSystemValidationResult } from './code-system-validation-evidence.js';
import { assessTerminologyLabels, displayUnverifiedMessage, type LocalDisplayAssessment } from './terminology-api-cache.js';
import { isCodeSystemForRequestedRelease } from './terminology-api-client.js';
import type { FhirVersion } from './terminology-server-capabilities-probe.js';
import type { ValueSetCache } from './valueset-cache.js';
import { hasUnknownTerminologyModifiers } from './valueset-package-search.js';
import { versionedCacheKey, type CodeSystem, type ValueSetComposeInclude } from './valueset-types.js';

export interface CurrencyProviderSnapshot {
  readonly kind: 'provider-snapshot';
  readonly canonical: 'urn:iso:std:iso:4217';
  readonly businessVersion: null;
  readonly language: 'en';
  readonly coverage: 'listed-currency-codes-only';
  readonly sources: ReadonlyArray<Readonly<Record<string, string>>>;
  readonly rows: ReadonlyArray<readonly [string, readonly string[]]>;
}
export const currencyCanonical = 'urn:iso:std:iso:4217';
export const currencyProviderIdentity = 'SIX:ISO4217:2a8fd0c65463f6a9efac0e015e626c5860f47e330d9b68728705140d722ca0a6';
const acceptedInventorySha256 = currencyProviderIdentity.split(':')[2];
const verifiedInventories = new WeakSet<CurrencyProviderSnapshot>();
const sourceInventories = new WeakMap<object, CurrencyProviderSnapshot>();

export function isCurrencyProviderSnapshot(value: unknown): value is CurrencyProviderSnapshot {
  try {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      && (verifiedInventories.has(value as CurrencyProviderSnapshot)
        || createHash('sha256').update(JSON.stringify(value)).digest('hex') === acceptedInventorySha256);
  } catch { return false; }
}
/** The source publication date is not a terminology business edition or a completeness assertion. */
export function currencyProviderSnapshot(value: unknown): CurrencyProviderSnapshot | null {
  if (value === null || typeof value !== 'object') return null;
  const retained = sourceInventories.get(value);
  if (retained) return retained;
  let snapshot: unknown;
  try { snapshot = structuredClone(value); } catch { return null; }
  if (!isCurrencyProviderSnapshot(snapshot)) return null;
  for (const row of snapshot.rows) { Object.freeze(row[1]); Object.freeze(row); }
  for (const source of snapshot.sources) Object.freeze(source);
  Object.freeze(snapshot.sources); Object.freeze(snapshot.rows);
  Object.freeze(snapshot);
  verifiedInventories.add(snapshot);
  sourceInventories.set(value, snapshot);
  return snapshot;
}
export function currencyCodeMembership(selected: CurrencyProviderSnapshot, code: string): true | null {
  return isCurrencyProviderSnapshot(selected) && selected.rows.some(row => row[0] === code) ? true : null;
}
export function assessCurrencyDisplay(selected: CurrencyProviderSnapshot, code: string, display: string, language?: string): LocalDisplayAssessment {
  const labels = isCurrencyProviderSnapshot(selected) ? selected.rows.find(row => row[0] === code)?.[1] : undefined;
  return labels ? assessTerminologyLabels({ code, system: selected.canonical },
    labels.map(value => ({ value, language: selected.language })), display, language, labels[0])
    : { outcome: 'unverified', displays: [] };
}
export function validateCurrencyCode(selected: CurrencyProviderSnapshot, code: string, display?: string, language?: string): CodeSystemValidationResult | null {
  if (currencyCodeMembership(selected, code) !== true) return null;
  const expected = selected.rows.find(row => row[0] === code)?.[1][0];
  const assessment = display ? assessCurrencyDisplay(selected, code, display, language) : undefined;
  if (assessment?.outcome === 'unverified') return verifiedCodeSystemResult({ valid: true, display: expected,
    reason: 'display-unverified', displayLanguage: language, issues: [{ severity: 'warning', code: 'display-unverified',
      message: displayUnverifiedMessage({ system: selected.canonical, code, display }, language), source: 'local-code-system' }] });
  if (assessment?.outcome === 'mismatch') {
    const message = `Wrong Display Name '${display}' for ${selected.canonical}#${code}. Valid display is '${expected}'`;
    return verifiedCodeSystemResult({ valid: false, reason: 'display-mismatch', display: expected, message,
      issues: [{ severity: 'error', code: 'invalid-display', message, source: 'local-code-system' }] });
  }
  return verifiedCodeSystemResult({ valid: true, display: expected });
}

const rawSnapshot: typeof SnapshotShape = createRequire(import.meta.url)('./unm49-provider-snapshot.json');

type Filter = NonNullable<ValueSetComposeInclude['filter']>[number];
interface Unm49ProviderSnapshot {
  readonly kind: 'provider-snapshot';
  readonly canonical: string;
  readonly businessVersion: null;
  readonly language: 'en';
  readonly coverage: 'listed-concepts-with-explicit-class';
  readonly source: Readonly<Record<string, string>>;
  readonly rowsSha256: string;
  readonly rows: ReadonlyArray<readonly [string, string, string, 'country' | 'region']>;
}
export type ProviderSnapshot = Unm49ProviderSnapshot | CurrencyProviderSnapshot;
export type LocalTerminologyAuthority = { readonly kind: 'code-system'; readonly codeSystem: CodeSystem }
  | { readonly kind: 'provider'; readonly snapshot: ProviderSnapshot; readonly scopeKey: string };
export const unm49Canonical = 'http://unstats.un.org/unsd/methods/m49/m49.htm';
export const providerIdentity = 'FHIRsmith:0ecadbdeabbf278a45e7e1eb4b1ce15e555de61f:UN-M49:fa5d0902be5d064ac6808852edb6923770aead1fe848829da09708233a9e6472';
export const providerLookupKey = `built-in-provider:${providerIdentity}:${currencyProviderIdentity}`;
const expectedSnapshotSha256 = 'b651a2221ccead780b30c1d791c54697c23401d50f99598bdb6d704b3018efc6';
const snapshotSha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function validSnapshot(value: unknown): value is Unm49ProviderSnapshot {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.kind !== 'provider-snapshot' || record.canonical !== unm49Canonical || record.businessVersion !== null
    || record.language !== 'en' || !Array.isArray(record.rows) || record.rows.length !== 270) return false;
  try { return snapshotSha256(value) === expectedSnapshotSha256; } catch { return false; }
}
function freezeSnapshot(): Unm49ProviderSnapshot | null {
  if (!validSnapshot(rawSnapshot)) return null;
  for (const row of rawSnapshot.rows) Object.freeze(row);
  Object.freeze(rawSnapshot.rows); Object.freeze(rawSnapshot.source);
  return Object.freeze(rawSnapshot);
}
const snapshot = freezeSnapshot();

/** The provider has a source revision, but no FHIR terminology business edition. */
export function builtInProviderSnapshot(system: typeof unm49Canonical, requestedVersion?: string): Unm49ProviderSnapshot | null;
export function builtInProviderSnapshot(system: string, requestedVersion?: string, currencyInventory?: unknown): ProviderSnapshot | null;
export function builtInProviderSnapshot(system: string, requestedVersion?: string, currencyInventory?: unknown): ProviderSnapshot | null {
  if (requestedVersion !== undefined) return null;
  if (system === unm49Canonical) return snapshot;
  return system === currencyCanonical ? currencyProviderSnapshot(currencyInventory) : null;
}
export function scopedProviderSnapshot(authority: LocalTerminologyAuthority | null, scopeKey: string): ProviderSnapshot | null {
  return authority?.kind === 'provider' && authority.scopeKey === scopeKey
    && (validSnapshot(authority.snapshot) || isCurrencyProviderSnapshot(authority.snapshot)) ? authority.snapshot : null;
}
export function providerCodeMembership(snapshot: ProviderSnapshot, code: string): true | null {
  if (isCurrencyProviderSnapshot(snapshot)) return currencyCodeMembership(snapshot, code);
  return validSnapshot(snapshot) && snapshot.rows.some(row => row[0] === code) ? true : null;
}
export function supportsProviderFilter(snapshot: ProviderSnapshot, filter: Filter): boolean {
  return validSnapshot(snapshot) && !hasUnknownTerminologyModifiers(filter)
    && ['class', 'type'].includes(filter.property) && filter.op === '=' && typeof filter.value === 'string' && filter.value.length > 0;
}
export function providerFilterMembership(snapshot: ProviderSnapshot, code: string, filter: Filter): boolean | null {
  if (!validSnapshot(snapshot) || !supportsProviderFilter(snapshot, filter)) return null;
  const row = snapshot.rows.find(row => row[0] === code);
  return row ? row[3] === filter.value : null;
}
function providerDisplay(snapshot: ProviderSnapshot, code: string): string | undefined {
  if (!validSnapshot(snapshot)) return undefined;
  const row = snapshot.rows.find(row => row[0] === code);
  return row ? row[2] ? `${row[1]} (${row[2]})` : row[1] : undefined;
}
export function assessProviderDisplay(snapshot: ProviderSnapshot, code: string, display: string, language?: string): LocalDisplayAssessment {
  if (isCurrencyProviderSnapshot(snapshot)) return assessCurrencyDisplay(snapshot, code, display, language);
  const expected = providerDisplay(snapshot, code);
  return expected ? assessTerminologyLabels({ code, system: snapshot.canonical },
    [{ value: expected, language: snapshot.language }], display, language, expected) : { outcome: 'unverified', displays: [] };
}
export function validateProviderCode(snapshot: ProviderSnapshot, code: string, display?: string, language?: string): CodeSystemValidationResult | null {
  if (isCurrencyProviderSnapshot(snapshot)) return validateCurrencyCode(snapshot, code, display, language);
  if (providerCodeMembership(snapshot, code) !== true) return null;
  const expected = providerDisplay(snapshot, code);
  const assessment = display ? assessProviderDisplay(snapshot, code, display, language) : undefined;
  if (assessment?.outcome === 'unverified') return verifiedCodeSystemResult({
    valid: true, reason: 'display-unverified', display: expected, displayLanguage: language,
    issues: [{ severity: 'warning', code: 'display-unverified',
      message: displayUnverifiedMessage({ system: snapshot.canonical, code, display }, language), source: 'local-code-system' }],
  });
  if (assessment?.outcome === 'mismatch') {
    const message = `Wrong Display Name '${display}' for ${snapshot.canonical}#${code}. Valid display is '${expected}'`;
    return verifiedCodeSystemResult({ valid: false, reason: 'display-mismatch', display: expected, message,
      issues: [{ severity: 'error', code: 'invalid-display', message, source: 'local-code-system' }] });
  }
  return verifiedCodeSystemResult({ valid: true, display: expected });
}

export type CodeSystemLookup = { codeSystem: CodeSystem | null; blocked: boolean };

/** Selected definitions and failed selection take precedence over built-in providers. */
export async function resolveLocalTerminologyAuthority(
    cache: ValueSetCache, system: string, fhirVersion: FhirVersion | undefined, requestedVersion: string | undefined, preferredMajor: string | undefined,
    load: (canonical: string, version: string | undefined) => Promise<CodeSystemLookup>,
): Promise<LocalTerminologyAuthority | null> {
    const [url, pipedVersion] = system.split('|');
    if (pipedVersion && requestedVersion && pipedVersion !== requestedVersion) return null;
    const version = requestedVersion ?? pipedVersion;
    const canonical = normalizeKnownCodeSystemCanonical(url);
    const contextVersion = fhirVersion ?? cache.sourceContexts.context()?.fhirVersion;
    const key = versionedCacheKey(canonical, version, contextVersion);
    const cached = [cache.getCodeSystem(key), cache.getCodeSystemFile(key),
        ...(version ? [cache.getCodeSystem(`${canonical}|${version}`), cache.getCodeSystemFile(`${canonical}|${version}`)] : []),
        cache.getCodeSystem(canonical), cache.getCodeSystemFile(canonical)]
        .find(candidate => candidate && normalizeKnownCodeSystemCanonical(candidate.url) === canonical
            && (!version || candidate.version === version) && isCodeSystemForRequestedRelease(canonical, candidate, preferredMajor, version));
    if (cached) return { kind: 'code-system', codeSystem: cached };
    const selection = await load(canonical, version);
    if (selection.codeSystem) return normalizeKnownCodeSystemCanonical(selection.codeSystem.url) === canonical
        && (!version || selection.codeSystem.version === version) && isCodeSystemForRequestedRelease(canonical, selection.codeSystem, preferredMajor, version)
        ? { kind: 'code-system', codeSystem: selection.codeSystem } : null;
    if (selection.blocked) return null;
    const scopeKey = cache.contextKey(providerLookupKey);
    return captureValidationDependency('terminology', 'loadBuiltInTerminologyProvider',
        [canonical, version, contextVersion, scopeKey], async () => {
            const currencyInventory = canonical === currencyCanonical && version === undefined
                ? getProfileSource().getCurrencyTerminologyInventory?.() : undefined;
            const snapshot = builtInProviderSnapshot(canonical, version, currencyInventory);
            return snapshot ? { kind: 'provider' as const, snapshot, scopeKey } : null;
        }, getProfileSourceCaptureScope(), getProfileSourceCaptureScope);
}
