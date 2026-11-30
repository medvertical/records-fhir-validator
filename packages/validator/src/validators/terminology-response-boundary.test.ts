import { describe, expect, it } from 'vitest';
import {
  extractSubsumptionOutcome,
  operationOutcomeCannotResolveBinding,
  validateCodeSucceeded,
  valueSetValidationOutcome,
} from './terminology-parameters';
import {
  extractTerminologyIssues,
  mapOperationOutcomeIssues,
} from './terminology-api-outcome';
import {
  operationOutcomeToCodeSystemResult,
  parseCodeSystemValidationParameters,
} from './terminology-code-system-result';

describe('terminology response boundaries', () => {
  it('preserves the unavailable SNOMED version instead of replacing it with a generic error', () => {
    const message = "A definition for CodeSystem 'http://snomed.info/sct' version 'http://snomed.info/sct/900000000000207008/version/20260701' could not be found, so the code cannot be validated.";
    const issue = { severity: 'error', code: 'not-found', details: { text: `${message} Valid versions: older-edition` } };
    const parameters = { resourceType: 'Parameters', parameter: [
      { name: 'result', valueBoolean: false },
      { name: 'message', valueString: `${message} Valid versions: older-edition` },
      { name: 'issues', resource: { resourceType: 'OperationOutcome', issue: [issue] } },
    ] };
    expect(parseCodeSystemValidationParameters(parameters, '53741008', 'http://snomed.info/sct'))
      .toMatchObject({ valid: false, reason: 'system-unresolvable', message: `${message} Valid versions: older-edition` });
    expect(operationOutcomeToCodeSystemResult({ resourceType: 'OperationOutcome', issue: [issue] }, '53741008', 'http://snomed.info/sct'))
      .toMatchObject({ valid: false, reason: 'system-unresolvable', message: `${message} Valid versions: older-edition` });
    expect(parseCodeSystemValidationParameters({ ...parameters, parameter: parameters.parameter.filter(entry => entry.name !== 'message') }, '53741008', 'http://snomed.info/sct').message)
      .toBe(`${message} Valid versions: older-edition`);
  });

  it('treats unsupported CodeSystem wording as missing terminology coverage', () => {
    const message = 'The terminology server does not support this code system';
    expect(parseCodeSystemValidationParameters({ resourceType: 'Parameters', parameter: [
      { name: 'result', valueBoolean: false }, { name: 'message', valueString: message },
    ] }, 'code', 'http://example.org/system')).toMatchObject({ reason: 'system-unresolvable' });
    expect(operationOutcomeToCodeSystemResult({ resourceType: 'OperationOutcome', issue: [
      { code: 'exception', diagnostics: message },
    ] }, 'code', 'http://example.org/system')).toMatchObject({ reason: 'system-unresolvable' });
  });

  it.each([
    null,
    { resourceType: 'Parameters', parameter: [] },
    { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: 'false' }] },
    { resourceType: 'OperationOutcome', issue: [{ code: 'not-found' }] },
    { resourceType: 'Parameters', parameter: [
      { name: 'result', valueBoolean: false },
      { name: 'issues', resource: { resourceType: 'OperationOutcome', issue: [
        { code: 'not-found', details: { text: "A definition for the value Set '#nested-0' could not be found" } },
      ] } },
    ] },
    { resourceType: 'Parameters', parameter: [
      { name: 'result', valueBoolean: false },
      { name: 'message', valueString: 'ValueSet could not be resolved by this terminology server' },
    ] },
  ])('leaves incomplete ValueSet responses unverified: %j', response => {
    expect(valueSetValidationOutcome(response)).toBe('unverified');
  });

  it('preserves a definitive non-membership result', () => {
    expect(valueSetValidationOutcome({ resourceType: 'Parameters', parameter: [
      { name: 'result', valueBoolean: false },
      { name: 'issues', resource: { resourceType: 'OperationOutcome', issue: [
        { code: 'code-invalid', details: { text: "The provided code was not found in the value set 'https://example.org/vs'" } },
      ] } },
    ] })).toBe('invalid');

    // Blaze inferSystem=true non-membership includes issue.code="not-found" with tx-issue-type="cannot-infer"
    expect(valueSetValidationOutcome({ resourceType: 'Parameters', parameter: [
      { name: 'result', valueBoolean: false },
      { name: 'message', valueString: 'The provided code `NOT_A_UNIT` was not found in the value set `http://example.org/ValueSet/ucum-only|1.0.0`.' },
      { name: 'issues', resource: { resourceType: 'OperationOutcome', issue: [
        {
          severity: 'error',
          code: 'code-invalid',
          details: {
            coding: [{ system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'not-in-vs' }],
            text: 'The provided code `NOT_A_UNIT` was not found in the value set `http://example.org/ValueSet/ucum-only|1.0.0`.',
          },
        },
        {
          severity: 'error',
          code: 'not-found',
          details: {
            coding: [{ system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'cannot-infer' }],
            text: 'The provided code `NOT_A_UNIT` is not known to belong to the inferred code system `http://unitsofmeasure.org`.',
          },
        },
      ] } },
    ] })).toBe('invalid');
  });

  it.each([
    {
      resourceType: 'OperationOutcome',
      issue: [{
        severity: 'error',
        code: 'not-found',
        details: {
          coding: [{ system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'not-found' }],
          text: 'A definition for the value Set `https://www.medizininformatik-initiative.de/fhir/core/modul-diagnose/ValueSet/diagnoses-icd-10-gm` could not be found.',
        },
      }],
    },
    {
      resourceType: 'OperationOutcome',
      issue: [{
        severity: 'error',
        code: 'not-found',
        diagnostics: 'The code system `http://snomed.info/sct` was not found.',
      }],
    },
    {
      resourceType: 'OperationOutcome',
      issue: [{
        severity: 'error',
        code: 'not-found',
        diagnostics: 'The code system `http://fhir.de/CodeSystem/bfarm/icd-10-gm|2099` was not found.',
      }],
    },
    {
      resourceType: 'OperationOutcome',
      issue: [{
        severity: 'error',
        code: 'exception',
        diagnostics: 'Error while expanding the value set `https://www.medizininformatik-initiative.de/fhir/core/modul-diagnose/ValueSet/diagnoses-sct`. The code system `http://snomed.info/sct|http://snomed.info/sct/900000000000207008/version/20250701` was not found.',
      }],
    },
  ])('matches Blaze missing-ValueSet and missing-CodeSystem OperationOutcomes: %j', outcome => {
    expect(operationOutcomeCannotResolveBinding(outcome)).toBe(true);
  });

  it('does not accept malformed Parameters as successful validation', () => {
    expect(validateCodeSucceeded(null)).toBe(false);
    expect(validateCodeSucceeded({ resourceType: 'Parameters', parameter: [null] })).toBe(false);

    expect(parseCodeSystemValidationParameters(
      { resourceType: 'Patient', parameter: [] },
      'code',
      'http://example.com/system',
    )).toMatchObject({
      valid: false,
      reason: 'server-failure',
    });
  });

  it.each([
    [{ resourceType: 'Parameters', parameter: [] }, 'server-failure'],
    [{ resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: 'false' }] }, 'server-failure'],
    [{ resourceType: 'Parameters', parameter: [
      { name: 'result', valueBoolean: false },
      { name: 'issues', resource: { resourceType: 'OperationOutcome', issue: [{ code: 'not-found' }] } },
    ] }, 'system-unresolvable'],
  ])('does not turn an incomplete CodeSystem response into an invalid code: %j', (response, reason) => {
    expect(parseCodeSystemValidationParameters(response, 'code', 'http://example.com/system'))
      .toMatchObject({ valid: false, reason });
  });

  it('keeps the server\'s account of a CodeSystem release it does not hold', () => {
    const message = "A definition for CodeSystem 'http://snomed.info/sct' version "
      + "'http://snomed.info/sct/900000000000207008/version/20230731' could not be found, so the code cannot be validated. "
      + 'Valid versions: http://snomed.info/sct/900000000000207008/version/20250201';
    expect(parseCodeSystemValidationParameters({ resourceType: 'Parameters', parameter: [
      { name: 'result', valueBoolean: false },
      { name: 'message', valueString: message },
      { name: 'issues', resource: { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'not-found' }] } },
    ] }, '38266002', 'http://snomed.info/sct')).toEqual({
      valid: false,
      reason: 'system-unresolvable',
      message,
      issues: [{ severity: 'error', code: 'not-found', message: 'Terminology server reported a code issue' }],
    });
  });

  it('distinguishes an unknown CodeSystem from a rejected code', () => {
    expect(operationOutcomeToCodeSystemResult({ resourceType: 'OperationOutcome',
      issue: [{ code: 'not-found' }] }, 'code', 'http://example.com/system'))
      .toMatchObject({ reason: 'system-unresolvable' });
    expect(parseCodeSystemValidationParameters({ resourceType: 'Parameters',
      parameter: [{ name: 'result', valueBoolean: false }] }, 'code', 'http://example.com/system'))
      .toMatchObject({ valid: false, reason: 'code-unknown' });
  });

  it('accepts only declared FHIR subsumption outcomes', () => {
    const response = (valueCode: unknown) => ({
      resourceType: 'Parameters',
      parameter: [{ name: 'outcome', valueCode }],
    });

    expect(extractSubsumptionOutcome(response('subsumes'))).toBe('subsumes');
    expect(extractSubsumptionOutcome(response('invented-outcome'))).toBeUndefined();
    expect(extractSubsumptionOutcome(response(42))).toBeUndefined();
  });

  it('reads cannot-resolve evidence only from structured string fields', () => {
    expect(operationOutcomeCannotResolveBinding({
      resourceType: 'OperationOutcome',
      issue: [{ details: { text: 'Unable to resolve the requested ValueSet' } }],
    })).toBe(true);
    expect(operationOutcomeCannotResolveBinding({
      resourceType: 'OperationOutcome',
      issue: [{ details: { text: { message: 'Unable to resolve' } } }],
    })).toBe(false);
  });

  it('normalizes malformed issue fields without leaking non-strings', () => {
    const outcome = {
      resourceType: 'OperationOutcome',
      issue: [{
        severity: 'fatal',
        code: 42,
        diagnostics: { text: 'not a string' },
        expression: ['Patient.code', 7],
      }],
    };

    expect(mapOperationOutcomeIssues(outcome)).toEqual([{
      severity: 'error',
      code: 'terminology-issue',
      message: 'Terminology server reported a code issue',
      expression: ['Patient.code'],
    }]);
    expect(operationOutcomeToCodeSystemResult(
      outcome,
      'code',
      'http://example.com/system',
    ).message).toBe('Terminology server reported a code issue');
  });

  it('extracts nested OperationOutcome issues only from Parameters entries', () => {
    expect(extractTerminologyIssues({
      resourceType: 'Parameters',
      parameter: [{
        name: 'issues',
        resource: {
          resourceType: 'OperationOutcome',
          issue: [{ severity: 'warning', diagnostics: 'Check display' }],
        },
      }],
    })).toEqual([expect.objectContaining({
      severity: 'warning',
      message: 'Check display',
    })]);
  });
});
