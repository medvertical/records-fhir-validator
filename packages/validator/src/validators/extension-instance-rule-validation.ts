import { ProfileReferenceUnavailableError, profileReferenceUnavailableIssue } from '../core/profile-reference-authority.js';
import type { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { resourceTypeOf } from '../core/fhir-resource.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import { createValidationIssue } from '../issues/index.js';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { definitionReferencingProfile } from './extension-definition-extractor.js';
import { validateAgainstExtensionProfile } from './extension-profile-validation.js';
import {
  createExtensionModifierMismatchIssue,
  validateExtensionStructure,
  validateExtensionValueType,
} from './extension-structure-rules.js';
import type { ExtensionDefinition, ExtensionValidationContext } from './extension-types.js';
import { validateExtensionValueElements } from './extension-value-profile-validation.js';
import type { SnapshotGenerator } from '../core/snapshot-generator.js';
import type { ElementRulesValidator } from './element-rules-validator.js';
import type { SDFHIRPathExecutor } from './sd-fhirpath-executor.js';
import type { TypeValidator } from './type-validator.js';
import type { ValueSetValidator } from './valueset-validator.js';

export interface ExtensionInstanceRuleDependencies {
  elementRulesValidator: ElementRulesValidator;
  extensionProfileCache: BoundedLruCache<string, StructureDefinition>;
  sdFHIRPathExecutor: SDFHIRPathExecutor;
  sdLoader: StructureDefinitionLoader;
  snapshotGenerator?: SnapshotGenerator;
  typeValidator: TypeValidator;
  valueSetValidator: ValueSetValidator;
}

interface ExtensionInstanceRuleInput {
  context: ExtensionValidationContext;
  definition: ExtensionDefinition | undefined;
  extension: Record<string, unknown>;
  extensionPath: string;
  extensionType: 'extension' | 'modifierExtension';
  skipUniversalChecks: boolean;
  url: string;
}

export async function validateExtensionInstanceRules(
  dependencies: ExtensionInstanceRuleDependencies,
  input: ExtensionInstanceRuleInput,
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  const resourceType = resourceTypeOf(input.context.resource, 'Unknown');

  if (!input.definition && input.context.strictMode) {
    issues.push(createValidationIssue({
      code: 'profile-extension-not-in-profile',
      path: input.extensionPath,
      resourceType,
      messageParams: { url: input.url, profileUrl: input.context.profileSD.url },
    }));
  }
  if (!input.skipUniversalChecks) {
    issues.push(...validateExtensionStructure(
      input.extension,
      input.extensionType,
      input.extensionPath,
      resourceType,
    ));
  }
  if (input.definition) {
    issues.push(...await validateDefinedExtension(
      dependencies,
      input.extension,
      input.definition,
      input.extensionType,
      input.extensionPath,
      input.context,
    ));
  }

  return issues;
}

async function validateDefinedExtension(
  dependencies: ExtensionInstanceRuleDependencies,
  extension: Record<string, unknown>,
  definition: ExtensionDefinition,
  extensionType: 'extension' | 'modifierExtension',
  extensionPath: string,
  context: ExtensionValidationContext,
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  const resourceType = resourceTypeOf(context.resource, 'Unknown');
  const reportedModifierMismatch = extensionType === 'modifierExtension' && !definition.isModifier;
  if (reportedModifierMismatch) {
    issues.push(createExtensionModifierMismatchIssue(
      typeof extension.url === 'string' ? extension.url : definition.url,
      extensionType,
      extensionPath,
      resourceType,
    ));
  }
  const valueTypeCodes = definition.typeCodes?.filter(type => type !== 'Extension') ?? [];
  if (valueTypeCodes.length > 0) {
    issues.push(...validateExtensionValueType(
      extension,
      valueTypeCodes,
      extensionPath,
      resourceType,
    ));
  }
  if (definition.inlineValueElement) {
    issues.push(...await validateExtensionValueElements({
      extension,
      valueElements: [definition.inlineValueElement],
      path: extensionPath,
      profileUrl: definition.ownerProfileUrl ?? context.profileUrl,
      context,
      typeValidator: dependencies.typeValidator,
      valueSetValidator: dependencies.valueSetValidator,
      elementRulesValidator: dependencies.elementRulesValidator,
      sdLoader: dependencies.sdLoader,
    }));
  }
  if (definition.profileUrl) {
    try {
    issues.push(...await validateAgainstExtensionProfile({
      extension,
      extensionType,
      skipModifierMismatchCheck: reportedModifierMismatch,
      profileUrl: definition.profileUrl,
      path: extensionPath,
      context,
      sdLoader: dependencies.sdLoader,
      typeValidator: dependencies.typeValidator,
      valueSetValidator: dependencies.valueSetValidator,
      elementRulesValidator: dependencies.elementRulesValidator,
      profileCache: dependencies.extensionProfileCache,
      sdFHIRPathExecutor: dependencies.sdFHIRPathExecutor,
      snapshotGenerator: dependencies.snapshotGenerator,
      referencingProfile: definitionReferencingProfile(definition, context.profileSD),
    }));
    } catch (error: unknown) {
      if (!(error instanceof ProfileReferenceUnavailableError)) throw error;
      issues.push(profileReferenceUnavailableIssue(error, extensionPath));
    }
  }
  return issues;
}
