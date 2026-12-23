import { beforeEach, describe, expect, it } from 'vitest';
import { applyFixPatch } from '../fix-applier';
import { createBindingViolation, createConstraintViolation, createReferenceTypeMismatch, createRequiredElementMissing, createValidationError, createValidationIssue, resetIssueCounter } from '../issue-factory';
import { formatMessage, interpolateMessageTemplate } from '../message-templates.js';

describe("fix-applier", () => {
  const patient = () => ({
    resourceType: 'Patient',
    id: 'p1',
    name: [{ family: 'Smoke', given: ['Test'] }],
    identifier: [
      { system: 'http://example.org', value: 'A' },
      { system: 'http://example.org', value: 'B' },
    ],
  });

  describe('applyFixPatch — add', () => {
    it.each(['Patient', 'text with "quotes"', 'line\nbreak', ''])('decodes JSON string patch values %j', value => {
      const result = applyFixPatch(patient(), { action: 'add', path: 'Patient.gender', value: JSON.stringify(value) });
      expect(result.applied).toBe(true);
      expect(result.resource).toHaveProperty('gender', value);
    });

    it('adds a missing scalar field', () => {
      const result = applyFixPatch(patient(), {
        action: 'add',
        path: 'Patient.gender',
        value: 'other',
      });
      expect(result.applied).toBe(true);
      expect((result.resource as any).gender).toBe('other');
    });

    it('coerces JSON-shaped values into objects', () => {
      const result = applyFixPatch(patient(), {
        action: 'add',
        path: 'Patient.meta',
        value: '{"versionId": "1", "lastUpdated": "2026-05-03"}',
      });
      expect(result.applied).toBe(true);
      expect((result.resource as any).meta).toEqual({ versionId: '1', lastUpdated: '2026-05-03' });
    });

    it('creates intermediate objects when adding into a missing parent', () => {
      const r = patient();
      delete (r as any).meta;
      const result = applyFixPatch(r, {
        action: 'add',
        path: 'Patient.meta.versionId',
        value: '42',
      });
      expect(result.applied).toBe(true);
      expect((result.resource as any).meta).toEqual({ versionId: 42 });
    });

    it('appends into an existing array via [n]', () => {
      const result = applyFixPatch(patient(), {
        action: 'add',
        path: 'Patient.identifier[2].system',
        value: 'http://newsystem.org',
      });
      expect(result.applied).toBe(true);
      const id = (result.resource as any).identifier[2];
      expect(id).toEqual({ system: 'http://newsystem.org' });
    });

    it('treats resource-type-prefixed and bare paths the same', () => {
      const a = applyFixPatch(patient(), { action: 'add', path: 'gender', value: 'other' });
      const b = applyFixPatch(patient(), { action: 'add', path: 'Patient.gender', value: 'other' });
      expect((a.resource as any).gender).toBe((b.resource as any).gender);
    });
  });

  describe('applyFixPatch — replace', () => {
    it('replaces an existing scalar value', () => {
      const result = applyFixPatch(patient(), {
        action: 'replace',
        path: 'Patient.identifier[0].value',
        value: 'AAA',
      });
      expect(result.applied).toBe(true);
      expect((result.resource as any).identifier[0].value).toBe('AAA');
      // Sibling untouched
      expect((result.resource as any).identifier[1].value).toBe('B');
    });

    it('rejects replace when the target field does not exist', () => {
      const result = applyFixPatch(patient(), {
        action: 'replace',
        path: 'Patient.gender',
        value: 'other',
      });
      expect(result.applied).toBe(false);
      expect(result.reason).toMatch(/Cannot replace missing field/);
    });

    it('rejects replace when the array index has no entry', () => {
      const result = applyFixPatch(patient(), {
        action: 'replace',
        path: 'Patient.identifier[5].value',
        value: 'X',
      });
      expect(result.applied).toBe(false);
      expect(result.reason).toMatch(/does not exist/);
    });

    it('rejects replace on a top-level array index that is out of bounds', () => {
      const r = patient();
      const result = applyFixPatch(r, {
        action: 'replace',
        path: 'Patient.identifier[5]',
        value: '{"system":"http://x","value":"Y"}',
      });
      expect(result.applied).toBe(false);
      expect(result.reason).toMatch(/out of bounds/);
    });
  });

  describe('applyFixPatch — remove', () => {
    it('reports a missing property as unapplied and keeps the original resource', () => {
      const resource = patient();
      const result = applyFixPatch(resource, { action: 'remove', path: 'Patient.gender' });
      expect(result).toMatchObject({ applied: false, resource });
      expect(result.resource).toBe(resource);
    });

    it('removes a scalar field', () => {
      const result = applyFixPatch(patient(), { action: 'remove', path: 'Patient.id' });
      expect(result.applied).toBe(true);
      expect('id' in (result.resource as any)).toBe(false);
    });

    it('removes an array entry by index', () => {
      const result = applyFixPatch(patient(), {
        action: 'remove',
        path: 'Patient.identifier[0]',
      });
      expect(result.applied).toBe(true);
      expect((result.resource as any).identifier).toHaveLength(1);
      expect((result.resource as any).identifier[0].value).toBe('B');
    });
  });

  describe('applyFixPatch — rejection cases', () => {
    it.each(['__proto__.polluted', 'constructor.prototype.polluted', 'prototype.polluted'])(
      'rejects prototype-polluting path %s',
      (path) => {
        const result = applyFixPatch(patient(), { action: 'add', path, value: 'true' });

        expect(result.applied).toBe(false);
        expect(result.resource).toEqual(patient());
        expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
      },
    );

    it('rejects unresolved templates in the path', () => {
      const r = applyFixPatch(patient(), {
        action: 'replace',
        path: 'Patient.{{field}}',
        value: 'x',
      });
      expect(r.applied).toBe(false);
      expect(r.reason).toMatch(/unresolved/);
    });

    it('rejects unresolved templates in the value', () => {
      const r = applyFixPatch(patient(), {
        action: 'replace',
        path: 'Patient.id',
        value: '{{newId}}',
      });
      expect(r.applied).toBe(false);
      expect(r.reason).toMatch(/unresolved/);
    });

    it('rejects unknown actions', () => {
      const r = applyFixPatch(patient(), {
        action: 'mutate' as any,
        path: 'Patient.id',
        value: 'x',
      });
      expect(r.applied).toBe(false);
      expect(r.reason).toMatch(/Unknown patch action/);
    });

    it('rejects add/replace without a value', () => {
      const r = applyFixPatch(patient(), {
        action: 'add',
        path: 'Patient.gender',
      } as any);
      expect(r.applied).toBe(false);
      expect(r.reason).toMatch(/requires a value/);
    });
  });

  describe('applyFixPatch — immutability', () => {
    it('does not mutate the input resource', () => {
      const input = patient();
      const before = JSON.stringify(input);
      applyFixPatch(input, { action: 'add', path: 'Patient.gender', value: 'other' });
      expect(JSON.stringify(input)).toBe(before);
    });

    it('returns the original resource on failure', () => {
      const input = patient();
      const r = applyFixPatch(input, {
        action: 'replace',
        path: 'Patient.does.not.exist',
        value: 'x',
      });
      expect(r.applied).toBe(false);
      expect(r.resource).toBe(input);
    });
  });
});

describe("issue-factory", () => {
  describe('validation-issue-factory', () => {
      beforeEach(() => {
          resetIssueCounter();
      });

      describe('createValidationIssue', () => {
          it('creates issue with basic params', () => {
              const issue = createValidationIssue({
                  code: 'validation-error',
                  path: 'Patient.name',
                  resourceType: 'Patient',
              });

              expect(issue).toMatchObject({
                  code: 'validation-error',
                  path: 'Patient.name',
                  resourceType: 'Patient',
              });
              expect(issue.id).toBeDefined();
              expect(issue.timestamp).toBeDefined();
              expect(issue.schemaVersion).toBe('R4');
          });

          it('applies code metadata (aspect, severity)', () => {
              const issue = createValidationIssue({
                  code: 'terminology-binding-required',
                  path: 'Patient.gender',
                  resourceType: 'Patient',
              });

              expect(issue.aspect).toBe('terminology');
              expect(issue.severity).toBe('error');
          });

          it('allows severity override', () => {
              const issue = createValidationIssue({
                  code: 'terminology-binding-required',
                  path: 'Patient.gender',
                  resourceType: 'Patient',
                  severityOverride: 'warning',
              });

              expect(issue.severity).toBe('warning');
          });

          it('allows aspect override', () => {
              const issue = createValidationIssue({
                  code: 'validation-error',
                  path: 'Patient.name',
                  resourceType: 'Patient',
                  aspectOverride: 'profile',
              });

              expect(issue.aspect).toBe('profile');
          });

          it('uses custom message when provided', () => {
              const issue = createValidationIssue({
                  code: 'validation-error',
                  path: 'Patient.name',
                  resourceType: 'Patient',
                  customMessage: 'Custom error message',
              });

              expect(issue.message).toBe('Custom error message');
          });

          it('includes profile when provided', () => {
              const issue = createValidationIssue({
                  code: 'profile-constraint-violation',
                  path: 'Patient.identifier',
                  resourceType: 'Patient',
                  profile: 'http://example.org/StructureDefinition/MyPatient',
              });

              expect(issue.profile).toBe('http://example.org/StructureDefinition/MyPatient');
          });

          it('merges details with messageParams', () => {
              const issue = createValidationIssue({
                  code: 'terminology-binding-required',
                  path: 'Patient.gender',
                  resourceType: 'Patient',
                  messageParams: { code: 'invalid', system: 'http://example.org' },
                  details: { customKey: 'customValue' },
              });

              expect(issue.details).toMatchObject({
                  customKey: 'customValue',
                  code: 'invalid',
                  system: 'http://example.org',
              });
          });

          it('rejects prototype-polluting detail and message parameter keys', () => {
              const maliciousDetails = JSON.parse(
                  '{"__proto__":{"polluted":"details"},"constructor":"unsafe","safe":"kept"}',
              ) as Record<string, unknown>;
              const maliciousParams = JSON.parse(
                  '{"__proto__":{"polluted":"params"},"prototype":"unsafe"}',
              ) as Record<string, unknown>;

              const issue = createValidationIssue({
                  code: 'validation-error',
                  path: 'Patient.name',
                  resourceType: 'Patient',
                  details: maliciousDetails,
                  messageParams: maliciousParams,
              });

              expect(issue.details).toMatchObject({ safe: 'kept' });
              expect(Object.prototype.hasOwnProperty.call(issue.details, '__proto__')).toBe(false);
              expect(Object.prototype.hasOwnProperty.call(issue.details, 'constructor')).toBe(false);
              expect(Object.prototype.hasOwnProperty.call(issue.details, 'prototype')).toBe(false);
              expect(({} as Record<string, unknown>).polluted).toBeUndefined();
          });

          it('creates a stable semantic target from structured details', () => {
              const issue = createValidationIssue({
                  code: 'profile-extension-min-cardinality',
                  path: 'Patient.gender.extension',
                  resourceType: 'Patient',
                  messageParams: {
                      url: 'https://example.test/StructureDefinition/gender-note',
                  },
                  details: { sliceName: 'genderNote' },
              });

              expect(issue.target).toEqual({
                  path: 'Patient.gender.extension',
                  elementId: 'Patient.gender.extension',
                  extensionUrl: 'https://example.test/StructureDefinition/gender-note',
                  sliceName: 'genderNote',
              });
          });

          it('accepts an explicit sliced element target', () => {
              const issue = createValidationIssue({
                  code: 'profile-slice-min-cardinality',
                  path: 'Patient.identifier',
                  resourceType: 'Patient',
                  target: {
                      elementId: 'Patient.identifier:insuranceNumber',
                      sliceName: 'insuranceNumber',
                  },
              });

              expect(issue.target).toMatchObject({
                  path: 'Patient.identifier',
                  elementId: 'Patient.identifier:insuranceNumber',
                  sliceName: 'insuranceNumber',
              });
          });

          it('generates deterministic IDs for the same issue identity', () => {
              const issue1 = createValidationIssue({
                  code: 'validation-error',
                  path: 'Patient.name',
                  resourceType: 'Patient',
              });

              const issue2 = createValidationIssue({
                  code: 'validation-error',
                  path: 'Patient.name',
                  resourceType: 'Patient',
              });

              expect(issue1.id).toBe(issue2.id);
          });

          it('generates different IDs for different issue identities', () => {
              const issue1 = createValidationIssue({
                  code: 'validation-error',
                  path: 'Patient.name',
                  resourceType: 'Patient',
              });

              const issue2 = createValidationIssue({
                  code: 'validation-error',
                  path: 'Patient.birthDate',
                  resourceType: 'Patient',
              });

              expect(issue1.id).not.toBe(issue2.id);
          });

          it('handles unknown codes gracefully', () => {
              const issue = createValidationIssue({
                  code: 'unknown-code-xyz',
                  path: 'Patient.name',
                  resourceType: 'Patient',
              });

              expect(issue.code).toBe('unknown-code-xyz');
              expect(issue.aspect).toBe('structural'); // default
              expect(issue.severity).toBe('warning'); // default
          });

          it('infers resource type from a canonical path when the caller has no context', () => {
              const issue = createValidationIssue({
                  code: 'structural-cardinality-min',
                  path: 'MedicationRequest.requester',
                  resourceType: 'Unknown',
              });

              expect(issue.resourceType).toBe('MedicationRequest');
              expect(issue.details).toMatchObject({ resourceType: 'MedicationRequest' });
          });

          it('infers resource type from lowercase canonical paths', () => {
              const issue = createValidationIssue({
                  code: 'profile-extension-min-cardinality',
                  path: 'procedure.extension',
                  resourceType: 'Unknown',
              });

              expect(issue.resourceType).toBe('Procedure');
              expect(issue.details).toMatchObject({ resourceType: 'Procedure' });
          });

          it('infers R5 resource types from canonical paths', () => {
              const ingredientIssue = createValidationIssue({
                  code: 'structural-invalid-uri',
                  path: 'Ingredient.identifier.system',
                  resourceType: 'Unknown',
              });
              const requestOrchestrationIssue = createValidationIssue({
                  code: 'structural-invalid-uri',
                  path: 'RequestOrchestration.action[0].definitionCanonical',
                  resourceType: 'Unknown',
              });

              expect(ingredientIssue.resourceType).toBe('Ingredient');
              expect(ingredientIssue.details).toMatchObject({ resourceType: 'Ingredient' });
              expect(requestOrchestrationIssue.resourceType).toBe('RequestOrchestration');
              expect(requestOrchestrationIssue.details).toMatchObject({ resourceType: 'RequestOrchestration' });
          });
      });

      describe('createBindingViolation', () => {
          it('creates required binding violation', () => {
              const issue = createBindingViolation({
                  strength: 'required',
                  code: 'invalid-code',
                  system: 'http://example.org',
                  valueSet: 'http://hl7.org/fhir/ValueSet/administrative-gender',
                  path: 'Patient.gender',
                  resourceType: 'Patient',
              });

              expect(issue.code).toBe('terminology-binding-required');
              expect(issue.severity).toBe('error');
          });

          it('creates extensible binding violation', () => {
              const issue = createBindingViolation({
                  strength: 'extensible',
                  code: 'custom-code',
                  system: 'http://example.org',
                  valueSet: 'http://example.org/ValueSet/custom',
                  path: 'Patient.maritalStatus',
                  resourceType: 'Patient',
              });

              expect(issue.code).toBe('terminology-binding-extensible');
          });

          it('creates preferred binding violation', () => {
              const issue = createBindingViolation({
                  strength: 'preferred',
                  code: 'custom-code',
                  system: 'http://example.org',
                  valueSet: 'http://example.org/ValueSet/custom',
                  path: 'Patient.communication.language',
                  resourceType: 'Patient',
              });

              expect(issue.code).toBe('terminology-binding-preferred');
          });

          it('creates example binding violation', () => {
              const issue = createBindingViolation({
                  strength: 'example',
                  code: 'custom-code',
                  system: 'http://example.org',
                  valueSet: 'http://example.org/ValueSet/custom',
                  path: 'Observation.category',
                  resourceType: 'Observation',
              });

              expect(issue.code).toBe('terminology-binding-example');
          });

          it('adds a fix hint for known CodeSystem canonical typos', () => {
              const issue = createBindingViolation({
                  strength: 'required',
                  code: 'confirmed',
                  system: 'http://terminology.hl7.org/CodeSystem/condition-verstatus',
                  valueSet: 'http://hl7.org/fhir/ValueSet/condition-ver-status|4.0.1',
                  path: 'Condition.verificationStatus',
                  resourceType: 'Condition',
              });

              expect(issue.code).toBe('terminology-binding-required');
              expect(issue.details).toMatchObject({
                  suggestedSystem: 'http://terminology.hl7.org/CodeSystem/condition-ver-status',
                  fixHint: expect.stringContaining('condition-ver-status'),
              });
          });

          it('adds a context-aware fix hint for Condition clinical status used in AllergyIntolerance', () => {
              const issue = createBindingViolation({
                  strength: 'required',
                  code: 'active',
                  system: 'http://terminology.hl7.org/CodeSystem/condition-clinical',
                  valueSet: 'http://hl7.org/fhir/ValueSet/allergyintolerance-clinical|4.0.1',
                  path: 'AllergyIntolerance.clinicalStatus',
                  resourceType: 'AllergyIntolerance',
              });

              expect(issue.code).toBe('terminology-binding-required');
              expect(issue.details).toMatchObject({
                  suggestedSystem: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical',
                  fixHint: expect.stringContaining('allergyintolerance-clinical'),
              });
          });

          it('adds a context-aware fix hint for Condition verification status used in AllergyIntolerance', () => {
              const issue = createBindingViolation({
                  strength: 'required',
                  code: 'confirmed',
                  system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status',
                  valueSet: 'http://hl7.org/fhir/ValueSet/allergyintolerance-verification|4.0.1',
                  path: 'AllergyIntolerance.verificationStatus',
                  resourceType: 'AllergyIntolerance',
              });

              expect(issue.code).toBe('terminology-binding-required');
              expect(issue.details).toMatchObject({
                  suggestedSystem: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-verification',
                  fixHint: expect.stringContaining('allergyintolerance-verification'),
              });
          });

          it('creates binding violation for primitive code type (no system)', () => {
              const issue = createBindingViolation({
                  strength: 'required',
                  code: 'final',
                  // No system provided - this is a primitive code type like Observation.status
                  valueSet: 'http://hl7.org/fhir/ValueSet/observation-status',
                  path: 'Observation.status',
                  resourceType: 'Observation',
              });

              expect(issue.code).toBe('terminology-binding-required-code');
              expect(issue.message).toBe("Code 'final' is not in value set 'http://hl7.org/fhir/ValueSet/observation-status' (binding strength: required)");
              expect(issue.message).not.toContain('undefined');
              expect(issue.message).not.toContain('system');
          });
      });

      describe('createRequiredElementMissing', () => {
          it('creates required element missing issue', () => {
              const issue = createRequiredElementMissing({
                  element: 'name',
                  path: 'Patient.name',
                  resourceType: 'Patient',
              });

              expect(issue.code).toBe('structural-required-element-missing');
              expect(issue.severity).toBe('error');
              expect(issue.path).toBe('Patient.name');
          });

          it('includes profile when provided', () => {
              const issue = createRequiredElementMissing({
                  element: 'identifier',
                  path: 'Patient.identifier',
                  resourceType: 'Patient',
                  profile: 'http://example.org/StructureDefinition/MyPatient',
              });

              expect(issue.profile).toBe('http://example.org/StructureDefinition/MyPatient');
          });
      });

      describe('createReferenceTypeMismatch', () => {
          it('creates reference type mismatch issue', () => {
              const issue = createReferenceTypeMismatch({
                  actual: 'Device',
                  allowed: ['Patient', 'Practitioner'],
                  path: 'Observation.subject',
                  resourceType: 'Observation',
              });

              expect(issue.code).toBe('reference-type-mismatch');
              expect(issue.details).toMatchObject({
                  actual: 'Device',
                  allowed: 'Patient, Practitioner',
              });
          });
      });

      describe('createConstraintViolation', () => {
          it('creates constraint violation issue', () => {
              const issue = createConstraintViolation({
                  key: 'dom-2',
                  message: 'If resource is contained, it SHALL NOT contain nested Resources',
                  path: 'Patient',
                  resourceType: 'Patient',
              });

              expect(issue.code).toBe('profile-constraint-violation');
              expect(issue.details).toMatchObject({ key: 'dom-2' });
          });

          it('allows severity override', () => {
              const issue = createConstraintViolation({
                  key: 'warning-constraint',
                  message: 'This is just a warning',
                  path: 'Patient.name',
                  resourceType: 'Patient',
                  severity: 'warning',
              });

              expect(issue.severity).toBe('warning');
          });
      });

      describe('createValidationError', () => {
          it('creates generic validation error', () => {
              const issue = createValidationError({
                  message: 'Something went wrong',
                  path: 'Patient',
                  resourceType: 'Patient',
              });

              expect(issue.code).toBe('validation-error');
              expect(issue.message).toBe('Something went wrong');
          });

          it('allows aspect override', () => {
              const issue = createValidationError({
                  message: 'Profile error',
                  path: 'Patient.identifier',
                  resourceType: 'Patient',
                  aspect: 'profile',
              });

              expect(issue.aspect).toBe('profile');
          });
      });
  });
});

describe("message-templates", () => {
  describe('profile message templates', () => {
    it('describes fixed-value mismatches with their path and values', () => {
      expect(formatMessage('profile-fixed-value-mismatch', {
        path: 'Location.status',
        expected: '"active"',
        actual: '"inactive"',
      })).toBe(
        'Element Location.status must match the fixed profile value "active"; found "inactive"',
      );
    });

    it('treats placeholder names as literals rather than regular expressions', () => {
      expect(interpolateMessageTemplate('Value {[} / {[}', { '[': 'safe' }))
        .toBe('Value safe / safe');
    });

    it('preserves braces inside supplied parameter values such as UCUM annotations', () => {
      expect(formatMessage('terminology-binding-extensible', {
        code: 'mm[Hg]{hg}',
        system: 'http://unitsofmeasure.org',
        valueSet: 'http://hl7.org/fhir/ValueSet/ucum-vitals-common|4.0.1',
      })).toBe(
        "Code 'mm[Hg]{hg}' from system 'http://unitsofmeasure.org' is not in value set 'http://hl7.org/fhir/ValueSet/ucum-vitals-common|4.0.1' (binding strength: extensible)",
      );

      expect(interpolateMessageTemplate('Detail: {value}', { value: 'a: {foo} and {bar}' }))
        .toBe('Detail: a: {foo} and {bar}');

      expect(interpolateMessageTemplate('Failed on {field}: expected {min}, found {actual}', { field: 'x{y}', min: 1 }))
        .toBe('Failed on x{y}');
    });
  });
});
