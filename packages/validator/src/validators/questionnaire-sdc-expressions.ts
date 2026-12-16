/**
 * SDC Questionnaire Expression Validator
 *
 * Evaluates Questionnaire-level and item-level FHIRPath expressions against a
 * QuestionnaireResponse:
 *  - `sdc-questionnaire-launchContext` (validating supplied launchContext inputs)
 *  - `sdc-questionnaire-enableWhenExpression`
 *  - `variable` extensions
 *  - `targetConstraint` extensions (root and item-level, status='in-progress' downgrade)
 */

import fhirpath from 'fhirpath';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { getFhirPathModel } from '../core/fhirpath-context.js';
import { buildUserInvocationTable } from './fhirpath-custom-functions.js';
import { VersionedExpressionCache } from './fhirpath-expression-cache-core.js';
import type { QuestionnaireItem, QuestionnaireResponseItem } from './questionnaire-types.js';
import { visitQuestionnaireResponseItems } from './questionnaire-response-traversal.js';
import {
  type LaunchContextDecl,
  type TargetConstraintDecl,
  parseEnableWhenExpressions,
  parseLaunchContextDecls,
  parseTargetConstraints,
  parseVariableExtensions,
} from './questionnaire-sdc-expression-extraction.js';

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
