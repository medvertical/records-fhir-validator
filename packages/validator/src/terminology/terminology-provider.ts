import type { ValidationIssue, ValidationSeverity } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { rejectedCodeSystemDisplayResult, verifiedCodeSystemResult, type CodeSystemValidationResult, type RemoteValueSetExpansionWithProvenance, type RemoteValueSetValidationResult, type SubsumptionOutcome, type TerminologyApiHost, type TerminologyApiMethod, type TerminologyApiRequest, type TerminologyApiResult } from '../validators/code-system-validation-evidence.js';
import type { FhirVersion } from '../validators/terminology-server-capabilities-probe.js';
import type { TerminologyResolutionConfig, ValueSet } from '../validators/valueset-types.js';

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

const MAX_EXPANSION_DEPTH = 128;

function extractCodesFromExpansion(result: TerminologyProviderExpansionResult): Set<string> | null {
  if (!result) return null;
  if (result instanceof Set || Array.isArray(result)) return new Set(result);
  if (typeof result !== 'object' || !('expansion' in result) || !result.expansion?.contains) return null;
  const codes = new Set<string>();
  const visited = new WeakSet<object>();
  const visit = (items: NonNullable<ValueSet['expansion']>['contains'], parentSystem?: string, depth = 0) => {
    if (!Array.isArray(items) || depth >= MAX_EXPANSION_DEPTH || visited.has(items)) return;
    visited.add(items);
    try {
      for (const item of items) {
        if (!item || typeof item !== 'object' || visited.has(item)) continue;
        visited.add(item);
        try {
          const effectiveSystem = item.system ?? parentSystem;
          if (item.code && item.abstract !== true) {
            codes.add(item.code);
            if (effectiveSystem) codes.add(`${effectiveSystem}|${item.code}`);
          }
          if (item.contains) visit(item.contains, effectiveSystem, depth + 1);
        } finally { visited.delete(item); }
      }
    } finally { visited.delete(items); }
  };
  visit(result.expansion.contains);
  return codes;
}

function toValueSetResource(valueSetUrl: string, result: TerminologyProviderExpansionResult): ValueSet | null {
  if (!result) return null;
  if (typeof result === 'object' && !(result instanceof Set) && !Array.isArray(result) && 'resourceType' in result) return result;
  const codes = extractCodesFromExpansion(result);
  if (!codes) return null;
  const { url, version } = splitCanonicalVersion(valueSetUrl);
  const qualifiedCodes = new Set<string>();
  const contains: Array<{ system?: string; code: string }> = [];
  for (const entry of codes) {
    const idx = entry.indexOf('|');
    if (idx > 0 && idx < entry.length - 1) {
      const code = entry.slice(idx + 1);
      qualifiedCodes.add(code);
      contains.push({ system: entry.slice(0, idx), code });
    }
  }
  for (const entry of codes) {
    const idx = entry.indexOf('|');
    if ((idx <= 0 || idx >= entry.length - 1) && !qualifiedCodes.has(entry)) contains.push({ code: entry });
  }
  return { resourceType: 'ValueSet', url, ...(version ? { version } : {}), status: 'active', expansion: { contains } };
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

export interface TerminologyIssueInput {
  severity: ValidationSeverity;
  code: string;
  message: string;
  path: string;
  resourceType?: string;
  profile?: string;
  humanReadable?: string;
  details?: Record<string, unknown>;
  schemaVersion?: 'R4' | 'R5' | 'R6';
}

export function createTerminologyIssue(
  input: TerminologyIssueInput,
): ValidationIssue {
  const issue = createValidationIssue({
    code: input.code,
    path: input.path,
    resourceType: input.resourceType ?? resourceTypeFromPath(input.path),
    severityOverride: input.severity,
    aspectOverride: 'terminology',
    customMessage: input.message,
    profile: input.profile,
    details: input.details,
  });

  return {
    ...issue,
    humanReadable: input.humanReadable ?? input.message,
    validationMethod: 'terminology-validation',
    schemaVersion: input.schemaVersion ?? 'R4',
  };
}

function resourceTypeFromPath(path: string): string {
  const [resourceType] = path.split('.');
  return resourceType || 'Resource';
}
