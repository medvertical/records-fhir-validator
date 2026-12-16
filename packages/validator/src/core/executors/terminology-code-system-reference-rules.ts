import type { TerminologyDefinitionLookup } from './terminology-validation-port.js';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { createTerminologyIssue } from '../../terminology/terminology-issue.js';
import { ValueSetCache } from '../../validators/valueset-cache.js';
import { ValueSetPackageLoader } from '../../validators/valueset-package-loader.js';
import { isAssertableCodeSystem } from '../../validators/valueset-code-system-rules.js';
import type { CodeSystem } from '../../validators/valueset-types.js';
import {
  hasMissingRequestedCodeSystemVersion,
  isAbsoluteCodeSystemUri,
  isUndefinedCoreCodeSystem,
  undefinedCoreCodeSystemIssues,
} from './terminology-core-code-system-rules.js';
import { buildCodeSystemUrlDetails, isInvalidKnownCodeSystemVersion, validateCodeSystemUrl } from './terminology-code-system-url-rules.js';
import {
  getProfileSource,
  getProfileSourceRevision,
  type ProfileSourceContext,
} from '../../persistence/index.js';
import { BoundedLruCache } from '../../cache/bounded-lru-cache.js';
type CodeSystemReferenceMode = 'syntax' | 'not-found';
type LocalCodeSystemLookup = {
  exists: boolean | null;
  codeSystem?: CodeSystem;
};
type CodeSystemLookupCacheEntry = {
  lookup: Promise<LocalCodeSystemLookup>;
  expiresAt: number;
};
const HOST_CODE_SYSTEM_NEGATIVE_CACHE_TTL_MS = 60_000;

export class CodeSystemReferenceLookupCache {
  private readonly entries = new BoundedLruCache<string, CodeSystemLookupCacheEntry>(5_000);

  get(key: string): CodeSystemLookupCacheEntry | undefined {
    return this.entries.get(key);
  }

  set(key: string, entry: CodeSystemLookupCacheEntry): void {
    this.entries.set(key, entry);
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}

const KNOWN_INCORRECT_CODE_SYSTEM_URLS: Readonly<Record<string, string>> = {
  // R4 uses terminology.hl7.org; the hl7.org URL is undefined in the reference validator.
  'http://hl7.org/fhir/observation-category':
    'http://terminology.hl7.org/CodeSystem/observation-category',
};

export async function validateCodeSystemReference(
  coding: unknown,
  path: string,
  index: number,
  isArrayInput: boolean,
  mode: CodeSystemReferenceMode,
  fhirVersion?: 'R4' | 'R5' | 'R6',
  sourceContext?: ProfileSourceContext,
  cache: ValueSetCache = new ValueSetCache(),
  lookupCache: CodeSystemReferenceLookupCache = new CodeSystemReferenceLookupCache(),
  definitionLookup?: TerminologyDefinitionLookup,
): Promise<ValidationIssue[]> {
  cache = definitionLookup?.cache ?? cache;
  const packageLoader = definitionLookup?.packageLoader ?? new ValueSetPackageLoader(cache);
  const run = async () => {
  const issues: ValidationIssue[] = [];
  const systemPath = isArrayInput ? `${path}[${index}].system` : `${path}.system`;
  const codingRecord = asRecord(coding);

  // Structural validation owns datatype errors; malformed systems must not abort other aspects.
  if (!codingRecord || typeof codingRecord.system !== 'string') return issues;
  const system = codingRecord.system;
  const code = typeof codingRecord.code === 'string' ? codingRecord.code : undefined;
  const codeSystemVersion = typeof codingRecord.version === 'string' ? codingRecord.version : undefined;
  const display = typeof codingRecord.display === 'string' ? codingRecord.display : undefined;

  const correctedSystem = KNOWN_INCORRECT_CODE_SYSTEM_URLS[system];
  if (mode === 'syntax' && !isAbsoluteCodeSystemUri(system)) {
    issues.push(createTerminologyIssue({
      severity: 'error',
      code: 'terminology-codesystem-url-not-absolute',
      message: `Coding.system must be an absolute reference, not a local reference ('${system}')`,
      path: systemPath,
      details: {
        system,
        expectedSystemType: 'absolute CodeSystem URI',
        fixHint:
          `Replace Coding.system '${system}' with the absolute CodeSystem.url that defines the code; ` +
          'Coding.system cannot be a local label or code-system mnemonic.',
      },
    }));
  } else if (mode === 'syntax' && correctedSystem) {
    issues.push(createTerminologyIssue({
      severity: 'error',
      code: 'terminology-code-system-canonical-mismatch',
      message:
        `Coding.system '${system}' is not a defined CodeSystem canonical URL; ` +
        `use '${correctedSystem}' instead`,
      path: systemPath,
      details: {
        system,
        suggestedSystem: correctedSystem,
        fixHint: `Replace Coding.system '${system}' with '${correctedSystem}'.`,
      },
    }));
  } else if (mode === 'syntax' && await isValueSetCanonical(system, fhirVersion, sourceContext, cache, lookupCache, packageLoader)) {
    issues.push(createTerminologyIssue({
      severity: 'error',
      code: 'terminology-coding-system-valueset',
      message: `The Coding references a value set, not a code system ('${system}')`,
      path: systemPath,
      details: {
        valueSetUrl: system,
        fixHint: 'Replace Coding.system with the CodeSystem URL that defines the code; do not use a ValueSet URL as Coding.system.',
      },
    }));
  }

  if (
    mode === 'not-found'
    && (correctedSystem || await isValueSetCanonical(system, fhirVersion, sourceContext, cache, lookupCache, packageLoader))
  ) {
    return issues;
  }

  const systemValidation = validateCodeSystemUrl(system);
  const cachedCodeSystem = mode === 'not-found'
    ? cache.getCodeSystem(system) ?? cache.getCodeSystemFile(system) ?? undefined
    : undefined;
  const localLookup = mode === 'not-found' && !cachedCodeSystem
    ? await lookupLocalCodeSystem(system, fhirVersion, sourceContext, cache, lookupCache, packageLoader)
    : undefined;
  const resolvedCodeSystem = cachedCodeSystem ?? localLookup?.codeSystem;
  const metaCheck = checkResolvedCodeSystemMetadata(
    resolvedCodeSystem, system, code, codeSystemVersion, path, index, isArrayInput, systemPath,
  );
  issues.push(...metaCheck.issues);
  if (metaCheck.stop) return issues;
  const cacheKnowsIt = mode === 'not-found' && (
    resolvedCodeSystem !== undefined
      ? isAssertableCodeSystem(resolvedCodeSystem)
      : localLookup?.exists === true
  );
  if (
    mode === 'not-found'
    && !cacheKnowsIt
    && await isUndefinedCoreCodeSystem(system, fhirVersion, cache, definitionLookup)
  ) {
    issues.push(...undefinedCoreCodeSystemIssues(system, code, display, systemPath));
    return issues;
  }
  const missingRequestedVersion = (cacheKnowsIt && await hasMissingRequestedCodeSystemVersion({
    resolvedCodeSystem, system, codeSystemVersion, fhirVersion, cache, packageLoader,
  })) || (mode === 'not-found' && !cacheKnowsIt && isInvalidKnownCodeSystemVersion(system, codeSystemVersion));
  if ((mode === 'not-found' && !systemValidation.valid && !cacheKnowsIt) || missingRequestedVersion) {
    issues.push(buildUnresolvableCodeSystemIssue({
      system, code, codeSystemVersion, display, systemPath, missingRequestedVersion,
    }));
  }

  return issues;
  };
  return sourceContext
    ? cache.sourceContexts.runWith({ ...sourceContext, ...(fhirVersion ? { fhirVersion } : {}) }, run)
    : cache.sourceContexts.run(fhirVersion, run);

}

/**
 * The reference validator rejects a Coding.system only when it resolves to a
 * ValueSet. A `/ValueSet/` path segment alone is no evidence: R4 core's own
 * formatcodes ValueSet includes the IHE CodeSystem
 * `http://ihe.net/fhir/ValueSet/IHE.FormatCode.codesystem`.
 */
async function isValueSetCanonical(
  system: string,
  fhirVersion: 'R4' | 'R5' | 'R6' | undefined,
  sourceContext: ProfileSourceContext | undefined,
  cache: ValueSetCache,
  lookupCache: CodeSystemReferenceLookupCache,
  packageLoader: TerminologyDefinitionLookup['packageLoader'],
): Promise<boolean> {
  if (!isAbsoluteCodeSystemUri(system)) return false;
  const valueSet = await packageLoader
    .loadValueSetResource(system, fhirVersion)
    .catch(() => null);
  if (!valueSet) return false;
  return (await lookupLocalCodeSystem(system, fhirVersion, sourceContext, cache, lookupCache, packageLoader)).exists === false;
}

function buildUnresolvableCodeSystemIssue(params: {
  system: string;
  code: string | undefined;
  codeSystemVersion: string | undefined;
  display: string | undefined;
  systemPath: string;
  missingRequestedVersion: boolean;
}): ValidationIssue {
  const { system, code, codeSystemVersion, display, systemPath, missingRequestedVersion } = params;
  const versionNote = missingRequestedVersion ? ` version '${codeSystemVersion}'` : '';
  return createTerminologyIssue({
    severity: 'warning',
    code: 'terminology-codesystem-unresolvable',
    message: `A definition for CodeSystem '${system}'${versionNote} could not be found, so the code cannot be validated`,
    path: systemPath,
    details: {
      ...(code ? { code } : {}),
      system,
      ...(codeSystemVersion ? { codeSystemVersion } : {}),
      ...(display ? { display } : {}),
      ...buildCodeSystemUrlDetails(system),
      validationComplete: false,
      validationStatus: 'incomplete',
    },
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function fhirVersionToPackageMajor(fhirVersion?: 'R4' | 'R5' | 'R6'): string | undefined {
  if (fhirVersion === 'R4') return '4';
  if (fhirVersion === 'R5') return '5';
  if (fhirVersion === 'R6') return '6';
  return undefined;
}

function checkResolvedCodeSystemMetadata(
  resolvedCodeSystem: CodeSystem | undefined,
  system: string,
  code: string | undefined,
  codeSystemVersion: string | undefined,
  path: string,
  index: number,
  isArrayInput: boolean,
  systemPath: string,
): { issues: ValidationIssue[]; stop: boolean } {
  if (!resolvedCodeSystem) return { issues: [], stop: false };
  if (resolvedCodeSystem.content === 'supplement' || Boolean(resolvedCodeSystem.supplements)) {
    return {
      stop: true,
      issues: [createTerminologyIssue({
        severity: 'error',
        code: 'tx-coding-uses-supplement',
        message: `CodeSystem ${system} is a supplement, so can't be used as a value in Coding.system`,
        path: systemPath,
        details: { ...(code ? { code } : {}), system },
      })],
    };
  }
  if (resolvedCodeSystem.versionNeeded === true && !codeSystemVersion) {
    const versionPath = isArrayInput ? `${path}[${index}].version` : `${path}.version`;
    return {
      stop: false,
      issues: [createTerminologyIssue({
        severity: 'warning',
        code: 'tx-coding-version-needed',
        message:
          `The code system '${system}' says that a version must be specified when it is ` +
          'referenced (versionNeeded = true), but this coding has no version',
        path: versionPath,
        details: { ...(code ? { code } : {}), system },
      })],
    };
  }
  return { issues: [], stop: false };
}

function lookupLocalCodeSystem(
  systemUrl: string,
  fhirVersion?: 'R4' | 'R5' | 'R6',
  sourceContext?: ProfileSourceContext,
  cache: ValueSetCache = new ValueSetCache(),
  lookupCache: CodeSystemReferenceLookupCache = new CodeSystemReferenceLookupCache(),
  packageLoader: TerminologyDefinitionLookup['packageLoader'] = new ValueSetPackageLoader(cache),
): Promise<LocalCodeSystemLookup> {
  if (!isAbsoluteCodeSystemUri(systemUrl)) {
    return Promise.resolve({ exists: false });
  }

  const snapshot = cache.sourceContexts.current();
  const key = cache.contextKey([
    snapshot?.sourceRevision ?? getProfileSourceRevision(),
    sourceContext?.organizationId ?? '',
    sourceContext?.serverId ?? '',
    systemUrl,
    fhirVersion ?? '',
  ].join('|'));
  const now = Date.now();
  let cacheEntry = lookupCache.get(key);
  if (cacheEntry && cacheEntry.expiresAt <= now) {
    lookupCache.delete(key);
    cacheEntry = undefined;
  }
  if (!cacheEntry) {
    const source = snapshot?.source ?? getProfileSource();
    const lookupPackageDefinition = async (): Promise<LocalCodeSystemLookup> => {
      const { codeSystem, blocked } = await packageLoader.loadCodeSystemOutcome(
        systemUrl, fhirVersionToPackageMajor(fhirVersion),
      );
      if (!codeSystem) return { exists: blocked ? null : false };
      return codeSystem.resourceType === 'CodeSystem' && codeSystem.url === systemUrl
        ? { exists: true, codeSystem }
        : { exists: null };
    };
    if (source.hasCodeSystem && sourceContext?.organizationId !== undefined) {
      cacheEntry = {
        lookup: Promise.resolve({ exists: false }),
        // Keep concurrent requests on the same in-flight lookup. A negative
        // result receives a bounded TTL once the promise settles.
        expiresAt: Number.POSITIVE_INFINITY,
      };
      cacheEntry.lookup = source.hasCodeSystem(systemUrl, undefined, sourceContext)
        .catch(() => null)
        // Membership availability cannot prove absence of a metadata-only CodeSystem.
        .then((found): Promise<LocalCodeSystemLookup> | LocalCodeSystemLookup =>
          found === false ? lookupPackageDefinition() : { exists: found })
        .catch((): LocalCodeSystemLookup => ({ exists: null }))
        .then(result => {
          cacheEntry!.expiresAt = result.exists
            ? Number.POSITIVE_INFINITY
            : Date.now() + HOST_CODE_SYSTEM_NEGATIVE_CACHE_TTL_MS;
          return result;
        });
    } else {
      cacheEntry = {
        lookup: lookupPackageDefinition()
          .catch((): LocalCodeSystemLookup => ({ exists: null }))
          .then(result => {
            if (result.exists === null) cacheEntry!.expiresAt = Date.now() + HOST_CODE_SYSTEM_NEGATIVE_CACHE_TTL_MS;
            return result;
          }),
        expiresAt: Number.POSITIVE_INFINITY,
      };
    }
    lookupCache.set(key, cacheEntry);
  }
  return cacheEntry.lookup;
}
