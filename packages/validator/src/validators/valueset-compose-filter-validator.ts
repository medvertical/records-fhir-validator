import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import type { TerminologyServerAttempt } from '../issues/issue-factory.js';
import { logger } from '../logger.js';
import { terminologyTargetMetadata } from '../utils/sensitive-logging-metadata.js';
import { codeSystemCanonicalCandidates, codeSystemCanonicalsEquivalent, normalizeKnownCodeSystemCanonical } from './code-system-validation-evidence.js';
import { ALLOWED_FILTER_OPS, codeSystemHasCode, getCachedCodeSystem, isTxOnlySystem, parseSystemVersionCode } from './conceptmap-resource-validator.js';
import { parseLanguageTag, type BindingStrength } from './terminology-api-cache.js';
import { resolveCodeSystemVersion } from './terminology-api-client-runtime.js';
import { invalidSnomedCodingIdentifierReason, isSnomedNationalExtensionCode } from './terminology-api-client.js';
import type { FhirVersion } from './terminology-server-capabilities-probe.js';
import { finiteTerminologyAuthorityFailure } from './terminology-two-phase-expansion.js';
import { canDelegateCodeValidation, isSnomedEditionRouteMissing } from './terminology-valueset-validate-code-request.js';
import { ValueSetCache } from './valueset-cache.js';
import { noteUnverified, recordTerminologyDelegation, resolveBindingCodeSystemVersion, resolveFilteredCodeBinding, resolveVersionedCodeBinding, runServerValidation, type CodeBindingResolutionDeps, type UnverifiedContext } from './valueset-code-binding-subresolvers.js';
import { resolveUnversionedLocalFilteredBinding } from './valueset-code-system-operations.js';
import { ValueSetPackageLoader } from './valueset-package-loader.js';
import { ValueSetPackageResourceAccess } from './valueset-package-resource-access.js';
import { buildBuiltInBindingEvidence, buildExpansionBindingEvidence, buildRemoteBindingEvidence } from './valueset-terminology-server-validation.js';
import type { CodeBindingOutcome, CodeSystem, CodeSystemFilterDefinition, CodeSystemPropertyDefinition, TerminologyUnverifiedReason, ValueSet } from './valueset-types.js';

type ObjectRecord = Record<string, unknown>;

const IMPLICIT_COMMON_FILTER_PROPS = new Set([
  'concept', 'code', 'status', 'inactive', 'effectiveDate',
  'deprecationDate', 'retirementDate', 'notSelectable', 'synonym', 'comment', 'itemWeight',
]);
const IMPLICIT_BOOLEAN_FILTER_PROPS = new Set(['inactive', 'notSelectable']);
const SNOMED_NAMED_FILTER_PROPS = new Set([
  'concept', 'constraint', 'expressions', 'inactive', 'sufficientlyDefined', 'moduleId',
  'parent', 'child', 'normalForm', 'normalFormTerse',
]);

/** Preload CodeSystems (and check whether a compose system URL is actually a ValueSet) into the cache. */
export async function loadValueSetFilterCodeSystems(
  resource: unknown,
  fhirVersion: FhirVersion,
  cache: ValueSetCache,
  terminologyPackageDirectories?: readonly string[],
): Promise<void> {
  if (!isObjectRecord(resource) || resource.resourceType !== 'ValueSet') return;
  const compose = isObjectRecord(resource.compose) ? resource.compose : undefined;
  if (!compose) return;
  const loader = new ValueSetPackageLoader(
    cache,
    terminologyPackageDirectories
      ? new ValueSetPackageResourceAccess([...terminologyPackageDirectories])
      : undefined,
  );
  const entries = [
    ...(Array.isArray(compose.include) ? compose.include : []),
    ...(Array.isArray(compose.exclude) ? compose.exclude : []),
  ];
  await cache.sourceContexts.run(fhirVersion, async () => {
    for (const entry of entries) {
      if (!isObjectRecord(entry)) continue;
      await preloadEntrySystem(entry, fhirVersion, cache, loader);
      if (!Array.isArray(entry.filter) || entry.filter.length === 0) continue;
      for (const filter of entry.filter) {
        if (!isObjectRecord(filter) || filter.op !== '=' || typeof filter.value !== 'string') continue;
        const parsed = parseSystemVersionCode(filter.value);
        if (!parsed || isTxOnlySystem(parsed.system)) continue;
        const subKey = parsed.version ? `${parsed.system}|${parsed.version}` : parsed.system;
        if (getCachedCodeSystem(subKey, cache)) continue;
        const subCs = await loader.loadCodeSystem(parsed.system, fhirVersion.slice(1), parsed.version).catch(() => null);
        if (subCs && (!parsed.version || subCs.version === parsed.version)) {
          cache.setCodeSystem(subKey, subCs);
          if (!getCachedCodeSystem(parsed.system, cache)) cache.setCodeSystem(parsed.system, subCs);
        }
      }
    }
  });
}

async function preloadEntrySystem(
  entry: ObjectRecord,
  fhirVersion: FhirVersion,
  cache: ValueSetCache,
  loader: ValueSetPackageLoader,
): Promise<void> {
  const rawSystem = typeof entry.system === 'string' ? entry.system : '';
  const [system, pipedVersion] = rawSystem.split('|');
  const requestedVersion = (typeof entry.version === 'string' && entry.version) ? entry.version : pipedVersion || undefined;
  if (!system || system.startsWith('#') || isTxOnlySystem(system)) return;

  const cacheKey = requestedVersion ? `${system}|${requestedVersion}` : system;
  let cs = getCachedCodeSystem(cacheKey, cache) ?? getCachedCodeSystem(system, cache);
  if (!cs) {
    const loaded = await loader.loadCodeSystem(system, fhirVersion.slice(1), requestedVersion).catch(() => null);
    if (loaded && (!requestedVersion || loaded.version === requestedVersion)) {
      cache.setCodeSystem(cacheKey, loaded);
      if (!getCachedCodeSystem(system, cache)) cache.setCodeSystem(system, loaded);
      cs = loaded;
    }
  }
  if (cs) return;

  const versionedUrl = requestedVersion ? `${system}|${requestedVersion}` : system;
  await loader.loadValueSetResource(versionedUrl, fhirVersion).catch(() => null)
    ?? (requestedVersion ? await loader.loadValueSetResource(system, fhirVersion).catch(() => null) : null);
}

/**
 * Validate the `filter[]` array on a compose.include or compose.exclude entry.
 */
export function validateValueSetComposeFilters(
  entry: unknown,
  pathPrefix: string,
  cache: ValueSetCache = new ValueSetCache(),
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!isObjectRecord(entry) || !Array.isArray(entry.filter)) return issues;

  const rawSystem = typeof entry.system === 'string' ? entry.system : undefined;
  const [systemUrl, pipedVersion] = rawSystem ? rawSystem.split('|') : [undefined, undefined];
  const entryVersion = typeof entry.version === 'string' && entry.version ? entry.version : pipedVersion || undefined;
  const targetCs = (entryVersion && systemUrl ? getCachedCodeSystem(`${systemUrl}|${entryVersion}`, cache) : undefined)
    ?? getCachedCodeSystem(systemUrl, cache);

  for (let f = 0; f < entry.filter.length; f++) {
    const filter = entry.filter[f];
    if (!isObjectRecord(filter)) continue;

    const filterPath = `${pathPrefix}.filter[${f}]`;
    const op = typeof filter.op === 'string' ? filter.op : '';
    const property = typeof filter.property === 'string' ? filter.property : '';
    const value = typeof filter.value === 'string' ? filter.value : '';

    issues.push(...validateFilterOperator(op, filterPath));

    if (systemUrl === 'http://snomed.info/sct') {
      issues.push(...validateSnomedFilter(property, op, value, filterPath));
      continue;
    }

    const { propDef, filterDef, hasKnownDefs, isImplicit } = resolveCodeSystemFilterDefinitions(targetCs, property);
    if (
      targetCs &&
      property &&
      !isImplicit &&
      !propDef &&
      !filterDef &&
      !isTxOnlySystem(systemUrl ?? '')
    ) {
      issues.push(createValidationIssue({
        code: 'tx-valueset-filter-property-unknown',
        path: filterPath,
        resourceType: 'ValueSet',
        customMessage: hasKnownDefs
          ? `The property '${property}' is not defined on the CodeSystem '${systemUrl}'`
          : `The property '${property}' is not known for the system '${systemUrl}'`,
        severityOverride: hasKnownDefs ? 'error' : 'warning',
      }));
    }

    issues.push(...validateFilterValue(op, property, value, propDef, filterPath, cache));
  }

  return issues;
}

function validateFilterOperator(op: string, filterPath: string): ValidationIssue[] {
  if (!op || ALLOWED_FILTER_OPS.has(op)) return [];

  return [createValidationIssue({
    code: 'tx-valueset-filter-op-invalid',
    path: filterPath,
    resourceType: 'ValueSet',
    customMessage:
      `The filter operation '${op}' is not a valid operation ` +
      `(must be one of: ${Array.from(ALLOWED_FILTER_OPS).join(', ')})`,
    severityOverride: 'error',
  })];
}

function validateSnomedFilter(
  property: string,
  op: string,
  value: string,
  filterPath: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!property) return issues;
  const isKnownSnomedAttr = /^\d+$/.test(property) && !invalidSnomedCodingIdentifierReason(property);
  if (!SNOMED_NAMED_FILTER_PROPS.has(property) && !isKnownSnomedAttr) {
    issues.push(createValidationIssue({
      code: 'tx-valueset-filter-property-unknown',
      path: filterPath,
      resourceType: 'ValueSet',
      customMessage: `The property '${property}' is not known for the system 'http://snomed.info/sct'`,
      severityOverride: 'warning',
    }));
  } else if (isKnownSnomedAttr && op && op !== '=' && op !== 'in') {
    issues.push(createValidationIssue({
      code: 'tx-valueset-filter-op-invalid',
      path: filterPath,
      resourceType: 'ValueSet',
      customMessage: `The operation '${op}' is not allowed for property '${property}' in system 'http://snomed.info/sct'. Allowed ops: =,in`,
      severityOverride: 'error',
    }));
  }
  if (property === 'concept' && op !== 'regex' && op !== 'exists' && value
    && (!/^[1-9][0-9]{5,17}$/.test(value) || invalidSnomedCodingIdentifierReason(value))) {
    issues.push(createValidationIssue({
      code: 'tx-valueset-filter-value-format',
      path: filterPath,
      resourceType: 'ValueSet',
      customMessage: `The value for a filter based on property 'concept' must be a valid code from the system 'http://snomed.info/sct', and '${value}' is not`,
      severityOverride: 'error',
    }));
  }
  return issues;
}

function resolveCodeSystemFilterDefinitions(
  targetCs: CodeSystem | undefined,
  property: string,
): {
  propDef: CodeSystemPropertyDefinition | undefined;
  filterDef: CodeSystemFilterDefinition | undefined;
  hasKnownDefs: boolean;
  isImplicit: boolean;
} {
  const csProperties = Array.isArray(targetCs?.property) ? targetCs.property : [];
  const csFilters = Array.isArray(targetCs?.filter) ? targetCs.filter : [];
  const hasHierarchy = Boolean((targetCs as Record<string, unknown> | undefined)?.hierarchyMeaning)
    || Boolean(targetCs?.concept?.some(c => Array.isArray(c.concept) && c.concept.length > 0));
  const isImplicit = IMPLICIT_COMMON_FILTER_PROPS.has(property)
    || (hasHierarchy && (property === 'parent' || property === 'child'));
  return {
    propDef: property ? csProperties.find(definition => definition?.code === property) : undefined,
    filterDef: property ? csFilters.find(definition => definition?.code === property) : undefined,
    hasKnownDefs: csProperties.length > 0 || csFilters.length > 0,
    isImplicit,
  };
}

function validateFilterValue(
  op: string,
  property: string,
  value: string,
  propDef: CodeSystemPropertyDefinition | undefined,
  filterPath: string,
  cache: ValueSetCache,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  if (op === 'regex' && value) {
    try {
      void new RegExp(value);
    } catch {
      issues.push(createValidationIssue({
        code: 'tx-valueset-filter-value-invalid-regex',
        path: filterPath,
        resourceType: 'ValueSet',
        customMessage:
          `The filter value '${value}' is not a valid regular expression`,
        severityOverride: 'error',
      }));
    }
  }

  if (op === '=' && propDef?.type === 'Coding' && value) {
    issues.push(...validateCodingFilterValue(property, value, filterPath, cache));
  }

  if ((propDef?.type === 'boolean' || IMPLICIT_BOOLEAN_FILTER_PROPS.has(property))
    && op !== 'exists' && value && value !== 'true' && value !== 'false') {
    issues.push(createValidationIssue({
      code: 'tx-valueset-filter-value-format',
      path: filterPath,
      resourceType: 'ValueSet',
      customMessage: `The value for a filter based on property '${property}' must be either 'true' or 'false', not '${value}'`,
      severityOverride: 'error',
    }));
  }

  return issues;
}

function validateCodingFilterValue(
  property: string,
  value: string,
  filterPath: string,
  cache: ValueSetCache,
): ValidationIssue[] {
  const parsed = parseSystemVersionCode(value);
  if (!parsed) {
    return [createValidationIssue({
      code: 'tx-valueset-filter-value-format',
      path: filterPath,
      resourceType: 'ValueSet',
      customMessage:
        `The value for a filter based on property '${property}' must be ` +
        `in the format system(|version)#code, not '${value}'`,
      severityOverride: 'error',
    })];
  }

  const subCs = (parsed.version ? getCachedCodeSystem(`${parsed.system}|${parsed.version}`, cache) : undefined)
    ?? getCachedCodeSystem(parsed.system, cache);
  if (!subCs || codeSystemHasCode(subCs, parsed.code)) return [];

  const subVersion = typeof subCs.version === 'string' ? subCs.version : 'null';
  return [createValidationIssue({
    code: 'tx-valueset-filter-value-unknown-code',
    path: filterPath,
    resourceType: 'ValueSet',
    customMessage:
      `The value for a filter based on property '${property}' is '${value}' ` +
      `which is not a valid code (Unknown code '${parsed.code}' in the CodeSystem ` +
      `'${parsed.system}' version '${subVersion}')`,
    severityOverride: 'error',
  })];
}

function isObjectRecord(value: unknown): value is ObjectRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Pure include-filter predicates shared by the ValueSet membership paths.
 *
 * Extracted from valueset-validator.ts: these decide when a ValueSet's
 * `compose.include.filter` set cannot be resolved locally and the validator
 * must fail open rather than emit a false-positive binding issue.
 */

type IncludeConceptFilter = { system: string; property: string; op: string };

/**
 * True when any applicable include filter uses a `concept` operation other
 * than the locally supported `=`, `is-a`, `descendent-of` (or a non-concept
 * property), meaning local membership cannot be verified.
 */
export function hasUnsupportedFilterForSystem(
  filters: IncludeConceptFilter[],
  system: string | undefined,
): boolean {
  return filters.some(filter => {
    if (system && !codeSystemCanonicalsEquivalent(filter.system, system)) return false;
    if (filter.property !== 'concept') return true;
    return filter.op !== '=' && filter.op !== 'is-a' && filter.op !== 'descendent-of';
  });
}

/**
 * True for a SNOMED national-extension code constrained by an `is-a` /
 * `descendent-of` filter: an International Edition terminology server cannot
 * subsume it, so the binding cannot be confirmed locally or remotely.
 */
export function isUnresolvableSnomedExtensionFilterCode(
  system: string | undefined,
  code: string,
  filters: IncludeConceptFilter[],
): boolean {
  if (system !== 'http://snomed.info/sct') return false;
  if (!isSnomedNationalExtensionCode(code)) return false;
  return filters.some(filter =>
    codeSystemCanonicalsEquivalent(filter.system, system)
    && filter.property === 'concept'
    && (filter.op === 'is-a' || filter.op === 'descendent-of')
  );
}

export function classifyUnverifiableFilterReason(
  system: string | undefined,
  code: string,
  filters: IncludeConceptFilter[],
): TerminologyUnverifiedReason | undefined {
  if (hasUnsupportedFilterForSystem(filters, system)) {
    return 'unsupported-filter';
  }
  if (isUnresolvableSnomedExtensionFilterCode(system, code, filters)) {
    return 'unresolvable-snomed-extension-filter';
  }
  return undefined;
}

/**
 * Full compose-level classification: filter-based reasons first, then
 * whole-system includes whose CodeSystem the local stores cannot enumerate.
 * A code from (or without) such a system may be valid despite a local miss.
 */
export function classifyUnverifiableComposeReason(
  system: string | undefined,
  code: string,
  filters: IncludeConceptFilter[],
  unenumerableIncludeSystems: string[],
): TerminologyUnverifiedReason | undefined {
  const filterReason = classifyUnverifiableFilterReason(system, code, filters);
  if (filterReason) return filterReason;
  const systemUnenumerable = unenumerableIncludeSystems.some(includeSystem =>
    !system || codeSystemCanonicalsEquivalent(includeSystem, system));
  return systemUnenumerable ? 'unenumerable-system-include' : undefined;
}

/**
 * Reasons that make the local expansion provably incomplete for the coded
 * system, so even a required-binding miss cannot be asserted without a
 * terminology server. The SNOMED-extension reason is excluded: no available
 * source could confirm those codes, so the required miss stands.
 */
export function isLocallyUnprovableMissReason(
  reason: TerminologyUnverifiedReason | undefined,
): boolean {
  return reason === 'unsupported-filter' || reason === 'unenumerable-system-include'
    || reason === 'incomplete-expansion';
}

type Loader = Pick<ValueSetPackageLoader, 'loadValueSetResource' | 'loadCodeSystemForValueSet'>
  & Partial<Pick<ValueSetPackageLoader, 'loadLocalTerminologyAuthority'>>;
export type ValueSetCasePolicy = 'sensitive' | 'insensitive' | 'unknown';

/** Expansion keys omit editions; only unanimous, scoped metadata can qualify case folding. */
export async function resolveValueSetCasePolicy(loader: Loader, system: string | undefined,
  reference: string, fhirVersion?: FhirVersion): Promise<ValueSetCasePolicy> {
  if (system === 'urn:ietf:bcp:47') return 'insensitive';
  if (!system || !loader.loadValueSetResource || !loader.loadCodeSystemForValueSet) return 'unknown';
  const canonical = normalizeKnownCodeSystemCanonical(system.split('|')[0]);
  const declarations: Array<{ owner: ValueSet; version?: string }> = [], visited = new Set<string>();
  let incomplete = false;
  async function discover(url: string): Promise<void> {
    if (visited.has(url)) return;
    if (visited.size >= 20) { incomplete = true; return; }
    visited.add(url);
    const owner = await loader.loadValueSetResource(url, fhirVersion);
    const [requested, version] = url.split('|');
    if (!owner || owner.url !== requested || version && owner.version !== version
      || finiteTerminologyAuthorityFailure(owner, 'ValueSet', 250_000)) { incomplete = true; return; }
    for (const entry of [...owner.compose?.include ?? [], ...owner.compose?.exclude ?? []]) {
      if (entry.system && normalizeKnownCodeSystemCanonical(entry.system.split('|')[0]) === canonical) {
        const piped = entry.system.split('|')[1];
        if (piped && entry.version && piped !== entry.version || entry.version === '*') incomplete = true;
        declarations.push({ owner, version: entry.version ?? piped });
      }
      for (const nested of entry.valueSet ?? []) await discover(nested);
    }
    if (owner.expansion && finiteTerminologyAuthorityFailure(owner.expansion, 'expansion', 250_000)) { incomplete = true; return; }
    const pending = (owner.expansion?.contains ?? []).map(entry => ({ entry, system: entry.system, version: entry.version }));
    let observed = 0;
    while (pending.length) {
      if (++observed > 250_000) { incomplete = true; break; }
      const { entry, system: inheritedSystem, version: inheritedVersion } = pending.pop()!;
      const declaredSystem = entry.system ?? inheritedSystem, declaredVersion = entry.version ?? inheritedVersion;
      if (declaredSystem && normalizeKnownCodeSystemCanonical(declaredSystem) === canonical)
        declarations.push({ owner, version: declaredVersion });
      for (const child of entry.contains ?? []) pending.push({ entry: child, system: declaredSystem, version: declaredVersion });
    }
  }
  try { await discover(reference); } catch { return 'unknown'; }
  const policies = new Set<ValueSetCasePolicy>(), seen = new Set<string>();
  for (const { owner, version } of declarations) {
    const key = JSON.stringify([owner.url, owner.version, version]);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const selected = loader.loadLocalTerminologyAuthority
        ? await loader.loadLocalTerminologyAuthority(canonical, fhirVersion, version, owner) : undefined;
      const cs = selected === undefined ? await loader.loadCodeSystemForValueSet(owner, canonical, fhirVersion, version)
        : selected?.kind === 'code-system' ? selected.codeSystem : null;
      if (!cs || normalizeKnownCodeSystemCanonical(cs.url) !== canonical || version && cs.version !== version
        || finiteTerminologyAuthorityFailure({ ...cs, concept: [] }, 'CodeSystem', 1)) { incomplete = true; continue; }
      policies.add(cs.caseSensitive === true ? 'sensitive' : 'insensitive');
    } catch { incomplete = true; }
  }
  return !incomplete && policies.size === 1 ? [...policies][0] : 'unknown';
}

export function expansionHasCaseVariant(expansion: Set<string>, code: string, system: string | undefined): boolean {
  const prefixes = system ? codeSystemCanonicalCandidates(system).map(candidate => `${candidate}|`) : [''];
  const folded = code.toLowerCase();
  for (const entry of expansion) for (const prefix of prefixes) {
    if (entry.startsWith(prefix) && entry.slice(prefix.length).toLowerCase() === folded) return true;
  }
  return false;
}

const MIME_TYPES_VALUE_SET_URL = 'http://hl7.org/fhir/ValueSet/mimetypes';
const MIME_TYPE_SYSTEM = 'urn:ietf:bcp:13';
const SIMPLE_FHIR_FORMAT_CODES = new Set(['xml', 'json', 'ttl']);
const SIMPLE_FHIR_FORMAT_BINDING_PATHS = new Set([
  'CapabilityStatement.format',
  'Signature.targetFormat',
]);

export function isMimeTypesValueSet(valueSetUrl: string): boolean {
  return valueSetUrl.split('|')[0] === MIME_TYPES_VALUE_SET_URL;
}

export function validateMimeTypeBindingCode(code: string, system?: string, elementPath?: string): boolean {
  if (!system && elementPath && allowsSimpleFhirFormatCode(elementPath) && SIMPLE_FHIR_FORMAT_CODES.has(code)) {
    return true;
  }

  const systemMatches = !system || system === MIME_TYPE_SYSTEM;
  return systemMatches && isMediaTypeCode(code);
}

/**
 * The terminology server behind the reference validator checks only that the
 * media type before any `;` has a non-empty type and subtype. It does not
 * parse parameters: tx.fhir.org accepts `text/plain;base64` and
 * `text/plain; charset`, and rejects `text/`, `a/b/c` and `textplain`.
 */
function isMediaTypeCode(code: string): boolean {
  const parts = code.split(';')[0].split('/');
  return parts.length === 2 && parts.every(part => part.trim().length > 0);
}

function allowsSimpleFhirFormatCode(elementPath: string): boolean {
  const normalizedPath = elementPath.replace(/\[\d+\]/g, '');
  return SIMPLE_FHIR_FORMAT_BINDING_PATHS.has(normalizedPath);
}

/** Grammar proves membership only when the selected definition includes the entire language system. */
export async function isLanguageBinding(valueSetUrl: string, system: string | undefined,
  loader: Pick<ValueSetPackageLoader, 'loadValueSetResource'>, fhirVersion?: FhirVersion,
  codeSystemVersion?: string): Promise<boolean> {
  const [canonical, version, extra] = valueSetUrl.split('|');
  if (canonical !== 'http://hl7.org/fhir/ValueSet/all-languages' || extra !== undefined
    || system !== undefined && system !== 'urn:ietf:bcp:47' || codeSystemVersion?.trim()
    || !loader.loadValueSetResource) return false;
  try {
    const valueSet = await loader.loadValueSetResource(valueSetUrl, fhirVersion);
    if (!valueSet || valueSet.url !== canonical || version !== undefined && valueSet.version !== version
      || finiteTerminologyAuthorityFailure(valueSet, 'ValueSet', 250_000)
      || valueSet.meta?.tag?.some(tag => tag.code === 'SUBSETTED')) return false;
    const compose = valueSet.compose;
    if (!compose || compose.include?.length !== 1 || compose.exclude?.length
      || compose.lockedDate !== undefined || compose.inactive !== undefined) return false;
    const include = compose.include[0];
    return include.system === 'urn:ietf:bcp:47' && include.version === undefined
      && !include.concept?.length && !include.filter?.length && !include.valueSet?.length;
  } catch {
    return false;
  }
}

export function validateBCP47(code: string): boolean {
  return parseLanguageTag(code) === null;
}

export { resolveBindingCodeSystemVersion };

export async function resolveValueSetCodeBinding(
  deps: CodeBindingResolutionDeps,
  code: string,
  system: string | undefined,
  valueSetUrl: string,
  bindingStrength: BindingStrength,
  fhirVersion?: FhirVersion,
  elementPath?: string,
  codeSystemVersion?: string,
): Promise<CodeBindingOutcome> {
  if (await isLanguageBinding(
    valueSetUrl,
    system,
    deps.packageLoader,
    fhirVersion,
    codeSystemVersion ?? resolveCodeSystemVersion(deps.resolutionConfig, system ?? 'urn:ietf:bcp:47'),
  )) {
    const outcome: CodeBindingOutcome = validateBCP47(code) ? 'valid' : 'invalid';
    deps.recordBindingEvidence?.(buildBuiltInBindingEvidence({
      outcome, valueSetUrl, system: system ?? 'urn:ietf:bcp:47', requestedCodeSystemVersion: codeSystemVersion,
    }));
    return outcome;
  }
  if (isMimeTypesValueSet(valueSetUrl)) {
    const outcome: CodeBindingOutcome = validateMimeTypeBindingCode(code, system, elementPath) ? 'valid' : 'invalid';
    deps.recordBindingEvidence?.(buildBuiltInBindingEvidence({
      outcome, valueSetUrl, system: system ?? 'urn:ietf:bcp:13', requestedCodeSystemVersion: codeSystemVersion,
    }));
    return outcome;
  }
  system = await resolveImplicitBindingSystem(deps, system, valueSetUrl, fhirVersion);
  if (codeSystemVersion === undefined && resolveCodeSystemVersion(deps.resolutionConfig, system) !== undefined) {
    const selected = await resolveBindingCodeSystemVersion(deps.resolutionConfig, deps.packageLoader, system, valueSetUrl, fhirVersion);
    if (selected !== undefined) return resolveVersionedCodeBinding(deps, code, system, valueSetUrl, bindingStrength, fhirVersion, selected);
    return noteUnverified(deps, 'versioned-binding-unverified', {
      localExpansion: 'none', attempts: [],
      hasServer: deps.hasTerminologyServer(undefined, fhirVersion), canDelegate: canDelegateCodeValidation(deps.resolutionConfig),
    }, { valueSetUrl, system });
  }
  if (codeSystemVersion?.trim()) {
    return resolveVersionedCodeBinding(deps, code, system, valueSetUrl, bindingStrength, fhirVersion, codeSystemVersion);
  }

  const snapshotSha256 = deps.getSnapshotSha256?.();
  const recordExpansionOutcome = async (outcome: CodeBindingOutcome, cacheHit?: boolean) => {
    deps.recordBindingEvidence?.(await buildExpansionBindingEvidence({
      outcome,
      valueSetUrl,
      system,
      fhirVersion,
      packageLoader: deps.packageLoader,
      provenance: deps.getExpansionProvenance?.(valueSetUrl, fhirVersion),
      snapshotSha256,
      cacheHit,
    }));
    return outcome;
  };

  const lookup = await deps.twoPhaseShadow.lookup(code, system, valueSetUrl, fhirVersion);
  const enforced = deps.resolutionConfig.strategy === 'server-first'
    ? undefined
    : deps.twoPhaseShadow.getEnforcedResult(lookup);
  if (enforced === true) {
    const outcome: CodeBindingOutcome = deps.twoPhaseShadow.finish(lookup, true, { code, system, valueSetUrl }) ? 'valid' : 'invalid';
    return recordExpansionOutcome(outcome);
  }
  const filtered = await resolveUnversionedLocalFilteredBinding(deps.packageLoader, code, system, valueSetUrl, fhirVersion);
  if (filtered.kind === 'evaluated') return resolveFilteredCodeBinding(deps, filtered, lookup, code, system, valueSetUrl, bindingStrength, fhirVersion);

  let casePolicy = enforced === false ? await resolveValueSetCasePolicy(deps.packageLoader, system, valueSetUrl, fhirVersion) : undefined;
  if (enforced === false && casePolicy === 'sensitive') {
    const outcome: CodeBindingOutcome = deps.twoPhaseShadow.finish(lookup, false, { code, system, valueSetUrl }) ? 'valid' : 'invalid';
    return recordExpansionOutcome(outcome);
  }

  const expansionWasCached = deps.wasExpansionCached?.(valueSetUrl, fhirVersion) === true;
  const expandedCodes = await deps.getExpandedValueSet(valueSetUrl, fhirVersion);
  const fullCodes = system
    ? codeSystemCanonicalCandidates(system).map(candidate => `${candidate}|${code}`)
    : [code];
  // A code under another system is another concept, whatever the binding
  // strength: `us-core-provenance-participant-type#transmitter` is not the
  // THO code of the same name.
  const isInExpansion = fullCodes.some(fullCode => expandedCodes.has(fullCode));
  if (isInExpansion) {
    const outcome: CodeBindingOutcome = deps.twoPhaseShadow.finish(lookup, true, { code, system, valueSetUrl }) ? 'valid' : 'invalid';
    return recordExpansionOutcome(outcome, expansionWasCached);
  }
  casePolicy ??= await resolveValueSetCasePolicy(deps.packageLoader, system, valueSetUrl, fhirVersion);
  const caseVariant = expansionHasCaseVariant(expandedCodes, code, system);
  if (casePolicy === 'insensitive' && caseVariant) {
    const outcome: CodeBindingOutcome = deps.twoPhaseShadow.finish(lookup, true, { code, system, valueSetUrl }) ? 'valid' : 'invalid';
    return recordExpansionOutcome(outcome, expansionWasCached);
  }
  logRequiredBindingMiss(bindingStrength, system, code, valueSetUrl);
  return resolveExpansionMiss({
    deps, code, system, valueSetUrl, bindingStrength, fhirVersion, codeSystemVersion,
    expandedCodes, casePolicy, caseVariant, lookup, snapshotSha256, expansionWasCached, recordExpansionOutcome,
  });
}

async function resolveExpansionMiss(params: {
  deps: CodeBindingResolutionDeps;
  code: string;
  system: string | undefined;
  valueSetUrl: string;
  bindingStrength: BindingStrength;
  fhirVersion?: FhirVersion;
  codeSystemVersion?: string;
  expandedCodes: Set<string>;
  casePolicy: 'sensitive' | 'insensitive' | 'unknown' | undefined;
  caseVariant: boolean;
  lookup: Awaited<ReturnType<CodeBindingResolutionDeps['twoPhaseShadow']['lookup']>>;
  snapshotSha256: string | undefined;
  expansionWasCached: boolean;
  recordExpansionOutcome: (outcome: CodeBindingOutcome, cacheHit?: boolean) => Promise<CodeBindingOutcome>;
}): Promise<CodeBindingOutcome> {
  const {
    deps, code, system, valueSetUrl, bindingStrength, fhirVersion, codeSystemVersion,
    expandedCodes, casePolicy, caseVariant, lookup, snapshotSha256, expansionWasCached, recordExpansionOutcome,
  } = params;
  const filteredIncludes = await deps.packageLoader.getIncludeConceptFilters(valueSetUrl, fhirVersion);
  const unenumerableIncludes = await deps.packageLoader.getUnenumerableSystemIncludes(valueSetUrl, fhirVersion);
  const unverifiableReason = (casePolicy === 'unknown' && caseVariant ? 'incomplete-expansion' : undefined) ?? classifyUnverifiableComposeReason(
    system, code, filteredIncludes, unenumerableIncludes,
  ) ?? (await deps.packageLoader.hasIncompleteExpansion(valueSetUrl, fhirVersion) ? 'incomplete-expansion' : undefined);
  const override = deps.resolveServerForSystem(system, fhirVersion, codeSystemVersion);
  const editionRouteMissing = isSnomedEditionRouteMissing(system, codeSystemVersion, override);
  const hasServer = !editionRouteMissing && deps.hasTerminologyServer(override, fhirVersion);
  const canDelegate = canDelegateCodeValidation(deps.resolutionConfig);
  const shouldDelegate = canDelegate && (
    expandedCodes.size === 0
    || filteredIncludes.length > 0
    || unverifiableReason === 'unenumerable-system-include'
    || unverifiableReason === 'incomplete-expansion'
    || bindingStrength !== 'required'
  );
  const attempts: TerminologyServerAttempt[] = [];
  if (hasServer && shouldDelegate) {
    recordTerminologyDelegation(deps.terminologyDiagnostics.delegatedBindings, 'server-validate-code');
    const serverResult = await runServerValidation(
      deps, code, system, valueSetUrl, bindingStrength, override, fhirVersion, codeSystemVersion, attempts,
    );
    if (serverResult.outcome === 'valid' || serverResult.outcome === 'invalid') {
      const finalOutcome: CodeBindingOutcome = deps.twoPhaseShadow.finish(
        lookup, serverResult.outcome === 'valid', { code, system, valueSetUrl },
      ) ? 'valid' : 'invalid';
      deps.recordBindingEvidence?.(buildRemoteBindingEvidence({
        result: { ...serverResult, outcome: finalOutcome },
        valueSetUrl,
        system,
        requestedCodeSystemVersion: codeSystemVersion,
        snapshotSha256,
      }));
      return finalOutcome;
    }
  }

  if (await composeExcludesSystem(deps.packageLoader, valueSetUrl, system, fhirVersion)) {
    const outcome: CodeBindingOutcome = deps.twoPhaseShadow.finish(lookup, false, { code, system, valueSetUrl }) ? 'valid' : 'invalid';
    return recordExpansionOutcome(outcome, expansionWasCached);
  }

  const requiredMissUnprovable = bindingStrength === 'required'
    && isLocallyUnprovableMissReason(unverifiableReason);
  const unverifiedContext: UnverifiedContext = {
    localExpansion: expandedCodes.size === 0 ? 'none' : 'incomplete',
    attempts,
    hasServer,
    canDelegate,
  };
  if (unverifiableReason && (bindingStrength !== 'required' || requiredMissUnprovable)) {
    deps.twoPhaseShadow.finish(lookup, true, { code, system, valueSetUrl });
    return noteUnverified(deps, unverifiableReason, unverifiedContext, { valueSetUrl, system });
  }
  if (expandedCodes.size === 0) {
    deps.twoPhaseShadow.finish(lookup, true, { code, system, valueSetUrl });
    return noteUnverified(deps, 'empty-expansion', unverifiedContext, { valueSetUrl, system });
  }
  const outcome: CodeBindingOutcome = deps.twoPhaseShadow.finish(lookup, false, { code, system, valueSetUrl }) ? 'valid' : 'invalid';
  return recordExpansionOutcome(outcome, expansionWasCached);
}

async function resolveImplicitBindingSystem(
  deps: CodeBindingResolutionDeps, system: string | undefined, valueSetUrl: string, fhirVersion?: FhirVersion,
): Promise<string | undefined> {
  if (system || !deps.resolutionConfig.defaultCodeSystemVersions) return system;
  const systems = await deps.packageLoader.getComposeSystems(valueSetUrl, fhirVersion);
  return systems?.length === 1 && resolveCodeSystemVersion(deps.resolutionConfig, systems[0]) !== undefined
    ? systems[0] : system;
}

/** Systems outside the compose cannot be members, even without a local expansion. */
async function composeExcludesSystem(
  packageLoader: ValueSetPackageLoader,
  valueSetUrl: string,
  system: string | undefined,
  fhirVersion?: FhirVersion,
): Promise<boolean> {
  if (!system) return false;
  const composeSystems = await packageLoader.getComposeSystems(valueSetUrl, fhirVersion);
  return composeSystems !== null
    && !composeSystems.some(composeSystem => codeSystemCanonicalsEquivalent(composeSystem, system));
}

function logRequiredBindingMiss(
  bindingStrength: BindingStrength,
  system: string | undefined,
  code: string,
  valueSetUrl: string,
): void {
  if (bindingStrength !== 'required' || !system) return;
  logger.debug(
    '[ValueSetValidator] Required binding code not in expansion',
    terminologyTargetMetadata(system, code, valueSetUrl),
  );
}
