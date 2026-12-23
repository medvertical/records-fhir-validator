import type { ValidationIssue } from '@records-fhir/validation-types';
import { BoundedLruCache } from '../../cache/bounded-lru-cache.js';
import { getMaxConcurrentRemoteTerminologyRequests } from '../terminology-api-remote-policy.js';
import { getTerminologyHttpErrorResponse, getTerminologyHttpTransport } from '../terminology-http-transport.js';
import { clearPersistentTerminologyOperationCache, readPersistentTerminologyEntry, writePersistentTerminologyEntry, type TerminologyCacheNamespace } from '../terminology-operation-cache.js';
import { getTerminologyServerScope } from '../terminology-server-capabilities-probe.js';
import { runSingleFlight, sharedTerminologyRequestBroker, type TerminologyRemoteOperation } from '../terminology-subsumes-request.js';
import { canDelegateCodeValidation, resolveTerminologyServerForSystem } from '../terminology-valueset-validate-code-request.js';
import type { TerminologyApiAuthConfig, TerminologyResolutionConfig } from '../valueset-types.js';

export const LOINC_SYSTEM = 'http://loinc.org';
export const SNOMED_SYSTEM = 'http://snomed.info/sct';
export const UCUM_SYSTEM = 'http://unitsofmeasure.org';
export const IPS_ABSENT_UNKNOWN_SYSTEM = 'http://hl7.org/fhir/uv/ips/CodeSystem/absent-unknown-uv-ips';

const FSN_USE_CODE = '900000000000003001';
const LATERALIZABLE_REFSET_VS = 'http://snomed.info/sct?fhir_vs=refset/723264001';
const DEFAULT_LOOKUP_TIMEOUT_MS = 8_000;

export type FhirRelease = 'R4' | 'R5' | 'R6';

export interface LoincConceptInfo {
  code: string;
  display?: string;
  property?: string;
  scale?: string;
  orderObs?: string;
  panelType?: string;
  loincClass?: string;
  loincClasses?: string[];
  unitsRequired: boolean;
  exampleUcumUnits?: string;
  timeAspct?: string;
}

export interface SnomedConceptInfo {
  code: string;
  display?: string;
  fsn?: string;
  semanticTag?: string;
  inactive: boolean;
  parents: string[];
  findingSites: string[];
  laterality?: string;
  findingContext?: string;
  procedureContext?: string;
  temporalContext?: string;
}

interface FhirParameter {
  name?: string;
  valueString?: string;
  valueCode?: string;
  valueBoolean?: boolean;
  valueCoding?: { system?: string; code?: string; display?: string };
  part?: FhirParameter[];
}

interface FhirParameters {
  resourceType?: string;
  parameter?: FhirParameter[];
}

export class TxKnowledgeLookupClient {
  private readonly loincCache = new BoundedLruCache<string, LoincConceptInfo | null>(500);
  private readonly snomedCache = new BoundedLruCache<string, SnomedConceptInfo | null>(500);
  private readonly lateralizableCache = new BoundedLruCache<string, boolean | null>(500);
  private readonly pendingLoinc = new Map<string, Promise<LoincConceptInfo | null>>();
  private readonly pendingSnomed = new Map<string, Promise<SnomedConceptInfo | null>>();
  private readonly pendingLateralizable = new Map<string, Promise<boolean | null>>();

  clear(): void {
    this.loincCache.clear();
    this.snomedCache.clear();
    this.lateralizableCache.clear();
    void clearPersistentTerminologyOperationCache(undefined, ['loinc', 'snomed', 'lateralizable']);
  }

  async lookupLoinc(
    code: string,
    config: TerminologyResolutionConfig | undefined,
    fhirVersion: FhirRelease,
  ): Promise<LoincConceptInfo | null> {
    return this.fetchCachedKnowledge(
      'loinc',
      LOINC_SYSTEM,
      config,
      fhirVersion,
      code,
      `${LOINC_SYSTEM}|${code}`,
      this.loincCache,
      this.pendingLoinc,
      'codesystem-validate-code',
      targetUrl => `${targetUrl}/CodeSystem/$lookup?system=${encodeURIComponent(LOINC_SYSTEM)}&code=${encodeURIComponent(code)}`,
      params => (params ? parseLoincInfo(code, params) : null),
    );
  }

  async lookupSnomed(
    code: string,
    config: TerminologyResolutionConfig | undefined,
    fhirVersion: FhirRelease,
  ): Promise<SnomedConceptInfo | null> {
    return this.fetchCachedKnowledge(
      'snomed',
      SNOMED_SYSTEM,
      config,
      fhirVersion,
      code,
      `${SNOMED_SYSTEM}|${code}`,
      this.snomedCache,
      this.pendingSnomed,
      'codesystem-validate-code',
      targetUrl => `${targetUrl}/CodeSystem/$lookup?system=${encodeURIComponent(SNOMED_SYSTEM)}&code=${encodeURIComponent(code)}`,
      params => (params ? parseSnomedInfo(code, params) : null),
    );
  }

  async isSnomedLateralizable(
    code: string,
    config: TerminologyResolutionConfig | undefined,
    fhirVersion: FhirRelease,
  ): Promise<boolean | null> {
    return this.fetchCachedKnowledge(
      'lateralizable',
      SNOMED_SYSTEM,
      config,
      fhirVersion,
      code,
      `lat|${code}`,
      this.lateralizableCache,
      this.pendingLateralizable,
      'valueset-validate-code',
      targetUrl => `${targetUrl}/ValueSet/$validate-code?url=${encodeURIComponent(LATERALIZABLE_REFSET_VS)}`
        + `&system=${encodeURIComponent(SNOMED_SYSTEM)}&code=${encodeURIComponent(code)}`,
      params => {
        const result = params?.parameter?.find(p => p.name === 'result')?.valueBoolean;
        return typeof result === 'boolean' ? result : null;
      },
    );
  }

  private async fetchCachedKnowledge<T>(
    namespace: Extract<TerminologyCacheNamespace, 'loinc' | 'snomed' | 'lateralizable'>,
    system: string,
    config: TerminologyResolutionConfig | undefined,
    fhirVersion: FhirRelease,
    _code: string,
    suffix: string,
    cache: BoundedLruCache<string, T>,
    pending: Map<string, Promise<T>>,
    operation: TerminologyRemoteOperation,
    buildUrl: (targetUrl: string) => string,
    parse: (params: FhirParameters | null) => T,
  ): Promise<T | null> {
    const target = resolveTarget(system, config, fhirVersion);
    if (!target) return null;
    const scope = getTerminologyServerScope(target.url, target.auth);
    const key = JSON.stringify([scope, fhirVersion, suffix]);
    const cached = cache.get(key);
    if (cached !== undefined) return cached;

    const persisted = readPersistentTerminologyEntry<T>(namespace, key);
    if (persisted !== undefined) {
      cache.set(key, persisted);
      return persisted;
    }

    return runSingleFlight(pending, key, () => undefined, async () => {
      const rechecked = cache.get(key);
      if (rechecked !== undefined) return rechecked;
      const persistedRecheck = readPersistentTerminologyEntry<T>(namespace, key);
      if (persistedRecheck !== undefined) {
        cache.set(key, persistedRecheck);
        return persistedRecheck;
      }
      const maxConcurrency = getMaxConcurrentRemoteTerminologyRequests(config!);
      const fetched = await sharedTerminologyRequestBroker.run(
        scope,
        operation,
        maxConcurrency,
        () => fetchFhirParameters(buildUrl(target.url), target.auth, target.timeoutMs),
      );
      if (fetched.status === 'transient-error') {
        return null as T;
      }
      const parsed = parse(fetched.params);
      cache.set(key, parsed);
      if (parsed !== null) writePersistentTerminologyEntry(namespace, key, parsed);
      return parsed;
    });
  }
}

export const txKnowledgeLookupClient = new TxKnowledgeLookupClient();

function resolveTarget(
  system: string,
  config: TerminologyResolutionConfig | undefined,
  fhirVersion: FhirRelease,
): { url: string; auth?: TerminologyApiAuthConfig; timeoutMs: number } | null {
  if (!config || !canDelegateCodeValidation(config) || config.serverDelegation?.expandValueSets === false) return null;
  const routed = resolveTerminologyServerForSystem(config, system, undefined, fhirVersion);
  const rawUrl = routed?.url ?? config.serverUrl;
  if (!rawUrl) return null;
  return {
    url: rawUrl.replace(/\/+$/, ''),
    auth: routed?.auth ?? config.auth,
    timeoutMs: config.serverDelegation?.requestTimeoutMs ?? DEFAULT_LOOKUP_TIMEOUT_MS,
  };
}

type FetchParametersResult =
  | { status: 'ok'; params: FhirParameters | null }
  | { status: 'transient-error' };

async function fetchFhirParameters(
  url: string,
  auth: TerminologyApiAuthConfig | undefined,
  timeoutMs: number,
): Promise<FetchParametersResult> {
  try {
    const headers: Record<string, string> = { Accept: 'application/fhir+json, application/json' };
    applyAuthHeader(headers, auth);
    const response = await getTerminologyHttpTransport().get<FhirParameters>(url, {
      headers,
      timeout: timeoutMs,
      validateStatus: status => status >= 200 && status < 300,
    });
    const data = response.data;
    return { status: 'ok', params: data && data.resourceType === 'Parameters' ? data : null };
  } catch (error) {
    const httpError = getTerminologyHttpErrorResponse(error);
    const status = httpError?.status;
    // Only cache deterministic client-side "not found / invalid code" responses;
    // never permanently negative-cache network errors, timeouts, 401/403/408/429, or 5xx outages.
    if (
      typeof status === 'number'
      && status >= 400
      && status < 500
      && status !== 401
      && status !== 403
      && status !== 408
      && status !== 429
    ) {
      return { status: 'ok', params: null };
    }
    return { status: 'transient-error' };
  }
}

function applyAuthHeader(headers: Record<string, string>, auth?: TerminologyApiAuthConfig): void {
  if (!auth || auth.type === 'none') return;
  if (auth.type === 'bearer' && auth.token) {
    headers.Authorization = `Bearer ${auth.token}`;
  } else if (auth.type === 'basic' && auth.username) {
    const encoded = Buffer.from(`${auth.username}:${auth.password ?? ''}`).toString('base64');
    headers.Authorization = `Basic ${encoded}`;
  }
}

function parseLoincInfo(code: string, params: FhirParameters): LoincConceptInfo {
  const list = params.parameter ?? [];
  const display = list.find(p => p.name === 'display')?.valueString;
  const props = collectProperties(list);
  return {
    code,
    display,
    property: props.get('PROPERTY')?.[0],
    scale: props.get('SCALE_TYP')?.[0],
    orderObs: props.get('ORDER_OBS')?.[0],
    panelType: props.get('PanelType')?.[0],
    loincClass: props.get('CLASS')?.[0],
    loincClasses: props.get('CLASS'),
    unitsRequired: props.get('UNITSREQUIRED')?.[0] === 'Y',
    exampleUcumUnits: props.get('EXAMPLE_UCUM_UNITS')?.[0],
    timeAspct: props.get('TIME_ASPCT')?.[0],
  };
}

function parseSnomedInfo(code: string, params: FhirParameters): SnomedConceptInfo {
  const list = params.parameter ?? [];
  const display = list.find(p => p.name === 'display')?.valueString;
  const fsn = extractSnomedFsn(list);
  const props = collectProperties(list);
  const inactiveProp = list.find(
    p => p.name === 'property' && p.part?.some(x => x.name === 'code' && x.valueCode === 'inactive'),
  );
  const inactive = inactiveProp?.part?.find(x => x.name === 'value')?.valueBoolean === true;
  return {
    code,
    display,
    fsn,
    semanticTag: extractSemanticTag(fsn),
    inactive,
    parents: props.get('parent') ?? [],
    findingSites: props.get('363698007') ?? [],
    laterality: props.get('272741003')?.[0],
    findingContext: props.get('408729009')?.[0],
    procedureContext: props.get('408730004')?.[0],
    temporalContext: props.get('408731000')?.[0],
  };
}

function extractSnomedFsn(list: FhirParameter[]): string | undefined {
  for (const param of list) {
    if (param.name !== 'designation' || !param.part) continue;
    const isFsn = param.part.some(p => p.name === 'use' && p.valueCoding?.code === FSN_USE_CODE);
    if (!isFsn) continue;
    const val = param.part.find(p => p.name === 'value')?.valueString;
    if (val) return val;
  }
  return undefined;
}

function extractSemanticTag(fsn?: string): string | undefined {
  if (!fsn) return undefined;
  const match = fsn.match(/\(([^()]+)\)\s*$/);
  return match?.[1]?.trim().toLowerCase();
}

function collectProperties(list: FhirParameter[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const param of list) {
    if (param.name !== 'property' || !param.part) continue;
    const propCode = param.part.find(p => p.name === 'code')?.valueCode;
    const valPart = param.part.find(p => p.name === 'value');
    const val = valPart?.valueCode ?? valPart?.valueString ?? valPart?.valueCoding?.code;
    if (!propCode || !val) continue;
    const existing = map.get(propCode);
    if (existing) existing.push(val);
    else map.set(propCode, [val]);
  }
  return map;
}

type FhirRecord = Record<string, unknown>;

const SNOMED_KNOWN_ABSENT_CONTEXTS = new Set([
  '410516002', // Known absent
  '410594000', // Definitely NOT present
  '1381510001', // Known absent (recent SNOMED edition)
]);

interface NegationClassification {
  kind: 'absent' | 'no-info';
  code: string;
  display?: string;
}

export async function validateNegationClinicalRules(
  resource: FhirRecord,
  lookup: TxKnowledgeLookupClient,
  config: TerminologyResolutionConfig | undefined,
  fhirVersion: FhirRelease,
): Promise<ValidationIssue[]> {
  const resourceType = typeof resource.resourceType === 'string' ? resource.resourceType : '';
  if (resourceType !== 'AllergyIntolerance' && resourceType !== 'Condition') return [];

  const codings = extractCodings(resource.code);
  if (codings.length === 0) return [];

  const isRefuted = hasVerificationCode(resource.verificationStatus, 'refuted');
  const hasReaction = resourceType === 'AllergyIntolerance'
    && Array.isArray(resource.reaction) && resource.reaction.length > 0;
  if (!isRefuted && !hasReaction) return [];

  const issues: ValidationIssue[] = [];
  for (const coding of codings) {
    const classification = await classifyNegationCoding(coding, lookup, config, fhirVersion);
    if (!classification) continue;
    const label = classification.display
      ? `${classification.code} ('${classification.display}')`
      : classification.code;

    if (isRefuted) {
      issues.push({
        severity: 'warning',
        code: 'tx-knowledge-negation-refuted',
        path: `${resourceType}.code`,
        message: classification.kind === 'no-info'
          ? `The code ${label} says there is no information, so there is nothing to refute`
          : `The code ${label} says the patient doesn't have something, and it is refuted: this is understood as refuting the negative - that the patient does have it`,
        aspect: 'terminology',
      });
    }

    if (hasReaction) {
      issues.push({
        severity: 'warning',
        code: 'tx-knowledge-negation-reaction',
        path: 'AllergyIntolerance.reaction[0]',
        message: classification.kind === 'no-info'
          ? `The code ${label} says there is no information about allergies or intolerances, but there is a reaction`
          : `The code ${label} says the patient doesn't have an allergy or intolerance, but there is a reaction`,
        aspect: 'terminology',
      });
    }
  }
  return issues;
}

async function classifyNegationCoding(
  coding: { system?: string; code: string; display?: string },
  lookup: TxKnowledgeLookupClient,
  config: TerminologyResolutionConfig | undefined,
  fhirVersion: FhirRelease,
): Promise<NegationClassification | null> {
  if (coding.system === IPS_ABSENT_UNKNOWN_SYSTEM) {
    if (coding.code.startsWith('no-known-')) {
      return { kind: 'absent', code: coding.code, display: coding.display };
    }
    if (coding.code.startsWith('no-') && coding.code.endsWith('-info')) {
      return { kind: 'no-info', code: coding.code, display: coding.display };
    }
    return null;
  }

  if (coding.system === SNOMED_SYSTEM) {
    const info = await lookup.lookupSnomed(coding.code, config, fhirVersion);
    if (!info) return null;
    const display = info.display ?? coding.display;
    if (info.findingContext && SNOMED_KNOWN_ABSENT_CONTEXTS.has(info.findingContext)) {
      return { kind: 'absent', code: coding.code, display };
    }
    if (info.inactive && display && /^no (?:known|current)\b/i.test(display)) {
      return { kind: 'absent', code: coding.code, display };
    }
  }
  return null;
}

function hasVerificationCode(verificationStatus: unknown, targetCode: string): boolean {
  return extractCodings(verificationStatus).some(c => c.code === targetCode);
}

function extractCodings(cc: unknown): Array<{ system?: string; code: string; display?: string }> {
  const rec = toRecord(cc);
  const list = Array.isArray(rec?.coding) ? rec.coding : [];
  const out: Array<{ system?: string; code: string; display?: string }> = [];
  for (const raw of list) {
    const c = toRecord(raw);
    if (typeof c?.code === 'string' && c.code.length > 0) {
      out.push({
        system: typeof c.system === 'string' ? c.system : undefined,
        code: c.code,
        display: typeof c.display === 'string' ? c.display : undefined,
      });
    }
  }
  return out;
}

function toRecord(value: unknown): FhirRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as FhirRecord : undefined;
}
