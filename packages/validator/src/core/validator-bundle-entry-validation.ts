import type { ValidationIssue } from '@records-fhir/validation-types';
import type { ProfileCache } from '../cache/profile-cache.js';
import type { StructureDefinitionLoader } from './structure-definition-loader.js';
import type { SnapshotGenerator } from './snapshot-generator.js';
import { buildBundleDocumentContextIssues, type BundleDocumentContextChildResult } from './bundle-document-context.js';
import { loadProfileWithSnapshot } from './profile-loader-utils.js';
import {
  createBundleEntryDiscriminatedProfileResolver,
  getBundleEntryAlternativeProfiles,
  getBundleEntryRequiredProfile,
} from './bundle-entry-slice-definitions.js';
import { validateSingleEntryAlternativeProfiles } from './bundle-entry-alternative-profiles.js';
import { isFhirResource, type FhirResource } from './fhir-resource.js';
import { validateBundleCompositionTargets } from './bundle-composition-target-validation.js';
import { getDeclaredProfiles } from './declared-profile-utils.js';
import { resolveBundleEntryRuleProfiles, type BundleValidationRule } from './bundle-validation-rules.js';
import type { SupportingResourceRegistry } from './supporting-resource-registry.js';
import { getImplementationGuideGlobalProfile } from './implementation-guide-conformance.js';
import { carryPatientNarrativeOrigins } from './patient-narrative-issue-reconciliation.js';
import {
  createBundleEntryValidationFailureIssue,
  mapBundleEntryIssues,
} from './bundle-entry-validation-output.js';

export interface BundleEntryValidationDeps {
  sdLoader: StructureDefinitionLoader;
  profileCache: ProfileCache;
  snapshotGenerator: SnapshotGenerator;
  maxDepth: number;
  bundleProfileUrl?: string;
  bundleRules?: ReadonlyArray<BundleValidationRule>;
  supportingResources?: SupportingResourceRegistry;
  governChildIssues?: (issues: ValidationIssue[]) => ValidationIssue[];
  structuralExecutor: {
    validateResourceIdAndArrays(resource: FhirResource, contextQuestionnaire?: unknown,
      options?: { enclosingBundle?: Record<string, unknown> }): ValidationIssue[];
  };
  validateResource(
    resource: FhirResource,
    profileUrl: string | undefined,
    fhirVersion: 'R4' | 'R5' | 'R6',
    skipEmbeddedValidation?: boolean,
  ): Promise<ValidationIssue[]>;
  validateNestedBundleEntries(
    bundle: FhirResource,
    fhirVersion: 'R4' | 'R5' | 'R6',
    recursionDepth: number,
  ): Promise<ValidationIssue[]>;
}

export async function validateBundleEntryResources(
  bundle: FhirResource,
  fhirVersion: 'R4' | 'R5' | 'R6',
  recursionDepth: number,
  deps: BundleEntryValidationDeps,
): Promise<ValidationIssue[]> {
  const out: ValidationIssue[] = [];
  const originSources: ValidationIssue[][] = [];
  const childResults: BundleDocumentContextChildResult[] = [];
  const entries = Array.isArray(bundle.entry) ? bundle.entry : [];
  if (entries.length === 0) return out;

  const bundleProfileUrl = deps.bundleProfileUrl
    ?? getDeclaredProfile(bundle)
    ?? 'http://hl7.org/fhir/StructureDefinition/Bundle';
  const bundleStructureDef = await loadProfileWithSnapshot(
    deps.sdLoader, deps.profileCache, deps.snapshotGenerator, bundleProfileUrl, fhirVersion,
  ) ?? undefined;
  const resolveDiscriminatedSliceProfile = await createBundleEntryDiscriminatedProfileResolver(
    bundleStructureDef, url => deps.sdLoader.loadProfile(url, fhirVersion),
  );

  for (let i = 0; i < entries.length; i++) {
    const entry = asRecord(entries[i]);
    const entryResource = entry?.resource;
    if (!isFhirResource(entryResource)) continue;

    // Let the nested validator infer profiles so it retains code-inferred provenance.
    const declaredProfile = getDeclaredProfile(entryResource);
    const alternativeProfiles = declaredProfile ? [] : getBundleEntryAlternativeProfiles(entryResource.resourceType, bundleStructureDef);
    let profileUrl = declaredProfile
      || getBundleEntryRequiredProfile({ entryResource, resourceType: entryResource.resourceType }, bundleStructureDef)
      || resolveDiscriminatedSliceProfile?.(entry!, entryResource.resourceType)
      || getImplementationGuideGlobalProfile(entryResource.resourceType, deps.supportingResources)
      || undefined;

    const ruleProfiles = resolveBundleEntryRuleProfiles(entries, i, entryResource.resourceType, deps.bundleRules);
    let entryIssues: ValidationIssue[];
    try {
      entryIssues = await validateEntryResourceProfiles({
        entryResource,
        profileUrl,
        alternativeProfiles,
        ruleProfiles,
        fhirVersion,
        validateResource: deps.validateResource,
        onOriginIssues: origin => originSources.push(origin),
        onSelectedProfile: selected => { profileUrl = selected; },
      });
      entryIssues.push(...deps.structuralExecutor.validateResourceIdAndArrays(entryResource, undefined, { enclosingBundle: bundle }));
      if (entryResource.resourceType === 'Bundle' && recursionDepth + 1 < deps.maxDepth) {
        const nestedIssues = await deps.validateNestedBundleEntries(entryResource, fhirVersion, recursionDepth + 1);
        originSources.push(nestedIssues);
        entryIssues.push(...nestedIssues);
      }
    } catch {
      const failureIssue = createBundleEntryValidationFailureIssue(i, entryResource.resourceType);
      out.push(failureIssue);
      childResults.push({
        index: i,
        entryResource,
        resourceType: entryResource.resourceType,
        issues: [failureIssue],
      });
      continue;
    }

    const mappedIssues = mapBundleEntryIssues(entryIssues, {
      entryIndex: i,
      resourceType: entryResource.resourceType,
      resourceId: typeof entryResource.id === 'string' && entryResource.id
        ? entryResource.id
        : undefined,
    });
    out.push(...mappedIssues.parentIssues);

    childResults.push({
      index: i,
      entryResource,
      resourceType: entryResource.resourceType,
      issues: deps.governChildIssues ? deps.governChildIssues(mappedIssues.childIssues) : mappedIssues.childIssues,
      validatedProfile: profileUrl,
      structureDef: entryResource.resourceType === 'Composition'
        ? await loadProfileWithSnapshot(
          deps.sdLoader,
          deps.profileCache,
          deps.snapshotGenerator,
          profileUrl ?? `http://hl7.org/fhir/StructureDefinition/${entryResource.resourceType}`,
          fhirVersion,
        ) ?? undefined
        : undefined,
    });
  }

  const additional = await validateBundleCompositionTargets(bundle, childResults, async (resource, profile) => {
    if (!isFhirResource(resource)) throw new Error('Bundle target is not a FHIR resource');
    const structureDef = await loadProfileWithSnapshot(
      deps.sdLoader, deps.profileCache, deps.snapshotGenerator, profile, fhirVersion,
    );
    if (structureDef?.type && structureDef.type !== resource.resourceType) {
      return { issues: [], resourceType: structureDef.type };
    }
    const issues = await deps.validateResource(resource, profile, fhirVersion, true);
    return { issues, resourceType: structureDef?.type, value: issues };
  });
  for (const { child, assessment } of additional) {
    originSources.push(assessment.issues);
    out.push(...mapBundleEntryIssues(assessment.issues, {
      entryIndex: child.index, resourceType: child.resourceType,
      resourceId: typeof child.entryResource.id === 'string' ? child.entryResource.id : undefined,
    }).parentIssues);
  }
  out.push(...buildBundleDocumentContextIssues(bundle, childResults, bundleStructureDef));
  return carryPatientNarrativeOrigins(originSources, out);
}

async function validateEntryResourceProfiles(params: {
  entryResource: FhirResource;
  profileUrl: string | undefined;
  alternativeProfiles: string[];
  ruleProfiles: string[];
  fhirVersion: 'R4' | 'R5' | 'R6';
  validateResource: BundleEntryValidationDeps['validateResource'];
  onOriginIssues: (issues: ValidationIssue[]) => void;
  onSelectedProfile: (profileUrl: string | undefined) => void;
}): Promise<ValidationIssue[]> {
  const { entryResource, alternativeProfiles, ruleProfiles, fhirVersion, validateResource, onOriginIssues, onSelectedProfile } = params;
  const entryIssues: ValidationIssue[] = [];
  if (alternativeProfiles.length > 1) {
    const outcome = await validateSingleEntryAlternativeProfiles({
      resourceType: entryResource.resourceType,
      alternativeProfiles,
      validateProfile: p => validateResource(entryResource, p, fhirVersion, false),
    });
    onSelectedProfile(outcome.profileUrl);
    onOriginIssues(outcome.issues);
    entryIssues.push(...outcome.issues);
    for (const extraProfile of ruleProfiles) {
      const extraIssues = await validateResource(entryResource, extraProfile, fhirVersion, true);
      onOriginIssues(extraIssues);
      entryIssues.push(...extraIssues);
    }
    return entryIssues;
  }

  const candidates = [...new Set([params.profileUrl, ...getDeclaredProfiles(entryResource), ...ruleProfiles])];
  const explicitProfiles = candidates.filter((p): p is string => Boolean(p));
  const profiles: Array<string | undefined> = explicitProfiles.length > 0 ? explicitProfiles : [undefined];
  onSelectedProfile(params.profileUrl ?? explicitProfiles[0]);
  for (const [index, profile] of profiles.entries()) {
    const profileIssues = await validateResource(entryResource, profile, fhirVersion, index > 0);
    onOriginIssues(profileIssues);
    entryIssues.push(...profileIssues);
  }
  return entryIssues;
}

function getDeclaredProfile(resource: Record<string, unknown>): string | undefined {
  const meta = asRecord(resource.meta);
  return Array.isArray(meta?.profile)
    ? meta.profile.find((profile): profile is string => typeof profile === 'string')
    : typeof meta?.profile === 'string'
      ? meta.profile
      : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
