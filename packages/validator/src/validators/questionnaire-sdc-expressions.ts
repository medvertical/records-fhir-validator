import type { ValidationIssue } from '@records-fhir/validation-types';
import fhirpath from 'fhirpath';
import { getFhirPathModel } from '../core/fhirpath-context.js';
import { createValidationIssue } from '../issues/index.js';
import { buildUserInvocationTable } from './fhirpath-custom-functions.js';
import { VersionedExpressionCache } from './fhirpath-memberof-precheck.js';
import { checkFhirpathSandbox } from './fhirpath-sandbox.js';
import { visitQuestionnaireResponseItems } from './questionnaire-quantity-answer.js';
import type { AnswerOption, EnableWhen, QuestionnaireExtension, QuestionnaireItem, QuestionnaireResponseItem } from './terminology-api-client.js';

/**
 * SDC Questionnaire Expression Extraction Helpers
 *
 * Parses `sdc-questionnaire-launchContext`, `variable`,
 * `sdc-questionnaire-enableWhenExpression`, and `targetConstraint`
 * extensions from Questionnaire and Questionnaire.item resources.
 */

const LAUNCH_CONTEXT_EXT =
  'http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaire-launchContext';
const ENABLE_WHEN_EXPR_EXT =
  'http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaire-enableWhenExpression';
const FIPHR_ENABLE_WHEN_EXT =
  'http://phr.kanta.fi/StructureDefinition/fiphr-ext-questionnaire-enablewhen';
const VARIABLE_EXT =
  'http://hl7.org/fhir/StructureDefinition/variable';
const TARGET_CONSTRAINT_EXT =
  'http://hl7.org/fhir/StructureDefinition/targetConstraint';

export interface LaunchContextDecl {
  name: string;
  types: string[];
}

export interface TargetConstraintDecl {
  key: string;
  severity: 'error' | 'warning';
  human: string;
  expression: string;
}

export interface VariableDecl {
  name: string;
  expression: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseLaunchContextDecls(extensions: unknown): Map<string, LaunchContextDecl> {
  const map = new Map<string, LaunchContextDecl>();
  if (!Array.isArray(extensions)) return map;
  for (const ext of extensions) {
    if (!isRecord(ext) || ext.url !== LAUNCH_CONTEXT_EXT || !Array.isArray(ext.extension)) continue;
    let name: string | undefined;
    const types: string[] = [];
    for (const sub of ext.extension) {
      if (!isRecord(sub)) continue;
      if (sub.url === 'name') {
        if (isRecord(sub.valueCoding) && typeof sub.valueCoding.code === 'string') name = sub.valueCoding.code;
        else if (typeof sub.valueId === 'string') name = sub.valueId;
      } else if (sub.url === 'type' && typeof sub.valueCode === 'string') {
        types.push(sub.valueCode);
      }
    }
    if (name) map.set(name, { name, types });
  }
  return map;
}

export function parseTargetConstraints(extensions: unknown): TargetConstraintDecl[] {
  const out: TargetConstraintDecl[] = [];
  if (!Array.isArray(extensions)) return out;
  for (const ext of extensions) {
    if (!isRecord(ext) || ext.url !== TARGET_CONSTRAINT_EXT || !Array.isArray(ext.extension)) continue;
    let key = '';
    let severity: 'error' | 'warning' = 'error';
    let human = '';
    let expression = '';
    let language = 'text/fhirpath';
    for (const sub of ext.extension) {
      if (!isRecord(sub)) continue;
      if (sub.url === 'key' && typeof sub.valueId === 'string') key = sub.valueId;
      else if (sub.url === 'severity' && (sub.valueCode === 'error' || sub.valueCode === 'warning')) severity = sub.valueCode;
      else if (sub.url === 'human' && typeof sub.valueString === 'string') human = sub.valueString;
      else if (sub.url === 'expression' && isRecord(sub.valueExpression)) {
        if (typeof sub.valueExpression.expression === 'string') expression = sub.valueExpression.expression;
        if (typeof sub.valueExpression.language === 'string') language = sub.valueExpression.language;
      }
    }
    if (key && expression && language === 'text/fhirpath') {
      out.push({ key, severity, human, expression });
    }
  }
  return out;
}

export function parseVariableExtensions(extensions: unknown): VariableDecl[] {
  const out: VariableDecl[] = [];
  if (!Array.isArray(extensions)) return out;
  for (const ext of extensions) {
    if (!isRecord(ext) || ext.url !== VARIABLE_EXT) continue;
    const expr = isRecord(ext.valueExpression) ? ext.valueExpression : undefined;
    const name = typeof expr?.name === 'string' ? expr.name : undefined;
    const body = typeof expr?.expression === 'string' ? expr.expression : undefined;
    const lang = typeof expr?.language === 'string' ? expr.language : 'text/fhirpath';
    if (!name || !body || lang !== 'text/fhirpath') continue;
    out.push({ name, expression: body });
  }
  return out;
}

export function parseEnableWhenExpressions(extensions: unknown): string[] {
  const out: string[] = [];
  if (!Array.isArray(extensions)) return out;
  for (const ext of extensions) {
    if (!isRecord(ext)) continue;
    if (ext.url === FIPHR_ENABLE_WHEN_EXT) {
      if (typeof ext.valueString === 'string' && ext.valueString.trim().length > 0) {
        out.push(ext.valueString.trim());
      }
      continue;
    }
    if (ext.url !== ENABLE_WHEN_EXPR_EXT) continue;
    const expr = isRecord(ext.valueExpression) ? ext.valueExpression : undefined;
    const body = typeof expr?.expression === 'string' ? expr.expression : undefined;
    const lang = typeof expr?.language === 'string' ? expr.language : 'text/fhirpath';
    if (!body || lang !== 'text/fhirpath') continue;
    out.push(body);
  }
  return out;
}

export type LaunchContextInput =
  | { kind: 'resource'; resource: Record<string, unknown>; source?: string }
  | { kind: 'missing'; source: string }
  | { kind: 'invalid'; source: string; error: string };

export type LaunchContextMap = Record<string, LaunchContextInput>;

const STANDARD_FHIRPATH_VARS = new Set([
  'context', 'resource', 'rootResource', 'questionnaire', 'qitem', 'ucum', 'sct', 'loinc',
]);

type InvocationTable = ReturnType<typeof buildUserInvocationTable>;
let activeUserInvocationTable: InvocationTable | undefined;

function buildDelegatingInvocationTable(): InvocationTable {
  const base = buildUserInvocationTable(undefined);
  const delegating: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(base)) {
    const entryObj = entry as { fn: (...args: unknown[]) => unknown; arity?: unknown; internalStructures?: boolean };
    delegating[name] = {
      ...entryObj,
      fn: (...args: unknown[]) => {
        const active = activeUserInvocationTable?.[name as keyof InvocationTable] as typeof entryObj | undefined;
        return (active ?? entryObj).fn(...args);
      },
    };
  }
  return delegating as InvocationTable;
}

type UserInvocationTable = NonNullable<Parameters<typeof fhirpath.compile>[2]>['userInvocationTable'];
const DELEGATING_INVOCATION_TABLE = buildDelegatingInvocationTable() as unknown as UserInvocationTable;

const sdcExpressionCache = new VersionedExpressionCache<ReturnType<typeof fhirpath.compile>>({
  maxSize: 500,
  compile: (expression, fhirVersion) => fhirpath.compile(
    expression,
    getFhirPathModel(fhirVersion),
    { async: false, userInvocationTable: DELEGATING_INVOCATION_TABLE },
  ),
});

export function validateQuestionnaireSdcExpressions(params: {
  response: Record<string, unknown>;
  questionnaire: Record<string, unknown>;
  questionMap: Map<string, QuestionnaireItem>;
  launchContext?: LaunchContextMap;
  fhirVersion?: 'R4' | 'R5' | 'R6';
}): ValidationIssue[] {
  const { response, questionnaire, questionMap, launchContext, fhirVersion = 'R4' } = params;
  const issues: ValidationIssue[] = [];
  const model = fhirVersion;
  const previousTable = activeUserInvocationTable;
  activeUserInvocationTable = buildUserInvocationTable(response);
  try {

  const env: Record<string, unknown> = Object.assign(Object.create(null), {
    resource: response,
    rootResource: response,
    context: response,
    questionnaire,
  });

  // 1. Validate and bind launchContext entries against Questionnaire declarations.
  const decls = parseLaunchContextDecls(questionnaire.extension);
  if (launchContext) {
    bindLaunchContext(launchContext, decls, env, issues);
  }

  // 2. Evaluate Questionnaire root variable extensions in order.
  evaluateVariableExtensions(questionnaire.extension, response, env, model);

  // 3. Evaluate root targetConstraint extensions.
  const isInProgress = response.status === 'in-progress';
  for (const tc of parseTargetConstraints(questionnaire.extension)) {
    evaluateTargetConstraint(tc, response, 'QuestionnaireResponse', env, model, isInProgress, issues);
  }

  // 4. Walk QuestionnaireResponse items for enableWhenExpression & item targetConstraints.
  const responseItems = Array.isArray(response.item) ? response.item : [];
  if (responseItems.length > 0) {
    visitQuestionnaireResponseItems(responseItems, 'QuestionnaireResponse.item', (item, itemPath) => {
      const question = item.linkId ? questionMap.get(item.linkId) : undefined;
      if (!question) return;
      const itemEnv = Object.assign(Object.create(null), env, { context: item, qitem: question });
      evaluateVariableExtensions(question.extension, item, itemEnv, model);
      evaluateItemEnableWhenExpression(item, question, itemPath, itemEnv, model, issues);
      for (const tc of parseTargetConstraints(question.extension)) {
        evaluateTargetConstraint(tc, item, itemPath, itemEnv, model, isInProgress, issues);
      }
    });
  }

  return issues;
  } finally {
    activeUserInvocationTable = previousTable;
  }
}

function bindLaunchContext(
  launchContext: LaunchContextMap,
  decls: Map<string, LaunchContextDecl>,
  env: Record<string, unknown>,
  issues: ValidationIssue[],
): void {
  for (const [name, entry] of Object.entries(launchContext)) {
    if (entry.kind === 'missing') {
      issues.push(createValidationIssue({
        code: 'qr-launch-context-not-found',
        path: 'QuestionnaireResponse',
        resourceType: 'QuestionnaireResponse',
        customMessage:
          `The launch context '${name}' could not be loaded from '${entry.source}': The file was not found. ` +
          `Expressions that use it cannot be evaluated`,
        severityOverride: 'error',
      }));
      continue;
    }
    if (entry.kind === 'invalid') {
      issues.push(createValidationIssue({
        code: 'qr-launch-context-not-found',
        path: 'QuestionnaireResponse',
        resourceType: 'QuestionnaireResponse',
        customMessage:
          `The launch context '${name}' could not be loaded from '${entry.source}': ${entry.error}`,
        severityOverride: 'error',
      }));
      continue;
    }
    const actualType = typeof entry.resource.resourceType === 'string' ? entry.resource.resourceType : '';
    const decl = decls.get(name);
    if (decl && decl.types.length > 0 && !decl.types.includes(actualType)) {
      issues.push(createValidationIssue({
        code: 'qr-launch-context-wrong-type',
        path: 'QuestionnaireResponse',
        resourceType: 'QuestionnaireResponse',
        customMessage:
          `The launch context '${name}' loaded from '${entry.source ?? name}' is a ${actualType}, ` +
          `but the questionnaire declares it as ${decl.types.join(', ')}`,
        severityOverride: 'error',
      }));
      continue;
    }
    env[name] = entry.resource;
  }
}

function evaluateVariableExtensions(
  extensions: unknown,
  contextNode: unknown,
  env: Record<string, unknown>,
  model: unknown,
): void {
  for (const { name, expression: body } of parseVariableExtensions(extensions)) {
    if (findMissingEnvVar(body, env)) continue;
    try {
      const result = evalFhirPath(contextNode, body, env, model);
      env[name] = result.length === 1 ? result[0] : result;
    } catch {
      // Leave variable unbound when expression evaluation fails.
    }
  }
}

function evaluateItemEnableWhenExpression(
  item: QuestionnaireResponseItem,
  question: QuestionnaireItem,
  itemPath: string,
  env: Record<string, unknown>,
  model: unknown,
  issues: ValidationIssue[],
): void {
  for (const body of parseEnableWhenExpressions(question.extension)) {
    const missingVar = findMissingEnvVar(body, env);
    if (missingVar) {
      issues.push(createValidationIssue({
        code: 'questionnaire-sdc-expression-incomplete',
        path: itemPath,
        resourceType: 'QuestionnaireResponse',
        customMessage:
          `The enableWhen expression for the item ${question.linkId} could not be evaluated ` +
          `(it refers to %${missingVar}, which is not available when validating a QuestionnaireResponse on its own), ` +
          `so the item is treated as enabled, and its answers have not been checked against it`,
        severityOverride: 'warning',
      }));
      continue;
    }

    try {
      const trimmed = body.trimStart();
      const contextNode = trimmed === 'QuestionnaireResponse' || trimmed.startsWith('QuestionnaireResponse.')
        ? env.resource
        : item;
      const result = evalFhirPath(contextNode, body, env, model);
      const enabled = toBooleanResult(result);
      const hasAnswers = Array.isArray(item.answer) && item.answer.length > 0;
      if (!enabled && hasAnswers) {
        issues.push(createValidationIssue({
          code: 'qr-enablewhen-not-enabled',
          path: itemPath,
          resourceType: 'QuestionnaireResponse',
          customMessage: `Item has answer, even though it is not enabled (item id = '${question.linkId}')`,
          severityOverride: 'error',
        }));
      }
    } catch {
      // Skip unparseable expressions without false errors.
    }
  }
}

function evaluateTargetConstraint(
  tc: TargetConstraintDecl,
  contextNode: unknown,
  path: string,
  env: Record<string, unknown>,
  model: unknown,
  isInProgress: boolean,
  issues: ValidationIssue[],
): void {
  const missingVar = findMissingEnvVar(tc.expression, env);
  if (missingVar) {
    issues.push(createValidationIssue({
      code: 'questionnaire-sdc-expression-incomplete',
      path,
      resourceType: 'QuestionnaireResponse',
      customMessage:
        `The questionnaire's constraint ${tc.key} could not be evaluated ` +
        `(it refers to %${missingVar}, which is not available when validating a QuestionnaireResponse on its own), ` +
        `so it has not been checked`,
      severityOverride: 'warning',
    }));
    return;
  }

  try {
    const result = evalFhirPath(contextNode, tc.expression, env, model);
    if (!toBooleanResult(result)) {
      const effectiveSeverity = tc.severity === 'error' && isInProgress ? 'warning' : tc.severity;
      issues.push(createValidationIssue({
        code: 'qr-target-constraint',
        path,
        resourceType: 'QuestionnaireResponse',
        customMessage: `The questionnaire's constraint ${tc.key} is not met: ${tc.human}`,
        severityOverride: effectiveSeverity,
      }));
    }
  } catch {
    // Ignore evaluation errors in malformed expressions.
  }
}

function evalFhirPath(
  node: unknown,
  expression: string,
  env: Record<string, unknown>,
  fhirVersion: unknown,
): unknown[] {
  // SDC Questionnaire expressions routinely traverse nested item trees via `repeat(item)`.
  const sandbox = checkFhirpathSandbox(expression, { allowRepeat: true });
  if (!sandbox.ok) {
    throw new Error(`Unsafe SDC FHIRPath expression rejected: ${sandbox.reason ?? 'sandbox limit exceeded'}`);
  }
  const version = fhirVersion === 'R5' || fhirVersion === 'R6' ? fhirVersion : 'R4';
  const compiled = sdcExpressionCache.getOrCompile(expression, version);
  const out = compiled(node, env);
  return Array.isArray(out) ? out : [out];
}

function toBooleanResult(result: unknown[]): boolean {
  if (result.length === 0) return false;
  if (result.length === 1 && typeof result[0] === 'boolean') return result[0];
  return result.every(v => v !== false && v !== null && v !== undefined);
}

function findMissingEnvVar(expression: string, env: Record<string, unknown>): string | undefined {
  const stripped = expression.replace(/'(?:\\.|[^'\\])*'/g, '');
  const matches = stripped.matchAll(/%([A-Za-z_][A-Za-z0-9_]*)/g);
  for (const match of matches) {
    const varName = match[1];
    if (STANDARD_FHIRPATH_VARS.has(varName)) continue;
    if (!Object.hasOwn(env, varName)) return varName;
  }
  return undefined;
}

export type QuestionnaireAnswerConstraint = 'optionsOnly' | 'optionsOrType' | 'optionsOrString';

const QUESTIONNAIRE_ANSWER_CONSTRAINTS: ReadonlySet<string> = new Set([
  'optionsOnly',
  'optionsOrType',
  'optionsOrString',
]);

const QUESTIONNAIRE_ITEM_TYPES: ReadonlySet<string> = new Set([
  'group', 'display', 'question', 'boolean', 'decimal', 'integer', 'date', 'dateTime',
  'time', 'string', 'text', 'url', 'choice', 'open-choice', 'coding', 'attachment',
  'reference', 'quantity',
]);

export function normalizeQuestionnaireItem(item: Record<string, unknown>): QuestionnaireItem | undefined {
  if (typeof item.linkId !== 'string' || !isQuestionnaireItemType(item.type)) return undefined;

  const answerOptions = Array.isArray(item.answerOption)
    ? item.answerOption.map(normalizeAnswerOption)
    : undefined;
  const enableWhen = Array.isArray(item.enableWhen)
    ? item.enableWhen.flatMap(entry => {
        const normalized = normalizeEnableWhen(entry);
        return normalized ? [normalized] : [];
      })
    : undefined;
  const extensions = Array.isArray(item.extension)
    ? item.extension.flatMap(entry => {
        const normalized = normalizeQuestionnaireExtension(entry);
        return normalized ? [normalized] : [];
      })
    : undefined;

  const normalized: QuestionnaireItem & { answerConstraint?: QuestionnaireAnswerConstraint } = {
    linkId: item.linkId,
    type: item.type,
    ...(typeof item.text === 'string' ? { text: item.text } : {}),
    ...(typeof item.required === 'boolean' ? { required: item.required } : {}),
    ...(typeof item.repeats === 'boolean' ? { repeats: item.repeats } : {}),
    ...(typeof item.readOnly === 'boolean' ? { readOnly: item.readOnly } : {}),
    ...(typeof item.maxLength === 'number' ? { maxLength: item.maxLength } : {}),
    ...(answerOptions ? { answerOption: answerOptions } : {}),
    ...(typeof item.answerValueSet === 'string' ? { answerValueSet: item.answerValueSet } : {}),
    ...(isQuestionnaireAnswerConstraint(item.answerConstraint)
      ? { answerConstraint: item.answerConstraint }
      : {}),
    ...(enableWhen ? { enableWhen } : {}),
    ...(item.enableBehavior === 'all' || item.enableBehavior === 'any'
      ? { enableBehavior: item.enableBehavior }
      : {}),
    ...(extensions ? { extension: extensions } : {}),
    ...(Array.isArray(item.item) ? { item: item.item } : {}),
  };
  return normalized;
}

function isQuestionnaireAnswerConstraint(value: unknown): value is QuestionnaireAnswerConstraint {
  return typeof value === 'string' && QUESTIONNAIRE_ANSWER_CONSTRAINTS.has(value);
}

function isQuestionnaireItemType(value: unknown): value is QuestionnaireItem['type'] {
  return typeof value === 'string' && QUESTIONNAIRE_ITEM_TYPES.has(value);
}

function normalizeAnswerOption(value: unknown): AnswerOption {
  const option = asRecord(value);
  if (!option) return {};
  const coding = asRecord(option.valueCoding);
  const reference = asRecord(option.valueReference);
  const extensions = Array.isArray(option.extension)
    ? option.extension.flatMap(entry => {
        const extension = asRecord(entry);
        return extension && typeof extension.url === 'string'
          ? [{ url: extension.url, ...(typeof extension.valueBoolean === 'boolean' ? { valueBoolean: extension.valueBoolean } : {}) }]
          : [];
      })
    : undefined;
  return {
    ...(typeof option.valueInteger === 'number' ? { valueInteger: option.valueInteger } : {}),
    ...(typeof option.valueDate === 'string' ? { valueDate: option.valueDate } : {}),
    ...(typeof option.valueTime === 'string' ? { valueTime: option.valueTime } : {}),
    ...(typeof option.valueString === 'string' ? { valueString: option.valueString } : {}),
    ...(coding && typeof coding.code === 'string' ? { valueCoding: {
      code: coding.code,
      ...(typeof coding.system === 'string' ? { system: coding.system } : {}),
      ...(typeof coding.display === 'string' ? { display: coding.display } : {}),
    } } : {}),
    ...(reference && typeof reference.reference === 'string' ? { valueReference: { reference: reference.reference } } : {}),
    ...(extensions ? { extension: extensions } : {}),
  };
}

function normalizeEnableWhen(value: unknown): EnableWhen | undefined {
  const condition = asRecord(value);
  if (!condition || typeof condition.question !== 'string' || !isEnableWhenOperator(condition.operator)) {
    return undefined;
  }
  const coding = asRecord(condition.answerCoding);
  const quantity = asRecord(condition.answerQuantity);
  const reference = asRecord(condition.answerReference);
  return {
    question: condition.question, operator: condition.operator,
    ...(typeof condition.answerBoolean === 'boolean' ? { answerBoolean: condition.answerBoolean } : {}),
    ...(typeof condition.answerDecimal === 'number' ? { answerDecimal: condition.answerDecimal } : {}),
    ...(typeof condition.answerInteger === 'number' ? { answerInteger: condition.answerInteger } : {}),
    ...(typeof condition.answerDate === 'string' ? { answerDate: condition.answerDate } : {}),
    ...(typeof condition.answerDateTime === 'string' ? { answerDateTime: condition.answerDateTime } : {}),
    ...(typeof condition.answerTime === 'string' ? { answerTime: condition.answerTime } : {}),
    ...(typeof condition.answerString === 'string' ? { answerString: condition.answerString } : {}),
    ...(coding && typeof coding.code === 'string' ? { answerCoding: { code: coding.code, ...(typeof coding.system === 'string' ? { system: coding.system } : {}) } } : {}),
    ...(quantity && typeof quantity.value === 'number' ? { answerQuantity: { value: quantity.value, ...(typeof quantity.unit === 'string' ? { unit: quantity.unit } : {}) } } : {}),
    ...(reference && typeof reference.reference === 'string' ? { answerReference: { reference: reference.reference } } : {}),
  };
}

function isEnableWhenOperator(value: unknown): value is EnableWhen['operator'] {
  return value === 'exists' || value === '=' || value === '!=' || value === '>'
    || value === '<' || value === '>=' || value === '<=';
}

function normalizeQuestionnaireExtension(value: unknown): QuestionnaireExtension | undefined {
  const source = asRecord(value);
  if (!source) return undefined;
  const extension: QuestionnaireExtension = {};
  for (const [key, entry] of Object.entries(source)) {
    if (key !== 'url') extension[key] = entry;
  }
  if (typeof source.url === 'string') extension.url = source.url;
  return extension;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
