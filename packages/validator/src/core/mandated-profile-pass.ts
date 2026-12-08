import type { ValidationIssue } from '@records-fhir/validation-types';
import { matchCodeInferredProfile } from './code-inferred-profiles.js';
import { dedupeExactIssues } from './validation-issue-dedupe.js';
import type { StructureDefinition } from './structure-definition-types.js';
import { getDeclaredProfiles } from './declared-profile-utils.js';

const IMPOSE_PROFILE = 'http://hl7.org/fhir/StructureDefinition/structuredefinition-imposeProfile';

/**
 * R4 mandates a core Observation profile whenever a vital-sign code is
 * present, and the reference validator applies it *beside* whatever the
 * resource declares rather than instead of it — its expected outcome for
 * `obs-vs-1` carries the `bp` error although the resource declares
 * `average-smbp`. Applying only the declared profile hid every mandated
 * constraint behind one `meta.profile` line: an Observation carrying LOINC
 * 8480-6 and declaring `vitalsigns` never had `bp`'s required components
 * checked and reported nothing at all.
 *
 * The extra pass cannot recurse. Its own applied profile is the mandated one,
 * so the lookup below returns null the second time round.
 */
export function mandatedProfileBeside(
  resource: unknown,
  appliedProfileUrl: string | undefined,
): string | null {
  const mandated = matchCodeInferredProfile(resource);
  if (!mandated) return null;
  if (!appliedProfileUrl) return null;
  if (canonicalWithoutVersion(appliedProfileUrl) === canonicalWithoutVersion(mandated.profileUrl)) return null;
  // A pinned mandated profile in the prepared resource must not re-enter as an unpinned pass.
  return getDeclaredProfiles(resource).find(reference => reference.includes('|')
    && canonicalWithoutVersion(reference) === mandated.profileUrl) ?? mandated.profileUrl;
}

/**
 * A profile can impose others on every resource that conforms to it
 * (Finland's kanta-document-metadata-profile imposes the agent roles of
 * kanta-document-other-metadata-profile); the reference validator applies
 * them beside it, as it does a mandated profile.
 */
export function imposedProfilesBeside(
  structureDef: Pick<StructureDefinition, 'extension'> | undefined,
  appliedProfileUrl: string | undefined,
): string[] {
  return (structureDef?.extension ?? [])
    .filter(extension => extension.url === IMPOSE_PROFILE && typeof extension.valueCanonical === 'string')
    .map(extension => extension.valueCanonical as string)
    .filter(url => canonicalWithoutVersion(url) !== canonicalWithoutVersion(appliedProfileUrl ?? ''));
}

/**
 * What the mandated pass contributes: the conformance failures against the
 * mandated profile that the applied profile did not already report.
 *
 * Only structure and profile conformance that originally failed. Both
 * passes walk the whole resource, so the second one also re-reports every
 * code, reference and metadata observation — under a different profile, whose
 * bindings carry different strengths, so the repeat arrives at a different
 * severity and the two then compete in the resource-tree deduplication. What
 * the mandated profile adds over the declared one is its structure.
 */
export interface MandatedProfileAdditionsOptions {
  /**
   * True when the primary pass validated only against the base resource
   * StructureDefinition (for example after falling back from an unresolved
   * `meta.profile`). In that case no specialized profile supplied competing
   * bindings, so the mandated profile's ValueSet binding warnings/errors apply.
   */
  includeTerminologyBindings?: boolean;
}

export function isBaseResourceStructureDefinition(
  structureDef: Pick<StructureDefinition, 'url'> | undefined,
  resourceType: unknown,
): boolean {
  if (typeof resourceType !== 'string' || resourceType.length === 0 || !structureDef?.url) return false;
  return canonicalWithoutVersion(structureDef.url) === `http://hl7.org/fhir/StructureDefinition/${resourceType}`;
}

export function mandatedProfileAdditions(
  alreadyReported: readonly ValidationIssue[],
  mandatedIssues: readonly ValidationIssue[],
  mandatedProfileUrl: string,
  options: MandatedProfileAdditionsOptions = {},
): ValidationIssue[] {
  const reported = new Set(alreadyReported);
  const byDisposition = new Map<string, ValidationIssue[]>();
  const includeBindings = options.includeTerminologyBindings === true;
  const acceptedMandated = mandatedIssues.filter(issue =>
    isProfileConformanceFailure(issue)
    || (includeBindings && isMandatedTerminologyBindingIssue(issue)));
  for (const issue of [...alreadyReported, ...acceptedMandated]) {
    const disposition = issue.disposition ?? 'active';
    const group = byDisposition.get(disposition) ?? [];
    group.push(issue);
    byDisposition.set(disposition, group);
  }
  return [...byDisposition.values()].flatMap(dedupeExactIssues)
    .filter(issue => !reported.has(issue))
    .map(issue => issue.profile ? issue : { ...issue, profile: mandatedProfileUrl });
}

function isProfileConformanceFailure(issue: ValidationIssue): boolean {
  // Strictness and advisor policy have already run in a multi-aspect session.
  const severity = issue.rawSeverity ?? issue.severity;
  if (severity !== 'error' && severity !== 'fatal') return false;
  return issue.aspect === 'structural' || issue.aspect === 'profile';
}

function isMandatedTerminologyBindingIssue(issue: ValidationIssue): boolean {
  const severity = issue.rawSeverity ?? issue.severity;
  if (severity !== 'error' && severity !== 'fatal' && severity !== 'warning') return false;
  return issue.aspect === 'terminology'
    && typeof issue.code === 'string'
    && issue.code.startsWith('terminology-binding-');
}

function canonicalWithoutVersion(url: string): string {
  return url.split('|')[0];
}
