import { z } from 'zod';
import { isSafePackageId, isSafePackageVersion } from '../package/package-artifact-policy.js';
import { isCalendarDate } from '../validators/fhirpath-sandbox.js';

const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);
const calendarDate = z.string().refine(isCalendarDate, 'A complete YYYY-MM-DD calendar date is required');
const safePackageIdSchema = z.string().refine(isSafePackageId, 'Unsafe FHIR package identifier');
const safePackageVersionSchema = z.string().refine(isSafePackageVersion, 'Unsafe FHIR package version');
const packageIdentity = z.string().refine((value) => {
  const hashIdx = value.indexOf('#');
  if (hashIdx <= 0 || value.indexOf('#', hashIdx + 1) !== -1) return false;
  return isSafePackageId(value.slice(0, hashIdx)) && isSafePackageVersion(value.slice(hashIdx + 1));
}, 'Expected <packageId>#<version> with safe package identity');

export const compiledMessageTransformSchema = z.object({
  id: z.string().min(1).optional(),
  severityLevelFrom: z.enum(['fatal', 'error', 'warning', 'information']),
  severityLevelTo: z.enum(['fatal', 'error', 'warning', 'information', 'ignore']),
  locatorString: z.string().min(1).optional(),
  messageId: z.string().min(1).optional(),
  messageLocationRegex: z.string().min(1).optional(),
}).strict();

export type CompiledMessageTransform = z.infer<typeof compiledMessageTransformSchema>;

export const compiledPackageRefSchema = z.object({
  id: safePackageIdSchema,
  version: safePackageVersionSchema,
  sha256: sha256Hex,
  filename: z.string().min(1).optional(),
  source: z.enum(['embedded-tgz', 'registry']),
}).strict();

export type CompiledPackageRef = z.infer<typeof compiledPackageRefSchema>;

export const compiledDependencyListSchema = z.object({
  id: z.string().min(1),
  rootPackage: packageIdentity.optional(),
  packages: z.array(packageIdentity).min(1),
  validFrom: calendarDate.optional(),
  validTill: calendarDate.optional(),
  messageTransforms: z.array(compiledMessageTransformSchema).default([]),
}).strict();

export type CompiledDependencyList = z.infer<typeof compiledDependencyListSchema>;

export const compiledDateScopeSchema = z.enum(['resource', 'enclosing-bundle']);

export type CompiledDateScope = z.infer<typeof compiledDateScopeSchema>;

export const compiledSupportedProfileVersionSchema = z.object({
  dependencyLists: z.array(z.string().min(1)).min(1),
  creationDateLocator: z.string().min(1).optional(),
  dateScope: compiledDateScopeSchema.optional(),
}).strict();

export const compiledSupportedProfileSchema = z.object({
  profileVersions: z.record(z.string().min(1), compiledSupportedProfileVersionSchema),
}).strict();

export const compiledPackSelectorSchema = z.object({
  profileCanonicals: z.array(z.string().min(1)).optional(),
  profilePrefixes: z.array(z.string().min(1)).optional(),
  resourceTypes: z.array(z.string().min(1)).optional(),
  matchAll: z.boolean().optional(),
}).strict();

export type CompiledPackSelector = z.infer<typeof compiledPackSelectorSchema>;

export const compiledPackPolicySchema = z.object({
  unknownProfilePolicy: z.enum(['error', 'unsupported', 'allow-base-fallback']),
  unknownExtensionPolicy: z.enum(['allow', 'error']),
  supportedProfileVersionMatch: z.enum(['exact', 'prefix']).optional(),
  profileValidityPeriodCheckStrategy: z.enum(['validate', 'ignore']).optional(),
  requireDeclaredProfile: z.boolean().optional(),
  allowExampleUrls: z.boolean().optional(),
  ignoredCodeSystems: z.array(z.string().min(1)).default([]),
  ignoredValueSets: z.array(z.string().min(1)).default([]),
  acceptedEncodings: z.array(z.enum(['xml', 'json'])).optional(),
  ucumValidationSeverityLevel: z.enum(['error', 'warning', 'information']).optional(),
  messageTransforms: z.array(compiledMessageTransformSchema).default([]),
}).strict();

export type CompiledPackPolicy = z.infer<typeof compiledPackPolicySchema>;

export const compiledProfileVersionAliasSchema = z.object({
  requested: z.string().min(1),
  resolved: z.string().min(1),
  packageId: packageIdentity,
  fhirVersion: z.enum(['R4', 'R5', 'R6']),
  reason: z.string().min(1),
}).strict();

export const compiledProfileDependencyAliasSchema = z.object({
  source: packageIdentity,
  requested: z.string().min(1),
  resolved: z.string().min(1),
  reason: z.string().min(1),
}).strict();

/**
 * Compiler intermediate representation for external validation ecosystems
 * (gematik RefV v1/v2 plugins, Firely QC, Matchbox/ITB, or native Records packs).
 */
export const compiledValidationPackSchema = z.object({
  schemaVersion: z.literal('1.0'),
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/i),
  version: z.string().min(1),
  sourceFormat: z.enum(['gematik-refv-v1', 'gematik-refv-v2', 'gematik-refv-v3', 'records-pack']),
  sourceSha256: sha256Hex,
  author: z.string().optional(),
  description: z.string().optional(),
  specUrl: z.string().optional(),
  fhirVersion: z.enum(['R4', 'R5', 'R6']).default('R4'),
  timeZone: z.string().min(1).default('Europe/Berlin'),
  packageRefs: z.array(compiledPackageRefSchema).min(1),
  dependencyLists: z.array(compiledDependencyListSchema).min(1),
  supportedProfiles: z.record(z.string().min(1), compiledSupportedProfileSchema).default({}),
  selector: compiledPackSelectorSchema.default({}),
  policy: compiledPackPolicySchema,
  profileVersionAliases: z.array(compiledProfileVersionAliasSchema).default([]),
  profileDependencyAliases: z.array(compiledProfileDependencyAliasSchema).default([]),
}).strict();

export type CompiledValidationPack = z.infer<typeof compiledValidationPackSchema>;

export function parseCompiledValidationPack(input: unknown): CompiledValidationPack {
  const pack = compiledValidationPackSchema.parse(input);
  new Intl.DateTimeFormat('en', { timeZone: pack.timeZone });
  const depIds = new Set<string>();
  for (const dep of pack.dependencyLists) {
    if (depIds.has(dep.id)) {
      throw new Error(`Duplicate dependencyList id '${dep.id}' in pack '${pack.id}'`);
    }
    if (dep.validFrom && dep.validTill && dep.validFrom > dep.validTill) {
      throw new Error(`Inverted validity window in dependencyList '${dep.id}'`);
    }
    depIds.add(dep.id);
  }
  for (const [canonical, entry] of Object.entries(pack.supportedProfiles)) {
    for (const [ver, spec] of Object.entries(entry.profileVersions)) {
      for (const depId of spec.dependencyLists) {
        if (!depIds.has(depId)) {
          throw new Error(`Supported profile '${canonical}|${ver}' references unknown dependencyList '${depId}'`);
        }
      }
    }
  }
  return pack;
}
