import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { resolveFhirSegmentValue } from '../core/fhir-primitive-sidecar.js';

/**
 * HL7-defined extensions that aren't shipped in the R4 core SD bundle but
 * are universally recognised by the Java reference validator (it auto-loads
 * the FHIR extensions IG). Treating them as "known" suppresses the
 * `profile-extension-not-found` false positive that doesn't appear in Java
 * baselines for fixtures like ips-link. Cross-version URLs
 * (`http://hl7.org/fhir/<release>/StructureDefinition/extension-...`) are
 * deliberately absent — `isKnownCrossVersionExtensionUrl` recognises the
 * whole family generically, so listing individual ones here would shadow
 * its modifier-extension safety check.
 */
const KNOWN_HL7_BASELINE_EXTENSION_URLS = new Set<string>([
  'http://hl7.org/fhir/StructureDefinition/textLink',
  'http://hl7.org/fhir/StructureDefinition/narrativeLink',
  'http://hl7.org/fhir/StructureDefinition/instance-name',
  'http://hl7.org/fhir/StructureDefinition/NarrativeLink',
]);

/**
 * HL7 Extensions Pack canonicals that are recognized without reporting
 * `profile-extension-not-found`, but warn via
 * `profile-extension-definition-unavailable` when their package is not loaded.
 * Value is true when shipped in `hl7.fhir.uv.extensions.<release>`.
 */
const KNOWN_HL7_EXTENSION_PACK_URLS = new Map<string, boolean>([
  ['http://hl7.org/fhir/StructureDefinition/extension-quantity-translation', true],
  ['http://hl7.org/fhir/StructureDefinition/individual-genderIdentity', true],
  ['http://hl7.org/fhir/StructureDefinition/individual-pronouns', true],
  ['http://hl7.org/fhir/StructureDefinition/patient-occupation', false],
]);

export function isKnownHl7ExtensionPackUrl(url: string): boolean {
  return KNOWN_HL7_EXTENSION_PACK_URLS.has(url);
}

export function expectedHl7ExtensionPackPackage(
  url: string,
  targetRelease: string,
): string | undefined {
  if (!KNOWN_HL7_EXTENSION_PACK_URLS.get(url)) return undefined;
  const suffix = targetRelease.toLowerCase() === 'r4b' ? 'r4b' : targetRelease.toLowerCase();
  return `hl7.fhir.uv.extensions.${suffix}`;
}

/**
 * Allowed FHIR value-type suffixes for known HL7 narrative extensions.
 * The key matches the Extension.url; the value lists the FHIR type names
 * that the spec permits.
 */
const KNOWN_HL7_EXTENSION_ALLOWED_TYPES = new Map<string, readonly string[]>([
  ['http://hl7.org/fhir/StructureDefinition/narrativeLink', ['url']],
]);

export function isAbsoluteExtensionUrl(url: string): boolean {
  if (typeof url !== 'string' || url.length === 0) return false;
  if (/^urn:[a-z0-9][a-z0-9-]+:/i.test(url)) return true;
  return /^[a-z][a-z0-9+.-]*:\/\/.+/i.test(url);
}

/**
 * Extensions the reference validator accepts without a package definition:
 * its own tooling namespace, DICOM (nema.org), the definitions it builds in
 * (SpecialExtensions in 6.10.0, such as the IG publisher's instance-name and
 * instance-description) and one that predates the releases it is used with.
 */
const UNDEFINED_EXTENSIONS_ALLOWED = new Set([
  'http://hl7.org/fhir/StructureDefinition/structuredefinition-expression',
  'http://hl7.org/fhir/StructureDefinition/elementdefinition-type-must-support',
  'http://hl7.org/fhir/StructureDefinition/instance-name',
  'http://hl7.org/fhir/StructureDefinition/instance-description',
  'http://hl7.org/fhir/build/StructureDefinition/definition',
  'http://hl7.org/fhir/build/StructureDefinition/binding-definition',
  'http://hl7.org/fhir/StructureDefinition/codesystem-properties-mode',
  'http://hl7.org/fhir/StructureDefinition/structuredefinition-rdf-type',
  'http://hl7.org/fhir/StructureDefinition/structuredefinition-conformance-derivedFrom',
  'http://hl7.org/fhir/StructureDefinition/structuredefinition-fmm-support',
]);

export function shouldReportUnresolvableExtensionUrl(url: string): boolean {
  if (typeof url !== 'string') return false;
  if (KNOWN_HL7_BASELINE_EXTENSION_URLS.has(url) || UNDEFINED_EXTENSIONS_ALLOWED.has(url)) return false;
  if (/^https?:\/\/([^/]+\.)?hl7\.org\/fhir\/(test|tools)\//i.test(url)) return false;
  if (url.includes('/matchetype') || url.includes('nema.org')) return false;
  return true;
}

const ALLOWED_EXTENSION_KEYS = new Set(['id', '_id', 'extension', 'url', '_url']);

function isAllowedExtensionKey(key: string): boolean {
  if (ALLOWED_EXTENSION_KEYS.has(key)) return true;
  return /^_?value[A-Z][A-Za-z0-9]*$/.test(key);
}

export function validateExtensionStructure(
  extension: Record<string, unknown>,
  extensionType: string,
  path: string,
  resourceType = 'Unknown',
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const valueChoiceNames = new Set<string>();
  for (const key of Object.keys(extension)) {
    if (!isAllowedExtensionKey(key)) {
      issues.push(createValidationIssue({
        code: 'structural-unknown-element',
        path: `${path}.${key}`,
        resourceType,
        customMessage: key === 'modifierExtension'
          ? "Unknown element 'modifierExtension' - Extension cannot contain modifierExtension (Extension inherits from Element, not BackboneElement)"
          : `Unknown element '${key}' - not defined in http://hl7.org/fhir/StructureDefinition/Extension`,
        severityOverride: 'error',
        details: { key, url: extension.url },
      }));
      continue;
    }
    if (/^value[A-Z]/.test(key)) valueChoiceNames.add(key);
    else if (/^_value[A-Z]/.test(key)) valueChoiceNames.add(key.slice(1));
  }
  const hasValue = Object.keys(extension).some(key => key.startsWith('value')) ||
    resolveFhirSegmentValue(extension, 'value[x]') !== undefined;
  const hasNestedExtension = Array.isArray(extension.extension) && extension.extension.length > 0;

  if (valueChoiceNames.size > 1) {
    const variants = [...valueChoiceNames];
    const choicePath = `${path}.value[x]`;
    issues.push(createValidationIssue({
      code: 'structural-choice-type-multiple',
      path: choicePath,
      resourceType,
      customMessage:
        `Choice element '${choicePath}' has multiple values: ${variants.join(', ')}. ` +
        'FHIR permits at most one concrete choice variant.',
      severityOverride: 'error',
      details: { baseName: 'value', variants, url: extension.url },
    }));
  }

  if (!hasValue && !hasNestedExtension) {
    issues.push(createValidationIssue({
      code: 'profile-extension-no-value',
      path,
      resourceType,
      messageParams: { url: extension.url },
    }));
  }

  if (hasValue && hasNestedExtension) {
    issues.push(createValidationIssue({
      code: 'profile-extension-value-and-nested',
      path,
      resourceType,
      messageParams: { url: extension.url },
    }));
  }

  return issues;
}

export function validateExtensionValueType(
  extension: Record<string, unknown>,
  allowedTypes: string[],
  path: string,
  resourceType = 'Unknown',
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const valueKey = Object.keys(extension).find(key => key.startsWith('value'));
  if (!valueKey || allowedTypes.length === 0) return issues;

  const valueType = valueKey.replace('value', '');
  const capitalizedType = valueType.charAt(0).toUpperCase() + valueType.slice(1);
  const loweredType = valueType.charAt(0).toLowerCase() + valueType.slice(1);
  const isValidType = allowedTypes.some(allowedType =>
    allowedType === capitalizedType || allowedType === loweredType || allowedType === valueType
  );

  if (!isValidType) {
    issues.push(createValidationIssue({
      code: 'profile-extension-invalid-value-type',
      path: `${path}.${valueKey}`,
      resourceType,
      messageParams: { url: extension.url, valueType: capitalizedType, allowedTypes: allowedTypes.join(', ') },
    }));
  }

  return issues;
}

export function validateKnownHl7ExtensionValueType(
  extension: Record<string, unknown>,
  path: string,
  resourceType = 'Unknown',
): ValidationIssue[] {
  const url = typeof extension.url === 'string' ? extension.url : undefined;
  const allowed = url ? KNOWN_HL7_EXTENSION_ALLOWED_TYPES.get(url) : undefined;
  if (!url || !allowed) return [];
  const found = Object.keys(extension)
    .filter(k => k.startsWith('value') && k.length > 'value'.length)
    .map(k => k.slice('value'.length));
  const foundLc = found.map(t => t.charAt(0).toLowerCase() + t.slice(1));
  const wrong = foundLc.find(t => !allowed.includes(t));

  if (!wrong) return [];

  return [createValidationIssue({
    code: 'profile-extension-wrong-value-type',
    path,
    resourceType,
    customMessage:
      `The Extension '${url}' definition allows for the types [${allowed.join(', ')}] but found type ${wrong}`,
    severityOverride: 'error',
    details: { url, allowed, found: wrong },
  })];
}

export function createExtensionModifierMismatchIssue(
  url: string,
  extensionType: 'extension' | 'modifierExtension',
  path: string,
  resourceType = 'Unknown',
): ValidationIssue {
  const isModifierPlacement = extensionType === 'modifierExtension';
  return createValidationIssue({
    code: 'profile-extension-modifier-mismatch',
    path,
    resourceType,
    messageParams: { url },
    customMessage: isModifierPlacement
      ? `The Extension '${url}' must not be used as a modifierExtension (it's a regular extension)`
      : `The Extension '${url}' must not be used as an extension (it's a modifierExtension)`,
    severityOverride: 'error',
    details: {
      url,
      extensionType,
      expectedExtensionType: isModifierPlacement ? 'extension' : 'modifierExtension',
    },
  });
}

export function createUnavailableExtensionDefinitionIssue(
  url: string,
  extensionType: 'extension' | 'modifierExtension',
  path: string,
  resourceType = 'Unknown',
  expectedPackage?: string,
): ValidationIssue {
  const packageHint = expectedPackage
    ? ` (extension package '${expectedPackage}' is not loaded)`
    : '';
  return createValidationIssue({
    code: 'profile-extension-definition-unavailable',
    path,
    resourceType,
    messageParams: { url, extensionType },
    customMessage:
      `The definition of ${extensionType} '${url}' could not be loaded${packageHint}; its value type, context, and constraints were not validated.`,
    severityOverride: 'warning',
    details: {
      checkOutcome: 'unverified',
      validationComplete: false,
      validationStatus: 'incomplete',
      reason: 'extension-package-not-loaded',
      extensionType,
      url,
      ...(expectedPackage ? { expectedPackage } : {}),
    },
  });
}
