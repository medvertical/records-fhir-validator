import fhirpath from 'fhirpath';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { getFhirPathModel } from '../core/fhirpath-context.js';
import { isFhirResource, isRecord } from '../core/fhir-resource.js';
import { createValidationIssue } from '../issues/index.js';
import { profileBusinessDate } from '../validators/profile-business-date.js';
import { FhirPathDecimalInput } from '../validators/fhirpath-decimal-input.js';
import type {
  CompiledDependencyList,
  CompiledPackSelector,
  CompiledValidationPack,
} from './compiled-validation-pack-schema.js';
import type { ValidationPackPolicyConfig } from './validation-pack-policy.js';

export interface SupportedProfileMatch {
  canonical: string;
  matchedVersion: string;
  dependencyLists: string[];
  creationDateLocator?: string;
}

export function matchSupportedProfileVersion(
  declaredProfile: string,
  supportedProfiles: CompiledValidationPack['supportedProfiles'],
): SupportedProfileMatch | null {
  const [canonical, declaredVersion] = declaredProfile.split('|');
  const entry = supportedProfiles[canonical];
  if (!entry) return null;
  const versions = entry.profileVersions;
  if (declaredVersion) {
    if (Object.hasOwn(versions, declaredVersion)) {
      return { canonical, matchedVersion: declaredVersion, ...versions[declaredVersion] };
    }
    const prefixMatch = Object.keys(versions).find(
      candidate => candidate !== '0.0.0' && declaredVersion.startsWith(`${candidate}.`),
    );
    if (prefixMatch) {
      return { canonical, matchedVersion: prefixMatch, ...versions[prefixMatch] };
    }
    const reverseMinorMatch = Object.keys(versions).find(
      candidate => candidate !== '0.0.0' && candidate.startsWith(`${declaredVersion}.`),
    );
    if (reverseMinorMatch) {
      return { canonical, matchedVersion: reverseMinorMatch, ...versions[reverseMinorMatch] };
    }
  }
  if (Object.hasOwn(versions, '0.0.0')) {
    return { canonical, matchedVersion: '0.0.0', ...versions['0.0.0'] };
  }
  return null;
}

export function evaluateSupportedProfilePolicy(
  resource: unknown,
  profileUrl: string,
  config: ValidationPackPolicyConfig | undefined,
): ValidationIssue | null {
  if (!config) return null;
  const resourceType = isFhirResource(resource) ? resource.resourceType : 'Unknown';
  const declared = extractDeclaredProfiles(resource);
  const baseProfileUrl = `http://hl7.org/fhir/StructureDefinition/${resourceType}`;

  if (config.policy.requireDeclaredProfile && declared.length === 0 && (!profileUrl || profileUrl === baseProfileUrl)) {
    return createValidationIssue({
      code: 'validation-pack-profile-required',
      path: `${resourceType}.meta.profile`,
      resourceType,
      profile: profileUrl,
      severityOverride: 'error',
      aspectOverride: 'profile',
      ruleId: `pack:${config.packId}:require-declared-profile`,
      customMessage: `FHIR resources without a referenced profile in meta.profile are unsupported by validation module '${config.packId}' (${config.packVersion})`,
      details: {
        reason: 'missing-declared-profile',
        state: 'incomplete',
        packId: config.packId,
        packVersion: config.packVersion,
      },
    });
  }

  if (config.policy.unknownProfilePolicy !== 'unsupported') return null;
  const supported = config.supportedProfiles;
  if (!supported || Object.keys(supported).length === 0) return null;
  const candidates = declared.length > 0 ? declared : [profileUrl];
  if (candidates.some(candidate => matchSupportedProfileVersion(candidate, supported) !== null)) {
    return null;
  }

  return createValidationIssue({
    code: 'validation-pack-unsupported-profile',
    path: `${resourceType}.meta.profile`,
    resourceType,
    profile: profileUrl,
    severityOverride: 'error',
    aspectOverride: 'profile',
    ruleId: `pack:${config.packId}:supported-profile`,
    customMessage: `Profile '${profileUrl}' is not supported by validation module '${config.packId}' (${config.packVersion})`,
    details: {
      reason: 'unsupported-profile',
      state: 'unsupported',
      packId: config.packId,
      packVersion: config.packVersion,
      declaredProfiles: declared,
    },
  });
}

export function matchesPackSelector(
  selector: CompiledPackSelector | undefined,
  supportedProfiles: CompiledValidationPack['supportedProfiles'],
  resource: unknown,
): boolean {
  if (!isFhirResource(resource)) return false;
  const declared = extractDeclaredProfiles(resource);

  if (Object.keys(supportedProfiles).length > 0) {
    if (declared.some(profile => matchSupportedProfileVersion(profile, supportedProfiles) !== null)) {
      return true;
    }
  }
  if (!selector) return false;
  if (selector.matchAll) return true;

  if (selector.profileCanonicals?.length) {
    const allowed = new Set(selector.profileCanonicals);
    if (declared.some(profile => allowed.has(profile) || allowed.has(profile.split('|', 1)[0]))) {
      return true;
    }
  }
  if (selector.profilePrefixes?.length) {
    if (declared.some(profile => selector.profilePrefixes!.some(prefix => profile.startsWith(prefix)))) {
      return true;
    }
  }
  if (selector.resourceTypes?.length && selector.resourceTypes.includes(resource.resourceType)) {
    return true;
  }
  return false;
}

/**
 * Resolve all eligible dependencyLists for a resource according to gematik RefV
 * semantics (supportedProfiles + creationDateLocator + validFrom/validTill).
 * Multiple eligible lists use OR semantics: valid if >= 1 list validates cleanly.
 */
export function resolveCandidateDependencyLists(
  pack: CompiledValidationPack,
  resource: unknown,
): {
  status: 'matched' | 'unsupported' | 'outside-validity';
  dependencyLists: CompiledDependencyList[];
  businessDate?: string | null;
  matchedProfile?: string;
} {
  const depById = new Map(pack.dependencyLists.map(dep => [dep.id, dep]));
  const supported = pack.supportedProfiles;
  if (Object.keys(supported).length === 0) {
    return { status: 'matched', dependencyLists: [...pack.dependencyLists] };
  }

  for (const profile of extractDeclaredProfiles(resource)) {
    const match = matchSupportedProfileVersion(profile, supported);
    if (!match) continue;
    const candidates = match.dependencyLists
      .map(id => depById.get(id))
      .filter((entry): entry is CompiledDependencyList => entry !== undefined);
    if (!match.creationDateLocator) {
      return { status: 'matched', dependencyLists: candidates, matchedProfile: profile };
    }
    const businessDate = evaluateCreationDateLocator(resource, match.creationDateLocator, pack.fhirVersion, pack.timeZone);
    if (!businessDate) {
      return { status: 'matched', dependencyLists: candidates, businessDate: null, matchedProfile: profile };
    }
    const inWindow = candidates.filter(dep =>
      (!dep.validFrom || businessDate >= dep.validFrom) && (!dep.validTill || businessDate <= dep.validTill),
    );
    if (inWindow.length === 0) {
      return { status: 'outside-validity', dependencyLists: [], businessDate, matchedProfile: profile };
    }
    return { status: 'matched', dependencyLists: inWindow, businessDate, matchedProfile: profile };
  }

  return pack.policy.unknownProfilePolicy === 'unsupported'
    ? { status: 'unsupported', dependencyLists: [] }
    : { status: 'matched', dependencyLists: [...pack.dependencyLists] };
}

function extractDeclaredProfiles(resource: unknown): string[] {
  if (!isFhirResource(resource) || !isRecord(resource.meta) || !Array.isArray(resource.meta.profile)) {
    return [];
  }
  return resource.meta.profile.filter((entry): entry is string => typeof entry === 'string');
}

function evaluateCreationDateLocator(
  resource: unknown,
  expression: string,
  fhirVersion: 'R4' | 'R5' | 'R6',
  timeZone: string,
): string | null {
  if (!isFhirResource(resource)) return null;
  try {
    const compiled = fhirpath.compile(expression, getFhirPathModel(fhirVersion), { async: false });
    const values = compiled(new FhirPathDecimalInput(fhirVersion).project(resource), {}, { traceFn() {} });
    if (!Array.isArray(values) || values.length !== 1) return null;
    return profileBusinessDate(values[0], timeZone);
  } catch {
    return null;
  }
}
