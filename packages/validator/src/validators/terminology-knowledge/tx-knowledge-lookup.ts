import { BoundedLruCache } from '../../cache/bounded-lru-cache.js';
import { getMaxConcurrentRemoteTerminologyRequests } from '../terminology-api-remote-policy.js';
import { getTerminologyHttpTransport } from '../terminology-http-transport.js';
import { runSingleFlight } from '../terminology-pending-requests.js';
import {
  sharedTerminologyRequestBroker,
  type TerminologyRemoteOperation,
} from '../terminology-request-broker.js';
import {
  clearPersistentTerminologyOperationCache,
  readPersistentTerminologyEntry,
  writePersistentTerminologyEntry,
  type TerminologyCacheNamespace,
} from '../terminology-operation-cache-store.js';
import { getTerminologyServerScope } from '../terminology-server-scope.js';
import { canDelegateCodeValidation } from '../valueset-delegation-policy.js';
import { resolveTerminologyServerForSystem } from '../valueset-server-routing.js';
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
      const params = await sharedTerminologyRequestBroker.run(
        scope,
        operation,
        maxConcurrency,
        () => fetchFhirParameters(buildUrl(target.url), target.auth, target.timeoutMs),
      );
      const parsed = parse(params);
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

async function fetchFhirParameters(
  url: string,
  auth: TerminologyApiAuthConfig | undefined,
  timeoutMs: number,
): Promise<FhirParameters | null> {
  try {
    const headers: Record<string, string> = { Accept: 'application/fhir+json, application/json' };
    applyAuthHeader(headers, auth);
    const response = await getTerminologyHttpTransport().get<FhirParameters>(url, {
      headers,
      timeout: timeoutMs,
      validateStatus: status => status >= 200 && status < 300,
    });
    const data = response.data;
    return data && data.resourceType === 'Parameters' ? data : null;
  } catch {
    return null;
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
