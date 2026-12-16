import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function loadProfileSafe(
  sdLoader: StructureDefinitionLoader,
  url: string,
  referencingSd: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
): Promise<StructureDefinition | null> {
  try {
    return typeof sdLoader.loadReferencedProfile === 'function'
      ? await sdLoader.loadReferencedProfile(url, referencingSd, fhirVersion)
      : await sdLoader.loadProfile(url, fhirVersion);
  } catch {
    return null;
  }
}

function makeIssue(
  code: string,
  path: string,
  customMessage: string,
): ValidationIssue {
  return createValidationIssue({
    code,
    path,
    resourceType: 'StructureDefinition',
    customMessage,
    severityOverride: 'error',
  });
}

function validateRootModifierAndSummary(
  elem: ElementDefinition,
  elemPath: string,
  issuePath: string,
  baseRoot: ElementDefinition,
  isExtension: boolean,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!isExtension && typeof elem.isModifier === 'boolean') {
    const baseModifier = typeof baseRoot.isModifier === 'boolean' ? baseRoot.isModifier : false;
    if (elem.isModifier !== baseModifier) {
      issues.push(makeIssue(
        'sd-root-property-is-modifier',
        issuePath,
        `The property isModifier on the root element ${elemPath} has the value '${String(elem.isModifier)}' ` +
          `but the base has '${String(baseModifier)}': this can only be changed when the derivation is 'specialization'`,
      ));
    }
  }
  if (!isExtension && typeof elem.isModifierReason === 'string' && elem.isModifierReason.length > 0 && elem.isModifierReason !== baseRoot.isModifierReason) {
    const baseReason = typeof baseRoot.isModifierReason === 'string' ? baseRoot.isModifierReason : '(none)';
    issues.push(makeIssue(
      'sd-root-property-is-modifier-reason',
      issuePath,
      `The property isModifierReason on the root element ${elemPath} has the value '${elem.isModifierReason}' ` +
        `but the base has '${baseReason}': this can only be changed when the derivation is 'specialization'`,
    ));
  }
  if (typeof elem.isSummary === 'boolean' && elem.isSummary !== baseRoot.isSummary) {
    const baseSummary = typeof baseRoot.isSummary === 'boolean' ? String(baseRoot.isSummary) : '(none)';
    issues.push(makeIssue(
      'sd-root-property-is-summary',
      issuePath,
      `The property isSummary on the root element ${elemPath} has the value '${String(elem.isSummary)}' ` +
        `but the base has '${baseSummary}': this can only be changed when the derivation is 'specialization'`,
    ));
  }
  return issues;
}

/**
 * Validate StructureDefinition differential element properties forbidden in
 * profiles (`meaningWhenMissing`) or on root elements (`contentReference`,
 * `condition`, non-logical `meaningWhenMissing` / `orderMeaning`, and
 * `isModifier` / `isModifierReason` / `isSummary` overrides).
 */
export async function validateSdElementProperties(
  sd: StructureDefinition,
  fhirVersion: 'R4' | 'R5' | 'R6',
  sdLoader: StructureDefinitionLoader,
): Promise<ValidationIssue[]> {
  const elements = sd.differential?.element;
  if (!Array.isArray(elements) || elements.length === 0) return [];

  const issues: ValidationIssue[] = [];
  const isConstraint = sd.derivation === 'constraint';
  const isLogical = sd.kind === 'logical';
  const isExtension = sd.type === 'Extension';
  let baseRootPromise: Promise<ElementDefinition | undefined> | undefined;

  const getBaseRoot = (): Promise<ElementDefinition | undefined> => {
    if (!baseRootPromise) {
      baseRootPromise = typeof sd.baseDefinition === 'string' && sd.baseDefinition
        ? loadProfileSafe(sdLoader, sd.baseDefinition, sd, fhirVersion)
            .then(baseSd => baseSd?.snapshot?.element?.[0] ?? baseSd?.differential?.element?.[0])
        : Promise.resolve(undefined);
    }
    return baseRootPromise;
  };

  for (let i = 0; i < elements.length; i++) {
    const elem = elements[i];
    if (!isRecord(elem)) continue;
    const elemPath = typeof elem.path === 'string' ? elem.path : '';
    const isRoot = Boolean(elemPath && !elemPath.includes('.'));
    const issuePath = `StructureDefinition.differential.element[${i}]`;

    if (
      isConstraint
      && !isLogical
      && !(isExtension && isRoot)
      && typeof elem.meaningWhenMissing === 'string'
      && elem.meaningWhenMissing.length > 0
    ) {
      issues.push(makeIssue(
        'sd-profile-meaning-when-missing',
        issuePath,
        `The element definition for ${elemPath || 'unknown'} has a property meaningWhenMissing which is not allowed in a profile`,
      ));
    }

    if (!isRoot) continue;

    if (typeof elem.contentReference === 'string' && elem.contentReference.length > 0) {
      issues.push(makeIssue(
        'sd-root-property-content-reference',
        issuePath,
        `The property contentReference is not allowed on the root element ${elemPath}`,
      ));
    }
    if (Array.isArray(elem.condition) && elem.condition.length > 0) {
      issues.push(makeIssue(
        'sd-root-property-condition',
        issuePath,
        `The property condition is not allowed on the root element ${elemPath}`,
      ));
    }
    if (!isLogical && !isConstraint && typeof elem.meaningWhenMissing === 'string' && elem.meaningWhenMissing.length > 0) {
      issues.push(makeIssue(
        'sd-root-property-meaning-when-missing',
        issuePath,
        `The property meaningWhenMissing is not allowed on the root element ${elemPath}`,
      ));
    }
    if (!isLogical && typeof elem.orderMeaning === 'string' && elem.orderMeaning.length > 0) {
      issues.push(makeIssue(
        'sd-root-property-order-meaning',
        issuePath,
        `The property orderMeaning is not allowed on the root element ${elemPath}`,
      ));
    }

    if (isConstraint && (typeof elem.isModifier === 'boolean'
      || (typeof elem.isModifierReason === 'string' && elem.isModifierReason.length > 0)
      || typeof elem.isSummary === 'boolean')) {
      const baseRoot = await getBaseRoot();
      if (baseRoot) {
        issues.push(...validateRootModifierAndSummary(elem, elemPath, issuePath, baseRoot, isExtension));
      }
    }
  }

  return issues;
}
