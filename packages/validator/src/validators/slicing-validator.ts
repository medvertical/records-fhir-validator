import type { ValidationIssue } from '@records-fhir/validation-types';
import { serialize } from 'node:v8';
import { getCompiledProfilePlan } from '../core/compiled-profile-plan.js';
import { getNestedValue } from '../core/executors/structural-primitive-sanity-rules.js';
import { currentPreparedPackageBasis } from '../core/package-catalog-preparation.js';
import { definitionSourceIdentity, isPreparedProfileDefinition, preparedDefinitionMetadataKey, PreparedProfileDefinitions, profileDefinitionMetadataKey } from '../core/prepared-profile-definitions.js';
import { profileDefinitionSourceKey, ProfileReferenceUnavailableError, profileReferenceUnavailableIssue } from '../core/profile-reference-package-inventory.js';
import { getOrCreateSharedSnapshotGenerator } from '../core/snapshot-generator.js';
import type { ProfileReferenceSource, StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { ElementDefinition, FhirVersionFamily, StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { logger } from '../logger.js';
import { copyProfilePackageProvenance, currentPinnedCanonicalSource, withPinnedCanonicalSource, type PinnedCanonicalSource } from '../package/canonical-pin-context.js';
import { createSafeValidationFailureMessage, sensitiveValueMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import { isFullValidationDependencySnapshotActive } from '../validation-dependency-snapshot.js';
import { ConstraintValidator } from './constraint-validator.js';
import { ElementRulesValidator } from './deep-profile-validator.js';
import type { ProfileConformanceCheck } from './fhirpath-as-operator-rewrite.js';
import type { DatatypeInvariantEvaluator } from './invariant-registry.js';
import { withSliceInstanceEvidence } from './slice-datatype-conformance.js';
import { expandSliceValueSetWithLoader, extractSlicingInfo as externalExtractSlicingInfo, type extractSlicingInfo, type ValueSetLoaderLike } from './slice-info-extractor.js';
import { clearSlicingPreparationScopes, currentSlicingMustSupportSeverity, recordResolvedSliceMatches, resolvePreparedTypeProfile, type ReferenceResolver, type TypeProfileResolver } from './slice-preparation-scope.js';
import { resourceTypeFromPath } from './slicing-content-rules.js';
import { isSliceCompatibleWithFhirVersion } from './slicing-match-policy.js';
import { validateResolvedSlicing } from './slicing-resolved-validation.js';
import { ValueSetCache } from './valueset-cache.js';
import { ValueSetPackageLoader } from './valueset-package-loader.js';
import { ValueSetPackageResourceAccess } from './valueset-package-resource-access.js';

type Extractor = typeof extractSlicingInfo;
type Arguments = Parameters<Extractor>;
type Result = Awaited<ReturnType<Extractor>>;
type Descriptor = { kind: 'profile'; url: string }
  | { kind: 'binding'; url: string; pin?: PinnedCanonicalSource; fhirVersion?: FhirVersionFamily }
  | { kind: 'owned'; url: string; source: ProfileReferenceSource };
type Dependency = Descriptor & { hash: string };
type Receipt = { value: unknown } | { error: unknown };
interface PreparedEntry {
  result: Result;
  dependencies: Dependency[];
  bytes: number;
  verifiedBasis?: object;
  verifiedBindings?: ValueSetLoaderLike | null;
  verifiedPinKey?: string;
}
const MAX_ENTRIES = 64;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_ENTRY_BYTES = 2 * 1024 * 1024;

function currentSlicingPinKey(): string {
  const pin = currentPinnedCanonicalSource();
  return pin ? `${pin.canonical}|${pin.version}|${pin.packageDirName}` : '';
}

/** Derived metadata has no resource values, callbacks, or retained resolver capabilities. */
export class PreparedSlicingPlanCache {
  private readonly entries = new Map<string, PreparedEntry>();
  private readonly pendingByBasis = new WeakMap<object, Map<string, Promise<Result>>>();
  private bytes = 0;
  private generation = 0;

  clear(): void {
    this.generation++;
    this.entries.clear();
    this.bytes = 0;
  }

  async extract(prepare: Extractor, args: Arguments, family: string): Promise<Result> {
    const packageBasis = currentPreparedPackageBasis();
    if (!isPreparedProfileDefinition(args[1])
      || !(isFullValidationDependencySnapshotActive() || packageBasis)) return prepare(...args);
    const generation = this.generation;
    const rootHash = profileDefinitionMetadataKey(args[1]);
    if (!rootHash) return prepare(...args);
    const key = JSON.stringify([rootHash, args[0], args[4], family, Boolean(args[2]), Boolean(args[3]), Boolean(args[5])]);
    const pinKey = currentSlicingPinKey();
    const previous = this.entries.get(key);
    if (
      previous
      && packageBasis
      && previous.verifiedBasis === packageBasis
      && previous.verifiedBindings === args[3]
      && previous.verifiedPinKey === pinKey
    ) {
      this.entries.delete(key);
      this.entries.set(key, previous);
      return previous.result;
    }
    const bindingsId = args[3] ? getTypeProfileLoaderId(args[3]) : 0;
    const pendingKey = `${generation}|${bindingsId}|${pinKey}|${key}`;
    if (packageBasis) {
      const pendingMap = this.pendingByBasis.get(packageBasis);
      const inflight = pendingMap?.get(pendingKey);
      if (inflight) return inflight;
    }
    const runExtract = async (): Promise<Result> => {
      const currentPrevious = this.entries.get(key);
      if (
        currentPrevious
        && packageBasis
        && currentPrevious.verifiedBasis === packageBasis
        && currentPrevious.verifiedBindings === args[3]
        && currentPrevious.verifiedPinKey === pinKey
      ) {
        return currentPrevious.result;
      }
      const fhirFamily: FhirVersionFamily = family === 'R5' || family === 'R6' ? family : 'R4';
      const reads = new PreparationReads(args, fhirFamily);
      if (currentPrevious) {
        if (await reads.verify(currentPrevious.dependencies) && generation === this.generation
          && profileDefinitionMetadataKey(args[1]) === rootHash) {
          if (packageBasis) {
            currentPrevious.verifiedBasis = packageBasis;
            currentPrevious.verifiedBindings = args[3];
            currentPrevious.verifiedPinKey = pinKey;
          }
          this.entries.delete(key);
          this.entries.set(key, currentPrevious);
          return currentPrevious.result;
        }
        if (this.entries.get(key) === currentPrevious) this.remove(key);
      }
      const result = await reads.prepare(prepare);
      if (generation === this.generation && profileDefinitionMetadataKey(args[1]) === rootHash && reads.complete()) {
        this.retain(key, result, reads.dependencies, packageBasis, args[3], pinKey);
      }
      return result;
    };
    if (!packageBasis) return runExtract();
    let pendingMap = this.pendingByBasis.get(packageBasis);
    if (!pendingMap) {
      pendingMap = new Map();
      this.pendingByBasis.set(packageBasis, pendingMap);
    }
    const task = runExtract().finally(() => {
      if (pendingMap.get(pendingKey) === task) pendingMap.delete(pendingKey);
    });
    pendingMap.set(pendingKey, task);
    return task;
  }

  private remove(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.bytes -= entry.bytes;
  }

  private retain(
    key: string,
    result: Result,
    dependencies: Dependency[],
    verifiedBasis?: object,
    verifiedBindings?: ValueSetLoaderLike | null,
    verifiedPinKey?: string,
  ): void {
    let bytes: number;
    try { bytes = serialize([result, dependencies]).byteLength; } catch { return; }
    if (bytes > MAX_ENTRY_BYTES) return;
    this.remove(key);
    while (this.entries.size >= MAX_ENTRIES || this.bytes + bytes > MAX_BYTES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.remove(oldest);
    }
    this.entries.set(key, { result, dependencies, bytes, verifiedBasis, verifiedBindings, verifiedPinKey });
    this.bytes += bytes;
  }
}

class PreparationReads {
  readonly dependencies: Dependency[] = [];
  private readonly checked = new Map<string, Receipt[]>();
  private readonly observed: Array<{ value: unknown; hash: string; descriptor: Descriptor }> = [];
  private readonly hashes = new Map<string, string>();
  private usable = true;

  constructor(
    private readonly args: Arguments,
    private readonly fhirVersion: FhirVersionFamily = 'R4',
  ) {}

  async verify(dependencies: Dependency[]): Promise<boolean> {
    const observed: Array<{ value: unknown; hash: string; descriptor: Descriptor }> = [];
    for (const dependency of dependencies) {
      const receipt = await capture(() => this.resolve(dependency));
      const key = identity(dependency);
      if (key) this.checked.set(key, [...(this.checked.get(key) ?? []), receipt]);
      if ('error' in receipt || receipt.value == null || metadataKey(dependency, receipt.value) !== dependency.hash) return false;
      observed.push({ value: receipt.value, hash: dependency.hash, descriptor: dependency });
    }
    return unchanged(observed);
  }

  async prepare(extractor: Extractor): Promise<Result> {
    const [path, profile, resolver, bindings, slicingId, ownedResolver] = this.args;
    const trackedBindings: ValueSetLoaderLike | null = bindings
      ? {
        ...(bindings.getPackageDirectories ? { getPackageDirectories: () => bindings.getPackageDirectories!() } : {}),
        loadValueSet: url => {
          const pin = currentPinnedCanonicalSource();
          return this.read(
            { kind: 'binding', url, ...(pin ? { pin: Object.freeze({ ...pin }) } : {}), fhirVersion: this.fhirVersion },
            () => expandSliceValueSetWithLoader(url, bindings, this.fhirVersion),
          );
        },
      }
      : bindings;
    return extractor(
      path,
      profile,
      resolver ? url => this.read({ kind: 'profile', url }, () => resolver(url)) : resolver,
      trackedBindings,
      slicingId,
      ownedResolver ? (url, source) => this.read({ kind: 'owned', url, source }, () => ownedResolver(url, source)) : ownedResolver,
    );
  }

  complete(): boolean {
    return this.usable && unchanged(this.observed);
  }

  private async read<T>(descriptor: Descriptor, resolve: () => Promise<T>): Promise<T> {
    const key = identity(descriptor);
    const previous = key ? this.checked.get(key)?.shift() : undefined;
    const receipt = previous ?? await capture(resolve);
    if ('error' in receipt) { this.usable = false; throw receipt.error; }
    const value = receipt.value as T;
    const hash = value == null ? undefined : metadataKey(descriptor, value);
    const owned = descriptor.kind === 'binding' || value && typeof value === 'object'
      && isPreparedProfileDefinition(value);
    if (!key || !hash || !owned) this.usable = false;
    else {
      if (this.hashes.has(key) && this.hashes.get(key) !== hash) this.usable = false;
      this.hashes.set(key, hash);
      this.dependencies.push({ ...descriptor, ...('source' in descriptor ? { source: copySource(descriptor.source) } : {}), hash });
      this.observed.push({ value, hash, descriptor });
    }
    return value;
  }

  private resolve(descriptor: Descriptor): Promise<unknown> {
    if (descriptor.kind === 'binding') {
      const bindings = this.args[3];
      return bindings
        ? withPinnedCanonicalSource(descriptor.pin, () =>
            expandSliceValueSetWithLoader(descriptor.url, bindings, descriptor.fhirVersion ?? this.fhirVersion))
        : Promise.resolve(null);
    }
    if (descriptor.kind === 'owned') return this.args[5]?.(descriptor.url, descriptor.source) ?? Promise.resolve(null);
    return this.args[2]?.(descriptor.url) ?? Promise.resolve(null);
  }
}

function unchanged(observed: Array<{ value: unknown; hash: string; descriptor: Descriptor }>): boolean {
  return observed.every(entry => metadataKey(entry.descriptor, entry.value) === entry.hash);
}

function metadataKey(descriptor: Descriptor, value: unknown): string | undefined {
  return descriptor.kind === 'binding' ? preparedDefinitionMetadataKey(value)
    : value && typeof value === 'object' && !Array.isArray(value)
      ? profileDefinitionMetadataKey(value as StructureDefinition) : undefined;
}

async function capture(resolve: () => Promise<unknown>): Promise<Receipt> {
  try { return { value: await resolve() }; }
  catch (error) { return { error }; }
}

function identity(descriptor: Descriptor): string | undefined {
  try {
    return JSON.stringify([
      descriptor.kind,
      descriptor.url,
      'source' in descriptor ? definitionSourceIdentity(descriptor.source) : undefined,
      descriptor.kind === 'binding' && descriptor.pin
        ? [descriptor.pin.canonical, descriptor.pin.version, descriptor.pin.packageDirName]
        : undefined,
      descriptor.kind === 'binding' ? descriptor.fhirVersion : undefined,
    ]);
  } catch { return undefined; }
}

function copySource(source: ProfileReferenceSource): ProfileReferenceSource {
  const copied = { url: source.url, version: source.version };
  copyProfilePackageProvenance(source, copied);
  return Object.freeze(copied);
}

/** Log bounded diagnostics and create the safe public Slicing failure issue. */
export function handleSlicingValidationFailure(
  error: unknown,
  elementPath: string,
): ValidationIssue {
  if (error instanceof ProfileReferenceUnavailableError) return profileReferenceUnavailableIssue(error, elementPath);
  logger.error(
    '[SlicingValidator] Slicing validation failed',
    validationFailureMetadata(error),
  );
  return createValidationIssue({
    code: 'profile-slice-validation-error',
    path: elementPath,
    resourceType: resourceTypeFromPath(elementPath),
    customMessage: createSafeValidationFailureMessage('Slicing validation'),
  });
}

export function createIsolatedSlicingValueSetLoader(
  terminologyPackageDirectories?: readonly string[],
): ValueSetPackageLoader {
  // ValueSetPackageLoader expands home placeholders itself. Keeping loader
  // creation side-effect free also prevents concurrent validations from
  // observing a temporarily deleted process-wide environment variable.
  return new ValueSetPackageLoader(
    new ValueSetCache(),
    terminologyPackageDirectories !== undefined
      ? new ValueSetPackageResourceAccess([...terminologyPackageDirectories])
      : undefined,
  );
}

// ============================================================================
// Types
// ============================================================================

// Re-export slicing types from core types
export type { SlicingDiscriminator, SlicingDefinition } from '../core/structure-definition-types.js';

export type { ReferenceResolver, SliceDefinition, TypeProfileResolver } from './slice-preparation-scope.js';
/**
 * A resolver bound to one validation: canonicals the slices name resolve in
 * the context of the sliced profile; a caller resolving a canonical from
 * elsewhere names its own referencing profile, or null when the instance
 * itself declares the canonical.
 */
type BoundTypeProfileResolver = (
  profileUrl: string,
  referencingProfile?: ProfileReferenceSource | null,
) => Promise<StructureDefinition | null>;

type SlicingInfoExtractor = typeof externalExtractSlicingInfo;

export interface SlicingValidatorDependencies {
  valueSetLoader?: ValueSetLoaderLike;
  extractSlicingInfo?: SlicingInfoExtractor;
  terminologyPackageDirectories?: readonly string[];
}

// ============================================================================
// Slicing Validator
// ============================================================================

export class SlicingValidator {
  private readonly preparedDefinitions = new PreparedProfileDefinitions();
  private readonly preparedPlans = new PreparedSlicingPlanCache();
  private typeProfileConstraintValidator = new ConstraintValidator();

  /**
   * Optional profile resolver for looking up type profiles on slice elements.
   * When a slice has `type[].profile` (e.g. ISiKLoincCoding), the resolver
   * fetches the profile so discriminator patterns can be extracted.
   */
  private typeProfileResolver: TypeProfileResolver | null = null;

  /** Lazy-initialised loader for resolving ValueSet compose into code sets. */
  private valueSetLoader: ValueSetLoaderLike | null;
  private readonly slicingInfoExtractor: SlicingInfoExtractor;
  private readonly terminologyPackageDirectories?: readonly string[];

  constructor(dependencies: SlicingValidatorDependencies = {}) {
    this.valueSetLoader = dependencies.valueSetLoader ?? null;
    this.slicingInfoExtractor = dependencies.extractSlicingInfo ?? externalExtractSlicingInfo;
    this.terminologyPackageDirectories = dependencies.terminologyPackageDirectories;
  }

  private getValueSetLoader(): ValueSetLoaderLike {
    if (!this.valueSetLoader) {
      this.valueSetLoader = createIsolatedSlicingValueSetLoader(this.terminologyPackageDirectories);
    }
    return this.valueSetLoader;
  }

  /**
   * Provide a resolver for type profiles on slice elements.
   */
  public setTypeProfileResolver(resolver: TypeProfileResolver | null): void {
    if (this.typeProfileResolver !== resolver) this.clearPreparationCaches();
    this.typeProfileResolver = resolver;
  }

  public clearPreparationCaches(): void {
    clearSlicingPreparationScopes(this.typeProfileResolver);
    this.preparedPlans.clear();
    this.preparedDefinitions.clear();
  }

  public prepareProfileForSlicing(profileSD: StructureDefinition): StructureDefinition {
    if (isPreparedProfileDefinition(profileSD)) return profileSD;
    if (!(isFullValidationDependencySnapshotActive() || currentPreparedPackageBasis())) return profileSD;
    return this.preparedDefinitions.prepare(profileSD);
  }

  /** A value set's codes as the slice matchers read them; null when it cannot be expanded. */
  public loadValueSetCodes(valueSetUrl: string): Promise<string[] | null> {
    return expandSliceValueSetWithLoader(valueSetUrl, this.getValueSetLoader());
  }

  /**
   * Validate slicing for a specific element path
   */
  async validateSlicing(
    elements: unknown[],
    elementPath: string,
    profileSD: StructureDefinition,
    referenceResolverOverride?: ReferenceResolver | null,
    slicingElementId?: string,
    fhirVersion: FhirVersionFamily = 'R4',
    rootResource?: unknown,
    // Where the sliced element sits in the instance (`item[1].adjudication`);
    // `elementPath` names it in the profile, where its slices are defined.
    instancePath: string = elementPath,
    profileConformance?: ProfileConformanceCheck,
    mustSupportSeverity?: 'warning' | 'information',
  ): Promise<ValidationIssue[]> {
    return withSliceInstanceEvidence(async () => {
      const issues: ValidationIssue[] = [];

      try {
        if (this.slicingInfoExtractor === externalExtractSlicingInfo) {
          const plan = getCompiledProfilePlan(profileSD, { verifyMutable: true });
          if (!plan.slicingRoots.has(elementPath) && !plan.slicesByPath.has(elementPath)) {
            return issues;
          }
        }
        // Slice type profiles must resolve within the validated release: the
        // same canonical carries different cardinalities across R4/R5/R6.
        const typeProfileResolver = this.typeProfileResolverFor(fhirVersion, profileSD, issues, instancePath);
        const slicingInfo = await this.extractSlicingInfo(
          elementPath, profileSD, slicingElementId, typeProfileResolver, fhirVersion,
        );

        if (!slicingInfo || slicingInfo.slices.length === 0) {
          // No slicing defined for this element
          return issues;
        }
        const compatibleSlices = slicingInfo.slices.filter((slice) =>
          isSliceCompatibleWithFhirVersion(slice, fhirVersion),
        );
        if (compatibleSlices.length < slicingInfo.slices.length) {
          const compatibleSet = new Set(compatibleSlices);
          recordResolvedSliceMatches(profileSD, rootResource, new Map(
            slicingInfo.slices
              .filter(slice => !compatibleSet.has(slice))
              .map(slice => [slice.elementId ?? `${slicingInfo.selectedSlicingElementId ?? slice.path}:${slice.sliceName}`, []]),
          ));
        }
        if (compatibleSlices.length === 0) {
          return issues;
        }

        logSlicingValidationStart(elements.length, compatibleSlices.length, instancePath);

        const effectiveReferenceResolver = referenceResolverOverride ?? null;
        issues.push(
          ...(await validateResolvedSlicing({
            elements,
            elementPath: instancePath,
            definitionPath: elementPath,
            selectedSlicingElementId: slicingInfo.selectedSlicingElementId,
            profile: profileSD,
            slices: compatibleSlices,
            slicing: slicingInfo.slicing,
            referenceResolver: effectiveReferenceResolver,
            mustSupportSeverity: mustSupportSeverity ?? currentSlicingMustSupportSeverity() ?? 'warning',
            fhirVersion,
            typeProfileResolver,
            typeProfileConstraintValidator: this.typeProfileConstraintValidator,
            rootResource,
            onSliceMatches: matchesBySliceId => recordResolvedSliceMatches(profileSD, rootResource, matchesBySliceId),
            profileConformance: profileConformance && (async (...args) => {
              try { return await profileConformance(...args); }
              catch (error: unknown) {
                if (!(error instanceof ProfileReferenceUnavailableError)) throw error;
                addUnavailableIssue(issues, error, instancePath);
                return undefined;
              }
            }),
          })),
        );
      } catch (error: unknown) {
        issues.push(handleSlicingValidationFailure(error, instancePath));
      }

      return issues;
    });
  }

  /**
   * Resolve type profiles on a slice element and merge their pattern/fixed
   * values into the child maps. When a slice's type carries a profile
   * (e.g. ISiKLoincCoding), the distinguishing value lives inside that
   * profile rather than on the slice element itself.
   */
  // Delegated to slice-info-extractor.ts.
  private async extractSlicingInfo(
    elementPath: string,
    profileSD: StructureDefinition,
    slicingElementId: string | undefined,
    typeProfileResolver: BoundTypeProfileResolver | null,
    fhirVersion: FhirVersionFamily,
  ) {
    const effectiveProfile = this.slicingInfoExtractor === externalExtractSlicingInfo
      ? this.prepareProfileForSlicing(profileSD)
      : profileSD;
    const args: Parameters<SlicingInfoExtractor> = [
      elementPath,
      effectiveProfile,
      typeProfileResolver,
      this.getValueSetLoader(),
      slicingElementId,
      typeProfileResolver ? (url, source) => typeProfileResolver(url, source) : undefined,
    ];
    return this.slicingInfoExtractor === externalExtractSlicingInfo
      ? this.preparedPlans.extract(this.slicingInfoExtractor, args, fhirVersion)
      : this.slicingInfoExtractor(...args);
  }

  private typeProfileResolverFor(
    fhirVersion: FhirVersionFamily,
    referencingProfile: ProfileReferenceSource,
    issues: ValidationIssue[],
    path: string,
  ): BoundTypeProfileResolver | null {
    const resolver = this.typeProfileResolver;
    return resolver
      ? async (profileUrl, source = referencingProfile) => {
        try { return await resolvePreparedTypeProfile(resolver, this.preparedDefinitions, profileUrl, fhirVersion, source ?? undefined); }
        catch (error: unknown) {
          if (!(error instanceof ProfileReferenceUnavailableError)) throw error;
          addUnavailableIssue(issues, error, path);
          return null;
        }
      }
      : null;
  }
}

function addUnavailableIssue(issues: ValidationIssue[], error: ProfileReferenceUnavailableError, path: string): void {
  const issue = profileReferenceUnavailableIssue(error, path);
  if (!issues.some(existing => existing.id === issue.id)) issues.push(issue);
}

function logSlicingValidationStart(
  elementCount: number,
  compatibleSliceCount: number,
  elementPath: string,
): void {
  logger.debug('[SlicingValidator] Validating sliced elements', {
    elementCount,
    compatibleSliceCount,
    ...sensitiveValueMetadata(elementPath),
  });
}

export function shouldSkipComplexDeepValidation(basePath: string): boolean {
  if (basePath.match(/^StructureDefinition\.(snapshot|differential)\.element/)) {
    return true;
  }
  if (basePath.match(/^Bundle\.entry(\[\d+\])?\.resource/)) {
    return true;
  }
  if (basePath.match(/^Parameters\.parameter(\[\d+\])?(\.part(\[\d+\])?)*\.resource/)) {
    return true;
  }
  return false;
}

export function rewriteChoiceTypeBasePath(basePath: string, typeCode: string): string {
  if (!basePath.endsWith('[x]')) return basePath;
  const stem = basePath.slice(0, -'[x]'.length);
  const typeSuffix = typeCode.charAt(0).toUpperCase() + typeCode.slice(1);
  return stem + typeSuffix;
}

export function parentComplexElementAbsent(value: unknown, subPath: string): boolean {
  if (!subPath.includes('.')) return false;
  const parentSubPath = subPath.substring(0, subPath.lastIndexOf('.'));
  const parentValue = getNestedValue(value, parentSubPath);
  return (
    parentValue === undefined ||
    parentValue === null ||
    (Array.isArray(parentValue) && parentValue.length === 0)
  );
}

export function narrowChoiceTypeElement(
  subPath: string,
  value: unknown,
  elementDef: ElementDefinition,
): ElementDefinition {
  if (!subPath.endsWith('[x]') || !value || typeof value !== 'object') return elementDef;
  const prefix = subPath.slice(0, -3);
  const actualKey = Object.keys(value).find(k => k.startsWith(prefix) && k !== prefix);
  if (!actualKey || !elementDef.type || elementDef.type.length <= 1) return elementDef;
  const suffix = actualKey.substring(prefix.length);
  const matched = elementDef.type.find(t => typeof t?.code === 'string' && t.code.toLowerCase() === suffix.toLowerCase());
  return matched ? { ...elementDef, type: [matched] } : elementDef;
}

export function narrowChoiceTypeForConcreteSegment(
  elementDef: ElementDefinition,
  choiceSegment: string,
  concreteSegment: string,
): ElementDefinition {
  if (!choiceSegment.endsWith('[x]')) return elementDef;
  if (!elementDef.type || elementDef.type.length <= 1) return elementDef;
  const baseName = choiceSegment.slice(0, -3);
  if (!concreteSegment.startsWith(baseName) || concreteSegment === baseName) return elementDef;
  const suffix = concreteSegment.substring(baseName.length);
  const matched = elementDef.type.find(t => typeof t?.code === 'string' && t.code.toLowerCase() === suffix.toLowerCase());
  return matched ? { ...elementDef, type: [matched] } : elementDef;
}

type FhirVersion = 'R4' | 'R5' | 'R6';

const SKIPPED_CHOICE_TYPES = new Set(['Extension', 'Resource', 'DomainResource']);
const elementRulesValidator = new ElementRulesValidator();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissingValue(value: unknown): boolean {
  return value === undefined
    || value === null
    || (Array.isArray(value) && value.length === 0)
    || (typeof value === 'string' && value.trim().length === 0);
}

function parseFiniteMax(max: string | undefined): number | undefined {
  if (typeof max !== 'string' || max === '*' || max.length === 0) return undefined;
  const parsed = Number.parseInt(max, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function formatCandidateLabel(url: string, sd: StructureDefinition): string {
  const versioned = sd.version ? `${url}|${sd.version}` : url;
  return sd.name ? `${versioned} [${sd.name}]` : versioned;
}

async function ensureSnapshot(
  sd: StructureDefinition | null,
  fhirVersion: FhirVersion,
  sdLoader: StructureDefinitionLoader,
): Promise<StructureDefinition | null> {
  if (!sd) return null;
  if (sd.snapshot?.element?.length) return sd;
  if (!sd.differential?.element?.length && !sd.baseDefinition) return null;
  try {
    const elements = await getOrCreateSharedSnapshotGenerator(sdLoader).generateSnapshot(sd, { fhirVersion });
    return elements.length > 0 ? { ...sd, snapshot: { element: elements } } : null;
  } catch {
    return null;
  }
}

function createChoiceSlicingValidator(
  sdLoader: StructureDefinitionLoader,
): SlicingValidator {
  const slicing = new SlicingValidator();
  slicing.setTypeProfileResolver(async (canonical, version, source) => {
    const targetVersion = version ?? 'R4';
    try {
      const loaded = typeof sdLoader.loadReferencedProfile === 'function'
        ? await sdLoader.loadReferencedProfile(canonical, source ?? ({} as StructureDefinition), targetVersion)
        : await sdLoader.loadProfile(canonical, targetVersion);
      return await ensureSnapshot(loaded, targetVersion, sdLoader);
    } catch (error: unknown) {
      if (error instanceof ProfileReferenceUnavailableError) throw error;
      return null;
    }
  });
  return slicing;
}

function validateCandidateSubElements(
  value: Record<string, unknown>,
  sd: StructureDefinition,
  candidateUrl: string,
  typeCode: string,
  basePath: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const label = formatCandidateLabel(candidateUrl, sd);
  const resourceType = basePath.split('.')[0] || typeCode;
  const typePrefix = `${typeCode}.`;
  const pushCardIssue = (code: 'structural-required-element-missing' | 'structural-cardinality-violation', msg: string) =>
    issues.push(createValidationIssue({ code, path: basePath, resourceType, profile: candidateUrl, customMessage: msg, severityOverride: 'error' }));

  for (const el of sd.snapshot?.element ?? []) {
    if (!el.path || el.path === typeCode || !el.path.startsWith(typePrefix)) continue;
    if (el.sliceName || (typeof el.id === 'string' && el.id.includes(':'))) continue;

    const rel = el.path.slice(typePrefix.length);
    let subVal = getNestedValue(value, rel);
    if (subVal === undefined && !rel.includes('.') && rel in value) {
      subVal = value[rel];
    }

    const min = el.min ?? 0;
    if (isMissingValue(subVal)) {
      if (min > 0 && !parentComplexElementAbsent(value, rel)) {
        pushCardIssue('structural-required-element-missing', `${el.path}: minimum required = ${min}, but only found 0 (from ${label})`);
      }
      continue;
    }

    const maxVal = parseFiniteMax(el.max);
    if (Array.isArray(subVal)) {
      if (min > 0 && subVal.length < min) {
        pushCardIssue('structural-cardinality-violation', `${el.path}: minimum required = ${min}, but only found ${subVal.length} (from ${label})`);
      }
      if (maxVal !== undefined && subVal.length > maxVal) {
        pushCardIssue('structural-cardinality-violation', `${el.path}: max allowed = ${maxVal}, but found ${subVal.length} (from ${label})`);
      }
    } else if (el.max === '0') {
      pushCardIssue('structural-cardinality-violation', `${el.path}: max allowed = 0, but found 1 (from ${label})`);
    }

    issues.push(
      ...elementRulesValidator.validate(subVal, el, `${basePath}.${rel}`, candidateUrl)
        .filter(i => i.severity === 'error' || i.severity === 'fatal'),
    );
  }

  return issues;
}

async function validateCandidateSlicing(
  value: Record<string, unknown>,
  sd: StructureDefinition,
  candidateUrl: string,
  typeCode: string,
  basePath: string,
  fhirVersion: FhirVersion,
  sdLoader: StructureDefinitionLoader,
): Promise<ValidationIssue[]> {
  const slicedElements = (sd.snapshot?.element ?? [])
    .filter((el): el is ElementDefinition & { path: string } =>
      Boolean(el.slicing && el.path && el.path.startsWith(`${typeCode}.`)));
  if (slicedElements.length === 0) return [];

  const slicingValidator = createChoiceSlicingValidator(sdLoader);
  const preparedSd = slicingValidator.prepareProfileForSlicing(sd);
  const typePrefix = `${typeCode}.`;
  const issues: ValidationIssue[] = [];

  for (const slicedEl of slicedElements) {
    const rel = slicedEl.path.slice(typePrefix.length);
    let raw = getNestedValue(value, rel);
    if (raw === undefined && !rel.includes('.') && rel in value) raw = value[rel];
    const items = Array.isArray(raw) ? raw : (raw !== undefined && raw !== null ? [raw] : []);
    const sliceIssues = await slicingValidator.validateSlicing(
      items,
      slicedEl.path,
      preparedSd,
      undefined,
      slicedEl.id,
      fhirVersion,
      value,
      slicedEl.path,
    );

    for (const issue of sliceIssues) {
      if (issue.severity !== 'error' && issue.severity !== 'fatal') continue;
      let mappedPath = basePath;
      if (issue.path && issue.path !== slicedEl.path) {
        mappedPath = issue.path.startsWith(typePrefix)
          ? `${basePath}.${issue.path.slice(typePrefix.length)}`
          : basePath;
      }
      issues.push({
        ...issue,
        path: mappedPath,
        profile: candidateUrl,
      });
    }
  }

  return issues;
}

async function loadChoiceCandidates(
  uniqueUrls: readonly string[],
  typeCode: string,
  parentStructureDef: StructureDefinition | undefined,
  fhirVersion: FhirVersion,
  sdLoader: StructureDefinitionLoader,
): Promise<Array<{ url: string; sd: StructureDefinition }> | null> {
  const loadedCandidates: Array<{ url: string; sd: StructureDefinition }> = [];
  for (const url of uniqueUrls) {
    let loaded: StructureDefinition | null = null;
    try {
      loaded = typeof sdLoader.loadReferencedProfile === 'function' && parentStructureDef
        ? await sdLoader.loadReferencedProfile(url, parentStructureDef, fhirVersion)
        : await sdLoader.loadProfile(url, fhirVersion);
    } catch (error: unknown) {
      if (error instanceof ProfileReferenceUnavailableError) throw error;
      loaded = null;
    }
    const sd = await ensureSnapshot(loaded, fhirVersion, sdLoader);
    if (!sd?.snapshot?.element?.length) return null;
    if (sd.type === typeCode) {
      loadedCandidates.push({ url, sd });
    }
  }
  return loadedCandidates.length >= 2 ? loadedCandidates : null;
}

/**
 * Validates a complex datatype value against multiple alternative `type.profile`
 * choices (`ElementDefinition.type[].profile` with `length >= 2`).
 *
 * Succeeds if one candidate conforms with zero errors, warns when multiple
 * candidates match, and reports choice-unmatched + candidate errors if none do.
 */
export async function validateComplexTypeProfileChoices(params: {
  value: Record<string, unknown>;
  typeCode: string;
  profileUrls: readonly string[];
  basePath: string;
  parentStructureDef?: StructureDefinition;
  fhirVersion: FhirVersion;
  sdLoader: StructureDefinitionLoader;
  datatypeInvariantEvaluator: DatatypeInvariantEvaluator;
}): Promise<ValidationIssue[]> {
  const {
    value, typeCode, profileUrls, basePath, parentStructureDef, fhirVersion, sdLoader, datatypeInvariantEvaluator,
  } = params;

  const uniqueUrls = [...new Set(profileUrls.filter((u): u is string => typeof u === 'string' && u.length > 0))];
  if (uniqueUrls.length < 2 || SKIPPED_CHOICE_TYPES.has(typeCode)) return [];

  let loadedCandidates: Array<{ url: string; sd: StructureDefinition }> | null;
  try {
    loadedCandidates = await loadChoiceCandidates(uniqueUrls, typeCode, parentStructureDef, fhirVersion, sdLoader);
  } catch (error: unknown) {
    if (error instanceof ProfileReferenceUnavailableError) {
      return [profileReferenceUnavailableIssue(error, basePath)];
    }
    throw error;
  }
  if (!loadedCandidates) return [];

  const matchedCandidates: Array<{ url: string; sd: StructureDefinition }> = [];
  const attempts: Array<{ url: string; sd: StructureDefinition; errors: ValidationIssue[] }> = [];
  for (const { url, sd } of loadedCandidates) {
    const errors: ValidationIssue[] = [
      ...validateCandidateSubElements(value, sd, url, typeCode, basePath),
      ...datatypeInvariantEvaluator.evaluate({
        value, structureDef: sd, basePath, profileUrl: url, fhirVersion,
      }).filter(i => i.severity === 'error' || i.severity === 'fatal'),
      ...await validateCandidateSlicing(value, sd, url, typeCode, basePath, fhirVersion, sdLoader),
    ];

    if (errors.length === 0) {
      matchedCandidates.push({ url, sd });
    } else {
      attempts.push({ url, sd, errors });
    }
  }

  const resourceType = basePath.split('.')[0] || typeCode;
  if (matchedCandidates.length === 1) return [];
  if (matchedCandidates.length > 1) {
    return [createValidationIssue({
      code: 'profile-type-profile-choice-multiple',
      path: basePath,
      resourceType,
      profile: parentStructureDef?.url,
      customMessage: `Found multiple matching profiles among ${loadedCandidates.length} choices: ${matchedCandidates.map(c => c.url).join(', ')}`,
      details: { choices: uniqueUrls, matchedProfiles: matchedCandidates.map(c => c.url) },
      severityOverride: 'warning',
    })];
  }

  const summary = createValidationIssue({
    code: 'profile-type-profile-choice-unmatched',
    path: basePath,
    resourceType,
    profile: parentStructureDef?.url,
    customMessage: `Unable to find a match for the specified profile among choices: ${uniqueUrls.join(', ')}`,
    details: { choices: uniqueUrls },
    severityOverride: 'error',
  });

  const candidateIssues: ValidationIssue[] = [];
  for (const attempt of attempts) {
    const label = formatCandidateLabel(attempt.url, attempt.sd);
    for (const err of attempt.errors) {
      candidateIssues.push({
        ...err,
        message: `${err.message} (validating against ${label})`,
        details: {
          ...(isRecord(err.details) ? err.details : {}),
          alternativeProfile: attempt.url,
        },
      });
    }
  }

  return [summary, ...candidateIssues];
}

const MAX_VERIFIED_TYPE_PROFILE_ENTRIES = 2_048;
const verifiedTypeProfileResolutionsByBasis = new WeakMap<object, Set<string>>();
const typeProfileLoaderIds = new WeakMap<object, number>();
let nextTypeProfileLoaderId = 1;

function getTypeProfileLoaderId(loader: object): number {
  const existing = typeProfileLoaderIds.get(loader);
  if (existing !== undefined) return existing;
  const next = nextTypeProfileLoaderId++;
  typeProfileLoaderIds.set(loader, next);
  return next;
}

/**
 * Validates that a single non-core `ElementDefinition.type.profile` reference
 * resolves against the package loader or its owning parent StructureDefinition.
 */
export async function validateSingleTypeProfileResolution(params: {
  profileUrl: unknown;
  basePath: string;
  parentStructureDef?: StructureDefinition;
  fhirVersion: FhirVersion;
  sdLoader: StructureDefinitionLoader;
}): Promise<ValidationIssue | null> {
  const { profileUrl, basePath, parentStructureDef, fhirVersion, sdLoader } = params;
  if (
    typeof profileUrl !== 'string'
    || !profileUrl
    || profileUrl.startsWith('http://hl7.org/fhir/StructureDefinition/')
  ) {
    return null;
  }
  const packageBasis = currentPreparedPackageBasis();
  const owner = typeof sdLoader.getDependencyCaptureScope === 'function'
    ? sdLoader.getDependencyCaptureScope()
    : undefined;
  const parentKey = packageBasis
    && parentStructureDef
    && typeof sdLoader.loadReferencedProfile === 'function'
    && isPreparedProfileDefinition(parentStructureDef)
    ? profileDefinitionSourceKey(parentStructureDef)
    : undefined;
  const ownerId = owner ? getTypeProfileLoaderId(owner) : 0;
  const cacheKey = parentKey
    ? `${getTypeProfileLoaderId(sdLoader)}|${ownerId}|${fhirVersion}|${parentKey}|${profileUrl}`
    : undefined;
  if (packageBasis && cacheKey && verifiedTypeProfileResolutionsByBasis.get(packageBasis)?.has(cacheKey)) {
    return null;
  }
  let resolved: StructureDefinition | null = null;
  try {
    resolved = parentStructureDef && typeof sdLoader.loadReferencedProfile === 'function'
      ? await sdLoader.loadReferencedProfile(profileUrl, parentStructureDef, fhirVersion)
      : await sdLoader.loadProfile(profileUrl, fhirVersion);
  } catch (error: unknown) {
    if (error instanceof ProfileReferenceUnavailableError) {
      return profileReferenceUnavailableIssue(error, basePath);
    }
    resolved = null;
  }
  if (resolved) {
    const ownerStillCurrent = owner === undefined
      || (typeof sdLoader.getDependencyCaptureScope === 'function' && sdLoader.getDependencyCaptureScope() === owner);
    if (packageBasis && cacheKey && ownerStillCurrent && currentPreparedPackageBasis() === packageBasis) {
      let verified = verifiedTypeProfileResolutionsByBasis.get(packageBasis);
      if (!verified) {
        verified = new Set();
        verifiedTypeProfileResolutionsByBasis.set(packageBasis, verified);
      }
      if (verified.size < MAX_VERIFIED_TYPE_PROFILE_ENTRIES) verified.add(cacheKey);
    }
    return null;
  }
  return createValidationIssue({
    code: 'profile-type-profile-not-found',
    path: basePath,
    resourceType: basePath.split('.')[0],
    customMessage: `Unknown profile ${profileUrl}`,
    severityOverride: 'error',
  });
}
