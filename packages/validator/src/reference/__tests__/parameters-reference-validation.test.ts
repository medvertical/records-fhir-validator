import { describe, expect, it } from 'vitest';
import { ReferenceExecutor } from '../../core/executors/reference-executor';
import { extractReferences } from '../reference-format-validator';
import { validateParametersReferenceIssues } from '../parameters-reference-validation';

describe('validateParametersReferenceIssues', () => {
  it('flags unresolved relative references inside Parameters embedded resources', async () => {
    const parameters = {
      resourceType: 'Parameters',
      parameter: [
        {
          name: 'MemberPatient',
          resource: { resourceType: 'Patient', id: '1' },
        },
        {
          name: 'OldCoverage',
          resource: {
            resourceType: 'Coverage',
            id: 'cov-1',
            beneficiary: { reference: 'Patient/1' },
          },
        },
        {
          name: 'NewCoverage',
          resource: {
            resourceType: 'Coverage',
            id: 'cov-2',
            beneficiary: { reference: 'Patient/2' },
          },
        },
      ],
    };

    const issues = await new ReferenceExecutor().validate({ resource: parameters });

    expect(issues).toContainEqual(expect.objectContaining({
      code: 'reference-parameters-unresolved',
      severity: 'error',
      path: 'Parameters.parameter[2].resource.beneficiary',
      message: "Unable to resolve resource with reference 'Patient/2'",
    }));
    expect(issues.filter(i => i.code === 'reference-parameters-unresolved')).toHaveLength(1);
  });

  it('ignores absolute URLs and contained references while resolving sibling resources', async () => {
    const parameters = {
      resourceType: 'Parameters',
      parameter: [
        {
          name: 'MemberPatient',
          resource: { resourceType: 'Patient', id: '1' },
        },
        {
          name: 'Coverage',
          resource: {
            resourceType: 'Coverage',
            id: 'cov-1',
            contained: [
              {
                resourceType: 'Organization',
                id: 'payer',
                endpoint: [{ reference: 'http://example.org/payer/fhir' }],
              },
            ],
            beneficiary: { reference: 'Patient/1' },
            payor: [{ reference: '#payer' }],
          },
        },
      ],
    };

    const issues = await new ReferenceExecutor().validate({ resource: parameters });
    expect(issues.filter(i => i.code === 'reference-parameters-unresolved')).toEqual([]);
  });

  it('resolves URN references via parameters-fullUrl extension and embedded Bundle entries', async () => {
    const uuid = 'urn:uuid:d12004a7-5ed5-41ab-a8f2-0de5f0c98847';
    const withExtension = {
      resourceType: 'Parameters',
      parameter: [
        { name: 'patient', valueReference: { reference: uuid } },
        {
          name: 'resources',
          extension: [{
            url: 'http://hl7.org/fhir/StructureDefinition/parameters-fullUrl',
            valueUri: uuid,
          }],
          resource: { resourceType: 'Patient', id: 'd12004a7-5ed5-41ab-a8f2-0de5f0c98847' },
        },
      ],
    };
    const withBundle = {
      resourceType: 'Parameters',
      parameter: [
        { name: 'patient', valueReference: { reference: uuid } },
        {
          name: 'resources',
          resource: {
            resourceType: 'Bundle',
            type: 'transaction',
            entry: [{ fullUrl: uuid, resource: { resourceType: 'Patient' } }],
          },
        },
      ],
    };

    expect(
      await validateParametersReferenceIssues(withExtension, 'Parameters', extractReferences(withExtension, 'Parameters')),
    ).toEqual([]);
    expect(
      await validateParametersReferenceIssues(withBundle, 'Parameters', extractReferences(withBundle, 'Parameters')),
    ).toEqual([]);
  });

  it('does not flag relative valueReferences when Parameters has no embedded resources', async () => {
    const parameters = {
      resourceType: 'Parameters',
      parameter: [
        { name: 'subject', valueReference: { reference: 'Patient/external-1' } },
      ],
    };

    const issues = await new ReferenceExecutor().validate({ resource: parameters });
    expect(issues.filter(i => i.code === 'reference-parameters-unresolved')).toEqual([]);
  });

  it('respects an external resourceFetcher when provided', async () => {
    const parameters = {
      resourceType: 'Parameters',
      parameter: [
        {
          name: 'Coverage',
          resource: {
            resourceType: 'Coverage',
            id: 'cov-1',
            beneficiary: { reference: 'Patient/2' },
          },
        },
      ],
    };

    const issues = await new ReferenceExecutor().validate({
      resource: parameters,
      resourceFetcher: async ref => (ref === 'Patient/2' ? { resourceType: 'Patient', id: '2' } : null),
    });
    expect(issues.filter(i => i.code === 'reference-parameters-unresolved')).toEqual([]);
  });

  describe('Parameters carried as a batch/transaction Bundle entry', () => {
    const operationParameters = {
      resourceType: 'Parameters',
      id: 'op-in',
      parameter: [{
        name: 'entry',
        resource: {
          resourceType: 'MedicationRequest',
          id: 'mr-1',
          medicationReference: { reference: 'Medication/server-held' },
          basedOn: [{ reference: 'urn:uuid:3b1b7c7e-5f8a-4b38-9d8e-0f0a7f3d1c11' }],
        },
      }],
    };
    const bundleOf = (type: string) => ({
      resourceType: 'Bundle',
      type,
      entry: [{ fullUrl: 'urn:uuid:a', resource: operationParameters, request: { method: 'POST', url: '$op' } }],
    });

    const refOf = (details: unknown) =>
      typeof details === 'object' && details !== null ? (details as Record<string, unknown>).reference : undefined;

    it.each(['batch', 'transaction', 'batch-response', 'transaction-response'])(
      'lets relative references resolve server-side inside a %s Bundle but still requires URN targets',
      async type => {
        const issues = await new ReferenceExecutor().validate({
          resource: operationParameters,
          enclosingBundle: bundleOf(type),
        });
        const unresolved = issues.filter(i => i.code === 'reference-parameters-unresolved');
        expect(unresolved.map(i => refOf(i.details))).toEqual(['urn:uuid:3b1b7c7e-5f8a-4b38-9d8e-0f0a7f3d1c11']);
      },
    );

    it.each(['collection', 'document', 'message'])(
      'keeps flagging unresolved relative references inside a %s Bundle',
      async type => {
        const issues = await new ReferenceExecutor().validate({
          resource: operationParameters,
          enclosingBundle: bundleOf(type),
        });
        expect(issues.filter(i => i.code === 'reference-parameters-unresolved').map(i => refOf(i.details)))
          .toEqual(expect.arrayContaining(['Medication/server-held']));
      },
    );

    it('keeps flagging unresolved relative references for a standalone Parameters', async () => {
      const issues = await validateParametersReferenceIssues(
        operationParameters, 'Parameters', extractReferences(operationParameters, 'Parameters'),
      );
      expect(issues.map(i => refOf(i.details))).toEqual(expect.arrayContaining(['Medication/server-held']));
    });
  });
});
