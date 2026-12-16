import type { ValidationIssue } from '@records-fhir/validation-types';
import type { TypeValidator } from './type-validator.js';
import { ValueSetValidator } from './valueset-validator.js';
import type { ValueSetPackageLoader } from './valueset-package-loader.js';
import type { ValueSetLoaderLike } from './slice-info-extractor.js';
import type { StructureDefinition, ElementDefinition } from '../core/structure-definition-types.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import { logger } from '../logger.js';
import {
    isPrimitiveType,
} from '../core/executors/structural-executor-helpers.js';
import { validateCoreTypeInvariants } from './complex-type-core-invariants.js';
import {
    narrowChoiceTypeForConcreteSegment,
    rewriteChoiceTypeBasePath,
    shouldSkipComplexDeepValidation,
} from './complex-type-path-rules.js';
import { validationFailureMetadata } from '../utils/validation-execution-failure.js';
import { ComplexTypeDefinitionResolver } from './complex-type-definition-resolver.js';
import { validateComplexTypeSubElement } from './complex-type-sub-element-validation.js';
import { DatatypeInvariantEvaluator } from './datatype-invariant-evaluator.js';
import { withoutExemptExtensionExampleUrls } from './example-url-rule.js';
import { createProfileBindingSelector } from './profile-binding-selection.js';
import { validateChoiceTypeProperties } from './choice-type-property-validator.js';
import {
    validateComplexTypeProfileChoices,
    validateSingleTypeProfileResolution,
} from './complex-type-profile-choice-validator.js';

export class ComplexTypeValidator {
    private valueSetValidator: ValueSetValidator;
    private readonly definitionResolver: ComplexTypeDefinitionResolver;
    private readonly datatypeInvariantEvaluator = new DatatypeInvariantEvaluator();

    constructor(
        private readonly sdLoader: StructureDefinitionLoader,
        private typeValidator?: TypeValidator,
        valueSetValidator: ValueSetValidator = new ValueSetValidator(),
    ) {
        this.valueSetValidator = valueSetValidator;
        this.definitionResolver = new ComplexTypeDefinitionResolver(sdLoader);
    }

    configureTerminologyResolution(config: Partial<import('../terminology/terminology-provider.js').TerminologyResolutionWithProviderConfig>): void {
        this.valueSetValidator.setResolutionConfig(config);
    }

    async validateComplexTypeSubElements(
        value: unknown,
        elementDef: ElementDefinition,
        basePath: string,
        profileUrl: string,
        parentStructureDef?: StructureDefinition,
        fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
        rootResource?: unknown,
    ): Promise<ValidationIssue[]> {
        const issues: ValidationIssue[] = [];

        try {
            if (!elementDef.type || elementDef.type.length === 0) return issues;

            logger.debug('[ComplexTypeValidator] Resolving complex type', {
                pathDepth: basePath.split('.').length,
                candidateCount: elementDef.type.length,
            });
            // A concrete choice property (`valueQuantity`) already names its type;
            // key-shape matching across all value[x] candidates may otherwise pick
            // a wrong lookalike (e.g. `{value: 2}` matching `uuid.value`).
            if (typeof value !== 'object' || value === null) return issues;
            const effectiveTypes = elementDef.type.length === 1 ? elementDef.type : narrowChoiceTypeForConcreteSegment(
                elementDef,
                elementDef.path?.split('.').pop() ?? '',
                (basePath.split('.').pop() ?? '').replace(/\[\d+\]$/, ''),
            ).type ?? elementDef.type;
            const primaryType = effectiveTypes.length === 1 ? effectiveTypes[0]
                : await this.definitionResolver.resolveMatchingType(value, effectiveTypes, fhirVersion);
            if (!primaryType) return issues;
            if (isPrimitiveType(primaryType.code)) return issues;
            if (shouldSkipComplexDeepValidation(basePath)) return issues;

            basePath = rewriteChoiceTypeBasePath(basePath, primaryType.code);

            if (Array.isArray(value)) {
                for (let i = 0; i < value.length; i++) {
                    const el = value[i];
                    if (el && typeof el === 'object' && !Array.isArray(el)) {
                        issues.push(...await this.validateComplexTypeSubElements(
                            el, elementDef, `${basePath}[${i}]`, profileUrl, parentStructureDef, fhirVersion, rootResource
                        ));
                    }
                }
                return issues;
            }

            issues.push(...this.validateCoreTypeInvariants(value, primaryType.code, basePath, fhirVersion));

            if (Array.isArray(primaryType.profile) && primaryType.profile.length > 1) {
                issues.push(...await validateComplexTypeProfileChoices({
                    value: value as Record<string, unknown>,
                    typeCode: primaryType.code,
                    profileUrls: primaryType.profile,
                    basePath,
                    parentStructureDef,
                    fhirVersion,
                    sdLoader: this.sdLoader,
                    datatypeInvariantEvaluator: this.datatypeInvariantEvaluator,
                }));
            } else if (Array.isArray(primaryType.profile) && primaryType.profile.length === 1) {
                const unresolvedIssue = await validateSingleTypeProfileResolution({
                    profileUrl: primaryType.profile[0],
                    basePath,
                    parentStructureDef,
                    fhirVersion,
                    sdLoader: this.sdLoader,
                });
                if (unresolvedIssue) issues.push(unresolvedIssue);
            }

            const typeDefinition = await this.definitionResolver.loadTypeDefinition(
                primaryType.code, fhirVersion,
            );
            if (typeDefinition) {
                issues.push(...this.validateTypeDefinitionRules(
                    value as Record<string, unknown>, typeDefinition, primaryType.code, basePath, profileUrl, fhirVersion,
                ));
            }

            const effectiveElements = await this.definitionResolver.buildEffectiveElements(
                primaryType.code, basePath, parentStructureDef, fhirVersion
            );
            if (!effectiveElements) return issues;

            const selectBinding = createProfileBindingSelector({
                profile: parentStructureDef,
                rootResource,
                basePath,
                value,
                fhirVersion,
                loader: this.sdLoader,
                valueSetLoader: this.getSliceValueSetLoader(fhirVersion),
            });

            const typePrefix = `${primaryType.code}.`;
            const proto = Object.getPrototypeOf(value);
            const isPlainRecord = proto === Object.prototype || proto === null;
            for (const [elementPath, subElementDef] of effectiveElements.entries()) {
                if (subElementDef.path === primaryType.code) continue;
                if (isPlainRecord && isAbsentOptionalDirectProperty(value, elementPath, typePrefix, subElementDef)) continue;
                const subIssues = await validateComplexTypeSubElement({
                    value,
                    elementPath,
                    subElementDef,
                    typeCode: primaryType.code,
                    basePath,
                    profileUrl,
                    parentStructureDef,
                    fhirVersion,
                }, {
                    selectBinding,
                    typeValidator: this.typeValidator,
                    valueSetValidator: this.valueSetValidator,
                    validateNested: (...args) => this.validateComplexTypeSubElements(...args, rootResource),
                });
                issues.push(...(primaryType.code === 'Extension'
                    ? withoutExemptExtensionExampleUrls(value, subIssues)
                    : subIssues));
            }
        } catch (error) {
            logger.debug(
                `[ComplexTypeValidator] Error validating complex type sub-elements for ${basePath}`,
                validationFailureMetadata(error),
            );
        }

        return issues;
    }

    private validateCoreTypeInvariants(
        value: object,
        typeCode: string,
        basePath: string,
        fhirVersion: 'R4' | 'R5' | 'R6',
    ): ValidationIssue[] {
        return validateCoreTypeInvariants(value, typeCode, basePath, fhirVersion);
    }

    private validateTypeDefinitionRules(
        value: Record<string, unknown>,
        structureDef: StructureDefinition,
        typeCode: string,
        basePath: string,
        profileUrl: string,
        fhirVersion: 'R4' | 'R5' | 'R6',
    ): ValidationIssue[] {
        const issues = this.datatypeInvariantEvaluator.evaluate({
            value,
            structureDef,
            basePath,
            profileUrl,
            fhirVersion,
        });
        // Extension.value[x] multiple variants are already reported by extension-structure-rules.
        if (typeCode !== 'Extension') {
            issues.push(...validateChoiceTypeProperties(value, structureDef, {
                basePath,
                resourceType: basePath.split('.')[0],
                multipleOnly: true,
            }));
        }
        return issues;
    }

    private getSliceValueSetLoader(fhirVersion: 'R4' | 'R5' | 'R6'): ValueSetLoaderLike | null {
        const loader = this.valueSetValidator.getDefinitionLookup?.().packageLoader as Partial<ValueSetPackageLoader> | undefined;
        if (typeof loader?.loadValueSet !== 'function') return null;
        return {
            loadValueSet: async (url: string) => {
                const codes = await loader.loadValueSet!(url, fhirVersion);
                if (!codes || codes.length === 0) return null;
                if (typeof loader.hasIncompleteExpansion === 'function' && await loader.hasIncompleteExpansion(url, fhirVersion)) return null;
                if (typeof loader.getUnenumerableSystemIncludes === 'function' && (await loader.getUnenumerableSystemIncludes(url, fhirVersion)).length > 0) return null;
                if (typeof loader.getIncludeConceptFilters === 'function' && (await loader.getIncludeConceptFilters(url, fhirVersion)).length > 0) return null;
                return codes;
            },
        };
    }

}

function isAbsentOptionalDirectProperty(
    value: object,
    elementPath: string,
    typePrefix: string,
    subElementDef: ElementDefinition,
): boolean {
    if ((subElementDef.min ?? 0) !== 0 || !elementPath.startsWith(typePrefix)) return false;
    const directName = elementPath.slice(typePrefix.length);
    return !directName.includes('.')
        && !directName.includes('[')
        && !directName.includes(':')
        && !(directName in value)
        && !(`_${directName}` in value);
}
