import type { ValidationIssue } from '@records-fhir/validation-types';
import { BoundedLruCache, CollectableDefinitionCache } from '../cache/bounded-lru-cache.js';
import { createValidationIssue } from '../issues/index.js';
import { logger } from '../logger.js';
import { canonicalPinCacheKey } from '../package/canonical-pin-context.js';
import { captureValidationDependencyCacheHit } from '../validation-dependency-snapshot.js';
import type { ValueSetExpansionProvenance } from './code-system-validation-evidence.js';
import { TerminologySourceContexts } from './terminology-operation-cache.js';
import type { FhirVersion } from './terminology-server-capabilities-probe.js';
import { parseDefinitionCacheKey, type CodeSystem, type ValueSet } from './valueset-types.js';

type ResourceType = 'ValueSet' | 'CodeSystem';
interface Registration { resource: ValueSet | CodeSystem; version?: string; }

/** Explicit administration registers definitions for one runtime and FHIR family. */
export class RegisteredTerminologyResources {
  private readonly resources: BoundedLruCache<string, Registration>;
  private readonly selections: BoundedLruCache<string, string>;

  constructor(capacity: number) {
    this.resources = new BoundedLruCache(capacity);
    this.selections = new BoundedLruCache(capacity);
  }

  register(type: ResourceType, canonical: string, version: string | undefined,
    fhirVersion: FhirVersion, resource: ValueSet | CodeSystem): void {
    const selection = canonicalPinCacheKey(JSON.stringify([type, canonical, fhirVersion]));
    const identity = canonicalPinCacheKey(JSON.stringify([type, canonical, fhirVersion, version ?? null]));
    this.resources.set(identity, { resource, version });
    this.selections.set(selection, identity);
  }

  get(type: ResourceType, key: string, fhirVersion: FhirVersion | undefined): ValueSet | CodeSystem | undefined {
    if (this.resources.size === 0) return undefined;
    const selection = parseDefinitionCacheKey(key);
    const [legacyCanonical, suffix] = key.split('|');
    const canonical = selection?.canonical ?? legacyCanonical;
    const keyFhir = suffix === 'R4' || suffix === 'fhir4' ? 'R4'
      : suffix === 'R5' || suffix === 'fhir5' ? 'R5'
        : suffix === 'R6' || suffix === 'fhir6' ? 'R6' : undefined;
    const release = selection?.fhirVersion ?? fhirVersion ?? keyFhir;
    if (!release || (!selection && keyFhir && keyFhir !== release)) return undefined;
    const version = selection ? selection.requestedVersion : keyFhir ? undefined : suffix;
    const identity = version
      ? canonicalPinCacheKey(JSON.stringify([type, canonical, release, version]))
      : this.selections.get(canonicalPinCacheKey(JSON.stringify([type, canonical, release])));
    return identity ? this.resources.get(identity)?.resource : undefined;
  }

  getStats(): { valueSets: number; codeSystems: number } {
    let valueSets = 0, codeSystems = 0;
    for (const identity of [...this.resources.keys()]) {
      const resource = this.resources.get(identity)?.resource;
      if (resource?.resourceType === 'ValueSet') valueSets++;
      else if (resource?.resourceType === 'CodeSystem') codeSystems++;
    }
    return { valueSets, codeSystems };
  }

  clear(): void { this.resources.clear(); this.selections.clear(); }
}

// ============================================================================
// Cache Types
// ============================================================================

export interface ServerExpansionEntry {
    codes: Set<string>;
    timestamp: number;
    provenance?: ValueSetExpansionProvenance;
}

// ============================================================================
// ValueSet Cache
// ============================================================================

export class ValueSetCache {
    readonly sourceContexts = new TerminologySourceContexts();
    private expansionKey: ((url: string) => string) | undefined;

    setExpansionKeyResolver(resolve: (url: string) => string): void { this.expansionKey = resolve; }

    getExpandedCodesForMembership(url: string): Set<string> | undefined {
        const scoped = this.getExpandedCodes(this.expansionKey ? this.expansionKey(url) : url);
        return scoped ?? (this.sourceContexts.permitsPlainCache() ? this.getExpandedCodes(url) : undefined);
    }

    contextKey(key: string): string { return canonicalPinCacheKey(this.sourceContexts.key(key)); }
    private readonly registeredResources: RegisteredTerminologyResources;

    registerResource(type: 'ValueSet' | 'CodeSystem', url: string, version: string | undefined,
        fhirVersion: FhirVersion, resource: ValueSet | CodeSystem): void {
        this.registeredResources.register(type, url, version, fhirVersion, resource);
        this.sourceContexts.advanceResolutionRevision();
    }

    private registered(type: 'ValueSet' | 'CodeSystem', key: string): ValueSet | CodeSystem | undefined {
        return this.registeredResources.get(type, key, this.sourceContexts.context()?.fhirVersion);
    }

    private read<T>(cache: Pick<BoundedLruCache<string, T>, 'get'>, key: string, domain: string): T | undefined {
        const scopedKey = this.contextKey(key);
        return captureValidationDependencyCacheHit(domain, scopedKey, () => {
            const scoped = cache.get(scopedKey);
            return scoped === undefined && this.sourceContexts.permitsPlainCache()
                ? cache.get(canonicalPinCacheKey(this.plainKey(key))) : scoped;
        });
    }

    private has<T>(cache: Pick<BoundedLruCache<string, T>, 'has'>, key: string): boolean {
        return cache.has(this.contextKey(key)) || (this.sourceContexts.permitsPlainCache()
            && cache.has(canonicalPinCacheKey(this.plainKey(key))));
    }

    private plainKey(key: string): string {
        const selection = parseDefinitionCacheKey(key);
        if (!selection) return key;
        const suffix = selection.requestedVersion ?? selection.fhirVersion;
        return suffix ? `${selection.canonical}|${suffix}` : selection.canonical;
    }

    private valueSetCache: BoundedLruCache<string, Set<string>>;
    private expansionProvenanceCache: BoundedLruCache<string, ValueSetExpansionProvenance>;
    private codeSystemCache: CollectableDefinitionCache<CodeSystem>;
    private valueSetFileCache: CollectableDefinitionCache<ValueSet>;
    private codeSystemFileCache: CollectableDefinitionCache<CodeSystem>;
    private serverExpansionCache: BoundedLruCache<string, ServerExpansionEntry>;

    constructor(maxEntriesPerDomain: number = 5_000) {
        this.registeredResources = new RegisteredTerminologyResources(maxEntriesPerDomain);
        this.valueSetCache = new BoundedLruCache(maxEntriesPerDomain);
        this.expansionProvenanceCache = new BoundedLruCache(maxEntriesPerDomain);
        this.codeSystemCache = new CollectableDefinitionCache(maxEntriesPerDomain);
        this.valueSetFileCache = new CollectableDefinitionCache(maxEntriesPerDomain);
        this.codeSystemFileCache = new CollectableDefinitionCache(maxEntriesPerDomain);
        this.serverExpansionCache = new BoundedLruCache(maxEntriesPerDomain);
    }

    // -------------------------------------------------------------------------
    // ValueSet Code Cache (expanded codes)
    // -------------------------------------------------------------------------

    hasExpandedCodes(valueSetUrl: string): boolean {
        return this.has(this.valueSetCache, valueSetUrl);
    }

    getExpandedCodes(valueSetUrl: string): Set<string> | undefined {
        return this.read(this.valueSetCache, valueSetUrl, 'expanded-codes');
    }

    setExpandedCodes(valueSetUrl: string, codes: Set<string>, provenance?: ValueSetExpansionProvenance): void {
        valueSetUrl = this.contextKey(valueSetUrl);
        this.valueSetCache.set(valueSetUrl, codes);
        if (provenance) this.expansionProvenanceCache.set(valueSetUrl, provenance);
        else this.expansionProvenanceCache.delete(valueSetUrl);
    }

    getExpansionProvenance(valueSetUrl: string): ValueSetExpansionProvenance | undefined {
        return this.read(this.expansionProvenanceCache, valueSetUrl, 'expanded-codes-provenance');
    }

    // -------------------------------------------------------------------------
    // ValueSet File Cache (raw ValueSet resources)
    // -------------------------------------------------------------------------

    hasValueSetFile(url: string): boolean {
        if (this.registered('ValueSet', url)) return true;
        return this.has(this.valueSetFileCache, url);
    }

    getValueSetFile(url: string): ValueSet | null | undefined {
        const registered = this.registered('ValueSet', url) as ValueSet | undefined;
        if (registered) return captureValidationDependencyCacheHit('valueset-file', this.contextKey(url), () => registered);
        return this.read(this.valueSetFileCache, url, 'valueset-file');
    }

    setValueSetFile(url: string, valueSet: ValueSet | null): void {
        url = this.contextKey(url);
        this.valueSetFileCache.set(url, valueSet, this.collectable(valueSet));
    }

    // -------------------------------------------------------------------------
    // CodeSystem Cache
    // -------------------------------------------------------------------------

    hasCodeSystem(systemUrl: string): boolean {
        if (this.registered('CodeSystem', systemUrl)) return true;
        return this.has(this.codeSystemCache, systemUrl);
    }

    getCodeSystem(systemUrl: string): CodeSystem | undefined {
        const registered = this.registered('CodeSystem', systemUrl) as CodeSystem | undefined;
        if (registered) return captureValidationDependencyCacheHit('codesystem', this.contextKey(systemUrl), () => registered);
        return this.read(this.codeSystemCache, systemUrl, 'codesystem') ?? undefined;
    }

    setCodeSystem(systemUrl: string, codeSystem: CodeSystem): void {
        systemUrl = this.contextKey(systemUrl);
        this.codeSystemCache.set(systemUrl, codeSystem, this.collectable(codeSystem));
    }

    hasCodeSystemFile(url: string): boolean {
        if (this.registered('CodeSystem', url)) return true;
        return this.has(this.codeSystemFileCache, url);
    }

    getCodeSystemFile(url: string): CodeSystem | null | undefined {
        const registered = this.registered('CodeSystem', url) as CodeSystem | undefined;
        if (registered) return captureValidationDependencyCacheHit('codesystem-file', this.contextKey(url), () => registered);
        return this.read(this.codeSystemFileCache, url, 'codesystem-file');
    }

    setCodeSystemFile(url: string, codeSystem: CodeSystem | null): void {
        url = this.contextKey(url);
        this.codeSystemFileCache.set(url, codeSystem, this.collectable(codeSystem));
    }

    private collectable(resource: ValueSet | CodeSystem | null): boolean {
        // Only a closed immutable source can safely reload an evicted definition with identical content.
        return resource !== null && Object.isFrozen(resource)
            && !!this.sourceContexts.context()?.terminologySnapshotSha256;
    }

    // -------------------------------------------------------------------------
    // Server Expansion Cache (TTL-based)
    // -------------------------------------------------------------------------

    getServerExpansion(cacheKey: string, ttlSeconds: number): Set<string> | null {
        cacheKey = this.contextKey(cacheKey);
        const cached = this.serverExpansionCache.get(cacheKey);
        if (cached && (Date.now() - cached.timestamp) < ttlSeconds * 1000) {
            return cached.codes;
        }
        if (cached) this.serverExpansionCache.delete(cacheKey);
        return null;
    }

    getServerExpansionProvenance(cacheKey: string, ttlSeconds: number): ValueSetExpansionProvenance | undefined {
        cacheKey = this.contextKey(cacheKey);
        const cached = this.serverExpansionCache.get(cacheKey);
        if (cached && (Date.now() - cached.timestamp) < ttlSeconds * 1000) {
            return cached.provenance;
        }
        return undefined;
    }

    setServerExpansion(cacheKey: string, codes: Set<string>, provenance?: ValueSetExpansionProvenance): void {
        cacheKey = this.contextKey(cacheKey);
        this.serverExpansionCache.set(cacheKey, {
            codes,
            timestamp: Date.now(),
            ...(provenance ? { provenance } : {}),
        });
    }

    // -------------------------------------------------------------------------
    // Cache Management
    // -------------------------------------------------------------------------

    /**
     * Drop recorded misses and empty expansions. Positive entries stay valid
     * when a further store becomes reachable; misses do not, because that
     * store may answer them.
     */
    clearNegativeEntries(): void {
        for (const key of [...this.valueSetFileCache.keys()]) {
            if (this.valueSetFileCache.get(key) === null) this.valueSetFileCache.delete(key);
        }
        for (const key of [...this.codeSystemFileCache.keys()]) {
            if (this.codeSystemFileCache.get(key) === null) this.codeSystemFileCache.delete(key);
        }
        for (const key of [...this.valueSetCache.keys()]) {
            if (this.valueSetCache.get(key)?.size === 0) {
                this.valueSetCache.delete(key);
                this.expansionProvenanceCache.delete(key);
            }
        }
    }

    clear(): void {
        this.sourceContexts.advanceResolutionRevision();
        this.registeredResources.clear();
        this.valueSetCache.clear();
        this.expansionProvenanceCache.clear();
        this.codeSystemCache.clear();
        this.valueSetFileCache.clear();
        this.codeSystemFileCache.clear();
        this.serverExpansionCache.clear();
        logger.debug('[ValueSetCache] All caches cleared');
    }

    getStats(): {
        valueSetCount: number;
        codeSystemCount: number;
        fileCount: number;
        serverExpansionCount: number;
    } {
        const registered = this.registeredResources.getStats();
        return {
            valueSetCount: this.valueSetCache.size,
            codeSystemCount: this.codeSystemCache.size + registered.codeSystems,
            fileCount: this.valueSetFileCache.size + this.codeSystemFileCache.size + registered.valueSets + registered.codeSystems,
            serverExpansionCount: this.serverExpansionCache.size,
        };
    }
}

const ITEM_CONTROL_EXT_URL = 'http://hl7.org/fhir/StructureDefinition/questionnaire-itemControl';
const ITEM_CONTROL_VALUESET_URL = 'http://hl7.org/fhir/ValueSet/questionnaire-item-control';
const ITEM_CONTROL_SYSTEM_URL = 'http://hl7.org/fhir/questionnaire-item-control';

const MISSING_SYSTEM_MESSAGE =
  'Coding has no system. A code with no system has no defined meaning, ' +
  'and it cannot be validated. A system should be provided';

/** Standard FHIR R4/R4B/R5 Questionnaire Item UI Control Codes. */
const STANDARD_ITEM_CONTROL_CODES: ReadonlySet<string> = new Set([
  'group', 'list', 'table', 'htable', 'gtable', 'atable', 'grid',
  'header', 'footer', 'page', 'tab-container',
  'text', 'display', 'inline', 'prompt', 'unit', 'lower', 'upper', 'flyover', 'help', 'legal',
  'question', 'autocomplete', 'drop-down', 'check-box', 'lookup', 'radio-button', 'slider', 'spinner', 'text-box',
]);

/**
 * Validate that every Coding answer in a QuestionnaireResponse carries a
 * system when a code is asserted, including items whose linkId was not found
 * in the Questionnaire or when no Questionnaire is resolved.
 */
export function validateQuestionnaireResponseCodingSystems(
  items: unknown[],
  basePath: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  walkResponseItems(items, basePath, issues);
  return issues;
}

function walkResponseItems(
  items: unknown[],
  basePath: string,
  issues: ValidationIssue[],
): void {
  const stack: Array<{ items: unknown[]; basePath: string }> = [{ items, basePath }];
  const visited = new WeakSet<object>();

  while (stack.length > 0) {
    const frame = stack.pop()!;
    const childFrames: Array<{ items: unknown[]; basePath: string }> = [];

    for (let i = 0; i < frame.items.length; i++) {
      const item = asRecord(frame.items[i]);
      if (!item || visited.has(item)) continue;
      visited.add(item);
      const itemPath = `${frame.basePath}[${i}]`;

      if (Array.isArray(item.answer)) {
        for (let j = 0; j < item.answer.length; j++) {
          const answer = asRecord(item.answer[j]);
          if (!answer || visited.has(answer)) continue;
          visited.add(answer);
          const answerPath = `${itemPath}.answer[${j}]`;
          const coding = asRecord(answer.valueCoding);
          if (coding && hasCodeWithoutSystem(coding)) {
            issues.push(createMissingSystemIssue(
              `${answerPath}.valueCoding`,
              'QuestionnaireResponse',
              coding,
            ));
          }
          if (Array.isArray(answer.item)) {
            childFrames.push({ items: answer.item, basePath: `${answerPath}.item` });
          }
        }
      }

      if (Array.isArray(item.item)) {
        childFrames.push({ items: item.item, basePath: `${itemPath}.item` });
      }
    }

    for (let k = childFrames.length - 1; k >= 0; k--) {
      stack.push(childFrames[k]);
    }
  }
}

/**
 * Validate Questionnaire item Codings (`item.code`, `item.answerOption.valueCoding`,
 * `item.extension` CodeableConcept/Coding) and the `questionnaire-itemControl`
 * extensible ValueSet binding.
 */
export function validateQuestionnaireItemCodingsAndControls(
  items: unknown[],
  basePath: string,
  cache: ValueSetCache,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  walkQuestionnaireItems(items, basePath, cache, issues);
  return issues;
}

function walkQuestionnaireItems(
  items: unknown[],
  basePath: string,
  cache: ValueSetCache,
  issues: ValidationIssue[],
): void {
  const stack: Array<{ items: unknown[]; basePath: string }> = [{ items, basePath }];
  const visited = new WeakSet<object>();

  while (stack.length > 0) {
    const frame = stack.pop()!;
    const childFrames: Array<{ items: unknown[]; basePath: string }> = [];

    for (let i = 0; i < frame.items.length; i++) {
      const item = asRecord(frame.items[i]);
      if (!item || visited.has(item)) continue;
      visited.add(item);
      const itemPath = `${frame.basePath}[${i}]`;

      if (Array.isArray(item.extension)) {
        validateItemExtensions(item.extension, `${itemPath}.extension`, cache, issues);
      }

      if (Array.isArray(item.code)) {
        for (let j = 0; j < item.code.length; j++) {
          const coding = asRecord(item.code[j]);
          if (coding && hasCodeWithoutSystem(coding)) {
            issues.push(createMissingSystemIssue(`${itemPath}.code[${j}]`, 'Questionnaire', coding));
          }
        }
      }

      if (Array.isArray(item.answerOption)) {
        for (let j = 0; j < item.answerOption.length; j++) {
          const option = asRecord(item.answerOption[j]);
          const coding = asRecord(option?.valueCoding);
          if (coding && hasCodeWithoutSystem(coding)) {
            issues.push(createMissingSystemIssue(
              `${itemPath}.answerOption[${j}].valueCoding`,
              'Questionnaire',
              coding,
            ));
          }
        }
      }

      if (Array.isArray(item.enableWhen)) {
        for (let j = 0; j < item.enableWhen.length; j++) {
          const condition = asRecord(item.enableWhen[j]);
          const coding = asRecord(condition?.answerCoding);
          if (coding && hasCodeWithoutSystem(coding)) {
            issues.push(createMissingSystemIssue(
              `${itemPath}.enableWhen[${j}].answerCoding`,
              'Questionnaire',
              coding,
            ));
          }
        }
      }

      if (Array.isArray(item.item)) {
        childFrames.push({ items: item.item, basePath: `${itemPath}.item` });
      }
    }

    for (let k = childFrames.length - 1; k >= 0; k--) {
      stack.push(childFrames[k]);
    }
  }
}

function validateItemExtensions(
  extensions: unknown[],
  basePath: string,
  cache: ValueSetCache,
  issues: ValidationIssue[],
): void {
  for (let i = 0; i < extensions.length; i++) {
    const ext = asRecord(extensions[i]);
    if (!ext) continue;
    const extPath = `${basePath}[${i}]`;

    const cc = asRecord(ext.valueCodeableConcept);
    if (cc && Array.isArray(cc.coding)) {
      for (let j = 0; j < cc.coding.length; j++) {
        const coding = asRecord(cc.coding[j]);
        if (coding && hasCodeWithoutSystem(coding)) {
          issues.push(createMissingSystemIssue(
            `${extPath}.valueCodeableConcept.coding[${j}]`,
            'Questionnaire',
            coding,
          ));
        }
      }
      if (ext.url === ITEM_CONTROL_EXT_URL) {
        validateItemControlCodeableConcept(cc.coding, `${extPath}.valueCodeableConcept`, cache, issues);
      }
    }

    const coding = asRecord(ext.valueCoding);
    if (coding && hasCodeWithoutSystem(coding)) {
      issues.push(createMissingSystemIssue(`${extPath}.valueCoding`, 'Questionnaire', coding));
    }
  }
}

function validateItemControlCodeableConcept(
  codings: unknown[],
  valuePath: string,
  cache: ValueSetCache,
  issues: ValidationIssue[],
): void {
  const validCodings = codings
    .map(asRecord)
    .filter((c): c is Record<string, unknown> => Boolean(c && typeof c.code === 'string' && c.code.length > 0));
  if (validCodings.length === 0) return;

  const expanded = cache.getExpandedCodesForMembership(ITEM_CONTROL_VALUESET_URL);
  const matched = validCodings.some(coding => isValidItemControlCoding(coding, expanded));
  if (matched) return;

  const first = validCodings[0];
  const hasSystem = typeof first.system === 'string' && first.system.trim().length > 0;
  const codeSummary = validCodings
    .map(c => `${typeof c.system === 'string' && c.system.length > 0 ? c.system : 'null'}#${String(c.code)}`)
    .join(', ');

  issues.push(createValidationIssue({
    code: 'terminology-binding-extensible',
    path: valuePath,
    resourceType: 'Questionnaire',
    aspectOverride: 'terminology',
    severityOverride: 'warning',
    customMessage:
      "None of the codings provided are in the value set 'Questionnaire Item UI Control Codes Value Set' " +
      `(${ITEM_CONTROL_VALUESET_URL}), and a coding SHALL come from this value set unless it has no suitable code ` +
      `(codes = ${codeSummary})`,
    details: {
      code: String(first.code),
      ...(hasSystem ? { system: String(first.system) } : {}),
      valueSet: ITEM_CONTROL_VALUESET_URL,
      strength: 'extensible',
      fieldPath: valuePath,
    },
  }));
}

function isValidItemControlCoding(
  coding: Record<string, unknown>,
  expanded: ReadonlySet<string> | undefined,
): boolean {
  const code = typeof coding.code === 'string' ? coding.code : '';
  const system = typeof coding.system === 'string' ? coding.system : '';
  if (!code || !system) return false;

  if (expanded && expanded.size > 0) {
    return expanded.has(`${system}|${code}`);
  }
  return system === ITEM_CONTROL_SYSTEM_URL && STANDARD_ITEM_CONTROL_CODES.has(code);
}

function hasCodeWithoutSystem(coding: Record<string, unknown>): boolean {
  return typeof coding.code === 'string'
    && coding.code.length > 0
    && (typeof coding.system !== 'string' || coding.system.trim().length === 0);
}

function createMissingSystemIssue(
  path: string,
  resourceType: 'Questionnaire' | 'QuestionnaireResponse',
  coding: Record<string, unknown>,
): ValidationIssue {
  return createValidationIssue({
    code: 'terminology-coding-missing-system',
    path,
    resourceType,
    aspectOverride: 'terminology',
    severityOverride: 'warning',
    customMessage: MISSING_SYSTEM_MESSAGE,
    details: {
      code: String(coding.code),
      fieldPath: path,
      ...(typeof coding.display === 'string' ? { display: coding.display } : {}),
    },
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
