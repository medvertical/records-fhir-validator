import { describe, expect, it } from 'vitest';
import { ReferenceValidator } from '../reference-validator-refactored';

describe('ReferenceValidator', () => {
  it('keeps the source path on recursive unresolved reference issues', async () => {
    const validator = new ReferenceValidator();
    const issues = await validator.validateInternal(
      {
        resourceType: 'Observation',
        id: 'obs-1',
        subject: { reference: 'Patient/missing' },
      },
      'Observation',
      'R4',
      {
        recursiveReferenceValidation: {
          enabled: true,
          maxDepth: 2,
          validateExternal: true,
          maxReferencesPerResource: 10,
        },
      } as any,
    );

    const unresolved = issues.find(issue => issue.code === 'reference-unresolved');

    expect(unresolved).toMatchObject({
      path: 'Observation.subject',
      details: {
        reference: 'Patient/missing',
        referencePath: 'Observation.subject',
      },
    });
  });

  it('does not report standalone relative references as unresolved when external validation is disabled', async () => {
    const validator = new ReferenceValidator();
    const issues = await validator.validateInternal(
      {
        resourceType: 'Observation',
        id: 'obs-1',
        subject: { reference: 'Patient/existing-or-not-checked' },
      },
      'Observation',
      'R4',
      {
        recursiveReferenceValidation: {
          enabled: true,
          maxDepth: 2,
          validateExternal: false,
          maxReferencesPerResource: 10,
        },
      } as any,
    );

    expect(issues.some(issue => issue.code === 'reference-unresolved')).toBe(false);
  });

  it('uses the FHIR client fetcher for external recursive reference validation', async () => {
    const validator = new ReferenceValidator();
    const fhirClient = {
      getResource: async (resourceType: string, id: string) => ({ resourceType, id }),
    };

    const issues = await validator.validateInternal(
      {
        resourceType: 'Observation',
        id: 'obs-1',
        subject: { reference: 'Patient/patient-1' },
      },
      'Observation',
      fhirClient,
      'R4',
      {
        recursiveReferenceValidation: {
          enabled: true,
          maxDepth: 2,
          validateExternal: true,
          maxReferencesPerResource: 10,
        },
      } as any,
    );

    expect(issues.some(issue => issue.code === 'reference-unresolved')).toBe(false);
  });

  it('marks recursive validation failures as incomplete without exposing exception text', async () => {
    const validator = new ReferenceValidator({
      recursiveValidator: {
        validateRecursively: async () => {
          throw new Error('https://user:secret@internal.example/private');
        },
      } as never,
    });

    const issues = await validator.validateInternal(
      {
        resourceType: 'Observation',
        id: 'obs-1',
        subject: { reference: 'Patient/patient-1' },
      },
      'Observation',
      'R4',
      {
        recursiveReferenceValidation: {
          enabled: true,
          maxDepth: 2,
          validateExternal: true,
          maxReferencesPerResource: 10,
        },
      } as any,
    );

    expect(issues).toContainEqual(expect.objectContaining({
      code: 'reference-validation-error',
      severity: 'error',
      details: expect.objectContaining({
        resourceType: 'Observation',
        stage: 'recursive',
      }),
    }));
    expect(JSON.stringify(issues)).not.toContain('secret');
  });

  it('maps direct validation failures without exposing exception text', async () => {
    const validator = new ReferenceValidator({
      constraintValidator: {
        validateReferenceType: () => {
          throw new Error('https://user:secret@internal.example/private');
        },
      } as never,
    });

    const issues = await validator.validateInternal(
      {
        resourceType: 'Observation',
        id: 'obs-1',
        subject: { reference: 'Patient/patient-1' },
      },
      'Observation',
      'R4',
    );

    expect(issues).toContainEqual(expect.objectContaining({
      code: 'reference-validation-error',
      severity: 'error',
      details: expect.objectContaining({
        resourceType: 'Observation',
        stage: 'reference',
      }),
    }));
    expect(JSON.stringify(issues)).not.toContain('secret');
  });

  it('rejects conditional references outside transaction Bundles', async () => {
    const validator = new ReferenceValidator();
    const ref = 'Practitioner?identifier=http://hl7.org/fhir/sid/us-npi|9999073494';

    const standaloneIssues = await validator.validateInternal(
      { resourceType: 'DiagnosticReport', id: 'dr-1', performer: [{ reference: ref }] },
      'DiagnosticReport',
      'R4',
    );
    expect(standaloneIssues).toContainEqual(expect.objectContaining({
      code: 'reference-invalid-format',
      severity: 'error',
      path: 'DiagnosticReport.performer[0].reference',
      message: expect.stringContaining('transaction Bundle'),
    }));

    const collectionIssues = await validator.validateInternal(
      {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [{ resource: { resourceType: 'DiagnosticReport', performer: [{ reference: ref }] } }],
      },
      'Bundle',
      'R4',
    );
    expect(collectionIssues).toContainEqual(expect.objectContaining({
      code: 'reference-invalid-format',
      severity: 'error',
    }));

    const transactionIssues = await validator.validateInternal(
      {
        resourceType: 'Bundle',
        type: 'transaction',
        entry: [{ resource: { resourceType: 'DiagnosticReport', performer: [{ reference: ref }] } }],
      },
      'Bundle',
      'R4',
    );
    expect(transactionIssues.some(i => i.code === 'reference-invalid-format')).toBe(false);
  });

  it('allows valid conditional references on embedded resources inside a transaction Bundle while rejecting batch/collection and malformed queries', async () => {
    const validator = new ReferenceValidator();
    const validObservation = {
      resourceType: 'Observation',
      id: 'obs-1',
      device: { reference: 'Device?identifier=1234&what=' },
    };
    const invalidObservation = {
      resourceType: 'Observation',
      id: 'obs-2',
      device: { reference: 'Device?identifier=1234&?==' },
    };

    const txValidIssues = await validator.validateInternal(
      validObservation, 'Observation', undefined, 'R5', undefined, undefined, { enclosingBundleType: 'transaction' },
    );
    expect(txValidIssues.some(i => i.code === 'reference-invalid-format')).toBe(false);

    const txInvalidIssues = await validator.validateInternal(
      invalidObservation, 'Observation', undefined, 'R5', undefined, undefined, { enclosingBundleType: 'transaction' },
    );
    expect(txInvalidIssues).toContainEqual(expect.objectContaining({
      code: 'reference-invalid-format',
      severity: 'error',
      path: 'Observation.device.reference',
    }));

    for (const bundleType of ['batch', 'collection'] as const) {
      const nonTxIssues = await validator.validateInternal(
        validObservation, 'Observation', undefined, 'R5', undefined, undefined, { enclosingBundleType: bundleType },
      );
      expect(nonTxIssues).toContainEqual(expect.objectContaining({
        code: 'reference-invalid-format',
        severity: 'error',
        path: 'Observation.device.reference',
      }));
    }
  });
});
