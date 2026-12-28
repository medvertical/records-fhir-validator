import { dedupeTerminologyBindingEvidence, type TerminologyBindingEvidence, type ValidationIssue } from '@records-fhir/validation-types';
import { isDeepCodingPath, isMetadataCodingPath, validateCodingHygiene } from './terminology-binding-dependency-pins.js';
import { TerminologySlicePlanCache, UCUM_BEARING_TYPES } from './terminology-binding-selection.js';
import { CodeSystemReferenceLookupCache, validateCodeSystemReference, validateLocalCodeSystemCoding } from './terminology-code-system-reference-rules.js';
import { appendTerminologyFailure, getElementTypeCodes, isKnownCodeSystemConcept, isUsableElementDefinition, validateKnownLoincDisplays } from './terminology-code-system-result-issues.js';
import { validateTerminologyElement, wrapTerminologyPortForAudit } from './terminology-element-validator.js';
import { clearCorePackageConceptMapCache, createResourceDisplayReconciler, createTerminologyEvidencePort, metaCodingSystemIssues, relativeCodingSystemIssue, validateCodeableConceptTranslations, type TerminologyDisplayReconciler, type TerminologyLocalCodeSystemValidationPort, type TerminologyValidationPort } from './terminology-translation-rules.js';
import type { SupportingResourceRegistry } from '../implementation-guide-conformance.js';
import { ContentReferenceElementsCache, expandContentReferenceElements, instanceElementPaths, loadContentReferenceSources, type ContentReferenceSources, type ElementDefinition, type StructureDefinition } from '../structure-definition-types.js';
import { createValidationIssue } from '../../issues/index.js';
import type { ProfileSourceContext } from '../../persistence/index.js';
import { withTerminologyBindingEvidenceCollector } from '../../validators/code-system-validation-evidence.js';
import { extractReservedCodePatterns, resolveBaseCodeSystem } from '../../validators/codesystem-supplement-rules.js';
import { filterStructureContainedDisplayIssues } from '../../validators/terminology-api-cache.js';
import { resolveCodeSystemVersion } from '../../validators/terminology-api-client-runtime.js';
import { elapsedAuditMs, getActiveTerminologyAuditLog, isTerminologyAuditLogActive, nowAuditMs, recordTerminologyAuditEntry, runAuditedOrderedParallel, runWithTerminologyAuditPathScope, type TerminologyAuditLogOptions, type TerminologyAuditLogSnapshot, type TerminologyAuditPathScope } from '../../validators/terminology-audit-log.js';
import { validateTerminologyKnowledge } from '../../validators/terminology-knowledge/terminology-knowledge-validator.js';
import { getDefaultUcumCodeValidator, UCUM_SYSTEM_URL, type UcumCodeValidator } from '../../validators/ucum-validator.js';
import { ValueSetCache } from '../../validators/valueset-cache.js';

/**
 * The reference validator checks a Quantity's system and code as it checks a
 * Coding, without its unit as display. A Coding never carries a value, unit
 * or comparator, so those tell the two apart wherever the Quantity sits.
 * UCUM has its own rules.
 */
function quantityCoding(value: Record<string, unknown>): Record<string, unknown> | null {
  if (typeof value.system !== 'string' || typeof value.code !== 'string') return null;
  if (value.system === 'http://unitsofmeasure.org') return null;
  const isQuantity = typeof value.value === 'number' || typeof value.unit === 'string' || 'comparator' in value;
  return isQuantity ? { system: value.system, code: value.code } : null;
}

/**
 * Validate Coding instances below complex datatypes (for example
 * Identifier.type.coding). Core resource snapshots often stop at the
 * datatype boundary, so the StructureDefinition-driven terminology pass
 * cannot see these children.
 */
export async function validateDeepLocalCodings(
  resource: unknown,
  existingIssues: ValidationIssue[],
  valuesetValidator: TerminologyLocalCodeSystemValidationPort,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sourceContext?: ProfileSourceContext,
  ucumVersion?: string,
  valueSetCache: ValueSetCache = new ValueSetCache(),
  lookupCache: CodeSystemReferenceLookupCache = new CodeSystemReferenceLookupCache(),
  auditedCodeSystemKeys?: ReadonlySet<string>,
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  const seen = new Set(existingIssues.map((issue) => `${issue.code}|${issue.path}`));
  const canonicalMismatchPaths = new Set(
    existingIssues
      .filter((issue) => issue.code === 'terminology-code-system-canonical-mismatch' && typeof issue.path === 'string')
      .map((issue) => issue.path),
  );
  const root = resourceTypeOf(resource);
  const visited = new WeakSet<object>();

  const visit = async (value: unknown, path: string, rootOwned: boolean, displayLanguage?: string): Promise<void> => {
    if (value === null || typeof value !== 'object') return;
    if (visited.has(value)) return;
    visited.add(value);

    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        await visit(value[index], `${path}[${index}]`, rootOwned, displayLanguage);
      }
      return;
    }
    if (!isRecord(value)) return;
    // Embedded resources have their own profile/source scope even with the same language.
    const ownsEvidence = rootOwned && (value === resource || typeof value.resourceType !== 'string');
    if (typeof value.resourceType === 'string') {
      displayLanguage = typeof value.language === 'string' && value.language ? value.language : undefined;
    }

    // Codings below nested items and datatypes escape the definition-driven
    // pass; their system syntax is checked here.
    const systemIssues = isMetadataCodingPath(path)
      ? await metaCodingSystemIssues(value, path, fhirVersion, valuesetValidator.getDefinitionLookup?.())
      : isDeepCodingPath(path) ? [relativeCodingSystemIssue(value, path)].filter(issue => issue !== null) : [];
    for (const issue of systemIssues) {
      if (issue.code === 'terminology-codesystem-undefined' && canonicalMismatchPaths.has(issue.path)) continue;
      const key = `${issue.code}|${issue.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      issues.push({ ...issue, resourceType: root });
    }
    const coding = isDeepCodingPath(path) ? value : quantityCoding(value);
    if (coding) {
      const activeLog = getActiveTerminologyAuditLog();
      const alreadyAuditedAtPath = Boolean(
        activeLog
        && typeof coding.system === 'string'
        && typeof coding.code === 'string'
        && (auditedCodeSystemKeys?.has(`${path}|${coding.system}|${coding.code}`)
          || activeLog.entries.some(entry =>
            !entry.valueSet
            && entry.path === path
            && entry.system === coding.system
            && entry.code === coding.code)),
      );
      const deepStartMs = activeLog && !alreadyAuditedAtPath ? nowAuditMs() : 0;
      const deepScope: TerminologyAuditPathScope | undefined = activeLog
        ? { basePath: path, isArray: false, nextIndex: 0, recordedCount: 0, suppressCodeSystemWrapper: alreadyAuditedAtPath }
        : undefined;
      let localIssues = deepScope
        ? await runWithTerminologyAuditPathScope(deepScope, () =>
            validateLocalCodeSystemCoding(coding, path, valuesetValidator, fhirVersion, sourceContext,
              { displayLanguage, rootOwned: ownsEvidence, ucumVersion, delegateMissing: true }),
          )
        : await validateLocalCodeSystemCoding(coding, path, valuesetValidator, fhirVersion, sourceContext,
            { displayLanguage, rootOwned: ownsEvidence, ucumVersion, delegateMissing: true });
      if (deepScope && !alreadyAuditedAtPath && (deepScope.recordedCount ?? 0) === 0
        && typeof coding.system === 'string' && typeof coding.code === 'string' && !/\/ValueSet\//i.test(coding.system)) {
        const unverified = localIssues.find(issue => issue.code === 'terminology-codesystem-unverified' || issue.code === 'terminology-codesystem-unresolvable');
        const displayMismatch = localIssues.find(issue => issue.code === 'terminology-display-mismatch');
        const invalid = localIssues.find(issue => issue.code === 'terminology-code-invalid' || issue.code === 'terminology-codesystem-undefined');
        const builtInLocal = coding.system === 'http://unitsofmeasure.org' || coding.system === 'urn:ietf:rfc:3986';
        recordTerminologyAuditEntry({
          path,
          system: coding.system,
          ...(typeof coding.version === 'string' && coding.version ? { version: coding.version } : {}),
          code: coding.code,
          ...(typeof coding.display === 'string' ? { display: coding.display } : {}),
          source: builtInLocal ? 'local-codesystem' : unverified ? 'unverified' : 'cache',
          outcome: displayMismatch ? 'display-mismatch' : invalid ? 'invalid' : unverified ? 'unverified' : 'valid',
          durationMs: elapsedAuditMs(deepStartMs),
          ...(displayMismatch?.message || invalid?.message || unverified?.message
            ? { message: displayMismatch?.message ?? invalid?.message ?? unverified?.message }
            : {}),
        });
      }
      const definitionLookup = valuesetValidator.getDefinitionLookup?.();
      if (
        definitionLookup
        && isDeepCodingPath(path)
        && /\.extension\[\d+\]\./.test(path)
        && localIssues.some((issue) => issue.code === 'terminology-codesystem-unverified')
        && !isKnownCodeSystemConcept(value.system, value.code)
        && typeof value.system === 'string'
        && typeof value.code === 'string'
      ) {
        const refIssues = await validateCodeSystemReference(
          coding,
          path,
          0,
          false,
          'not-found',
          fhirVersion,
          sourceContext,
          valueSetCache,
          lookupCache,
          definitionLookup,
        );
        localIssues = [
          ...localIssues,
          ...refIssues.filter((issue) => issue.code === 'terminology-codesystem-unresolvable'),
        ];
      }
      if (isKnownCodeSystemConcept(value.system, value.code)) {
        localIssues = localIssues.filter((issue) => issue.code !== 'terminology-codesystem-unresolvable');
      }
      for (const issue of localIssues) {
        if (issue.code === 'terminology-codesystem-undefined' && canonicalMismatchPaths.has(issue.path)) continue;
        const key = `${issue.code}|${issue.path}`;
        if (seen.has(key)) continue;
        seen.add(key);
        issues.push({ ...issue, resourceType: root });
      }
    }

    for (const [key, child] of Object.entries(value)) {
      // Bundle entries are validated as their own resources by the recursive
      // batch path; do not duplicate their terminology findings on Bundle.
      if (root === 'Bundle' && key === 'resource' && /^Bundle\.entry\[\d+\]$/.test(path)) continue;
      await visit(child, `${path}.${key}`, ownsEvidence, displayLanguage);
    }
  };

  await visit(resource, root, true);
  return issues;
}

function resourceTypeOf(value: unknown): string {
  return isRecord(value) && typeof value.resourceType === 'string' ? value.resourceType : 'Resource';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type FhirRecord = Record<string, unknown>;

/**
 * Validates that every concept declared in a CodeSystem supplement actually
 * exists in its base `supplements` CodeSystem (locally or via TX server),
 * skipping concepts that belong to a declared `reservedCodeSpace`.
 */
export async function validateCodeSystemSupplementConcepts(
  resource: unknown,
  valueSetValidator: TerminologyValidationPort,
  fhirVersion: 'R4' | 'R5' | 'R6',
): Promise<ValidationIssue[]> {
  const cs = toRecord(resource);
  if (cs?.resourceType !== 'CodeSystem') return [];
  const supplements = typeof cs.supplements === 'string' && cs.supplements ? cs.supplements : undefined;
  if (!supplements || !Array.isArray(cs.concept) || cs.concept.length === 0) return [];

  const [baseUrl, baseVersion] = splitCanonical(supplements);
  const selfUrl = typeof cs.url === 'string' ? splitCanonical(cs.url)[0] : undefined;
  if (selfUrl && selfUrl === baseUrl) return [];

  const lookup = valueSetValidator.getDefinitionLookup?.();
  const baseCs = lookup?.cache ? resolveBaseCodeSystem(supplements, lookup.cache) : undefined;
  const reservedPatterns = extractReservedCodePatterns(baseCs);

  const issues: ValidationIssue[] = [];
  for (const node of walkConcepts(cs.concept, 'CodeSystem.concept')) {
    const code = typeof node.concept.code === 'string' ? node.concept.code : undefined;
    if (!code) continue;
    if (reservedPatterns.some(regex => regex.test(code))) continue;
    const result = isTerminologyAuditLogActive()
      ? await runWithTerminologyAuditPathScope(
          { basePath: node.path, isArray: false, nextIndex: 0, overrideSource: 'supplement' },
          () => valueSetValidator.validateCodeInCodeSystem(code, baseUrl, undefined, fhirVersion, baseVersion),
        )
      : await valueSetValidator.validateCodeInCodeSystem(
          code, baseUrl, undefined, fhirVersion, baseVersion,
        );
    if (!result.valid && result.reason === 'code-unknown' && !result.incompleteCodeSystem) {
      issues.push(createValidationIssue({
        code: 'tx-codesystem-supplement-concept-unknown',
        path: node.path,
        resourceType: 'CodeSystem',
        customMessage:
          `The code '${code}' is not declared in the base CodeSystem ${supplements} ` +
          'so is not valid in the supplement',
        severityOverride: 'error',
        details: { code, system: baseUrl },
      }));
    }
  }
  return issues;
}

function walkConcepts(value: unknown, pathPrefix: string): Array<{ concept: FhirRecord; path: string }> {
  if (!Array.isArray(value)) return [];
  const out: Array<{ concept: FhirRecord; path: string }> = [];
  const stack: Array<{ value: unknown; path: string }> = [];
  for (let i = value.length - 1; i >= 0; i--) stack.push({ value: value[i], path: `${pathPrefix}[${i}]` });
  const seen = new WeakSet<object>();
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const rec = toRecord(cur.value);
    if (!rec || seen.has(rec)) continue;
    seen.add(rec);
    out.push({ concept: rec, path: cur.path });
    const children = Array.isArray(rec.concept) ? rec.concept : [];
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push({ value: children[i], path: `${cur.path}.concept[${i}]` });
    }
  }
  return out;
}

function splitCanonical(canonical: string): [string, string | undefined] {
  const idx = canonical.indexOf('|');
  return idx >= 0 ? [canonical.slice(0, idx), canonical.slice(idx + 1) || undefined] : [canonical, undefined];
}

function toRecord(value: unknown): FhirRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as FhirRecord
    : undefined;
}

interface TerminologyGlobalRuleContext {
  resource: unknown;
  existingIssues: ValidationIssue[];
  valueSetValidator: TerminologyValidationPort;
  ucumValidator: UcumCodeValidator;
  ucumVersion?: string;
  fhirVersion: 'R4' | 'R5' | 'R6';
  sourceContext?: ProfileSourceContext;
  supportingResources?: SupportingResourceRegistry;
  valueSetCache?: ValueSetCache;
  codeSystemReferenceLookupCache?: CodeSystemReferenceLookupCache;
  auditedCodeSystemKeys?: ReadonlySet<string>;
}

export type TerminologyGlobalRule = () => ValidationIssue[] | Promise<ValidationIssue[]>;

export function createTerminologyGlobalRules(
  context: TerminologyGlobalRuleContext,
): TerminologyGlobalRule[] {
  return [
    () => validateKnownLoincDisplays(context.resource),
    () => validateCodingHygiene(
      context.resource,
      context.existingIssues,
      context.ucumValidator,
      context.ucumVersion,
    ),
    () => validateDeepLocalCodings(
      context.resource,
      context.existingIssues,
      context.valueSetValidator,
      context.fhirVersion,
      context.sourceContext,
      context.ucumVersion,
      context.valueSetCache,
      context.codeSystemReferenceLookupCache,
      context.auditedCodeSystemKeys,
    ),
    () => validateCodeSystemSupplementConcepts(
      context.resource,
      context.valueSetValidator,
      context.fhirVersion,
    ),
    () => isTerminologyAuditLogActive()
      ? runWithTerminologyAuditPathScope(
          { basePath: 'ConceptMap', isArray: false, nextIndex: 0, suppressCodeSystemWrapper: true },
          () => resolveTranslationAndMissingCodeIssues(context),
        )
      : resolveTranslationAndMissingCodeIssues(context),
    () => isTerminologyAuditLogActive()
      ? runWithTerminologyAuditPathScope(
          { basePath: 'TerminologyKnowledge', isArray: false, nextIndex: 0, suppressCodeSystemWrapper: true },
          () => validateTerminologyKnowledge(context.resource, context.valueSetValidator, context.fhirVersion),
        )
      : validateTerminologyKnowledge(
          context.resource,
          context.valueSetValidator,
          context.fhirVersion,
        ),
  ];
}

async function resolveTranslationAndMissingCodeIssues(
  context: TerminologyGlobalRuleContext,
): Promise<ValidationIssue[]> {
  const rawIssues = await validateCodeableConceptTranslations(
    context.resource,
    context.existingIssues,
    context.valueSetValidator,
    context.fhirVersion,
    context.supportingResources,
  );
  if (!rawIssues.some(issue => issue.code === 'terminology-coding-missing-code')) {
    return rawIssues;
  }
  const definitionLookup = context.valueSetValidator.getDefinitionLookup?.();
  if (!definitionLookup) return rawIssues;
  const cache = context.valueSetCache ?? definitionLookup.cache;
  const lookupCache = context.codeSystemReferenceLookupCache ?? new CodeSystemReferenceLookupCache();
  const seen = new Set(context.existingIssues.map(issue => `${issue.code}|${issue.path}`));
  const out: ValidationIssue[] = [];

  for (const issue of rawIssues) {
    if (
      issue.code !== 'terminology-coding-missing-code'
      || typeof issue.path !== 'string'
      || /(?:^|\.)meta\.tag(?:$|\.|\[)/.test(issue.path)
      || !isRecord(issue.details)
      || typeof issue.details.system !== 'string'
    ) {
      out.push(issue);
      continue;
    }
    const codingStub = { system: issue.details.system };
    const syntaxIssues = await validateCodeSystemReference(
      codingStub, issue.path, 0, false, 'syntax',
      context.fhirVersion, context.sourceContext, cache, lookupCache, definitionLookup,
    );
    const notFoundIssues = syntaxIssues.length > 0
      ? []
      : await validateCodeSystemReference(
        codingStub, issue.path, 0, false, 'not-found',
        context.fhirVersion, context.sourceContext, cache, lookupCache, definitionLookup,
      );
    const refIssues = [...syntaxIssues, ...notFoundIssues];
    if (refIssues.length > 0) {
      for (const refIssue of refIssues) {
        const key = `${refIssue.code}|${refIssue.path}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(refIssue);
      }
      continue;
    }
    out.push(issue);
  }
  return out;
}

export class TerminologyElementPlanCache {
  private readonly usableElements = new WeakMap<StructureDefinition, ElementDefinition[]>();
  private readonly plans = new WeakMap<ElementDefinition[], ElementDefinition[]>();
  private readonly contentReferenceElements = new ContentReferenceElementsCache();

  /** Elements with codes to check, recursive content expanded as deep as the instance goes. */
  get(
    structureDef: StructureDefinition,
    instancePaths?: ReadonlySet<string>,
    sources?: ContentReferenceSources,
  ): ElementDefinition[] {
    let usable = this.usableElements.get(structureDef);
    if (!usable) {
      usable = Array.isArray(structureDef.snapshot?.element)
        ? structureDef.snapshot.element.filter(isUsableElementDefinition)
        : [];
      this.usableElements.set(structureDef, usable);
    }
    // Snapshot-level expansions are cached, so their plans are too; one that
    // follows an instance deeper is built for that instance alone.
    const expanded = expandContentReferenceElements(usable, this.contentReferenceElements, instancePaths, sources);
    const cached = this.plans.get(expanded);
    if (cached) return cached;

    const relevant = expanded.filter((elementDef) => {
      if (elementDef.binding) return true;
      const types = getElementTypeCodes(elementDef);
      return (
        types.includes('CodeableConcept')
        || types.includes('Coding')
        || types.some((type) => UCUM_BEARING_TYPES.has(type))
      );
    });

    this.plans.set(expanded, relevant);
    return relevant;
  }
}

export interface TerminologyValidationContext {
  resource: unknown;
  /** Falls back to `resource.resourceType`; only needed for embedded non-resource values. */
  resourceType?: string;
  structureDef: StructureDefinition;
  getValueAtPath: (resource: unknown, path: string) => unknown;
  fhirVersion?: 'R4' | 'R5' | 'R6';
  sourceContext?: ProfileSourceContext;
  onDisplayEvidence?: (reconcile: TerminologyDisplayReconciler) => void;
  onBindingEvidence?: (evidence: TerminologyBindingEvidence[]) => void;
  /** Optional terminology audit log configuration for this validation run. */
  auditLog?: TerminologyAuditLogOptions;
  /** Receives the completed terminology audit log snapshot when auditing is active. */
  onAuditLog?: (snapshot: TerminologyAuditLogSnapshot) => void;
}

/** Resolves the definitions absolute contentReferences name. */
export type StructureDefinitionLoad = (
  url: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
) => Promise<StructureDefinition | null>;

export type ReferencedStructureDefinitionLoad = (
  url: string,
  source: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
) => Promise<StructureDefinition | null>;

const ELEMENT_CONCURRENCY = 8;

/** Coordinates terminology validation rules and their runtime caches. */
export class TerminologyValidationPipeline {
  private readonly elementPlanCache = new TerminologyElementPlanCache();
  private readonly slicePlanCache = new TerminologySlicePlanCache();
  private readonly codeSystemReferenceLookupCache = new CodeSystemReferenceLookupCache();
  private readonly ucumValidator = getDefaultUcumCodeValidator();

  constructor(
    private readonly valueSetValidator: TerminologyValidationPort,
    private readonly valueSetCache: ValueSetCache,
    private readonly loadStructureDefinition?: StructureDefinitionLoad,
    private readonly supportingResources?: SupportingResourceRegistry,
    private readonly loadReferencedStructureDefinition?: ReferencedStructureDefinitionLoad,
  ) {}

  clearCache(): void {
    this.codeSystemReferenceLookupCache.clear();
    clearCorePackageConceptMapCache();
  }

  async validate(context: TerminologyValidationContext): Promise<ValidationIssue[]> {
    const run = () => withTerminologyBindingEvidenceCollector(async collector => {
      const issues = await this.validateScoped(context);
      context.onBindingEvidence?.(dedupeTerminologyBindingEvidence(collector));
      return issues;
    });
    return this.valueSetValidator.withSourceContext?.(context.sourceContext, run) ?? run();
  }

  private async validateScoped(context: TerminologyValidationContext): Promise<ValidationIssue[]> {
    const issues: ValidationIssue[] = [];
    const auditActive = isTerminologyAuditLogActive();
    const auditedCodeSystemKeys = auditActive ? new Set<string>() : undefined;
    const baseValidator = auditActive
      ? wrapTerminologyPortForAudit(this.valueSetValidator)
      : this.valueSetValidator;
    const valueSetValidator = createTerminologyEvidencePort(baseValidator);
    const failureMessages = new Set<string>();
    const { resource, structureDef, getValueAtPath, sourceContext } = context;
    if (!this.valueSetValidator.withSourceContext) {
      this.valueSetValidator.setSourceContext?.(sourceContext);
    }
    const profileUrl = typeof structureDef.url === 'string' ? structureDef.url : undefined;
    const fhirVersion = context.fhirVersion ?? 'R4';
    const ucumVersion = resolveCodeSystemVersion(this.valueSetValidator.getResolutionConfig?.() ?? {}, UCUM_SYSTEM_URL);

    const load = this.loadReferencedStructureDefinition
      ? (url: string) => this.loadReferencedStructureDefinition!(url, structureDef, fhirVersion)
      : this.loadStructureDefinition
        ? (url: string) => this.loadStructureDefinition!(url, fhirVersion)
        : undefined;
    const contentReferenceSources = load
      ? await loadContentReferenceSources(structureDef, load)
      : undefined;
    const elementPlan = this.elementPlanCache.get(structureDef, instanceElementPaths(resource), contentReferenceSources);
    for (let offset = 0; offset < elementPlan.length; offset += ELEMENT_CONCURRENCY) {
      const chunk = elementPlan.slice(offset, offset + ELEMENT_CONCURRENCY);
      const outcomes = await runAuditedOrderedParallel(chunk, async elementDef => {
        try {
          const elementIssues = await validateTerminologyElement(
            {
              resource,
              elementDef,
              structureDef,
              getValueAtPath,
              profileUrl,
              fhirVersion,
              sourceContext,
            },
            {
              valueSetCache: this.valueSetCache,
              valueSetValidator,
              slicePlanCache: this.slicePlanCache,
              codeSystemReferenceLookupCache: this.codeSystemReferenceLookupCache,
              ucumValidator: this.ucumValidator,
              ucumVersion,
              auditedCodeSystemKeys,
            },
          );
          return { elementDef, elementIssues };
        } catch (error) {
          return { elementDef, error };
        }
      });
      for (const outcome of outcomes) {
        if ('error' in outcome) {
          appendTerminologyFailure(
            issues,
            failureMessages,
            outcome.error,
            resource,
            structureDef,
            profileUrl,
            outcome.elementDef.path,
          );
        } else {
          issues.push(...outcome.elementIssues);
        }
      }
    }

    const globalRules = createTerminologyGlobalRules({
      resource,
      existingIssues: issues,
      ucumValidator: this.ucumValidator,
      ucumVersion,
      valueSetValidator,
      fhirVersion,
      sourceContext,
      supportingResources: this.supportingResources,
      valueSetCache: this.valueSetCache,
      codeSystemReferenceLookupCache: this.codeSystemReferenceLookupCache,
      auditedCodeSystemKeys,
    });
    for (const rule of globalRules) {
      try {
        issues.push(...(await rule()));
      } catch (error) {
        appendTerminologyFailure(
          issues,
          failureMessages,
          error,
          resource,
          structureDef,
          profileUrl,
        );
      }
    }
    context.onDisplayEvidence?.(createResourceDisplayReconciler(valueSetValidator, resource, fhirVersion));
    const displayLanguage = (resource as { language?: unknown })?.language;
    return filterStructureContainedDisplayIssues(
      issues,
      structureDef,
      typeof displayLanguage === 'string' && displayLanguage ? displayLanguage : undefined,
    );
  }
}
