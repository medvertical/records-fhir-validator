import { resolveCodeSystemVersion } from './terminology-config-snapshot.js';
import { assessProviderDisplay } from './built-in-terminology-provider.js';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import {
  type CodeBindingOutcome,
  type TerminologyResolutionConfig,
  type ValueSet,
} from './valueset-types.js';
import { assessLocalDisplay, displayUnverifiedIssue, displayUnverifiedMessage } from './valueset-display-authority.js';
import { isAssertableCodeSystem } from './valueset-code-system-rules.js';
import type { ValueSetCache } from './valueset-cache.js';
import type { ValueSetPackageLoader } from './valueset-package-loader.js';
import {
  buildDisplayMismatchFixHint,
  resourceTypeFromElementPath,
  type BindingStrength,
  type CodeInfo,
} from './valueset-display-utils.js';
import type { FhirVersion } from './valueset-expansion-cache-key.js';
import { matchesBoundValueSetDisplay } from './valueset-bound-display.js';
import { matchesValueSetExpansionDisplay } from './valueset-contained-resolver.js';
import {
  canDelegateExternalDisplay,
  findDisplayConcept,
  resolveDisplayDefinitions,
} from './valueset-display-definition-resolver.js';

type DisplayContext = Parameters<typeof validateDisplayMatchesCodeSystem>[4];

export async function validateDisplaysForCodeInfos(
  rawCode: unknown,
  codeInfos: CodeInfo[],
  valueSetUrl: string,
  elementPath: string,
  context: Omit<DisplayContext, 'resolveMembership'> & {
    resolveMembership: (codeInfo: CodeInfo, version?: string) => Promise<CodeBindingOutcome>;
  },
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  for (const codeInfo of codeInfos) {
    const issue = await validateDisplayMatchesCodeSystem(rawCode, codeInfo, valueSetUrl, elementPath, {
      ...context, resolveMembership: version => context.resolveMembership(codeInfo, version),
    });
    if (issue) issues.push(issue);
  }
  return issues;
}

export async function validateDisplayMatchesCodeSystem(
  rawCode: unknown,
  codeInfo: CodeInfo,
  valueSetUrl: string,
  elementPath: string,
  context: {
    bindingStrength?: BindingStrength;
    profileUrl?: string;
    displayLanguage?: string;
    defaultCodeSystemVersions?: Record<string, string>;
    resolutionConfig?: TerminologyResolutionConfig;
    resolveMembership?: (version?: string) => Promise<CodeBindingOutcome>;
    fhirVersion?: FhirVersion;
    cache: ValueSetCache;
    packageLoader: ValueSetPackageLoader;
    containedValueSet?: ValueSet;
  },
): Promise<ValidationIssue | null> {
  if (!codeInfo.system || !codeInfo.display) return null;
  const actualDisplay = codeInfo.display;

  const definitions = await resolveDisplayDefinitions(codeInfo, valueSetUrl, context);
  const assessments = definitions.flatMap(({ codeSystem, provider, membership, codeRejected, version }) => {
    if (codeRejected) return [];
    if (provider) return membership === 'invalid' ? [] : [membership !== 'unverified'
      ? assessProviderDisplay(provider, codeInfo.code, actualDisplay, context.displayLanguage)
      : { outcome: 'unverified' as const, displays: [] }];
    const concept = codeSystem && isAssertableCodeSystem(codeSystem)
      ? findDisplayConcept(codeSystem, codeInfo.code) : null;
    if (membership === 'invalid' || (codeSystem?.content === 'complete' && !concept)) return [];
    const assessment = concept && codeSystem && membership !== 'unverified'
      ? assessLocalDisplay(codeSystem, concept, actualDisplay, context.displayLanguage)
      : { outcome: 'unverified' as const, displays: [] };
    if (assessment.outcome === 'mismatch' && codeSystem && canDelegateExternalDisplay(codeSystem, version, context)) {
      return [{ outcome: 'unverified' as const, displays: [] }];
    }
    return [assessment];
  });
  if (definitions.length > 0 && assessments.length === 0) return null;
  if (assessments.some(assessment => assessment.outcome === 'accepted')) return null;
  if (context.containedValueSet && matchesValueSetExpansionDisplay(context.containedValueSet, codeInfo, context.displayLanguage)) {
    return null;
  }
  if (assessments.every(assessment => assessment.outcome === 'unverified')
    && await matchesBoundValueSetDisplay({ codeInfo, reference: valueSetUrl,
      requestedVersion: codeInfo.version ?? resolveCodeSystemVersion(context, codeInfo.system),
      displayLanguage: context.displayLanguage, fhirVersion: context.fhirVersion,
      loader: context.packageLoader, resolveMembership: context.resolveMembership,
      selectedValueSet: context.containedValueSet })) return null;
  const displayPath = resolveDisplayPath(rawCode, elementPath, codeInfo);
  if (assessments.length === 0 || assessments.some(assessment => assessment.outcome === 'unverified')) {
    return displayUnverifiedIssue(codeInfo, displayPath, displayUnverifiedMessage(codeInfo, context.displayLanguage),
      assessments.some(assessment => 'defaultMatch' in assessment && assessment.defaultMatch) ? 'information' : 'warning',
      context.displayLanguage, context.profileUrl, { valueSet: valueSetUrl, bindingStrength: context.bindingStrength,
        localDisplayAuthority: definitions.some(candidate => Boolean(candidate.provider)
          || (Boolean(candidate.codeSystem) && isAssertableCodeSystem(candidate.codeSystem!)
            && !canDelegateExternalDisplay(candidate.codeSystem!, candidate.version, context))),
        requestedCodeSystemVersions: definitions.map(candidate => candidate.version ?? null) });
  }
  const expectedDisplay = assessments.flatMap(assessment => assessment.displays)[0];
  if (!expectedDisplay) return null;
  return createValidationIssue({
    code: 'terminology-display-mismatch',
    path: displayPath,
    resourceType: resourceTypeFromElementPath(elementPath),
    profile: context.profileUrl,
    customMessage:
      (assessments.some(assessment => 'inactiveMatch' in assessment && assessment.inactiveMatch)
        ? `Inactive Display Name '${actualDisplay}' for ${codeInfo.system}#${codeInfo.code}. `
        : `Wrong Display Name '${actualDisplay}' for ${codeInfo.system}#${codeInfo.code}. `) +
      `Valid display is '${expectedDisplay}'`,
    // The display is held to the code system, not to the binding: the
    // reference validator reports a wrong display as an error at any strength.
    severityOverride: 'error',
    aspectOverride: 'terminology',
    details: {
      code: codeInfo.code,
      system: codeInfo.system,
      display: actualDisplay,
      expectedDisplay,
      valueSet: valueSetUrl,
      ...(context.bindingStrength ? { bindingStrength: context.bindingStrength } : {}),
      fixHint: buildDisplayMismatchFixHint(codeInfo, expectedDisplay),
    },
  });
}

function resolveDisplayPath(rawCode: unknown, elementPath: string, codeInfo: CodeInfo): string {
  const code = rawCode !== null && typeof rawCode === 'object' && !Array.isArray(rawCode)
    ? rawCode as Record<string, unknown>
    : undefined;
  if (Array.isArray(code?.coding)) {
    return `${elementPath}.coding[${codeInfo.codingIndex ?? 0}].display`;
  }
  return `${elementPath}.display`;
}
