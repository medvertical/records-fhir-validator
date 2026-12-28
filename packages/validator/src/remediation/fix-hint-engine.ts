import type { ValidationIssue } from '@records-fhir/validation-types';

export type RemediationConfidence = 'deterministic' | 'guided';

export type RemediationAction =
  | 'replace-value' | 'add-fixed-value' | 'remove-field'
  | 'fix-system-uri' | 'fix-display' | 'fix-ucum-unit'
  | 'fix-check-digit' | 'populate-required' | 'review-binding' | 'review-profile';

export interface JsonPatchOperation {
  readonly op: 'replace' | 'add' | 'remove';
  readonly path: string;
  readonly value?: unknown;
}

export interface RemediationHint {
  readonly issueCode: string;
  readonly issuePath: string;
  readonly jsonPointer: string;
  readonly confidence: RemediationConfidence;
  readonly action: RemediationAction;
  readonly summary: string;
  readonly suggestedPatch?: JsonPatchOperation;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface RemediationSummary {
  readonly totalHints: number;
  readonly deterministicCount: number;
  readonly guidedCount: number;
  readonly hints: readonly RemediationHint[];
}

interface HintContext {
  readonly issueCode: string; readonly issuePath: string; readonly jsonPointer: string;
  readonly details: Record<string, unknown> | undefined; readonly message: string;
  readonly profile: string | undefined; readonly resource: Record<string, unknown> | undefined;
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FHIR_RESOURCE_TYPE_RE = /^[A-Z][A-Za-z0-9]*$/;
const QUOTED_URI_RE = /['"](https?:\/\/[^'"\s]+)['"]/;
const NON_CONCRETE_PATH_RE = /\[x\]|\b(?:where|exists|resolve|extension|select|first|last|single)\(|(?:^|\.)[a-z][A-Za-z0-9_-]*:[A-Za-z0-9_-]+/;

const EXACT_SYSTEM_URI_MAP: Readonly<Record<string, string>> = {
  'http://loinc.org/': 'http://loinc.org', 'https://loinc.org': 'http://loinc.org', 'https://loinc.org/': 'http://loinc.org',
  'http://snomed.info/srt': 'http://snomed.info/sct', 'http://snomed.info/sct/': 'http://snomed.info/sct',
  'https://snomed.info/sct': 'http://snomed.info/sct', 'https://snomed.info/sct/': 'http://snomed.info/sct', 'https://snomed.info/srt': 'http://snomed.info/sct',
  'http://unitsofmeasure.org/': 'http://unitsofmeasure.org', 'https://unitsofmeasure.org': 'http://unitsofmeasure.org', 'https://unitsofmeasure.org/': 'http://unitsofmeasure.org',
  'http://www.nlm.nih.gov/research/umls/rxnorm/': 'http://www.nlm.nih.gov/research/umls/rxnorm', 'https://www.nlm.nih.gov/research/umls/rxnorm': 'http://www.nlm.nih.gov/research/umls/rxnorm', 'https://www.nlm.nih.gov/research/umls/rxnorm/': 'http://www.nlm.nih.gov/research/umls/rxnorm',
  'http://terminology.hl7.org/CodeSystem/condition-verstatus': 'http://terminology.hl7.org/CodeSystem/condition-ver-status', 'http://terminology.hl7.org/CodeSystem/v3-ActCode/': 'http://terminology.hl7.org/CodeSystem/v3-ActCode',
  'http://hl7.org/fhir/sid/icd-10/': 'http://hl7.org/fhir/sid/icd-10', 'http://hl7.org/fhir/sid/icd-10-cm/': 'http://hl7.org/fhir/sid/icd-10-cm',
  'http://fhir.de/CodeSystem/bfarm/icd-10-gm/': 'http://fhir.de/CodeSystem/bfarm/icd-10-gm', 'http://fhir.de/CodeSystem/bfarm/ops/': 'http://fhir.de/CodeSystem/bfarm/ops',
  'http://fhir.de/CodeSystem/bfarm/atc/': 'http://fhir.de/CodeSystem/bfarm/atc', 'http://fhir.de/CodeSystem/ifa/pzn/': 'http://fhir.de/CodeSystem/ifa/pzn',
  'https://www.whocc.no/atc': 'http://www.whocc.no/atc', 'https://www.whocc.no/atc/': 'http://www.whocc.no/atc', 'http://www.whocc.no/atc/': 'http://www.whocc.no/atc',
};

const SYSTEM_PREFIX_RULES: ReadonlyArray<readonly [string, string]> = [
  ['https://terminology.hl7.org/', 'http://terminology.hl7.org/'], ['https://hl7.org/fhir/', 'http://hl7.org/fhir/'],
  ['https://fhir.de/', 'http://fhir.de/'], ['http://fhir.kbv.de/', 'https://fhir.kbv.de/'],
  ['http://gematik.de/fhir/', 'https://gematik.de/fhir/'], ['https://fhir.ch/ig/', 'http://fhir.ch/ig/'],
  ['http://termgit.elga.gv.at/', 'https://termgit.elga.gv.at/'], ['https://fhir.health.gov.il/', 'http://fhir.health.gov.il/'],
  ['https://fhir.dgmc.health.gov.il/', 'http://fhir.dgmc.health.gov.il/'], ['https://hdp.fhir.health.gov.il/', 'http://hdp.fhir.health.gov.il/'],
];
const TRAILING_SLASH_PREFIXES: readonly string[] = SYSTEM_PREFIX_RULES.map(([, canonical]) => canonical);

/** Case-exact UCUM fixes where invalid UCUM maps uniquely (never folds distinct/ambiguous units like S/s, K/k, or MIU/L). */
const UNAMBIGUOUS_UCUM_MAP: Readonly<Record<string, string>> = {
  'MG/DL': 'mg/dL', 'mg/DL': 'mg/dL', 'G/DL': 'g/dL', 'g/DL': 'g/dL',
  'UG/DL': 'ug/dL', 'ug/DL': 'ug/dL', 'UG/L': 'ug/L', 'UG/ML': 'ug/mL',
  'NG/ML': 'ng/mL', 'NG/DL': 'ng/dL', 'NG/L': 'ng/L',
  'MMOL/L': 'mmol/L', 'UMOL/L': 'umol/L', 'Umol/L': 'umol/L', 'MEQ/L': 'meq/L', 'mEq/L': 'meq/L', 'MEQ/DL': 'meq/dL',
  'KG/M2': 'kg/m2', 'kg/M2': 'kg/m2', 'kg/m^2': 'kg/m2', 'KG/M^2': 'kg/m2',
  KG: 'kg', CM: 'cm', MM: 'mm', DL: 'dL', UL: 'uL', 'ML/MIN': 'mL/min', 'mL/MIN': 'mL/min',
  MMHG: 'mm[Hg]', mmHg: 'mm[Hg]', 'mm Hg': 'mm[Hg]', mmhg: 'mm[Hg]', pH: '[pH]',
  'IU/L': '[IU]/L', 'mIU/L': 'm[IU]/L', 'uIU/mL': 'u[IU]/mL',
  mcg: 'ug', MCG: 'ug', '\u00b5g': 'ug', '\u03bcg': 'ug', 'mcg/dL': 'ug/dL', '\u00b5g/dL': 'ug/dL', '\u03bcg/dL': 'ug/dL',
  'mcg/mL': 'ug/mL', '\u00b5g/mL': 'ug/mL', '\u03bcg/mL': 'ug/mL', '\u00b5mol/L': 'umol/L', '\u03bcmol/L': 'umol/L',
  Celcius: 'Cel', Celsius: 'Cel', cel: 'Cel', CEL: 'Cel', '\u00b0C': 'Cel', '\u00b0F': '[degF]', degF: '[degF]', DEGF: '[degF]',
  '10^3/uL': '10*3/uL', '10^6/uL': '10*6/uL', '10^9/L': '10*9/L', '10^12/L': '10*12/L', day: 'd', days: 'd',
};

const UNKNOWN_OR_PROHIBITED_CODES = new Set([
  'structural-unknown-element', 'logical-model-unknown-element', 'structural-prohibited-element', 'profile-prohibited-element',
]);
const REQUIRED_ELEMENT_CODES = new Set([
  'structural-required-element-missing', 'STRUCTURE_MISSING_REQUIRED', 'required', 'structural-cardinality-min',
  'profile-slice-min-cardinality', 'profile-extension-missing', 'profile-extension-missing-value',
  'profile-mustsupport-missing', 'profile-must-support-missing',
  'terminology-binding-missing', 'terminology-binding-extensible-no-code',
]);
const FULLURL_ISSUE_CODES = new Set([
  'reference-bundle-fullurl-mismatch', 'bundle-entry-fullurl-id-mismatch',
  'structural-bundle-fullurl-not-absolute', 'structural-bundle-fullurl-invalid', 'bdl-8-violation',
]);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isPatchablePointer = (pointer: string, issuePath?: string): boolean =>
  pointer.startsWith('/') && pointer.length > 1 && pointer !== '/resourceType'
  && !/[()[\]*]/.test(pointer) && !(issuePath && NON_CONCRETE_PATH_RE.test(issuePath));
const strProp = (obj: Record<string, unknown> | undefined, key: string): string | undefined =>
  typeof obj?.[key] === 'string' && (obj[key] as string).length > 0 ? obj[key] as string : undefined;

const deterministicHint = (
  ctx: HintContext, action: RemediationAction, pointer: string, summary: string, suggestedPatch: JsonPatchOperation,
): RemediationHint => ({ issueCode: ctx.issueCode, issuePath: ctx.issuePath, jsonPointer: pointer, confidence: 'deterministic', action, summary, suggestedPatch });

const guidedHint = (
  ctx: HintContext, action: RemediationAction, summary: string, expectedConstraint: string,
  extraDetails?: Record<string, unknown>, pointerOverride?: string,
): RemediationHint => ({ issueCode: ctx.issueCode, issuePath: ctx.issuePath, jsonPointer: pointerOverride ?? ctx.jsonPointer, confidence: 'guided', action, summary, details: { expectedConstraint, ...extraDetails } });

function splitPathSegments(path: string): string[] {
  const segments: string[] = [];
  let current = '', inQuote = false, parenDepth = 0;
  for (let i = 0; i < path.length; i++) {
    const ch = path[i]!;
    if (ch === "'" && path[i - 1] !== '\\') { inQuote = !inQuote; current += ch; }
    else if (!inQuote && ch === '(') { parenDepth++; current += ch; }
    else if (!inQuote && ch === ')' && parenDepth > 0) { parenDepth--; current += ch; }
    else if (!inQuote && parenDepth === 0 && ch === '.') { if (current) segments.push(current); current = ''; }
    else current += ch;
  }
  if (current) segments.push(current);
  return segments;
}

/** Convert a FHIRPath / element path into an RFC-6901 JSON Pointer (`~`->`~0`, `/`->`~1`). */
export function fhirPathToJsonPointer(fhirPath: string): string {
  const trimmed = fhirPath.trim();
  if (!trimmed || trimmed.startsWith('/')) return trimmed;
  const segments = splitPathSegments(trimmed);
  if (segments.length > 0 && FHIR_RESOURCE_TYPE_RE.test(segments[0]!)) segments.shift();
  const tokens: string[] = [];
  for (const rawSegment of segments) {
    if (/^(?:ofType|as)\([^)]*\)$/.test(rawSegment)) continue;
    const indices: string[] = [];
    let base = rawSegment;
    while (base.endsWith(']')) {
      const openIdx = base.lastIndexOf('[');
      const indexText = openIdx >= 0 ? base.slice(openIdx + 1, -1) : '';
      if (openIdx < 0 || !/^\d+$/.test(indexText)) break;
      indices.unshift(indexText);
      base = base.slice(0, openIdx);
    }
    const sliceMatch = /^([a-z][A-Za-z0-9_-]*):[A-Za-z0-9_-]+$/.exec(base);
    if (sliceMatch) base = sliceMatch[1]!;
    if (base) tokens.push(base.replace(/~/g, '~0').replace(/\//g, '~1'));
    tokens.push(...indices);
  }
  return tokens.length === 0 ? '' : `/${tokens.join('/')}`;
}

function readAtJsonPointer(
  resource: Record<string, unknown> | undefined, pointer: string,
): { exists: boolean; value: unknown } {
  if (!resource || !pointer.startsWith('/')) return { exists: false, value: undefined };
  let current: unknown = resource;
  for (const raw of pointer.slice(1).split('/')) {
    const token = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (UNSAFE_KEYS.has(token)) return { exists: false, value: undefined };
    if (Array.isArray(current)) {
      const idx = /^\d+$/.test(token) ? Number(token) : -1;
      if (!Number.isSafeInteger(idx) || idx < 0 || idx >= current.length) return { exists: false, value: undefined };
      current = current[idx];
    } else if (isPlainRecord(current) && Object.prototype.hasOwnProperty.call(current, token)) {
      current = current[token];
    } else return { exists: false, value: undefined };
  }
  return { exists: true, value: current };
}

function normalizeKnownSystemUri(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return undefined;
  let candidate = Object.hasOwn(EXACT_SYSTEM_URI_MAP, trimmed) ? EXACT_SYSTEM_URI_MAP[trimmed]! : trimmed;
  for (const [from, to] of SYSTEM_PREFIX_RULES) {
    if (candidate.startsWith(from) && candidate.length > from.length) { candidate = `${to}${candidate.slice(from.length)}`; break; }
  }
  for (const prefix of TRAILING_SLASH_PREFIXES) {
    if (candidate.startsWith(prefix) && candidate.length > prefix.length && candidate.endsWith('/')) {
      candidate = candidate.replace(/\/+$/, '');
      break;
    }
  }
  return candidate !== raw && /^(?:https?:\/\/|urn:)/.test(candidate) ? candidate : undefined;
}

function parseExpectedFixedValue(details: Record<string, unknown> | undefined): { found: boolean; value: unknown } {
  if (!details) return { found: false, value: undefined };
  if (details.fixedValue !== undefined) return { found: true, value: details.fixedValue };
  if (details.expectedValue !== undefined) return { found: true, value: details.expectedValue };
  if (!Object.prototype.hasOwnProperty.call(details, 'expected') || details.expected === undefined) return { found: false, value: undefined };
  if (typeof details.expected !== 'string') return { found: true, value: details.expected };
  const trimmed = details.expected.trim();
  if (!trimmed || /^\([^)]+\)$/.test(trimmed) || /^<[^>]+>$/.test(trimmed)) return { found: false, value: undefined };
  try { return { found: true, value: JSON.parse(trimmed) }; }
  catch { return { found: true, value: trimmed }; }
}

function tryFixedValueHint(ctx: HintContext): RemediationHint | undefined {
  const isFixedCode = ctx.issueCode === 'profile-fixed-value-mismatch' || ctx.issueCode === 'profile-slice-fixed-value-mismatch';
  if (!isFixedCode && !(REQUIRED_ELEMENT_CODES.has(ctx.issueCode) && ctx.details?.fixedValue !== undefined)) return undefined;
  if (isFixedCode && ctx.details?.expectedValue === undefined
    && /not allowed in the applicable fixed value/i.test(ctx.message) && isPatchablePointer(ctx.jsonPointer, ctx.issuePath)) {
    return deterministicHint(ctx, 'remove-field', ctx.jsonPointer,
      `Remove field disallowed by the profile fixed value at ${ctx.jsonPointer}.`, { op: 'remove', path: ctx.jsonPointer });
  }
  const parsed = parseExpectedFixedValue(ctx.details);
  if (!parsed.found || !isPatchablePointer(ctx.jsonPointer, ctx.issuePath)) {
    return guidedHint(ctx, 'review-profile',
      `Align the element at ${ctx.issuePath || 'resource'} with the profile fixed value constraint.`,
      ctx.message || 'Profile fixed[x] constraint');
  }
  const isAdd = REQUIRED_ELEMENT_CODES.has(ctx.issueCode)
    || (ctx.resource !== undefined && !readAtJsonPointer(ctx.resource, ctx.jsonPointer).exists);
  return deterministicHint(ctx, isAdd ? 'add-fixed-value' : 'replace-value', ctx.jsonPointer,
    isAdd ? `Add profile-declared fixed value at ${ctx.jsonPointer}.` : `Replace value at ${ctx.jsonPointer} with the profile-declared fixed value.`,
    { op: isAdd ? 'add' : 'replace', path: ctx.jsonPointer, value: parsed.value });
}

function parseRestfulFullUrlBase(fullUrl: string): string | undefined {
  if (!fullUrl.startsWith('http://') && !fullUrl.startsWith('https://')) return undefined;
  const versionless = fullUrl.split('#', 1)[0]!.split('?', 1)[0]!.split('/_history/', 1)[0]!;
  const lastSlash = versionless.lastIndexOf('/');
  const prevSlash = lastSlash > 0 ? versionless.lastIndexOf('/', lastSlash - 1) : -1;
  if (prevSlash <= 0) return undefined;
  const typeSeg = versionless.slice(prevSlash + 1, lastSlash);
  if (!FHIR_RESOURCE_TYPE_RE.test(typeSeg) || versionless.slice(lastSlash + 1).length === 0) return undefined;
  const base = versionless.slice(0, prevSlash);
  return /^https?:\/\/[^/\s]+/.test(base) ? base : undefined;
}

function tryBundleFullUrlHint(ctx: HintContext): RemediationHint | undefined {
  if (!FULLURL_ISSUE_CODES.has(ctx.issueCode) && !/^Bundle\.entry\[\d+\]\.fullUrl$/.test(ctx.issuePath)) return undefined;
  const entryMatch = /^Bundle\.entry\[(\d+)\](?:\.fullUrl)?$/.exec(ctx.issuePath);
  const fullUrlPointer = entryMatch ? `/entry/${entryMatch[1]}/fullUrl` : ctx.jsonPointer;
  const entryVal = entryMatch ? readAtJsonPointer(ctx.resource, `/entry/${entryMatch[1]}`).value : undefined;
  const entry = isPlainRecord(entryVal) ? entryVal : undefined;
  const entryRes = entry && isPlainRecord(entry.resource) ? entry.resource : undefined;
  const currentFullUrl = strProp(entry, 'fullUrl');
  const entryType = strProp(entryRes, 'resourceType');
  const entryId = strProp(entryRes, 'id');

  let expectedFullUrl = strProp(ctx.details, 'expectedFullUrl')?.trim();
  if (!expectedFullUrl && currentFullUrl && entryType && entryId) {
    const base = parseRestfulFullUrlBase(currentFullUrl);
    const candidate = base ? `${base}/${entryType}/${entryId}` : UUID_RE.test(entryId) ? `urn:uuid:${entryId.toLowerCase()}` : undefined;
    if (candidate && candidate !== currentFullUrl) expectedFullUrl = candidate;
  } else if (!expectedFullUrl && !currentFullUrl && entryId && UUID_RE.test(entryId)) {
    expectedFullUrl = `urn:uuid:${entryId.toLowerCase()}`;
  } else if (!expectedFullUrl && currentFullUrl && ctx.issueCode === 'bdl-8-violation') {
    const stripped = currentFullUrl.split('/_history/', 1)[0]!;
    if (stripped !== currentFullUrl && /^https?:\/\//.test(stripped)) expectedFullUrl = stripped;
  }

  if (expectedFullUrl && isPatchablePointer(fullUrlPointer, ctx.issuePath)) {
    const hasExisting = currentFullUrl !== undefined;
    return deterministicHint(ctx, hasExisting ? 'replace-value' : 'add-fixed-value', fullUrlPointer,
      `${hasExisting ? 'Replace' : 'Add'} Bundle entry fullUrl at ${fullUrlPointer} with '${expectedFullUrl}'.`,
      { op: hasExisting ? 'replace' : 'add', path: fullUrlPointer, value: expectedFullUrl });
  }
  return guidedHint(ctx, 'review-profile',
    `Verify Bundle entry fullUrl at ${ctx.issuePath || 'Bundle.entry'} matches the entry resource identity and uses an absolute URI.`,
    ctx.message || 'Bundle.entry.fullUrl must be an absolute URI matching entry.resource', undefined, fullUrlPointer || ctx.jsonPointer);
}

function resolveSystemPointer(
  jsonPointer: string, currentSystem: string | undefined, resource: Record<string, unknown> | undefined,
): string | undefined {
  if (!jsonPointer) return undefined;
  if (jsonPointer.endsWith('/system')) return jsonPointer;
  if (readAtJsonPointer(resource, `${jsonPointer}/system`).exists) return `${jsonPointer}/system`;
  if (jsonPointer.endsWith('/code')) {
    const siblingSystem = `${jsonPointer.slice(0, -5)}/system`;
    if (resource === undefined || readAtJsonPointer(resource, siblingSystem).exists) return siblingSystem;
  }
  if (/\/coding\/\d+$/.test(jsonPointer) || /(?:Coding|Identifier)$/.test(jsonPointer)) return `${jsonPointer}/system`;
  const codingList = readAtJsonPointer(resource, `${jsonPointer}/coding`).value;
  if (Array.isArray(codingList) && currentSystem) {
    const matches = codingList.map((e, i) => (isPlainRecord(e) && e.system === currentSystem ? i : -1)).filter(i => i >= 0);
    if (matches.length === 1) return `${jsonPointer}/coding/${matches[0]}/system`;
  }
  return undefined;
}

function trySystemUriHint(ctx: HintContext): RemediationHint | undefined {
  const isSystemContext = ctx.jsonPointer.endsWith('/system') || ctx.details?.suggestedSystem !== undefined
    || ctx.issueCode.startsWith('terminology-') || ctx.issueCode.startsWith('TERMINOLOGY_')
    || ctx.issueCode === 'code-invalid' || ctx.issueCode.toLowerCase().includes('system');
  if (!isSystemContext) return undefined;
  const reason = strProp(ctx.details, 'reason') ?? '';
  if (ctx.issueCode === 'terminology-coding-system-valueset' || reason === 'system-is-valueset-url') {
    return guidedHint(ctx, 'fix-system-uri',
      'Replace the ValueSet canonical URL in Coding.system with the underlying CodeSystem canonical URI.',
      'Coding.system must be a CodeSystem URI, not a ValueSet URI');
  }
  const initialSystem = strProp(ctx.details, 'system');
  const systemPointer = resolveSystemPointer(ctx.jsonPointer, initialSystem, ctx.resource);
  const resourceSystem = systemPointer ? readAtJsonPointer(ctx.resource, systemPointer).value : undefined;
  const messageSystem = systemPointer?.endsWith('/system') ? QUOTED_URI_RE.exec(ctx.message)?.[1] : undefined;
  const currentSystem = initialSystem ?? (typeof resourceSystem === 'string' ? resourceSystem : undefined) ?? messageSystem;

  if (reason === 'system-contains-version') {
    const suggestedSystem = strProp(ctx.details, 'suggestedSystem');
    const suggestedVersion = strProp(ctx.details, 'suggestedVersion');
    const existingVersion = systemPointer?.endsWith('/system')
      ? readAtJsonPointer(ctx.resource, `${systemPointer.slice(0, -7)}/version`).value : undefined;
    if (suggestedSystem && suggestedVersion && existingVersion === suggestedVersion && systemPointer && isPatchablePointer(systemPointer, ctx.issuePath)) {
      return deterministicHint(ctx, 'fix-system-uri', systemPointer,
        `Remove embedded '|version' from Coding.system at ${systemPointer}; Coding.version already matches.`,
        { op: 'replace', path: systemPointer, value: suggestedSystem });
    }
    return guidedHint(ctx, 'fix-system-uri',
      'Split the embedded "|version" suffix out of Coding.system and populate Coding.version separately.',
      'Coding.system must not include "|version"', suggestedSystem ? { suggestedSystem } : undefined, systemPointer ?? ctx.jsonPointer);
  }

  const rawSuggested = strProp(ctx.details, 'suggestedSystem')?.trim();
  const normalized = (rawSuggested && rawSuggested !== currentSystem ? rawSuggested : undefined)
    ?? (currentSystem ? normalizeKnownSystemUri(currentSystem) : undefined);
  if (!normalized || !systemPointer) return undefined;
  if (!isPatchablePointer(systemPointer, ctx.issuePath)) {
    return guidedHint(ctx, 'fix-system-uri', `Normalize canonical system URI at ${ctx.issuePath || 'resource'} to '${normalized}'.`,
      `Canonical system URI '${normalized}'`, { suggestedSystem: normalized }, systemPointer);
  }
  return deterministicHint(ctx, 'fix-system-uri', systemPointer,
    `Normalize canonical system URI at ${systemPointer} to '${normalized}'.`, { op: 'replace', path: systemPointer, value: normalized });
}

function tryUcumHint(ctx: HintContext): RemediationHint | undefined {
  if (ctx.issueCode === 'terminology-ucum-unverified' || ctx.issueCode === 'terminology-ucum-annotation') return undefined;
  const isUcumIssue = ctx.issueCode.toLowerCase().includes('ucum')
    || ctx.details?.system === 'http://unitsofmeasure.org' || /invalid ucum/i.test(ctx.message);
  if (!isUcumIssue) return undefined;

  let unitPointer: string | undefined;
  if (ctx.jsonPointer.endsWith('/code') || ctx.jsonPointer.endsWith('/unit')) unitPointer = ctx.jsonPointer;
  else if (readAtJsonPointer(ctx.resource, `${ctx.jsonPointer}/code`).exists
    || /(?:Quantity|Age|Distance|Duration|Count|SimpleQuantity)$/.test(ctx.jsonPointer)) unitPointer = `${ctx.jsonPointer}/code`;

  const resourceUnit = unitPointer ? readAtJsonPointer(ctx.resource, unitPointer).value : undefined;
  const rawUnit = strProp(ctx.details, 'code')
    ?? (typeof resourceUnit === 'string' ? resourceUnit : undefined)
    ?? /Invalid UCUM code '([^']+)'/i.exec(ctx.message)?.[1];
  const mappedUnit = strProp(ctx.details, 'suggestedCode')?.trim()
    ?? (rawUnit && Object.hasOwn(UNAMBIGUOUS_UCUM_MAP, rawUnit) ? UNAMBIGUOUS_UCUM_MAP[rawUnit] : undefined);

  if (mappedUnit && mappedUnit !== rawUnit && unitPointer && isPatchablePointer(unitPointer, ctx.issuePath)) {
    return deterministicHint(ctx, 'fix-ucum-unit', unitPointer,
      `Replace malformed UCUM unit at ${unitPointer} with canonical UCUM code '${mappedUnit}'.`,
      { op: 'replace', path: unitPointer, value: mappedUnit });
  }
  return guidedHint(ctx, 'fix-ucum-unit',
    `Replace the unit at ${ctx.issuePath || 'Quantity.code'} with a valid case-sensitive UCUM code from http://unitsofmeasure.org.`,
    'Valid UCUM code (http://unitsofmeasure.org)', undefined, unitPointer ?? ctx.jsonPointer);
}

function tryDisplayHint(ctx: HintContext): RemediationHint | undefined {
  if (ctx.issueCode !== 'terminology-display-mismatch' && ctx.issueCode !== 'invalid-display') return undefined;
  const fromDetails = strProp(ctx.details, 'expectedDisplay')?.trim();
  const fromMsg = /Valid display is '([^']+)'/.exec(ctx.message)?.[1];
  const expectedDisplay = fromDetails ?? (fromMsg && !fromMsg.includes("' or '") ? fromMsg : undefined);
  const displayPointer = ctx.jsonPointer.endsWith('/display') ? ctx.jsonPointer
    : readAtJsonPointer(ctx.resource, `${ctx.jsonPointer}/display`).exists
      || /\/coding\/\d+$/.test(ctx.jsonPointer) || /Coding$/.test(ctx.jsonPointer)
      ? `${ctx.jsonPointer}/display` : '';
  if (expectedDisplay && isPatchablePointer(displayPointer, ctx.issuePath)) {
    return deterministicHint(ctx, 'fix-display', displayPointer,
      `Replace mismatched display at ${displayPointer} with canonical CodeSystem display '${expectedDisplay}'.`,
      { op: 'replace', path: displayPointer, value: expectedDisplay });
  }
  return guidedHint(ctx, 'fix-display',
    `Update the Coding.display at ${ctx.issuePath || 'resource'} to match the authoritative CodeSystem display.`,
    ctx.message || 'Display must match authoritative CodeSystem concept', undefined, displayPointer || ctx.jsonPointer);
}

/**
 * Generate a remediation hint for one validation issue.
 * INVARIANT: Never fabricate clinical values. Emits `confidence: 'deterministic'` + RFC-6902
 * `suggestedPatch` ONLY when the fix is 100% mechanically unambiguous from spec/profile/terminology.
 */
export function generateRemediationHintForIssue(
  issue: ValidationIssue,
  resource?: Record<string, unknown>,
): RemediationHint | undefined {
  if (issue.disposition === 'suppressed') return undefined;

  const issueCode = (issue.code ?? 'unknown').trim() || 'unknown';
  const issuePath = (issue.path ?? issue.target?.path ?? '').trim();
  const ctx: HintContext = {
    issueCode, issuePath, jsonPointer: fhirPathToJsonPointer(issuePath),
    details: isPlainRecord(issue.details) ? issue.details : undefined,
    message: issue.message ?? '', profile: issue.profile, resource,
  };

  const loweredCode = issueCode.toLowerCase();
  const reason = (strProp(ctx.details, 'reason') ?? '').toLowerCase();
  if (loweredCode.includes('check-digit') || loweredCode === 'identifier-check-digit-invalid'
    || reason.includes('check-digit') || /\bcheck[\s-]?digit\b/i.test(ctx.message)) {
    const kind = strProp(ctx.details, 'identifierKind'), rawReason = strProp(ctx.details, 'reason');
    return guidedHint(ctx, 'fix-check-digit',
      `Verify the identifier at ${issuePath || 'resource'} against its issuing source; never auto-correct a clinical check digit.`,
      'Valid issuing-authority identifier and check digit',
      { ...(kind ? { identifierKind: kind } : {}), ...(rawReason ? { reason: rawReason } : {}) });
  }

  const isProhibitedMaxZero = issueCode === 'structural-cardinality-max' && (ctx.details?.max === 0 || ctx.details?.max === '0');
  if (UNKNOWN_OR_PROHIBITED_CODES.has(issueCode) || isProhibitedMaxZero) {
    return isPatchablePointer(ctx.jsonPointer, ctx.issuePath)
      ? deterministicHint(ctx, 'remove-field', ctx.jsonPointer, `Remove unknown or prohibited field at ${ctx.jsonPointer}.`, { op: 'remove', path: ctx.jsonPointer })
      : guidedHint(ctx, 'review-profile', `Remove unknown or prohibited element reported at ${issuePath || 'resource'}.`, ctx.message || 'Element not permitted by StructureDefinition');
  }

  const specialized = tryFixedValueHint(ctx) ?? tryDisplayHint(ctx) ?? tryBundleFullUrlHint(ctx) ?? trySystemUriHint(ctx) ?? tryUcumHint(ctx);
  if (specialized) return specialized;

  if (REQUIRED_ELEMENT_CODES.has(issueCode)) {
    return guidedHint(ctx, 'populate-required', `Populate required element at ${issuePath || 'resource'} from authoritative clinical source data.`,
      ctx.message || 'Minimum cardinality >= 1 required by StructureDefinition', ctx.profile ? { profile: ctx.profile } : undefined);
  }

  if (issueCode.startsWith('terminology-') || issueCode.startsWith('TERMINOLOGY_') || issueCode === 'code-invalid') {
    const valueSet = strProp(ctx.details, 'valueSet'), system = strProp(ctx.details, 'system');
    return guidedHint(ctx, 'review-binding', `Select a valid code from the bound ValueSet/CodeSystem for ${issuePath || 'resource'}.`,
      ctx.message || 'Code must satisfy the applicable terminology binding', { ...(valueSet ? { valueSet } : {}), ...(system ? { system } : {}) });
  }

  return guidedHint(ctx, 'review-profile', `Review and resolve validation constraint '${issueCode}' at ${issuePath || 'resource'}.`,
    ctx.message || `Satisfy constraint '${issueCode}'`, ctx.profile ? { profile: ctx.profile } : undefined);
}

/** Generate a deterministic remediation summary across a list of validation issues. */
export function generateRemediationHints(
  issues: readonly ValidationIssue[],
  options?: { resource?: Record<string, unknown> },
): RemediationSummary {
  const hints: RemediationHint[] = [];
  let deterministicCount = 0, guidedCount = 0;
  for (const issue of issues) {
    const hint = generateRemediationHintForIssue(issue, options?.resource);
    if (!hint) continue;
    hints.push(hint);
    if (hint.confidence === 'deterministic') deterministicCount++; else guidedCount++;
  }
  return { totalHints: hints.length, deterministicCount, guidedCount, hints };
}
