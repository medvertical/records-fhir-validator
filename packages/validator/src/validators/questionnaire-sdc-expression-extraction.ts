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
