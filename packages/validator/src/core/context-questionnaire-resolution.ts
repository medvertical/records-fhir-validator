import type { ValidationIssue } from '@records-fhir/validation-types';
import type { BundleCanonicalResolver } from './multi-aspect-bundle-entry-validation.js';
import type { QuestionnaireContextRegistry } from './questionnaire-context-registry.js';
import { getProfileSource, getProfileSourcePackageDirectories, type ProfileSourceContext } from '../persistence/index.js';
import { getActiveExampleUrlPackageScope } from '../validators/type-validator.js';
import { resolveValueSetPackageDirectories } from '../validators/valueset-package-resource-access.js';
import { findResourceByCanonicalScan, findResourceInPackages, ValueSetPackageIndexCache } from '../validators/valueset-package-search.js';

type FhirResource = Record<string, unknown>;

const questionnaireIndex = new ValueSetPackageIndexCache({ byResourceType: true });

export async function resolveContextQuestionnaire(
  response: unknown,
  registry: QuestionnaireContextRegistry | undefined,
  context: ProfileSourceContext,
  resolveBundleCanonical?: BundleCanonicalResolver | null,
): Promise<FhirResource | undefined> {
  const bundleLocal = resolveBundleLocalQuestionnaire(response, resolveBundleCanonical);
  if (bundleLocal) return bundleLocal;
  const registered = registry?.resolveForResponse(response);
  if (registered) return registered;
  if (!isRecord(response) || response.resourceType !== 'QuestionnaireResponse') return undefined;
  if (typeof response.questionnaire !== 'string' || response.questionnaire.trim().length === 0) {
    return undefined;
  }

  const [canonicalUrl, version] = response.questionnaire.split('|');
  if (!canonicalUrl) return undefined;
  // An unversioned canonical is read in the release of the IG whose profile
  // the response declares: a US Core 7.0.0 response answers the 7.0.0
  // Questionnaire, whose items a later release may have reworded.
  const declaredRelease = version ? undefined : declaredIgRelease(response, canonicalUrl);
  if (declaredRelease) {
    const pinned = await findQuestionnaire(canonicalUrl, declaredRelease, context);
    if (pinned) return pinned;
  }
  return findQuestionnaire(canonicalUrl, version || undefined, context);
}

async function findQuestionnaire(
  canonicalUrl: string,
  version: string | undefined,
  context: ProfileSourceContext,
): Promise<FhirResource | undefined> {
  const source = getProfileSource();
  const hosted = source.findCanonicalResource
    ? await source.findCanonicalResource(canonicalUrl, 'Questionnaire', version, context)
      .catch(() => null)
    : null;
  if (isMatchingQuestionnaire(hosted, canonicalUrl, version)) return hosted;

  // An IG ships its Questionnaires like its profiles; the reference validator
  // judges a response against the one it loaded with the IG, and its fetcher
  // also finds an IG example by the id the canonical ends in.
  // Search active profile-source package directories (e.g. pinned IG views)
  // before falling back to the unpinned user cache so newer unrelated IG
  // releases in ~/.fhir/packages cannot hijack an older IG's Questionnaires.
  const major = context.fhirVersion?.slice(1);
  const id = canonicalUrl.slice(canonicalUrl.lastIndexOf('/') + 1);
  const scopedDirectories = Array.from(new Set([
    ...(getActiveExampleUrlPackageScope()?.packageDirectories ?? []),
    ...getProfileSourcePackageDirectories(),
  ]));
  const findInDirectories = async (dirs: string[]): Promise<PackagedQuestionnaire | null> => {
    if (dirs.length === 0) return null;
    return await findResourceByCanonicalScan<PackagedQuestionnaire>(
      dirs, canonicalUrl, 'Questionnaire', major, version, questionnaireIndex,
    ).catch(() => null) ?? (FHIR_ID.test(id)
      ? await findResourceInPackages<PackagedQuestionnaire>(
        dirs, canonicalUrl, [`example/Questionnaire-${id}.json`], major, version,
      ).catch(() => null)
      : null);
  };
  const packaged = (await findInDirectories(scopedDirectories))
    ?? (await findInDirectories(resolveValueSetPackageDirectories()));
  return isMatchingQuestionnaire(packaged, canonicalUrl, version) ? packaged : undefined;
}

/** The release of a versioned profile the response declares from the Questionnaire's own IG. */
function declaredIgRelease(response: FhirResource, questionnaireUrl: string): string | undefined {
  const igBase = questionnaireUrl.replace(/\/Questionnaire\/[^/]+$/, '');
  if (igBase === questionnaireUrl) return undefined;
  const meta = isRecord(response.meta) ? response.meta : undefined;
  const profiles = Array.isArray(meta?.profile) ? meta.profile : [];
  for (const profile of profiles) {
    if (typeof profile !== 'string') continue;
    const [profileUrl, release] = profile.split('|');
    if (release && profileUrl.replace(/\/StructureDefinition\/[^/]+$/, '') === igBase) return release;
  }
  return undefined;
}

type PackagedQuestionnaire = FhirResource & { url?: string; version?: string };

/** The id names a file, so it must be a FHIR id and nothing that leaves the package. */
const FHIR_ID = /^[A-Za-z0-9\-.]{1,64}$/;

/**
 * The Bundle carrying the response is the most specific context there is, so
 * a Questionnaire in it wins over registered and package copies. A contained
 * (`#id`) reference belongs to the response itself and stays with the
 * registry's contained lookup.
 */
function resolveBundleLocalQuestionnaire(
  response: unknown,
  resolve: BundleCanonicalResolver | null | undefined,
): FhirResource | undefined {
  if (!resolve || !isRecord(response) || response.resourceType !== 'QuestionnaireResponse') {
    return undefined;
  }
  if (typeof response.questionnaire !== 'string') return undefined;
  const canonical = response.questionnaire.trim();
  if (!canonical || canonical.startsWith('#')) return undefined;
  return resolve(canonical, 'Questionnaire') ?? undefined;
}

function isMatchingQuestionnaire(
  resource: Record<string, unknown> | null,
  canonicalUrl: string,
  version: string | undefined,
): resource is FhirResource {
  if (!resource || resource.resourceType !== 'Questionnaire') return false;
  if (resource.url !== canonicalUrl) return false;
  return !version || resource.version === version;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type EngineFhirVersion = 'R4' | 'R5' | 'R6';

export function withIssueSchemaVersion<T extends ValidationIssue>(
  issue: T,
  fhirVersion: EngineFhirVersion,
): T {
  return {
    ...issue,
    schemaVersion: fhirVersion,
  };
}

export function withIssuesSchemaVersion<T extends ValidationIssue>(
  issues: T[],
  fhirVersion: EngineFhirVersion,
): T[] {
  return issues.map(issue => withIssueSchemaVersion(issue, fhirVersion));
}
