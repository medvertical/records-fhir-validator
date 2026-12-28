import type { ValidationIssue } from '@records-fhir/validation-types';
import { BoundedLruCache } from '../../cache/bounded-lru-cache.js';
import { buildInvalidUcumIssueDetails, buildInvalidUcumMessage, buildUnverifiedUcumIssue, createUcumAnnotationIssue } from './terminology-binding-selection.js';
import type { Binding, StructureDefinition } from '../structure-definition-types.js';
import { createValidationIssue } from '../../issues/index.js';
import { bindingPinSource, derivePackagePinContext, isPinExemptCanonical, lookupProfilePackageProvenance, resolvePinnedCanonicalSource, sharedPinStore, type PackageRef } from '../../package/canonical-pin-context.js';
import { validateDachIdentifierCheckDigit } from '../../validators/dach-identifier-validator.js';
import { validatePharmaCoding } from '../../validators/pharma-coding-validator.js';
import { validateUsIdentifierCheckDigit } from '../../validators/us-identifier-validator.js';
import { classifySnomedExpressionSyntax } from '../../validators/snomed-expression-syntax.js';
import { invalidSnomedCodingIdentifierReason } from '../../validators/terminology-api-client.js';
import { getDefaultUcumCodeValidator, ucumCodeHasAnnotation, type UcumCodeValidator } from '../../validators/ucum-validator.js';
import { resolveValueSetPackageDirectories } from '../../validators/valueset-package-resource-access.js';

const CORE_PACKAGE_PATTERN = /^hl7\.fhir\.r[456][ab]?\.(?:core|examples)$/i;
const baseProfileProvenanceCache = new BoundedLruCache<string, Promise<PackageRef | null>>(512);

async function searchBaseProfileProvenance(
  baseCanonical: string,
  baseVersion: string | undefined,
  structureDefVersion: string | undefined,
  directories: readonly string[],
): Promise<PackageRef | null> {
  const manifests = await sharedPinStore.listInstalledManifests(directories);
  const matchingCanonical: typeof manifests = [];
  const otherManifests: typeof manifests = [];
  for (const manifest of manifests) {
    if (CORE_PACKAGE_PATTERN.test(manifest.ref.name)) continue;
    if (manifest.canonical && (baseCanonical === manifest.canonical || baseCanonical.startsWith(`${manifest.canonical}/`))) {
      matchingCanonical.push(manifest);
    } else {
      otherManifests.push(manifest);
    }
  }
  let fallback: PackageRef | null = null;
  for (const group of [matchingCanonical, otherManifests]) {
    for (const manifest of group) {
      const foundVersion = await sharedPinStore.findCanonicalResourceVersion(
        directories, manifest.ref, baseCanonical, { scanWithoutIndex: true },
      );
      if (!foundVersion) continue;
      if (baseVersion) {
        if (foundVersion === baseVersion) return manifest.ref;
        continue;
      }
      if (structureDefVersion && (foundVersion === structureDefVersion || manifest.ref.version === structureDefVersion)) {
        return manifest.ref;
      }
      fallback ??= manifest.ref;
    }
    if (fallback) return fallback;
  }
  return fallback;
}

async function resolveBaseProfileProvenance(
  structureDef: Pick<StructureDefinition, 'version' | 'baseDefinition'>,
  directories: readonly string[],
): Promise<PackageRef | null> {
  const baseDef = structureDef.baseDefinition;
  if (!baseDef || directories.length === 0) return null;
  const [baseCanonical, baseVersion] = baseDef.split('|');
  if (!baseCanonical || isPinExemptCanonical(baseCanonical)) return null;
  const signature = await sharedPinStore.storeSignature(directories);
  const cacheKey = `${signature}\0${baseDef}\0${structureDef.version ?? ''}`;
  let cached = baseProfileProvenanceCache.get(cacheKey);
  if (!cached) {
    cached = searchBaseProfileProvenance(baseCanonical, baseVersion, structureDef.version, directories);
    baseProfileProvenanceCache.set(cacheKey, cached);
  }
  return cached;
}

export async function pinBindingToDependencyPins<T extends Binding | undefined>(
  binding: T,
  structureDef: Pick<StructureDefinition, 'url' | 'version' | 'baseDefinition'>,
  fhirVersion?: 'R4' | 'R5' | 'R6',
  directories: string[] = resolveValueSetPackageDirectories(),
): Promise<T> {
  if (!binding?.valueSet) return binding;
  const provenance = lookupProfilePackageProvenance(structureDef)
    ?? await resolveBaseProfileProvenance(structureDef, directories);
  if (!provenance) return binding;
  const context = await derivePackagePinContext(directories, provenance);
  const source = context && await resolvePinnedCanonicalSource(directories, context, binding.valueSet, fhirVersion);
  return source ? { ...binding, valueSet: `${source.canonical}|${source.version}`, [bindingPinSource]: source } : binding;
}

export interface CodingSystemUriHygieneIssue {
  severity: 'error' | 'warning' | 'information';
  code: string;
  message: string;
  path: string;
  details: Record<string, unknown>;
}

const CANONICAL_HTTP_ONLY_SYSTEM_PATTERNS: readonly RegExp[] = [
  /^https:\/\/loinc\.org\/?$/i,
  /^https:\/\/snomed\.info\/sct\/?$/i,
  /^https:\/\/unitsofmeasure\.org\/?$/i,
  /^https:\/\/terminology\.hl7\.org\//i,
  /^https:\/\/hl7\.org\/fhir\//i,
  /^https:\/\/www\.whocc\.no\/atc(?:\/|$)/i,
  /^https:\/\/www\.nlm\.nih\.gov\/research\/umls\/rxnorm(?:\/|$)/i,
];

const VALUESET_URL_IN_SYSTEM_PATTERN = /^https?:\/\/[^/\s]+\/(?:[^/\s]+\/)*ValueSet\/[^/\s]+/i;
const PIPE_VERSION_IN_SYSTEM_PATTERN = /^((?:https?:\/\/|urn:)[^|\s]+)\|([^\s|]+)$/;

/**
 * Detect common Coding.system URI defects that often slip past unbound or
 * extensible terminology checks (FHIR Failure Pattern #30):
 * 1. Canonical `|version` appended to `Coding.system` instead of `Coding.version`.
 * 2. A `ValueSet` canonical URL placed in `Coding.system`.
 * 3. `https://` used for standard code systems whose canonical URI uses `http://`.
 */
export function codingSystemUriIssue(
  value: Record<string, unknown>,
  path: string,
): CodingSystemUriHygieneIssue | undefined {
  if (typeof value.system !== 'string') return undefined;
  const system = value.system;
  const code = typeof value.code === 'string' ? value.code : '';
  const systemPath = `${path}.system`;

  const pipeMatch = PIPE_VERSION_IN_SYSTEM_PATTERN.exec(system);
  if (pipeMatch) {
    const suggestedSystem = pipeMatch[1]!;
    const suggestedVersion = pipeMatch[2]!;
    return {
      severity: 'error',
      code: 'terminology-code-invalid',
      message: `Coding.system '${system}' embeds a version suffix; move '${suggestedVersion}' into Coding.version and use '${suggestedSystem}'`,
      path: systemPath,
      details: {
        code,
        system,
        reason: 'system-contains-version',
        fieldPath: systemPath,
        suggestedSystem,
        suggestedVersion,
        fixHint: `Set Coding.system to '${suggestedSystem}' and place '${suggestedVersion}' in Coding.version.`,
      },
    };
  }

  if (VALUESET_URL_IN_SYSTEM_PATTERN.test(system)) {
    return {
      severity: 'error',
      code: 'terminology-coding-system-valueset',
      message: `Coding.system '${system}' appears to be a ValueSet URL rather than a CodeSystem URI`,
      path: systemPath,
      details: {
        code,
        system,
        valueSetUrl: system,
        reason: 'system-is-valueset-url',
        fieldPath: systemPath,
        fixHint: `Replace ValueSet URL '${system}' in Coding.system with the underlying CodeSystem canonical URI.`,
      },
    };
  }

  if (CANONICAL_HTTP_ONLY_SYSTEM_PATTERNS.some(pattern => pattern.test(system))) {
    const suggestedSystem = `http://${system.slice('https://'.length)}`;
    return {
      severity: 'warning',
      code: 'terminology-code-invalid',
      message: `Coding.system '${system}' uses 'https://' instead of canonical URI '${suggestedSystem}'`,
      path: systemPath,
      details: {
        code,
        system,
        reason: 'system-scheme-https',
        fieldPath: systemPath,
        suggestedSystem,
        fixHint: `Use canonical URI '${suggestedSystem}' in Coding.system; FHIR code system URIs are case- and scheme-sensitive.`,
      },
    };
  }

  return undefined;
}

/** Coding children whose names do not expose the FHIR datatype boundary. */
const DATATYPE_CODING_PATHS = [
  /(?:^|\.)useContext\[\d+\]\.code$/,
  /(?:^|\.)signature(?:\[\d+\])?\.type\[\d+\]$/,
  /\.codeFilter\[\d+\]\.code\[\d+\]$/,
  /\.element\[\d+\]\.code\[\d+\]$/,
];

export function isCodingHygienePath(path: string): boolean {
  return /\.coding\[\d+\]$/.test(path)
    || /\.(?:value|answer|pattern|fixed)Coding$/.test(path);
}

export function isDeepCodingPath(path: string): boolean {
  return isCodingHygienePath(path) || DATATYPE_CODING_PATHS.some(pattern => pattern.test(path));
}

export function isMetadataCodingPath(path: string): boolean {
  return /(?:^|\.)meta\.(?:tag|security)\[\d+\]$/.test(path);
}

type CodingHygieneIssue = {
  severity: 'error' | 'warning' | 'information';
  code: string;
  message: string;
  path: string;
  details?: Record<string, unknown>;
  messageParams?: Record<string, unknown>;
};

type SnomedIdentifierReference = { identifier: string; offset: number };

function snomedIdentifierIssue(
  value: Record<string, unknown>, path: string, reference?: SnomedIdentifierReference,
): CodingHygieneIssue | undefined {
  if (value.system !== 'http://snomed.info/sct' || typeof value.code !== 'string') return undefined;
  const identifier = reference?.identifier ?? value.code;
  const reason = invalidSnomedCodingIdentifierReason(identifier);
  if (!reason) return undefined;
  const explanation = reason === 'snomed-check-digit'
    ? 'has an invalid Verhoeff check digit'
    : reason === 'snomed-component-kind'
      ? 'identifies a description or relationship, which cannot be used as a FHIR SNOMED code'
      : `uses reserved partition '${identifier.slice(-3, -1)}'`;
  return {
    severity: 'error',
    code: 'terminology-code-invalid',
    message: `SNOMED CT identifier '${identifier}' ${explanation}`,
    path: `${path}.code`,
    details: {
      code: value.code,
      system: value.system,
      reason,
      ...(reference ? { invalidIdentifier: identifier, syntaxOffset: reference.offset } : {}),
      fixHint: 'Verify the intended concept against its source terminology; changing identifier digits alone does not establish the intended clinical meaning.',
    },
  };
}

function pharmaCodingIssues(value: Record<string, unknown>, path: string): CodingHygieneIssue[] {
  const violations = validatePharmaCoding(value);
  if (violations.length === 0) return [];
  return violations.map(violation => ({
    severity: violation.severity,
    code: 'terminology-code-invalid',
    message: violation.message,
    path: `${path}.${violation.pathSuffix}`,
    details: {
      ...(violation.details ?? {}),
      reason: violation.reason,
      fixHint: violation.fixHint,
    },
  }));
}

function statutoryIdentifierCheckDigitIssue(value: Record<string, unknown>, path: string): CodingHygieneIssue | undefined {
  if (typeof value.system !== 'string' || typeof value.value !== 'string' || 'code' in value) return undefined;
  const violation = validateDachIdentifierCheckDigit(value.system, value.value)
    ?? validateUsIdentifierCheckDigit(value.system, value.value);
  if (!violation) return undefined;
  return {
    severity: 'information',
    code: 'identifier-check-digit-invalid',
    message: violation.message,
    path: `${path}.value`,
    details: {
      system: value.system,
      value: value.value,
      identifierKind: violation.kind,
      reason: violation.reason,
      bestPractice: true,
      fixHint: violation.fixHint,
    },
  };
}

function snomedExpressionSyntaxIssue(value: Record<string, unknown>, path: string): CodingHygieneIssue | undefined {
  if (value.system !== 'http://snomed.info/sct' || typeof value.code !== 'string') return undefined;
  let invalidReference: SnomedIdentifierReference | undefined;
  const result = classifySnomedExpressionSyntax(value.code, (identifier, offset) => {
    if (!invalidReference && invalidSnomedCodingIdentifierReason(identifier)) {
      invalidReference = { identifier, offset };
    }
  });
  if (result.kind === 'named-id' || result.kind === 'expression') {
    return invalidReference ? snomedIdentifierIssue(value, path, invalidReference) : undefined;
  }
  const details = {
    code: value.code,
    system: value.system,
    syntaxOffset: result.offset,
  };
  if (result.kind === 'unverified') {
    return {
      severity: 'information',
      code: 'terminology-snomed-syntax-unverified',
      message: `SNOMED CT expression syntax could not be fully checked because the ${result.reason} was reached; syntax validation is incomplete.`,
      path: `${path}.code`,
      messageParams: { syntaxLimitReason: result.reason },
      details: {
        ...details,
        reason: 'snomed-expression-syntax-limit',
        syntaxLimitReason: result.reason,
        syntaxLimit: result.limit,
        validationComplete: false,
        validationStatus: 'incomplete',
      },
    };
  }
  return {
    severity: 'error',
    code: 'terminology-code-invalid',
    message: `Invalid SNOMED CT expression syntax at UTF-16 offset ${result.offset}: expected ${result.expected}.`,
    path: `${path}.code`,
    details: { ...details, reason: 'snomed-expression-syntax', syntaxExpected: result.expected },
  };
}

export function isValidFhirCodePrimitive(code: string): boolean {
  return /^[^\s]+(?: [^\s]+)*$/.test(code);
}

function hasRawWhitespace(value: string): boolean {
  return /\s/.test(value);
}

export function missingCodingSystemSeverity(
  resourceType: string,
  path: string,
): 'warning' | 'information' {
  if (resourceType !== 'Questionnaire') return 'warning';

  const isQuestionnaireLocalChoiceCoding =
    /\.answerOption\[\d+\]\.valueCoding$/.test(path) ||
    /\.enableWhen\[\d+\]\.answerCoding$/.test(path) ||
    /\.extension\[\d+\](?:\.extension\[\d+\])?\.valueCoding$/.test(path) ||
    /\.extension\[\d+\](?:\.extension\[\d+\])?\.valueCodeableConcept\.coding\[\d+\]$/.test(path);

  return isQuestionnaireLocalChoiceCoding ? 'information' : 'warning';
}

export function validateCodingHygiene(
  resource: unknown,
  existingIssues: ValidationIssue[],
  ucumValidator: UcumCodeValidator = getDefaultUcumCodeValidator(),
  defaultUcumVersion?: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const seen = new Set(existingIssues.map(issue => `${issue.code}|${issue.path}`));
  const root = resourceTypeOf(resource);
  const visited = new WeakSet<object>();

  const pushCreatedOnce = (issue: ValidationIssue): void => {
    const key = `${issue.code}|${issue.path}`;
    if (seen.has(key)) return;
    seen.add(key);
    issues.push(issue);
  };

  const pushOnce = (issue: CodingHygieneIssue): void => {
    pushCreatedOnce(createValidationIssue({
      code: issue.code,
      path: issue.path,
      resourceType: root,
      aspectOverride: 'terminology',
      severityOverride: issue.severity,
      customMessage: issue.message,
      details: issue.details,
      messageParams: issue.messageParams,
    }));
  };

  const visit = (value: unknown, path: string): void => {
    if (value === null || typeof value !== 'object') return;
    if (visited.has(value)) return;
    visited.add(value);

    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}[${index}]`));
      return;
    }

    if (!isRecord(value)) return;

    if (typeof value.code === 'string' && !value.system && isCodingHygienePath(path)) {
      const details: Record<string, unknown> = {
        code: value.code,
        fieldPath: path,
      };
      if (typeof value.display === 'string') {
        details.display = value.display;
      }

      pushOnce({
        severity: missingCodingSystemSeverity(root, path),
        code: 'terminology-coding-missing-system',
        message: 'Coding has no system. A code with no system has no defined meaning, and it cannot be validated. A system should be provided',
        path,
        details,
      });
    }

    if (typeof value.code === 'string' && isCodingHygienePath(path) && !isValidFhirCodePrimitive(value.code)) {
      pushOnce({
        severity: 'error',
        code: 'terminology-code-invalid',
        message: `The code '${value.code}' at ${path}.code is not valid (whitespace rules)`,
        path: `${path}.code`,
        details: {
          code: value.code,
          reason: 'code-whitespace',
          fieldPath: `${path}.code`,
        },
      });
    }

    if (typeof value.system === 'string' && isCodingHygienePath(path) && hasRawWhitespace(value.system)) {
      pushOnce({
        severity: 'error',
        code: 'terminology-code-invalid',
        message: `The system '${value.system}' at ${path}.system is not valid (whitespace rules)`,
        path: `${path}.system`,
        details: {
          code: typeof value.code === 'string' ? value.code : '',
          system: value.system,
          reason: 'system-whitespace',
          fieldPath: `${path}.system`,
          fixHint: `Remove whitespace from Coding.system '${value.system}'.`,
        },
      });
    } else if (typeof value.system === 'string' && isCodingHygienePath(path)) {
      const uriIssue = codingSystemUriIssue(value, path);
      if (uriIssue) pushOnce(uriIssue);
    }

    const snomedIssue = snomedIdentifierIssue(value, path) ?? snomedExpressionSyntaxIssue(value, path);
    if (snomedIssue) pushOnce(snomedIssue);
    for (const pharmaIssue of pharmaCodingIssues(value, path)) {
      pushOnce(pharmaIssue);
    }
    const identifierIssue = statutoryIdentifierCheckDigitIssue(value, path);
    if (identifierIssue) pushOnce(identifierIssue);

    if (value.system === 'http://unitsofmeasure.org' && typeof value.code === 'string'
      && !seen.has(`terminology-ucum-unverified|${path}.code`)) {
      const version = (isDeepCodingPath(path) || isMetadataCodingPath(path)) && typeof value.version === 'string'
        ? value.version : defaultUcumVersion;
      const result = ucumValidator.validate(value.code, version);
      const unchecked = buildUnverifiedUcumIssue(value.code, `${path}.code`, result);
      if (unchecked) {
        pushCreatedOnce(unchecked);
      } else if (result.valid && ucumCodeHasAnnotation(value.code)) {
        pushCreatedOnce(createUcumAnnotationIssue(value.code, `${path}.code`));
      } else if (!result.valid) {
        pushOnce({
          severity: 'error',
          code: 'terminology-code-invalid',
          message: buildInvalidUcumMessage(value.code, `${path}.code`, result.message, result.suggestion),
          path: `${path}.code`,
          details: buildInvalidUcumIssueDetails(value.code, `${path}.code`, result.message, result.suggestion),
        });
      }
    }

    for (const [key, child] of Object.entries(value)) {
      if (root === 'Bundle' && key === 'resource' && /^Bundle\.entry\[\d+\]$/.test(path)) {
        continue;
      }
      visit(child, `${path}.${key}`);
    }
  };

  visit(resource, root);
  return issues;
}

function resourceTypeOf(value: unknown): string {
  return isRecord(value) && typeof value.resourceType === 'string'
    ? value.resourceType
    : 'Resource';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
