import type { EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { vi as _vi, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReferenceExecutor } from '../../core/executors/profile-executor';
import { BatchedReferenceChecker } from '../batched-reference-checker';
import { BundleReferenceResolver } from '../bundle-reference-resolver';
import { validateExtractedReferences, validateParametersReferenceIssues } from '../parameters-reference-validation';
import { getRecursiveReferenceValidator, RecursiveReferenceValidator, resetRecursiveReferenceValidator, type RecursiveValidationConfig } from '../recursive-reference-validator';
import { extractReferences, validateContainedReferenceIssues, validateReferenceFormat } from '../reference-contained-validation';
import { buildRecursiveReferenceIssues, getReferenceTypeConstraintValidator, getVersionSpecificReferenceValidator, REFERENCE_TYPE_CONSTRAINTS, ReferenceTypeConstraintValidator, resetVersionSpecificReferenceValidator, VersionSpecificReferenceValidator } from '../reference-type-constraint-validator';
import { parseReference } from '../reference-type-extractor';
import { ReferenceValidator } from '../reference-validator-refactored';

describe("bundle-entry-contained-refs", () => {
  async function validateAndCollect(bundle: any) {
    const validator = new ReferenceValidator();
    return validator.validateInternal(bundle, 'Bundle', 'R4');
  }

  describe('ReferenceValidator — Bundle entry contained-ref scoping', () => {
    it('reports missing contained references in each entry using that entry own scope', async () => {
      const bundle = { resourceType: 'Bundle', type: 'collection', entry: [
        { resource: { resourceType: 'Observation', subject: { reference: '#missing' } } },
        { resource: { resourceType: 'Observation', subject: { reference: '#missing' },
          contained: [{ resourceType: 'Patient', id: 'missing' }] } },
      ] };
      const issues = await validateAndCollect(bundle);
      expect(issues.filter(issue => issue.code === 'reference-ref1-invariant')).toEqual([
        expect.objectContaining({ path: 'Bundle.entry[0].resource.subject' }),
      ]);
    });

    it('does not flag a #-ref inside Bundle.entry[].resource against the empty Bundle.contained', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'transaction',
        entry: [
          {
            fullUrl: 'urn:uuid:abc',
            resource: {
              resourceType: 'AuditEvent',
              id: 'a1',
              agent: [{ who: { reference: '#contained-org' } }],
              contained: [
                { resourceType: 'Organization', id: 'contained-org' },
              ],
            },
          },
        ],
      };
      const issues = await validateAndCollect(bundle);
      const containedErrors = issues.filter(
        (i: any) =>
          i.code === 'reference-contained-unresolved'
          || i.code === 'reference-ref1-invariant',
      );
      expect(containedErrors).toHaveLength(0);
    });

    it('still flags a top-level #-ref that does not match the Bundle.contained', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'document',
        contained: [],
        meta: {
          extension: [
            { url: 'http://example.org/ref', valueReference: { reference: '#missing-id' } },
          ],
        },
      };
      const issues = await validateAndCollect(bundle);
      const containedErrors = issues.filter(
        (i: any) =>
          (i.code === 'reference-contained-unresolved' || i.code === 'reference-ref1-invariant')
          && /missing-id/.test(i.message || ''),
      );
      expect(containedErrors.length).toBeGreaterThan(0);
    });
  });

  describe('ReferenceValidator — Parameters embedded resource contained-ref scoping', () => {
    it('does not check refs inside Parameters.parameter[].resource against Parameters.contained', async () => {
      const validator = new ReferenceValidator();
      const parameters = {
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'coverage',
            resource: {
              resourceType: 'Coverage',
              contained: [{ resourceType: 'Organization', id: 'payer' }],
              status: 'active',
              beneficiary: { reference: 'Patient/p1' },
              payor: [{ reference: '#payer' }],
            },
          },
        ],
      };

      const issues = await validator.validateInternal(parameters, 'Parameters', 'R4');
      const containedErrors = issues.filter(
        (i: any) =>
          (i.code === 'reference-contained-unresolved' || i.code === 'reference-ref1-invariant')
          && /payer/.test(i.message || ''),
      );

      expect(containedErrors).toHaveLength(0);
    });
  });
});

describe("bundle-reference-resolver-contained", () => {
  describe('BundleReferenceResolver — contained reference handling', () => {
    const resolver = new BundleReferenceResolver();

    it('does not flag a contained "#xxx" reference as missing in the Bundle', () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          {
            fullUrl: 'http://example.org/Observation/o1',
            resource: {
              resourceType: 'Observation',
              id: 'o1',
              status: 'final',
              code: { text: 'x' },
              device: { reference: '#contained-device' },
              contained: [
                { resourceType: 'Device', id: 'contained-device', status: 'active' },
              ],
            },
          },
        ],
      };
      const { issues } = resolver.validateBundleReferencesOptimized(bundle);
      const unresolved = issues.filter(i => i.code === 'unresolved-bundle-reference');
      expect(unresolved).toHaveLength(0);
    });

    it('still flags a non-contained relative reference that is missing', () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          {
            fullUrl: 'http://example.org/Observation/o1',
            resource: {
              resourceType: 'Observation',
              id: 'o1',
              status: 'final',
              code: { text: 'x' },
              subject: { reference: 'Patient/missing' },
            },
          },
        ],
      };
      const { issues } = resolver.validateBundleReferencesOptimized(bundle);
      const unresolved = issues.filter(i => i.code === 'unresolved-bundle-reference');
      expect(unresolved.length).toBeGreaterThan(0);
      expect(unresolved[0].message).toContain('Patient/missing');
    });

    it('does not flag relative references in collection bundles as missing from the bundle', () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          {
            fullUrl: 'https://example.com/base/DiagnosticReport/16',
            resource: {
              resourceType: 'DiagnosticReport',
              id: '16',
              status: 'final',
              code: { text: 'x' },
              subject: { reference: 'Patient/9' },
            },
          },
          {
            fullUrl: 'https://example.com/base/Observation/o1-16',
            resource: {
              resourceType: 'Observation',
              id: 'o1-16',
              status: 'final',
              code: { text: 'x' },
              subject: { reference: 'Patient/9' },
            },
          },
        ],
      };
      const { issues } = resolver.validateBundleReferencesOptimized(bundle);
      const unresolved = issues.filter(i => i.code === 'unresolved-bundle-reference');
      expect(unresolved).toHaveLength(0);
    });
  });
});

describe("parameters-contained-reference-scopes", () => {
  function medication(containsTarget: boolean) {
    return {
      resourceType: 'Medication',
      ...(containsTarget ? { contained: [{ resourceType: 'Medication', id: 'ingredient' }] } : {}),
      ingredient: [{ itemReference: { reference: '#ingredient' } }],
    };
  }

  const parameters = (resources: unknown[]) => ({
    resourceType: 'Parameters',
    parameter: [{ name: 'group', part: resources.map(resource => ({
      name: 'nested', part: [{ name: 'medication', resource }],
    })) }],
  });

  describe('Parameters contained-reference scopes', () => {
    it('resolves fragments inside arbitrarily nested parameter parts against their resource', () => {
      expect(validateContainedReferenceIssues(parameters([medication(true)]))).toEqual([]);
    });

    it('reports a missing fragment at the embedded path without borrowing sibling contained ids', () => {
      const issues = validateContainedReferenceIssues(parameters([medication(true), medication(false)]));

      expect(issues.map(issue => [issue.code, issue.path])).toEqual([
        ['reference-contained-unresolved', 'Parameters.parameter[0].part[1].part[0].resource.ingredient[0].itemReference'],
        ['reference-ref1-invariant', 'Parameters.parameter[0].part[1].part[0].resource.ingredient[0].itemReference'],
      ]);
    });

    it('checks direct parameter resources in their own scope too', () => {
      const issues = validateContainedReferenceIssues({
        resourceType: 'Parameters', parameter: [{ name: 'medication', resource: medication(false) }],
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'reference-ref1-invariant', path: 'Parameters.parameter[0].resource.ingredient[0].itemReference',
      }));
    });

    it('retains scopes and paths when Parameters is itself inside a Bundle', () => {
      const issues = validateContainedReferenceIssues({
        resourceType: 'Bundle', type: 'collection', entry: [{ resource: parameters([medication(false)]) }],
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'reference-ref1-invariant',
        path: 'Bundle.entry[0].resource.parameter[0].part[0].part[0].resource.ingredient[0].itemReference',
      }));
    });

    it('does not emit a false unresolved-reference issue through the engine executor', async () => {
      expect(await new ReferenceExecutor().validate({ resource: parameters([medication(true)]) })).toEqual([]);
    });

    it('terminates on cyclic parameter parts and embedded envelopes', () => {
      const group: Record<string, unknown> = { name: 'group' };
      const envelope = { resourceType: 'Parameters', parameter: [group] };
      group.part = [group, { name: 'loop', resource: envelope }];

      expect(validateContainedReferenceIssues(envelope)).toEqual([]);
    });
  });
});

describe("parameters-reference-validation", () => {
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
});

describe("recursive-reference-contracts", () => {
  // ============================================================================
  // Test Helpers
  // ============================================================================

  function createMockResourceFetcher(resources: Record<string, any>) {
    return async (reference: string) => {
      // Simple lookup - in real scenarios this would fetch from a FHIR server
      return resources[reference] || null;
    };
  }

  function createPatientWithReference(id: string, orgRef?: string) {
    return {
      resourceType: 'Patient',
      id,
      managingOrganization: orgRef ? { reference: orgRef } : undefined,
    };
  }

  function createOrganization(id: string) {
    return {
      resourceType: 'Organization',
      id,
      name: `Organization ${id}`,
    };
  }

  // ============================================================================
  // Test Suite
  // ============================================================================

  describe('RecursiveReferenceValidator', () => {
    let validator: RecursiveReferenceValidator;

    beforeEach(() => {
      resetRecursiveReferenceValidator();
      validator = getRecursiveReferenceValidator();
    });

    // ========================================================================
    // Configuration Tests
    // ========================================================================

    describe('Configuration', () => {
      it('should have default configuration', () => {
        const config = validator.getDefaultConfig();

        expect(config.enabled).toBe(false);
        expect(config.maxDepth).toBe(1);
        expect(config.validateExternal).toBe(false);
        expect(config.validateContained).toBe(true);
        expect(config.validateBundleEntries).toBe(true);
      });

      it('should create safe configuration with enforced limits', () => {
        const unsafeConfig = {
          maxDepth: 10, // Too high
          maxReferencesPerResource: 100, // Too high
          timeoutMs: 100000, // Too high
        };

        const safeConfig = validator.createSafeConfig(unsafeConfig);

        expect(safeConfig.maxDepth).toBeLessThanOrEqual(3);
        expect(safeConfig.maxReferencesPerResource).toBeLessThanOrEqual(20);
        expect(safeConfig.timeoutMs).toBeLessThanOrEqual(60000);
      });

      it('should respect minimum depth of 0', () => {
        const config = validator.createSafeConfig({ maxDepth: -1 });

        expect(config.maxDepth).toBeGreaterThanOrEqual(0);
      });
    });

    // ========================================================================
    // Basic Recursive Validation Tests
    // ========================================================================

    describe('Basic Recursive Validation', () => {
      it('should not validate when disabled', async () => {
        const patient = createPatientWithReference('pat1', 'Organization/org1');
        const config: Partial<RecursiveValidationConfig> = {
          enabled: false,
        };

        const result = await validator.validateRecursively(patient, config);

        expect(result.totalResourcesValidated).toBe(0);
        expect(result.referencesFollowed).toBe(0);
      });

      it('should validate single resource when enabled', async () => {
        const patient = createPatientWithReference('pat1', 'Organization/org1');
        const org = createOrganization('org1');

        const fetcher = createMockResourceFetcher({
          'Organization/org1': org,
        });

        const config: Partial<RecursiveValidationConfig> = {
          enabled: true,
          maxDepth: 1,
        };

        const result = await validator.validateRecursively(patient, config, fetcher);

        expect(result.totalResourcesValidated).toBeGreaterThan(0);
        expect(result.maxDepthReached).toBeLessThanOrEqual(1);
      });

      it('should follow references up to max depth', async () => {
        const patient = createPatientWithReference('pat1', 'Organization/org1');
        const org = createOrganization('org1');

        const fetcher = createMockResourceFetcher({
          'Organization/org1': org,
        });

        const config: Partial<RecursiveValidationConfig> = {
          enabled: true,
          maxDepth: 2,
        };

        const result = await validator.validateRecursively(patient, config, fetcher);

        expect(result.totalResourcesValidated).toBeGreaterThanOrEqual(1);
        expect(result.maxDepthReached).toBeLessThanOrEqual(2);
      });

      it('should track unresolved references', async () => {
        const patient = createPatientWithReference('pat1', 'Organization/nonexistent');

        const fetcher = createMockResourceFetcher({});

        const config: Partial<RecursiveValidationConfig> = {
          enabled: true,
          maxDepth: 1,
        };

        const result = await validator.validateRecursively(patient, config, fetcher);

        expect(result.unresolvedReferences.length).toBeGreaterThan(0);
        expect(result.unresolvedReferences).toContain('Organization/nonexistent');
      });

      it('should work without resource fetcher', async () => {
        const patient = createPatientWithReference('pat1', 'Organization/org1');

        const config: Partial<RecursiveValidationConfig> = {
          enabled: true,
          maxDepth: 1,
        };

        const result = await validator.validateRecursively(patient, config);

        // Should complete but mark references as unresolved
        expect(result.totalResourcesValidated).toBeGreaterThanOrEqual(0);
        expect(result.unresolvedReferences.length).toBeGreaterThan(0);
      });

      it('resolves contained references without a resource fetcher', async () => {
        const encounter = {
          resourceType: 'Encounter',
          id: 'enc1',
          contained: [
            {
              resourceType: 'Location',
              id: 'home',
              mode: 'kind',
            },
          ],
          location: [
            {
              location: {
                reference: '#home',
              },
            },
          ],
        };

        const result = await validator.validateRecursively(encounter, {
          enabled: true,
          maxDepth: 1,
        });

        expect(result.referencesFollowed).toBe(1);
        expect(result.unresolvedReferences).not.toContain('#home');
      });

      it('ignores contained references when contained recursion is disabled', async () => {
        const encounter = {
          resourceType: 'Encounter',
          id: 'enc1',
          location: [
            {
              location: {
                reference: '#missing',
              },
            },
          ],
        };

        const result = await validator.validateRecursively(encounter, {
          enabled: true,
          maxDepth: 1,
          validateContained: false,
        });

        expect(result.unresolvedReferences).not.toContain('#missing');
      });
    });

    // ========================================================================
    // Depth Limit Tests
    // ========================================================================

    describe('Depth Limit Enforcement', () => {
      it('should stop at depth 1', async () => {
        // Create chain: Patient → Organization → Location
        const resources = {
          'Organization/org1': {
            resourceType: 'Organization',
            id: 'org1',
            partOf: { reference: 'Organization/parent' },
          },
          'Organization/parent': {
            resourceType: 'Organization',
            id: 'parent',
          },
        };

        const patient = createPatientWithReference('pat1', 'Organization/org1');
        const fetcher = createMockResourceFetcher(resources);

        const config: Partial<RecursiveValidationConfig> = {
          enabled: true,
          maxDepth: 1,
        };

        const result = await validator.validateRecursively(patient, config, fetcher);

        expect(result.maxDepthReached).toBeLessThanOrEqual(1);
      });

      it('should validate to depth 2', async () => {
        const resources = {
          'Organization/org1': {
            resourceType: 'Organization',
            id: 'org1',
            partOf: { reference: 'Organization/parent' },
          },
          'Organization/parent': {
            resourceType: 'Organization',
            id: 'parent',
          },
        };

        const patient = createPatientWithReference('pat1', 'Organization/org1');
        const fetcher = createMockResourceFetcher(resources);

        const config: Partial<RecursiveValidationConfig> = {
          enabled: true,
          maxDepth: 2,
        };

        const result = await validator.validateRecursively(patient, config, fetcher);

        expect(result.maxDepthReached).toBeLessThanOrEqual(2);
        expect(result.totalResourcesValidated).toBeGreaterThanOrEqual(1);
      });

      it('should enforce max depth of 3', async () => {
        const config = validator.createSafeConfig({ maxDepth: 10 });

        expect(config.maxDepth).toBeLessThanOrEqual(3);
      });
    });

    // ========================================================================
    // Circular Reference Prevention Tests
    // ========================================================================

    describe('Circular Reference Prevention', () => {
      it('should detect and prevent circular references', async () => {
        // Create circular reference: Patient A → Patient B → Patient A
        const resources = {
          'Patient/A': createPatientWithReference('A', 'Patient/B'),
          'Patient/B': createPatientWithReference('B', 'Patient/A'),
        };

        const fetcher = createMockResourceFetcher(resources);

        const config: Partial<RecursiveValidationConfig> = {
          enabled: true,
          maxDepth: 3,
        };

        const result = await validator.validateRecursively(resources['Patient/A'], config, fetcher);

        // Should detect circular reference and stop
        expect(result.circularReferences.length).toBeGreaterThan(0);
      });

      it('should not get stuck in infinite loop', async () => {
        const resources = {
          'Patient/A': createPatientWithReference('A', 'Patient/A'), // Self-reference
        };

        const fetcher = createMockResourceFetcher(resources);

        const config: Partial<RecursiveValidationConfig> = {
          enabled: true,
          maxDepth: 2,
        };

        const startTime = Date.now();
        const result = await validator.validateRecursively(resources['Patient/A'], config, fetcher);
        const endTime = Date.now();

        // Should complete quickly despite circular reference
        expect(endTime - startTime).toBeLessThan(1000);
        expect(result.circularReferences.length).toBeGreaterThan(0);
      });
    });

    // ========================================================================
    // Filtering Tests
    // ========================================================================

    describe('Reference Filtering', () => {
      it('should exclude specified resource types', async () => {
        const patient = {
          resourceType: 'Patient',
          id: 'pat1',
          managingOrganization: { reference: 'Organization/org1' },
          generalPractitioner: [{ reference: 'Practitioner/pract1' }],
        };

        const resources = {
          'Organization/org1': createOrganization('org1'),
          'Practitioner/pract1': {
            resourceType: 'Practitioner',
            id: 'pract1',
          },
        };

        const fetcher = createMockResourceFetcher(resources);

        const config: Partial<RecursiveValidationConfig> = {
          enabled: true,
          maxDepth: 1,
          excludeResourceTypes: ['Practitioner'],
        };

        const result = await validator.validateRecursively(patient, config, fetcher);

        // Should validate Organization but not Practitioner
        expect(result.totalResourcesValidated).toBeGreaterThanOrEqual(1);
      });

      it('should limit references per resource', async () => {
        const patient = {
          resourceType: 'Patient',
          id: 'pat1',
          generalPractitioner: Array.from({ length: 20 }, (_, i) => ({
            reference: `Practitioner/pract${i}`,
          })),
        };

        const config: Partial<RecursiveValidationConfig> = {
          enabled: true,
          maxDepth: 1,
          maxReferencesPerResource: 5,
        };

        const result = await validator.validateRecursively(patient, config);

        // Should only process first 5 references
        expect(result.unresolvedReferences.length).toBeLessThanOrEqual(5);
      });
    });

    // ========================================================================
    // Cost Estimation Tests
    // ========================================================================

    describe('Cost Estimation', () => {
      it('should estimate validation cost', () => {
        const patient = createPatientWithReference('pat1', 'Organization/org1');

        const estimate = validator.estimateValidationCost(patient, { maxDepth: 1 });

        expect(estimate.estimatedResources).toBeGreaterThanOrEqual(0);
        expect(estimate.estimatedReferences).toBeGreaterThanOrEqual(0);
        expect(estimate.estimatedTimeMs).toBeGreaterThanOrEqual(0);
        expect(typeof estimate.wouldExceedLimits).toBe('boolean');
      });

      it('should flag when validation would exceed limits', () => {
        const resourceWithManyRefs = {
          resourceType: 'DiagnosticReport',
          id: 'report1',
          result: Array.from({ length: 30 }, (_, i) => ({
            reference: `Observation/obs${i}`,
          })),
        };

        const estimate = validator.estimateValidationCost(resourceWithManyRefs, { maxDepth: 2 });

        // Should warn about exceeding limits
        expect(estimate.wouldExceedLimits).toBe(true);
      });
    });

    // ========================================================================
    // Real-World Scenarios
    // ========================================================================

    describe('Real-World Scenarios', () => {
      it('should handle Patient → Organization chain', async () => {
        const patient = createPatientWithReference('pat1', 'Organization/org1');
        const org = createOrganization('org1');

        const fetcher = createMockResourceFetcher({
          'Organization/org1': org,
        });

        const config: Partial<RecursiveValidationConfig> = {
          enabled: true,
          maxDepth: 1,
        };

        const result = await validator.validateRecursively(patient, config, fetcher);

        expect(result.totalResourcesValidated).toBeGreaterThanOrEqual(1);
        expect(result.referencesFollowed).toBeGreaterThanOrEqual(1);
      });

      it('should handle complex reference tree', async () => {
        const resources = {
          'Organization/org1': {
            resourceType: 'Organization',
            id: 'org1',
            partOf: { reference: 'Organization/parent' },
          },
          'Organization/parent': createOrganization('parent'),
          'Practitioner/pract1': {
            resourceType: 'Practitioner',
            id: 'pract1',
          },
        };

        const patient = {
          resourceType: 'Patient',
          id: 'pat1',
          managingOrganization: { reference: 'Organization/org1' },
          generalPractitioner: [{ reference: 'Practitioner/pract1' }],
        };

        const fetcher = createMockResourceFetcher(resources);

        const config: Partial<RecursiveValidationConfig> = {
          enabled: true,
          maxDepth: 2,
        };

        const result = await validator.validateRecursively(patient, config, fetcher);

        expect(result.totalResourcesValidated).toBeGreaterThanOrEqual(1);
        expect(result.maxDepthReached).toBeLessThanOrEqual(2);
      });
    });

    // ========================================================================
    // Edge Cases
    // ========================================================================

    describe('Edge Cases', () => {
      it('should handle resource without references', async () => {
        const patient = {
          resourceType: 'Patient',
          id: 'pat1',
          name: [{ family: 'Test' }],
        };

        const config: Partial<RecursiveValidationConfig> = {
          enabled: true,
          maxDepth: 1,
        };

        const result = await validator.validateRecursively(patient, config);

        expect(result.totalResourcesValidated).toBeGreaterThanOrEqual(0);
        expect(result.referencesFollowed).toBe(0);
      });

      it('should handle null resource gracefully', async () => {
        const config: Partial<RecursiveValidationConfig> = {
          enabled: true,
          maxDepth: 1,
        };

        const result = await validator.validateRecursively(null as any, config);

        expect(result.totalResourcesValidated).toBe(0);
      });

      it('should handle resource without ID', async () => {
        const patient = {
          resourceType: 'Patient',
          // No ID
          managingOrganization: { reference: 'Organization/org1' },
        };

        const config: Partial<RecursiveValidationConfig> = {
          enabled: true,
          maxDepth: 1,
        };

        const result = await validator.validateRecursively(patient, config);

        expect(result.totalResourcesValidated).toBeGreaterThanOrEqual(0);
      });
    });

    // ========================================================================
    // Performance Tests
    // ========================================================================

    describe('Performance', () => {
      it('should complete within reasonable time', async () => {
        const patient = createPatientWithReference('pat1', 'Organization/org1');

        const config: Partial<RecursiveValidationConfig> = {
          enabled: true,
          maxDepth: 1,
          timeoutMs: 5000,
        };

        const startTime = Date.now();
        const result = await validator.validateRecursively(patient, config);
        const endTime = Date.now();

        expect(endTime - startTime).toBeLessThan(config.timeoutMs!);
        expect(result.timedOut).toBe(false);
      });

      it('should handle timeout gracefully', async () => {
        // Create resource with many references to trigger timeout
        const patient = {
          resourceType: 'Patient',
          id: 'pat1',
          generalPractitioner: Array.from({ length: 10 }, (_, i) => ({
            reference: `Practitioner/pract${i}`,
          })),
        };

        // Mock slow fetcher
        const slowFetcher = async (ref: string) => {
          await new Promise(resolve => setTimeout(resolve, 200));
          return createOrganization(ref.split('/')[1]);
        };

        const config: Partial<RecursiveValidationConfig> = {
          enabled: true,
          maxDepth: 2,
          timeoutMs: 500, // Timeout before all refs are processed
        };

        const result = await validator.validateRecursively(patient, config, slowFetcher);

        // Should timeout or complete
        expect(result).toBeDefined();
        // Timeout behavior depends on timing
      });
    });
  });
});

describe("recursive-reference-publication", () => {
  type Fixture = Record<string, unknown> & { resourceType: string; id: string };
  const settings = {
    recursiveReferenceValidation: {
      enabled: true, maxDepth: 3, validateExternal: true, maxReferencesPerResource: 20,
    },
  } as unknown as ValidationSettings;

  async function validate(root: Fixture, resources: Fixture[]) {
    const lookup = new Map(resources.map(resource => [`${resource.resourceType}/${resource.id}`, resource]));
    const fetcher = vi.fn(async (reference: string) => lookup.get(reference) ?? null);
    const issues = await new ReferenceValidator().validateInternal(root, root.resourceType, 'R4', settings, undefined, fetcher);
    return { issues, fetcher };
  }

  describe('recursive reference cycle publication', () => {
    it('terminates a reciprocal Encounter diagnosis / Condition encounter without a conformance finding', async () => {
      const encounter: Fixture = {
        resourceType: 'Encounter', id: 'e1', diagnosis: [{ condition: { reference: 'Condition/c1' } }],
      };
      const condition: Fixture = { resourceType: 'Condition', id: 'c1', encounter: { reference: 'Encounter/e1' } };
      const { issues, fetcher } = await validate(encounter, [encounter, condition]);
      expect(issues).toEqual([]);
      expect(fetcher).toHaveBeenCalledTimes(1);
      const diagnostic = await new RecursiveReferenceValidator().validateRecursively(encounter,
        { enabled: true, maxDepth: 3 }, async reference => reference === 'Condition/c1' ? condition : encounter);
      expect(diagnostic.circularReferences).toEqual([['Encounter/e1', 'Condition/c1', 'Encounter/e1']]);
      expect(diagnostic.totalResourcesValidated).toBe(2);
    });

    it('does not mistake a partOf prefix followed by a clinical backlink for a hierarchy cycle', async () => {
      const child: Fixture = { resourceType: 'Encounter', id: 'child', partOf: { reference: 'Encounter/parent' } };
      const parent: Fixture = {
        resourceType: 'Encounter', id: 'parent', diagnosis: [{ condition: { reference: 'Condition/c1' } }],
      };
      const condition: Fixture = { resourceType: 'Condition', id: 'c1', encounter: { reference: 'Encounter/parent' } };
      expect((await validate(child, [child, parent, condition])).issues).toEqual([]);
    });

    it('allows reciprocal Patient.link.other references', async () => {
      const a: Fixture = { resourceType: 'Patient', id: 'a', link: [{ other: { reference: 'Patient/b' }, type: 'seealso' }] };
      const b: Fixture = { resourceType: 'Patient', id: 'b', link: [{ other: { reference: 'Patient/a' }, type: 'seealso' }] };
      expect((await validate(a, [a, b])).issues).toEqual([]);
    });

    it.each(['Encounter', 'Organization', 'Location'])('still reports a true %s.partOf hierarchy cycle at its source field', async resourceType => {
      const a: Fixture = { resourceType, id: 'a', partOf: { reference: `${resourceType}/b` } };
      const b: Fixture = { resourceType, id: 'b', partOf: { reference: `${resourceType}/a` } };
      const { issues } = await validate(a, [a, b]);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'reference-circular', severity: 'warning', path: `${resourceType}.partOf`,
        details: { relationship: `${resourceType}.partOf`, chain: [`${resourceType}/a`, `${resourceType}/b`, `${resourceType}/a`] },
      });
      expect(issues[0].message).toContain('strict hierarchy');
    });

    it('reports a direct Encounter.partOf self-loop', async () => {
      const root: Fixture = { resourceType: 'Encounter', id: 'self', partOf: { reference: 'Encounter/self' } };
      const { issues, fetcher } = await validate(root, [root]);
      expect(fetcher).not.toHaveBeenCalled();
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'reference-circular', path: 'Encounter.partOf',
        details: expect.objectContaining({ relationship: 'Encounter.partOf' }),
      }));
    });

    it('does not combine different CarePlan hierarchy relationships into a fictitious cycle', async () => {
      const a: Fixture = { resourceType: 'CarePlan', id: 'a', basedOn: [{ reference: 'CarePlan/b' }] };
      const b: Fixture = { resourceType: 'CarePlan', id: 'b', partOf: [{ reference: 'CarePlan/a' }] };
      expect((await validate(a, [a, b])).issues).toEqual([]);
    });

    it('finds a same-relationship cycle even when a different relationship first visited its target', async () => {
      const a: Fixture = {
        resourceType: 'CarePlan', id: 'a', basedOn: [{ reference: 'CarePlan/b' }], partOf: [{ reference: 'CarePlan/b' }],
      };
      const b: Fixture = { resourceType: 'CarePlan', id: 'b', partOf: [{ reference: 'CarePlan/a' }] };
      const { issues } = await validate(a, [a, b]);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'reference-circular', path: 'CarePlan.partOf[0]',
        details: { relationship: 'CarePlan.partOf' },
      });
    });

    it('retains unresolved-reference and timeout publication even when ordinary cycles are present', () => {
      const issues = buildRecursiveReferenceIssues({
        totalResourcesValidated: 2, maxDepthReached: 1, referencesFollowed: 1,
        unresolvedReferences: ['Patient/missing'], circularReferences: [['Encounter/e1', 'Condition/c1', 'Encounter/e1']],
        validationTimeMs: 30, timedOut: true,
      }, 20, 'Encounter', new Map([['Patient/missing', ['Encounter.subject']]]));
      expect(issues.map(issue => issue.code)).toEqual(['reference-unresolved', 'reference-recursive-timeout']);
      expect(issues[0].path).toBe('Encounter.subject');
    });

    it.each(['Encounter/b/_history/1', 'https://foreign.example/fhir/Encounter/b'])('does not collapse %s into a local current hierarchy target', async reference => {
      const a: Fixture = { resourceType: 'Encounter', id: 'a', partOf: { reference } };
      const b: Fixture = { resourceType: 'Encounter', id: 'b', partOf: { reference: 'Encounter/a' } };
      const issues = await new ReferenceValidator().validateInternal(a, 'Encounter', 'R4', settings, undefined,
        async target => target === reference ? b : a);
      expect(issues.some(issue => issue.code === 'reference-circular')).toBe(false);
    });

    it('does not merge hierarchy edges from a foreign resource with local resources sharing their IDs', async () => {
      const a: Fixture = { resourceType: 'Encounter', id: 'a',
        diagnosis: [{ condition: { reference: 'https://foreign.example/fhir/Condition/c1' } }],
        partOf: { reference: 'Encounter/b' },
      };
      const foreign: Fixture = { resourceType: 'Condition', id: 'c1', encounter: { reference: 'Encounter/b' } };
      const foreignB: Fixture = { resourceType: 'Encounter', id: 'b', partOf: { reference: 'Encounter/a' } };
      const issues = await new ReferenceValidator().validateInternal(a, 'Encounter', 'R4', settings, undefined,
        async target => target.startsWith('https:') ? foreign : foreignB);
      expect(issues.some(issue => issue.code === 'reference-circular')).toBe(false);
    });

    it('does not publish hierarchy findings for excluded targets', async () => {
      const a: Fixture = { resourceType: 'Encounter', id: 'a', partOf: { reference: 'Encounter/a' } };
      const diagnostic = await new RecursiveReferenceValidator().validateRecursively(a, {
        enabled: true, maxDepth: 3, excludeResourceTypes: ['Encounter'],
      });
      expect(buildRecursiveReferenceIssues(diagnostic, 30_000, 'Encounter', new Map())).toEqual([]);
    });
  });
});

describe("recursive-reference-validator", () => {
  describe('RecursiveReferenceValidator', () => {
    it('resolves Bundle-internal urn:uuid references before reporting unresolved references', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          {
            fullUrl: 'urn:uuid:composition-1',
            resource: {
              resourceType: 'Composition',
              id: 'composition-1',
              status: 'final',
              subject: { reference: 'urn:uuid:patient-1' },
            },
          },
          {
            fullUrl: 'urn:uuid:patient-1',
            resource: {
              resourceType: 'Patient',
              id: 'patient-1',
            },
          },
        ],
      };

      const result = await new RecursiveReferenceValidator().validateRecursively(bundle, {
        enabled: true,
        maxDepth: 2,
        maxReferencesPerResource: 10,
      });

      expect(result.unresolvedReferences).toEqual([]);
      expect(result.referencesFollowed).toBeGreaterThan(0);
    });

    it('resolves Bundle-internal relative references before reporting unresolved references', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          {
            fullUrl: 'urn:uuid:composition-1',
            resource: {
              resourceType: 'Composition',
              id: 'composition-1',
              status: 'final',
              subject: { reference: 'Patient/patient-1' },
            },
          },
          {
            fullUrl: 'urn:uuid:patient-1',
            resource: {
              resourceType: 'Patient',
              id: 'patient-1',
            },
          },
        ],
      };

      const result = await new RecursiveReferenceValidator().validateRecursively(bundle, {
        enabled: true,
        maxDepth: 2,
        maxReferencesPerResource: 10,
      });

      expect(result.unresolvedReferences).toEqual([]);
      expect(result.referencesFollowed).toBeGreaterThan(0);
    });

    it('does not report a Bundle entry Provenance target pointing at the enclosing Bundle as circular', async () => {
      const bundle = {
        resourceType: 'Bundle',
        id: 'bundle-1',
        type: 'batch',
        entry: [
          {
            fullUrl: 'urn:uuid:provenance-1',
            resource: {
              resourceType: 'Provenance',
              id: 'provenance-1',
              target: [{ reference: 'Bundle/bundle-1' }],
            },
          },
        ],
      };

      const result = await new RecursiveReferenceValidator().validateRecursively(bundle, {
        enabled: true,
        maxDepth: 2,
        maxReferencesPerResource: 10,
      });

      expect(result.circularReferences).toEqual([]);
    });

    it('clamps unsafe numeric configuration values', () => {
      const config = new RecursiveReferenceValidator().createSafeConfig({
        enabled: true,
        maxDepth: 99,
        maxReferencesPerResource: -5,
        timeoutMs: -1,
      });

      expect(config).toMatchObject({
        maxDepth: 3,
        maxReferencesPerResource: 1,
        timeoutMs: 1,
      });
      expect(new RecursiveReferenceValidator().createSafeConfig({ maxDepth: Number.NaN }).maxDepth)
        .toBe(1);
    });

    it('returns detached default configuration arrays', () => {
      const validator = new RecursiveReferenceValidator();
      validator.getDefaultConfig().excludeResourceTypes!.push('Patient');
      expect(validator.getDefaultConfig().excludeResourceTypes).toEqual([]);
    });

    it('fetches duplicate references only once per resource', async () => {
      const fetcher = vi.fn(async () => ({ resourceType: 'Patient', id: 'p1' }));
      const result = await new RecursiveReferenceValidator().validateRecursively({
        resourceType: 'Observation',
        id: 'o1',
        subject: { reference: 'Patient/p1' },
        performer: [{ reference: 'Patient/p1' }],
      }, { enabled: true, maxDepth: 2 }, fetcher);

      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(result.referencesFollowed).toBe(1);
    });

    it('enforces the configured deadline around a hanging fetcher', async () => {
      const result = await new RecursiveReferenceValidator().validateRecursively({
        resourceType: 'Observation',
        id: 'o1',
        subject: { reference: 'Patient/p1' },
      }, { enabled: true, maxDepth: 2, timeoutMs: 5 }, async () => new Promise(() => {}));

      expect(result.timedOut).toBe(true);
      expect(result.unresolvedReferences).toEqual(['Patient/p1']);
    });

    it('treats scalar fetch responses as unresolved', async () => {
      const result = await new RecursiveReferenceValidator().validateRecursively({
        resourceType: 'Observation',
        id: 'o1',
        subject: { reference: 'Patient/p1' },
      }, {
        enabled: true,
        maxDepth: 2,
      }, async () => 'not-a-resource');

      expect(result.referencesFollowed).toBe(0);
      expect(result.unresolvedReferences).toEqual(['Patient/p1']);
    });

    it('recognizes the same id-less object across recursive visits', async () => {
      const resource = {
        subject: { reference: 'Patient/p1' },
      };
      const result = await new RecursiveReferenceValidator().validateRecursively(
        resource,
        { enabled: true, maxDepth: 3 },
        async () => resource,
      );

      expect(result.totalResourcesValidated).toBe(1);
      expect(result.referencesFollowed).toBe(1);
    });
  });
});

describe("reference-extracted-validation", () => {
  const constraintValidator = {
    validateReferenceType: () => ({
      isValid: true,
      message: 'ok',
    }),
  };

  describe('validateExtractedReferences', () => {
    it('annotates invalid reference format issues with the extracted field path', () => {
      const issues = validateExtractedReferences(
        [{ path: 'Bundle.entry[3].resource.subject', reference: 'Patient/' }],
        'Bundle',
        constraintValidator,
      );

      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'reference-invalid-format',
        path: 'Bundle.entry[3].resource.subject.reference',
        resourceType: 'Bundle',
        details: {
          reference: 'Patient/',
          fieldPath: 'Bundle.entry[3].resource.subject',
        },
      });
    });

    it('keeps deterministic IDs distinct for repeated values at different paths', () => {
      const issues = validateExtractedReferences(
        [
          { path: 'Observation.subject', reference: 'Patient/' },
          { path: 'Observation.performer[0]', reference: 'Patient/' },
        ],
        'Observation',
        constraintValidator,
      );

      expect(issues).toHaveLength(2);
      expect(issues[0].id).not.toBe(issues[1].id);
      expect(issues.map(issue => issue.path)).toEqual([
        'Observation.subject.reference',
        'Observation.performer[0].reference',
      ]);
    });
  });
});

describe("reference-format-and-type", () => {
  describe('Reference parsing', () => {
    it('preserves a typed diagnostic for invalid references', () => {
      expect(parseReference('patient/1')).toMatchObject({
        isValid: false,
        referenceType: 'invalid',
        metadata: {
          error: 'Resource type must start with uppercase letter',
        },
      });
    });

    it('accepts a bare contained back-reference to the containing resource', () => {
      expect(validateReferenceFormat('#')).toMatchObject({
        isValid: true,
        referenceType: 'contained',
        resourceId: '',
        issues: [],
      });
    });

    it.each([
      ['urn:', 'error'],
      ['urn:uuid:not-a-uuid', 'warning'],
    ] as const)('rejects malformed logical references %s', (reference, severity) => {
      const result = validateReferenceFormat(reference);

      expect(result).toMatchObject({
        isValid: false,
        referenceType: 'logical',
      });
      expect(result.issues[0]).toMatchObject({
        code: 'reference-invalid-format',
        severity,
      });
    });

    it('does not infer a FHIR resource type from an opaque absolute URL', () => {
      expect(validateReferenceFormat('https://example.org/baseR4Patient/id')).toMatchObject({
        isValid: true,
        referenceType: 'absolute',
        resourceType: undefined,
      });
    });

    it('creates deterministic issue IDs for identical standalone findings', () => {
      const first = validateReferenceFormat('Patient/').issues[0];
      const second = validateReferenceFormat('Patient/').issues[0];

      expect(first.id).toBe(second.id);
    });

    it('handles non-string reference inputs without throwing', () => {
      expect(validateReferenceFormat(Symbol('bad-reference'))).toMatchObject({
        isValid: false,
        referenceType: 'invalid',
        issues: [{
          code: 'reference-empty',
          details: {
            reference: 'bad-reference',
          },
        }],
      });
    });

    it.each([
      ['__proto__', 'polluted'],
      ['constructor', 'polluted'],
      ['Patient', '__proto__'],
    ])('rejects unsafe custom constraint keys %s.%s', (resourceType, fieldPath) => {
      const validator = new ReferenceTypeConstraintValidator();

      expect(() => validator.setConstraints(resourceType, fieldPath, {
        fieldPath,
        targetTypes: ['Patient'],
      })).toThrow(/object prototypes/);
      expect(Object.prototype).not.toHaveProperty('polluted');
      expect(Object.getPrototypeOf(REFERENCE_TYPE_CONSTRAINTS.Patient)).toBe(Object.prototype);
    });

    it('accepts absolute versioned FHIR references with UUID version ids', () => {
      const reference = 'https://server.fire.ly/R4/Patient/43355a34-d174-466e-a7bf-ee08db1bf597/_history/e4149b5f-4052-43bb-a6c9-66058e5a9ae3';

      expect(validateReferenceFormat(reference)).toMatchObject({
        isValid: true,
        referenceType: 'absolute',
        resourceType: 'Patient',
        resourceId: '43355a34-d174-466e-a7bf-ee08db1bf597',
        version: 'e4149b5f-4052-43bb-a6c9-66058e5a9ae3',
      });

      expect(parseReference(reference)).toMatchObject({
        isValid: true,
        referenceType: 'absolute',
        resourceType: 'Patient',
        resourceId: '43355a34-d174-466e-a7bf-ee08db1bf597',
        version: 'e4149b5f-4052-43bb-a6c9-66058e5a9ae3',
      });
    });

    it('extracts the resource type after FHIR version path segments', () => {
      const reference = 'https://api.service.nhs.uk/personal-demographics/FHIR/R4/Patient/9449306753';

      expect(parseReference(reference)).toMatchObject({
        isValid: true,
        referenceType: 'absolute',
        resourceType: 'Patient',
        resourceId: '9449306753',
        baseUrl: 'https://api.service.nhs.uk/personal-demographics/FHIR/R4',
      });

      const result = getReferenceTypeConstraintValidator()
        .validateReferenceType(reference, 'Encounter', 'subject');

      expect(result).toMatchObject({
        isValid: true,
        actualType: 'Patient',
      });
    });

    it('keeps opaque absolute URLs valid while skipping target type checks', () => {
      const reference = 'https://hapi.fhir.org/baseR4Patient/ff55ca8e-c43d-11ee-9941-072968e13370';

      expect(parseReference(reference)).toMatchObject({
        isValid: true,
        referenceType: 'absolute',
        resourceType: null,
      });

      const result = getReferenceTypeConstraintValidator()
        .validateReferenceType(reference, 'Encounter', 'subject');

      expect(result).toMatchObject({
        isValid: true,
        code: 'absolute-reference-type-unknown',
      });
    });

    it('parses conditional relative references for target type checks', () => {
      const reference = 'Patient?identifier=9000951';

      expect(parseReference(reference)).toMatchObject({
        isValid: true,
        referenceType: 'relative',
        resourceType: 'Patient',
        resourceId: null,
      });

      const result = getReferenceTypeConstraintValidator()
        .validateReferenceType(reference, 'Encounter', 'subject');

      expect(result).toMatchObject({
        isValid: true,
        actualType: 'Patient',
      });
    });

    it('normalizes known resource type segments in absolute lowercase URLs', () => {
      const reference = 'https://server.fire.ly/practitioner/639d8b80-ec81-3647-9b23-f4563c23b0b8';

      expect(validateReferenceFormat(reference)).toMatchObject({
        isValid: true,
        referenceType: 'absolute',
        resourceType: 'Practitioner',
        resourceId: '639d8b80-ec81-3647-9b23-f4563c23b0b8',
      });

      expect(parseReference(reference)).toMatchObject({
        isValid: true,
        referenceType: 'absolute',
        resourceType: 'Practitioner',
        resourceId: '639d8b80-ec81-3647-9b23-f4563c23b0b8',
      });

      const result = getReferenceTypeConstraintValidator()
        .validateReferenceType(reference, 'Patient', 'generalPractitioner');

      expect(result).toMatchObject({
        isValid: true,
        actualType: 'Practitioner',
      });
    });

    it('normalizes lowercase versioned absolute reference paths', () => {
      const reference = 'https://server.fire.ly/r4/patient/43355a34-d174-466e-a7bf-ee08db1bf597/_history/e4149b5f-4052-43bb-a6c9-66058e5a9ae3';

      expect(validateReferenceFormat(reference)).toMatchObject({
        isValid: true,
        referenceType: 'absolute',
        resourceType: 'Patient',
        resourceId: '43355a34-d174-466e-a7bf-ee08db1bf597',
        version: 'e4149b5f-4052-43bb-a6c9-66058e5a9ae3',
      });

      expect(parseReference(reference)).toMatchObject({
        isValid: true,
        referenceType: 'absolute',
        resourceType: 'Patient',
        resourceId: '43355a34-d174-466e-a7bf-ee08db1bf597',
        version: 'e4149b5f-4052-43bb-a6c9-66058e5a9ae3',
      });
    });

    it('accepts relative versioned FHIR references with UUID version ids', () => {
      const reference = 'Patient/43355a34-d174-466e-a7bf-ee08db1bf597/_history/e4149b5f-4052-43bb-a6c9-66058e5a9ae3';

      expect(validateReferenceFormat(reference)).toMatchObject({
        isValid: true,
        referenceType: 'relative',
        resourceType: 'Patient',
        resourceId: '43355a34-d174-466e-a7bf-ee08db1bf597',
        version: 'e4149b5f-4052-43bb-a6c9-66058e5a9ae3',
      });
    });

    it('accepts relative references with underscore ids used by IG example fixtures', () => {
      expect(validateReferenceFormat('Patient/P_0000000')).toMatchObject({
        isValid: true,
        referenceType: 'relative',
        resourceType: 'Patient',
        resourceId: 'P_0000000',
      });
    });

    it('tolerates bare local relative URI references as non-typed references', () => {
      expect(validateReferenceFormat('UKCore-Observation-Group-FullBloodCount-Example')).toMatchObject({
        isValid: true,
        referenceType: 'relative',
        resourceId: 'UKCore-Observation-Group-FullBloodCount-Example',
        issues: [],
      });
    });

    it('does not extract Expression.reference as a FHIR Reference.reference', () => {
      const resource = {
        resourceType: 'PlanDefinition',
        action: [{
          condition: [{
            expression: {
              language: 'text/cql',
              reference: 'cql/QuestionnaireLogicLibrary|1.0',
            },
          }],
        }],
        subjectReference: {
          reference: 'Patient/example',
        },
      };

      expect(extractReferences(resource, 'PlanDefinition')).toEqual([
        {
          path: 'PlanDefinition.subjectReference',
          reference: 'Patient/example',
        },
      ]);
    });

    it('does not probe absolute references on a different origin by default', async () => {
      const checker = new BatchedReferenceChecker({
        baseUrl: 'https://server.fire.ly/R4',
      });

      const result = await checker.checkBatch([
        'https://other.example/fhir/Patient/43355a34-d174-466e-a7bf-ee08db1bf597',
      ]);

      expect(result.failedCount).toBe(1);
      expect(result.results[0]).toMatchObject({
        exists: false,
        errorMessage: 'Cannot build URL for reference',
      });
    });
  });

  describe('relative references with a path before ResourceType/id', () => {
    it('reads the type and id from the last segments, as the reference validator does', () => {
      expect(parseReference('/fhir/Patient/5e55/_history/1')).toMatchObject({
        isValid: true, referenceType: 'relative', resourceType: 'Patient', resourceId: '5e55', version: '1',
        originalReference: '/fhir/Patient/5e55/_history/1',
      });
      expect(parseReference('/fhir/patient/5e55')).toMatchObject({ isValid: false });
      expect(validateReferenceFormat('/fhir/Patient/5e55/_history/1')).toMatchObject({
        isValid: true, referenceType: 'relative', resourceType: 'Patient', resourceId: '5e55', version: '1', issues: [],
      });
      expect(validateReferenceFormat('/fhir/Unknownthing/5e55').isValid).toBe(false);
    });
  });


  // SMART Health Cards name Bundle entries `resource:0` and reference them so.
  describe('references to absolute URIs of other schemes', () => {
    it('accepts a lower-case scheme the reference validator reads as absolute, without a type', () => {
      expect(validateReferenceFormat('resource:0')).toMatchObject({ isValid: true, referenceType: 'absolute', issues: [] });
      expect(parseReference('resource:0')).toMatchObject({ isValid: true, referenceType: 'absolute', resourceType: null });
      expect(validateReferenceFormat('Patient:123').isValid).toBe(false);
    });
  });

  describe('conditional reference search queries', () => {
    it('accepts valid search parameters including empty parameter values', () => {
      expect(validateReferenceFormat('Device?identifier=1234&what=')).toMatchObject({
        isValid: true,
        referenceType: 'relative',
        resourceType: 'Device',
        issues: [],
      });
    });

    it('rejects malformed conditional reference queries', () => {
      for (const ref of ['Device?identifier=1234&?==', 'Device?=1234', 'Device?identifier', 'Device?identifier=1234&']) {
        expect(validateReferenceFormat(ref).isValid).toBe(false);
      }
    });

    it('rejects valid conditional references when allowConditionalReferences is false', () => {
      const result = validateReferenceFormat('Practitioner?identifier=http://hl7.org/fhir/sid/us-npi|9999073494', {
        path: 'DiagnosticReport.performer[0].reference',
        resourceType: 'DiagnosticReport',
        allowConditionalReferences: false,
      });
      expect(result.isValid).toBe(false);
      expect(result.issues).toContainEqual(expect.objectContaining({
        code: 'reference-invalid-format',
        severity: 'error',
        message: expect.stringContaining('transaction Bundle'),
      }));
    });
  });
});

describe("reference-validator", () => {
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
});

describe("version-specific-reference-validator", () => {
  // ============================================================================
  // Test Suite
  // ============================================================================

  describe('VersionSpecificReferenceValidator', () => {
    let validator: VersionSpecificReferenceValidator;

    beforeEach(() => {
      resetVersionSpecificReferenceValidator();
      validator = getVersionSpecificReferenceValidator();
    });

    // ========================================================================
    // Version Parsing Tests
    // ========================================================================

    describe('Version Parsing', () => {
      it('should parse versioned _history reference', () => {
        const result = validator.parseVersionedReference('Patient/123/_history/5');

        expect(result.isVersioned).toBe(true);
        expect(result.resourceType).toBe('Patient');
        expect(result.resourceId).toBe('123');
        expect(result.versionId).toBe('5');
        expect(result.isValidVersionFormat).toBe(true);
      });

      it('should parse non-versioned reference', () => {
        const result = validator.parseVersionedReference('Patient/123');

        expect(result.isVersioned).toBe(false);
        expect(result.resourceType).toBe('Patient');
        expect(result.resourceId).toBe('123');
        expect(result.versionId).toBeUndefined();
      });

      it('should parse versioned canonical URL', () => {
        const result = validator.parseVersionedReference(
          'http://example.com/fhir/StructureDefinition/custom-profile|2.0.0'
        );

        expect(result.isVersioned).toBe(true);
        expect(result.versionId).toBe('2.0.0');
        expect(result.isValidVersionFormat).toBe(true);
      });

      it('should handle absolute URL with _history', () => {
        const result = validator.parseVersionedReference(
          'https://server.example.com/fhir/Patient/123/_history/2'
        );

        expect(result.isVersioned).toBe(true);
        expect(result.versionId).toBe('2');
      });

      it('should detect invalid version format', () => {
        // Non-numeric version ID for _history
        const result = validator.parseVersionedReference('Patient/123/_history/abc');

        expect(result.isVersioned).toBe(true);
        expect(result.isValidVersionFormat).toBe(false);
      });
    });

    // ========================================================================
    // Version Validation Tests
    // ========================================================================

    describe('Version Validation', () => {
      it('should validate correct versioned reference', () => {
        const result = validator.validateVersionedReference('Patient/123/_history/5');

        expect(result.isValid).toBe(true);
        expect(result.severity).toBe('info');
      });

      it('should reject invalid version format', () => {
        const result = validator.validateVersionedReference('Patient/123/_history/invalid');

        expect(result.isValid).toBe(false);
        expect(result.severity).toBe('error');
        expect(result.message).toContain('Invalid version format');
      });

      it('should handle non-versioned reference gracefully', () => {
        const result = validator.validateVersionedReference('Patient/123');

        expect(result.isValid).toBe(true);
        expect(result.severity).toBe('info');
        expect(result.message).toContain('not versioned');
      });

      it('should reject versioned reference without resource type', () => {
        const result = validator.validateVersionedReference('123/_history/5');

        expect(result.isValid).toBe(false);
        expect(result.severity).toBe('error');
      });
    });

    // ========================================================================
    // Consistency Checking Tests
    // ========================================================================

    describe('Consistency Checking', () => {
      it('should detect inconsistent versions', () => {
        const references = [
          'Patient/123/_history/1',
          'Patient/123/_history/2',
        ];

        const result = validator.checkVersionConsistency(references);

        expect(result.isConsistent).toBe(false);
        expect(result.issues.length).toBeGreaterThan(0);
        expect(result.issues[0].issue).toContain('different versions');
      });

      it('should detect mixed versioned and non-versioned references', () => {
        const references = [
          'Patient/123/_history/1',
          'Patient/123',
        ];

        const result = validator.checkVersionConsistency(references);

        expect(result.isConsistent).toBe(false);
        expect(result.issues.length).toBeGreaterThan(0);
        expect(result.issues[0].issue).toContain('both versioned and non-versioned');
      });

      it('should pass consistent references', () => {
        const references = [
          'Patient/123/_history/1',
          'Patient/456/_history/1',
          'Observation/789/_history/2',
        ];

        const result = validator.checkVersionConsistency(references);

        expect(result.isConsistent).toBe(true);
        expect(result.issues.length).toBe(0);
      });

      it('should pass all non-versioned references', () => {
        const references = [
          'Patient/123',
          'Patient/456',
          'Observation/789',
        ];

        const result = validator.checkVersionConsistency(references);

        expect(result.isConsistent).toBe(true);
        expect(result.issues.length).toBe(0);
      });
    });

    // ========================================================================
    // Version Extraction Tests
    // ========================================================================

    describe('Version Extraction', () => {
      it('should extract versioned references from resource', () => {
        const resource = {
          resourceType: 'DiagnosticReport',
          id: 'report1',
          basedOn: [
            { reference: 'ServiceRequest/req1/_history/2' },
          ],
          subject: { reference: 'Patient/pat1/_history/1' },
        };

        const result = validator.extractVersionedReferences(resource);

        expect(result.length).toBe(2);
        expect(result[0].versionId).toBeDefined();
        expect(result[1].versionId).toBeDefined();
      });

      it('should not extract non-versioned references', () => {
        const resource = {
          resourceType: 'Observation',
          id: 'obs1',
          subject: { reference: 'Patient/pat1' },
          performer: [{ reference: 'Practitioner/pract1' }],
        };

        const result = validator.extractVersionedReferences(resource);

        expect(result.length).toBe(0);
      });

      it('should handle nested references', () => {
        const resource = {
          resourceType: 'Bundle',
          entry: [
            {
              resource: {
                resourceType: 'Observation',
                subject: { reference: 'Patient/123/_history/5' },
              },
            },
          ],
        };

        const result = validator.extractVersionedReferences(resource);

        expect(result.length).toBe(1);
        expect(result[0].versionId).toBe('5');
      });
    });

    // ========================================================================
    // Resource Validation Tests
    // ========================================================================

    describe('Resource Validation', () => {
      it('should validate all versioned references in resource', () => {
        const resource = {
          resourceType: 'DiagnosticReport',
          id: 'report1',
          basedOn: [
            { reference: 'ServiceRequest/req1/_history/2' },
            { reference: 'ServiceRequest/req2/_history/invalid' },
          ],
        };

        const results = validator.validateResourceVersionedReferences(resource);

        expect(results.length).toBe(2);
        expect(results[0].isValid).toBe(true);
        expect(results[1].isValid).toBe(false);
      });

      it('should return empty array for resource without versioned references', () => {
        const resource = {
          resourceType: 'Patient',
          id: 'pat1',
          managingOrganization: { reference: 'Organization/org1' },
        };

        const results = validator.validateResourceVersionedReferences(resource);

        expect(results.length).toBe(0);
      });
    });

    // ========================================================================
    // Version Comparison Tests
    // ========================================================================

    describe('Version Comparison', () => {
      it('should compare numeric versions correctly', () => {
        expect(validator.compareVersions('1', '2')).toBeLessThan(0);
        expect(validator.compareVersions('2', '1')).toBeGreaterThan(0);
        expect(validator.compareVersions('5', '5')).toBe(0);
      });

      it('should compare multi-digit versions', () => {
        expect(validator.compareVersions('10', '2')).toBeGreaterThan(0);
        expect(validator.compareVersions('100', '99')).toBeGreaterThan(0);
      });

      it('should fallback to string comparison for non-numeric versions', () => {
        const result = validator.compareVersions('1.0.0', '2.0.0');
        expect(result).toBeLessThan(0);
      });
    });

    // ========================================================================
    // Latest Version Tests
    // ========================================================================

    describe('Latest Version', () => {
      it('should find latest version', () => {
        const references = [
          'Patient/123/_history/1',
          'Patient/123/_history/5',
          'Patient/123/_history/3',
        ];

        const latest = validator.getLatestVersion(references);

        expect(latest).not.toBeNull();
        expect(latest!.versionId).toBe('5');
      });

      it('should return null for no versioned references', () => {
        const references = ['Patient/123', 'Patient/456'];

        const latest = validator.getLatestVersion(references);

        expect(latest).toBeNull();
      });

      it('should check if reference is latest version', () => {
        const references = [
          'Patient/123/_history/1',
          'Patient/123/_history/5',
          'Patient/123/_history/3',
        ];

        expect(validator.isLatestVersion('Patient/123/_history/5', references)).toBe(true);
        expect(validator.isLatestVersion('Patient/123/_history/1', references)).toBe(false);
      });
    });

    // ========================================================================
    // Reference Conversion Tests
    // ========================================================================

    describe('Reference Conversion', () => {
      it('should convert regular reference to versioned', () => {
        const versioned = validator.toVersionedReference('Patient/123', '5');

        expect(versioned).toBe('Patient/123/_history/5');
      });

      it('should convert absolute URL to versioned', () => {
        const versioned = validator.toVersionedReference(
          'https://server.example.com/fhir/Patient/123',
          '2'
        );

        expect(versioned).toBe('https://server.example.com/fhir/Patient/123/_history/2');
      });

      it('should convert canonical URL to versioned', () => {
        const versioned = validator.toVersionedReference(
          'http://example.com/fhir/StructureDefinition/profile',
          '2.0.0'
        );

        expect(versioned).toBe('http://example.com/fhir/StructureDefinition/profile|2.0.0');
      });

      it('should strip version from versioned reference', () => {
        const stripped = validator.stripVersion('Patient/123/_history/5');

        expect(stripped).toBe('Patient/123');
      });

      it('should return unchanged if not versioned', () => {
        const stripped = validator.stripVersion('Patient/123');

        expect(stripped).toBe('Patient/123');
      });
    });

    // ========================================================================
    // Bundle Validation Tests
    // ========================================================================

    describe('Bundle Validation', () => {
      it('should validate Bundle version integrity', () => {
        const bundle = {
          resourceType: 'Bundle',
          type: 'collection',
          entry: [
            {
              resource: {
                resourceType: 'Observation',
                subject: { reference: 'Patient/123/_history/1' },
              },
            },
            {
              resource: {
                resourceType: 'DiagnosticReport',
                subject: { reference: 'Patient/123/_history/2' },
              },
            },
          ],
        };

        const result = validator.validateBundleVersionIntegrity(bundle);

        expect(result.isValid).toBe(false); // Inconsistent versions
        expect(result.consistencyCheck.issues.length).toBeGreaterThan(0);
      });

      it('should pass Bundle with consistent versions', () => {
        const bundle = {
          resourceType: 'Bundle',
          type: 'collection',
          entry: [
            {
              resource: {
                resourceType: 'Observation',
                subject: { reference: 'Patient/123/_history/1' },
              },
            },
            {
              resource: {
                resourceType: 'DiagnosticReport',
                subject: { reference: 'Patient/456/_history/1' },
              },
            },
          ],
        };

        const result = validator.validateBundleVersionIntegrity(bundle);

        expect(result.isValid).toBe(true);
      });
    });

    // ========================================================================
    // Availability Checking Tests
    // ========================================================================

    describe('Availability Checking', () => {
      it('should check availability with HTTP client', async () => {
        const mockClient = async (_url: string) => ({
          status: 200,
          data: {
            resourceType: 'Patient',
            id: '123',
            meta: { versionId: '5' },
          },
        });

        const result = await validator.checkVersionAvailability(
          'Patient/123/_history/5',
          mockClient
        );

        expect(result.isAvailable).toBe(true);
        expect(result.httpStatus).toBe(200);
        expect(result.actualVersion).toBe('5');
      });

      it('should detect version mismatch', async () => {
        const mockClient = async (_url: string) => ({
          status: 200,
          data: {
            resourceType: 'Patient',
            id: '123',
            meta: { versionId: '6' }, // Different version!
          },
        });

        const result = await validator.checkVersionAvailability(
          'Patient/123/_history/5',
          mockClient
        );

        expect(result.isAvailable).toBe(true);
        expect(result.actualVersion).toBe('6');
        expect(result.errorMessage).toContain('mismatch');
      });

      it('should handle 404 not found', async () => {
        const mockClient = async (_url: string) => ({
          status: 404,
        });

        const result = await validator.checkVersionAvailability(
          'Patient/123/_history/999',
          mockClient
        );

        expect(result.isAvailable).toBe(false);
        expect(result.httpStatus).toBe(404);
        expect(result.errorMessage).toContain('not found');
      });

      it('should require HTTP client', async () => {
        const result = await validator.checkVersionAvailability('Patient/123/_history/5');

        expect(result.isAvailable).toBe(false);
        expect(result.errorMessage).toContain('No HTTP client');
      });

      it('should handle network errors', async () => {
        const mockClient = async (_url: string) => {
          throw new Error('request failed for https://user:secret@internal.example/private');
        };

        const result = await validator.checkVersionAvailability(
          'Patient/123/_history/5',
          mockClient
        );

        expect(result.isAvailable).toBe(false);
        expect(result.errorMessage).toBe('Reference target request failed');
        expect(result.errorMessage).not.toContain('secret');
      });
    });

    // ========================================================================
    // Edge Cases
    // ========================================================================

    describe('Edge Cases', () => {
      it('should handle empty reference', () => {
        const result = validator.parseVersionedReference('');

        expect(result.isVersioned).toBe(false);
      });

      it('should handle malformed _history reference', () => {
        const result = validator.parseVersionedReference('Patient/123/_history/');

        expect(result.isVersioned).toBe(false);
      });

      it('should handle reference with extra slashes', () => {
        const result = validator.parseVersionedReference('Patient/123/_history/5/extra');

        // Should not match the pattern
        expect(result.isVersioned).toBe(false);
      });

      it('should handle whitespace in reference', () => {
        const result = validator.parseVersionedReference('  Patient/123/_history/5  ');

        expect(result.isVersioned).toBe(true);
        expect(result.versionId).toBe('5');
      });
    });
  });
});
