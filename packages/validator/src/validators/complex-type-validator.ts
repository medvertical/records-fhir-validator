import type { ValidationIssue } from '@records-fhir/validation-types';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { matchesDefinitionInstancePath } from '../core/choice-type-path.js';
import { isPrimitiveType, mergeElementConstraints } from '../core/executors/structural-primitive-sanity-rules.js';
import { resolveFhirSegmentValue } from '../core/fhir-primitive-sidecar.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { ElementDefinition, ElementType, StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { logger } from '../logger.js';
import { validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';
import { captureValidationDependency, isValidationDependencySnapshotActive } from '../validation-dependency-snapshot.js';
import { checkAttachmentHasContent } from './attachment-validator.js';
import { validateChoiceTypeProperties } from './choice-type-property-validator.js';
import { checkRangeBounds, DatatypeInvariantEvaluator, isRangeBoundType } from './invariant-registry.js';
import { createProfileBindingSelector } from './profile-binding-selection.js';
import type { ValueSetLoaderLike } from './slice-info-extractor.js';
import { narrowChoiceTypeForConcreteSegment, rewriteChoiceTypeBasePath, shouldSkipComplexDeepValidation, validateComplexTypeProfileChoices, validateSingleTypeProfileResolution } from './slicing-validator.js';
import { withoutExemptExtensionExampleUrls, type TypeValidator } from './type-validator.js';
import type { ValueSetPackageLoader } from './valueset-package-loader.js';
import { validateComplexTypeSubElement, ValueSetValidator } from './valueset-validator.js';

type FhirVersion = 'R4' | 'R5' | 'R6';

const MAX_TYPE_DEFINITION_CACHE_ENTRIES = 128;
const MAX_EFFECTIVE_ELEMENTS_CACHE_ENTRIES = 1024;

export class ComplexTypeDefinitionResolver {
  private readonly typeDefinitionCache = new BoundedLruCache<
    string,
    Promise<StructureDefinition | null>
  >(MAX_TYPE_DEFINITION_CACHE_ENTRIES);
  private readonly effectiveElementsCache = new BoundedLruCache<
    string,
    Promise<Map<string, ElementDefinition> | null>
  >(MAX_EFFECTIVE_ELEMENTS_CACHE_ENTRIES);
  private readonly profileCacheIds = new WeakMap<StructureDefinition, number>();
  private nextProfileCacheId = 1;

  constructor(private readonly sdLoader: StructureDefinitionLoader) {}

  async loadTypeDefinition(
    typeCode: string, fhirVersion: FhirVersion = 'R4',
  ): Promise<StructureDefinition | null> {
    if (!isValidationDependencySnapshotActive({ evidenceOnly: true })) return this.getTypeDefinition(typeCode, fhirVersion);
    return captureValidationDependency('profile', 'complex-type-definition', [typeCode, fhirVersion],
      () => this.getTypeDefinition(typeCode, fhirVersion), this);
  }

  private async getTypeDefinition(
    typeCode: string,
    fhirVersion: FhirVersion = 'R4',
  ): Promise<StructureDefinition | null> {
    const key = `${fhirVersion}|${typeCode}`;
    let promise = this.typeDefinitionCache.get(key);
    if (!promise) {
      promise = this.sdLoader
        .loadProfile(`http://hl7.org/fhir/StructureDefinition/${typeCode}`, fhirVersion)
        .then(sd => sd?.snapshot?.element ? sd : null)
        .catch(error => {
          logger.debug(
            `[ComplexTypeValidator] Could not load base StructureDefinition for ${typeCode}`,
            validationFailureMetadata(error),
          );
          return null;
        });
      this.typeDefinitionCache.set(key, promise);
      void promise.then(result => {
        // A missing definition may become available after a package install or
        // a transient source failure. Successful definitions remain cached.
        if (!result) this.typeDefinitionCache.delete(key);
      });
    }
    return promise;
  }

  async buildEffectiveElements(
    typeCode: string, basePath: string, parentStructureDef?: StructureDefinition, fhirVersion: FhirVersion = 'R4',
  ): Promise<Map<string, ElementDefinition> | null> {
    const read = () => this.getEffectiveElements(typeCode, basePath, parentStructureDef, fhirVersion);
    if (!isValidationDependencySnapshotActive({ evidenceOnly: true })) return read();
    const key = this.getEffectiveElementsCacheKey(typeCode, basePath, parentStructureDef, fhirVersion);
    const entries = await captureValidationDependency('profile', 'complex-type-elements', key, async () => {
      const elements = await read();
      return elements ? [...elements] : null;
    }, this);
    return entries ? new Map(entries) : null;
  }

  private async getEffectiveElements(
    typeCode: string,
    basePath: string,
    parentStructureDef?: StructureDefinition,
    fhirVersion: FhirVersion = 'R4',
  ): Promise<Map<string, ElementDefinition> | null> {
    const cacheKey = this.getEffectiveElementsCacheKey(
      typeCode,
      basePath,
      parentStructureDef,
      fhirVersion,
    );
    let promise = this.effectiveElementsCache.get(cacheKey);
    if (!promise) {
      promise = this.buildEffectiveElementsUncached(
        typeCode,
        basePath,
        parentStructureDef,
        fhirVersion,
      );
      this.effectiveElementsCache.set(cacheKey, promise);
      void promise.then(result => {
        if (!result) this.effectiveElementsCache.delete(cacheKey);
      });
    }
    return promise;
  }

  async resolveMatchingType(
    value: unknown,
    types: ElementDefinition['type'],
    fhirVersion: FhirVersion = 'R4',
  ): Promise<ElementType | undefined> {
    if (!types?.length) return undefined;
    if (types.length === 1) return types[0];

    const complexCandidates = types.filter(type => !isPrimitiveType(type.code));
    if (complexCandidates.length === 0) return types[0];
    if (complexCandidates.length === 1) return complexCandidates[0];

    const valueKeys = value && typeof value === 'object' ? Object.keys(value) : [];
    if (valueKeys.length === 0) return complexCandidates[0];

    let bestMatch = complexCandidates[0];
    let maxMatches = -1;
    for (const type of complexCandidates) {
      const definition = await this.loadTypeDefinition(type.code, fhirVersion);
      if (!definition?.snapshot?.element) continue;

      const validKeys = new Set(definition.snapshot.element.flatMap(element => {
        const parts = element.path.split('.');
        return parts.length === 2 && parts[0] === type.code ? [parts[1]] : [];
      }));
      const matchCount = valueKeys.filter(key => validKeys.has(key)).length;
      logger.debug('[ComplexTypeValidator] Type candidate evaluated', {
        matchCount,
        valueKeyCount: valueKeys.length,
      });
      if (matchCount > maxMatches) {
        maxMatches = matchCount;
        bestMatch = type;
      }
    }

    logger.debug('[ComplexTypeValidator] Resolved complex type', {
      candidateCount: types.length,
    });
    return bestMatch;
  }

  private async buildEffectiveElementsUncached(
    typeCode: string,
    basePath: string,
    parentStructureDef?: StructureDefinition,
    fhirVersion: FhirVersion = 'R4',
  ): Promise<Map<string, ElementDefinition> | null> {
    const baseTypeDef = await this.loadTypeDefinition(typeCode, fhirVersion);
    if (!baseTypeDef?.snapshot?.element) {
      logger.debug(`[ComplexTypeValidator] No base StructureDefinition found for type: ${typeCode}`);
      return null;
    }

    const effective = new Map<string, ElementDefinition>();
    for (const element of baseTypeDef.snapshot.element) {
      effective.set(element.path, { ...element });
    }
    for (const [typePath, profileElement] of this.extractProfileConstraints(
      typeCode,
      basePath,
      parentStructureDef,
    )) {
      const base = effective.get(typePath);
      if (base) {
        effective.set(typePath, mergeElementConstraints(base, profileElement));
      } else {
        const relativePath = typePath.substring(typeCode.length + 1);
        if (!relativePath.includes('.')) {
          effective.set(typePath, { ...profileElement, path: typePath });
        }
      }
    }
    return effective;
  }

  private getEffectiveElementsCacheKey(
    typeCode: string,
    basePath: string,
    parentStructureDef: StructureDefinition | undefined,
    fhirVersion: FhirVersion,
  ): string {
    const parentKey = parentStructureDef ? this.getProfileCacheId(parentStructureDef) : 'base';
    return `${fhirVersion}|${typeCode}|${parentKey}|${basePath.replace(/\[\d+\]/g, '')}`;
  }

  private getProfileCacheId(profile: StructureDefinition): number {
    const existing = this.profileCacheIds.get(profile);
    if (existing !== undefined) return existing;
    const assigned = this.nextProfileCacheId++;
    this.profileCacheIds.set(profile, assigned);
    return assigned;
  }

  private extractProfileConstraints(
    typeCode: string,
    basePath: string,
    parentStructureDef?: StructureDefinition,
  ): Map<string, ElementDefinition> {
    const result = new Map<string, ElementDefinition>();
    if (!parentStructureDef?.snapshot?.element) return result;

    const basePathPrefix = basePath.replace(/\[\d+\]/g, '');
    const depth = basePathPrefix.split('.').length;
    for (const element of parentStructureDef.snapshot.element) {
      if (element.sliceName || (typeof element.id === 'string' && element.id.includes(':'))) continue;
      const segments = element.path.split('.');
      if (segments.length <= depth || !matchesDefinitionInstancePath(segments.slice(0, depth).join('.'),
        basePathPrefix, parentStructureDef.snapshot.element)) continue;
      const relativePath = segments.slice(depth).join('.');
      result.set(`${typeCode}.${relativePath}`, element);
    }
    return result;
  }
}

export function checkExtensionExt1(extValue: unknown, basePath: string): ValidationIssue | null {
    const extension = asRecord(extValue);
    if (!extension) return null;

    const hasNestedExtension = Array.isArray(extension.extension) && extension.extension.length > 0;
    const hasValueX = Object.keys(extension).some(k => /^value[A-Z]/.test(k)) ||
        resolveFhirSegmentValue(extension, 'value[x]') !== undefined;

    if (hasNestedExtension !== hasValueX) return null;

    const detail = hasNestedExtension
        ? 'both child extensions AND a value[x]'
        : 'neither child extensions nor a value[x]';
    return createValidationIssue({
        code: 'profile-constraint-violation',
        path: basePath,
        resourceType: typeof extension.resourceType === 'string' ? extension.resourceType : 'Extension',
        customMessage:
            `ext-1 violation at ${basePath}: Extension must have either ` +
            `extensions or value[x], not both. Found ${detail}.`,
        severityOverride: 'error',
        details: {
            constraintKey: 'ext-1',
            hasNestedExtension,
            hasValueX,
        },
    });
}

export function checkPeriodPer1(period: unknown, basePath: string): ValidationIssue | null {
    const periodRecord = asRecord(period);
    if (!periodRecord) return null;
    const { start, end } = periodRecord;
    if (typeof start !== 'string' || typeof end !== 'string') return null;
    if (start.length === 0 || end.length === 0) return null;

    const isBackwards = isFhirDateTimeBackwards(start, end);
    if (!isBackwards) return null;

    return createValidationIssue({
        code: 'business-invalid-period-end',
        path: basePath,
        resourceType: typeof periodRecord.resourceType === 'string' ? periodRecord.resourceType : 'Period',
        customMessage: `per-1 violation at ${basePath}: Period.end (${end}) is before Period.start (${start}).`,
        severityOverride: 'error',
        details: { constraintKey: 'per-1', start, end, reason: 'backwards' },
    });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : undefined;
}

function isFhirDateTimeBackwards(start: string, end: string): boolean {
    const startRange = parseFhirDateTimeRange(start);
    const endRange = parseFhirDateTimeRange(end);
    if (startRange && endRange) {
        return startRange.endMillis > endRange.endMillis;
    }

    return end < start;
}

type DateTimeRange = {
    startMillis: number;
    endMillis: number;
};

function parseFhirDateTimeRange(value: string): DateTimeRange | null {
    const match = value.match(
        /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})?)?)?)?$/,
    );
    if (!match) return null;

    const [, yearRaw, monthRaw, dayRaw, hourRaw, , , fractionRaw, offsetRaw] = match;
    const year = Number(yearRaw);

    if (!monthRaw) {
        return utcRange(
            Date.UTC(year, 0, 1, 0, 0, 0, 0),
            Date.UTC(year + 1, 0, 1, 0, 0, 0, 0) - 1,
        );
    }

    const month = Number(monthRaw);
    if (!dayRaw) {
        return utcRange(
            Date.UTC(year, month - 1, 1, 0, 0, 0, 0),
            Date.UTC(year, month, 1, 0, 0, 0, 0) - 1,
        );
    }

    const day = Number(dayRaw);
    if (!hourRaw) {
        return utcRange(
            Date.UTC(year, month - 1, day, 0, 0, 0, 0),
            Date.UTC(year, month - 1, day + 1, 0, 0, 0, 0) - 1,
        );
    }

    if (!offsetRaw) return null;

    const millis = Date.parse(value);
    if (!Number.isFinite(millis)) return null;

    const fractionPrecision = fractionRaw?.length ?? 0;
    const uncertaintyMillis = fractionPrecision > 0 ? Math.max(0, 10 ** (3 - Math.min(3, fractionPrecision)) - 1) : 999;
    return utcRange(millis, millis + uncertaintyMillis);
}

function utcRange(startMillis: number, endMillis: number): DateTimeRange | null {
    if (!Number.isFinite(startMillis) || !Number.isFinite(endMillis)) return null;
    return { startMillis, endMillis };
}

const URI_IDENTIFIER_SYSTEM = 'urn:ietf:rfc:3986';

/**
 * An identifier in the `urn:ietf:rfc:3986` system is itself a URI, so its
 * value needs a scheme: a bare OID (`2.16.840.1.113883.19.5`) needs its
 * `urn:oid:` prefix. The reference validator rejects such a value, and a
 * `file:` value only counts with a path or authority after the scheme.
 */
export function checkUriIdentifierValue(identifier: Record<string, unknown>, path: string): ValidationIssue | null {
    const { system, value } = identifier;
    if (system !== URI_IDENTIFIER_SYSTEM || typeof value !== 'string' || isAbsoluteUri(value)) return null;
    return createValidationIssue({
        code: 'identifier-uri-value-not-absolute',
        path: `${path}.value`,
        resourceType: path.split('.')[0],
        customMessage: `If identifier.system is '${URI_IDENTIFIER_SYSTEM}', then the identifier.value must be a full URI (e.g. start with a scheme)`,
        severityOverride: 'error',
        details: { fieldPath: `${path}.value` },
    });
}

function isAbsoluteUri(value: string): boolean {
    const scheme = value.match(/^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/s);
    if (!scheme) return false;
    return scheme[1].toLowerCase() !== 'file' || scheme[2].startsWith('/') || scheme[2].includes(':');
}

export function validateCoreTypeInvariants(
    value: object,
    typeCode: string,
    basePath: string,
    fhirVersion: 'R4' | 'R5' | 'R6',
): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    if (typeCode === 'Extension') {
        const ext1Issue = checkExtensionExt1(value, basePath);
        if (ext1Issue) issues.push(ext1Issue);
    }
    // The resource walker finds attachments by name and shape; here the type is known.
    if (typeCode === 'Attachment') {
        const noContentIssue = checkAttachmentHasContent(value as Record<string, unknown>, basePath);
        if (noContentIssue) issues.push(noContentIssue);
    }
    if (typeCode === 'Identifier') {
        const uriValueIssue = checkUriIdentifierValue(value as Record<string, unknown>, basePath);
        if (uriValueIssue) issues.push(uriValueIssue);
    }
    if (typeCode === 'Period') {
        const per1Issue = checkPeriodPer1(value, basePath);
        if (per1Issue) issues.push(per1Issue);
    }
    if (isRangeBoundType(typeCode)) {
        const boundsIssue = checkRangeBounds(value, basePath, typeCode, fhirVersion);
        if (boundsIssue) issues.push(boundsIssue);
    }
    return issues;
}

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
