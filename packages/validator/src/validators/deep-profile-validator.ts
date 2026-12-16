/**
 * Deep Profile Validator
 * 
 * Performs comprehensive validation against StructureDefinition elements.
 * Goes beyond basic cardinality to check:
 * - All element constraints
 * - Fixed values
 * - Pattern values
 * - Required bindings (from SD)
 * - Nested element requirements
 * - Type-specific constraints
 * 
 * This brings Records to full parity with HAPI's profile validation depth.
 */

import type { ValidationIssue } from '@records-fhir/validation-types';
import type {
    StructureDefinition,
    ElementDefinition,
} from '../core/structure-definition-types.js';
import { getCompiledProfilePlan, type CompiledProfilePlan } from '../core/compiled-profile-plan.js';
import { createValidationIssue } from '../issues/index.js';
import {
    matchesPattern,
    valueMatchesFixedConstraint,
} from './slice-utils.js';
import { logger } from '../logger.js';
import { profileCanonicalMetadata } from '../utils/sensitive-logging-metadata.js';
import {
    getValidationTargets,
    type ValidationTarget,
} from '../business-rules/element-validation-targets.js';
import {
    buildRequiredBindingDetails,
    describeFixedValueMismatches,
    describePatternMismatch,
    extractFixedConstraint,
    extractMaxSize,
    extractMaxValue,
    extractMinLength,
    extractMinValue,
    extractPatternValue,
    formatProfileIssueValue,
    hasRequiredBindingValue,
    validateElementMaxSize,
} from './deep-profile-constraint-utils.js';
import {
    extractRegexConstraint,
    validateElementStringRegex,
} from './element-string-constraints.js';

// ============================================================================
// Types
// ============================================================================

export interface DeepProfileValidationContext {
    resource: unknown;
    resourceType: string;
    structureDef: StructureDefinition;
    profileUrl?: string;
}

interface PreparedElementConstraints {
    fixed: ReturnType<typeof extractFixedConstraint>;
    pattern: unknown;
    min: number | undefined;
    max: number | undefined;
    minLength: number | undefined;
    maxSize: number | undefined;
    regex: string | undefined;
}

interface CompiledDeepProfileConstraint {
    elementDef: ElementDefinition;
    constraints: PreparedElementConstraints;
}

const compiledDeepProfileConstraints = new WeakMap<CompiledProfilePlan, readonly CompiledDeepProfileConstraint[]>();

function getDeepProfileConstraints(structureDef: StructureDefinition): readonly CompiledDeepProfileConstraint[] {
    const plan = getCompiledProfilePlan(structureDef);
    const cached = compiledDeepProfileConstraints.get(plan);
    if (cached) return cached;
    const compiled: CompiledDeepProfileConstraint[] = [];
    for (const elementDef of plan.unslicedElements) {
        const constraints: PreparedElementConstraints = {
            fixed: extractFixedConstraint(elementDef),
            pattern: extractPatternValue(elementDef),
            min: extractMinValue(elementDef),
            max: extractMaxValue(elementDef),
            minLength: extractMinLength(elementDef),
            maxSize: extractMaxSize(elementDef),
            regex: extractRegexConstraint(elementDef),
        };
        if (constraints.fixed?.value === undefined && constraints.pattern === undefined
            && constraints.min === undefined && constraints.max === undefined
            && constraints.minLength === undefined && constraints.maxSize === undefined
            && constraints.regex === undefined
            && elementDef.binding?.strength !== 'required' && elementDef.maxLength === undefined) {
            continue;
        }
        compiled.push({ elementDef, constraints });
    }
    compiledDeepProfileConstraints.set(plan, compiled);
    return compiled;
}

// ============================================================================
// Deep Profile Validator
// ============================================================================

export class DeepProfileValidator {

    /**
     * Validate resource against all StructureDefinition constraints
     */
    validate(context: DeepProfileValidationContext): ValidationIssue[] {
        const { resource, resourceType, structureDef } = context;
        const issues: ValidationIssue[] = [];

        const elements = structureDef?.snapshot?.element;
        if (!Array.isArray(elements)) {
            return issues;
        }

        logger.debug('[DeepProfileValidator] Validating resource against profile', {
            resourceType,
            ...profileCanonicalMetadata(structureDef.url || 'unknown'),
        });

        // Iterate only precompiled constrained unsliced elements from CompiledProfilePlan.
        for (const { elementDef, constraints } of getDeepProfileConstraints(structureDef)) {
            if (elementDef.path === resourceType) continue;
            for (const target of getValidationTargets(resource, elementDef.path)) {
                issues.push(...this.validateTarget(target, resourceType, elementDef, constraints));
            }
        }

        return issues;
    }

    private validateTarget(
        target: ValidationTarget,
        resourceType: string,
        elementDef: ElementDefinition,
        constraints: PreparedElementConstraints,
    ): ValidationIssue[] {
        const issues: ValidationIssue[] = [];
        const value = target.value;
        const path = target.fullPath || elementDef.path;

        // 1. Check fixed values
        const fixedConstraint = constraints.fixed;
        const fixedValue = fixedConstraint?.value;
        if (fixedConstraint && fixedValue !== undefined && value !== undefined) {
            if (!valueMatchesFixedConstraint(value, fixedValue, fixedConstraint.key)) {
                for (const mismatch of describeFixedValueMismatches(value, fixedValue)) {
                    const issuePath = mismatch.relativePath ? `${path}.${mismatch.relativePath}` : path;
                    issues.push(createValidationIssue({
                        code: 'profile-fixed-value-mismatch',
                        path: issuePath,
                        resourceType,
                        customMessage: `Value must be exactly '${formatProfileIssueValue(mismatch.expectedValue)}'`,
                        severityOverride: 'error',
                    }));
                }
            }
        }

        // 2. Check pattern values
        const patternValue = constraints.pattern;
        if (patternValue !== undefined && value !== undefined) {
            if (!matchesPattern(value, patternValue)) {
                const mismatch = describePatternMismatch(path, value, patternValue);
                issues.push(createValidationIssue({
                    code: 'profile-pattern-mismatch',
                    path,
                    resourceType,
                    customMessage: mismatch.message,
                    severityOverride: 'error',
                    details: mismatch.details,
                }));
            }
        }

        // 3. Check required bindings
        // Skip named slice elements – their binding is enforced by the slicing/terminology
        // validator and should not be re-checked here against the parent array.
        if (elementDef.binding && elementDef.binding.strength === 'required' && !elementDef.sliceName) {
            if (value !== undefined && !Array.isArray(value) && !hasRequiredBindingValue(value)) {
                issues.push(createValidationIssue({
                    code: 'profile-required-binding-violation',
                    path,
                    resourceType,
                    customMessage: `Value does not satisfy required binding to ${elementDef.binding.valueSet}`,
                    severityOverride: 'error',
                    details: buildRequiredBindingDetails(value, elementDef.binding),
                }));
            }
        }

        // 4. Check min/max length constraints
        if (constraints.minLength !== undefined && typeof value === 'string') {
            if (value.length < constraints.minLength) {
                issues.push(createValidationIssue({
                    code: 'profile-min-length-violation',
                    path,
                    resourceType,
                    customMessage: `Value '${value}' is shorter than permitted minimum length of ${constraints.minLength}`,
                    severityOverride: 'error',
                }));
            }
        }
        if (elementDef.maxLength !== undefined && typeof value === 'string') {
            if (value.length > elementDef.maxLength) {
                issues.push(createValidationIssue({
                    code: 'profile-max-length-exceeded',
                    path,
                    resourceType,
                    customMessage: `String length ${value.length} exceeds maximum ${elementDef.maxLength}`,
                    severityOverride: 'error',
                }));
            }
        }
        const maxSizeIssue = validateElementMaxSize(value, elementDef, path, resourceType, undefined, constraints.maxSize);
        if (maxSizeIssue) issues.push(maxSizeIssue);
        if (constraints.regex !== undefined && typeof value === 'string') {
            const regexIssue = validateElementStringRegex(value, constraints.regex, path, resourceType);
            if (regexIssue) issues.push(regexIssue);
        }

        // 5. Check minValue/maxValue for numerical types
        if (typeof value === 'number') {
            const minValue = constraints.min;
            const maxValue = constraints.max;

            if (minValue !== undefined && value < minValue) {
                issues.push(createValidationIssue({
                    code: 'profile-min-value-violation',
                    path,
                    resourceType,
                    customMessage: `Value ${value} is less than minimum ${minValue}`,
                    severityOverride: 'error',
                }));
            }

            if (maxValue !== undefined && value > maxValue) {
                issues.push(createValidationIssue({
                    code: 'profile-max-value-violation',
                    path,
                    resourceType,
                    customMessage: `Value ${value} is greater than maximum ${maxValue}`,
                    severityOverride: 'error',
                }));
            }
        }

        return issues;
    }

}

// Singleton
export const deepProfileValidator = new DeepProfileValidator();
