import type { ValidationIssue } from '@records-fhir/validation-types';
import { getValidationTargets, type ValidationTarget } from '../business-rules/element-validation-targets.js';
import { getNestedValue, isPrimitiveType } from '../core/executors/structural-primitive-sanity-rules.js';
import { pinBindingToDependencyPins } from '../core/executors/terminology-binding-dependency-pins.js';
import { findConcreteChoiceProperty } from '../core/fhir-primitive-sidecar.js';
import { isRecord, resourceTypeOf } from '../core/profile-loader-utils.js';
import type { Binding, ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { logger } from '../logger.js';
import { bindingPinSource, lookupProfilePackageDirectory, lookupProfilePackageProvenance, withPinnedCanonicalSource, type PinnedBinding } from '../package/canonical-pin-context.js';
import type { ProfileSourceContext } from '../persistence/index.js';
import { validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import { normalizeCodeSystemIdentity, type SubsumptionOutcome } from './code-system-validation-evidence.js';
import { narrowChoiceTypeElement, narrowChoiceTypeForConcreteSegment, parentComplexElementAbsent } from './slicing-validator.js';
import { resolveContainedValueSet, type BindingStrength } from './terminology-api-cache.js';
import type { CodeSystemValidationResult } from './terminology-api-client.js';
import { TerminologyOperationCache } from './terminology-operation-cache.js';
import type { FhirVersion } from './terminology-server-capabilities-probe.js';
import { assessStoredExpansion, expandFiniteValueSet, type FiniteConcept, type FiniteTerminologyResolver } from './terminology-two-phase-expansion.js';
import { validateHl7IdentifierSystem, type TypeValidator } from './type-validator.js';
import type { ValidateBindingOptions } from './valueset-binding-validator.js';
import { ValueSetCache } from './valueset-cache.js';
import { ValueSetValidatorRuntime } from './valueset-code-binding-subresolvers.js';
import type { ValueSetPackageLoader } from './valueset-package-loader.js';
import { EXTERNAL_CODE_SYSTEMS, type CodeBindingOutcome, type TerminologyResolutionConfig, type ValueSet } from './valueset-types.js';
import { ValueSetValidationPipeline } from './valueset-validation-pipeline.js';

export type {
  CodeSystem,
  TerminologyResolutionConfig,
  TerminologyResolutionStrategy,
  ValueSet,
} from './valueset-types.js';

export interface TerminologyDefinitionLookup {
  readonly cache: ValueSetCache;
  readonly packageLoader: Pick<ValueSetPackageLoader, 'loadCodeSystem' | 'loadCodeSystemOutcome' | 'loadValueSetResource' | 'getPackageDirectories'>;
}

export class ValueSetValidator {
  private readonly runtime: ValueSetValidatorRuntime;
  private readonly pipeline: ValueSetValidationPipeline;

  static readonly EXTERNAL_CODE_SYSTEMS = EXTERNAL_CODE_SYSTEMS;

  constructor(
    cache: ValueSetCache = new ValueSetCache(),
    operationCache: TerminologyOperationCache = new TerminologyOperationCache(),
    packageDirectories?: string[],
  ) {
    this.runtime = new ValueSetValidatorRuntime(cache, operationCache, packageDirectories);
    this.pipeline = new ValueSetValidationPipeline(
      this.runtime,
      () => this.apiClient,
      () => this.codeSystems,
      (...args) => this.resolveCodeBinding(...args),
    );
  }

  /** Retained as a private test seam for terminology transport regressions. */
  private get apiClient() { return this.runtime.apiClient; }

  /** Retained as a private test seam for local CodeSystem regressions. */
  private get codeSystems() { return this.runtime.codeSystems; }

  setResolutionConfig(config: Partial<import('../terminology/terminology-provider.js').TerminologyResolutionWithProviderConfig>): void {
    this.runtime.setResolutionConfig(config);
  }

  withResolutionConfig<T>(
    config: Partial<import('../terminology/terminology-provider.js').TerminologyResolutionWithProviderConfig> | undefined,
    run: () => T,
  ): T {
    return this.runtime.withResolutionConfig(config, run);
  }

  getResolutionConfig(): TerminologyResolutionConfig {
    return this.runtime.getResolutionConfig();
  }

  /** Bind package lookups to the host tenant scope before validation work starts. */
  setSourceContext(context: ProfileSourceContext | undefined): void {
    this.runtime.setSourceContext(context);
  }

  withSourceContext<T>(context: ProfileSourceContext | undefined, run: () => T): T {
    return this.runtime.cache.sourceContexts.runWith(context, run);
  }

  /** Reference and membership lookups must share this instance's stores and request scope. */
  getDefinitionLookup(): TerminologyDefinitionLookup {
    return { cache: this.runtime.cache, packageLoader: this.runtime.packageLoader };
  }

  expandValueSetResource(canonical: string): Promise<ValueSet | null> {
    return this.apiClient.expandValueSetResource(canonical);
  }

  getOperationCache(): TerminologyOperationCache {
    return this.runtime.operationCache;
  }

  registerExternalTerminologyResource(
    resource: unknown,
    fhirVersion: FhirVersion = 'R4',
  ): boolean {
    return this.runtime.registerExternalTerminologyResource(resource, fhirVersion);
  }

  async prewarmValueSet(valueSetUrl: string, fhirVersion?: FhirVersion): Promise<void> {
    return this.runtime.cache.sourceContexts.run(fhirVersion, async () => {
    await this.pipeline.prewarmValueSet(valueSetUrl, fhirVersion);
      });
  }

  isExternalCodeSystem(system: string): boolean {
    return this.pipeline.isExternalCodeSystem(system);
  }

  async validateBinding(
    code: unknown,
    binding: (Binding & PinnedBinding) | undefined,
    elementPath: string,
    options?: ValidateBindingOptions,
  ): Promise<ValidationIssue[]> {
    return this.runtime.cache.sourceContexts.run(options?.fhirVersion, async () => {
    return withPinnedCanonicalSource(binding?.[bindingPinSource],
      () => this.pipeline.validateBinding(code, binding, elementPath, options));
      });
  }

  /** Binding selection and membership must consult the same instance's package stores. */
  async pinBindingToProfile<T extends Binding | undefined>(
    binding: T, profile: Pick<StructureDefinition, 'url' | 'version'>, fhirVersion?: FhirVersion,
  ): Promise<T> {
    return this.runtime.cache.sourceContexts.run(fhirVersion, async () => {
    return pinBindingToDependencyPins(binding, profile, fhirVersion, this.runtime.packageLoader.getPackageDirectories());
      });
  }

  async isValueSetAvailable(
    valueSetUrl: string,
    fhirVersion?: FhirVersion,
  ): Promise<boolean> {
    return this.runtime.cache.sourceContexts.run(fhirVersion, async () => {
    return this.pipeline.isValueSetAvailable(valueSetUrl, fhirVersion);
      });
  }

  async isCodeValidForBinding(
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    bindingStrength: BindingStrength,
    fhirVersion?: FhirVersion,
  ): Promise<boolean> {
    return this.runtime.cache.sourceContexts.run(fhirVersion, async () => {
    return this.pipeline.isCodeValidForBinding(
      code,
      system,
      valueSetUrl,
      bindingStrength,
      fhirVersion,
    );
      });
  }

  /** Tri-state binding validation that distinguishes unverified from invalid. */
  async resolveCodeBindingForBinding(
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    bindingStrength: BindingStrength,
    fhirVersion?: FhirVersion,
    elementPath?: string,
    codeSystemVersion?: string,
  ): Promise<CodeBindingOutcome> {
    return this.runtime.cache.sourceContexts.run(fhirVersion, async () => {
    return this.pipeline.resolveCodeBindingForBinding(
      code,
      system,
      valueSetUrl,
      bindingStrength,
      fhirVersion,
      elementPath,
      codeSystemVersion,
    );
      });
  }

  async validateCodeInCodeSystem(
    code: string,
    system: string,
    display?: string,
    fhirVersion?: FhirVersion,
    codeSystemVersion?: string,
    displayLanguage?: string,
  ): Promise<CodeSystemValidationResult> {
    return this.runtime.cache.sourceContexts.run(fhirVersion, async () => {
    return this.pipeline.validateCodeInCodeSystem(
      code,
      system,
      display,
      fhirVersion,
      codeSystemVersion,
      displayLanguage,
    );
      });
  }

  async validateCodeInLocalCodeSystemOnly(
    code: string,
    system: string,
    display?: string,
    fhirVersion?: FhirVersion,
    codeSystemVersion?: string,
  ): Promise<CodeSystemValidationResult | null> {
    return this.runtime.cache.sourceContexts.run(fhirVersion, async () => {
    return this.pipeline.validateCodeInLocalCodeSystemOnly(
      code,
      system,
      display,
      fhirVersion,
      codeSystemVersion,
    );
      });
  }

  async validateCodeInLocalCodeSystemWithLanguage(
    code: string,
    system: string,
    display?: string,
    fhirVersion?: FhirVersion,
    codeSystemVersion?: string,
    displayLanguage?: string,
  ): Promise<CodeSystemValidationResult | null> {
    return this.runtime.cache.sourceContexts.run(fhirVersion, () =>
      this.pipeline.validateCodeInLocalCodeSystemWithLanguage(code, system, display, fhirVersion, codeSystemVersion, displayLanguage));
  }

  async isCodeInValueSet(
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    fhirVersion?: FhirVersion,
  ): Promise<boolean> {
    return this.runtime.cache.sourceContexts.run(fhirVersion, async () => {
    return this.pipeline.isCodeInValueSet(code, system, valueSetUrl, fhirVersion);
      });
  }

  async resolveCodeMembership(
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    fhirVersion: FhirVersion,
  ): Promise<CodeBindingOutcome> {
    return this.runtime.cache.sourceContexts.run(fhirVersion, async () => {
    return this.pipeline.resolveCodeMembership(code, system, valueSetUrl, fhirVersion);
      });
  }

  async resolveSubsumption(
    system: string,
    codeA: string,
    codeB: string,
  ): Promise<SubsumptionOutcome> {
    return this.runtime.cache.sourceContexts.run(undefined, async () => {
    return this.pipeline.resolveSubsumption(system, codeA, codeB);
      });
  }

  clearCache(): void {
    this.runtime.clearCache();
  }

  getCacheStats() {
    return this.runtime.getCacheStats();
  }

  async preloadCommonValueSets(): Promise<void> {
    return this.runtime.cache.sourceContexts.run(undefined, async () => {
    await this.pipeline.preloadCommonValueSets();
      });
  }

  /** Retained as a private test seam for binding singleflight and failure regressions. */
  private async resolveCodeBinding(
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    bindingStrength: BindingStrength,
    fhirVersion?: FhirVersion,
    elementPath?: string,
    codeSystemVersion?: string,
  ): Promise<CodeBindingOutcome> {
    return this.runtime.cache.sourceContexts.run(fhirVersion, async () => {
    return this.pipeline.resolveCodeBinding(
      code,
      system,
      valueSetUrl,
      bindingStrength,
      fhirVersion,
      elementPath,
      codeSystemVersion,
    );
      });
  }
}

type Family = 'R4' | 'R5' | 'R6';
type Terminology = Pick<ValueSetValidator, 'getDefinitionLookup' | 'pinBindingToProfile' | 'expandValueSetResource'>;
type ValueSetReference = { canonical: string; profile: StructureDefinition };

const MAX_PROOF_CONCEPTS = 50_000;
const LOCAL_ONLY: FiniteTerminologyResolver = {
  valueSet: async () => null,
  codeSystem: async () => null,
};

export interface ComplianceValueSetLookup {
  sameReference(left: ValueSetReference, right: ValueSetReference): boolean;
  concepts(reference: ValueSetReference): Promise<FiniteConcept[] | null>;
}

export function complianceValueSetLookup(terminology: Terminology | undefined, family: Family): ComplianceValueSetLookup {
  const loader = terminology?.getDefinitionLookup().packageLoader;
  const pending = new WeakMap<StructureDefinition, Map<string, Promise<FiniteConcept[] | null>>>();
  const resolver: FiniteTerminologyResolver = loader ? {
    valueSet: canonical => loader.loadValueSetResource(canonical, family),
    codeSystem: (canonical, version) => loader.loadCodeSystem(canonical, family.slice(1), version),
  } : LOCAL_ONLY;

  async function concepts({ canonical, profile }: ValueSetReference): Promise<FiniteConcept[] | null> {
    const [url, version, extra] = canonical.split('|');
    if (!url || version === '' || extra !== undefined) return null;
    const contained = findContainedValueSet(url, profile);
    if (contained) {
      if (version && contained.version !== version) return null;
      const expansion = await expandFiniteValueSet(contained, resolver, MAX_PROOF_CONCEPTS);
      return expansion.coverage === 'complete' ? expansion.concepts : null;
    }
    if (!terminology || url.startsWith('#')) return null;

    const request: { valueSet: string; strength: 'required' } & PinnedBinding = { valueSet: canonical, strength: 'required' };
    const binding = await terminology.pinBindingToProfile(request, profile, family);
    return withPinnedCanonicalSource(binding[bindingPinSource], async () => {
      const reference = binding.valueSet;
      const definition = await resolver.valueSet(reference);
      if (definition) {
        const finite = await expandFiniteValueSet(definition, resolver, MAX_PROOF_CONCEPTS);
        if (finite.coverage === 'complete') return finite.concepts;
      }

      // Resolve an exact edition when local evidence identifies one. A
      // server's default expansion cannot replace a package's other edition.
      const remoteReference = definition?.version ? `${definition.url}|${definition.version}` : reference;
      const remote = await terminology.expandValueSetResource(remoteReference);
      if (!remote) return null;
      const evidence = definition ? { ...definition, expansion: remote.expansion } : remote;
      if (assessStoredExpansion(evidence, MAX_PROOF_CONCEPTS)?.coverage !== 'complete') return null;
      const finite = await expandFiniteValueSet(evidence, resolver, MAX_PROOF_CONCEPTS);
      return finite.coverage === 'complete' ? finite.concepts : null;
    });
  }

  return {
    sameReference(left, right) {
      const canonical = left.canonical;
      if (canonical !== right.canonical || canonical.startsWith('#')
        || findContainedValueSet(canonical.split('|')[0], left.profile)
        || findContainedValueSet(canonical.split('|')[0], right.profile)) return false;
      return lookupProfilePackageDirectory(left.profile) === lookupProfilePackageDirectory(right.profile)
        && JSON.stringify(lookupProfilePackageProvenance(left.profile)) === JSON.stringify(lookupProfilePackageProvenance(right.profile));
    },
    concepts(reference) {
      const { canonical, profile } = reference;
      let cached = pending.get(profile);
      if (!cached) {
        cached = new Map();
        pending.set(profile, cached);
      }
      const previous = cached.get(canonical);
      if (previous) return previous;
      const loaded = concepts(reference).catch(() => null);
      cached.set(canonical, loaded);
      return loaded;
    },
  };
}

export function compareFiniteValueSets(claimed: FiniteConcept[], derived: FiniteConcept[]): {
  extra: string[]; uncertain: boolean;
} {
  const exact = new Set<string>();
  const comparable = new Set<string>();
  const key = ({ system, code }: FiniteConcept, fold: boolean) =>
    JSON.stringify([system && normalizeCodeSystemIdentity(system), fold ? code.toLowerCase() : code]);
  for (const concept of claimed) {
    exact.add(JSON.stringify([key(concept, false), concept.version]));
    comparable.add(key(concept, true));
  }

  const extra: string[] = [];
  let uncertain = false;
  for (const concept of derived) {
    if (exact.has(JSON.stringify([key(concept, false), concept.version]))) continue;
    if (comparable.has(key(concept, true))) uncertain = true;
    else extra.push(concept.code);
  }
  return { extra: [...new Set(extra)].sort(), uncertain };
}

function findContainedValueSet(canonical: string, definition: StructureDefinition): ValueSet | undefined {
  if (!Array.isArray(definition.contained)) return undefined;
  const entry = definition.contained.find((item: unknown) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return false;
    const resource = item as Record<string, unknown>;
    return resource.resourceType === 'ValueSet'
      && (canonical.startsWith('#') ? resource.id === canonical.slice(1) : resource.url === canonical);
  }) as ValueSet | undefined;
  // Contained ValueSets can have just an id. The finite expansion resolver
  // uses a canonical to distinguish composed sets during recursion.
  return entry && (entry.url ? entry : { ...entry, url: canonical });
}

interface ComplexTypeSubElementInput {
  value: unknown;
  elementPath: string;
  subElementDef: ElementDefinition;
  typeCode: string;
  basePath: string;
  profileUrl: string;
  parentStructureDef?: StructureDefinition;
  fhirVersion: 'R4' | 'R5' | 'R6';
}

interface ComplexTypeSubElementDependencies {
  selectBinding?: (binding: Binding | undefined, path: string) => Promise<{ binding: Binding | undefined; issues: ValidationIssue[] }>;
  typeValidator?: TypeValidator;
  valueSetValidator: ValueSetValidator;
  validateNested: (
    value: unknown,
    elementDef: ElementDefinition,
    basePath: string,
    profileUrl: string,
    parentStructureDef: StructureDefinition | undefined,
    fhirVersion: 'R4' | 'R5' | 'R6',
  ) => Promise<ValidationIssue[]>;
}

/** Validate one effective complex-type child and recurse when it is structured. */
export async function validateComplexTypeSubElement(
  input: ComplexTypeSubElementInput,
  dependencies: ComplexTypeSubElementDependencies,
): Promise<ValidationIssue[]> {
  const subPath = resolveSubPath(input);
  const fullPath = `${input.basePath}.${concreteChoiceSegment(subPath, input.value)}`;
  const effectiveElementDef = narrowChoiceTypeElement(
    subPath,
    input.value,
    input.subElementDef,
  );
  let subValue = getNestedValue(input.value, subPath);
  if (subValue === undefined && !subPath.includes('.') && isRecord(input.value) && subPath in input.value) {
    subValue = input.value[subPath];
  }

  if (subValue === undefined && subPath.includes('.')) {
    const repeatingTargets = resolveRepeatingComponentTargets(input.value, subPath);
    if (repeatingTargets) {
      return validateRepeatingComponentTargets(repeatingTargets, subPath, input, dependencies);
    }
  }

  return validateSubValue({ subValue, fullPath, effectiveElementDef, missingCheckSubPath: subPath }, input, dependencies);
}

const CODED_TYPES = new Set(['CodeableConcept', 'Coding']);

/**
 * A datatype's own binding on a coded child — `Identifier.type` is bound
 * extensibly to IdentifierType — applies wherever the datatype is used, as
 * in the reference validator, which warns when no coding comes from an
 * extensible value set. Resource snapshots stop at the datatype, so only
 * this pass sees it.
 */
async function validateCodedSubElementBinding(
  subValue: object,
  elementDef: ElementDefinition,
  fullPath: string,
  input: ComplexTypeSubElementInput,
  dependencies: ComplexTypeSubElementDependencies,
): Promise<ValidationIssue[]> {
  if (!(elementDef.type ?? []).some(type => CODED_TYPES.has(type.code))) return [];
  const items = Array.isArray(subValue)
    ? subValue.map((item, index) => [item, `${fullPath}[${index}]`] as const)
    : [[subValue, fullPath] as const];
  const issues: ValidationIssue[] = [];
  for (const [item, itemPath] of items) {
    const selection = await selectedBinding(elementDef.binding, itemPath, input, dependencies);
    issues.push(...selection.issues);
    if (selection.binding?.strength !== 'required' && selection.binding?.strength !== 'extensible') continue;
    try {
      issues.push(...await dependencies.valueSetValidator.validateBinding(
        item,
        selection.binding,
        itemPath,
        {
          profileUrl: input.profileUrl,
          fhirVersion: input.fhirVersion,
          containedValueSet: resolveContainedValueSet(input.parentStructureDef, selection.binding.valueSet) ?? undefined,
        },
      ));
    } catch (error) {
      issues.push(bindingFailure(itemPath, input, selection.binding));
      logger.debug(
        `[ComplexTypeValidator] binding check failed for ${itemPath}`,
        validationFailureMetadata(error),
      );
    }
  }
  return issues;
}

async function selectedBinding(binding: Binding | undefined, path: string, input: ComplexTypeSubElementInput,
  dependencies: ComplexTypeSubElementDependencies) {
  try {
    const selection = dependencies.selectBinding ? await dependencies.selectBinding(binding, path) : { binding, issues: [] };
    return { ...selection, binding: selection.binding
      ? await pinnedBinding(selection.binding, input, dependencies.valueSetValidator) : undefined };
  } catch {
    return { binding: undefined, issues: [bindingFailure(path, input, binding)] };
  }
}

function bindingFailure(path: string, input: ComplexTypeSubElementInput, binding: Binding | undefined): ValidationIssue {
  return createValidationIssue({ code: 'terminology-binding-unverified', path, resourceType: path.split('.')[0], profile: input.profileUrl,
    customMessage: 'The effective binding could not be checked because its selection or resolution failed.',
    severityOverride: 'information', details: { validationComplete: false, validationStatus: 'incomplete',
      reason: 'binding-resolution-failure', valueSet: binding?.valueSet },
  });
}

/**
 * A binding is read in the release of the package that owns its definition,
 * as the terminology aspect reads it: an unversioned CARIN BB 2.0.0 value set
 * is the 2.0.0 one, not the newest release on disk.
 */
async function pinnedBinding<T extends Binding | undefined>(binding: T, input: ComplexTypeSubElementInput, valueSetValidator: ValueSetValidator): Promise<T> {
  if (!input.parentStructureDef) return binding;
  const pinBinding = valueSetValidator.pinBindingToProfile?.bind(valueSetValidator) ?? pinBindingToDependencyPins;
  return pinBinding(binding, input.parentStructureDef, input.fhirVersion);
}

/**
 * `diagnosis[x]` names the element; the instance names the choice it made
 * (`diagnosisCodeableConcept`), which is where its findings belong and where
 * the terminology aspect reports the same binding.
 */
function concreteChoiceSegment(subPath: string, value: unknown): string {
  if (!subPath.endsWith('[x]') || subPath.includes('.') || !isRecord(value)) return subPath;
  return findConcreteChoiceProperty(value, subPath.slice(0, -'[x]'.length)) ?? subPath;
}

function resolveSubPath(input: ComplexTypeSubElementInput): string {
  if (input.elementPath.startsWith(`${input.typeCode}.`)) {
    return input.elementPath.substring(input.typeCode.length + 1);
  }
  let subPath = input.subElementDef.path.replace(`${input.typeCode}.`, '');
  if (subPath.includes('.')) {
    const prefix = input.basePath.replace(/\[\d+\]/g, '');
    if (subPath.startsWith(prefix + '.')) {
      subPath = subPath.substring(prefix.length + 1);
    }
  }
  return subPath;
}

/**
 * getNestedValue cannot see through a repeating inline component (e.g.
 * Dosage.doseAndRate is 0..*): an array intermediate makes it return
 * undefined, so descendants like doseAndRate.dose[x] would silently skip
 * primitive validation. Fan out per array item instead — but only when an
 * intermediate actually resolved through an array (an indexed target path);
 * genuinely missing values keep the aggregate handling in validateSubValue.
 */
function resolveRepeatingComponentTargets(
  value: unknown,
  subPath: string,
): ValidationTarget[] | null {
  if (!isRecord(value)) return null;
  const fannedOut = getValidationTargets(value, subPath)
    .filter(target => target.fullPath.includes('['));
  return fannedOut.length > 0 ? fannedOut : null;
}

async function validateRepeatingComponentTargets(
  targets: ValidationTarget[],
  subPath: string,
  input: ComplexTypeSubElementInput,
  dependencies: ComplexTypeSubElementDependencies,
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  const choiceSegment = subPath.split('.').pop() ?? '';
  for (const target of targets) {
    const concreteSegment = (target.fullPath.split('.').pop() ?? '').replace(/\[\d+\]$/, '');
    const targetElementDef = narrowChoiceTypeForConcreteSegment(
      input.subElementDef,
      choiceSegment,
      concreteSegment,
    );
    issues.push(...await validateSubValue({
      subValue: target.value,
      fullPath: `${input.basePath}.${target.fullPath}`,
      effectiveElementDef: targetElementDef,
      // The fan-out only yields targets whose parent item exists, so the
      // absent-parent guard must not swallow per-item required checks.
      missingCheckSubPath: null,
    }, input, dependencies));
  }
  return issues;
}

async function validateSubValue(
  resolved: {
    subValue: unknown;
    fullPath: string;
    effectiveElementDef: ElementDefinition;
    /** Sub-path for the absent-parent guard; null when the parent is known present. */
    missingCheckSubPath: string | null;
  },
  input: ComplexTypeSubElementInput,
  dependencies: ComplexTypeSubElementDependencies,
): Promise<ValidationIssue[]> {
  const { subValue, fullPath, effectiveElementDef, missingCheckSubPath } = resolved;
  const isValueMissing = subValue === undefined || subValue === null
    || (Array.isArray(subValue) && subValue.length === 0)
    || (typeof subValue === 'string' && subValue.trim().length === 0);
  const minCardinality = input.subElementDef.min ?? 0;

  if (isValueMissing && minCardinality > 0) {
    if (missingCheckSubPath !== null && parentComplexElementAbsent(input.value, missingCheckSubPath)) {
      return [];
    }
    return [createValidationIssue({
      code: 'structural-required-element-missing',
      path: fullPath,
      resourceType: resourceTypeOf(input.value, 'Unknown'),
      profile: input.profileUrl,
      messageParams: { element: fullPath },
    })];
  }

  if (typeof subValue === 'object' && subValue !== null) {
    const declaredTypes = effectiveElementDef.type?.map(type => type.code) || [];
    const allPrimitive = declaredTypes.length > 0
      && declaredTypes.every(type => isPrimitiveType(type));
    if (allPrimitive && dependencies.typeValidator) {
      return dependencies.typeValidator.validate(
        subValue,
        effectiveElementDef.type || [],
        fullPath,
        input.profileUrl,
        input.fhirVersion,
        input.value,
      );
    }
    return [
      ...await validateCodedSubElementBinding(subValue, effectiveElementDef, fullPath, input, dependencies),
      ...await dependencies.validateNested(
        subValue, effectiveElementDef, fullPath, input.profileUrl, input.parentStructureDef, input.fhirVersion,
      ),
    ];
  }

  if (subValue === undefined || subValue === null) return [];

  const issues: ValidationIssue[] = [];
  const selection = await selectedBinding(effectiveElementDef.binding, fullPath, input, dependencies);
  issues.push(...selection.issues);
  if (selection.binding?.strength === 'required') {
    try {
      issues.push(...await dependencies.valueSetValidator.validateBinding(
        subValue,
        selection.binding,
        fullPath,
        {
          profileUrl: input.profileUrl,
          fhirVersion: input.fhirVersion,
          containedValueSet: resolveContainedValueSet(input.parentStructureDef, selection.binding.valueSet) ?? undefined,
        },
      ));
    } catch (error) {
      issues.push(bindingFailure(fullPath, input, selection.binding));
      logger.debug(
        `[ComplexTypeValidator] binding check failed for ${fullPath}`,
        validationFailureMetadata(error),
      );
    }
  }

  if (dependencies.typeValidator) {
    issues.push(...await dependencies.typeValidator.validate(
      subValue,
      effectiveElementDef.type || [],
      fullPath,
      input.profileUrl,
      input.fhirVersion,
      input.value,
    ));
  }
  if (input.subElementDef.path === 'Identifier.system') {
    const sidIssue = await validateHl7IdentifierSystem(subValue, fullPath, input.profileUrl);
    if (sidIssue) issues.push(sidIssue);
  }
  return issues;
}
