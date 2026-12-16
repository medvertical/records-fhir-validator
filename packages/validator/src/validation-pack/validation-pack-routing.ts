import fhirpath from 'fhirpath';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { getFhirPathModel } from '../core/fhirpath-context.js';
import { isFhirResource, isRecord } from '../core/fhir-resource.js';
import { getResourceRawFormat } from '../input/raw-format.js';
import { createValidationIssue } from '../issues/index.js';
import { profileBusinessDate, isCalendarDate } from '../validators/profile-business-date.js';
import { FhirPathDecimalInput } from '../validators/fhirpath-decimal-input.js';
import type {
  CompiledDependencyList,
  CompiledPackSelector,
  CompiledValidationPack,
} from './compiled-validation-pack-schema.js';
import { checkAcceptedEncoding, type ValidationPackPolicyConfig } from './validation-pack-policy.js';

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
    const explicitVersions = Object.keys(versions).filter(candidate => candidate !== '0.0.0');
    if (explicitVersions.length > 0) return null;
  }
  if (Object.hasOwn(versions, '0.0.0')) {
    return { canonical, matchedVersion: '0.0.0', ...versions['0.0.0'] };
  }
  const availableVersions = Object.keys(versions);
  if (availableVersions.length === 1) {
    const only = availableVersions[0];
    return { canonical, matchedVersion: only, ...versions[only] };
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

  return createUnsupportedProfileIssue(resource, profileUrl, {
    packId: config.packId,
    packVersion: config.packVersion,
  });
}

export function createUnsupportedProfileIssue(
  resource: unknown,
  profileUrl: string,
  pack: { packId: string; packVersion: string },
): ValidationIssue {
  const resourceType = isFhirResource(resource) ? resource.resourceType : 'Unknown';
  const declared = extractDeclaredProfiles(resource);
  const effectiveProfile = profileUrl || declared[0] || `http://hl7.org/fhir/StructureDefinition/${resourceType}`;
  return createValidationIssue({
    code: 'validation-pack-unsupported-profile',
    path: `${resourceType}.meta.profile`,
    resourceType,
    profile: effectiveProfile,
    severityOverride: 'error',
    aspectOverride: 'profile',
    ruleId: `pack:${pack.packId}:supported-profile`,
    customMessage: `Profile '${effectiveProfile}' is not supported by validation module '${pack.packId}' (${pack.packVersion})`,
    details: {
      reason: 'unsupported-profile',
      state: 'unsupported',
      packId: pack.packId,
      packVersion: pack.packVersion,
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

export interface PackRoutingOptions {
  /** Override business date (`YYYY-MM-DD`) for time-travel / effective-date simulation. */
  validationDateOverride?: string;
}

/**
 * Resolve all eligible dependencyLists for a resource according to gematik RefV
 * semantics (supportedProfiles + creationDateLocator + validFrom/validTill).
 * Multiple eligible lists use OR semantics: valid if >= 1 list validates cleanly.
 */
export function resolveCandidateDependencyLists(
  pack: CompiledValidationPack,
  resource: unknown,
  options?: PackRoutingOptions,
): {
  status: 'matched' | 'unsupported' | 'outside-validity';
  dependencyLists: CompiledDependencyList[];
  businessDate?: string | null;
  matchedProfile?: string;
} {
  const overrideDate = options?.validationDateOverride;
  if (overrideDate !== undefined && !isCalendarDate(overrideDate)) {
    throw new Error(`Invalid validationDateOverride '${overrideDate}': expected YYYY-MM-DD`);
  }
  const filterByDate = (candidates: CompiledDependencyList[], businessDate: string) =>
    candidates.filter(dep => (!dep.validFrom || businessDate >= dep.validFrom) && (!dep.validTill || businessDate <= dep.validTill));

  const depById = new Map(pack.dependencyLists.map(dep => [dep.id, dep]));
  const supported = pack.supportedProfiles;
  if (Object.keys(supported).length === 0) {
    if (!overrideDate || !pack.dependencyLists.some(dep => dep.validFrom || dep.validTill)) {
      return { status: 'matched', dependencyLists: [...pack.dependencyLists] };
    }
    const inWindow = filterByDate([...pack.dependencyLists], overrideDate);
    return inWindow.length === 0
      ? { status: 'outside-validity', dependencyLists: [], businessDate: overrideDate }
      : { status: 'matched', dependencyLists: inWindow, businessDate: overrideDate };
  }

  const declared = extractDeclaredProfiles(resource);
  if (declared.length === 0 && pack.policy.requireDeclaredProfile) {
    return { status: 'matched', dependencyLists: pack.dependencyLists.slice(0, 1) };
  }

  for (const profile of declared) {
    const match = matchSupportedProfileVersion(profile, supported);
    if (!match) continue;
    const candidates = match.dependencyLists
      .map(id => depById.get(id))
      .filter((entry): entry is CompiledDependencyList => entry !== undefined);
    if (candidates.length === 0) {
      return { status: 'outside-validity', dependencyLists: [], businessDate: overrideDate ?? null, matchedProfile: profile };
    }
    const hasDatedLists = candidates.some(dep => dep.validFrom || dep.validTill);
    if (!match.creationDateLocator && (!overrideDate || !hasDatedLists)) {
      return { status: 'matched', dependencyLists: candidates, matchedProfile: profile };
    }
    const businessDate = overrideDate
      ?? (match.creationDateLocator
        ? evaluateCreationDateLocator(resource, match.creationDateLocator, pack.fhirVersion, pack.timeZone)
        : null);
    if (!businessDate) {
      return { status: 'matched', dependencyLists: candidates, businessDate: null, matchedProfile: profile };
    }
    const inWindow = filterByDate(candidates, businessDate);
    if (inWindow.length === 0) {
      return { status: 'outside-validity', dependencyLists: [], businessDate, matchedProfile: profile };
    }
    return { status: 'matched', dependencyLists: inWindow, businessDate, matchedProfile: profile };
  }

  return pack.policy.unknownProfilePolicy === 'unsupported' || (declared.length > 0 && pack.sourceFormat.startsWith('gematik-refv-'))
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

/**
 * The business date is read from the resource (e.g. `authoredOn`, or `birthDate`
 * for some locators), so it is clinical content and stays out of issue output.
 */
export function formatOutsideValidityMessage(
  pack: { id: string; version: string },
  businessDate: string | null | undefined,
): string {
  const subject = businessDate ? 'Resource business date' : 'Resource business date (not determinable)';
  return `${subject} is outside all valid dependencyList periods of pack '${pack.id}' (${pack.version})`;
}

export function createOutsideValidityIssue(
  resource: unknown,
  pack: Pick<CompiledValidationPack, 'id' | 'version'>,
  businessDate: string | null | undefined,
): ValidationIssue {
  const resourceType = isFhirResource(resource) ? resource.resourceType : 'Resource';
  return createValidationIssue({
    code: 'validation-pack-outside-validity',
    path: `${resourceType}.meta.profile`,
    resourceType,
    severityOverride: 'error',
    aspectOverride: 'profile',
    ruleId: `pack:${pack.id}:validity-period`,
    customMessage: formatOutsideValidityMessage(pack, businessDate),
    details: {
      reason: 'outside-validity-period',
      state: 'outside-validity',
      packId: pack.id,
      packVersion: pack.version,
      businessDateResolved: Boolean(businessDate),
    },
  });
}

export function createPackRoutingRejectionIssue(
  status: 'outside-validity' | 'unsupported',
  resource: unknown,
  pack: Pick<CompiledValidationPack, 'id' | 'version' | 'fhirVersion' | 'policy' | 'supportedProfiles'>,
  options?: { businessDate?: string | null; profileUrl?: string },
): ValidationIssue {
  if (status === 'outside-validity') {
    return createOutsideValidityIssue(resource, pack, options?.businessDate);
  }
  const resourceType = isFhirResource(resource) ? resource.resourceType : 'Resource';
  const declared = extractDeclaredProfiles(resource);
  const effectiveProfile = options?.profileUrl ?? declared[0] ?? `http://hl7.org/fhir/StructureDefinition/${resourceType}`;
  const policyIssue = evaluateSupportedProfilePolicy(resource, effectiveProfile, {
    packId: pack.id,
    packVersion: pack.version,
    fhirVersion: pack.fhirVersion,
    policy: pack.policy,
    supportedProfiles: pack.supportedProfiles,
  });
  return policyIssue ?? createUnsupportedProfileIssue(resource, effectiveProfile, {
    packId: pack.id,
    packVersion: pack.version,
  });
}

export function evaluateTopLevelPackPrecheck(
  resource: Record<string, unknown> & { resourceType: string },
  effectiveProfileUrl: string,
  config: ValidationPackPolicyConfig,
): { issue: ValidationIssue; fallbackAspect: 'structural' | 'profile' } | null {
  const encodingIssue = checkAcceptedEncoding(getResourceRawFormat(resource), config, resource.resourceType);
  if (encodingIssue) return { issue: encodingIssue, fallbackAspect: 'structural' };
  const unsupported = evaluateSupportedProfilePolicy(resource, effectiveProfileUrl, config);
  if (unsupported) return { issue: unsupported, fallbackAspect: 'profile' };
  return null;
}
