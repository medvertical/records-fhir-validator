import type { ValidationIssue } from '@records-fhir/validation-types';
import { BoundedLruCache } from '../../cache/bounded-lru-cache.js';
import { isValidFhirCodePrimitive, missingCodingSystemSeverity } from './terminology-binding-dependency-pins.js';
import { buildInvalidUcumIssueDetails, buildInvalidUcumMessage, buildUnverifiedUcumIssue } from './terminology-binding-selection.js';
import { buildCodeSystemResultIssues, type CodingValue } from './terminology-code-system-result-issues.js';
import { hasMissingRequestedCodeSystemVersion, isAbsoluteCodeSystemUri, isUndefinedCoreCodeSystem, undefinedCoreCodeSystemIssues, validateLocalWithInvocationEvidence, type TerminologyCodeSystemValidationPort, type TerminologyDefinitionLookup, type TerminologyLocalCodeSystemValidationPort } from './terminology-translation-rules.js';
import { getProfileSource, getProfileSourceRevision, type ProfileSourceContext } from '../../persistence/index.js';
import { createTerminologyIssue } from '../../terminology/terminology-provider.js';
import { isVerifiedCodeSystemResult } from '../../validators/code-system-validation-evidence.js';
import { canonicalsForCodeSystemOid } from '../../validators/hl7-registrar-packages.js';
import { isAssertableCodeSystem } from '../../validators/terminology-api-client.js';
import { getDefaultUcumCodeValidator, type UcumCodeValidator } from '../../validators/ucum-validator.js';
import { ValueSetCache } from '../../validators/valueset-cache.js';
import { ValueSetPackageLoader } from '../../validators/valueset-package-loader.js';
import { isExternalCodeSystem, type CodeSystem } from '../../validators/valueset-types.js';

export function buildCodeSystemUrlDetails(systemUrl: string): Record<string, unknown> {
  const oidPattern = /^\d+(?:\.\d+)+$/;
  if (oidPattern.test(systemUrl)) {
    const suggestedSystem = `urn:oid:${systemUrl}`;
    return {
      expectedSystemType: 'absolute CodeSystem URI',
      suggestedSystem,
      fixHint: `Use '${suggestedSystem}' if this Coding.system is an OID; otherwise replace Coding.system with the absolute CodeSystem.url that defines the code.`,
    };
  }

  if (!isAbsoluteCodeSystemUri(systemUrl)) {
    return {
      expectedSystemType: 'absolute CodeSystem URI',
      fixHint: `Replace Coding.system '${systemUrl}' with the absolute CodeSystem.url that defines the code; Coding.system cannot be a local label or code-system mnemonic.`,
    };
  }

  return {
    expectedSystemType: 'known CodeSystem URI',
    fixHint: `Verify '${systemUrl}' is the canonical CodeSystem.url and provide a local CodeSystem package/cache or terminology server that can validate it.`,
  };
}

const KNOWN_CODE_SYSTEM_URL_PATTERNS: readonly RegExp[] = [
  /^http:\/\/hl7\.org\/fhir\//,
  /^http:\/\/terminology\.hl7\.org\//,
  /^http:\/\/loinc\.org\/?$/,
  /^https?:\/\/snomed\.info\/sct\/?$/,
  /^http:\/\/unitsofmeasure\.org\/?$/,
  /^http:\/\/www\.nlm\.nih\.gov\/research\/umls\/rxnorm/,
  /^urn:oid:/,
  /^urn:iso:std:iso:(?:3166(?::-2)?|4217|639(?:-[123])?|11073:10101)(?:$|:)/,
  /^urn:ietf:/,
  /^urn:uuid:/,
  /^http:\/\/hl7\.org\/fhir\/sid\/icd/,
  /^https?:\/\/id\.who\.int\/icd\//,
  /^https?:\/\/www\.cms\.gov\/Medicare\//,
  /^https?:\/\/nahdo\.org\/sopt\/?$/,
  /^https?:\/\/www\.cdc\.gov\/nhsn\//,
  /^https?:\/\/www\.ada\.org\/cdt\/?$/,
  /^https?:\/\/cancerstaging\.org\/?$/,
  /^https?:\/\/ncicb\.nci\.nih\.gov\/xml\/owl\/EVS\/Thesaurus\.owl\/?$/,
  /^https?:\/\/www\.genenames\.org\/?$/,
  /^https?:\/\/www\.ncbi\.nlm\.nih\.gov\/(?:clinvar|gtr|refseq|nuccore|snp)\b/,
  /^https?:\/\/www\.sequenceontology\.org\/?$/,
  /^https?:\/\/www\.usps\.com\/?$/,
  /^https?:\/\/cts\.nlm\.nih\.gov\/fhir\/cs\//,
  /^https?:\/\/phinvads\.cdc\.gov\//,
  /^http:\/\/www\.whocc\.no\/atc/,
  /^http:\/\/unstats\.un\.org\//,
  /^http:\/\/dicom\.nema\.org\//,
  /^http:\/\/www\.ama-assn\.org\/go\/cpt/,
  /^http:\/\/hl7\.org\/fhir\/sid\//,
  /^http:\/\/www\.iso\.org\//,
  /^http:\/\/ihe\.net\//,
  /^http:\/\/ihe-d\.de\//,
  /^http:\/\/nucc\.org\//,
  /^https?:\/\/www\.nubc\.org\//,
  /^http:\/\/fdasis\.nlm\.nih\.gov/,
  /^http:\/\/ncimeta\.nci\.nih\.gov/,
  /^http:\/\/varnomen\.hgvs\.org/,
  /^http:\/\/clinicaltrials\.gov/,
  /^http:\/\/www\.ada\.org\/snodent/,
  /^http:\/\/cts2\.nlm\.nih\.gov/,
  /^http:\/\/standardterms\.edqm\.eu\/?$/,
  /^http:\/\/fhir\.nl\//,
  /^http:\/\/fhir\.ch\/(?!ig\/local(?:\/|$))/,
  /^https?:\/\/fhir\.de\/(?!CodeSystem\/(?:ifa\/pzn|ask)(?:\/|$))/,
  /^https?:\/\/terminologieserver\.bfarm\.de\//,
  /^https?:\/\/fhir\.kbv\.de\//,
  /^https?:\/\/gematik\.de\//,
  /^https?:\/\/fhir\.abda\.de\//,
  /^https?:\/\/termgit\.elga\.gv\.at\//,
  /^https?:\/\/fhir\.hl7\.at\//,
  /^https?:\/\/hl7\.at\//,
  /^https:\/\/fhir\.hl7\.org\.uk\//,
  /^https:\/\/hl7chile\.cl\/fhir\//,
  /^https?:\/\/fhir\.ee\//,
  /^https?:\/\/fhir\.bbmri\.de\//,
  /^http:\/\/fhir\.fi\//,
  /^https?:\/\/.*\.hl7\.org\//,
  /^urn:ietf:bcp:47$/,
  /^https?:\/\/fhir\.synapxe\.sg\/CodeSystem\//,
  /^https?:\/\/fhir\.dgmc\.health\.gov\.il(?:\/|$)/i,
  /^https?:\/\/hdp\.fhir\.health\.gov\.il(?:\/|$)/i,
  /^https?:\/\/fhir\.health\.gov\.il(?:\/|$)/i,
  /^https?:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+){0,4}\.health\.gov\.il(?:\/|$)/i,
];

const LOINC_VERSION_PATTERN = /^\d+\.\d+(?:\.\d+)?$/;

export function isInvalidKnownCodeSystemVersion(
  systemUrl: string,
  codeSystemVersion: string | undefined,
): boolean {
  if (typeof codeSystemVersion !== 'string') return false;
  const trimmed = codeSystemVersion.trim();
  if (!trimmed) return false;
  return (systemUrl === 'http://loinc.org' || systemUrl === 'http://loinc.org/')
    && !LOINC_VERSION_PATTERN.test(trimmed);
}

const SYNTHETIC_TEST_CODE_SYSTEM_PATTERN = /^http:\/\/hl7\.org\/fhir\/test\//;

export function validateCodeSystemUrl(systemUrl: string): { valid: boolean; message?: string } {
  if (
    !SYNTHETIC_TEST_CODE_SYSTEM_PATTERN.test(systemUrl)
    && KNOWN_CODE_SYSTEM_URL_PATTERNS.some(pattern => pattern.test(systemUrl))
  ) {
    return { valid: true };
  }

  if (!isAbsoluteCodeSystemUri(systemUrl)) {
    return { valid: false, message: `CodeSystem URL should be an absolute URI: '${systemUrl}'` };
  }

  return { valid: false, message: `Unknown CodeSystem URL: ${systemUrl}` };
}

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

const KNOWN_INCORRECT_CODE_SYSTEM_URLS = new Map<string, string>([
  // R4 uses terminology.hl7.org; the hl7.org URL is undefined in the reference validator.
  ['http://hl7.org/fhir/observation-category', 'http://terminology.hl7.org/CodeSystem/observation-category'],
]);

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

  const correctedSystem = KNOWN_INCORRECT_CODE_SYSTEM_URLS.get(system);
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
  if (mode === 'not-found' && !resolvedCodeSystem && system.startsWith('urn:oid:')) {
    const oidCanonicals = await canonicalsForCodeSystemOid(system, packageLoader.getPackageDirectories());
    if (oidCanonicals.length > 0) {
      issues.push(buildCodingSystemOidDiagnostic(system, code, systemPath, oidCanonicals));
    }
  }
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
  const tenantVersionedMiss = mode === 'not-found'
    && !cacheKnowsIt
    && Boolean(codeSystemVersion)
    && sourceContext?.organizationId !== undefined
    && localLookup?.exists === false
    && !isExternalCodeSystem(system);
  if ((mode === 'not-found' && !systemValidation.valid && !cacheKnowsIt) || missingRequestedVersion || tenantVersionedMiss) {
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

function buildCodingSystemOidDiagnostic(
  system: string,
  code: string | undefined,
  systemPath: string,
  canonicals: readonly string[],
): ValidationIssue {
  const single = canonicals.length === 1 ? canonicals[0] : undefined;
  return createTerminologyIssue({
    severity: 'warning',
    code: 'terminology-code-system-oid-not-canonical',
    message: single
      ? `Coding.system '${system}' uses an OID identifier instead of canonical CodeSystem URL '${single}'`
      : `Coding.system '${system}' uses an OID identifier matching multiple canonical CodeSystem URLs (${canonicals.join(', ')})`,
    path: systemPath,
    details: {
      ...(code ? { code } : {}),
      system,
      canonicals: [...canonicals],
      ...(single ? { suggestedSystem: single } : {}),
      reason: 'coding-system-oid-has-canonical',
      fixHint: single
        ? `Replace Coding.system '${system}' with canonical CodeSystem URL '${single}'.`
        : `Replace Coding.system '${system}' with the intended canonical CodeSystem URL (${canonicals.join(', ')}).`,
    },
  });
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

export async function validateExternalCodeSystems(
  value: unknown,
  path: string,
  valuesetValidator: Pick<TerminologyCodeSystemValidationPort, 'validateCodeInCodeSystem' | 'getDefinitionLookup'>,
  fhirVersion?: 'R4' | 'R5' | 'R6',
  sourceContext?: ProfileSourceContext,
  cache: ValueSetCache = new ValueSetCache(),
  lookupCache: CodeSystemReferenceLookupCache = new CodeSystemReferenceLookupCache(),
  ucumValidator: UcumCodeValidator = getDefaultUcumCodeValidator(),
  displayLanguage?: string,
  defaultUcumVersion?: string,
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  const codings = Array.isArray(value) ? value : [value];

  for (let i = 0; i < codings.length; i++) {
    const candidate = codings[i];
    const isArrayInput = Array.isArray(value);
    if (isRecord(candidate) && isNonEmptyString(candidate.code) && isMissingSystem(candidate.system)) {
      const codingPath = isArrayInput ? `${path}[${i}]` : path;
      const resourceType = resourceTypeFromPath(codingPath);
      issues.push(
        createTerminologyIssue({
          severity: missingCodingSystemSeverity(resourceType, codingPath),
          code: 'terminology-coding-missing-system',
          message:
            'Coding has no system. A code with no system has no defined meaning, and it cannot be validated. A system should be provided',
          path: codingPath,
          resourceType,
          details: {
            code: candidate.code,
            ...(isNonEmptyString(candidate.display) ? { display: candidate.display } : {}),
          },
        }),
      );
      continue;
    }

    const coding = asCodingValue(candidate);
    if (!coding) continue;

    issues.push(
      ...(await validateCodeSystemReference(
        coding,
        path,
        i,
        isArrayInput,
        'syntax',
        fhirVersion,
        sourceContext,
        cache,
        lookupCache,
        valuesetValidator.getDefinitionLookup?.(),
      )),
    );
    if (!isValidFhirCodePrimitive(coding.code)) continue;
    // Resource.meta.tag is explicitly an application tagging mechanism. Its
    // system identifies a tag namespace and does not need to resolve to a
    // published FHIR CodeSystem. Keep URI/datatype hygiene above, but do not
    // emit clinical terminology lookup noise for operational tags.
    if (isMetaTagPath(path)) continue;
    issues.push(...validateUcumCoding(coding, path, i, isArrayInput, ucumValidator, defaultUcumVersion));
    issues.push(...validateUriCoding(coding, path, i, isArrayInput));
    if (coding.system === URI_CODE_SYSTEM) continue;
    const externalResult = await validateExternalCoding(coding, path, i, isArrayInput, valuesetValidator, fhirVersion, displayLanguage);
    issues.push(...externalResult.issues);
    const referenceIssues = await validateCodeSystemReference(
        coding,
        path,
        i,
        isArrayInput,
        'not-found',
        fhirVersion,
        sourceContext,
        cache,
        lookupCache,
        valuesetValidator.getDefinitionLookup?.(),
      );
    issues.push(...referenceIssues.filter(issue =>
      !externalResult.verified || issue.code !== 'terminology-codesystem-unresolvable'));
  }

  return issues;
}

function isMetaTagPath(path: string): boolean {
  return /(?:^|\.)meta\.tag(?:$|\.|\[)/.test(path);
}

export async function validateLocalCodeSystemCoding(
  value: unknown,
  path: string,
  valuesetValidator: TerminologyLocalCodeSystemValidationPort,
  fhirVersion?: 'R4' | 'R5' | 'R6',
  _sourceContext?: ProfileSourceContext,
  invocation?: { displayLanguage?: string; rootOwned: boolean; ucumVersion?: string; delegateMissing?: boolean },
): Promise<ValidationIssue[]> {
  const coding = asCodingValue(value);
  if (!coding || /\/ValueSet\//i.test(coding.system)) return [];

  const display = typeof coding.display === 'string' ? coding.display : undefined;
  const localArguments: Parameters<TerminologyCodeSystemValidationPort['validateCodeInLocalCodeSystemOnly']> = coding.version
    ? [coding.code, coding.system, display, fhirVersion, coding.version]
    : [coding.code, coding.system, display, fhirVersion];
  const result = await validateLocalWithInvocationEvidence(
    valuesetValidator, localArguments, invocation?.displayLanguage, invocation?.rootOwned ?? true, invocation?.delegateMissing,
  );
  if (!result) {
    if (coding.system === URI_CODE_SYSTEM) return validateUriCoding(coding, path, 0, false);
    if (coding.system === 'http://unitsofmeasure.org') {
      return validateUcumCoding(coding, path, 0, false, getDefaultUcumCodeValidator(), invocation?.ucumVersion);
    }
    if (await isUndefinedCoreCodeSystem(coding.system, fhirVersion, undefined, valuesetValidator.getDefinitionLookup?.())) {
      return undefinedCoreCodeSystemIssues(coding.system, coding.code, display, `${path}.system`);
    }
    return [createTerminologyIssue({
      severity: 'information',
      code: 'terminology-codesystem-unverified',
      message: `CodeSystem membership could not be verified locally for '${coding.system}#${coding.code}'`
        + (coding.version ? ` version '${coding.version}'` : ''),
      path: `${path}.code`,
      details: {
        code: coding.code, system: coding.system,
        ...(display ? { display } : {}),
        ...(coding.version ? { codeSystemVersion: coding.version } : {}),
        reason: 'local-code-system-unverified',
        validationComplete: false,
        validationStatus: 'incomplete',
      },
    })];
  }

  return buildCodeSystemResultIssues(coding, result, path, 0, false, false);
}

function resourceTypeFromPath(path: string): string {
  const [resourceType] = path.split('.');
  return resourceType || 'Resource';
}

function validateUcumCoding(
  coding: CodingValue,
  path: string,
  index: number,
  isArrayInput: boolean,
  ucumValidator: UcumCodeValidator,
  defaultUcumVersion?: string,
): ValidationIssue[] {
  if (coding.system !== 'http://unitsofmeasure.org') return [];

  const result = ucumValidator.validate(coding.code, coding.version ?? defaultUcumVersion);
  const codingPath = isArrayInput ? `${path}[${index}].code` : `${path}.code`;
  const unchecked = buildUnverifiedUcumIssue(coding.code, codingPath, result);
  if (unchecked) return [unchecked];
  if (result.valid) return [];
  return [
    createTerminologyIssue({
      severity: 'error',
      code: 'terminology-code-invalid',
      message: buildInvalidUcumMessage(coding.code, codingPath, result.message, result.suggestion),
      path: codingPath,
      details: buildInvalidUcumIssueDetails(coding.code, codingPath, result.message, result.suggestion),
    }),
  ];
}

const URI_CODE_SYSTEM = 'urn:ietf:rfc:3986';
/** RFC 3986: a scheme, a colon and something after it. */
const ABSOLUTE_URI = /^[A-Za-z][A-Za-z0-9+.-]*:\S+$/;

/**
 * `urn:ietf:rfc:3986` is the system of URIs themselves; the reference
 * validator knows it without a definition and takes every absolute URI, and
 * nothing else, as one of its codes.
 */
function validateUriCoding(
  coding: CodingValue,
  path: string,
  index: number,
  isArrayInput: boolean,
): ValidationIssue[] {
  if (coding.system !== URI_CODE_SYSTEM || ABSOLUTE_URI.test(coding.code)) return [];
  const codingPath = isArrayInput ? `${path}[${index}].code` : `${path}.code`;
  return [
    createTerminologyIssue({
      severity: 'error',
      code: 'terminology-code-invalid',
      message: `Unknown code '${coding.code}' in the CodeSystem '${URI_CODE_SYSTEM}': its codes are absolute URIs`,
      path: codingPath,
      details: { code: coding.code, system: coding.system },
    }),
  ];
}

async function validateExternalCoding(
  coding: CodingValue,
  path: string,
  index: number,
  isArrayInput: boolean,
  valuesetValidator: Pick<TerminologyCodeSystemValidationPort, 'validateCodeInCodeSystem' | 'getDefinitionLookup'>,
  fhirVersion?: 'R4' | 'R5' | 'R6',
  displayLanguage?: string,
): Promise<{ issues: ValidationIssue[]; verified: boolean }> {
  if (/\/ValueSet\//i.test(coding.system)) return { issues: [], verified: false };

  const display = typeof coding.display === 'string' ? coding.display : undefined;
  const result = displayLanguage
    ? await valuesetValidator.validateCodeInCodeSystem(
        coding.code, coding.system, display, fhirVersion, coding.version, displayLanguage,
      )
    : coding.version
    ? await valuesetValidator.validateCodeInCodeSystem(
        coding.code, coding.system, display, fhirVersion, coding.version,
      )
    : await valuesetValidator.validateCodeInCodeSystem(
        coding.code, coding.system, display, fhirVersion,
      );
  return {
    issues: buildCodeSystemResultIssues(coding, result, path, index, isArrayInput),
    verified: isVerifiedCodeSystemResult(result),
  };
}

function asCodingValue(value: unknown): CodingValue | undefined {
  if (!isRecord(value) || !isNonEmptyString(value.system) || !isNonEmptyString(value.code)) {
    return undefined;
  }

  return {
    system: value.system,
    code: value.code,
    ...(typeof value.display === 'string' ? { display: value.display } : {}),
    ...(typeof value.version === 'string' ? { version: value.version } : {}),
  };
}

function isMissingSystem(value: unknown): boolean {
  return value == null || value === '';
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
