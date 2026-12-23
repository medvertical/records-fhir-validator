import type { ValidationIssue } from '@records-fhir/validation-types';
import { getAncestorPaths } from '../business-rules/element-path-resolver.js';
import { getValidationTargets } from '../business-rules/element-validation-targets.js';
import { isConcreteChoiceProperty, resolveFhirSegmentValue, splitConcreteChoiceProperty } from '../core/fhir-primitive-sidecar.js';
import { isFhirResource } from '../core/profile-loader-utils.js';
import { snapshotTypeSource, type ProfileReferenceSource } from '../core/profile-reference-package-inventory.js';
import type { Constraint, ElementDefinition, FhirVersionFamily, StructureDefinition } from '../core/structure-definition-types.js';
import { copyNumberSources } from '../input/fhir-xml-node-converter.js';
import { createValidationIssue } from '../issues/index.js';
import { logger } from '../logger.js';
import { profileCanonicalMetadata, validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import type { ConstraintValidator } from './constraint-validator.js';
import { describeFixedValueMismatches } from './deep-profile-constraint-utils.js';
import { validateSliceElementStringConstraints } from './deep-profile-validator.js';
import { precomputeProfileConformance, type ProfileConformanceCheck } from './fhirpath-as-operator-rewrite.js';
import { focusResourceOf } from './fhirpath-expression-fixer.js';
import { usesDirectExistsDiscrimination, usesResolvedCodeDiscrimination } from './slice-discriminator-constraints.js';
import { getProfileElements, getSlicingDefinition, isSliceInScope } from './slice-info-input.js';
import type { SliceDefinition } from './slice-preparation-scope.js';
import { extractFixedValue, extractPatternValue, getValueAtPath, matchesPattern, valuesMatch } from './slice-utils.js';
import { formatConstraintValue, resourceTypeFromPath, shouldSuppressUnresolvedBindingOnlyMin, validateSliceRootConstraints, type SliceElementMatch } from './slicing-match-policy.js';

export interface ValueOccurrence {
  value: unknown;
  path: string;
}

export interface ChildCardinality {
  path: string;
  count: number;
}

export function resolveValueOccurrences(
  root: unknown,
  relativePath: string,
  // Whether the last segment's values are parents whose children are read next.
  asParents = false,
): ValueOccurrence[] {
  let contexts: ValueOccurrence[] = [{ value: root, path: '' }];
  const segments = relativePath.split('.').filter(Boolean);
  segments.forEach((segment, position) => {
    const descends = asParents || position < segments.length - 1;
    const next: ValueOccurrence[] = [];
    for (const context of contexts) {
      const resolved = resolveFhirSegmentValue(context.value, segment);
      const segmentPath = context.path ? `${context.path}.${segment}` : segment;
      const sidecar = descends && isRecord(context.value) ? context.value[`_${segment}`] : undefined;
      if (Array.isArray(resolved)) {
        resolved.forEach((value, index) => {
          const element = descends ? elementOf(value, Array.isArray(sidecar) ? sidecar[index] : undefined) : value;
          if (element !== undefined && element !== null) next.push({ value: element, path: `${segmentPath}[${index}]` });
        });
      } else if (resolved !== undefined && resolved !== null) {
        next.push({ value: descends ? elementOf(resolved, sidecar) : resolved, path: segmentPath });
      }
    }
    contexts = next;
  });
  return contexts;
}

/** A primitive's own children (`id`, `extension`) sit in its `_name` sidecar. */
function elementOf(value: unknown, sidecar: unknown): unknown {
  if (value === null || typeof value === 'object') return value;
  return isRecord(sidecar) ? sidecar : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function getChildCardinalities(
  root: unknown,
  relativePath: string,
): ChildCardinality[] {
  const segments = relativePath.split('.').filter(Boolean);
  const leaf = segments.pop();
  if (!leaf) return [];

  const parentPath = segments.join('.');
  const parents = parentPath
    ? resolveValueOccurrences(root, parentPath, true)
    : [{ value: root, path: '' }];

  return parents.map(parent => {
    const actual = resolveFhirSegmentValue(parent.value, leaf);
    const count = Array.isArray(actual)
      ? actual.length
      : actual === undefined || actual === null ? 0 : 1;
    return {
      path: parent.path ? `${parent.path}.${leaf}` : leaf,
      count,
    };
  });
}

export { resourceTypeFromPath } from './slicing-match-policy.js';
export { validateSliceRootConstraints } from './slicing-match-policy.js';

export function validateSliceContentConstraints(
  element: unknown,
  slice: SliceDefinition,
  elementPath: string,
  profileSD: StructureDefinition,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const elements = profileSD.snapshot?.element || profileSD.differential?.element || [];
  const slicePrefix = `${slice.path}:${slice.sliceName}`;
  const checkedFixedPaths = new Set<string>();
  const checkedPatternPaths = new Set<string>();
  const requiredPaths = new Map(slice.childMin ?? []);
  const limitedPaths = new Map(slice.childMax ?? []);

  for (const elementDef of elements) {
    const relativePath = getSliceRelativePath(elementDef, slicePrefix);
    if (relativePath === null || relativePath.includes(":")) continue;

    const fixedValue = extractFixedValue(elementDef);
    if (fixedValue !== undefined) {
      checkedFixedPaths.add(relativePath);
      issues.push(...validateSliceFixedValue(element, slice, elementPath, relativePath, fixedValue));
    }

    const patternValue = extractPatternValue(elementDef);
    if (patternValue !== undefined) {
      checkedPatternPaths.add(relativePath);
      issues.push(...validateSlicePatternValue(element, slice, elementPath, relativePath, patternValue));
    }

    const minimum = elementDef.min ?? 0;
    if (minimum > 0) {
      requiredPaths.set(relativePath, Math.max(requiredPaths.get(relativePath) ?? 0, minimum));
    }
    const maximum = elementDef.max === undefined || elementDef.max === '*' ? NaN : Number(elementDef.max);
    if (Number.isInteger(maximum)) limitedPaths.set(relativePath, Math.min(limitedPaths.get(relativePath) ?? maximum, maximum));
  }

  for (const [relativePath, fixedValue] of slice.childFixed ?? []) {
    if (checkedFixedPaths.has(relativePath)) continue;
    if (!isContentConstraintPath(relativePath)) continue;
    issues.push(...validateSliceFixedValue(element, slice, elementPath, relativePath, fixedValue));
  }

  for (const [relativePath, minimum] of requiredPaths) {
    if (!isContentConstraintPath(relativePath)) continue;
    issues.push(...validateMinimumPerParent(element, slice, elementPath, relativePath, minimum));
  }

  // KBV's Mutterpass allows one entry in section:Epikrise.section:Schwangerschaft.
  for (const [relativePath, maximum] of limitedPaths) {
    if (!isContentConstraintPath(relativePath)) continue;
    issues.push(...getChildCardinalities(element, relativePath).filter(cardinality => cardinality.count > maximum)
      .map(cardinality => {
        const issuePath = appendRelativePath(elementPath, cardinality.path);
        return createValidationIssue({
          code: "structural-cardinality-max",
          path: issuePath,
          resourceType: resourceTypeFromPath(elementPath),
          customMessage: `Element ${issuePath} has too many values: expected at most ${maximum}, found ${cardinality.count}`,
          details: { sliceName: slice.sliceName, relativePath, expectedMax: maximum, actualCount: cardinality.count },
        });
      }));
  }

  for (const [relativePath, patternValue] of slice.childPatterns ?? []) {
    if (checkedPatternPaths.has(relativePath)) continue;
    if (!isContentConstraintPath(relativePath)) continue;
    issues.push(...validateSlicePatternValue(element, slice, elementPath, relativePath, patternValue));
  }

  issues.push(...validateSliceElementStringConstraints(element, slicePrefix, elementPath, elements, profileSD.url));

  return issues;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function emitMatchedSliceChildIssues(
  element: unknown,
  slice: SliceDefinition,
  elementPath: string,
  profileSD: StructureDefinition,
  mustSupportSeverity: "warning" | "information" = "warning",
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const snapshot = profileSD.snapshot?.element;
  if (!snapshot?.length) return issues;

  const idPrefix = `${slice.path}:${slice.sliceName}.`;

  for (const elementDef of snapshot) {
    const id = elementDef.id;
    if (!id || !id.startsWith(idPrefix)) continue;

    const relative = id.substring(idPrefix.length);
    if (relative.includes(".") || relative.includes(":")) continue;

    const isRequired = (elementDef.min ?? 0) >= 1;
    const isMustSupport = elementDef.mustSupport === true;
    if (!isRequired && !isMustSupport) continue;

    const actualValue = getValueAtPath(element, relative);
    const isPresent = actualValue !== undefined && actualValue !== null && (!Array.isArray(actualValue) || actualValue.length > 0);
    if (isPresent) continue;
    if (isMustSupport && mustSupportMissingIsSatisfiedBySiblingValue(element, relative)) continue;

    const childPath = `${elementPath}:${slice.sliceName}.${relative}`;
    issues.push(createMissingSliceChildIssue(childPath, slice.sliceName, isRequired, profileSD.url, mustSupportSeverity));
  }

  return issues;
}

function getSliceRelativePath(elementDef: ElementDefinition, slicePrefix: string): string | null {
  const id = elementDef.id;
  const path = elementDef.path;

  if (typeof id === "string" && id.startsWith(`${slicePrefix}.`)) {
    return id.substring(slicePrefix.length + 1);
  }
  if (typeof path === "string" && path.startsWith(`${slicePrefix}.`)) {
    return path.substring(slicePrefix.length + 1);
  }
  return null;
}

function validateSliceFixedValue(
  element: unknown,
  slice: SliceDefinition,
  elementPath: string,
  relativePath: string,
  fixedValue: unknown,
): ValidationIssue[] {
  return resolveValueOccurrences(element, relativePath)
    .filter((occurrence) => !valuesMatch(occurrence.value, fixedValue))
    .flatMap((occurrence) => {
      const occurrencePath = appendRelativePath(elementPath, occurrence.path);
      return describeFixedValueMismatches(occurrence.value, fixedValue).map((mismatch) => {
        const effectiveRelativePath = mismatch.relativePath
          ? `${relativePath}.${mismatch.relativePath}`
          : relativePath;
        const actualSummary = summarizeSliceActualValue(mismatch.actualValue);
        return createValidationIssue({
          code: "profile-slice-fixed-value-mismatch",
          path: appendRelativePath(occurrencePath, mismatch.relativePath),
          resourceType: resourceTypeFromPath(elementPath),
          customMessage: `Slice '${slice.sliceName}' requires '${effectiveRelativePath}' to be '${formatConstraintValue(mismatch.expectedValue)}', found: ${actualSummary}`,
          details: {
            sliceName: slice.sliceName,
            relativePath: effectiveRelativePath,
            expectedValue: mismatch.expectedValue,
            actualValueType: Array.isArray(mismatch.actualValue) ? 'array' : mismatch.actualValue === null ? 'null' : typeof mismatch.actualValue,
          },
        });
      });
    });
}

function summarizeSliceActualValue(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return `[array(${value.length})]`;
  if (typeof value === 'object') return '[object]';
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'number') return '[number]';
  if (typeof value === 'string') return `[string(${value.length})]`;
  return `[${typeof value}]`;
}

function isContentConstraintPath(relativePath: string): boolean {
  // Constraints merged from a profiled slice type can include nested slice labels
  // such as "extension:domain.url". getValueAtPath resolves instance object
  // paths, not StructureDefinition slice labels, so emitting those as runtime
  // fixed/pattern mismatches creates false positives on valid nested slices.
  return !relativePath.split(".").some((segment) => segment.includes(":"));
}

function validateSlicePatternValue(
  element: unknown,
  slice: SliceDefinition,
  elementPath: string,
  relativePath: string,
  patternValue: unknown,
): ValidationIssue[] {
  return resolveValueOccurrences(element, relativePath)
    .filter((occurrence) => !matchesPattern(occurrence.value, patternValue))
    .map((occurrence) =>
      createValidationIssue({
        code: "profile-slice-pattern-mismatch",
        path: appendRelativePath(elementPath, occurrence.path),
        resourceType: resourceTypeFromPath(elementPath),
        customMessage: `Slice '${slice.sliceName}' pattern mismatch at ${relativePath}`,
        details: {
          sliceName: slice.sliceName,
          relativePath,
          expectedPattern: patternValue,
          actualValueType: Array.isArray(occurrence.value) ? 'array' : occurrence.value === null ? 'null' : typeof occurrence.value,
        },
      }),
    );
}

function createMissingSliceChildIssue(
  childPath: string,
  sliceName: string,
  isRequired: boolean,
  profileUrl?: string,
  mustSupportSeverity: "warning" | "information" = "warning",
): ValidationIssue {
  return createValidationIssue({
    code: isRequired ? "required-element-missing" : "profile-mustsupport-missing",
    path: childPath,
    resourceType: resourceTypeFromPath(childPath),
    profile: profileUrl,
    messageParams: { element: childPath },
    details: { sliceName },
    severityOverride: isRequired ? undefined : mustSupportSeverity,
  });
}

function mustSupportMissingIsSatisfiedBySiblingValue(element: unknown, relativePath: string): boolean {
  return /^dataAbsentReason$/i.test(relativePath) && hasAnyChoiceValue(element);
}

function hasAnyChoiceValue(element: unknown): boolean {
  return (
    hasChoiceValue(element, "value") ||
    (isPlainObject(element) &&
      Object.keys(element).some((key) => splitConcreteChoiceProperty(key) !== null && element[key] !== undefined && element[key] !== null))
  );
}

function hasChoiceValue(element: unknown, base: string): boolean {
  if (!isPlainObject(element)) return false;
  if (element[base] !== undefined && element[base] !== null) return true;

  return Object.keys(element).some((key) => isConcreteChoiceProperty(key, base) && element[key] !== undefined && element[key] !== null);
}

function validateMinimumPerParent(
  element: unknown,
  slice: SliceDefinition,
  elementPath: string,
  relativePath: string,
  minimum: number,
): ValidationIssue[] {
  return getChildCardinalities(element, relativePath).flatMap((cardinality) => {
    if (cardinality.count >= minimum) return [];

    const issuePath = appendRelativePath(elementPath, cardinality.path);
    return [
      createValidationIssue({
        code: "structural-cardinality-min",
        path: issuePath,
        resourceType: resourceTypeFromPath(elementPath),
        customMessage: `Element ${issuePath} has too few values: expected at least ${minimum}, found ${cardinality.count}`,
        details: {
          sliceName: slice.sliceName,
          relativePath,
          expectedMin: minimum,
          actualCount: cardinality.count,
        },
      }),
    ];
  });
}

function appendRelativePath(basePath: string, relativePath: string): string {
  return relativePath ? `${basePath}.${relativePath}` : basePath;
}

export type ResourceTypeProfileResolver = (url: string, source?: ProfileReferenceSource) => Promise<StructureDefinition | null>;

/** Published snapshots can copy a type profile's root rules onto a resource field. */
export async function findInlinedResourceConstraints(
  resource: unknown,
  profile: StructureDefinition,
  resolve?: ResourceTypeProfileResolver,
): Promise<ReadonlySet<Constraint>> {
  const inlined = new Set<Constraint>();
  if (!resolve) return inlined;
  const definitions = new Map<ProfileReferenceSource, Map<string, Promise<StructureDefinition | null>>>();
  for (const element of profile.snapshot?.element ?? []) {
    if (!element.path?.includes('.') || !element.constraint?.length) continue;
    const references = element.type?.flatMap(type => (type.profile ?? []).map(url => ({
      url, source: snapshotTypeSource(type, profile),
    }))) ?? [];
    if (!references.length || !getValidationTargets(resource, element.path).some(target => isFhirResource(target.value))) continue;
    const declared = profile.differential?.element?.find(candidate =>
      (candidate.id ?? candidate.path) === (element.id ?? element.path))?.constraint ?? [];
    for (const { url, source } of references) {
      let scoped = definitions.get(source);
      if (!scoped) { scoped = new Map(); definitions.set(source, scoped); }
      let pending = scoped.get(url);
      if (!pending) { pending = resolve(url, source); scoped.set(url, pending); }
      const definition = await pending;
      const roots = (definition?.snapshot?.element ?? definition?.differential?.element ?? [])
        .filter(candidate => candidate.path === definition?.type).flatMap(candidate => candidate.constraint ?? []);
      for (const constraint of element.constraint) {
        // A declaration on the parent profile retains its parent context even
        // if the embedded type happens to declare the same expression.
        if (!declared.some(candidate => sameRule(candidate, constraint))
          && roots.some(candidate => sameRule(candidate, constraint))) inlined.add(constraint);
      }
    }
  }
  return inlined;
}

function sameRule(left: Constraint, right: Constraint): boolean {
  return left.key === right.key && left.expression === right.expression && left.severity === right.severity;
}

type TypeSpec = { code: string; profile?: string[]; targetProfile?: string[] };

interface ProfileConstraintTarget {
  value: unknown;
  path: string;
  typeSpecs: TypeSpec[];
}

type TypeProfileResolver = ResourceTypeProfileResolver;

export async function validateSliceTypeProfileConstraints(
  element: unknown,
  slice: SliceDefinition,
  elementPath: string,
  fhirVersion: FhirVersionFamily,
  typeProfileResolver: TypeProfileResolver | null,
  constraintValidator: ConstraintValidator,
  rootResource?: unknown,
  profileConformance?: ProfileConformanceCheck,
  locateContextInRoot = false,
): Promise<ValidationIssue[]> {
  if (!typeProfileResolver) return [];
  const issues: ValidationIssue[] = [];
  const visitedProfiles = new Set<string>();

  const targets = collectProfileConstraintTargets(element, slice, elementPath);
  for (const target of targets) {
    issues.push(...await validateTargetTypeProfiles({
      target,
      fhirVersion,
      typeProfileResolver,
      constraintValidator,
      rootResource,
      visitedProfiles,
      profileConformance,
      locateContextInRoot,
    }));
  }
  return issues;
}

function collectProfileConstraintTargets(
  element: unknown,
  slice: SliceDefinition,
  elementPath: string,
): ProfileConstraintTarget[] {
  const targets: ProfileConstraintTarget[] = [{
    value: element,
    path: elementPath,
    typeSpecs: slice.type ?? [],
  }];
  for (const [childPath, typeSpecs] of slice.childTypes ?? []) {
    if (countDeclaredProfiles(typeSpecs) !== 1) continue;
    for (const occurrence of resolveValueOccurrences(element, childPath)) {
      targets.push({
        value: occurrence.value,
        path: `${elementPath}.${occurrence.path}`,
        typeSpecs,
      });
    }
  }
  return targets;
}

function countDeclaredProfiles(typeSpecs: TypeSpec[]): number {
  return typeSpecs.reduce((count, typeSpec) => count + (typeSpec.profile?.length ?? 0), 0);
}

async function validateTargetTypeProfiles(input: {
  target: ProfileConstraintTarget;
  fhirVersion: FhirVersionFamily;
  typeProfileResolver: TypeProfileResolver;
  constraintValidator: ConstraintValidator;
  rootResource?: unknown;
  visitedProfiles: Set<string>;
  profileConformance?: ProfileConformanceCheck;
  locateContextInRoot: boolean;
}): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  for (const typeSpec of input.target.typeSpecs) {
    for (const versionedProfileUrl of typeSpec.profile ?? []) {
      const profileUrl = versionedProfileUrl.split('|')[0];
      const visitKey = `${input.target.path}|${profileUrl}`;
      if (input.visitedProfiles.has(visitKey)) continue;
      input.visitedProfiles.add(visitKey);
      try {
        const typeProfile = await input.typeProfileResolver(versionedProfileUrl);
        const profileElements = typeProfile?.snapshot?.element ?? typeProfile?.differential?.element ?? [];
        const typeRoot = typeProfile?.type;
        if (!typeProfile || !typeRoot || !profileElements.some(candidate => candidate.constraint?.length)) continue;
        // The slice value is wrapped as a pseudo-resource so element paths
        // match the type profile, but FHIRPath `%resource` must still see the
        // resource that contains the slice (e.g. gender-amtlich-1 reads
        // `%resource.gender` from the Patient, not from the Extension). A
        // value that is a resource itself (a Bundle in Parameters) is its own
        // `%resource`, which bdl-3 reads for the Bundle type.
        const rootResource = isFhirResource(input.rootResource)
          && (input.locateContextInRoot || !isFhirResource(input.target.value)) ? input.rootResource : undefined;
        const ownFocus = isFhirResource(input.target.value) ? input.target.value : undefined;
        const owners = new Set(rootResource ? getValidationTargets(rootResource, input.target.path)
          .filter(target => target.value === input.target.value)
          .map(target => focusResourceOf(rootResource, target.fullPath)).filter(isFhirResource) : []);
        const focusResource = ownFocus ?? (owners.size === 1 ? [...owners][0] : undefined);
        // The typed projection lets the conformance callback admit an actual
        // datatype profile while preserving an unknown dependency as incomplete.
        const ownResource = isFhirResource(input.target.value) && input.target.value.resourceType === typeRoot;
        const value = ownResource ? input.target.value : copyNumberSources(input.target.value,
          { ...asRecord(input.target.value), resourceType: typeRoot });
        const profileConformance = input.profileConformance
          ? await precomputeProfileConformance(profileElements, value, input.profileConformance, { strictUnknown: !ownResource })
          : undefined;
        const profileIssues = await input.constraintValidator.validate(
          value,
          profileElements,
          typeProfile.url,
          {
            inlinedResourceConstraints: await findInlinedResourceConstraints(value, typeProfile, input.typeProfileResolver),
            fhirVersion: input.fhirVersion,
            ...(rootResource ? { rootResource } : {}),
            ...(input.locateContextInRoot && rootResource
              ? { focusResource: isFhirResource(focusResource) ? focusResource : null } : {}),
            ...(profileConformance ? { profileConformance } : {}),
          },
        );
        issues.push(...profileIssues.map(issue => {
          const sourcePath = issue.path ?? typeRoot;
          return {
            ...issue,
            path: sourcePath === typeRoot
              ? input.target.path
              : sourcePath.startsWith(`${typeRoot}.`)
                ? `${input.target.path}${sourcePath.slice(typeRoot.length)}`
                : input.target.path,
            resourceType: resourceTypeFromPath(input.target.path),
            profile: typeProfile.url,
          };
        }));
      } catch (error) {
        logger.debug('[SlicingValidator] Failed to validate type profile constraints', {
          ...profileCanonicalMetadata(profileUrl),
          ...validationFailureMetadata(error),
        });
      }
    }
  }
  return issues;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function buildInvalidSliceCardinalityIssues(options: { slices: readonly { sliceName?: string; min?: number; max?: string }[]; profile?: StructureDefinition; elementPath: string }): ValidationIssue[] {
  return options.slices.filter(hasContradictorySliceCardinality).map(slice => createValidationIssue({
    code: 'profile-slice-validation-error',
    path: options.elementPath,
    profile: options.profile?.version ? `${options.profile.url}|${options.profile.version}` : options.profile?.url,
    resourceType: resourceTypeFromPath(options.elementPath),
    severityOverride: 'information',
    customMessage: `Slice '${slice.sliceName}' has an inconsistent profile definition: minimum ${slice.min} `
      + `exceeds maximum ${slice.max}. Its cardinality could not be verified.`,
    details: { reason: 'inconsistent-slice-cardinality', sliceName: slice.sliceName, min: slice.min, max: slice.max,
      checkOutcome: 'unverified', validationComplete: false, validationStatus: 'incomplete' },
  }));
}

export function hasContradictorySliceCardinality(slice: { min?: number; max?: string } | undefined): boolean {
  // An unsatisfiable profile bound cannot prove that the resource has too few or too many values.
  return typeof slice?.min === 'number' && typeof slice.max === 'string'
    && /^\d+$/.test(slice.max) && Number.isSafeInteger(Number(slice.max)) && slice.min > Number(slice.max);
}

/** Missing slicing declarations must not hide contradictory publisher metadata. */
export function buildOrphanSliceCardinalityIssues(profile: StructureDefinition, paths?: ReadonlySet<string>): ValidationIssue[] {
  const elements = profile.snapshot?.element ?? [];
  const declarations = new Set(elements.filter(element => element.slicing).map(element => element.path));
  return elements.filter(element => element.sliceName && hasContradictorySliceCardinality(element)
    && !declarations.has(element.path) && (!paths || paths.has(element.path)))
    .flatMap(element => buildInvalidSliceCardinalityIssues({ slices: [element], profile, elementPath: element.path }));
}

interface ValidateMatchedSlicesOptions {
  elements: unknown[];
  elementPath: string;
  /** The sliced element's path in the profile; slice element ids build on it. */
  definitionPath?: string;
  selectedSlicingElementId?: string;
  profile: StructureDefinition;
  slices: SliceDefinition[];
  unresolvedSliceNames: ReadonlySet<string>;
  sliceMatches: ReadonlyMap<string, SliceElementMatch[]>;
  cardinalityMatches: ReadonlyMap<string, SliceElementMatch[]>;
  possibleCardinalityMatches?: ReadonlyMap<string, SliceElementMatch[]>;
  hasUnresolvedReferenceDiscriminator: boolean;
  hasDirectProfileConformanceEvidence?: boolean;
  mustSupportSeverity: 'warning' | 'information';
  fhirVersion: FhirVersionFamily;
  typeProfileResolver: ((profileUrl: string) => Promise<StructureDefinition | null>) | null;
  typeProfileConstraintValidator: ConstraintValidator;
  rootResource?: unknown;
  profileConformance?: ProfileConformanceCheck;
}

export async function validateMatchedSlices(
  options: ValidateMatchedSlicesOptions,
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  for (const slice of options.slices) {
    if (options.unresolvedSliceNames.has(slice.sliceName)) {
      // Missing code/exists metadata still leaves a finite occurrence bound; generic
      // unknowns need the selected definition and complete local source group.
      if (options.elements.length === 0 || slice.resolvedCodeDiscriminators?.size
        || usesDirectExistsDiscrimination(slice.discriminator ?? [])
        || (options.elements.length < slice.min && hasValidSnapshotMinimum(slice, options)
          && hasAttestedUnconditionalGroup(options))) {
        const count = options.cardinalityMatches.get(slice.sliceName)?.length ?? 0;
        appendSliceCardinalityIssues(issues, slice, count, options);
      }
      continue;
    }
    const matchedElements = options.sliceMatches.get(slice.sliceName) || [];
    const count = options.cardinalityMatches.get(slice.sliceName)?.length ?? 0;
    appendSliceCardinalityIssues(issues, slice, count, options);

    for (const matched of matchedElements) {
      const matchedPath = matchedElementPath(options.elementPath, slice.sliceName, matched.index);
      issues.push(...validateSliceRootConstraints(matched.element, slice, matchedPath));
      issues.push(...validateSliceContentConstraints(matched.element, slice, matchedPath, options.profile));
      issues.push(...emitMatchedSliceChildIssues(
        matched.element,
        slice,
        matchedPath,
        options.profile,
        options.mustSupportSeverity,
      ));
      issues.push(...await validateSliceTypeProfileConstraints(
        matched.element,
        slice,
        matchedPath,
        options.fhirVersion,
        options.typeProfileResolver,
        options.typeProfileConstraintValidator,
        options.rootResource,
        options.profileConformance,
        true,
      ));
    }
  }
  return issues;
}

/**
 * A type slice of a choice element (`value[x]:valueQuantity`) matches the
 * single property its name spells, not an item of `value[x]`.
 */
function matchedElementPath(elementPath: string, sliceName: string, index: number): string {
  const lastDot = elementPath.lastIndexOf('.');
  const stem = elementPath.endsWith('[x]') ? elementPath.slice(lastDot + 1, -'[x]'.length) : undefined;
  if (stem && sliceName.startsWith(stem) && /^[A-Z]/.test(sliceName.slice(stem.length))) {
    return `${elementPath.slice(0, lastDot + 1)}${sliceName}`;
  }
  return `${elementPath}[${index}]`;
}

function appendSliceCardinalityIssues(
  issues: ValidationIssue[],
  slice: SliceDefinition,
  count: number,
  options: ValidateMatchedSlicesOptions,
): void {
  if (hasContradictorySliceCardinality(slice)) return;
  const resourceType = resourceTypeFromPath(options.elementPath);
  const possible = options.possibleCardinalityMatches?.get(slice.sliceName)?.length ?? 0;
  const directBound = options.hasDirectProfileConformanceEvidence === true
    && hasAttestedUnconditionalGroup(options) && hasValidSnapshotMinimum(slice, options);
  const profile = options.profile.version ? `${options.profile.url}|${options.profile.version}` : options.profile.url;
  if (
    count + possible < slice.min
    && (!options.hasUnresolvedReferenceDiscriminator
      || usesResolvedCodeDiscrimination(slice.discriminator ?? []) || directBound)
    && !shouldSuppressUnresolvedBindingOnlyMin(slice, options.elements)
  ) {
    if (directBound && possible > 0) issues.push(finiteSliceMinimumIssue(slice, options, count + possible));
    else issues.push(createValidationIssue({
      code: 'profile-slice-min-cardinality',
      profile,
      path: options.elementPath,
      resourceType,
      messageParams: { slice: slice.sliceName, min: slice.min, actual: count },
      ruleId: `slice-min-${slice.sliceName}`,
      details: { sliceName: slice.sliceName },
      target: {
        path: options.elementPath,
        elementId: `${options.definitionPath ?? options.elementPath}:${slice.sliceName}`,
        sliceName: slice.sliceName,
      },
    }));
  } else if (options.elements.length < slice.min && hasValidSnapshotMinimum(slice, options)
    && hasAttestedUnconditionalGroup(options)) {
    issues.push(finiteSliceMinimumIssue(slice, options));
  }

  if (slice.max === '*') return;
  const max = Number.parseInt(slice.max, 10);
  if (count <= max) return;
  issues.push(createValidationIssue({
    code: 'profile-slice-max-cardinality',
    profile,
    path: options.elementPath,
    resourceType,
    messageParams: { slice: slice.sliceName, max: slice.max, actual: count },
    ruleId: `slice-max-${slice.sliceName}`,
    details: { sliceName: slice.sliceName },
  }));
}


type FiniteMinimumOptions = Pick<ValidateMatchedSlicesOptions,
  'elements' | 'slices' | 'profile' | 'definitionPath' | 'elementPath' | 'selectedSlicingElementId' | 'rootResource'>;

/** Incomplete identity cannot defeat a minimum with a complete, applicable local group. */
export function buildFiniteSliceMinimumIssues(options: FiniteMinimumOptions): ValidationIssue[] {
  if (!hasAttestedUnconditionalGroup(options)) return [];
  return options.slices.filter(slice => options.elements.length < slice.min && hasValidSnapshotMinimum(slice, options))
    .map(slice => finiteSliceMinimumIssue(slice, options));
}


function hasValidSnapshotMinimum(slice: SliceDefinition, options: FiniteMinimumOptions): boolean {
  if (hasContradictorySliceCardinality(slice)) return false;
  const element = getProfileElements({ ...options.profile, differential: undefined }).find(candidate =>
    candidate.id === `${options.selectedSlicingElementId}:${slice.sliceName}`
    && candidate.path === options.definitionPath && candidate.sliceName === slice.sliceName);
  const minimum = element?.min;
  // ElementDefinition.min is unsignedInt; malformed metadata cannot prove a bound.
  return typeof minimum === 'number' && Number.isInteger(minimum)
    && minimum >= 0 && minimum <= 2147483647 && minimum === slice.min;
}

export function hasAttestedUnconditionalGroup(options: FiniteMinimumOptions): boolean {
  const path = options.definitionPath;
  if (!path || path.includes(':') || options.selectedSlicingElementId !== path
    || !Array.isArray(options.profile.snapshot?.element)) return false;
  // Differential fallback does not attest a complete snapshot scope.
  const metadata = getProfileElements({ ...options.profile, differential: undefined });
  const samePath = metadata.filter(element => element.path === path);
  // A bare ID cannot restore ancestor identity discarded by a caller. Other
  // scoped declarations at this path keep that selection opaque.
  return new Set(samePath.map(element => element.id)).size === samePath.length
    && samePath.filter(element => getSlicingDefinition(element)).length === 1
    && samePath.some(element => element.id === path && getSlicingDefinition(element))
    && samePath.every(element => element.id === path || isSliceInScope(element, path))
    && getAncestorPaths(path).every(ancestorPath => {
      const ancestors = metadata.filter(element => element.path === ancestorPath);
      return ancestors.length === 1 && ancestors[0].id === ancestorPath
        && !ancestors[0].sliceName && !getSlicingDefinition(ancestors[0]);
    })
    && hasCompleteLocalSourceGroup(options);
}


function hasCompleteLocalSourceGroup(options: FiniteMinimumOptions): boolean {
  const source = options.rootResource;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return false;
  const rootType = 'resourceType' in source ? source.resourceType : undefined;
  if (rootType !== options.profile.type || rootType !== options.definitionPath?.split('.')[0]
    || options.elementPath.replace(/\[\d+\]/g, '') !== options.definitionPath) return false;
  const parts = options.elementPath.split('.');
  const leaf = parts.pop();
  if (!leaf || /\[\d+\]/.test(leaf)) return false;
  const parentPath = parts.join('.');
  const parents = getValidationTargets(source, parentPath).filter(target => target.value != null);
  // An unindexed/flattened parent projection cannot attest one local group.
  if (parents.length !== 1 || parents[0].fullPath !== parentPath) return false;
  const actual = resolveFhirSegmentValue(parents[0].value, leaf);
  const occurrences = actual == null ? [] : Array.isArray(actual) ? actual : [actual];
  return occurrences.length === options.elements.length
    && occurrences.every((value, index) => value === options.elements[index]);
}

function finiteSliceMinimumIssue(
  slice: SliceDefinition, options: FiniteMinimumOptions, upperBound = options.elements.length,
): ValidationIssue {
  return createValidationIssue({
    code: 'profile-slice-min-cardinality',
    profile: options.profile.version ? `${options.profile.url}|${options.profile.version}` : options.profile.url,
    path: options.elementPath,
    resourceType: resourceTypeFromPath(options.elementPath),
    ruleId: `slice-min-${slice.sliceName}`,
    customMessage: `Slice '${slice.sliceName}' requires at least ${slice.min} occurrences, `
      + `but no more than ${upperBound} present occurrences can belong to it.`,
    details: { sliceName: slice.sliceName, cardinalityUpperBound: upperBound, occurrenceCount: options.elements.length },
    target: {
      path: options.elementPath,
      elementId: `${options.definitionPath}:${slice.sliceName}`,
      sliceName: slice.sliceName,
    },
  });
}
