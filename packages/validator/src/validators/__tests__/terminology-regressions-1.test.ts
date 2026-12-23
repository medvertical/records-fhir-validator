import fs, { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateCodingHygiene } from '../../core/executors/terminology-binding-dependency-pins';
import { validateCodeSystemReference } from '../../core/executors/terminology-code-system-reference-rules';
import { buildCodeSystemResultIssues } from '../../core/executors/terminology-code-system-result-issues.js';
import type { StructureDefinition } from '../../core/structure-definition-types';
import { RecordsValidator } from '../../core/validator-engine';
import { getCodeMetadata } from '../../issues/message-templates';
import { canonicalPinCacheKey, withPinnedCanonicalSource } from '../../package/canonical-pin-context';
import { setProfileSource, type ProfileSourceContext } from '../../persistence';
import { isRejectedCodeSystemDisplayResult, isVerifiedCodeSystemResult, rejectedCodeSystemDisplayResult, verifiedCodeSystemResult, type CodeSystemValidationResult } from '../code-system-validation-evidence.js';
import { TerminologyResourceValidator } from '../codesystem-resource-validator';
import { createMemberOfFunction } from '../fhirpath-custom-functions';
import { SNOMED_EXPRESSION_SYNTAX_LIMITS } from '../snomed-expression-syntax';
import { operationOutcomeToCodeSystemResult, parseCodeSystemValidationParameters } from '../terminology-api-client-runtime.js';
import { TerminologyApiClient } from '../terminology-api-client.js';
import { getTerminologyHttpTransport, setTerminologyHttpTransport, type TerminologyHttpResponse as AxiosResponse, type TerminologyHttpTransport } from '../terminology-http-transport.js';
import { TxKnowledgeLookupClient } from '../terminology-knowledge/tx-knowledge-lookup.js';
import { clearPersistentTerminologyOperationCache, configurePersistentTerminologyOperationCache, flushPersistentTerminologyOperationCache, resetPersistentTerminologyOperationCacheConfigurationForTesting, TerminologyOperationCache, TerminologySourceContexts } from '../terminology-operation-cache.js';
import { clearTerminologyServerCapabilitiesCache } from '../terminology-server-capabilities-probe.js';
import { computeRateLimitBackoffMs, executeWithRateLimitRetry, parseRetryAfterMs, TerminologyRequestBroker } from '../terminology-subsumes-request.js';
import { ValueSetCache } from '../valueset-cache.js';
import { validateCodeInCodeSystemWithFallbacks } from '../valueset-code-system-validator.js';
import { collectCodesFromValueSet } from '../valueset-package-expansion';
import { ValueSetPackageLoader } from '../valueset-package-loader';
import { ValueSetPackageResourceAccess } from '../valueset-package-resource-access';
import { loadInlineValueSet } from '../valueset-terminology-server-validation';
import type { TerminologyResolutionConfig, ValueSet } from '../valueset-types.js';
import { ValueSetValidator } from '../valueset-validator.js';

describe("codesystem-display-evidence", () => {
  const system = 'http://loinc.org';
  const code = '11369-6';
  const choices = "Valid display is one of 3 choices: 'History of Immunization note' (en-US), "
    + "'History of Immunization note' (en-US) or 'Hx of Immunization note' (en-US) (for the language(s) 'en-NZ')";
  function response(valid: boolean, message?: string, extras: {
    inactive?: boolean;
    display?: string;
    issues?: { severity: string; code: string; message: string }[];
  } = {}, target = { code, system }): CodeSystemValidationResult {
    return parseCodeSystemValidationParameters({ resourceType: 'Parameters', parameter: [
      { name: 'result', valueBoolean: valid },
      ...(message ? [{ name: 'message', valueString: message }] : []),
      ...(extras.display ? [{ name: 'display', valueString: extras.display }] : []),
      ...(extras.inactive !== undefined ? [{ name: 'inactive', valueBoolean: extras.inactive }] : []),
      { name: 'issues', resource: { resourceType: 'OperationOutcome', issue: (extras.issues ?? (message ? [{
        severity: 'error', code: 'invalid-display', message,
      }] : [])).map(issue => ({ severity: issue.severity, code: 'invalid', details: {
        coding: [{ system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: issue.code }], text: issue.message,
      } })) } },
    ] }, target.code, target.system);
  }
  function validate(primary: CodeSystemValidationResult, display: string, fallbacks: CodeSystemValidationResult[] = [], actualSystem = system, actualCode = code) {
    const call = vi.fn().mockResolvedValueOnce(primary);
    for (const result of fallbacks) call.mockResolvedValueOnce(result);
    return { call, result: validateCodeInCodeSystemWithFallbacks({
      apiClient: { validateCodeInCodeSystem: call } as never, code: actualCode, system: actualSystem, display,
      fhirVersion: 'R4', codeSystemVersion: '2.82', displayLanguage: 'en-NZ', resolutionConfig: {
        strategy: 'server-first', serverUrl: 'https://primary.example/fhir', servers: [
          { id: 'primary', url: 'https://primary.example/fhir', enabled: true, fhirVersions: ['R4'] },
          ...fallbacks.map((_, index) => ({ id: `fallback-${index}`, url: `https://fallback-${index}.example/fhir`,
            enabled: true, fhirVersions: ['R4' as const] })),
        ],
      },
    }) };
  }
  function published(result: CodeSystemValidationResult, display: string, actualSystem = system, actualCode = code) {
    return buildCodeSystemResultIssues({ code: actualCode, system: actualSystem, display, version: '2.82' },
      result, 'Observation.code.coding', 0, true);
  }

  const rejectedProse = [
    ["Valid display is 'Deutsch' (de-DE) (for the language(s) 'en-NZ')", 'en-NZ'],
    [choices, 'History of Immunization note describing unrelated findings'],
    [choices, "History of Immunization note' (en-US), 'History of Immunization note"],
    ["Valid display is one of 2 choices: 'Alpha' (en-US)", 'Alpha'],
    ["Valid display is one of 2 choices: 'Alpha' (en-US) or 'Beta", 'Alpha'],
    ["Valid display is one of 2 choices: 'Alpha' (en-US); 'Beta' (en-US)", 'Beta'],
    ["Valid display is 'Alpha' (en-US) unexpected", 'Alpha'],
    ["Valid display is 'Patient's history, narrative (reported)' (en-US)", 's history, narrative (reported)'],
    ["Valid display is 'Same spelling' (de-DE) (for the language(s) 'en-NZ')", 'Same spelling'],
    [choices, 'Hx of Immunization note'],
  ] as const;

  describe('remote CodeSystem display evidence survives reconciliation', () => {
    it.each(rejectedProse)('retains typed rejection for %s and %s', async (message, display) => {
      const primary = response(false, message);
      const original = structuredClone(primary);
      const { call, result } = validate(primary, display);
      const actual = await result;
      expect(actual).toBe(primary);
      expect(actual).toEqual(original);
      expect(isVerifiedCodeSystemResult(actual)).toBe(true);
      expect(published(actual, display)).toContainEqual(expect.objectContaining({
        code: 'terminology-display-mismatch', severity: 'error', path: 'Observation.code.coding[0].display',
      }));
      expect(call).toHaveBeenCalledExactlyOnceWith(code, system, display, undefined, '2.82', 'en-NZ');
    });
    it.each(['error', 'warning', 'fatal'])('keeps typed %s OperationOutcome display N without inventing membership completion', async severity => {
      const message = "Valid display is 'Current label' (en-US) (for the language(s) 'en-NZ')";
      const primary = operationOutcomeToCodeSystemResult({ resourceType: 'OperationOutcome', issue: [{
        severity, code: 'invalid', details: { text: message, coding: [
          { system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'invalid-display' },
        ] },
      }] }, code, system);
      const original = structuredClone(primary);
      expect(await validate(primary, 'Current label').result).toBe(primary);
      expect(published(primary, 'Current label')).toContainEqual(expect.objectContaining({
        code: 'terminology-display-mismatch', severity: severity === 'fatal' ? 'error' : severity,
      }));
      expect(isVerifiedCodeSystemResult(primary)).toBe(false);
      expect(primary).toEqual(original);
    });
    it.each(['error', 'warning', 'fatal'])('preserves Outcome %s display authority through a status-only copy', async severity => {
      const message = "Wrong Display Name 'Inactive finding'. Valid display is 'Inactive finding'";
      const primary = operationOutcomeToCodeSystemResult({ resourceType: 'OperationOutcome', issue: [
        { severity, code: 'invalid', details: { text: message, coding: [
          { system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'invalid-display' },
        ] } },
        { severity: 'warning', code: 'business-rule', details: { text: 'Concept is inactive', coding: [
          { system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'code-comment' },
        ] } },
      ] }, code, system);
      const mismatch = response(false, "Valid display is 'Other label'");
      const active = response(true);
      const { call, result } = validate(primary, 'Inactive finding', [mismatch]);
      call.mockImplementation(async (_code, _system, display) => display === undefined ? active : mismatch);
      const actual = await result;
      expect(actual).toMatchObject({ valid: false, reason: 'display-mismatch', inactive: false, message: primary.message });
      expect(isVerifiedCodeSystemResult(actual)).toBe(false);
      expect(published(actual, 'Inactive finding')).toContainEqual(expect.objectContaining({ code: 'terminology-display-mismatch', severity: severity === 'fatal' ? 'error' : severity }));
      expect(published(actual, 'Inactive finding').some(issue => issue.code === 'terminology-code-inactive')).toBe(false);
    });
    it.each([null, {}, { resourceType: 'OperationOutcome', issue: [] },
      { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'not-found', details: { text: 'Unable to resolve CodeSystem' } }] },
    ])('does not invent display or membership authority from incomplete Outcome %j', async outcome => {
      const primary = operationOutcomeToCodeSystemResult(outcome, code, system);
      expect(await validate(primary, 'Current label').result).toBe(primary);
      expect(isVerifiedCodeSystemResult(primary)).toBe(false);
      expect(published(primary, 'Current label').some(issue => issue.code === 'terminology-display-mismatch')).toBe(false);
    });
    it.each(['parameters-warning-first', 'parameters-error-first', 'outcome-warning-first', 'outcome-error-first'])(
      'keeps dominant display error independent of order: %s', async mode => {
        const severities = mode.endsWith('warning-first') ? ['warning', 'error'] : ['error', 'warning'];
        const message = "Valid display is 'Current label'";
        const issues = severities.map(severity => ({ severity, code: 'invalid-display', message: severity + ': ' + message }));
        const primary = mode.startsWith('parameters') ? response(false, message, { issues })
          : operationOutcomeToCodeSystemResult({ resourceType: 'OperationOutcome', issue: issues.map(issue => ({
            severity: issue.severity, code: 'invalid', details: { text: issue.message, coding: [
              { system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: issue.code },
            ] },
          })) }, code, system);
        expect(await validate(primary, 'Unrelated label').result).toBe(primary);
        expect(published(primary, 'Unrelated label')).toContainEqual(expect.objectContaining({
          code: 'terminology-display-mismatch', severity: 'error', message: 'error: ' + message,
        }));
        expect(primary.issues?.map(issue => issue.severity)).toEqual(severities);
      },
    );
    it('retains an authentic SNOMED negative despite a legacy severity synonym', async () => {
      const actualSystem = 'http://snomed.info/sct';
      const actualCode = '6736007';
      const primary = response(false, "Valid display is 'Moderate severity'", {}, { code: actualCode, system: actualSystem });
      const { result } = validate(primary, 'Midgrade', [], actualSystem, actualCode);
      expect(await result).toBe(primary);
      expect(published(primary, 'Midgrade', actualSystem, actualCode)).toContainEqual(expect.objectContaining({ code: 'terminology-display-mismatch' }));
    });
    it.each(['History of Immunization Narrative', 'HISTORY OF IMMUNIZATION NOTE', "Patient's history, narrative (reported)"])(
      'preserves genuine positive acceptance for %s', async display => {
        const primary = response(true, undefined, { display: 'History of Immunization note' });
        const { result } = validate(primary, display);
        expect(await result).toBe(primary);
        expect(published(primary, display)).toEqual([]);
        expect(isVerifiedCodeSystemResult(primary)).toBe(true);
      },
    );
    it('preserves legacy unmarked case normalization with all independent lifecycle fields', async () => {
      const primary: CodeSystemValidationResult = { valid: false, reason: 'display-mismatch', inactive: true,
        display: 'History of Immunization note', message: "Valid display is 'History of Immunization note'", issues: [
          { severity: 'error', code: 'invalid-display', message: "Valid display is 'History of Immunization note'" },
          { severity: 'warning', code: 'code-comment', message: 'Concept is inactive' },
          { severity: 'warning', code: 'code-retired', message: 'Retired concept' },
        ] };
      const original = structuredClone(primary);
      const { result } = validate(primary, 'HISTORY OF IMMUNIZATION NOTE');
      const actual = await result;
      expect(actual).toMatchObject({ valid: true, inactive: true, display: primary.display, issues: primary.issues!.slice(1) });
      expect(isVerifiedCodeSystemResult(actual)).toBe(false);
      expect(primary).toEqual(original);
      expect(published(actual, 'HISTORY OF IMMUNIZATION NOTE').map(issue => issue.code))
        .toEqual(['terminology-code-inactive', 'terminology-code-retired']);
    });
    it('does not overrule an independent code-invalid response with quoted display text', async () => {
      const primary: CodeSystemValidationResult = { valid: false, reason: 'code-unknown',
        message: "Valid display is 'Alpha'", issues: [{ severity: 'error', code: 'invalid-display', message: "Valid display is 'Alpha'" }] };
      expect(await validate(primary, 'Alpha').result).toBe(primary);
      expect(published(primary, 'Alpha')).toContainEqual(expect.objectContaining({ code: 'terminology-code-invalid' }));
    });
    it('does not overrule an independent error beside legacy display compatibility', async () => {
      const primary: CodeSystemValidationResult = { valid: false, reason: 'display-mismatch', message: "Valid display is 'Alpha'", issues: [
        { severity: 'error', code: 'invalid-display', message: "Valid display is 'Alpha'" },
        { severity: 'error', code: 'code-invalid', message: 'Code is invalid in this edition' },
      ] };
      expect(await validate(primary, 'Alpha').result).toBe(primary);
    });
    const unverified: CodeSystemValidationResult[] = [
      { valid: true },
      { valid: true, reason: 'no-server' },
      { valid: true, reason: 'circuit-open' },
      { valid: true, reason: 'remote-budget-exhausted' },
      { valid: true, reason: 'national-extension-unverified' },
      parseCodeSystemValidationParameters({ resourceType: 'Parameters', parameter: [
        { name: 'result', valueBoolean: true }, { name: 'result', valueBoolean: true },
      ] }, code, system),
    ];
    it.each(unverified)('cannot replace a confirmed display negative with fallback U %j', async fallback => {
      const primary = response(false, "Valid display is 'Current label'");
      const { result } = validate(primary, 'Unrelated label', [fallback]);
      expect(await result).toBe(primary);
      expect(published(primary, 'Unrelated label')).toContainEqual(expect.objectContaining({ code: 'terminology-display-mismatch' }));
    });
    it.each(unverified)('cannot remove confirmed inactive evidence with fallback U %j', async fallback => {
      const primary = response(true, undefined, { inactive: true, issues: [
        { severity: 'warning', code: 'code-comment', message: 'Concept is inactive' },
      ] });
      expect(await validate(primary, 'Current label', [fallback]).result).toBe(primary);
      expect(published(primary, 'Current label')).toContainEqual(expect.objectContaining({ code: 'terminology-code-inactive' }));
    });
    it.each(unverified)('cannot replace confirmed code membership N with fallback U %j', async fallback => {
      const primary = response(false);
      expect(await validate(primary, 'Current label', [fallback]).result).toBe(primary);
      expect(published(primary, 'Current label')).toContainEqual(expect.objectContaining({ code: 'terminology-code-invalid' }));
    });
    it('continues after a fallback U until an actual positive response', async () => {
      const primary = response(false, "Valid display is 'Current label'");
      const positive = response(true, undefined, { display: 'Unrelated label' });
      const { call, result } = validate(primary, 'Unrelated label', [{ valid: true }, positive]);
      const actual = await result;
      expect(actual).toMatchObject({ valid: true, display: 'Unrelated label' });
      expect(isVerifiedCodeSystemResult(actual)).toBe(true);
      expect(call).toHaveBeenCalledTimes(3);
      expect(call).toHaveBeenLastCalledWith(code, system, 'Unrelated label',
        { url: 'https://fallback-1.example/fhir', auth: undefined }, '2.82', 'en-NZ');
    });
    it.each([false, true])('preserves independent lifecycle and code evidence when display fallback is P; code-error=%s', async codeError => {
      const message = "Valid display is 'Current label'";
      const primary = response(false, message, { issues: [
        { severity: 'error', code: 'invalid-display', message },
        { severity: 'warning', code: 'code-retired', message: 'Retired concept' },
        { severity: 'warning', code: 'code-deprecated', message: 'Deprecated concept' },
        ...(codeError ? [{ severity: 'error', code: 'code-invalid', message: 'Independent invalid code' }] : []),
      ] });
      const original = structuredClone(primary);
      const positive = response(true, undefined, { display: 'Unrelated label' });
      const actual = await validate(primary, 'Unrelated label', [positive]).result;
      expect(actual.valid).toBe(!codeError);
      if (codeError) expect(actual.reason).toBe('code-unknown');
      expect(actual.issues?.map(issue => issue.code))
        .toEqual(['code-retired', 'code-deprecated', ...(codeError ? ['code-invalid'] : [])]);
      expect(isVerifiedCodeSystemResult(actual)).toBe(true);
      expect(primary).toEqual(original);
      expect(published(actual, 'Unrelated label').map(issue => issue.code))
        .toEqual(['terminology-code-retired', 'terminology-code-deprecated', ...(codeError ? ['terminology-code-invalid'] : [])]);
    });
    it('keeps a display negative containing inactive when code-only fallback reports active', async () => {
      const message = "Wrong Display Name 'Inactive finding'. Valid display is 'Current label'";
      const primary = response(false, message, { inactive: true, issues: [
        { severity: 'error', code: 'invalid-display', message },
        { severity: 'warning', code: 'code-comment', message: 'Concept is inactive' },
        { severity: 'warning', code: 'code-retired', message: 'Inactive concept has retired status' },
      ] });
      const mismatch = response(false, "Valid display is 'Other label'");
      const active = response(true);
      const { call, result } = validate(primary, 'Inactive finding', [mismatch]);
      call.mockImplementation(async (_code, _system, display) => display === undefined ? active : mismatch);
      const actual = await result;
      expect(actual).toMatchObject({ valid: false, reason: 'display-mismatch', inactive: false, message: primary.message, display: primary.display });
      expect(actual.issues?.map(issue => issue.code)).toEqual(['invalid-display', 'code-retired']);
      expect(published(actual, 'Inactive finding').map(issue => issue.code))
        .toEqual(['terminology-display-mismatch', 'terminology-code-retired']);
      expect(isVerifiedCodeSystemResult(actual)).toBe(true);
      expect(primary.inactive).toBe(true);
      expect(primary.issues).toHaveLength(3);
      expect(call).toHaveBeenLastCalledWith(code, system, undefined,
        { url: 'https://fallback-0.example/fhir', auth: undefined }, '2.82', 'en-NZ');
    });
  });
});

describe("codesystem-display-fallback", () => {
  function createValidator(): ValueSetValidator {
    return new ValueSetValidator(undefined, undefined, []);
  }

  function confirmed(fields: { display?: string; inactive?: boolean; codeSystemVersion?: string } = {}) {
    return parseCodeSystemValidationParameters({ resourceType: 'Parameters', parameter: [
      { name: 'result', valueBoolean: true },
      ...(fields.display ? [{ name: 'display', valueString: fields.display }] : []),
      ...(fields.inactive !== undefined ? [{ name: 'inactive', valueBoolean: fields.inactive }] : []),
      ...(fields.codeSystemVersion ? [{ name: 'version', valueString: fields.codeSystemVersion }] : []),
    ] }, 'fixture-code', 'http://snomed.info/sct');
  }

  describe('ValueSetValidator CodeSystem display fallback', () => {
    it('suppresses a primary display mismatch when another enabled terminology server accepts the display', async () => {
      const validator = createValidator();
      validator.setResolutionConfig({
        strategy: 'server-first',
        serverUrl: 'https://primary.example/fhir',
        servers: [
          {
            id: 'primary',
            url: 'https://primary.example/fhir',
            enabled: true,
            fhirVersions: ['R4'],
          },
          {
            id: 'secondary',
            url: 'https://secondary.example/fhir',
            enabled: true,
            fhirVersions: ['R4'],
          },
        ],
      });

      const validateCodeInCodeSystem = vi
        .fn()
        .mockResolvedValueOnce({
          valid: false,
          reason: 'display-mismatch',
          message: "Wrong Display Name 'Opioid abuse (disorder)' for http://snomed.info/sct#5602001",
          issues: [{
            severity: 'error',
            code: 'invalid-display',
            message: "Wrong Display Name 'Opioid abuse (disorder)' for http://snomed.info/sct#5602001",
          }],
        })
        .mockResolvedValueOnce(confirmed());

      (validator as any).apiClient.validateCodeInCodeSystem = validateCodeInCodeSystem;

      const result = await validator.validateCodeInCodeSystem(
        '5602001',
        'http://snomed.info/sct',
        'Opioid abuse (disorder)',
      );

      expect(result.valid).toBe(true);
      expect(validateCodeInCodeSystem).toHaveBeenCalledTimes(2);
      expect(validateCodeInCodeSystem).toHaveBeenNthCalledWith(
        1,
        '5602001',
        'http://snomed.info/sct',
        'Opioid abuse (disorder)',
        undefined,
      );
      expect(validateCodeInCodeSystem).toHaveBeenNthCalledWith(
        2,
        '5602001',
        'http://snomed.info/sct',
        'Opioid abuse (disorder)',
        { url: 'https://secondary.example/fhir', auth: undefined },
      );
    });

    it('does not use a fallback terminology server for another FHIR release', async () => {
      const validator = createValidator();
      validator.setResolutionConfig({
        strategy: 'server-first',
        serverUrl: 'https://primary-r5.example/fhir',
        servers: [
          {
            id: 'primary-r5',
            url: 'https://primary-r5.example/fhir',
            enabled: true,
            fhirVersions: ['R5'],
          },
          {
            id: 'fallback-r4',
            url: 'https://fallback-r4.example/fhir',
            enabled: true,
            fhirVersions: ['R4'],
          },
        ],
      });
      const validateCodeInCodeSystem = vi.fn().mockResolvedValue({
        valid: false,
        reason: 'display-mismatch',
        message: "Wrong Display Name 'Old label'. Valid display is 'Current label'",
      });
      (validator as any).apiClient.validateCodeInCodeSystem = validateCodeInCodeSystem;

      const result = await validator.validateCodeInCodeSystem(
        '123456',
        'http://snomed.info/sct',
        'Old label',
        'R5',
      );

      expect(result.reason).toBe('display-mismatch');
      expect(validateCodeInCodeSystem).toHaveBeenCalledTimes(1);
    });

    it('keeps SNOMED code-unknown results when an enabled preferred SNOMED server was used', async () => {
      const validator = createValidator();
      validator.setResolutionConfig({
        strategy: 'server-first',
        serverUrl: 'https://primary.example/fhir',
        servers: [{
          id: 'snomed',
          url: 'https://primary.example/fhir',
          enabled: true,
          fhirVersions: ['R4'],
          preferredSystems: ['http://snomed.info/sct'],
        }],
      });

      const validateCodeInCodeSystem = vi.fn().mockResolvedValue({
        valid: false,
        reason: 'code-unknown',
        message: "Unknown code 'bad-code' in CodeSystem 'http://snomed.info/sct'",
      });

      (validator as any).apiClient.validateCodeInCodeSystem = validateCodeInCodeSystem;

      const result = await validator.validateCodeInCodeSystem(
        'bad-code',
        'http://snomed.info/sct',
        'Bad display',
      );

      expect(result.valid).toBe(false);
      expect(result.reason).toBe('code-unknown');
      expect(validateCodeInCodeSystem).toHaveBeenCalledTimes(1);
    });

    it('falls back from a generic server code-unknown result when another enabled server validates the code', async () => {
      const validator = createValidator();
      validator.setResolutionConfig({
        strategy: 'server-first',
        serverUrl: 'https://generic.example/fhir',
        servers: [
          {
            id: 'generic',
            url: 'https://generic.example/fhir',
            enabled: true,
            fhirVersions: ['R4'],
          },
          {
            id: 'tx-fhir-org-r4',
            url: 'https://tx.fhir.org/r4',
            enabled: true,
            fhirVersions: ['R4'],
          },
        ],
      });

      const validateCodeInCodeSystem = vi
        .fn()
        .mockResolvedValueOnce({
          valid: false,
          reason: 'code-unknown',
          message: "Unknown code '34117-2' in the CodeSystem 'http://loinc.org'",
        })
        .mockResolvedValueOnce(confirmed({ display: 'History and physical note' }));

      (validator as any).apiClient.validateCodeInCodeSystem = validateCodeInCodeSystem;

      const result = await validator.validateCodeInCodeSystem(
        '34117-2',
        'http://loinc.org',
        'History and physical note',
      );

      expect(result.valid).toBe(true);
      expect(validateCodeInCodeSystem).toHaveBeenCalledTimes(2);
      expect(validateCodeInCodeSystem).toHaveBeenNthCalledWith(
        1,
        '34117-2',
        'http://loinc.org',
        'History and physical note',
        undefined,
      );
      expect(validateCodeInCodeSystem).toHaveBeenNthCalledWith(
        2,
        '34117-2',
        'http://loinc.org',
        'History and physical note',
        { url: 'https://tx.fhir.org/r4', auth: undefined },
      );
    });

    it('keeps preferred-server code-unknown results even when fallback servers are configured', async () => {
      const validator = createValidator();
      validator.setResolutionConfig({
        strategy: 'server-first',
        serverUrl: 'https://generic.example/fhir',
        servers: [
          {
            id: 'loinc-primary',
            url: 'https://loinc.example/fhir',
            enabled: true,
            fhirVersions: ['R4'],
            preferredSystems: ['http://loinc.org'],
          },
          {
            id: 'fallback',
            url: 'https://fallback.example/fhir',
            enabled: true,
            fhirVersions: ['R4'],
          },
        ],
      });

      const validateCodeInCodeSystem = vi.fn().mockResolvedValueOnce({
        valid: false,
        reason: 'code-unknown',
        message: "Unknown code 'BAD' in CodeSystem 'http://loinc.org'",
      });

      (validator as any).apiClient.validateCodeInCodeSystem = validateCodeInCodeSystem;

      const result = await validator.validateCodeInCodeSystem(
        'BAD',
        'http://loinc.org',
      );

      expect(result.valid).toBe(false);
      expect(result.reason).toBe('code-unknown');
      expect(validateCodeInCodeSystem).toHaveBeenCalledTimes(1);
      expect(validateCodeInCodeSystem).toHaveBeenCalledWith(
        'BAD',
        'http://loinc.org',
        undefined,
        { url: 'https://loinc.example/fhir', auth: undefined },
      );
    });

    it('treats SNOMED code-unknown as unverifiable when no preferred SNOMED server is configured', async () => {
      const validator = createValidator();
      validator.setResolutionConfig({
        strategy: 'server-first',
        serverUrl: 'https://generic.example/fhir',
        servers: [{
          id: 'generic',
          url: 'https://generic.example/fhir',
          enabled: true,
          fhirVersions: ['R4'],
        }],
      });

      const validateCodeInCodeSystem = vi.fn().mockResolvedValue({
        valid: false,
        reason: 'code-unknown',
        message: "Unknown code '237600004' in CodeSystem 'http://snomed.info/sct'",
      });

      (validator as any).apiClient.validateCodeInCodeSystem = validateCodeInCodeSystem;

      const result = await validator.validateCodeInCodeSystem(
        '237600004',
        'http://snomed.info/sct',
        'Porphyria',
      );

      expect(result.valid).toBe(false);
      expect(result.reason).toBe('system-unresolvable');
      expect(result.message).toContain('Could not verify SNOMED CT code');
    });

    it('treats unknown LOINC answer-list codes as unverifiable when the server lacks answer lists', async () => {
      const validator = createValidator();
      validator.setResolutionConfig({
        strategy: 'server-first',
        serverUrl: 'https://loinc.example/fhir',
      });
      (validator as any).apiClient.validateCodeInCodeSystem = vi.fn().mockResolvedValue({
        valid: false,
        reason: 'code-unknown',
        message: "Unknown code 'LA33959-0' in CodeSystem 'http://loinc.org'",
      });

      const result = await validator.validateCodeInCodeSystem(
        'LA33959-0',
        'http://loinc.org',
      );

      expect(result.valid).toBe(false);
      expect(result.reason).toBe('system-unresolvable');
      expect(result.message).toContain('answer-list code');
    });

    it('treats composite HGNC fusion notation as unverifiable by single-concept terminology servers', async () => {
      const validator = createValidator();
      validator.setResolutionConfig({
        strategy: 'server-first',
        serverUrl: 'https://hgnc.example/fhir',
      });
      (validator as any).codeSystems.validateLocal = vi.fn().mockResolvedValue({
        valid: false,
        reason: 'code-unknown',
        message: "Unknown code 'HGNC:3689::HGNC:2697' in CodeSystem 'http://www.genenames.org/geneId'",
      });

      const result = await validator.validateCodeInCodeSystem(
        'HGNC:3689::HGNC:2697',
        'http://www.genenames.org/geneId',
        'FGFR2::DBP',
      );

      expect(result.valid).toBe(false);
      expect(result.reason).toBe('system-unresolvable');
      expect(result.message).toContain('composite HGNC fusion code');
    });

    it('suppresses CodeSystem display mismatches that differ only in case or whitespace', async () => {
      const validator = createValidator();
      validator.setResolutionConfig({
        strategy: 'server-first',
        serverUrl: 'https://primary.example/fhir',
        servers: [{
          id: 'primary',
          url: 'https://primary.example/fhir',
          enabled: true,
          fhirVersions: ['R4'],
        }],
      });

      const validateCodeInCodeSystem = vi.fn().mockResolvedValueOnce({
        valid: false,
        reason: 'display-mismatch',
        message: "Wrong Display Name '  stretching   exercises ' for http://snomed.info/sct#229070002. Valid display is 'Stretching exercises'",
        issues: [{
          severity: 'error',
          code: 'invalid-display',
          message: "Wrong Display Name '  stretching   exercises ' for http://snomed.info/sct#229070002. Valid display is 'Stretching exercises'",
        }],
      });

      (validator as any).apiClient.validateCodeInCodeSystem = validateCodeInCodeSystem;

      const result = await validator.validateCodeInCodeSystem(
        '229070002',
        'http://snomed.info/sct',
        '  stretching   exercises ',
      );

      expect(result.valid).toBe(true);
      expect(validateCodeInCodeSystem).toHaveBeenCalledTimes(1);
    });

    it('keeps CodeSystem display mismatches when the display is a different clinical label', async () => {
      const validator = createValidator();
      validator.setResolutionConfig({
        strategy: 'server-first',
        serverUrl: 'https://primary.example/fhir',
        servers: [{
          id: 'primary',
          url: 'https://primary.example/fhir',
          enabled: true,
          fhirVersions: ['R4'],
        }],
      });

      const validateCodeInCodeSystem = vi.fn().mockResolvedValueOnce({
        valid: false,
        reason: 'display-mismatch',
        message: "Wrong Display Name 'Hypertension' for http://snomed.info/sct#59621000. Valid display is 'Essential hypertension'",
        issues: [{
          severity: 'error',
          code: 'invalid-display',
          message: "Wrong Display Name 'Hypertension' for http://snomed.info/sct#59621000. Valid display is 'Essential hypertension'",
        }],
      });

      (validator as any).apiClient.validateCodeInCodeSystem = validateCodeInCodeSystem;

      const result = await validator.validateCodeInCodeSystem(
        '59621000',
        'http://snomed.info/sct',
        'Hypertension',
      );

      expect(result.valid).toBe(false);
      expect(result.reason).toBe('display-mismatch');
      expect(validateCodeInCodeSystem).toHaveBeenCalledTimes(1);
    });

    it('suppresses primary inactive warnings when another enabled terminology server reports the code as active', async () => {
      const validator = createValidator();
      validator.setResolutionConfig({
        strategy: 'server-first',
        serverUrl: 'https://primary.example/fhir',
        servers: [
          {
            id: 'primary',
            url: 'https://primary.example/fhir',
            enabled: true,
            fhirVersions: ['R4'],
          },
          {
            id: 'secondary',
            url: 'https://secondary.example/fhir',
            enabled: true,
            fhirVersions: ['R4'],
          },
        ],
      });

      const validateCodeInCodeSystem = vi
        .fn()
        .mockResolvedValueOnce({
          valid: true,
          inactive: true,
          message: "The concept '315639002' has a status of inactive and its use should be reviewed",
          display: 'Initial patient assessment',
          issues: [{
            severity: 'warning',
            code: 'code-comment',
            message: "The concept '315639002' has a status of inactive and its use should be reviewed",
          }],
        })
        .mockResolvedValueOnce(confirmed({ inactive: false, display: 'Initial patient assessment' }));

      (validator as any).apiClient.validateCodeInCodeSystem = validateCodeInCodeSystem;

      const result = await validator.validateCodeInCodeSystem(
        '315639002',
        'http://snomed.info/sct',
        'Initial patient assessment',
      );

      expect(result.valid).toBe(true);
      expect(result.inactive).toBe(false);
      expect(result.message).toBeUndefined();
      expect(result.issues).toBeUndefined();
      expect(validateCodeInCodeSystem).toHaveBeenCalledTimes(2);
      expect(validateCodeInCodeSystem).toHaveBeenNthCalledWith(
        2,
        '315639002',
        'http://snomed.info/sct',
        undefined,
        { url: 'https://secondary.example/fhir', auth: undefined },
      );
    });

    it('suppresses primary inactive warnings when another terminology server omits the inactive flag', async () => {
      const validator = createValidator();
      validator.setResolutionConfig({
        strategy: 'server-first',
        serverUrl: 'https://primary.example/fhir',
        servers: [
          {
            id: 'primary',
            url: 'https://primary.example/fhir',
            enabled: true,
            fhirVersions: ['R4'],
          },
          {
            id: 'secondary',
            url: 'https://secondary.example/fhir',
            enabled: true,
            fhirVersions: ['R4'],
          },
        ],
      });

      const validateCodeInCodeSystem = vi
        .fn()
        .mockResolvedValueOnce({
          valid: true,
          inactive: true,
          message: "The concept '394701000' has a status of inactive and its use should be reviewed",
          display: 'Asthma follow-up',
          issues: [{
            severity: 'warning',
            code: 'code-comment',
            message: "The concept '394701000' has a status of inactive and its use should be reviewed",
          }],
        })
        .mockResolvedValueOnce(confirmed({ display: 'Asthma follow-up (regime/therapy)' }));

      (validator as any).apiClient.validateCodeInCodeSystem = validateCodeInCodeSystem;

      const result = await validator.validateCodeInCodeSystem(
        '394701000',
        'http://snomed.info/sct',
        'Asthma follow-up',
      );

      expect(result.valid).toBe(true);
      expect(result.inactive).toBe(false);
      expect(result.message).toBeUndefined();
      expect(result.issues).toBeUndefined();
      expect(validateCodeInCodeSystem).toHaveBeenCalledTimes(2);
    });

    it('keeps inactive warnings when all terminology servers report the code as inactive', async () => {
      const validator = createValidator();
      validator.setResolutionConfig({
        strategy: 'server-first',
        serverUrl: 'https://primary.example/fhir',
        servers: [
          {
            id: 'primary',
            url: 'https://primary.example/fhir',
            enabled: true,
            fhirVersions: ['R4'],
          },
          {
            id: 'secondary',
            url: 'https://secondary.example/fhir',
            enabled: true,
            fhirVersions: ['R4'],
          },
        ],
      });

      const inactiveResult = {
        valid: true,
        inactive: true,
        message: "The concept '713106006' has a status of inactive and its use should be reviewed",
        display: 'Screening for drug abuse',
        issues: [{
          severity: 'warning',
          code: 'code-comment',
          message: "The concept '713106006' has a status of inactive and its use should be reviewed",
        }],
      };
      const validateCodeInCodeSystem = vi.fn()
        .mockResolvedValueOnce(inactiveResult)
        .mockResolvedValueOnce(inactiveResult);

      (validator as any).apiClient.validateCodeInCodeSystem = validateCodeInCodeSystem;

      const result = await validator.validateCodeInCodeSystem(
        '713106006',
        'http://snomed.info/sct',
      );

      expect(result.valid).toBe(true);
      expect(result.inactive).toBe(true);
      expect(result.issues).toHaveLength(1);
      expect(validateCodeInCodeSystem).toHaveBeenCalledTimes(2);
    });

    it('delegates to remote terminology servers when a non-imported local external CodeSystem rejects a code or display', async () => {
      const validator = createValidator();
      validator.setResolutionConfig({
        strategy: 'server-first',
        servers: [{
          id: 'loinc',
          url: 'https://loinc.example/fhir',
          enabled: true,
          fhirVersions: ['R4'],
          preferredSystems: ['http://loinc.org'],
        }],
      });
      const validateLocal = vi
        .fn()
        .mockResolvedValueOnce({
          valid: false,
          reason: 'code-unknown',
          message: "Unknown code '105511-0' in CodeSystem 'http://loinc.org' version '3.1.0'",
        })
        .mockResolvedValueOnce({
          valid: false,
          reason: 'display-mismatch',
          message: "Wrong Display Name 'Pathology' for http://loinc.org#LP7839-6. Valid display is 'PATH'",
        });
      (validator as any).codeSystems.validateLocal = validateLocal;
      const validateCodeInCodeSystem = vi
        .fn()
        .mockResolvedValueOnce(confirmed({
          display: 'Was consent given',
          codeSystemVersion: '2.82',
        }))
        .mockResolvedValueOnce(confirmed({
          display: 'Pathology',
          codeSystemVersion: '2.82',
        }));
      (validator as any).apiClient.validateCodeInCodeSystem = validateCodeInCodeSystem;

      const codeResult = await validator.validateCodeInCodeSystem('105511-0', 'http://loinc.org', 'Was consent given', 'R4');
      expect(codeResult.valid).toBe(true);
      expect(codeResult.display).toBe('Was consent given');

      const displayResult = await validator.validateCodeInCodeSystem('LP7839-6', 'http://loinc.org', 'Pathology', 'R4');
      expect(displayResult.valid).toBe(true);
      expect(displayResult.display).toBe('Pathology');

      expect(validateCodeInCodeSystem).toHaveBeenCalledTimes(2);
      expect(validateCodeInCodeSystem).toHaveBeenNthCalledWith(
        1,
        '105511-0',
        'http://loinc.org',
        'Was consent given',
        { url: 'https://loinc.example/fhir', auth: undefined },
      );
    });

    it('keeps local rejection for verified imported external inventories without remote fallback', async () => {
      const { verifiedCodeSystemResult } = await import('../code-system-validation-evidence');
      const validator = createValidator();
      validator.setResolutionConfig({
        strategy: 'server-first',
        serverUrl: 'https://loinc.example/fhir',
      });
      const verifiedLocal = verifiedCodeSystemResult({
        valid: false,
        reason: 'display-mismatch',
        message: "Wrong Display Name 'Wrong' for http://loinc.org#105511-0. Valid display is 'Was consent given'",
      });
      (validator as any).codeSystems.validateLocal = vi.fn().mockResolvedValue(verifiedLocal);
      const validateCodeInCodeSystem = vi.fn();
      (validator as any).apiClient.validateCodeInCodeSystem = validateCodeInCodeSystem;

      const result = await validator.validateCodeInCodeSystem('105511-0', 'http://loinc.org', 'Wrong', 'R4');
      expect(result.valid).toBe(false);
      expect(result.reason).toBe('display-mismatch');
      expect(validateCodeInCodeSystem).not.toHaveBeenCalled();

      // Server failure falls back to non-imported local result when remote is unavailable
      (validator as any).codeSystems.validateLocal = vi.fn().mockResolvedValue({
        valid: false,
        reason: 'code-unknown',
        message: 'unknown',
      });
      validateCodeInCodeSystem.mockResolvedValue({
        valid: false,
        reason: 'server-failure',
        message: 'timeout',
      });
      const fallbackResult = await validator.validateCodeInCodeSystem('105511-0', 'http://loinc.org', undefined, 'R4');
      expect(fallbackResult.valid).toBe(false);
      expect(fallbackResult.reason).toBe('code-unknown');
    });

    it('does not short-circuit server-first validation on an unverified local external CodeSystem hit', async () => {
      const validator = createValidator();
      validator.setResolutionConfig({
        strategy: 'server-first',
        serverUrl: 'https://generic.example/fhir',
        servers: [
          { id: 'generic', url: 'https://generic.example/fhir', enabled: true, fhirVersions: ['R4'] },
          { id: 'tx-r4', url: 'https://tx.fhir.org/r4', enabled: true, fhirVersions: ['R4'] },
        ],
      });
      (validator as any).codeSystems.validateLocal = vi.fn().mockResolvedValue({
        valid: true,
        display: 'History and physical note',
      });
      const validateCodeInCodeSystem = vi
        .fn()
        .mockResolvedValueOnce({
          valid: false,
          reason: 'code-unknown',
          message: "Unknown code '34117-2' in the CodeSystem 'http://loinc.org'",
        })
        .mockResolvedValueOnce(confirmed({ display: 'History and physical note' }));
      (validator as any).apiClient.validateCodeInCodeSystem = validateCodeInCodeSystem;

      const result = await validator.validateCodeInCodeSystem('34117-2', 'http://loinc.org', 'History and physical note', 'R4');
      expect(result.valid).toBe(true);
      expect(validateCodeInCodeSystem).toHaveBeenCalledTimes(2);
    });
  });
});

describe("local-terminology-semantics", () => {
  describe('M3 Local Terminology Semantics', () => {
    it('excludes inactive and retired concepts when ValueSet.compose.inactive is false', async () => {
      const cs = {
        resourceType: 'CodeSystem',
        url: 'http://hl7.org/fhir/validation-test/CodeSystem/inactive',
        content: 'complete',
        concept: [
          { code: 'codeActive', display: 'Display Active' },
          { code: 'codeInactive', display: 'Display inactive', property: [{ code: 'inactive', valueBoolean: true }] },
          { code: 'codeRetired', display: 'Display Retired', property: [{ code: 'status', valueCode: 'retired' }] },
        ],
      } as const;
      const activeOnlyVs = {
        resourceType: 'ValueSet',
        url: 'http://hl7.org/fhir/validation-test/ValueSet/inactive-all-active',
        status: 'active',
        compose: {
          inactive: false,
          include: [{ system: cs.url }],
        },
      } as const;

      const expanded = await collectCodesFromValueSet(
        activeOnlyVs as never,
        {
          loadValueSetResource: async () => null,
          loadCodeSystem: async () => cs as never,
        },
        new Set(),
        0,
      );
      expect(expanded).toContain(`${cs.url}|codeActive`);
      expect(expanded).not.toContain(`${cs.url}|codeInactive`);
      expect(expanded).not.toContain(`${cs.url}|codeRetired`);

      const validator = new ValueSetValidator();
      validator.setResolutionConfig({ strategy: 'local-only' });
      validator.registerExternalTerminologyResource(cs as never, 'R5');
      validator.registerExternalTerminologyResource(activeOnlyVs as never, 'R5');

      const issues = await validator.validateBinding(
        { system: cs.url, code: 'codeInactive' },
        { strength: 'required', valueSet: activeOnlyVs.url },
        'Parameters.parameter[0].value.ofType(Coding)',
        { fhirVersion: 'R5' },
      );
      expect(issues).toContainEqual(expect.objectContaining({
        severity: 'error',
        code: 'terminology-code-inactive',
        path: 'Parameters.parameter[0].value.ofType(Coding).code',
        message: "The concept 'codeInactive' is valid but is not active",
      }));
      expect(issues).toContainEqual(expect.objectContaining({
        severity: 'error',
        code: 'terminology-binding-required',
        path: 'Parameters.parameter[0].value.ofType(Coding)',
      }));
    });

    it('validates ConceptMap source/target codes against sourceCanonical and sourceScopeCanonical ValueSets', () => {
      const cache = new ValueSetCache();
      const csUrl = 'http://fhir.ch/ig/ch-ig/CodeSystem/ch-ig-example';
      const vsUrl = 'http://fhir.ch/ig/ch-ig/ValueSet/ch-ig-example';
      cache.setCodeSystem(csUrl, {
        resourceType: 'CodeSystem',
        url: csUrl,
        content: 'complete',
        concept: [{ code: 'med' }, { code: 'vac' }, { code: 'pharm' }],
      });
      cache.setValueSetFile(vsUrl, {
        resourceType: 'ValueSet',
        url: vsUrl,
        version: '0.1.0',
        compose: { include: [{ system: csUrl, concept: [{ code: 'pharm' }, { code: 'vac' }] }] },
      });

      const validator = new TerminologyResourceValidator(cache);
      const r4Issues = validator.validate({
        resourceType: 'ConceptMap',
        sourceCanonical: vsUrl,
        group: [{
          source: csUrl,
          target: 'http://snomed.info/sct',
          element: [
            { code: 'med', target: [{ code: '264358009', equivalence: 'equivalent' }] },
            { code: 'vac', target: [{ code: '46224007', equivalence: 'equivalent' }] },
          ],
        }],
      }, 'R4');
      expect(r4Issues).toContainEqual(expect.objectContaining({
        code: 'tx-conceptmap-source-code-invalid',
        severity: 'error',
        path: 'ConceptMap.group[0].element[0].code',
        message: `The source code 'med' is not valid in the value set ${vsUrl}|0.1.0`,
      }));

      const r5Issues = validator.validate({
        resourceType: 'ConceptMap',
        sourceScopeCanonical: vsUrl,
        group: [{
          source: csUrl,
          target: 'http://snomed.info/sct',
          element: [{ code: 'med', target: [{ code: '264358009', relationship: 'equivalent' }] }],
        }],
      }, 'R5');
      expect(r5Issues).toContainEqual(expect.objectContaining({
        code: 'tx-conceptmap-source-code-invalid',
        severity: 'error',
        path: 'ConceptMap.group[0].element[0].code',
      }));
    });

    it('detects CodeSystem property/designation issues (cs-bad-props) and ValueSet compose filter issues (vs-bad-props)', () => {
      const cache = new ValueSetCache();
      cache.setCodeSystem('http://terminology.hl7.org/CodeSystem/ex-tooth', {
        resourceType: 'CodeSystem',
        url: 'http://terminology.hl7.org/CodeSystem/ex-tooth',
        status: 'active',
        content: 'complete',
        concept: [{ code: '0' }, { code: '1' }],
      });
      const validator = new TerminologyResourceValidator(cache);

      const csIssues = validator.validate({
        resourceType: 'CodeSystem',
        language: 'en-US',
        url: 'http://hl7.org/fhir/test/cs-bad-props',
        status: 'active',
        content: 'complete',
        caseSensitive: false,
        property: [
          { uri: 'http://hl7.org/fhir/concept-properties#notSelectable', code: 'notSelectable', type: 'dateTime' },
          { code: 'notSelectable', type: 'boolean' },
          { uri: 'http://hl7.org/fhir/concept-properties#notSelectable', code: 'not-selectable', type: 'boolean' },
          { code: 'synonym', type: 'decimal' },
          { uri: 'http://hl7.org/fhir/concept-properties#deprecationDate', code: 'inactive', type: 'code' },
        ],
        concept: [{
          code: 'code1',
          display: 'Test Code',
          designation: [
            { value: 'Really a test code' },
            { language: 'en-US', value: 'Really a test code (US)' },
            { language: 'en-AU', value: 'Really a test code (AU)' },
          ],
          property: [
            { code: 'not-a-code', valueBoolean: false },
            { code: 'notSelectable', valueBoolean: false },
            { code: 'synonym', valueInteger: 12 },
          ],
        }],
      }, 'R4');

      expect(csIssues.map(i => i.code)).toEqual(expect.arrayContaining([
        'business-rule-cs-property-type',
        'business-rule-cs-property-duplicate-code',
        'business-rule-cs-property-standard-uri',
        'business-rule-cs-property-duplicate-uri',
        'business-rule-cs-property-uri-code',
        'tx-codesystem-concept-no-definition',
        'business-rule-cs-designation-use',
        'business-rule-cs-concept-property-definition',
        'business-rule-cs-concept-property-type',
        'business-rule-cs-synonym-code',
      ]));
      expect(csIssues.filter(i => i.code === 'business-rule-cs-designation-use')).toHaveLength(2);

      const vsIssues = validator.validate({
        resourceType: 'ValueSet',
        url: 'http://hl7.org/fhir/test/ValueSet/vs-bad-props',
        status: 'draft',
        compose: {
          include: [
            {
              system: 'http://snomed.info/sct',
              filter: [
                { property: 'concept', op: 'is-a', value: 'something' },
                { property: '2342342123', op: 'not-in', value: '734137005' },
                { property: '1142143009', op: 'not-in', value: '734137005' },
              ],
            },
            {
              system: 'http://terminology.hl7.org/CodeSystem/ex-tooth',
              filter: [
                { property: 'notSelectable', op: '=', value: '1' },
                { property: 'non-selectable', op: '=', value: 'true' },
                { property: 'parent', op: '=', value: 'something' },
              ],
            },
          ],
        },
      }, 'R4');

      expect(vsIssues).toHaveLength(6);
      expect(vsIssues.map(i => [i.severity, i.path])).toEqual([
        ['error', 'ValueSet.compose.include[0].filter[0]'],
        ['warning', 'ValueSet.compose.include[0].filter[1]'],
        ['error', 'ValueSet.compose.include[0].filter[2]'],
        ['error', 'ValueSet.compose.include[1].filter[0]'],
        ['warning', 'ValueSet.compose.include[1].filter[1]'],
        ['warning', 'ValueSet.compose.include[1].filter[2]'],
      ]);
    });

    it('handles versioned ConceptMap group systems, TX-only targets, and duplicate sibling designations', () => {
      const cache = new ValueSetCache();
      const csUrl = 'http://example.org/CodeSystem/versioned';
      const vsUrl = 'http://example.org/ValueSet/versioned';
      const snomedVsUrl = 'http://example.org/ValueSet/snomed-target';
      cache.setCodeSystem(`${csUrl}|1.0.0`, {
        resourceType: 'CodeSystem',
        url: csUrl,
        version: '1.0.0',
        content: 'complete',
        concept: [{ code: 'ok' }],
      });
      cache.setValueSetFile(vsUrl, {
        resourceType: 'ValueSet',
        url: vsUrl,
        version: '1.0.0',
        compose: { include: [{ system: csUrl, concept: [{ code: 'ok' }] }] },
      });
      cache.setValueSetFile(snomedVsUrl, {
        resourceType: 'ValueSet',
        url: snomedVsUrl,
        compose: { include: [{ system: 'http://snomed.info/sct', concept: [{ code: '264372000' }] }] },
      });

      const validator = new TerminologyResourceValidator(cache);
      const cmIssues = validator.validate({
        resourceType: 'ConceptMap',
        sourceCanonical: vsUrl,
        targetCanonical: snomedVsUrl,
        group: [{
          source: `${csUrl}|1.0.0`,
          target: 'http://snomed.info/sct|http://snomed.info/sct/2011000195101',
          element: [{ code: 'ok', target: [{ code: '264358009', equivalence: 'equivalent' }] }],
        }],
      }, 'R4');
      expect(cmIssues.filter(i => i.severity === 'error')).toEqual([]);

      const siblingDesIssues = validator.validate({
        resourceType: 'CodeSystem',
        url: 'http://example.org/CodeSystem/dup-des',
        status: 'active',
        content: 'complete',
        concept: [{
          code: 'a',
          display: 'Alpha',
          designation: [
            { language: 'de', value: 'Erste' },
            { language: 'de', value: 'Zweite' },
          ],
        }],
      }, 'R4');
      expect(siblingDesIssues.filter(i => i.code === 'business-rule-cs-designation-use')).toHaveLength(1);
    });

    it('enforces compose.inactive === false for versioned Codings and custom status property URIs', async () => {
      const csUrl = 'http://example.org/CodeSystem/custom-status';
      const vsUrl = 'http://example.org/ValueSet/custom-status-active';
      const validator = new ValueSetValidator();
      validator.setResolutionConfig({ strategy: 'local-only' });
      validator.registerExternalTerminologyResource({
        resourceType: 'CodeSystem',
        url: csUrl,
        version: '1.0.0',
        content: 'complete',
        property: [{ code: 'lifecycle', uri: 'http://hl7.org/fhir/concept-properties#status', type: 'code' }],
        concept: [{ code: 'old', display: 'Old', property: [{ code: 'lifecycle', valueCode: 'retired' }] }],
      } as never, 'R5');
      validator.registerExternalTerminologyResource({
        resourceType: 'ValueSet',
        url: vsUrl,
        status: 'active',
        compose: { inactive: false, include: [{ system: csUrl, version: '1.0.0' }] },
      } as never, 'R5');

      const issues = await validator.validateBinding(
        { system: csUrl, version: '1.0.0', code: 'old' },
        { strength: 'required', valueSet: vsUrl },
        'Observation.code',
        { fhirVersion: 'R5' },
      );
      expect(issues.some(i => i.severity === 'error' && i.code === 'terminology-binding-required')).toBe(true);
    });
  });
});

describe("snomed-expression-syntax-hygiene", () => {
  const SNOMED_SYSTEM = 'http://snomed.info/sct';
  const CODING_CODE_PATH = 'Observation.code.coding[0].code';

  describe('SNOMED expression syntax hygiene evidence', () => {
    it.each([
      '100005',
      '===128045006',
      '128045006|Clinical term 😀|',
      '128045006+404684003:{363698007=(56459004:116676008=55641003)}',
      String.raw`128045006:363698007="a\"b\\c",116676008=#-0.5,609096000=TRUE`,
    ])('P: creates no local membership or syntax issue for %s', code => {
      expect(validateCodingHygiene(observation(code), [])).toEqual([]);
    });

    it.each(['276885007x', '128045006:363698007=#01', '128045006:{363698007=56459004}x'])(
      'N: reports %s as a controlled syntax error without membership or display authority', code => {
        const issues = validateCodingHygiene(observation(code), []);
        expect(issues).toHaveLength(1);
        expect(issues[0]).toMatchObject({
          code: 'terminology-code-invalid', severity: 'error', aspect: 'terminology', path: CODING_CODE_PATH,
          details: { reason: 'snomed-expression-syntax', syntaxOffset: expect.any(Number), syntaxExpected: expect.any(String) },
        });
        expect(issues[0].details).not.toHaveProperty('suggestedCode');
        expectNoTerminologyAuthority(issues[0].details);
      },
    );

    it('keeps the established check-digit diagnostic as the sole invalid issue for a bare identifier', () => {
      const issues = validateCodingHygiene(observation('161511005'), []);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'terminology-code-invalid', path: CODING_CODE_PATH, details: { reason: 'snomed-check-digit' },
      });
    });

    it.each([
      ['100545|Synthetic term|', '100545', 'snomed-partition'],
      ['===100014|Synthetic term|', '100014', 'snomed-component-kind'],
      ['100005+100540', '100540', 'snomed-check-digit'],
      ['100005:100014=100005', '100014', 'snomed-component-kind'],
      ['100005:{100005=100545}', '100545', 'snomed-partition'],
      ['100005:100005=(100005:100005=100540)', '100540', 'snomed-check-digit'],
    ])('checks the actual concept reference in %s', (code, identifier, reason) => {
      const issues = validateCodingHygiene(observation(code), []);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'terminology-code-invalid', severity: 'error', path: CODING_CODE_PATH,
        details: { code, reason, invalidIdentifier: identifier, syntaxOffset: code.indexOf(identifier) },
      });
      expect(issues[0].details).not.toHaveProperty('suggestedCode');
      expectNoTerminologyAuthority(issues[0].details);
    });

    it.each([
      '100005|Term containing 100545 and 100014|',
      '100005:100005="100545"',
      '100005:100005=#100545',
      '100005:100005=#100014.100540',
    ])('does not interpret literal digits as identifiers in %s', code => {
      expect(validateCodingHygiene(observation(code), [])).toEqual([]);
    });

    it('keeps incomplete parses distinct from fully parsed identifier defects', () => {
      const code = '100545:100005=('.repeat(65) + '100005' + ')'.repeat(65);
      expect(validateCodingHygiene(observation(code), [])).toMatchObject([{
        code: 'terminology-snomed-syntax-unverified', details: { syntaxLimitReason: 'nesting-depth-limit' },
      }]);
    });

    it('keeps the established FHIR whitespace diagnostic as the sole invalid issue at its path', () => {
      const issues = validateCodingHygiene(observation(' 276885007x'), []);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'terminology-code-invalid', path: CODING_CODE_PATH, details: { reason: 'code-whitespace' },
      });
    });

    it('deduplicates an existing invalid issue at the same code path', () => {
      const resource = observation('276885007x');
      const existing = validateCodingHygiene(resource, []);
      expect(existing).toHaveLength(1);
      expect(validateCodingHygiene(resource, existing)).toEqual([]);
    });

    it.each([
      ['input-length-limit', `128045006|${'x'.repeat(SNOMED_EXPRESSION_SYNTAX_LIMITS.maxInputLength)}|`],
      ['nesting-depth-limit', '128045006:363698007=('.repeat(65) + '56459004' + ')'.repeat(65)],
    ])('U: reports %s as incomplete syntax, without an invalid-code or membership finding', (reason, code) => {
      const issues = validateCodingHygiene(observation(code), []);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'terminology-snomed-syntax-unverified', severity: 'information', aspect: 'terminology', path: CODING_CODE_PATH,
        details: {
          reason: 'snomed-expression-syntax-limit', syntaxLimitReason: reason,
          syntaxLimit: expect.any(Number), validationComplete: false, validationStatus: 'incomplete',
        },
      });
      expectNoTerminologyAuthority(issues[0].details);
      expect(issues[0].humanReadable).toBe(issues[0].message);
      expect(issues[0].humanReadable).toContain(reason);
      expect(issues[0].humanReadable).toContain('syntax validation is incomplete');
      expect(validateCodingHygiene(observation(code), issues)).toEqual([]);
    });

    it('registers the syntax-unverified code with its own terminology and information metadata', () => {
      expect(getCodeMetadata('terminology-snomed-syntax-unverified')).toMatchObject({
        aspect: 'terminology', severity: 'information',
      });
    });

    it('does not impose SCG syntax on another code system', () => {
      expect(validateCodingHygiene(observation('276885007x', 'https://example.test/codes'), [])).toEqual([]);
    });
  });

  function observation(code: string, system = SNOMED_SYSTEM): unknown {
    return { resourceType: 'Observation', code: { coding: [{ system, code, display: 'Unverified display' }] } };
  }

  function expectNoTerminologyAuthority(details: Record<string, unknown> | undefined): void {
    for (const marker of [
      'membership', 'valid', 'codeSystemMembership', 'codeSystemVersion', 'terminologySource',
      'localCodeSystemAuthority', 'localDisplayAuthority', 'display', 'expectedDisplay', 'displayLanguage',
    ]) expect(details).not.toHaveProperty(marker);
  }
});

describe("terminology-cross-release-valueset", () => {
  describe('Cross-release inline ValueSet protection', () => {
    afterEach(() => {
      setTerminologyHttpTransport(null);
      clearTerminologyServerCapabilitiesCache();
    });

    it('strips harmless R5 metadata on a copy before POSTing an inline ValueSet to a probed R4 server', async () => {
      const postedPayloads: any[] = [];
      const probedUrls: string[] = [];
      setTerminologyHttpTransport({
        async get(url) {
          probedUrls.push(url);
          if (url.endsWith('/metadata')) {
            return { status: 200, data: { resourceType: 'CapabilityStatement', fhirVersion: '4.0.1' } } as any;
          }
          throw new Error('No TerminologyCapabilities');
        },
        async post(_url, data) {
          postedPayloads.push(data);
          return {
            status: 200,
            data: {
              resourceType: 'Parameters',
              parameter: [{ name: 'result', valueBoolean: true }],
            },
          } as any;
        },
      });

      const r5ValueSet: ValueSet & Record<string, unknown> = {
        resourceType: 'ValueSet',
        url: 'http://example.org/fhir/ValueSet/r5-meta',
        version: '1.0.0',
        status: 'active',
        versionAlgorithmString: 'semver',
        copyrightLabel: '© Example 2026',
        approvalDate: '2026-01-01',
        lastReviewDate: '2026-06-01',
        compose: {
          include: [{ system: 'http://example.org/cs', concept: [{ code: 'abc' }] }],
        },
      };

      const cache = new ValueSetCache();
      const client = new TerminologyApiClient({
        strategy: 'server-first',
        serverUrl: 'https://r4-tx.example.org/fhir',
      }, cache);

      const result = await cache.sourceContexts.run('R5', () =>
        client.validateCodeAttempt(
          'abc',
          'http://example.org/cs',
          'http://example.org/fhir/ValueSet/r5-meta|1.0.0',
          'required',
          undefined,
          undefined,
          r5ValueSet,
        ),
      );

      expect(result.outcome).toBe('valid');
      expect(probedUrls).toContain('https://r4-tx.example.org/fhir/metadata');
      expect(postedPayloads).toHaveLength(1);
      const postedVs = postedPayloads[0].parameter.find((p: any) => p.name === 'valueSet').resource;
      expect(postedVs.versionAlgorithmString).toBeUndefined();
      expect(postedVs.copyrightLabel).toBeUndefined();
      expect(postedVs.approvalDate).toBeUndefined();
      expect(postedVs.lastReviewDate).toBeUndefined();
      // Original R5 ValueSet must remain unmutated.
      expect(r5ValueSet.versionAlgorithmString).toBe('semver');
      expect(r5ValueSet.copyrightLabel).toBe('© Example 2026');
    });

    it('returns deterministic release-incompatible-valueset without POSTing when R5-only compose features target an R4 server', async () => {
      let postCalls = 0;
      setTerminologyHttpTransport({
        get: () => { throw new Error('Should not probe when fhirVersions is explicit'); },
        async post() {
          postCalls++;
          return { status: 400, data: {} } as any;
        },
      });

      const r5ComposeValueSet = {
        resourceType: 'ValueSet',
        url: 'http://example.org/fhir/ValueSet/r5-compose',
        status: 'active',
        compose: {
          property: ['inactive'],
          include: [{
            system: 'http://example.org/cs',
            filter: [{ property: 'concept', op: 'child-of', value: 'root' }],
          }],
        },
      } as unknown as ValueSet;

      const cache = new ValueSetCache();
      const client = new TerminologyApiClient({
        strategy: 'server-first',
        serverUrl: 'https://r4-explicit.example.org/fhir',
        servers: [{
          id: 'r4-explicit',
          url: 'https://r4-explicit.example.org/fhir',
          enabled: true,
          fhirVersions: ['R4'],
        }],
      }, cache);

      const result = await cache.sourceContexts.run('R5', () =>
        client.validateCodeAttempt(
          'leaf',
          'http://example.org/cs',
          'http://example.org/fhir/ValueSet/r5-compose',
          'required',
          undefined,
          undefined,
          r5ComposeValueSet,
        ),
      );

      expect(postCalls).toBe(0);
      expect(result).toEqual({
        accepted: false,
        outcome: 'unverified',
        reason: 'release-incompatible-valueset',
        serverUrl: 'https://r4-explicit.example.org/fhir',
      });
    });

    it('preserves R5 metadata when targeting an R5 server', async () => {
      const postedPayloads: any[] = [];
      setTerminologyHttpTransport({
        get: () => { throw new Error('Should not probe when R5 is explicit'); },
        async post(_url, data) {
          postedPayloads.push(data);
          return {
            status: 200,
            data: { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: true }] },
          } as any;
        },
      });

      const r5ValueSet: ValueSet & Record<string, unknown> = {
        resourceType: 'ValueSet',
        url: 'http://example.org/fhir/ValueSet/r5-native',
        status: 'active',
        versionAlgorithmString: 'semver',
        compose: { include: [{ system: 'http://example.org/cs', concept: [{ code: 'abc' }] }] },
      };

      const cache = new ValueSetCache();
      const client = new TerminologyApiClient({
        strategy: 'server-first',
        serverUrl: 'https://r5-explicit.example.org/fhir',
        servers: [{
          id: 'r5-explicit',
          url: 'https://r5-explicit.example.org/fhir',
          enabled: true,
          fhirVersions: ['R5'],
        }],
      }, cache);

      const result = await cache.sourceContexts.run('R5', () =>
        client.validateCodeAttempt(
          'abc',
          'http://example.org/cs',
          'http://example.org/fhir/ValueSet/r5-native',
          'required',
          undefined,
          undefined,
          r5ValueSet,
        ),
      );

      expect(result.outcome).toBe('valid');
      const postedVs = postedPayloads[0].parameter.find((p: any) => p.name === 'valueSet').resource;
      expect(postedVs.versionAlgorithmString).toBe('semver');
    });

    it('routes ValueSetValidator R5 inline ValueSet checks to an R4-only configured server and strips R5 metadata', async () => {
      const postedPayloads: any[] = [];
      setTerminologyHttpTransport({
        async get() {
          return {
            status: 404,
            data: { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'not-found' }] },
          } as any;
        },
        async post(_url, data) {
          postedPayloads.push(data);
          return {
            status: 200,
            data: { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: true }] },
          } as any;
        },
      });

      const validator = new ValueSetValidator(undefined, undefined, []);
      validator.setResolutionConfig({
        strategy: 'server-first',
        serverUrl: 'https://r4-only-vs.example.org/fhir',
        servers: [{
          id: 'r4-only',
          url: 'https://r4-only-vs.example.org/fhir',
          enabled: true,
          fhirVersions: ['R4'],
        }],
      });
      const r5ValueSet: ValueSet & Record<string, unknown> = {
        resourceType: 'ValueSet',
        url: 'http://example.org/fhir/ValueSet/e2e-r5-inline',
        version: '1.0.0',
        status: 'active',
        versionAlgorithmString: 'semver',
        compose: {
          include: [{
            system: 'http://example.org/fhir/CodeSystem/remote-only',
            filter: [{ property: 'concept', op: 'is-a', value: 'root' }],
          }],
        },
      };
      validator.registerExternalTerminologyResource(r5ValueSet, 'R5');

      const outcome = await validator.resolveCodeBindingForBinding(
        'leaf',
        'http://example.org/fhir/CodeSystem/remote-only',
        'http://example.org/fhir/ValueSet/e2e-r5-inline|1.0.0',
        'required',
        'R5',
      );

      expect(outcome).toBe('valid');
      expect(postedPayloads).toHaveLength(1);
      const postedVs = postedPayloads[0].parameter.find((p: any) => p.name === 'valueSet').resource;
      expect(postedVs.versionAlgorithmString).toBeUndefined();
    });
  });
});

describe("terminology-operation-cache-store", () => {
  describe('terminology-operation-cache-store persistence', () => {
    const dirs: string[] = [];

    afterEach(async () => {
      vi.restoreAllMocks();
      setTerminologyHttpTransport(null);
      await flushPersistentTerminologyOperationCache();
      resetPersistentTerminologyOperationCacheConfigurationForTesting();
      await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
    });

    async function makeCacheFile(): Promise<string> {
      const dir = await mkdtemp(path.join(tmpdir(), 'tx-op-cache-'));
      dirs.push(dir);
      const cacheFile = path.join(dir, 'tx-cache.json');
      configurePersistentTerminologyOperationCache(cacheFile);
      return cacheFile;
    }

    it('persists validateCode, codeSystemValidateCode, subsumes, and valueSetNotResolvable across instances and skips transient failures', async () => {
      const cacheFile = await makeCacheFile();

      const first = new TerminologyOperationCache();
      first.storeValidateCode('vs-ok', { accepted: true, outcome: 'valid', serverUrl: 'https://tx.test' });
      first.storeValidateCode('vs-transient', { accepted: false, outcome: 'unverified', reason: 'server-failure' });
      const verifiedCs: CodeSystemValidationResult = verifiedCodeSystemResult({ valid: true });
      const rejectedDisplayCs: CodeSystemValidationResult = rejectedCodeSystemDisplayResult(
        verifiedCodeSystemResult({ valid: false, reason: 'display-mismatch' }),
      );
      const unverifiedCs: CodeSystemValidationResult = { valid: true, reason: 'no-server' };
      first.storeCodeSystemValidateCode('cs-ok', verifiedCs);
      first.storeCodeSystemValidateCode('cs-rejected-display', rejectedDisplayCs);
      first.storeCodeSystemValidateCode('cs-unverified', unverifiedCs);
      first.storeCodeSystemValidateCode('cs-fail', { valid: false, reason: 'server-failure' });
      first.storeSubsumes('sub-ok', 'subsumes');
      first.storeValueSetNotResolvable('vs-missing');

      await flushPersistentTerminologyOperationCache();
      resetPersistentTerminologyOperationCacheConfigurationForTesting();
      configurePersistentTerminologyOperationCache(cacheFile);

      const second = new TerminologyOperationCache();
      expect(second.getValidateCode('vs-ok')).toEqual({ accepted: true, outcome: 'valid', serverUrl: 'https://tx.test' });
      expect(second.getValidateCode('vs-transient')).toBeUndefined();
      const loadedCs = second.getCodeSystemValidateCode('cs-ok');
      expect(loadedCs).toEqual({ valid: true });
      expect(isVerifiedCodeSystemResult(loadedCs!)).toBe(true);
      expect(isRejectedCodeSystemDisplayResult(loadedCs!)).toBe(false);
      const loadedRejected = second.getCodeSystemValidateCode('cs-rejected-display');
      expect(loadedRejected).toEqual({ valid: false, reason: 'display-mismatch' });
      expect(isVerifiedCodeSystemResult(loadedRejected!)).toBe(true);
      expect(isRejectedCodeSystemDisplayResult(loadedRejected!)).toBe(true);
      const loadedUnverified = second.getCodeSystemValidateCode('cs-unverified');
      expect(loadedUnverified).toEqual({ valid: true, reason: 'no-server' });
      expect(isVerifiedCodeSystemResult(loadedUnverified!)).toBe(false);
      expect(second.getCodeSystemValidateCode('cs-fail')).toBeUndefined();
      expect(second.getSubsumes('sub-ok')).toBe('subsumes');
      expect(second.getValueSetNotResolvable('vs-missing')).toBe(true);
    });

    it('hashes operation keys and keeps response text in memory', async () => {
      const cacheFile = await makeCacheFile();
      const first = new TerminologyOperationCache();
      const textResult = { valid: false, display: 'synthetic-response-display', message: 'synthetic-diagnostic' };
      first.storeCodeSystemValidateCode('input-with-display', textResult);
      first.storeCodeSystemValidateCode('synthetic-input-text', { valid: true });
      await flushPersistentTerminologyOperationCache();
      const persisted = await readFile(cacheFile, 'utf8');

      expect(first.getCodeSystemValidateCode('input-with-display')).toEqual(textResult);
      expect(persisted).not.toMatch(/synthetic-|input-with-display/);
      expect(new TerminologyOperationCache().getCodeSystemValidateCode('input-with-display')).toBeUndefined();
      expect(new TerminologyOperationCache().getCodeSystemValidateCode('synthetic-input-text')).toEqual({ valid: true });
    });

    it('replaces the old cache format on configuration without reusing its entries', async () => {
      const cacheFile = await makeCacheFile();
      resetPersistentTerminologyOperationCacheConfigurationForTesting();
      await writeFile(cacheFile, JSON.stringify({
        version: 2,
        entries: { codeSystemValidateCode: [['legacy-cache-key', Date.now(), { value: { valid: true } }]] },
      }));

      configurePersistentTerminologyOperationCache(cacheFile);
      await flushPersistentTerminologyOperationCache();
      expect(await readFile(cacheFile, 'utf8')).not.toContain('legacy-cache-key');
    });

    it('expires valueSetNotResolvable at 15m while keeping validateCode for 24h', async () => {
      const cacheFile = await makeCacheFile();
      let now = 1_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);

      const first = new TerminologyOperationCache();
      first.storeValidateCode('vs-ok', { accepted: true, outcome: 'valid' });
      first.storeValidateCode('vs-missing-code', { accepted: true, outcome: 'unverified', reason: 'value-set-not-found' });
      first.storeValueSetNotResolvable('vs-missing');
      await flushPersistentTerminologyOperationCache();

      now += 14 * 60 * 1000;
      const warmed = new TerminologyOperationCache();
      expect(warmed.getValueSetNotResolvable('vs-missing')).toBe(true);

      // Advance 16 minutes: valueSetNotResolvable expires (15m TTL), validateCode stays (24h TTL).
      now += 2 * 60 * 1000;
      expect(warmed.getValueSetNotResolvable('vs-missing')).toBeUndefined();
      resetPersistentTerminologyOperationCacheConfigurationForTesting();
      configurePersistentTerminologyOperationCache(cacheFile);

      const second = new TerminologyOperationCache();
      expect(second.getValueSetNotResolvable('vs-missing')).toBeUndefined();
      expect(second.getValidateCode('vs-missing-code')).toBeUndefined();
      expect(second.getValidateCode('vs-ok')).toEqual({ accepted: true, outcome: 'valid' });

      // Advance past 24 hours total: validateCode expires too.
      now += 24 * 60 * 60 * 1000;
      resetPersistentTerminologyOperationCacheConfigurationForTesting();
      configurePersistentTerminologyOperationCache(cacheFile);
      const third = new TerminologyOperationCache();
      expect(third.getValidateCode('vs-ok')).toBeUndefined();
    });

    it('keeps concurrent lookup requests distinct by authentication scope and FHIR release', async () => {
      await makeCacheFile();
      const get = vi.fn(async () => ({
        data: { resourceType: 'Parameters', parameter: [{ name: 'display', valueString: 'Synthetic concept' }] },
      }));
      setTerminologyHttpTransport({
        get: async <T>() => await get() as AxiosResponse<T>,
        post: async () => { throw new Error('Unexpected POST'); },
      });

      const lookup = new TxKnowledgeLookupClient();
      const config: TerminologyResolutionConfig = { strategy: 'server-first', serverUrl: 'https://tx.test' };
      const first: TerminologyResolutionConfig = { ...config, auth: { type: 'bearer', token: 'test-scope-a' } };
      const second: TerminologyResolutionConfig = { ...config, auth: { type: 'bearer', token: 'test-scope-b' } };
      await Promise.all([
        lookup.lookupLoinc('8867-4', first, 'R4'),
        lookup.lookupLoinc('8867-4', second, 'R4'),
        lookup.lookupLoinc('8867-4', first, 'R5'),
        lookup.lookupLoinc('8867-4', first, 'R4'),
      ]);
      expect(get).toHaveBeenCalledTimes(3);
      expect(await lookup.lookupLoinc('8867-4', second, 'R4')).toMatchObject({ display: 'Synthetic concept' });
      expect(get).toHaveBeenCalledTimes(3);
    });

    it('bypasses persisted cache completely when terminologySnapshotSha256 is active and supports org-scoped invalidation', async () => {
      const cacheFile = await makeCacheFile();
      const contexts = new TerminologySourceContexts();
      const first = new TerminologyOperationCache();
      first.bindSourceContexts(contexts);

      contexts.runWith({ organizationId: 2, serverId: 10, fhirVersion: 'R4' }, () => {
        first.storeValidateCode('k1', { accepted: true, outcome: 'valid' });
      });
      contexts.runWith({ organizationId: 3, serverId: 10, fhirVersion: 'R4' }, () => {
        first.storeValidateCode('k1', { accepted: false, outcome: 'invalid' });
      });
      contexts.runWith({ organizationId: 2, serverId: 10, fhirVersion: 'R4', terminologySnapshotSha256: 'deadbeef' }, () => {
        expect(first.getValidateCode('k1')).toBeUndefined();
        first.storeValidateCode('snap-only', { accepted: true, outcome: 'valid' });
      });

      await flushPersistentTerminologyOperationCache();
      resetPersistentTerminologyOperationCacheConfigurationForTesting();
      configurePersistentTerminologyOperationCache(cacheFile);

      const secondContexts = new TerminologySourceContexts();
      const second = new TerminologyOperationCache();
      second.bindSourceContexts(secondContexts);

      secondContexts.runWith({ organizationId: 2, serverId: 10, fhirVersion: 'R4', terminologySnapshotSha256: 'deadbeef' }, () => {
        expect(second.getValidateCode('k1')).toBeUndefined();
        expect(second.getValidateCode('snap-only')).toBeUndefined();
      });

      await clearPersistentTerminologyOperationCache('[2,');
      await flushPersistentTerminologyOperationCache();

      secondContexts.runWith({ organizationId: 2, serverId: 10, fhirVersion: 'R4' }, () => {
        expect(second.getValidateCode('k1')).toBeUndefined();
      });
      secondContexts.runWith({ organizationId: 3, serverId: 10, fhirVersion: 'R4' }, () => {
        expect(second.getValidateCode('k1')).toEqual({ accepted: false, outcome: 'invalid' });
      });
    });

    it('persists TxKnowledgeLookupClient LOINC, SNOMED, and lateralizable hits across instances without persisting null misses', async () => {
      const cacheFile = await makeCacheFile();
      const config: TerminologyResolutionConfig = {
        strategy: 'server-first',
        serverUrl: 'https://tx.knowledge.test/r4',
      };

      let httpCalls = 0;
      let failNullLookup = false;
      setTerminologyHttpTransport({
        async get<T = unknown>(url: string): Promise<AxiosResponse<T>> {
          httpCalls++;
          if (failNullLookup) throw new Error('network error');
          const parsedUrl = new URL(url);
          const code = parsedUrl.searchParams.get('code') ?? '';
          const isLat = parsedUrl.pathname.endsWith('/ValueSet/$validate-code');
          const data = isLat
            ? { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: true }] }
            : { resourceType: 'Parameters', parameter: [{ name: 'display', valueString: `Display ${code}` }] };
          return { data: data as T } as AxiosResponse<T>;
        },
        async post<T = unknown>(): Promise<AxiosResponse<T>> {
          throw new Error('unexpected POST');
        },
      });

      const first = new TxKnowledgeLookupClient();
      expect(await first.lookupLoinc('8867-4', config, 'R4')).toMatchObject({ code: '8867-4', display: 'Display 8867-4' });
      expect(await first.lookupSnomed('55822004', config, 'R4')).toMatchObject({ code: '55822004', display: 'Display 55822004' });
      expect(await first.isSnomedLateralizable('55822004', config, 'R4')).toBe(true);

      failNullLookup = true;
      expect(await first.lookupLoinc('9999-9', config, 'R4')).toBeNull();
      expect(httpCalls).toBe(4);

      await flushPersistentTerminologyOperationCache();
      resetPersistentTerminologyOperationCacheConfigurationForTesting();
      configurePersistentTerminologyOperationCache(cacheFile);

      failNullLookup = false;
      const second = new TxKnowledgeLookupClient();
      expect(await second.lookupLoinc('8867-4', config, 'R4')).toMatchObject({ code: '8867-4', display: 'Display 8867-4' });
      expect(await second.lookupSnomed('55822004', config, 'R4')).toMatchObject({ code: '55822004', display: 'Display 55822004' });
      expect(await second.isSnomedLateralizable('55822004', config, 'R4')).toBe(true);
      expect(httpCalls).toBe(4);

      // The transient null miss was not persisted, so second client retries HTTP.
      expect(await second.lookupLoinc('9999-9', config, 'R4')).toMatchObject({ code: '9999-9', display: 'Display 9999-9' });
      expect(httpCalls).toBe(5);
    });
  });
});

describe("terminology-source-context", () => {
  const canonical = 'https://example.test/ValueSet/scoped';
  const system = 'https://example.test/CodeSystem/scoped';
  const version = '2026.1.0';
  const requested = `${canonical}|${version}`;
  const a: ProfileSourceContext = { organizationId: 73, serverId: 9, fhirVersion: 'R4' };
  const b: ProfileSourceContext = { organizationId: 74, serverId: 10, fhirVersion: 'R5' };
  const rows = [
    { axis: 'fhir-source', second: { ...a, fhirVersion: 'R5' as const }, explicit: false },
    { axis: 'fhir-explicit', second: { ...a, fhirVersion: 'R5' as const }, explicit: true },
    { axis: 'tenant', second: { ...a, organizationId: 74 }, explicit: false },
    { axis: 'server', second: { ...a, serverId: 10 }, explicit: false },
  ];
  function codeFor(context?: ProfileSourceContext) {
    return context?.organizationId === 73 && context?.serverId === 9 && context?.fhirVersion === 'R4' ? 'a' : 'b';
  }
  function valueSet(url = canonical, code = 'a') {
    return { resourceType: 'ValueSet' as const, url, version, status: 'active', compose: { include: [{ system, concept: [{ code }] }] } };
  }
  function installSource() {
    const calls: Array<{ url: string; resourceType: string; version?: string; context?: ProfileSourceContext }> = [];
    setProfileSource({ findCanonicalResource: async (url, resourceType, requestedVersion, context) => {
      calls.push({ url, resourceType, version: requestedVersion, context: context ? { ...context } : undefined });
      if (url.endsWith('/missing')) return null;
      return resourceType === 'ValueSet' ? valueSet(url, codeFor(context))
        : { resourceType: 'CodeSystem', url, version, status: 'active', content: 'complete', concept: [{ code: codeFor(context) }] };
    } });
    return calls;
  }
  function loader(cache = new ValueSetCache()) { return new ValueSetPackageLoader(cache, new ValueSetPackageResourceAccess([])); }
  function validator(cache = new ValueSetCache()) {
    const result = new ValueSetValidator(cache, undefined, []);
    result.setResolutionConfig({ strategy: 'local-only' });
    return result;
  }
  function gate() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
  afterEach(() => { setProfileSource({}); vi.restoreAllMocks(); });

  describe('request-owned terminology contexts', () => {
    it.each(rows)('keeps identical canonical and business version separate for $axis through warm and clear', async row => {
      const calls = installSource(); const cache = new ValueSetCache(); const loaded = loader(cache);
      for (const context of [a, row.second, a]) {
        loaded.setSourceContext(context);
        const explicit = row.explicit ? context.fhirVersion : undefined;
        const cold = loader(); cold.setSourceContext(context);
        expect(await loaded.loadValueSet(requested, explicit)).toEqual(await cold.loadValueSet(requested, explicit));
        expect(await loaded.loadValueSet(requested, explicit)).toContain(`${system}|${codeFor(context)}`);
      }
      cache.clear(); loaded.clearLookupState();
      expect(await loaded.loadValueSet(requested)).toContain(`${system}|a`);
      expect(calls.filter(call => call.resourceType === 'ValueSet').every(call => call.version === version)).toBe(true);
    });

    it.each(rows)('preserves valid, invalid, and unverified binding outcomes across $axis', async row => {
      installSource(); const checked = validator();
      for (const context of [a, row.second, a]) {
        checked.setSourceContext(context);
        const explicit = row.explicit ? context.fhirVersion : undefined;
        expect(await checked.resolveCodeBindingForBinding(codeFor(context), system, requested, 'required', explicit)).toBe('valid');
        expect(await checked.resolveCodeBindingForBinding('absent', system, requested, 'required', explicit)).toBe('invalid');
        expect(await checked.resolveCodeBindingForBinding('absent', system, `${canonical}/missing|${version}`, 'required', explicit)).toBe('unverified');
      }
    });

    it.each(['fhir', 'tenant', 'server'].flatMap(axis => [false, true].map(distinct => ({ axis, distinct }))))('retains A during overlapping $axis requests with distinct=$distinct', async row => {
      const second = row.axis === 'fhir' ? { ...a, fhirVersion: 'R5' as const }
        : row.axis === 'tenant' ? { ...a, organizationId: 74 } : { ...a, serverId: 10 };
      const entered = gate(); const resume = gate(); let first = true;
      const calls: ProfileSourceContext[] = [];
      setProfileSource({ findCanonicalResource: async (url, resourceType, _version, context) => {
        if (resourceType === 'ValueSet') {
          if (first) { first = false; entered.resolve(); await resume.promise; }
          return { ...valueSet(url), compose: { include: [{ system: row.distinct ? url.replace('/ValueSet/', '/CodeSystem/') : system }] } };
        }
        calls.push({ ...context });
        return { resourceType, url, content: 'complete', concept: [{ code: codeFor(context) }] };
      } });
      const loaded = loader(); loaded.setSourceContext(a);
      const pendingA = loaded.loadValueSet(requested, 'R4'); await entered.promise;
      loaded.setSourceContext(second);
      expect(await loaded.loadValueSet(row.distinct ? `${canonical}-b|${version}` : requested, second.fhirVersion)).toContain('b');
      resume.resolve(); expect(await pendingA).toContain('a');
      expect(calls).toContainEqual(a);
      expect(calls).toContainEqual(second);
    });

    it('pins the actual host and revision throughout an awaiting request, then uses the replacement for new work', async () => {
      const entered = gate(); const resume = gate(); let first = true;
      setProfileSource({ findCanonicalResource: async (url, resourceType) => {
        if (resourceType === 'ValueSet') {
          if (first) { first = false; entered.resolve(); await resume.promise; }
          return { ...valueSet(url), compose: { include: [{ system }] } };
        }
        return { resourceType, url, content: 'complete', concept: [{ code: 'original' }] };
      } });
      const loaded = loader(); loaded.setSourceContext(a);
      const pending = loaded.loadValueSet(requested); await entered.promise;
      setProfileSource({ findCanonicalResource: async (url, resourceType) => resourceType === 'ValueSet'
        ? valueSet(url, 'replacement') : { resourceType, url, content: 'complete', concept: [{ code: 'replacement' }] } });
      resume.resolve(); expect(await pending).toContain('original');
      expect(await loaded.loadValueSet(requested)).toContain('replacement');
    });

    it('keeps source misses separate and clears them without changing the requested business version', async () => {
      const calls = installSource(); const cache = new ValueSetCache(); const loaded = loader(cache);
      loaded.setSourceContext(a); expect(await loaded.loadCodeSystem(`${system}/missing`, '4', version)).toBeNull();
      loaded.setSourceContext(b); expect(await loaded.loadCodeSystem(system, '5', version)).toMatchObject({ concept: [{ code: 'b' }] });
      loaded.setSourceContext(a); expect(await loaded.loadCodeSystem(`${system}/missing`, '4', version)).toBeNull();
      cache.clear(); loaded.clearLookupState();
      expect(await loaded.loadCodeSystem(system, '4', version)).toMatchObject({ concept: [{ code: 'a' }] });
      expect(calls.every(call => call.version === version || call.version === undefined)).toBe(true);
    });

    it.each([false, true])('shares the scoped expansion with synchronous memberOf explicit=%s, and does not publish a plain alias', async explicit => {
      installSource(); const cache = new ValueSetCache(); const checked = validator(cache);
      for (const context of [a, b, a]) {
        checked.setSourceContext(context); await checked.prewarmValueSet(requested);
        expect(await checked.resolveCodeBindingForBinding(codeFor(context), system, requested, 'required', explicit ? context.fhirVersion : undefined)).toBe('valid');
        expect(checked.withSourceContext(context, () => createMemberOfFunction(cache).fn([{ code: codeFor(context), system }], [requested]))).toEqual([true]);
        expect(checked.withSourceContext(context, () => createMemberOfFunction(cache).fn([{ code: 'absent', system }], [requested]))).toEqual([false]);
      }
      expect(createMemberOfFunction(cache).fn([{ code: 'a', system }], [requested])).toEqual([]);
    });

    it('keeps intentionally seeded plain caches compatible outside production host scopes', () => {
      const cache = new ValueSetCache(); validator(cache);
      cache.setExpandedCodes(requested, new Set([`${system}|a`]));
      expect(createMemberOfFunction(cache).fn([{ code: 'a', system }], [requested])).toEqual([true]);
      installSource();
      expect(cache.sourceContexts.runWith(a, () => createMemberOfFunction(cache).fn([{ code: 'a', system }], [requested]))).toEqual([]);
    });

    it('preserves complete inline definitions and nested business version identity across host contexts', async () => {
      setProfileSource({ findCanonicalResource: async (url, resourceType, requestedVersion, context) => {
        if (resourceType !== 'ValueSet' || requestedVersion !== version) return null;
        return url === canonical ? { ...valueSet(), compose: { include: [{ valueSet: [`${canonical}-nested|${version}`] }] } }
          : valueSet(url, codeFor(context));
      } });
      const loaded = loader();
      for (const context of [a, b, a]) {
        loaded.setSourceContext(context);
        const inline = await loadInlineValueSet(loaded, requested, context.fhirVersion);
        expect(inline).toMatchObject({ url: canonical, version, compose: { include: [{ valueSet: ['#vs-1'] }] }, contained: [{ version, compose: { include: [{ system, concept: [{ code: codeFor(context) }] }] } }] });
      }
      expect(await loadInlineValueSet(loaded, `${canonical}|2099.0.0`, 'R4')).toBeUndefined();
    });

    it('registers external definitions by explicit runtime and FHIR family without guessing tenant identity', async () => {
      const cache = new ValueSetCache(); const checked = validator(cache);
      checked.registerExternalTerminologyResource(valueSet(canonical, 'r4'), 'R4');
      checked.registerExternalTerminologyResource(valueSet(canonical, 'r5'), 'R5');
      for (const context of [a, b, a]) {
        checked.setSourceContext(context);
        const wanted = context.fhirVersion === 'R4' ? 'r4' : 'r5';
        expect(await checked.resolveCodeBindingForBinding(wanted, system, requested, 'required', context.fhirVersion)).toBe('valid');
        expect(await checked.resolveCodeBindingForBinding('wrong', system, requested, 'required', context.fhirVersion)).toBe('invalid');
      }
      checked.registerExternalTerminologyResource(valueSet(canonical, 'replacement'), 'R4');
      expect(await checked.resolveCodeBindingForBinding('replacement', system, requested, 'required', 'R4')).toBe('valid');
      expect(await checked.resolveCodeBindingForBinding('r4', system, requested, 'required', 'R4')).toBe('invalid');
      expect(await validator().resolveCodeBindingForBinding('r4', system, requested, 'required', 'R4')).toBe('unverified');
      checked.clearCache(); expect(await checked.resolveCodeBindingForBinding('r4', system, requested, 'required', 'R4')).toBe('unverified');
    });

    it.each(['host', 'registered'] as const)('separates requested business versions named R4/R5 from unversioned FHIR cache selectors for %s', async source => {
      const cache = new ValueSetCache(); const checked = validator(cache); const loaded = new ValueSetPackageLoader(cache, new ValueSetPackageResourceAccess([]));
      if (source === 'host') setProfileSource({ findCanonicalResource: async (url, resourceType, requestedVersion) => resourceType === 'ValueSet'
        ? { ...valueSet(url, requestedVersion ?? 'latest'), version: requestedVersion ?? '2026.1.0' }
        : { resourceType, url, content: 'complete', version: requestedVersion ?? '2026.1.0', concept: [{ code: requestedVersion ?? 'latest' }] } });
      else {
        for (const business of ['R4', 'R5', '2026.1.0']) {
          const code = business === '2026.1.0' ? 'latest' : business;
          checked.registerExternalTerminologyResource({ ...valueSet(canonical, code), version: business }, 'R4');
          checked.registerExternalTerminologyResource({ resourceType: 'CodeSystem', url: system, version: business, content: 'complete', concept: [{ code }] }, 'R4');
        }
      }
      loaded.setSourceContext(a);
      for (const business of [undefined, 'R4', undefined, 'R5', 'R4', undefined]) {
        const actual = await loaded.loadValueSet(business ? `${canonical}|${business}` : canonical, 'R4');
        expect(actual).toContain(`${system}|${business ?? 'latest'}`);
        expect(actual).not.toContain(`${system}|${business ? 'latest' : 'R4'}`);
        expect((await loaded.loadCodeSystem(system, '4', business))?.concept).toEqual([{ code: business ?? 'latest' }]);
        expect(await checked.resolveCodeBindingForBinding(business ?? 'latest', system, business ? `${canonical}|${business}` : canonical, 'required', 'R4')).toBe('valid');
      }
      if (source === 'registered') expect(await loaded.loadValueSet(`${canonical}|R6`, 'R4')).toBeNull();
    });

    it('preserves canonical package pin ownership for external registration', async () => {
      const checked = validator(); checked.registerExternalTerminologyResource(valueSet(), 'R4');
      expect(await checked.resolveCodeBindingForBinding('a', system, requested, 'required', 'R4')).toBe('valid');
      const result = await withPinnedCanonicalSource({ canonical, version, packageDirName: 'other#1.0.0' },
        () => checked.resolveCodeBindingForBinding('a', system, requested, 'required', 'R4'));
      expect(result).toBe('unverified');
    });

    it.each(['single', 'batch'] as const)('keeps actual RecordsValidator %s entry points scoped through warm context changes', async method => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'records-source-entry-'));
      const profileUrl = 'https://example.test/StructureDefinition/scoped-valueset';
      const profile = { resourceType: 'StructureDefinition', url: profileUrl, name: 'ScopedValueSet', status: 'active', kind: 'resource', type: 'ValueSet', abstract: false, derivation: 'constraint',
        snapshot: { element: [{ id: 'ValueSet', path: 'ValueSet', min: 0, max: '1' }, { id: 'ValueSet.status', path: 'ValueSet.status', min: 1, max: '1', type: [{ code: 'code' }], binding: { strength: 'required', valueSet: requested } }] } } as StructureDefinition;
      installSource();
      setProfileSource({ findByUrl: async () => profile, resolveProfile: async () => profile,
        findCanonicalResource: async (url, resourceType, _version, context) => resourceType === 'ValueSet' ? valueSet(url, codeFor(context)) : null });
      const engine = new RecordsValidator({ packageCachePath: directory, bundledProfilesPath: null, autoDownload: false, prewarmProfileSource: false, terminologyPackageDirectories: [] });
      engine.configureTerminologyResolution({ strategy: 'local-only' });
      const settings = { aspects: { structural: { enabled: false }, profile: { enabled: false }, terminology: { enabled: true }, reference: { enabled: false }, metadata: { enabled: false }, custom_rule: { enabled: false } } };
      try {
        for (const context of [a, b, a]) {
          for (const status of [codeFor(context), 'absent']) {
            const resource = { resourceType: 'ValueSet', status };
            const issues = method === 'single'
              ? await engine.validate(resource, profileUrl, context.fhirVersion, settings as never, undefined, undefined, context.organizationId, context.serverId)
              : [...(await engine.validateBatch([resource], { ...context, profileUrl, aspects: ['terminology'], settings: settings as never })).values()].flatMap(result => Array.isArray(result) ? result : result.aspects.flatMap(aspect => aspect.issues));
            expect(issues.some(issue => issue.code === 'terminology-binding-required-code')).toBe(status === 'absent');
            expect(issues.some(issue => issue.code?.includes('unverified'))).toBe(false);
          }
        }
      } finally { await fs.rm(directory, { recursive: true, force: true }); }
    });
    it.each(['single', 'batch'] as const)('keeps the actual %s entry snapshot while another request completes', async method => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'records-source-overlap-'));
      const profileUrl = 'https://example.test/StructureDefinition/scoped-overlap';
      const profile = { resourceType: 'StructureDefinition', url: profileUrl, name: 'ScopedOverlap', status: 'active', kind: 'resource', type: 'ValueSet', abstract: false, derivation: 'constraint',
        snapshot: { element: [{ id: 'ValueSet', path: 'ValueSet', min: 0, max: '1' }, { id: 'ValueSet.status', path: 'ValueSet.status', min: 1, max: '1', type: [{ code: 'code' }], binding: { strength: 'required', valueSet: requested } }] } } as StructureDefinition;
      const entered = gate(); const resume = gate(); let first = true;
      const calls: ProfileSourceContext[] = [];
      setProfileSource({ findByUrl: async () => profile, resolveProfile: async () => profile,
        findCanonicalResource: async (url, resourceType, _version, context) => {
          if (resourceType === 'ValueSet') {
            if (first) { first = false; entered.resolve(); await resume.promise; }
            return { ...valueSet(url), compose: { include: [{ system }] } };
          }
          calls.push({ ...context });
          return { resourceType, url, content: 'complete', concept: [{ code: codeFor(context) }] };
        } });
      const engine = new RecordsValidator({ packageCachePath: directory, bundledProfilesPath: null, autoDownload: false, prewarmProfileSource: false, terminologyPackageDirectories: [] });
      const settings = { aspects: { structural: { enabled: false }, profile: { enabled: false }, terminology: { enabled: true }, reference: { enabled: false }, metadata: { enabled: false }, custom_rule: { enabled: false } } };
      const run = async (context: ProfileSourceContext) => {
        const resource = { resourceType: 'ValueSet', status: codeFor(context) };
        return method === 'single'
          ? engine.validate(resource, profileUrl, context.fhirVersion, settings as never, undefined, undefined, context.organizationId, context.serverId)
          : [...(await engine.validateBatch([resource], { ...context, profileUrl, aspects: ['terminology'], settings: settings as never })).values()].flatMap(result => Array.isArray(result) ? result : result.aspects.flatMap(aspect => aspect.issues));
      };
      try {
        const pending = run(a); await entered.promise;
        expect((await run(b)).some(issue => issue.code?.startsWith('terminology-binding-required'))).toBe(false);
        resume.resolve();
        expect((await pending).some(issue => issue.code?.startsWith('terminology-binding-required'))).toBe(false);
        expect(calls).toContainEqual(a); expect(calls).toContainEqual(b);
      } finally { resume.resolve(); await fs.rm(directory, { recursive: true, force: true }); }
    });

    it('checks a pinned R4 Device display using the actual ValueSet publication when the public FHIR argument is absent', async () => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'records-source-display-'));
      const fixtures = path.join(import.meta.dirname, 'fixtures/fhir-publication-context');
      try {
        for (const release of ['r4', 'r5']) {
          const dest = path.join(directory, `hl7.fhir.${release}.core#${release === 'r4' ? '4.0.1' : '5.0.0'}`, 'package');
          await fs.mkdir(dest, { recursive: true });
          for (const kind of ['manifest', 'codesystem', 'valueset']) {
            await fs.copyFile(path.join(fixtures, `device-${release}-${kind}.json`), path.join(dest,
              kind === 'manifest' ? 'package.json' : `${kind === 'codesystem' ? 'CodeSystem' : 'ValueSet'}-device-nametype.json`));
          }
        }
        const checked = new ValueSetValidator(new ValueSetCache(), undefined, [directory]);
        checked.setResolutionConfig({ strategy: 'local-only' });
        const issues = await checked.validateBinding({ code: 'model-name', system: 'http://hl7.org/fhir/device-nametype', display: 'incorrect' },
          { strength: 'required', valueSet: 'http://hl7.org/fhir/ValueSet/device-nametype|4.0.1' }, 'Device.deviceName.type');
        expect(issues).toContainEqual(expect.objectContaining({ code: 'terminology-display-mismatch', severity: 'error' }));
      } finally { await fs.rm(directory, { recursive: true, force: true }); }
    });

    it('runs queued remote work under its submitting request and canonical pin instead of the releasing request', async () => {
      const cache = new ValueSetCache(); const broker = new TerminologyRequestBroker();
      const entered = gate(); const resume = gate();
      const first = cache.sourceContexts.runWith(a, () => withPinnedCanonicalSource({ canonical, version, packageDirName: 'a#1.0.0' },
        () => broker.run('same-endpoint', 'valueset-expand', 1, async () => { entered.resolve(); await resume.promise; return cache.sourceContexts.context(); })));
      await entered.promise;
      const second = cache.sourceContexts.runWith(b, () => withPinnedCanonicalSource({ canonical, version, packageDirName: 'b#1.0.0' },
        () => broker.run('same-endpoint', 'valueset-expand', 1, async () => ({ context: cache.sourceContexts.context(), pin: canonicalPinCacheKey('') }))));
      expect(broker.getStats('same-endpoint')).toMatchObject({ queued: 1 });
      resume.resolve(); expect(await first).toEqual(a);
      expect(await second).toEqual({ context: b, pin: JSON.stringify([canonical, version, 'b#1.0.0', '']) });
    });

    it('retains the original host for CodeSystem availability after a delayed canonical lookup', async () => {
      const entered = gate(); const resume = gate(); let first = true;
      let originalCalls = 0, replacementCalls = 0;
      setProfileSource({ findCanonicalResource: async () => {
        if (first) { first = false; entered.resolve(); await resume.promise; }
        return null;
      }, hasCodeSystem: async () => { originalCalls++; return false; } });
      const pending = validateCodeSystemReference({ system, code: 'a' }, 'ValueSet.useContext.value.coding', 0, false, 'not-found', 'R4', a);
      await entered.promise;
      setProfileSource({ hasCodeSystem: async () => { replacementCalls++; return true; } });
      resume.resolve(); await pending;
      expect(originalCalls).toBe(1); expect(replacementCalls).toBe(0);
    });

    it('isolates real remote-operation singleflight and positive/negative result caches by submitting context', async () => {
      const cache = new ValueSetCache(); const entered = gate(); const resume = gate();
      const seen: Array<ProfileSourceContext | undefined> = [];
      const get = vi.spyOn(getTerminologyHttpTransport(), 'get').mockImplementation(async () => {
        const context = cache.sourceContexts.context(); seen.push(context ? { ...context } : undefined);
        if (seen.length === 1) { entered.resolve(); await resume.promise; }
        return { data: { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: context?.organizationId === 73 }] } } as never;
      });
      const client = new TerminologyApiClient({ serverUrl: 'https://tx.example.test', strategy: 'server-first' }, cache);
      const first = cache.sourceContexts.runWith(a, () => client.validateCodeInCodeSystem('same', system));
      await entered.promise;
      const second = cache.sourceContexts.runWith(b, () => client.validateCodeInCodeSystem('same', system));
      try {
        await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2), { timeout: 200 });
        expect(await second).toMatchObject({ valid: false });
        resume.resolve(); expect(await first).toMatchObject({ valid: true });
        expect(seen).toEqual([a, b]);
        expect(await cache.sourceContexts.runWith(a, () => client.validateCodeInCodeSystem('same', system))).toMatchObject({ valid: true });
        expect(await cache.sourceContexts.runWith(b, () => client.validateCodeInCodeSystem('same', system))).toMatchObject({ valid: false });
        expect(get).toHaveBeenCalledTimes(2);
      } finally { resume.resolve(); await Promise.allSettled([first, second]); }
    });

  });
});

describe("terminology-transport-authority", () => {
  const get = vi.fn();

  const system = 'http://snomed.info/sct';
  const code = '53741008';
  const version = `${system}/900000000000207008/version/20260701`;
  const valueSet = 'https://example.org/ValueSet/synthetic';
  const positive = { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: true }] };
  const outcome = (issue: unknown[]) => ({ resourceType: 'OperationOutcome', issue });
  const client = () => new TerminologyApiClient({ strategy: 'server-first', serverUrl: 'https://synthetic.example/fhir' });
  const broken = [
    ['HTML proxy error', '<html>Not found</html>'],
    ['no response body', null],
    ['empty outcome', outcome([])],
    ['malformed issue', outcome([null])],
    ['missing issue code', outcome([{ severity: 'error', diagnostics: 'Unknown code' }])],
    ['operation failure', outcome([{ severity: 'error', code: 'exception', diagnostics: 'Index unavailable' }])],
    ['request error', outcome([{ severity: 'error', code: 'invalid', diagnostics: 'Malformed request' }])],
    ['information only', outcome([{ severity: 'information', code: 'code-invalid' }])],
    ['modified outcome', { ...outcome([{ severity: 'error', code: 'code-invalid' }]),
      implicitRules: 'https://example.org/unknown' }],
    ['modified issue', outcome([{ severity: 'error', code: 'code-invalid',
      modifierExtension: [{ url: 'https://example.org/unknown' }] }])],
    ['malformed sibling', outcome([{ severity: 'error', code: 'code-invalid' }, null])],
    ['untyped display claim', outcome([{ severity: 'error', code: 'invalid-display' }])],
    ['conflicting issue codes', outcome([{ severity: 'error', code: 'invalid', details: { coding: [
      { system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'invalid-display' },
      { system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'code-comment' },
    ] } }])],
  ] as const;

  describe('terminology transport responses cannot invent code authority', () => {
    beforeEach(() => {
      get.mockReset();
      setTerminologyHttpTransport({ get, post: vi.fn() } as unknown as TerminologyHttpTransport);
    });
    afterEach(() => {
      setTerminologyHttpTransport(undefined);
    });

    describe.each([400, 404, 422])('HTTP %s', status => {
      it.each(broken)('reports %s as a retryable execution failure in both operations', async (_name, body) => {
        const error = { isAxiosError: true, response: { status, data: body } };
        const api = client();
        get.mockRejectedValueOnce(error).mockResolvedValueOnce({ data: positive })
          .mockRejectedValueOnce(error).mockResolvedValueOnce({ data: positive });
        const cs = await api.validateCodeInCodeSystem(code, system, undefined, undefined, version);
        expect(cs).toMatchObject({ valid: false, reason: 'server-failure' });
        expect(buildCodeSystemResultIssues({ code, system, version }, cs, 'Observation.code.coding', 0, true))
          .toEqual([expect.objectContaining({ code: 'terminology-server-failure', severity: 'warning',
            details: expect.objectContaining({ validationComplete: false, checkOutcome: 'execution-failure' }),
          })]);
        expect(await api.validateCodeInCodeSystem(code, system, undefined, undefined, version))
          .toMatchObject({ valid: true });
        expect(await api.validateCodeAttempt(code, system, valueSet, 'required', undefined, version))
          .toMatchObject({ accepted: false, outcome: 'unverified', reason: 'server-failure' });
        expect(api.isValueSetNotResolvable(valueSet, undefined, system, version)).toBe(false);
        expect(await api.validateCodeAttempt(code, system, valueSet, 'required', undefined, version))
          .toMatchObject({ accepted: true, outcome: 'valid' });
        expect(get).toHaveBeenCalledTimes(4);
      });

      it('preserves a typed code rejection and an explicit missing definition separately', async () => {
        get.mockRejectedValue({ isAxiosError: true, response: { status,
          data: outcome([{ severity: 'error', code: 'code-invalid', diagnostics: 'Code rejected in requested edition' }]),
        } });
        const api = client();
        expect(await api.validateCodeInCodeSystem(code, system, undefined, undefined, version))
          .toMatchObject({ valid: false, reason: 'code-unknown' });
        expect(await api.validateCodeAttempt(code, system, valueSet, 'required', undefined, version))
          .toMatchObject({ accepted: false, outcome: 'invalid' });
        get.mockRejectedValue({ isAxiosError: true, response: { status,
          data: outcome([{ severity: 'error', code: 'not-found', diagnostics: 'CodeSystem could not be found' }]),
        } });
        const unavailable = client();
        expect(await unavailable.validateCodeInCodeSystem(code, system, undefined, undefined, version))
          .toMatchObject({ valid: false, reason: 'system-unresolvable' });
        expect(await unavailable.validateCodeAttempt(code, system, valueSet, 'required', undefined, version))
          .toMatchObject({ outcome: 'unverified', reason: 'value-set-not-found' });
        expect(unavailable.isValueSetNotResolvable(valueSet, undefined, system, version)).toBe(true);
      });
    });

    it('does not trip the circuit breaker on repeated Blaze HTTP 400 missing ValueSet and CodeSystem outcomes', async () => {
      const api = client();
      const blazeMissingVs = {
        isAxiosError: true,
        response: {
          status: 400,
          data: outcome([{
            severity: 'error',
            code: 'not-found',
            details: {
              coding: [{ system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'not-found' }],
              text: 'A definition for the value Set `https://www.medizininformatik-initiative.de/fhir/core/modul-diagnose/ValueSet/diagnoses-icd-10-gm` could not be found.',
            },
          }]),
        },
      };
      const blazeMissingCs = {
        isAxiosError: true,
        response: {
          status: 400,
          data: outcome([{
            severity: 'error',
            code: 'not-found',
            diagnostics: 'The code system `http://snomed.info/sct` was not found.',
          }]),
        },
      };

      get.mockRejectedValue(blazeMissingVs);
      for (const i of [1, 2, 3, 4]) {
        const attempt = await api.validateCodeAttempt('I10', 'http://fhir.de/CodeSystem/bfarm/icd-10-gm', `https://example.org/vs/${i}`, 'required');
        expect(attempt).toMatchObject({ accepted: true, outcome: 'unverified', reason: 'value-set-not-found' });
        expect(api.isValueSetNotResolvable(`https://example.org/vs/${i}`, undefined, 'http://fhir.de/CodeSystem/bfarm/icd-10-gm')).toBe(true);
      }
      // Cached not-resolvable hit does not issue another HTTP request
      expect(await api.validateCodeAttempt('I11', 'http://fhir.de/CodeSystem/bfarm/icd-10-gm', 'https://example.org/vs/1', 'required'))
        .toMatchObject({ accepted: true, outcome: 'unverified', reason: 'value-set-not-found' });
      expect(get).toHaveBeenCalledTimes(4);

      get.mockReset();
      get.mockRejectedValue(blazeMissingCs);
      for (const c of ['404684003', '53741008', '386661006', '22298006']) {
        const cs = await api.validateCodeInCodeSystem(c, system);
        expect(cs).toMatchObject({ valid: false, reason: 'system-unresolvable' });
      }
      // Circuit stays closed so a known CodeSystem still validates via the server
      get.mockResolvedValueOnce({ data: positive });
      expect(await api.validateCodeInCodeSystem('718-7', 'http://loinc.org'))
        .toMatchObject({ valid: true });
    });

    it('does not cache an ambiguous HTTP 200 or misdiagnose a missing definition', async () => {
      const ambiguous = { resourceType: 'Parameters', parameter: [
        { name: 'result', valueBoolean: true }, { name: 'result', valueBoolean: false },
      ] };
      get.mockResolvedValueOnce({ data: ambiguous }).mockResolvedValueOnce({ data: positive })
        .mockResolvedValueOnce({ data: ambiguous }).mockResolvedValueOnce({ data: positive });
      const api = client();
      expect(await api.validateCodeInCodeSystem(code, system, undefined, undefined, version))
        .toMatchObject({ valid: false, reason: 'server-failure' });
      expect(await api.validateCodeInCodeSystem(code, system, undefined, undefined, version))
        .toMatchObject({ valid: true });
      expect(await api.validateCodeAttempt(code, system, valueSet, 'required', undefined, version))
        .toMatchObject({ outcome: 'unverified', reason: 'server-failure' });
      expect(await api.validateCodeAttempt(code, system, valueSet, 'required', undefined, version))
        .toMatchObject({ outcome: 'valid' });
      expect(get).toHaveBeenCalledTimes(4);
    });

    it('clamps Retry-After headers and falls back to bounded exponential jittered backoff on HTTP 429', async () => {
      expect(parseRetryAfterMs('1', 10_000)).toBe(1_000);
      expect(parseRetryAfterMs('0.3', 10_000)).toBe(300);
      expect(parseRetryAfterMs('60', 10_000)).toBe(5_000);
      expect(parseRetryAfterMs(new Date(11_000).toUTCString(), 9_800)).toBe(1_200);
      expect(parseRetryAfterMs(new Date(30_000).toUTCString(), 10_000)).toBe(5_000);
      expect(parseRetryAfterMs('invalid-header', 10_000)).toBeUndefined();

      const jitter0 = computeRateLimitBackoffMs(
        { isAxiosError: true, response: { status: 429, headers: {} } },
        0,
        { random: () => 0.5 },
      );
      expect(jitter0).toBeGreaterThanOrEqual(300);
      expect(jitter0).toBeLessThan(500);

      const jitter1 = computeRateLimitBackoffMs(
        { isAxiosError: true, response: { status: 429, headers: {} } },
        1,
        { random: () => 0.5 },
      );
      expect(jitter1).toBeGreaterThanOrEqual(800);
      expect(jitter1).toBeLessThan(1_100);

      const jitter2 = computeRateLimitBackoffMs(
        { isAxiosError: true, response: { status: 429, headers: {} } },
        2,
        { random: () => 0.5 },
      );
      expect(jitter2).toBeGreaterThanOrEqual(1_600);
      expect(jitter2).toBeLessThan(2_000);

      const sleeps: number[] = [];
      let calls = 0;
      const recovered = await executeWithRateLimitRetry(
        async () => {
          calls++;
          if (calls < 4) {
            throw { isAxiosError: true, response: { status: 429, headers: { 'Retry-After': '10' } } };
          }
          return 'ok';
        },
        { sleep: async ms => { sleeps.push(ms); } },
      );
      expect(recovered.response).toBe('ok');
      expect(calls).toBe(4);
      expect(sleeps).toEqual([5_000, 5_000, 5_000]);
    });

    it('retries HTTP 429 bursts without tripping the outage circuit breaker, even when retries exhaust', async () => {
      const rateLimited = {
        isAxiosError: true,
        response: { status: 429, headers: { 'retry-after': '0' } },
      };
      const api = client();

      // 4 consecutive operations each hit HTTP 429 three times then succeed on the 3rd retry -> 0 server-failure, circuit stays closed
      for (const i of [1, 2, 3, 4]) {
        get.mockRejectedValueOnce(rateLimited)
          .mockRejectedValueOnce(rateLimited)
          .mockRejectedValueOnce(rateLimited)
          .mockResolvedValueOnce({ data: positive });
        const vsAttempt = await api.validateCodeAttempt(`C${i}`, system, `${valueSet}/${i}`, 'required');
        expect(vsAttempt).toMatchObject({ accepted: true, outcome: 'valid' });
      }

      for (const c of ['A1', 'A2', 'A3', 'A4']) {
        get.mockRejectedValueOnce(rateLimited)
          .mockResolvedValueOnce({ data: positive });
        const csAttempt = await api.validateCodeInCodeSystem(c, system);
        expect(csAttempt).toMatchObject({ valid: true });
      }

      // $expand and $subsumes also recover from HTTP 429 without tripping their circuits
      get.mockRejectedValueOnce(rateLimited).mockResolvedValueOnce({
        data: { resourceType: 'ValueSet', expansion: { contains: [{ system, code: '53741008' }] } },
      });
      expect(await api.expandValueSet('https://example.org/ValueSet/expand-429')).toEqual(
        new Set(['53741008', `${system}|53741008`]),
      );

      get.mockRejectedValueOnce(rateLimited).mockResolvedValueOnce({
        data: { resourceType: 'Parameters', parameter: [{ name: 'outcome', valueCode: 'subsumes' }] },
      });
      expect(await api.subsumes(system, '404684003', '53741008')).toBe('subsumes');

      // Exhausted 429s (initial + 3 retries = 4 HTTP calls per logical check) return server-failure
      // WITHOUT opening the outage circuit breaker across all 4 operations.
      get.mockReset();
      get.mockRejectedValue(rateLimited);
      for (const c of ['F1', 'F2', 'F3']) {
        const failed = await api.validateCodeInCodeSystem(c, system);
        expect(failed).toMatchObject({ valid: false, reason: 'server-failure' });
      }
      expect(get).toHaveBeenCalledTimes(12);
      // Once rate limiting clears, the next check still hits the server (circuit remained closed)
      get.mockResolvedValueOnce({ data: positive });
      expect(await api.validateCodeInCodeSystem('F4', system)).toMatchObject({ valid: true });
      expect(get).toHaveBeenCalledTimes(13);

      get.mockReset();
      get.mockRejectedValue(rateLimited);
      for (const i of [1, 2, 3]) {
        const failed = await api.validateCodeAttempt(`V${i}`, system, `${valueSet}/exhaust/${i}`, 'required');
        expect(failed).toMatchObject({ accepted: false, outcome: 'unverified', reason: 'server-failure' });
      }
      get.mockResolvedValueOnce({ data: positive });
      expect(await api.validateCodeAttempt('V4', system, `${valueSet}/exhaust/4`, 'required'))
        .toMatchObject({ accepted: true, outcome: 'valid' });
    });

    it('recovers a concurrent 429 burst with shared per-server cooldown without opening the breaker', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-28T10:00:00.000Z'));
      try {
        const api = new TerminologyApiClient({
          strategy: 'server-first',
          serverUrl: 'https://burst-429.example/fhir',
          serverDelegation: { maxConcurrentRequests: 4 },
        });
        const requestTimes: number[] = [];
        let callCount = 0;
        get.mockImplementation(async () => {
          requestTimes.push(Date.now());
          callCount++;
          if (callCount <= 4) {
            throw { isAxiosError: true, response: { status: 429, headers: { 'retry-after': '0.5' } } };
          }
          return { data: positive };
        });

        const burstPromise = Promise.all(
          ['B1', 'B2', 'B3', 'B4', 'B5', 'B6'].map(c =>
            api.validateCodeAttempt(c, system, `${valueSet}/burst`, 'required'),
          ),
        );

        await vi.advanceTimersByTimeAsync(0);
        // Initial 4 slots fire immediately; queued B5/B6 are paused by the shared 500ms cooldown
        expect(callCount).toBe(4);
        await vi.advanceTimersByTimeAsync(499);
        expect(callCount).toBe(4);

        await vi.advanceTimersByTimeAsync(1);
        const results = await burstPromise;
        expect(results).toHaveLength(6);
        expect(results.every(r => r.accepted && r.outcome === 'valid')).toBe(true);
        expect(requestTimes[4]! - requestTimes[0]!).toBeGreaterThanOrEqual(500);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not open the circuit breaker on slow HTTP 200 responses, while genuine 5xx outages still trip it', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-28T10:00:00.000Z'));
      try {
        const api = new TerminologyApiClient({
          strategy: 'server-first',
          serverUrl: 'https://slow-and-5xx.example/fhir',
          serverDelegation: { slowResponseThresholdMs: 100 },
        });
        get.mockImplementation(async () => {
          await vi.advanceTimersByTimeAsync(250);
          return { data: positive };
        });

        for (const c of ['S1', 'S2', 'S3', 'S4']) {
          expect(await api.validateCodeAttempt(c, system, `${valueSet}/slow`, 'required'))
            .toMatchObject({ accepted: true, outcome: 'valid' });
        }
        expect(get).toHaveBeenCalledTimes(4);

        // Genuine HTTP 503 outage still trips the breaker after 3 failures
        get.mockReset();
        get.mockRejectedValue({ isAxiosError: true, response: { status: 503 } });
        for (const c of ['E1', 'E2', 'E3']) {
          expect(await api.validateCodeAttempt(c, system, `${valueSet}/outage`, 'required'))
            .toMatchObject({ accepted: false, outcome: 'unverified', reason: 'server-failure' });
        }
        expect(get).toHaveBeenCalledTimes(3);
        expect(await api.validateCodeAttempt('E4', system, `${valueSet}/outage`, 'required'))
          .toMatchObject({ accepted: false, outcome: 'unverified', reason: 'circuit-open' });
        expect(get).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
