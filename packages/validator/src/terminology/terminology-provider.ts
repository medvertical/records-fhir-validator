import {
  rejectedCodeSystemDisplayResult,
  verifiedCodeSystemResult,
} from '../validators/code-system-validation-evidence.js';
import type {
  CodeSystemValidationResult,
  RemoteValueSetValidationResult,
  SubsumptionOutcome,
} from '../validators/terminology-api-types.js';
import type {
  RemoteValueSetExpansionWithProvenance,
  TerminologyApiHost,
  TerminologyApiMethod,
  TerminologyApiRequest,
  TerminologyApiResult,
} from '../validators/terminology-api-host-types.js';
import type { FhirVersion } from '../validators/valueset-expansion-cache-key.js';
import type {
  TerminologyResolutionConfig,
  ValueSet,
} from '../validators/valueset-types.js';

export interface TerminologyProviderContext {
  organizationId?: number;
  serverId?: number;
}

export interface TerminologyProviderValidateCodeRequest {
  code: string;
  system?: string;
  codeSystemVersion?: string;
  valueSetUrl: string;
  valueSetVersion?: string;
  valueSet?: ValueSet;
  bindingStrength?: 'required' | 'extensible' | 'preferred' | 'example';
  displayLanguage?: string;
  fhirVersion?: FhirVersion;
  context?: TerminologyProviderContext;
}

export interface TerminologyProviderValidateCodeInCodeSystemRequest {
  code: string;
  system: string;
  display?: string;
  codeSystemVersion?: string;
  displayLanguage?: string;
  fhirVersion?: FhirVersion;
  context?: TerminologyProviderContext;
}

export interface TerminologyProviderExpandValueSetRequest {
  valueSetUrl: string;
  valueSetVersion?: string;
  fhirVersion?: FhirVersion;
  context?: TerminologyProviderContext;
}

export interface TerminologyProviderSubsumesRequest {
  system: string;
  codeA: string;
  codeB: string;
  fhirVersion?: FhirVersion;
  context?: TerminologyProviderContext;
}

export type TerminologyProviderExpansionResult =
  | ValueSet
  | Set<string>
  | readonly string[]
  | null;

/**
 * High-level terminology provider interface for JS/TS embedders.
 * Pass via `configureTerminologyResolution({ provider })` on `RecordsValidator`
 * or `recordsValidator` to serve terminology operations in-process without HTTP.
 */
export interface TerminologyProvider {
  id?: string;
  validateCode?(
    request: TerminologyProviderValidateCodeRequest,
  ): Promise<RemoteValueSetValidationResult | boolean>;
  validateCodeInCodeSystem?(
    request: TerminologyProviderValidateCodeInCodeSystemRequest,
  ): Promise<CodeSystemValidationResult>;
  expandValueSet?(
    request: TerminologyProviderExpandValueSetRequest,
  ): Promise<TerminologyProviderExpansionResult>;
  subsumes?(
    request: TerminologyProviderSubsumesRequest,
  ): Promise<SubsumptionOutcome>;
}

export type TerminologyResolutionWithProviderConfig = TerminologyResolutionConfig & {
  provider?: TerminologyProvider;
};

export function getConfiguredTerminologyProvider(
  config: Partial<TerminologyResolutionConfig> | undefined,
): TerminologyProvider | undefined {
  if (!config || typeof config !== 'object' || !('provider' in config)) return undefined;
  const candidate = (config as TerminologyResolutionWithProviderConfig).provider;
  return candidate && typeof candidate === 'object' ? candidate : undefined;
}

function splitCanonicalVersion(canonicalUrl: string): { url: string; version?: string } {
  const idx = canonicalUrl.indexOf('|');
  if (idx === -1) return { url: canonicalUrl };
  const url = canonicalUrl.slice(0, idx);
  const version = canonicalUrl.slice(idx + 1) || undefined;
  return { url, version };
}

function extractCodesFromExpansion(result: TerminologyProviderExpansionResult): Set<string> | null {
  if (!result) return null;
  if (result instanceof Set) return new Set(result);
  if (Array.isArray(result)) return new Set(result);
  if (typeof result === 'object' && 'expansion' in result && result.expansion?.contains) {
    const codes = new Set<string>();
    const visit = (items: NonNullable<ValueSet['expansion']>['contains']) => {
      if (!items) return;
      for (const item of items) {
        if (item.code) codes.add(item.code);
        if (item.contains) visit(item.contains);
      }
    };
    visit(result.expansion.contains);
    return codes;
  }
  return null;
}

function toValueSetResource(
  valueSetUrl: string,
  result: TerminologyProviderExpansionResult,
): ValueSet | null {
  if (!result) return null;
  if (typeof result === 'object' && !(result instanceof Set) && !Array.isArray(result) && 'resourceType' in result) {
    return result;
  }
  const codes = extractCodesFromExpansion(result);
  if (!codes) return null;
  const { url, version } = splitCanonicalVersion(valueSetUrl);
  return {
    resourceType: 'ValueSet',
    url,
    ...(version ? { version } : {}),
    status: 'active',
    expansion: {
      contains: [...codes].map(code => ({ code })),
    },
  };
}

function normalizeValidateCodeResult(
  result: RemoteValueSetValidationResult | boolean,
): RemoteValueSetValidationResult {
  if (typeof result === 'boolean') {
    return {
      accepted: result,
      outcome: result ? 'valid' : 'invalid',
    };
  }
  return {
    ...result,
    accepted: result.accepted ?? result.outcome === 'valid',
  };
}

function normalizeCodeSystemResult(result: CodeSystemValidationResult): CodeSystemValidationResult {
  const normalized: CodeSystemValidationResult = { ...result };
  if (normalized.reason === 'display-mismatch') {
    rejectedCodeSystemDisplayResult(normalized);
    verifiedCodeSystemResult(normalized);
  } else if (!normalized.reason || normalized.reason === 'code-unknown') {
    verifiedCodeSystemResult(normalized);
  }
  return normalized;
}

function toProviderContext(
  requestContext: TerminologyApiRequest<TerminologyApiMethod>['context'],
): TerminologyProviderContext | undefined {
  if (!requestContext) return undefined;
  const { organizationId, serverId } = requestContext;
  if (organizationId === undefined && serverId === undefined) return undefined;
  return {
    ...(organizationId !== undefined ? { organizationId } : {}),
    ...(serverId !== undefined ? { serverId } : {}),
  };
}

function executeProviderExpand(
  provider: TerminologyProvider,
  valueSetUrl: string,
  fhirVersion: FhirVersion | undefined,
  context: TerminologyProviderContext | undefined,
): Promise<TerminologyProviderExpansionResult> {
  if (!provider.expandValueSet) return Promise.resolve(null);
  const { url, version } = splitCanonicalVersion(valueSetUrl);
  return provider.expandValueSet({
    valueSetUrl: url,
    ...(version ? { valueSetVersion: version } : {}),
    fhirVersion,
    ...(context ? { context } : {}),
  });
}

/**
 * Adapts a public `TerminologyProvider` onto the internal `TerminologyApiHost`
 * contract so worker/cache/singleflight paths work without HTTP transport.
 */
export function createTerminologyProviderHost(provider: TerminologyProvider): TerminologyApiHost {
  return {
    execute<M extends TerminologyApiMethod>(
      request: TerminologyApiRequest<M>,
    ): TerminologyApiResult<M> {
      const fhirVersion = request.context?.fhirVersion;
      const displayLanguage = request.config.displayLanguage;
      const context = toProviderContext(request.context);

      switch (request.method) {
        case 'validateCode': {
          const [code, system, valueSetUrl, bindingStrength, _override, codeSystemVersion] =
            request.args as TerminologyApiRequest<'validateCode'>['args'];
          if (!provider.validateCode) {
            return Promise.resolve(true) as TerminologyApiResult<M>;
          }
          const { url, version } = splitCanonicalVersion(valueSetUrl);
          return provider.validateCode({
            code,
            system,
            codeSystemVersion,
            valueSetUrl: url,
            ...(version ? { valueSetVersion: version } : {}),
            bindingStrength,
            displayLanguage,
            fhirVersion,
            ...(context ? { context } : {}),
          }).then(res => normalizeValidateCodeResult(res).accepted) as TerminologyApiResult<M>;
        }
        case 'validateCodeAttempt': {
          const [code, system, valueSetUrl, bindingStrength, _override, codeSystemVersion, valueSet] =
            request.args as TerminologyApiRequest<'validateCodeAttempt'>['args'];
          if (!provider.validateCode) {
            return Promise.resolve({
              accepted: false,
              outcome: 'unverified',
              reason: 'no-server',
            } satisfies RemoteValueSetValidationResult) as TerminologyApiResult<M>;
          }
          const { url, version } = splitCanonicalVersion(valueSetUrl);
          return provider.validateCode({
            code,
            system,
            codeSystemVersion,
            valueSetUrl: url,
            ...(version ? { valueSetVersion: version } : {}),
            ...(valueSet ? { valueSet } : {}),
            bindingStrength,
            displayLanguage,
            fhirVersion,
            ...(context ? { context } : {}),
          }).then(normalizeValidateCodeResult) as TerminologyApiResult<M>;
        }
        case 'validateCodeInCodeSystem': {
          const [code, system, display, _override, codeSystemVersion, argDisplayLanguage] =
            request.args as TerminologyApiRequest<'validateCodeInCodeSystem'>['args'];
          if (!provider.validateCodeInCodeSystem) {
            return Promise.resolve({
              valid: true,
              reason: 'no-server',
            } satisfies CodeSystemValidationResult) as TerminologyApiResult<M>;
          }
          return provider.validateCodeInCodeSystem({
            code,
            system,
            display,
            codeSystemVersion,
            displayLanguage: argDisplayLanguage ?? displayLanguage,
            fhirVersion,
            ...(context ? { context } : {}),
          }).then(normalizeCodeSystemResult) as TerminologyApiResult<M>;
        }
        case 'expandValueSet': {
          const [valueSetUrl] = request.args as [string, ...unknown[]];
          return executeProviderExpand(provider, valueSetUrl, fhirVersion, context)
            .then(extractCodesFromExpansion) as TerminologyApiResult<M>;
        }
        case 'expandValueSetWithProvenance': {
          const [valueSetUrl] = request.args as [string, ...unknown[]];
          return executeProviderExpand(provider, valueSetUrl, fhirVersion, context)
            .then((res): RemoteValueSetExpansionWithProvenance | null => {
              const codes = extractCodesFromExpansion(res);
              return codes ? { codes, provenance: { origin: 'live-expand' } } : null;
            }) as TerminologyApiResult<M>;
        }
        case 'expandValueSetResource': {
          const [valueSetUrl] = request.args as [string];
          return executeProviderExpand(provider, valueSetUrl, fhirVersion, context)
            .then(res => toValueSetResource(valueSetUrl, res)) as TerminologyApiResult<M>;
        }
        case 'subsumes': {
          const [system, codeA, codeB] = request.args as [string, string, string, ...unknown[]];
          if (!provider.subsumes) {
            return Promise.resolve('unknown' as SubsumptionOutcome) as TerminologyApiResult<M>;
          }
          return provider.subsumes({
            system,
            codeA,
            codeB,
            fhirVersion,
            ...(context ? { context } : {}),
          }) as TerminologyApiResult<M>;
        }
        case 'isValueSetNotResolvable':
          return false as TerminologyApiResult<M>;
      }
    },
  };
}
