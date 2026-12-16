import { describe, expect, it } from 'vitest';
import type { ValidationIssue } from '@records-fhir/validation-types';
import {
  parseInfernoValidationEnvelope,
  toInfernoValidationResponse,
} from '../inferno-validator-envelope.js';

function validatePin(raw: string) {
  const [id, version] = raw.trim().split('#');
  if (!id || !version || raw.includes('http://') || raw.includes('..')) {
    throw new Error(`Unsafe IG pin: ${raw}`);
  }
  return { id, version, pin: `${id}#${version}` };
}

describe('inferno-validator-envelope', () => {
  it('returns null for raw FHIR resources so legacy OperationOutcome mode stays intact', () => {
    expect(parseInfernoValidationEnvelope(JSON.stringify({ resourceType: 'Patient', id: 'p1' }), validatePin)).toBeNull();
    expect(parseInfernoValidationEnvelope('<Patient xmlns="http://hl7.org/fhir"/>', validatePin)).toBeNull();
  });

  it('parses both validationContext and legacy cliContext envelopes and normalizes IG pins', () => {
    const modern = parseInfernoValidationEnvelope(JSON.stringify({
      validationContext: {
        sv: '4.0.1',
        igs: ['hl7.fhir.us.core#6.1.0'],
        profiles: ['http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient'],
        allowExampleUrls: false,
      },
      filesToValidate: [
        { fileName: 'pt.json', fileContent: '{"resourceType":"Patient","id":"secret-phi-id"}', fileType: 'json' },
      ],
      sessionId: 'sess-123',
    }), validatePin);
    expect(modern).toEqual({
      fhirVersion: 'R4',
      igs: ['hl7.fhir.us.core#6.1.0'],
      profiles: ['http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient'],
      allowExampleUrls: false,
      sessionId: 'sess-123',
      files: [{ fileName: 'pt.json', fileContent: '{"resourceType":"Patient","id":"secret-phi-id"}', fileType: 'json' }],
    });

    const legacyCliContext = parseInfernoValidationEnvelope(JSON.stringify({
      cliContext: { sv: '5.0.0', igs: ['hl7.fhir.r5.core#5.0.0'], profiles: [] },
      filesToValidate: [{ fileName: 'pt.xml', fileContent: '<Patient xmlns="http://hl7.org/fhir"/>' }],
    }), validatePin);
    expect(legacyCliContext?.fhirVersion).toBe('R5');
    expect(legacyCliContext?.files[0]?.fileType).toBe('xml');
    expect(legacyCliContext?.sessionId.length).toBeGreaterThan(8);
  });

  it('rejects unsafe SSRF/traversal IG pins in validation context with 400', () => {
    expect(() => parseInfernoValidationEnvelope(JSON.stringify({
      validationContext: { igs: ['http://evil.example.org/ig.tgz#1.0.0'], profiles: [] },
      filesToValidate: [{ fileName: 'pt.json', fileContent: '{"resourceType":"Patient"}' }],
    }), validatePin)).toThrow(/Unsafe IG pin/);
  });

  it('formats issues for inferno-core ValidatorIssue without echoing clinical fileContent', () => {
    const issues: ValidationIssue[] = [
      {
        aspect: 'profile',
        severity: 'error',
        code: 'profile-cardinality-min',
        path: 'Patient.name',
        message: 'Patient.name: minimum required = 1, but only found 0',
      },
      {
        aspect: 'structural',
        severity: 'warning',
        code: 'structural-invalid-id',
        expression: 'Patient.id',
        message: 'Warning detail',
      },
    ];
    const response = toInfernoValidationResponse([
      { fileName: 'pt.json', fileType: 'json', issues },
    ], 'sess-xyz');
    expect(response).toEqual({
      sessionId: 'sess-xyz',
      outcomes: [
        {
          fileInfo: { fileName: 'pt.json', fileContent: '', fileType: 'json' },
          issues: [
            {
              level: 'ERROR',
              type: 'INVALID',
              location: 'Patient.name',
              message: 'Patient.name: minimum required = 1, but only found 0',
              messageId: 'profile-cardinality-min',
            },
            {
              level: 'WARNING',
              type: 'INVALID',
              location: 'Patient.id',
              message: 'Warning detail',
              messageId: 'structural-invalid-id',
            },
          ],
        },
      ],
    });
    expect(JSON.stringify(response)).not.toContain('secret-phi-id');
  });

  it('rejects path traversal in fileName/sessionId, strips control chars, enforces bounds, and never echoes untrusted input', () => {
    const phi = 'SSN-999-88-7777-Sensitive';
    for (const unsafeName of ['../secret.json', 'sub/../../etc/passwd', '/etc/passwd', 'sub\\evil.json', 'C:/pt.json']) {
      expect(() => parseInfernoValidationEnvelope(JSON.stringify({
        validationContext: { igs: [] },
        filesToValidate: [{ fileName: unsafeName, fileContent: '{"resourceType":"Patient"}' }],
      }), validatePin), unsafeName).toThrow(/Invalid fileName/);
    }

    const cleaned = parseInfernoValidationEnvelope(JSON.stringify({
      validationContext: { igs: [] },
      filesToValidate: [{ fileName: `pt\u0000\u001b[31m.json`, fileContent: '{"resourceType":"Patient"}' }],
      sessionId: 'valid-session_1:2.3',
    }), validatePin);
    expect(cleaned?.files[0]?.fileName).toBe('pt[31m.json');
    expect(cleaned?.sessionId).toBe('valid-session_1:2.3');

    for (const badSession of ['../escape', 'sess with space', 'sess\u0000id', 'a'.repeat(129)]) {
      expect(() => parseInfernoValidationEnvelope(JSON.stringify({
        validationContext: { igs: [] },
        filesToValidate: [{ fileName: 'pt.json', fileContent: '{"resourceType":"Patient"}' }],
        sessionId: badSession,
      }), validatePin), badSession).toThrow(/Invalid sessionId/);
    }

    expect(() => parseInfernoValidationEnvelope(JSON.stringify({
      validationContext: { igs: [`http://evil.example.org/${phi}#1.0.0`] },
      filesToValidate: [{ fileName: 'pt.json', fileContent: '{"resourceType":"Patient"}' }],
    }), validatePin)).toThrow(/^((?!SSN-999-88-7777).)*$/);

    expect(() => parseInfernoValidationEnvelope(JSON.stringify({
      validationContext: { igs: [] },
      filesToValidate: [{ fileName: 'pt.json', fileContent: '{"resourceType":"Patient"}', fileType: `yaml-${phi}` }],
    }), validatePin)).toThrow(/^Invalid fileType at filesToValidate\[0\]\.$/);

    expect(() => parseInfernoValidationEnvelope(
      JSON.stringify({
        validationContext: { igs: [] },
        filesToValidate: [{ fileName: 'pt.json', fileContent: '{"resourceType":"Patient"}' }],
      }),
      validatePin,
      { maxBytes: 32 },
    )).toThrow(/exceeds maximum byte limit/);

    expect(() => parseInfernoValidationEnvelope(
      JSON.stringify({
        validationContext: { igs: [] },
        filesToValidate: [
          { fileName: 'a.json', fileContent: '{"resourceType":"Patient"}' },
          { fileName: 'b.json', fileContent: '{"resourceType":"Patient"}' },
        ],
      }),
      validatePin,
      { maxFiles: 1 },
    )).toThrow(/exceeds maximum file count/);

    expect(() => parseInfernoValidationEnvelope(JSON.stringify({
      validationContext: { igs: [] },
      filesToValidate: 'not-an-array',
    }), validatePin)).toThrow(/requires a filesToValidate array/);

    expect(() => parseInfernoValidationEnvelope(JSON.stringify({
      filesToValidate: [{ fileName: 'pt.json', fileContent: '{"resourceType":"Patient"}' }],
    }), validatePin)).toThrow(/requires validationContext or cliContext/);

    const directResponse = toInfernoValidationResponse([
      { fileName: '../../dir/pt\u0000.json', fileType: 'json', issues: [] },
    ], '../bad-session');
    expect(directResponse.outcomes[0]?.fileInfo).toEqual({
      fileName: 'pt.json',
      fileContent: '',
      fileType: 'json',
    });
    expect(directResponse.sessionId).not.toContain('..');
  });
});
