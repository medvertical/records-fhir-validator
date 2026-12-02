/**
 * Advisor Rule Importers — convert gematik RefV YAML v2.0/v3.x and
 * Firely Quality Control rule formats into AdvisorRule definitions.
 */

import type { AdvisorRule } from '@records-fhir/validation-types';
import { resolveHapiMessageIdCodes } from '../validation-pack/hapi-message-id-map.js';
import { normalizeSeverityForMatch } from './advisor-rule-matcher.js';

export interface GematikPluginYaml {
  configSpecVersion?: '2.0' | '3.0' | string;
  fhirPackage?: Array<{ packageName: string; packageVersion: string }>;
  validationMessageTransformations?: GematikTransformation[];
  validationOptions?: {
    validationMessagesFilterStrategy?: string;
    profileValidityPeriodCheckStrategy?: string;
    recursiveModePolicy?: string;
    messageTransformations?: GematikTransformation[];
  };
}

export interface GematikTransformation {
  severityLevelFrom: string;
  severityLevelTo: string;
  locatorString?: string;
  messageId?: string;
  messageLocationRegex?: string;
}

export function convertGematikRules(gematik: GematikPluginYaml): AdvisorRule[] {
  const transformations = [
    ...(gematik.validationMessageTransformations ?? []),
    ...(gematik.validationOptions?.messageTransformations ?? []),
  ];
  return transformations.map((t, i) => {
    const fromSeverity = normalizeSeverityForMatch(t.severityLevelFrom);
    const toSeverity = normalizeSeverityForMatch(t.severityLevelTo);
    return {
      id: `gematik-${i + 1}`,
      action: toSeverity === 'ignore' ? 'suppress' as const : 'override-severity' as const,
      match: {
        severity: fromSeverity,
        ...(t.locatorString ? { message: t.locatorString } : {}),
        ...(t.messageLocationRegex ? { pathRegex: t.messageLocationRegex } : {}),
        ...(t.messageId ? { code: resolveHapiMessageIdCodes(t.messageId) } : {}),
      },
      transform: toSeverity !== 'ignore' ? { severity: toSeverity as 'error' | 'warning' | 'information' } : undefined,
      reason: `Imported from gematik plugin (transformation ${i + 1})`,
      origin: 'pack' as const,
      enabled: true,
    };
  });
}

export interface FirelyQCRule {
  action: 'suppress' | 'error';
  issue?: string;
  expression?: string;
}

export function convertFirelyQCRules(rules: FirelyQCRule[]): AdvisorRule[] {
  return rules.map((r, i) => ({
    id: `firely-qc-${i + 1}`,
    action: r.action === 'suppress' ? 'suppress' as const : 'override-severity' as const,
    match: { ...(r.issue ? { code: r.issue } : {}), ...(r.expression ? { message: r.expression } : {}) },
    transform: r.action === 'error' ? { severity: 'error' as const } : undefined,
    reason: `Imported from Firely QC rule ${i + 1}`,
    enabled: true,
  }));
}
