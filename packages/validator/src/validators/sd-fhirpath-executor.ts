import { isProxy } from 'node:util/types';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { isFhirResource } from '../core/fhir-resource.js';
import type { Constraint, StructureDefinition } from '../core/structure-definition-types.js';
import type { SDConstraintCollector } from './sd-constraint-collector.js';
import { SDElementMatcher } from './sd-element-matcher.js';
import {
    createFHIRPathContext,
    type FHIRPathBundleInput,
} from './fhirpath-functions.js';
import { logger } from '../logger.js';
import type { SDFHIRPathExpressionCache } from './sd-fhirpath-expression-cache.js';
import {
    createSDFHIRPathInvocationTable,
} from './sd-fhirpath-runtime.js';
import type { FHIRPathTerminologyResolver } from './fhirpath-async-terminology.js';
import { ValueSetCache } from './valueset-cache.js';
import { SDFHIRPathConstraintRunner } from './sd-fhirpath-constraint-runner.js';
import type { SDFHIRPathEvaluationScope } from './sd-fhirpath-evaluation-scope.js';
import type { ProfileConformanceLookup } from './sd-fhirpath-profile-conformance.js';
import type { ReferenceResolver } from './slice-types.js';
import { FhirPathDecimalInput } from './fhirpath-decimal-input.js';

export { evaluateSpecialisedRootConstraint } from './sd-fhirpath-specialised-root-constraints.js';

export interface SDFHIRPathContext {
    resource: unknown;
    resourceType: string;
    structureDef: StructureDefinition;
    /**
     * FHIRPath `%resource` / `%rootResource` context. This differs from
     * `resource` when a non-resource datatype is validated recursively, for
     * example an Extension profile attached to Patient.gender.
     */
    rootResource?: unknown;
    /**
     * FHIRPath `%resource` when `resource` stands in for a datatype: the
     * resource that contains the validated Extension, not the Bundle around it.
     */
    focusResource?: unknown;
    inlinedResourceConstraints?: ReadonlySet<Constraint>;
    bundle?: FHIRPathBundleInput;
    bundleResources?: Map<string, unknown>; // Map of fullUrl/id to resource
    fhirVersion?: 'R4' | 'R5' | 'R6';
    terminologyResolver?: FHIRPathTerminologyResolver;
    /** Conformance to the profiles conformsTo() names, established beforehand. */
    profileConformance?: ProfileConformanceLookup;
    referenceResolver?: ReferenceResolver | null;
    /** Optional sink populated with every unsliced constraint evaluated by this pass. */
    evaluatedConstraints?: Set<Constraint>;
}

export class SDFHIRPathExecutor {
    private readonly valueSetCache: ValueSetCache;
    private readonly constraintRunner: SDFHIRPathConstraintRunner;
    private readonly elementMatcher: SDElementMatcher;

    constructor(
        cache: ValueSetCache = new ValueSetCache(),
        expressionCache?: SDFHIRPathExpressionCache,
        constraintCollector?: SDConstraintCollector,
        elementMatcher: SDElementMatcher = new SDElementMatcher(),
    ) {
        this.valueSetCache = cache;
        this.constraintRunner = new SDFHIRPathConstraintRunner(
            cache,
            expressionCache,
            constraintCollector,
        );
        this.elementMatcher = elementMatcher;
    }

    /**
     * Execute ALL FHIRPath constraints from StructureDefinition
     */
    async execute(context: SDFHIRPathContext): Promise<ValidationIssue[]> {
        const {
            resource,
            resourceType,
            structureDef,
            bundle,
            bundleResources,
            fhirVersion = 'R4',
            terminologyResolver,
        } = context;
        if (!structureDef || !resource) return [];

        const plan = isPlainValidationInput(resource) ? this.constraintRunner.executionPlan(structureDef) : undefined;
        const sameRoot = Boolean(plan && structureDef.snapshot?.element?.[0]?.path === resourceType);
        if (sameRoot && plan && !plan.hasRoot && !plan.parents.size) return [];

        const rootResource = context.rootResource ?? resource;
        const profileUrl = structureDef.url;
        const decimalInput = new FhirPathDecimalInput(fhirVersion, structureDef.type ?? resourceType);
        // Build FHIRPath context lazily so expressions without resolve()/memberOf()/conformsTo()
        // never pay to index Bundle entries.
        const buildContext = () => createFHIRPathContext(
            rootResource,
            bundleResources ?? bundle,
            this.valueSetCache,
            decimalInput.conformance(context.profileConformance),
            context.referenceResolver,
            structureDef,
        );
        const userInvocationTable = createSDFHIRPathInvocationTable(buildContext);
        const evaluationScope: SDFHIRPathEvaluationScope = {
            bundle: bundleResources ?? bundle,
            fhirVersion,
            profileUrl,
            resource,
            resourceType,
            rootResource,
            focusResource: context.focusResource !== undefined ? context.focusResource
              : structureDef.kind === 'resource' && isFhirResource(resource) ? resource : undefined,
            inlinedResourceConstraints: context.inlinedResourceConstraints,
            terminologyResolver,
            userInvocationTable,
            referenceResolver: context.referenceResolver,
            decimalInput,
            evaluatedConstraints: context.evaluatedConstraints,
        };

        const matchResult = sameRoot && plan && !plan.parents.size
            ? { matches: [], constraintElements: [], unmatchedPaths: [] }
            : this.elementMatcher.match(resource, structureDef, sameRoot && plan ? plan.parents : undefined);

        logger.debug(`[SDFHIRPathExecutor] Matched ${matchResult.matches.length} elements, ${matchResult.constraintElements.length} with constraints`);

        const issues = await this.constraintRunner.evaluate(
            matchResult,
            structureDef,
            resourceType,
            evaluationScope,
        );

        logger.debug(`[SDFHIRPathExecutor] Found ${issues.length} violations`);

        return issues;
    }

    getExpressionCacheStats(): ReturnType<SDFHIRPathExpressionCache['getStats']> {
        return this.constraintRunner.getExpressionCacheStats();
    }

    clearExpressionCache(): void {
        this.constraintRunner.clearExpressionCache();
    }
}

const plainValidationInputCache = new WeakMap<object, boolean>();

/** Selective walks assume inert JSON; accessors, proxies, and class instances keep full traversal. */
function isPlainValidationInput(root: unknown): boolean {
    if (root === null || typeof root === 'string' || typeof root === 'boolean' || typeof root === 'number') return true;
    if (typeof root !== 'object' || isProxy(root)) return false;
    const cached = plainValidationInputCache.get(root);
    if (cached !== undefined) return cached;
    const queue = [root];
    const seen = new WeakSet<object>();
    while (queue.length > 0) {
        const value = queue.pop();
        if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') continue;
        if (typeof value !== 'object' || isProxy(value) || seen.has(value)) {
            plainValidationInputCache.set(root, false);
            return false;
        }
        seen.add(value);
        const array = Array.isArray(value);
        const prototype = Object.getPrototypeOf(value);
        if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
            plainValidationInputCache.set(root, false);
            return false;
        }
        const keys = Reflect.ownKeys(value);
        if (array && keys.length !== value.length + 1) {
            plainValidationInputCache.set(root, false);
            return false;
        }
        for (const key of keys) {
            if (array && key === 'length') continue;
            if (typeof key !== 'string' || (array && !/^(0|[1-9]\d*)$/.test(key))) {
                plainValidationInputCache.set(root, false);
                return false;
            }
            const property = Object.getOwnPropertyDescriptor(value, key);
            if (!property || !property.enumerable || !('value' in property)) {
                plainValidationInputCache.set(root, false);
                return false;
            }
            queue.push(property.value);
        }
    }
    plainValidationInputCache.set(root, true);
    return true;
}
