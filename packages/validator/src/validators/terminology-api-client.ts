import type { ValidationIssue } from '@records-fhir/validation-types';
import { isHl7CoreNamespaceUrl } from '../core/executors/terminology-code-system-result-issues.js';
import { observeLiveConformanceInput } from '../core/profile-conformance-reuse.js';
import { createValidationIssue } from '../issues/index.js';
import { isQuestionnaireValueSetUnresolved } from '../questionnaire-valueset-prewarm.js';
import { getConfiguredTerminologyProvider } from '../terminology/terminology-provider.js';
import { markValidationDependencyUnattested } from '../validation-dependency-snapshot.js';
import type { CodeSystemValidationResult, RemoteValueSetValidationOutcome, RemoteValueSetValidationResult, SubsumptionOutcome } from './code-system-validation-evidence.js';
import { executeRemoteSubsumption, executeRemoteValueSetExpansion, executeRemoteValueSetExpansionWithProvenance, executeRemoteValueSetResourceExpansion, isRemoteValueSetNotResolvable, TerminologyApiClientRuntime, validateCodeAgainstRemoteValueSet, validateCodeSystemRemotely } from './terminology-api-client-runtime.js';
import type { TerminologyOperationCache } from './terminology-operation-cache.js';
import type { FhirVersion } from './terminology-server-capabilities-probe.js';
import type { TerminologyCircuitBreakerRegistry, TerminologyRequestBroker } from './terminology-subsumes-request.js';
import { canDelegateCodeValidation, dispatchTerminologyApi, extractSnomedEditionIdentifier, hasTerminologyApiHost, isTerminologyServerEligible, type RemoteValueSetExpansionWithProvenance, type TerminologyApiOperations } from './terminology-valueset-validate-code-request.js';
import type { ValueSetCache } from './valueset-cache.js';
import { versionedCacheKey, type CodeSystem, type CodeSystemConcept, type TerminologyResolutionConfig, type TerminologyServerOverride, type ValueSet } from './valueset-types.js';

export interface QuestionnaireItem {
    linkId: string;
    text?: string;
    type: 'group' | 'display' | 'boolean' | 'decimal' | 'integer' | 'date' | 'dateTime' |
    'time' | 'string' | 'text' | 'url' | 'choice' | 'open-choice' | 'attachment' |
    'reference' | 'quantity';
    required?: boolean;
    repeats?: boolean;
    readOnly?: boolean;
    maxLength?: number;
    answerOption?: AnswerOption[];
    answerValueSet?: string;
    enableWhen?: EnableWhen[];
    enableBehavior?: 'all' | 'any';
    extension?: QuestionnaireExtension[];
    /** Raw nested items are normalized while building the questionnaire map. */
    item?: unknown[];
}

export interface QuestionnaireExtension {
    url?: string;
    [key: string]: unknown;
}

export interface QuestionnaireQuantity {
    value?: number;
    unit?: string;
    system?: string;
    code?: string;
    [key: string]: unknown;
}

export interface AnswerOption {
    valueInteger?: number;
    valueDate?: string;
    valueTime?: string;
    valueString?: string;
    valueCoding?: { system?: string; version?: string; code: string; display?: string };
    valueReference?: { reference: string };
    extension?: Array<{ url: string; valueBoolean?: boolean }>;
}

export interface EnableWhen {
    question: string;
    operator: 'exists' | '=' | '!=' | '>' | '<' | '>=' | '<=';
    answerBoolean?: boolean;
    answerDecimal?: number;
    answerInteger?: number;
    answerDate?: string;
    answerDateTime?: string;
    answerTime?: string;
    answerString?: string;
    answerCoding?: { system?: string; code: string };
    answerQuantity?: { value: number; unit?: string };
    answerReference?: { reference: string };
}

export interface QuestionnaireResponseItem {
    linkId?: string;
    text?: string;
    answer?: QuestionnaireResponseAnswer[];
    /** Raw nested items are normalized by the iterative traversal boundary. */
    item?: unknown[];
}

export interface QuestionnaireResponseAnswer {
    valueBoolean?: boolean;
    valueDecimal?: number;
    valueInteger?: number;
    valueDate?: string;
    valueDateTime?: string;
    valueTime?: string;
    valueString?: string;
    valueUri?: string;
    valueAttachment?: unknown;
    valueCoding?: { system?: string; version?: string; code?: string; display?: string };
    valueQuantity?: QuestionnaireQuantity;
    valueReference?: { reference: string };
    /** Raw nested items are normalized by the iterative traversal boundary. */
    item?: unknown[];
    /** Extra `value*` keys present in JSON that are not valid FHIR answer value[x] choices. */
    unrecognizedValueKeys?: string[];
    /** Whether the raw answer object carries non-value FHIR properties (e.g. extension). */
    hasOtherFhirChildren?: boolean;
}

// SNOMED CT Release File Specification, §6.4: SCTIDs use Verhoeff's D5 check.
const PRODUCTS = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
] as const;

const PERMUTATIONS = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
] as const;

export function hasInvalidSnomedCheckDigit(code: string): boolean {
  // Post-coordinated expressions need their own parser. A passing checksum
  // establishes neither concept existence nor membership in an edition.
  if (!/^[1-9][0-9]{5,17}$/.test(code)) return false;
  let checksum: number = 0;
  for (let index = 0; index < code.length; index++) {
    const digit = Number(code[code.length - index - 1]);
    checksum = PRODUCTS[checksum][PERMUTATIONS[index % 8][digit]];
  }
  return checksum !== 0;
}

export function invalidSnomedCodingIdentifierReason(
  code: string,
): 'snomed-check-digit' | 'snomed-component-kind' | 'snomed-partition' | undefined {
  if (!/^[1-9][0-9]{5,17}$/.test(code)) return undefined;
  if (hasInvalidSnomedCheckDigit(code)) return 'snomed-check-digit';
  const partition = code.slice(-3, -1);
  // RF2 §6.5 also assigns 16 to postcoordinated expressions. This check does
  // not establish assignment, expression semantics or edition membership.
  if (partition === '00' || partition === '10' || partition === '16') return undefined;
  if (['01', '02', '11', '12'].includes(partition)) return 'snomed-component-kind';
  return 'snomed-partition';
}

const ANSWER_CONSTRAINT_EXT_URL =
  'http://hl7.org/fhir/5.0/StructureDefinition/extension-Questionnaire.item.answerConstraint';

function allowsArbitraryTypedAnswer(question: QuestionnaireItem): boolean {
  return Array.isArray(question.extension) && question.extension.some(
    ext => ext?.url === ANSWER_CONSTRAINT_EXT_URL && ext.valueCode === 'optionsOrType',
  );
}

export function validateQuestionnaireCodingAnswer(
  answer: QuestionnaireResponseAnswer,
  question: QuestionnaireItem,
  answerPath: string,
  cache: ValueSetCache,
  hasOptions: boolean,
): ValidationIssue[] {
  return cache.sourceContexts.run(undefined, () => {
    if (!answer.valueCoding) return [];
    const issues = validateCodingDisplayMatch(answer, question, answerPath, cache);
    const openType = allowsArbitraryTypedAnswer(question);
    if (openType && answer.valueCoding.system === 'http://snomed.info/sct'
      && typeof answer.valueCoding.code === 'string'
      && invalidSnomedCodingIdentifierReason(answer.valueCoding.code)) {
      issues.push(createValidationIssue({
        code: 'qr-code-invalid',
        path: `${answerPath}.value.ofType(Coding).code`,
        resourceType: 'QuestionnaireResponse',
        customMessage: `Unknown code '${answer.valueCoding.code}' in the CodeSystem 'http://snomed.info/sct'`,
        severityOverride: 'error',
      }));
    }
    if (!hasOptions && question.answerValueSet && !openType) {
      issues.push(...validateCodingInAnswerValueSet(answer, question, answerPath, cache));
    }
    return issues;
  });
}

function validateCodingDisplayMatch(
  answer: QuestionnaireResponseAnswer,
  question: QuestionnaireItem,
  answerPath: string,
  cache: ValueSetCache,
): ValidationIssue[] {
  const coding = codedAnswer(answer);
  if (!coding?.display) return [];

  const expectedDisplay = resolveExpectedCodingDisplay(coding, question, cache);
  if (expectedDisplay === null || expectedDisplay.trim().toLowerCase() === coding.display.trim().toLowerCase()) return [];

  const systemRef = coding.system ? `${coding.system}#${coding.code}` : coding.code;
  return [createValidationIssue({
    code: 'qr-display-mismatch',
    path: `${answerPath}.value.ofType(Coding).display`,
    resourceType: 'QuestionnaireResponse',
    customMessage:
      `Wrong Display Name '${coding.display}' for ${systemRef}. ` +
      `Valid display is '${expectedDisplay}'`,
    severityOverride: 'error',
  })];
}

function validateCodingInAnswerValueSet(
  answer: QuestionnaireResponseAnswer,
  question: QuestionnaireItem,
  answerPath: string,
  cache: ValueSetCache,
): ValidationIssue[] {
  const coding = codedAnswer(answer);
  if (!coding || !question.answerValueSet) return [];

  if (!coding.system || coding.system.trim().length === 0) {
    return [createValidationIssue({
      code: 'qr-coding-missing-system',
      path: answerPath,
      resourceType: 'QuestionnaireResponse',
      customMessage:
        'Coding has no system. A code with no system has no defined meaning, ' +
        'and it cannot be validated. A system should be provided',
      severityOverride: 'warning',
    })];
  }

  const valueSetUrl = question.answerValueSet;
  const [baseUrl, requestedVersion] = valueSetUrl.split('|');
  const expanded = cache.getExpandedCodesForMembership(valueSetUrl)
    ?? cache.getExpandedCodesForMembership(baseUrl);
  if (!expanded?.size && !valueSetUrl.startsWith('#') && isQuestionnaireValueSetUnresolved(cache, valueSetUrl)) {
    const fhirVersion = cache.sourceContexts.context()?.fhirVersion;
    const scopedKey = versionedCacheKey(baseUrl, requestedVersion || undefined, fhirVersion);
    const knownVs = cache.getValueSetFile(scopedKey)
      ?? cache.getValueSetFile(valueSetUrl)
      ?? cache.getValueSetFile(baseUrl);
    if (!knownVs) {
      return [createValidationIssue({
        code: 'qr-answer-valueset-not-found',
        path: answerPath,
        resourceType: 'QuestionnaireResponse',
        customMessage: `ValueSet '${valueSetUrl}' not found`,
        severityOverride: 'warning',
      })];
    }
  }
  const fullCode = coding.system ? `${coding.system}|${coding.code}` : coding.code;
  const notInSet = Boolean(
    expanded?.size
    && !expanded.has(fullCode)
    && !expanded.has(coding.code),
  );

  let wrongDisplay = false;
  if (!notInSet && typeof coding.display === 'string') {
    const expected = resolveExpectedCodingDisplay(coding, question, cache);
    wrongDisplay = expected !== null && expected.trim().toLowerCase() !== coding.display.trim().toLowerCase();
  }
  if (!notInSet && !wrongDisplay) return [];

  const valueSetName = valueSetUrl.split('/').pop()?.replace(/[-_]/g, ' ') ?? valueSetUrl;
  return [createValidationIssue({
    code: 'qr-code-not-in-valueset',
    path: answerPath,
    resourceType: 'QuestionnaireResponse',
    customMessage:
      `The code '${coding.code}' in the system '${coding.system ?? ''}' is not in ` +
      `the options value set (${valueSetName}) specified by the questionnaire`,
    severityOverride: 'error',
  })];
}

function resolveExpectedCodingDisplay(
  coding: { system?: string; version?: string; code: string; display?: string },
  question: QuestionnaireItem,
  cache: ValueSetCache,
): string | null {
  for (const option of question.answerOption ?? []) {
    const candidate = option.valueCoding;
    if (!candidate) continue;
    const systemsMatch = candidate.system === coding.system || candidate.system === undefined;
    const versionsMatch = !coding.version || candidate.version === coding.version;
    if (systemsMatch && versionsMatch && candidate.code === coding.code && typeof candidate.display === 'string') {
      return candidate.display;
    }
  }

  if (!coding.system) return null;
  const codeSystem = resolveCachedCodeSystem(coding.system, coding.version, cache);
  return codeSystem ? findCodeSystemConceptDisplay(codeSystem.concept, coding.code) : null;
}

function resolveCachedCodeSystem(
  systemUrl: string,
  requestedVersion: string | undefined,
  cache: ValueSetCache,
): CodeSystem | null {
  const fhirVersion = cache.sourceContexts.context()?.fhirVersion;
  const key = versionedCacheKey(systemUrl, requestedVersion, fhirVersion);
  const selected = cache.getCodeSystem(key) ?? cache.getCodeSystemFile(key);
  if (selected && (!requestedVersion || selected.version === requestedVersion)) return selected;
  if (!cache.sourceContexts.permitsPlainCache()) return null;

  // Intentional standalone caches predate scoped definition identities.
  const legacyKey = requestedVersion ? `${systemUrl}|${requestedVersion}`
    : fhirVersion ? `${systemUrl}|fhir${fhirVersion.slice(1)}` : systemUrl;
  const legacy = cache.getCodeSystem(legacyKey) ?? cache.getCodeSystemFile(legacyKey);
  if (legacy && (!requestedVersion || legacy.version === requestedVersion)) return legacy;
  if (requestedVersion) return null;
  return cache.getCodeSystem(systemUrl) ?? cache.getCodeSystemFile(systemUrl) ?? null;
}

function findCodeSystemConceptDisplay(
  concepts: CodeSystemConcept[] | undefined,
  code: string,
): string | null {
  const pending = concepts ? [...concepts].reverse() : [];
  while (pending.length > 0) {
    const concept = pending.pop()!;
    if (concept.code === code) return concept.display ?? null;
    if (concept.concept) pending.push(...[...concept.concept].reverse());
  }
  return null;
}

/** The answer's Coding when it carries a code, the only kind checked against definitions. */
function codedAnswer(answer: QuestionnaireResponseAnswer): { system?: string; version?: string; code: string; display?: string } | undefined {
  const coding = answer.valueCoding;
  return coding?.code ? { ...coding, code: coding.code } : undefined;
}

type Level = { responseItems: unknown[]; questionItems: unknown[]; containerPath: string };

/**
 * The reference validator walks a response level by level against the
 * questionnaire (QuestionnaireValidator.validateQuestionannaireResponseItems):
 * an item whose linkId that level does not define is misplaced when the
 * questionnaire defines it elsewhere, the items of a level follow the
 * questionnaire's order, and only a repeating item occurs more than once.
 * Each is reported at the level's container.
 */
export function validateResponseItemPlacement(responseItems: unknown[], questionnaireItems: unknown[]): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const definitions = questionItemsByLinkId(questionnaireItems);
  const pending: Level[] = [{ responseItems, questionItems: questionnaireItems, containerPath: 'QuestionnaireResponse' }];
  const visited = new WeakSet<object>();
  while (pending.length > 0) {
    const { responseItems: items, questionItems, containerPath } = pending.pop()!;
    let lastIndex = -1;
    const occurrences = new Map<string, { question: Record<string, unknown>; count: number }>();
    items.forEach((value, position) => {
      const item = asRecord(value);
      if (!item || visited.has(item) || typeof item.linkId !== 'string' || item.linkId.length === 0) return;
      visited.add(item);
      const index = questionItems.findIndex(question => asRecord(question)?.linkId === item.linkId);
      let question = asRecord(questionItems[index]);
      if (index === -1) {
        question = definitions.get(item.linkId);
        if (!question) return;
        issues.push(placementIssue(containerPath, `Structural Error: item with linkid ${item.linkId} is in the wrong place`));
      } else {
        if (index < lastIndex) issues.push(placementIssue(containerPath, 'Structural Error: items are out of order'));
        lastIndex = index;
        const seen = occurrences.get(item.linkId);
        occurrences.set(item.linkId, { question: question!, count: (seen?.count ?? 0) + 1 });
      }
      pending.push(...childLevels(item, `${containerPath}.item[${position}]`, question));
    });
    for (const [linkId, { question, count }] of occurrences) {
      if (count > 1 && question.repeats !== true) {
        issues.push(placementIssue(containerPath, `Only one response item with the linkId ${linkId} allowed - found ${count} items`));
      }
    }
  }
  return issues;
}

/** A group's items and the items nested under each answer answer to the question's own items. */
function childLevels(item: Record<string, unknown>, itemPath: string, question: Record<string, unknown> | undefined): Level[] {
  const questionItems = Array.isArray(question?.item) ? question.item : [];
  const levels: Level[] = [];
  if (Array.isArray(item.item)) levels.push({ responseItems: item.item, questionItems, containerPath: itemPath });
  if (Array.isArray(item.answer)) {
    item.answer.forEach((answer, index) => {
      const nested = asRecord(answer)?.item;
      if (Array.isArray(nested)) levels.push({ responseItems: nested, questionItems, containerPath: `${itemPath}.answer[${index}]` });
    });
  }
  return levels;
}

function questionItemsByLinkId(items: unknown[]): Map<string, Record<string, unknown>> {
  const definitions = new Map<string, Record<string, unknown>>();
  const pending = [...items].reverse();
  const visited = new WeakSet<object>();
  while (pending.length > 0) {
    const item = asRecord(pending.pop());
    if (!item || visited.has(item)) continue;
    visited.add(item);
    if (typeof item.linkId === 'string' && !definitions.has(item.linkId)) definitions.set(item.linkId, item);
    if (Array.isArray(item.item)) pending.push(...[...item.item].reverse());
  }
  return definitions;
}

function placementIssue(path: string, message: string): ValidationIssue {
  return createValidationIssue({
    code: 'structure',
    path,
    resourceType: 'QuestionnaireResponse',
    customMessage: message,
    severityOverride: 'error',
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export type {
  CodeSystemValidationIssue,
  CodeSystemValidationResult,
  SubsumptionOutcome,
} from './code-system-validation-evidence.js';
export { isSnomedNationalExtensionCode } from './terminology-api-client-runtime.js';

export class TerminologyApiClient implements TerminologyApiOperations {
  private readonly runtime: TerminologyApiClientRuntime;

  constructor(
    config: TerminologyResolutionConfig | (() => TerminologyResolutionConfig),
    private readonly cache?: ValueSetCache,
    operationCache?: TerminologyOperationCache,
    circuitBreakers?: TerminologyCircuitBreakerRegistry,
    requestBroker?: TerminologyRequestBroker,
  ) {
    this.runtime = new TerminologyApiClientRuntime(
      config,
      cache,
      operationCache,
      circuitBreakers,
      requestBroker,
    );
  }

  setConfig(config: TerminologyResolutionConfig): void {
    this.runtime.setConfig(config);
  }

  async expandValueSet(
    valueSetUrl: string,
    override?: TerminologyServerOverride,
  ): Promise<Set<string> | null> {
    markValidationDependencyUnattested('Online terminology does not attest an immutable dataset for this comparison.');
    observeLiveConformanceInput();
    const delegated = dispatchTerminologyApi('expandValueSet', this.runtime.getConfig(), this.cache?.sourceContexts.context(), [valueSetUrl, override]);
    if (delegated) return delegated.value;
    return executeRemoteValueSetExpansion(
      this.runtime.valueSetOperationsContext(),
      valueSetUrl,
      override,
    );
  }

  async expandValueSetWithProvenance(
    valueSetUrl: string,
    override?: TerminologyServerOverride,
  ): Promise<RemoteValueSetExpansionWithProvenance | null> {
    markValidationDependencyUnattested('Online terminology does not attest an immutable dataset for this comparison.');
    observeLiveConformanceInput();
    const delegated = dispatchTerminologyApi(
      'expandValueSetWithProvenance',
      this.runtime.getConfig(),
      this.cache?.sourceContexts.context(),
      [valueSetUrl, override],
    );
    if (delegated) return delegated.value;
    return executeRemoteValueSetExpansionWithProvenance(
      this.runtime.valueSetOperationsContext(),
      valueSetUrl,
      override,
    );
  }

  async expandValueSetResource(valueSetUrl: string): Promise<ValueSet | null> {
    const config = this.runtime.getConfig();
    const hasHostOrProvider = hasTerminologyApiHost() || Boolean(getConfiguredTerminologyProvider(config));
    if (config.strategy === 'local-only' || (!config.serverUrl && !hasHostOrProvider) || config.serverDelegation?.expandValueSets === false) return null;
    markValidationDependencyUnattested('Online terminology does not attest an immutable dataset for this comparison.');
    observeLiveConformanceInput();
    const delegated = dispatchTerminologyApi('expandValueSetResource', config, this.cache?.sourceContexts.context(), [valueSetUrl]);
    return delegated ? delegated.value : executeRemoteValueSetResourceExpansion(this.runtime.valueSetOperationsContext(), valueSetUrl);
  }

  async validateCode(
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    bindingStrength?: 'required' | 'extensible' | 'preferred' | 'example',
    override?: TerminologyServerOverride,
    codeSystemVersion?: string,
  ): Promise<boolean> {
    markValidationDependencyUnattested('Online terminology does not attest an immutable dataset for this comparison.');
    observeLiveConformanceInput();
    const delegated = dispatchTerminologyApi('validateCode', this.runtime.getConfig(), this.cache?.sourceContexts.context(),
      [code, system, valueSetUrl, bindingStrength, override, codeSystemVersion]);
    if (delegated) return delegated.value;
    const result = await validateCodeAgainstRemoteValueSet(
      this.runtime.valueSetOperationsContext(),
      { code, system, valueSetUrl, bindingStrength, override, codeSystemVersion },
    );
    return result.accepted;
  }

  async validateCodeOutcome(
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    bindingStrength?: 'required' | 'extensible' | 'preferred' | 'example',
    override?: TerminologyServerOverride,
    codeSystemVersion?: string,
    valueSet?: import('./valueset-types.js').ValueSet,
  ): Promise<RemoteValueSetValidationOutcome> {
    const result = await this.validateCodeAttempt(
      code, system, valueSetUrl, bindingStrength, override, codeSystemVersion, valueSet,
    );
    return result.outcome;
  }

  /** The outcome together with why the server left it undecided, for binding diagnostics. */
  async validateCodeAttempt(
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    bindingStrength?: 'required' | 'extensible' | 'preferred' | 'example',
    override?: TerminologyServerOverride,
    codeSystemVersion?: string,
    valueSet?: import('./valueset-types.js').ValueSet,
  ): Promise<RemoteValueSetValidationResult> {
    markValidationDependencyUnattested('Online terminology does not attest an immutable dataset for this comparison.');
    observeLiveConformanceInput();
    const delegated = dispatchTerminologyApi('validateCodeAttempt', this.runtime.getConfig(), this.cache?.sourceContexts.context(),
      [code, system, valueSetUrl, bindingStrength, override, codeSystemVersion, valueSet]);
    if (delegated) return delegated.value;
    return validateCodeAgainstRemoteValueSet(
      this.runtime.valueSetOperationsContext(),
      { code, system, valueSetUrl, bindingStrength, override, codeSystemVersion, valueSet },
    );
  }

  isValueSetNotResolvable(
    valueSetUrl: string,
    override?: TerminologyServerOverride,
    system?: string,
    codeSystemVersion?: string,
  ): boolean {
    const delegated = dispatchTerminologyApi('isValueSetNotResolvable', this.runtime.getConfig(), this.cache?.sourceContexts.context(),
      [valueSetUrl, override, system, codeSystemVersion]);
    if (delegated) return delegated.value;
    return isRemoteValueSetNotResolvable(
      this.runtime.valueSetOperationsContext(),
      valueSetUrl,
      override,
      system,
      codeSystemVersion,
    );
  }

  async validateCodeInCodeSystem(
    code: string,
    system: string,
    display?: string,
    override?: TerminologyServerOverride,
    codeSystemVersion?: string,
    displayLanguage?: string,
  ): Promise<CodeSystemValidationResult> {
    markValidationDependencyUnattested('Online terminology does not attest an immutable dataset for this comparison.');
    observeLiveConformanceInput();
    const delegated = dispatchTerminologyApi('validateCodeInCodeSystem', this.runtime.getConfig(), this.cache?.sourceContexts.context(),
      [code, system, display, override, codeSystemVersion, displayLanguage]);
    if (delegated) return delegated.value;
    if (!canDelegateCodeValidation(this.runtime.getConfig())) return {
      valid: true,
      reason: 'delegation-disabled',
      message: 'CodeSystem membership was not verified because terminology code validation delegation is disabled.',
    };
    return validateCodeSystemRemotely(
      this.runtime.codeSystemValidationContext(),
      code,
      system,
      display,
      override,
      codeSystemVersion,
      displayLanguage,
    );
  }

  async subsumes(
    system: string,
    codeA: string,
    codeB: string,
    override?: TerminologyServerOverride,
  ): Promise<SubsumptionOutcome> {
    markValidationDependencyUnattested('Online terminology does not attest an immutable dataset for this comparison.');
    observeLiveConformanceInput();
    const delegated = dispatchTerminologyApi('subsumes', this.runtime.getConfig(), this.cache?.sourceContexts.context(), [system, codeA, codeB, override]);
    if (delegated) return delegated.value;
    return executeRemoteSubsumption(
      this.runtime.subsumptionContext(),
      { codeA, codeB, system, override },
    );
  }

  async isSubsumedBy(
    system: string,
    child: string,
    parent: string,
    override?: TerminologyServerOverride,
  ): Promise<boolean> {
    const outcome = await this.subsumes(system, parent, child, override);
    return outcome === 'subsumes' || outcome === 'equivalent';
  }
}

export function fhirVersionToPackageMajor(fhirVersion?: FhirVersion): string | undefined {
  if (fhirVersion === 'R4') return '4';
  if (fhirVersion === 'R5') return '5';
  if (fhirVersion === 'R6') return '6';
  return undefined;
}

export function isAssertableCodeSystem(codeSystem: CodeSystem): boolean {
  return codeSystem.content !== 'not-present'
    && codeSystem.content !== 'supplement'
    && !codeSystem.supplements;
}

export function codeSystemCodesEquivalent(expected: string, actual: string, caseSensitive?: boolean, system?: string): boolean {
  // RFC 5646 fixes language-tag equality independently of placeholder CodeSystem metadata.
  if (system === 'urn:ietf:bcp:47' && (!/^[A-Za-z0-9-]+$/.test(expected) || !/^[A-Za-z0-9-]+$/.test(actual)))
    return expected === actual;
  return caseSensitive === true && system !== 'urn:ietf:bcp:47' ? expected === actual : expected.toLowerCase() === actual.toLowerCase();
}

export function findCodeSystemConcept(
  concepts: CodeSystemConcept[] | undefined,
  code: string,
): CodeSystemConcept | null {
  if (!concepts) return null;
  for (const concept of concepts) {
    if (concept.code === code) return concept;
    const nested = findCodeSystemConcept(concept.concept, code);
    if (nested) return nested;
  }
  return null;
}

/**
 * The reference validator's test, without its clock: a `deprecationDate`
 * alone turns deprecated as time passes, which a stored result cannot follow.
 */
export function isDeprecatedConcept(concept: CodeSystemConcept): boolean {
  return (concept.property ?? []).some(property =>
    (property.code === 'status' && property.valueCode === 'deprecated')
    || (property.code === 'deprecated' && property.valueBoolean === true));
}

export function buildUnverifiableCodeSystemResult(
  code: string,
  system: string,
  result: CodeSystemValidationResult,
  config: TerminologyResolutionConfig,
  codeSystemVersion?: string,
  fhirVersion?: FhirVersion,
): CodeSystemValidationResult | null {
  if (result.reason !== 'code-unknown') return null;
  const requestedEdition = system === 'http://snomed.info/sct'
    ? extractSnomedEditionIdentifier(codeSystemVersion)
    : undefined;
  const authoritativeServerEnabled = (config.servers ?? []).some(server =>
    isTerminologyServerEligible(server, fhirVersion)
    && (requestedEdition
      ? server.snomedEditions?.some(edition =>
        extractSnomedEditionIdentifier(edition) === requestedEdition)
      : server.preferredSystems?.includes(system))
  );
  const isUnverifiable =
    (system === 'http://loinc.org' && /^LA\d+-\d$/.test(code)) ||
    (system === 'http://www.genenames.org/geneId' &&
      code.split('::').length >= 2 &&
      code.split('::').every(component => /^HGNC:\d+$/.test(component))) ||
    (system === 'http://snomed.info/sct'
      && !authoritativeServerEnabled
      && !code.includes(':')
      && (Boolean(requestedEdition) || !invalidSnomedCodingIdentifierReason(code)));
  if (!isUnverifiable) return null;

  if (system === 'http://loinc.org') {
    return {
      valid: false,
      reason: 'system-unresolvable',
      message: `Could not verify LOINC answer-list code '${code}'. The configured terminology source ` +
        'does not expose a complete LOINC answer-list CodeSystem.',
    };
  }
  if (system === 'http://www.genenames.org/geneId') {
    return {
      valid: false,
      reason: 'system-unresolvable',
      message: `Could not verify composite HGNC fusion code '${code}' as a single terminology concept. ` +
      'Validate its individual HGNC components instead.',
    };
  }
  if (requestedEdition) {
    return {
      valid: false,
      reason: 'system-unresolvable',
      message: `Could not verify SNOMED CT code '${code}' against requested edition '${requestedEdition}'. ` +
        'Configure an enabled terminology server whose snomedEditions includes this module identifier.',
    };
  }
  return {
    valid: false,
    reason: 'system-unresolvable',
    message: `Could not verify SNOMED CT code '${code}' against an authoritative unversioned SNOMED edition. ` +
      'Configure a SNOMED-preferred terminology server or provide a versioned Coding.version to enforce code membership.',
  };
}

/**
 * A CodeSystem in the core namespace (`http://hl7.org/fhir/resource-types`)
 * belongs to one release of the specification, and later releases rename or
 * retire some (R5 has `fhir-types`). Another release's copy does not define
 * it for the one being validated, as in the reference validator, which loads
 * only that release's core package.
 */
export function isCodeSystemForRequestedRelease(
    canonical: string,
    codeSystem: CodeSystem,
    preferredFhirMajor?: string,
    requestedVersion?: string,
): boolean {
    if (requestedVersion || !preferredFhirMajor || !isHl7CoreNamespaceUrl(canonical)) return true;
    const releaseMajor = typeof codeSystem.version === 'string'
        ? codeSystem.version.match(/^(\d+)\.\d+\.\d+/)?.[1]
        : undefined;
    return !releaseMajor || releaseMajor === preferredFhirMajor;
}

export function majorFhirVersion(major?: string): FhirVersion | undefined {
    return major === '4' ? 'R4' : major === '5' ? 'R5' : major === '6' ? 'R6' : undefined;
}
