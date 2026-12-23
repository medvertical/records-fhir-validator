import jurisdiction from './fixtures/unm49-jurisdiction-valueset.json';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateCodingHygiene } from '../../core/executors/terminology-binding-dependency-pins';
import { registerSharedSnapshotGenerator, SnapshotGenerator } from '../../core/snapshot-generator.js';
import type { StructureDefinitionLoader } from '../../core/structure-definition-loader.js';
import type { Binding, ElementDefinition, StructureDefinition } from '../../core/structure-definition-types.js';
import { logger } from '../../logger.js';
import { getProfileSource, setProfileSource } from '../../persistence/index.js';
import { createValidationDependencySnapshot } from '../../validation-dependency-snapshot.js';
import { AnomalyDetector, detectOrphanReferences } from '../anomaly-cohort-detectors';
import { BestPracticeValidator, validateBestPractices } from '../best-practice-validator';
import { assessProviderDisplay, builtInProviderSnapshot, providerCodeMembership, providerFilterMembership, scopedProviderSnapshot, unm49Canonical as system, validateProviderCode, type ProviderSnapshot } from '../built-in-terminology-provider.js';
import { isVerifiedCodeSystemResult } from '../code-system-validation-evidence.js';
import { TerminologyResourceValidator } from '../codesystem-resource-validator';
import { ConstraintValidator } from '../constraint-validator.js';
import { CONTENT_REFERENCE_PROFILE_EXT_URL, validateInstanceContentReferenceProfiles, validateSdContentReferenceProfiles } from '../content-reference-profile-validator.js';
import { DeepBindingValidator } from '../deep-binding-validator';
import { deepProfileValidator } from '../deep-profile-validator';
import { ConstraintExpressionCache } from '../fhirpath-memberof-precheck.js';
import { checkRangeBounds, isRangeBoundType } from '../invariant-registry';
import { analyzeProfileArt10Compatibility, extractElementObligations, validateInstanceObligations } from '../obligation-instance-validator.js';
import { validateOperationDefinition } from '../operation-definition-validator';
import { hasInvalidPznCheckDigit } from '../pzn-id-validator';
import { SDElementMatcher, SDFHIRPathExpressionCache } from '../sd-element-matcher';
import { SecurityValidator } from '../security-validator';
import { isReferenceValidatorExampleUrl, isSpecificationPageUrl, unlessPackageDefined, validateExampleUrl, validateSpecificationPageUrl, withoutExemptExtensionExampleUrls } from '../type-validator';
import { validateBinding, type BindingValidationDeps } from '../valueset-binding-validator';
import { ValueSetCache } from '../valueset-cache.js';
import { validateCodeInLocalCodeSystem } from '../valueset-code-system-operations.js';
import { ValueSetPackageLoader } from '../valueset-package-loader.js';
import { ValueSetPackageResourceAccess } from '../valueset-package-resource-access.js';
import type { CodeSystem, ValueSetComposeInclude } from '../valueset-types.js';
import { ValueSetValidator } from '../valueset-validator.js';

describe("anomaly-detector-safety", () => {
  describe('AnomalyDetector safety', () => {
    it('returns no findings for non-array inputs', () => {
      const detector = new AnomalyDetector({ minBatchSize: 1 });

      expect(detector.detect(null)).toEqual([]);
      expect(detector.detect({ resourceType: 'Patient' })).toEqual([]);
    });

    it('normalizes invalid configuration values', () => {
      const detector = new AnomalyDetector({
        minBatchSize: 0,
        temporalGapDays: Number.NaN,
        missingFieldThreshold: 2,
      });

      expect(() => detector.detect([{
        resourceType: 'Observation',
        code: { coding: [null, 42] },
        valueQuantity: { value: Number.NaN, unit: Symbol('Cel') },
      }])).not.toThrow();
    });

    it('does not apply an Observation code range to an unrelated component', () => {
      const findings = new AnomalyDetector({ minBatchSize: 1 }).detect([{
        resourceType: 'Observation',
        id: 'panel',
        code: {
          coding: [{
            system: 'http://loinc.org',
            code: '8310-5',
          }],
        },
        component: [{
          code: {
            coding: [{
              system: 'http://loinc.org',
              code: 'unknown-component',
            }],
          },
          valueQuantity: {
            value: 1000,
            code: 'Cel',
          },
        }],
      }]);

      expect(findings.filter(
        finding => finding.type === 'value-distribution-outlier',
      )).toEqual([]);
    });

    it('uses the first usable coding rather than requiring coding zero', () => {
      const detector = new AnomalyDetector({
        minBatchSize: 1,
        temporalGapDays: 30,
      });
      const makeObservation = (id: string, date: string) => ({
        resourceType: 'Observation',
        id,
        subject: { reference: 'Patient/p1' },
        effectiveDateTime: date,
        code: {
          coding: [
            null,
            { display: 'Missing code' },
            { system: 'http://loinc.org', code: '8310-5' },
          ],
        },
      });

      const findings = detector.detect([
        makeObservation('old', '2025-01-01T00:00:00Z'),
        makeObservation('new', '2025-03-15T00:00:00Z'),
      ]);

      expect(findings.filter(finding => finding.type === 'temporal-gap'))
        .toHaveLength(1);
    });

    it('does not let duplicate references in one source fake multiple orphan sources', () => {
      const cyclic: Record<string, unknown> = {
        resourceType: 'Observation',
        id: 'source',
        subject: { reference: 'Patient/missing' },
        performer: [{ reference: 'Patient/missing' }],
      };
      cyclic.loop = cyclic;

      const findings = detectOrphanReferences([
        cyclic,
        { resourceType: 'Patient', id: 'present' },
      ]);

      expect(findings).toEqual([]);
    });

    it('reports orphan references only when distinct source resources agree', () => {
      const findings = detectOrphanReferences([
        {
          resourceType: 'Observation',
          id: 'one',
          subject: { reference: 'Patient/missing' },
        },
        {
          resourceType: 'Condition',
          id: 'two',
          subject: { reference: 'Patient/missing' },
        },
        { resourceType: 'Patient', id: 'present' },
      ]);

      expect(findings).toEqual([
        expect.objectContaining({
          type: 'orphan-reference',
          affectedIndices: [0, 1],
          affectedIds: ['one', 'two'],
        }),
      ]);
    });

    it('uses collision-free duplicate grouping keys', () => {
      const detector = new AnomalyDetector({
        minBatchSize: 1,
        enableMissingField: false,
        enableOrphanReferences: false,
        enableValueRangeOutlier: false,
        enableTemporalGap: false,
        enableCodingConsistency: false,
      });
      const findings = detector.detect([
        {
          resourceType: 'Observation',
          subject: { reference: 'Patient/a|b' },
          code: { text: 'c' },
          effectiveDateTime: '2026-01-01',
        },
        {
          resourceType: 'Observation',
          subject: { reference: 'Patient/a' },
          code: { text: 'b|c' },
          effectiveDateTime: '2026-01-01',
        },
      ]);

      expect(findings).toEqual([]);
    });

    it('skips malformed coding entries during consistency analysis', () => {
      const detector = new AnomalyDetector({ minBatchSize: 1 });

      expect(() => detector.detect([
        {
          resourceType: 'Condition',
          code: { coding: [null, 42, { display: Symbol('display') }] },
        },
      ])).not.toThrow();
    });
  });
});

describe("best-practice-validator", () => {
  const validator = new BestPracticeValidator();

  describe('BestPracticeValidator Observation rules', () => {
    it('recommends a subject only when the Observation has none', () => {
      const observation = { resourceType: 'Observation', status: 'final', code: { text: 'Example' } };
      const options = { bestPracticeSeverity: 'warning' as const };
      expect(validateBestPractices(validator, { resourceType: 'Observation', resource: observation }, options))
        .toContainEqual(expect.objectContaining({ code: 'best-practice-missing-subject', severity: 'warning' }));
      expect(validator.validate({ resourceType: 'Observation', resource: {
        ...observation, subject: { reference: 'Patient/p1' },
      } }).some(issue => issue.code === 'best-practice-missing-subject')).toBe(false);
    });

    it('keeps HAPI-like Observation performer advice without generic method or interpretation noise', () => {
      const issues = validator.validate({
        resourceType: 'Observation',
        resource: {
          resourceType: 'Observation',
          id: 'body-height',
          status: 'final',
          category: [{
            coding: [{
              system: 'http://terminology.hl7.org/CodeSystem/observation-category',
              code: 'vital-signs',
            }],
          }],
          code: {
            coding: [{
              system: 'http://loinc.org',
              code: '8302-2',
              display: 'Body Height',
            }],
          },
          valueQuantity: {
            value: 172.5,
            unit: 'cm',
            system: 'http://unitsofmeasure.org',
            code: 'cm',
          },
          effectiveDateTime: '2015-09-22T09:43:36Z',
        },
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'best-practice-missing-performer',
        message: 'All Observations should have a `performer`',
        path: 'Observation.performer',
        resourceType: 'Observation',
      }));
      expect(issues.find(issue => issue.code === 'best-practice-observation-method')).toBeUndefined();
      expect(issues.find(issue => issue.code === 'best-practice-observation-interpretation')).toBeUndefined();
      expect(issues.find(issue => issue.code === 'best-practice-missing-effective')).toBeUndefined();
    });

    it('does not emit performer advice when an Observation has a performer', () => {
      const issues = validator.validate({
        resourceType: 'Observation',
        resource: {
          resourceType: 'Observation',
          status: 'final',
          code: { text: 'Example' },
          effectiveDateTime: '2026-05-24T10:00:00Z',
          performer: [{ reference: 'Practitioner/p1' }],
        },
      });

      expect(issues.find(issue => issue.code === 'best-practice-missing-performer')).toBeUndefined();
    });
  });

  describe('BestPracticeValidator Patient rules', () => {
    it('emits Patient narrative advice with resourceType for central dedupe', () => {
      const issues = validator.validate({
        resourceType: 'Patient',
        resource: {
          resourceType: 'Patient',
          id: 'p1',
        },
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'dom-6',
        path: 'Patient.text',
        resourceType: 'Patient',
      }));
    });
  });

  describe('validateBestPractices settings mapping', () => {
    const narrativelessPatient = {
      resourceType: 'Patient',
      id: 'p1',
      identifier: [{ system: 'urn:example', value: '123' }],
      name: [{ family: 'Tester' }],
    };

    it('keeps best practices informational without settings', () => {
      const issues = validateBestPractices(validator, {
        resourceType: 'Patient',
        resource: narrativelessPatient,
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'dom-6',
        severity: 'information',
      }));
    });

    it('escalates to warning when bestPracticeSeverity is warning', () => {
      const issues = validateBestPractices(
        validator,
        { resourceType: 'Patient', resource: narrativelessPatient },
        { bestPracticeSeverity: 'warning' },
      );

      expect(issues.length).toBeGreaterThan(0);
      expect(issues.every(issue => issue.severity === 'warning')).toBe(true);
    });

    it('suppresses all findings when enableBestPracticeChecks is false', () => {
      const issues = validateBestPractices(
        validator,
        { resourceType: 'Patient', resource: narrativelessPatient },
        { enableBestPracticeChecks: false, bestPracticeSeverity: 'warning' },
      );

      expect(issues).toHaveLength(0);
    });
  });
});

describe("binding-coding-code-system", () => {
  const VALUE_SET = 'https://example.test/ValueSet/codes';

  function deps(outcome: 'valid' | 'invalid' | 'unverified'): BindingValidationDeps {
    return {
      resolutionConfig: { reportUnverifiedBindings: false } as never,
      cache: {} as never,
      packageLoader: { loadValueSetResource: async () => ({ resourceType: 'ValueSet', url: VALUE_SET,
        expansion: { contains: [{ system: 'http://example.test/codes', code: 'M' }] } }) } as never,
      resolveCodeBindingForBinding: async () => outcome as never,
      isValueSetAvailable: async () => true,
    };
  }

  const preferred: Binding = { strength: 'preferred', valueSet: VALUE_SET };
  const required: Binding = { strength: 'required', valueSet: VALUE_SET };

  function undeterminedSystemIssues(issues: Array<{ code?: string }>) {
    return issues.filter(issue => issue.code === 'terminology-system-undetermined');
  }

  describe('system determination for a bound code primitive', () => {
    it.each(['extensible', 'preferred'] as const)(
      'does not turn a %s binding advisory into an error for a systemless Coding',
      async strength => {
        const issues = await validateBinding(
          deps('invalid'),
          { coding: [{ code: 'EUR' }] },
          { strength, valueSet: VALUE_SET },
          'ResearchStudy.location[0]',
        );
        expect(issues).toHaveLength(1);
        expect(issues[0].severity).toBe(strength === 'extensible' ? 'warning' : 'info');
        expect(undeterminedSystemIssues(issues)).toEqual([]);
      },
    );

    it.each([['extensible', 'warning'], ['preferred', 'info']] as const)(
      'does not count a systemless Coding as a member of a %s value set whose codes include its text',
      async (strength, severity) => {
        const issues = await validateBinding(
          deps('valid'),
          { coding: [{ code: 'M' }] },
          { strength, valueSet: VALUE_SET },
          'Patient.maritalStatus',
        );
        expect(issues).toEqual([expect.objectContaining({ code: `terminology-binding-${strength}-code`, severity })]);
      },
    );

    it('does not establish required CodeableConcept membership from an unqualified coding in an expansion', async () => {
      const issues = await validateBinding(
        deps('valid'),
        { coding: [{ code: 'final' }] },
        required,
        'Observation.code',
      );
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'terminology-binding-required-code', severity: 'error',
      }));
      expect(undeterminedSystemIssues(issues)).toEqual([]);
    });

    it('keeps required membership of a lone systemless Coding unverified rather than rejecting its code', async () => {
      const collaborators = deps('invalid');
      collaborators.resolutionConfig = { ...collaborators.resolutionConfig, reportUnverifiedBindings: true };
      const issues = await validateBinding(collaborators, { code: 'IMP' }, required, 'Encounter.class');
      expect(issues.some(issue => issue.code === 'terminology-binding-required-code')).toBe(false);
      expect(issues).toContainEqual(expect.objectContaining({ code: 'terminology-binding-unverified',
        details: expect.objectContaining({ validationComplete: false }) }));
      expect(await validateBinding(deps('valid'), { code: 'IMP', system: 'http://example.test/classes' }, required, 'Encounter.class'))
        .toEqual([]);
      expect(await validateBinding(deps('invalid'), { code: 'IMPX', system: 'http://example.test/classes' }, required, 'Encounter.class'))
        .toContainEqual(expect.objectContaining({ code: 'terminology-binding-required', severity: 'error' }));
    });

    it('does not reject a systemless CodeableConcept when its ValueSet cannot be loaded', async () => {
      const collaborators = deps('invalid');
      collaborators.resolutionConfig = { ...collaborators.resolutionConfig, reportUnverifiedBindings: true };
      collaborators.packageLoader = { loadValueSetResource: async () => null } as never;
      expect(await validateBinding(collaborators, { coding: [{ code: 'M' }] }, required, 'Observation.code'))
        .toEqual([expect.objectContaining({ code: 'terminology-binding-unverified',
          details: expect.objectContaining({ validationComplete: false }) })]);
    });

    it('does not escalate a non-required primitive binding to error', async () => {
      const issues = await validateBinding(deps('invalid'), 'local', preferred, 'Example.code');
      expect(issues.map(issue => issue.severity)).toEqual(['info']);
    });

    // A profile that binds `X.coding.code` hands the walk the bare primitive,
    // but the system is on the sibling `Coding.system` — never unknown.
    it('does not claim the system is undetermined under a Coding', async () => {
      const issues = await validateBinding(
        deps('invalid'),
        '385361009',
        preferred,
        'Observation.code.coding[0].code',
      );
      expect(undeterminedSystemIssues(issues)).toEqual([]);
    });

    it('applies to the unindexed element path as well', async () => {
      const issues = await validateBinding(
        deps('invalid'),
        '385361009',
        required,
        'Observation.code.coding.code',
      );
      expect(undeterminedSystemIssues(issues)).toEqual([]);
    });

    // When a required ValueSet binding definitively rejects a primitive code,
    // do not emit a contradictory undetermined-system error claiming membership
    // is unverified.
    it('does not emit undetermined-system alongside a definitive required-binding rejection on a bare code', async () => {
      const issues = await validateBinding(
        deps('invalid'),
        'draft',
        required,
        'Observation.status',
      );
      expect(issues).toHaveLength(1);
      expect(issues[0].code).toBe('terminology-binding-required-code');
      expect(undeterminedSystemIssues(issues)).toEqual([]);
    });

    it('says nothing when the Coding carries its system', async () => {
      const issues = await validateBinding(
        deps('invalid'),
        { system: 'http://snomed.info/sct', code: '385361009' },
        required,
        'Observation.code.coding[0]',
      );
      expect(undeterminedSystemIssues(issues)).toEqual([]);
    });

    it('reports unresolved pinned ValueSet version when another release exists unversioned (Fix #111)', async () => {
      const versionedDeps = deps('valid');
      const unversionedVs = 'http://hl7.org/fhir/ValueSet/observation-status';
      versionedDeps.packageLoader = {
        loadValueSetResource: async (url: string) => (url === unversionedVs
          ? { resourceType: 'ValueSet', url: unversionedVs, version: '5.0.0', expansion: { contains: [{ system: 'http://hl7.org/fhir/observation-status', code: 'final' }] } }
          : null),
      } as never;

      const issues = await validateBinding(
        versionedDeps,
        'final',
        { strength: 'required', valueSet: `${unversionedVs}|4.0.0` },
        'Observation.status',
        { fhirVersion: 'R5' },
      );
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'terminology-valueset-version-unresolved',
        path: 'Observation.status',
      }));

      const missingDeps = deps('valid');
      missingDeps.packageLoader = { loadValueSetResource: async () => null } as never;
      const missingIssues = await validateBinding(
        missingDeps,
        'final',
        { strength: 'required', valueSet: `${unversionedVs}|4.0.0` },
        'Observation.status',
        { fhirVersion: 'R5' },
      );
      expect(missingIssues.some(i => i.code === 'terminology-valueset-version-unresolved')).toBe(false);
    });
  });
});

describe("conceptmap-target-display", () => {
  const valueSetCache = new ValueSetCache();

  describe('TerminologyResourceValidator — ConceptMap target-display checks', () => {
    const validator = new TerminologyResourceValidator(valueSetCache);

    const targetCsUrl = 'http://example.org/target-cs';

    beforeEach(() => {
      valueSetCache.clear();
      valueSetCache.setCodeSystem(targetCsUrl, {
        resourceType: 'CodeSystem',
        url: targetCsUrl,
        version: '1.2.3',
        content: 'complete',
        concept: [
          { code: 'c1', display: 'display 1' },
          { code: 'c2', display: 'Display 2' },
        ],
      } as any);
    });

    afterEach(() => {
      valueSetCache.clear();
    });

    function cm(group: any) {
      return {
        resourceType: 'ConceptMap',
        url: 'http://example.org/cm',
        status: 'active',
        group: [group],
      };
    }

    it('flags target display mismatching the CodeSystem display', () => {
      const issues = validator.validate(cm({
        source: 'http://example.org/source',
        target: targetCsUrl,
        element: [
          { code: 'src1', target: [{ code: 'c1', display: 'Code 1', relationship: 'equivalent' }] },
        ],
      }));
      const mismatch = issues.filter(i => i.code === 'tx-conceptmap-target-display-invalid');
      expect(mismatch).toHaveLength(1);
      expect(mismatch[0].severity).toBe('warning');
      expect(mismatch[0].path).toBe('ConceptMap.group[0].element[0].target[0].code');
      expect(mismatch[0].message).toContain("'Code 1'");
      expect(mismatch[0].message).toContain("'display 1'");
      expect(mismatch[0].message).toContain(`'${targetCsUrl}#c1'`);
    });

    it('checks displays when the target canonical includes a version', () => {
      valueSetCache.setCodeSystem(`${targetCsUrl}|1.2.3`, valueSetCache.getCodeSystem(targetCsUrl)!);
      const issues = validator.validate(cm({
        target: `${targetCsUrl}|1.2.3`,
        element: [{ code: 'source', target: [{ code: 'c1', display: 'wrong' }] }],
      }));
      expect(issues).toContainEqual(expect.objectContaining({ code: 'tx-conceptmap-target-display-invalid' }));
    });

    it('treats display match as case-insensitive', () => {
      const issues = validator.validate(cm({
        source: 'http://example.org/source',
        target: targetCsUrl,
        element: [
          { code: 'src1', target: [{ code: 'c2', display: 'display 2', relationship: 'equivalent' }] },
        ],
      }));
      expect(issues.some(i => i.code === 'tx-conceptmap-target-display-invalid')).toBe(false);
    });

    it('emits the tx-only info message for known-large source CodeSystems', () => {
      const issues = validator.validate(cm({
        source: 'http://loinc.org',
        target: targetCsUrl,
        element: [
          { code: '80764-4', target: [{ code: 'c1', display: 'display 1', relationship: 'equivalent' }] },
        ],
      }));
      const txOnly = issues.filter(i => i.code === 'tx-conceptmap-source-tx-only');
      expect(txOnly).toHaveLength(1);
      expect(txOnly[0].severity).toBe('information');
      expect(txOnly[0].path).toBe('ConceptMap.group[0].source');
      expect(txOnly[0].message).toContain('only supported on the terminology server');
    });

    it('does not emit the tx-only info for custom source systems', () => {
      const issues = validator.validate(cm({
        source: 'http://example.org/source',
        target: targetCsUrl,
        element: [
          { code: 'src1', target: [{ code: 'c1', display: 'display 1', relationship: 'equivalent' }] },
        ],
      }));
      expect(issues.some(i => i.code === 'tx-conceptmap-source-tx-only')).toBe(false);
    });

    it('skips display checks when the target CodeSystem is not in cache', () => {
      const issues = validator.validate(cm({
        source: 'http://example.org/source',
        target: 'http://example.org/unknown-cs',
        element: [
          { code: 'src1', target: [{ code: 'c1', display: 'Anything', relationship: 'equivalent' }] },
        ],
      }));
      expect(issues.some(i => i.code === 'tx-conceptmap-target-display-invalid')).toBe(false);
    });

    it('does not read CodeSystems from another validator cache', () => {
      const isolatedValidator = new TerminologyResourceValidator(new ValueSetCache());
      const issues = isolatedValidator.validate(cm({
        source: 'http://example.org/source',
        target: targetCsUrl,
        element: [
          { code: 'src1', target: [{ code: 'c1', display: 'Wrong', relationship: 'equivalent' }] },
        ],
      }));

      expect(issues.some(issue => issue.code === 'tx-conceptmap-target-display-invalid')).toBe(false);
    });

    it('skips entries when the target code is not in the CodeSystem', () => {
      const issues = validator.validate(cm({
        source: 'http://example.org/source',
        target: targetCsUrl,
        element: [
          { code: 'src1', target: [{ code: 'unknown-code', display: 'Anything', relationship: 'equivalent' }] },
        ],
      }));
      expect(issues.some(i => i.code === 'tx-conceptmap-target-display-invalid')).toBe(false);
    });

    it('does not run on non-ConceptMap resources', () => {
      const issues = validator.validate({
        resourceType: 'Patient',
        group: [{ source: 'http://loinc.org' }],
      });
      expect(issues.some(i => i.code?.startsWith('tx-conceptmap-'))).toBe(false);
    });
  });
});

describe("content-reference-profile-caching", () => {
  describe('contentReferenceProfile shared SnapshotGenerator caching', () => {
    it('reuses registered shared SnapshotGenerator with zero warm regenerations on differential-only profiles', async () => {
      const baseUrl = 'https://example.test/StructureDefinition/BaseSection';
      const targetUrl = 'https://example.test/StructureDefinition/ReusableSection';
      const baseSd: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: baseUrl,
        name: 'BaseSection',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Basic',
        snapshot: {
          element: [
            { id: 'Basic', path: 'Basic', min: 0, max: '*' },
            { id: 'Basic.code', path: 'Basic.code', min: 0, max: '1', type: [{ code: 'CodeableConcept' }] },
          ],
        },
      };
      const targetDiffSd: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: targetUrl,
        name: 'ReusableSection',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Basic',
        baseDefinition: baseUrl,
        differential: {
          element: [
            { id: 'Basic.code', path: 'Basic.code', min: 1, max: '1' },
          ],
        },
      };
      const sourceSd: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'https://example.test/StructureDefinition/HostProfile',
        name: 'HostProfile',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Basic',
        snapshot: {
          element: [
            { id: 'Basic', path: 'Basic', min: 0, max: '*' },
            {
              id: 'Basic.subject',
              path: 'Basic.subject',
              min: 0,
              max: '1',
              extension: [{ url: CONTENT_REFERENCE_PROFILE_EXT_URL, valueUri: `${targetUrl}#Basic` }],
            },
          ],
        },
      };

      const loadProfile = vi.fn(async (url: string) => (url === targetUrl ? targetDiffSd : url === baseUrl ? baseSd : null));
      const loader = {
        loadProfile,
        loadReferencedProfile: vi.fn(async (url: string) => (url === baseUrl ? baseSd : url === targetUrl ? targetDiffSd : null)),
        getDependencyCaptureScope: () => loader,
      } as unknown as StructureDefinitionLoader;
      registerSharedSnapshotGenerator(loader, new SnapshotGenerator(loader));

      const infoSpy = vi.spyOn(logger, 'info');
      try {
        const generatingCount = () => infoSpy.mock.calls.filter(([msg]) => msg === '[SnapshotGenerator] Generating snapshot').length;
        const resource = { resourceType: 'Basic', subject: {} };

        for (let run = 0; run < 3; run++) {
          const instanceIssues = await validateInstanceContentReferenceProfiles(
            resource,
            sourceSd,
            'R5',
            loadProfile,
            new Map(),
            loader,
          );
          expect(instanceIssues.some(issue => issue.code === 'structural-cardinality-min')).toBe(true);
          const sdIssues = await validateSdContentReferenceProfiles(sourceSd, 'R5', loader);
          expect(sdIssues).toEqual([]);
        }
        expect(generatingCount()).toBe(1);
      } finally {
        infoSpy.mockRestore();
      }
    });

    it('enforces fixed[x] value constraints on recursive contentReferenceProfile children', async () => {
      const profileUrl = 'http://hl7.org/fhir/test/StructureDefinition/sdc-profile';
      const sdcProfile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: profileUrl,
        name: 'SdcProfile',
        status: 'draft',
        kind: 'resource',
        abstract: false,
        type: 'Questionnaire',
        snapshot: {
          element: [
            { id: 'Questionnaire', path: 'Questionnaire', min: 0, max: '*' },
            { id: 'Questionnaire.item', path: 'Questionnaire.item', min: 0, max: '*' },
            { id: 'Questionnaire.item.type', path: 'Questionnaire.item.type', min: 1, max: '1', fixedCode: 'group' },
            {
              id: 'Questionnaire.item.item',
              path: 'Questionnaire.item.item',
              min: 0,
              max: '*',
              contentReference: 'http://hl7.org/fhir/StructureDefinition/Questionnaire#Questionnaire.item',
              extension: [{ url: CONTENT_REFERENCE_PROFILE_EXT_URL, valueUri: `${profileUrl}#Questionnaire.item` }],
            },
          ],
        },
      };
      const loadProfile = vi.fn(async () => null);
      const badQuestionnaire = {
        resourceType: 'Questionnaire',
        status: 'draft',
        item: [{ linkId: '1', type: 'group', item: [{ linkId: '1.1', type: 'decimal' }] }],
      };
      const badIssues = await validateInstanceContentReferenceProfiles(
        badQuestionnaire, sdcProfile, 'R5', loadProfile, new Map(),
      );
      expect(badIssues).toContainEqual(expect.objectContaining({
        code: 'profile-fixed-value-mismatch',
        severity: 'error',
        path: 'Questionnaire.item[0].item[0].type',
      }));

      const goodQuestionnaire = {
        resourceType: 'Questionnaire',
        status: 'draft',
        item: [{ linkId: '1', type: 'group', item: [{ linkId: '1.1', type: 'group' }] }],
      };
      const goodIssues = await validateInstanceContentReferenceProfiles(
        goodQuestionnaire, sdcProfile, 'R5', loadProfile, new Map(),
      );
      expect(goodIssues).toEqual([]);
    });
  });
});

describe("deep-binding-validator-safety", () => {
  function profile(elements: unknown[]): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      id: 'test',
      url: 'https://example.test/StructureDefinition/Test',
      name: 'Test',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Observation',
      snapshot: { element: elements as ElementDefinition[] },
    };
  }

  function requiredBinding(
    path: string,
    typeCode: string,
    extra: Record<string, unknown> = {},
  ) {
    return {
      id: path,
      path,
      type: [{ code: typeCode }],
      binding: {
        strength: 'required',
        valueSet: 'https://example.test/ValueSet/test',
      },
      ...extra,
    };
  }

  describe('DeepBindingValidator safety', () => {
    it('reports repeated malformed CodeableConcept values at concrete paths', () => {
      const issues = new DeepBindingValidator().validate({
        resource: {
          resourceType: 'Observation',
          component: [
            { code: { coding: [null, 42, { code: '' }] } },
            { code: { text: 'No coding' } },
            { code: { coding: [{ code: 'valid' }] } },
          ],
        },
        resourceType: 'Observation',
        structureDef: profile([
          requiredBinding('Observation.component.code', 'CodeableConcept'),
        ]),
      });

      expect(issues.map(issue => issue.path)).toEqual([
        'Observation.component[0].code',
        'Observation.component[1].code',
      ]);
      expect(issues.every(issue => issue.code === 'deep-binding-no-valid-coding'))
        .toBe(true);
    });

    it('resolves choice binding paths through the central target resolver', () => {
      const issues = new DeepBindingValidator().validate({
        resource: {
          resourceType: 'Observation',
          valueCodeableConcept: { coding: [] },
        },
        resourceType: 'Observation',
        structureDef: profile([
          requiredBinding('Observation.value[x]', 'CodeableConcept'),
        ]),
      });

      expect(issues).toEqual([
        expect.objectContaining({
          code: 'deep-binding-no-valid-coding',
          path: 'Observation.valueCodeableConcept',
        }),
      ]);
    });

    it('uses the selected choice type for required bindings on value[x]', () => {
      const issues = new DeepBindingValidator().validate({
        resource: {
          resourceType: 'Observation',
          component: [
            {
              valueQuantity: {
                value: 120,
                system: 'http://unitsofmeasure.org',
                code: 'mm[Hg]',
              },
            },
            {
              valueQuantity: {
                value: 80,
                system: 'http://unitsofmeasure.org',
              },
            },
          ],
        },
        resourceType: 'Observation',
        structureDef: profile([{
          ...requiredBinding('Observation.component.value[x]', 'CodeableConcept'),
          type: [{ code: 'CodeableConcept' }, { code: 'Quantity' }],
        }]),
      });

      expect(issues).toEqual([
        expect.objectContaining({
          code: 'deep-binding-empty-code',
          path: 'Observation.component[1].valueQuantity',
        }),
      ]);
    });

    it('reports present Coding and primitive code values that lack a code', () => {
      const issues = new DeepBindingValidator().validate({
        resource: {
          resourceType: 'Observation',
          interpretation: [{ system: 'https://example.test/codes' }],
          status: '',
        },
        resourceType: 'Observation',
        structureDef: profile([
          requiredBinding('Observation.interpretation', 'Coding'),
          requiredBinding('Observation.status', 'code'),
        ]),
      });

      expect(issues.map(issue => issue.path)).toEqual([
        'Observation.interpretation[0]',
        'Observation.status',
      ]);
      expect(issues.every(issue => issue.code === 'deep-binding-empty-code'))
        .toBe(true);
    });

    it('does not apply a parent binding to coded descendants', () => {
      const issues = new DeepBindingValidator().validate({
        resource: {
          resourceType: 'Observation',
          code: {
            coding: [{ code: 'valid' }],
            detail: { system: 'https://example.test/codes', code: '' },
          },
        },
        resourceType: 'Observation',
        structureDef: profile([
          requiredBinding('Observation.code', 'CodeableConcept'),
        ]),
      });

      expect(issues).toEqual([]);
    });

    it('leaves slice-scoped bindings to the slicing-aware terminology owner', () => {
      const issues = new DeepBindingValidator().validate({
        resource: {
          resourceType: 'Observation',
          category: [{ coding: [] }],
        },
        resourceType: 'Observation',
        structureDef: profile([
          requiredBinding('Observation.category', 'CodeableConcept', {
            id: 'Observation.category:laboratory',
            sliceName: 'laboratory',
          }),
        ]),
      });

      expect(issues).toEqual([]);
    });

    it('skips malformed definitions and contains cyclic resources', () => {
      const resource: Record<string, unknown> = {
        resourceType: 'Observation',
        status: 'final',
      };
      resource.loop = resource;

      const issues = new DeepBindingValidator().validate({
        resource,
        resourceType: 'Observation',
        structureDef: profile([
          null,
          42,
          { path: Symbol('Observation.status') },
          {
            path: 'Observation.status',
            binding: { strength: Symbol('required') },
          },
        ]),
      });

      expect(issues).toEqual([]);
    });
  });
});

describe("deep-profile-min-length", () => {
  function patientWithIdMinLength(minLength: number): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/test/StructureDefinition/patient-min-length-profile',
      name: 'PatientMinLengthProfile',
      status: 'draft',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      snapshot: {
        element: [
          { id: 'Patient', path: 'Patient' },
          {
            id: 'Patient.id',
            path: 'Patient.id',
            extension: [{
              url: 'http://hl7.org/fhir/StructureDefinition/minLength',
              valueInteger: minLength,
            }],
          },
        ],
      },
    } as unknown as StructureDefinition;
  }

  describe('DeepProfileValidator — minLength extension', () => {
    it('flags strings shorter than the ElementDefinition minLength extension', () => {
      const structureDef = patientWithIdMinLength(20);
      const issues = deepProfileValidator.validate({
        resource: { resourceType: 'Patient', id: '8' },
        resourceType: 'Patient',
        structureDef,
      });

      expect(issues).toEqual([expect.objectContaining({
        code: 'profile-min-length-violation',
        path: 'Patient.id',
        severity: 'error',
      })]);
    });

    it('allows strings meeting or exceeding minLength and ignores non-string values', () => {
      const structureDef = patientWithIdMinLength(5);
      expect(deepProfileValidator.validate({
        resource: { resourceType: 'Patient', id: '12345' },
        resourceType: 'Patient',
        structureDef,
      })).toEqual([]);

      expect(deepProfileValidator.validate({
        resource: { resourceType: 'Patient', id: 123 as unknown as string },
        resourceType: 'Patient',
        structureDef,
      })).toEqual([]);
    });
  });

  describe('DeepProfileValidator — maxSize extension', () => {
    const maxSizeProfile = (maxSize: number): StructureDefinition => ({
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/test/StructureDefinition/dr-max-size',
      name: 'DrMaxSize',
      status: 'draft',
      kind: 'resource',
      abstract: false,
      type: 'DocumentReference',
      snapshot: {
        element: [
          { id: 'DocumentReference', path: 'DocumentReference' },
          {
            id: 'DocumentReference.content.attachment',
            path: 'DocumentReference.content.attachment',
            type: [{ code: 'Attachment' }],
            extension: [{
              url: 'http://hl7.org/fhir/StructureDefinition/maxSize',
              valueDecimal: maxSize,
            }],
          },
        ],
      },
    } as unknown as StructureDefinition);

    it('flags decoded Attachment data and stated Attachment.size exceeding maxSize', () => {
      const structureDef = maxSizeProfile(15);
      const overDecoded = Buffer.from('12345678901234567', 'utf8').toString('base64');

      expect(deepProfileValidator.validate({
        resource: {
          resourceType: 'DocumentReference',
          content: [{ attachment: { contentType: 'text/plain', data: overDecoded } }],
        },
        resourceType: 'DocumentReference',
        structureDef,
      })).toEqual([expect.objectContaining({
        code: 'profile-attachment-max-size',
        path: 'DocumentReference.content[0].attachment',
        severity: 'error',
        message: 'Attachment size is 17 bytes which exceeds the stated limit of 15 bytes',
      })]);

      expect(deepProfileValidator.validate({
        resource: {
          resourceType: 'DocumentReference',
          content: [{ attachment: { url: 'https://example.org/doc.pdf', size: 20 } }],
        },
        resourceType: 'DocumentReference',
        structureDef,
      })).toEqual([expect.objectContaining({
        code: 'profile-attachment-max-size',
        path: 'DocumentReference.content[0].attachment',
        severity: 'error',
        message: 'Attachment size is 20 bytes which exceeds the stated limit of 15 bytes',
      })]);
    });

    it('allows Attachments within the maxSize limit', () => {
      const structureDef = maxSizeProfile(15);
      const within = Buffer.from('123456789012345', 'utf8').toString('base64');
      expect(deepProfileValidator.validate({
        resource: {
          resourceType: 'DocumentReference',
          content: [{ attachment: { contentType: 'text/plain', data: within } }],
        },
        resourceType: 'DocumentReference',
        structureDef,
      })).toEqual([]);
    });
  });
});

describe("example-url-rule", () => {
  describe('example URL rule', () => {
    it('matches only the hosts the reference validator treats as unresolvable', () => {
      expect(isReferenceValidatorExampleUrl('http://example.org/ids')).toBe(true);
      expect(isReferenceValidatorExampleUrl('https://example.org/fhir/hc-028-demo/directory-row')).toBe(true);
      expect(isReferenceValidatorExampleUrl('http://acme.com/ids')).toBe(true);
      expect(isReferenceValidatorExampleUrl('http://www.acme.org/practitioners')).toBe(true);
      expect(isReferenceValidatorExampleUrl('http://riverside-medical.example.com/mrn')).toBe(true);
      expect(isReferenceValidatorExampleUrl('http://example.net')).toBe(true);
      // A host that merely starts like one, and the example OIDs, which the
      // reference validator accepts before it asks.
      expect(isReferenceValidatorExampleUrl('http://example.organization.test/ids')).toBe(false);
      expect(isReferenceValidatorExampleUrl('urn:oid:2.999.1')).toBe(false);
      expect(isReferenceValidatorExampleUrl('www.example.com')).toBe(false);
    });

    it('reports uri, url and canonical values that point at an example host', () => {
      for (const [type, path] of [
        ['uri', 'Patient.identifier[0].system'],
        ['url', 'Communication.payload[0].contentAttachment.url'],
        ['canonical', 'Questionnaire.derivedFrom[0]'],
      ] as const) {
        expect(validateExampleUrl('http://example.org/x', type, path, 'Patient')).toEqual(
          expect.objectContaining({
            code: 'structural-example-url',
            severity: 'error',
            message: 'Example URLs are not allowed in this context (http://example.org/x)',
          }),
        );
      }
    });

    it('reports the other example hosts only where a canonical names them', () => {
      // The reference validator accepts any external uri or url except those
      // naming example.org or acme.com, but never resolves such a canonical.
      expect(validateExampleUrl('http://riverside.example.com/mrn', 'uri', 'Patient.identifier[0].system', 'Patient'))
        .toBeNull();
      expect(validateExampleUrl('https://p2p.example.com/endpoint', 'url', 'Endpoint.address', 'Endpoint')).toBeNull();
      expect(validateExampleUrl('http://example.net/ValueSet/x', 'canonical', 'Questionnaire.item[0].answerValueSet',
        'Questionnaire')).toEqual(expect.objectContaining({ code: 'structural-example-url' }));
    });

    it('exempts the values of textLink, web-source and ig-page-name extensions', () => {
      const issue = validateExampleUrl('http://example.org/Condition/1', 'uri',
        'Composition.section[0].extension[0].extension[1].value[x]', 'Composition')!;
      const textLink = { url: 'http://hl7.org/fhir/StructureDefinition/textLink' };
      expect(withoutExemptExtensionExampleUrls(textLink, [issue])).toEqual([]);
      expect(withoutExemptExtensionExampleUrls({ url: 'http://example.org/ext' }, [issue])).toEqual([issue]);
    });

    it('recognises only specification pages the reference validator cannot resolve', () => {
      for (const page of [
        'http://hl7.org/fhir/observation.html',
        'http://hl7.org/fhir/R4/observation.html#resource',
        'http://hl7.org/fhir/us/core/StructureDefinition-us-core-patient.html',
        'http://hl7.org/fhir/uv/ips/',
        'http://hl7.org/fhir',
      ]) expect(isSpecificationPageUrl(page)).toBe(true);
      for (const other of [
        'https://hl7.org/fhir/observation.html',
        'http://terminology.hl7.org/CodeSystem-v2-0203.html',
        'http://build.fhir.org/observation.html',
        'http://hl7.org/fhir/StructureDefinition/Patient',
        'http://hl7.org/fhir/administrative-gender',
        'http://hl7.org/fhirpath/System.String',
      ]) expect(isSpecificationPageUrl(other)).toBe(false);
    });

    it('reports a specification page linked from instance data but not systems or extensions', () => {
      const page = 'http://hl7.org/fhir/observation.html';
      expect(validateSpecificationPageUrl(page, 'url', 'Library.relatedArtifact[0].url', 'Library')).toEqual(
        expect.objectContaining({
          code: 'structural-url-unresolved',
          severity: 'error',
          message: `No definition could be found for URL value '${page}'`,
        }),
      );
      expect(validateSpecificationPageUrl(page, 'uri', 'Observation.code.coding[0].system', 'Observation')).toBeNull();
      expect(validateSpecificationPageUrl(page, 'uri', 'Observation.extension[0].url', 'Observation')).toBeNull();
      expect(validateSpecificationPageUrl(page, 'url', 'Observation.extension[0].valueUrl', 'Observation')).toBeNull();
      expect(validateSpecificationPageUrl(page, 'canonical', 'Library.relatedArtifact[0].resource', 'Library')).toBeNull();
      expect(validateSpecificationPageUrl(page, 'uri', 'ImplementationGuide.url', 'ImplementationGuide')).toBeNull();
    });

    it('leaves URLs that define rather than reference alone', () => {
      expect(validateExampleUrl('http://example.org/Questionnaire/q', 'uri', 'Questionnaire.url', 'Questionnaire')).toBeNull();
      expect(validateExampleUrl('http://example.org/Patient/1', 'uri', 'Bundle.entry[0].fullUrl', 'Bundle')).toBeNull();
      expect(validateExampleUrl('http://example.org/vs', 'uri', 'Library.contained[0].url', 'Library')).toBeNull();
      expect(validateExampleUrl('http://example.org/x', 'string', 'Patient.name[0].text', 'Patient')).toBeNull();
    });

    // eCR's Device/device-ecr-software-ymca is reached at http://acme.com/ymca/software/.
    it('checks the url a Device is reached at, which defines nothing', () => {
      expect(validateExampleUrl('http://acme.com/ymca/software/', 'uri', 'Device.url', 'Device'))
        .toMatchObject({ code: 'structural-example-url', path: 'Device.url' });
    });
  });

  describe('example URLs a loaded package defines', () => {
    // CDex publishes the Questionnaire its example responses answer at an example host.
    it('resolve like any other definition the package carries among its examples', async () => {
      const store = await mkdtemp(path.join(tmpdir(), 'example-url-package-'));
      try {
        const exampleDir = path.join(store, 'hl7.fhir.us.davinci-cdex#2.1.0', 'package', 'example');
        await mkdir(exampleDir, { recursive: true });
        await writeFile(path.join(exampleDir, '.index.json'), JSON.stringify({ files: [
          { filename: 'Questionnaire-q.json', resourceType: 'Questionnaire', url: 'http://example.org/cdex-questionnaire-example2', version: '2.1.0' },
          { filename: 'Library-l.json', resourceType: 'Library', url: 'http://example.org/fhir/Library/quick' },
        ] }));
        const check = (value: string) => unlessPackageDefined(validateExampleUrl(value, 'canonical', 'Task.input[0].valueCanonical', 'Task'), value, [store]);
        await expect(check('http://example.org/cdex-questionnaire-example2')).resolves.toBeNull();
        await expect(check('http://example.org/cdex-questionnaire-example2|2.1')).resolves.toBeNull();
        // The reference validator does not load knowledge artifacts, nor another release.
        await expect(check('http://example.org/fhir/Library/quick')).resolves.toMatchObject({ code: 'structural-example-url' });
        await expect(check('http://example.org/cdex-questionnaire-example2|1.0.0')).resolves.toMatchObject({ code: 'structural-example-url' });
      } finally {
        await rm(store, { recursive: true, force: true });
      }
    });
  });
});

describe("obligation-instance-validator", () => {
  const CONDITION_EU_EPS_OBL: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.eu/fhir/eps/StructureDefinition/condition-obl-eu-eps',
    name: 'ConditionOblEuEps',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Condition',
    fhirVersion: '4.0.1',
    snapshot: {
      element: [
        { id: 'Condition', path: 'Condition', min: 0, max: '*' },
        {
          id: 'Condition.code',
          path: 'Condition.code',
          min: 0,
          max: '1',
          binding: {
            strength: 'preferred',
            valueSet: 'http://hl7.eu/fhir/eps/ValueSet/eHDSIIllnessesandDisorders',
          },
          extension: [
            {
              url: 'http://hl7.org/fhir/tools/StructureDefinition/obligation',
              extension: [
                { url: 'code', valueCode: 'SHALL:populate' },
                { url: 'actor', valueCanonical: 'http://hl7.eu/fhir/eps/ActorDefinition/actor-creator-eu-eps' },
              ],
            },
            {
              url: 'http://hl7.org/fhir/StructureDefinition/obligation',
              extension: [
                { url: 'code', valueCode: 'SHALL:handle' },
                { url: 'actor', valueCanonical: 'http://hl7.eu/fhir/eps/ActorDefinition/actor-consumer-eu-eps' },
              ],
            },
          ],
        },
        {
          id: 'Condition.onset[x]',
          path: 'Condition.onset[x]',
          min: 0,
          max: '1',
          extension: [
            {
              url: 'http://hl7.org/fhir/tools/StructureDefinition/obligation',
              extension: [
                { url: 'code', valueCode: 'SHALL:able-to-populate' },
                { url: 'actor', valueCanonical: 'http://hl7.eu/fhir/eps/ActorDefinition/actor-creator-eu-eps' },
              ],
            },
          ],
        },
        {
          id: 'Condition.code.coding',
          path: 'Condition.code.coding',
          min: 0,
          max: '*',
          slicing: { rules: 'open' },
        },
      ],
    },
  };

  describe('obligation-instance-validator', () => {
    it('extracts obligations from both hl7.org/fhir and hl7.org/fhir/tools extension URLs with actors', () => {
      const codeElement = CONDITION_EU_EPS_OBL.snapshot!.element[1]!;
      const parsed = extractElementObligations(codeElement);
      expect(parsed).toEqual([
        {
          code: 'SHALL:populate',
          actors: ['http://hl7.eu/fhir/eps/ActorDefinition/actor-creator-eu-eps'],
          sourceExtensionUrl: 'http://hl7.org/fhir/tools/StructureDefinition/obligation',
        },
        {
          code: 'SHALL:handle',
          actors: ['http://hl7.eu/fhir/eps/ActorDefinition/actor-consumer-eu-eps'],
          sourceExtensionUrl: 'http://hl7.org/fhir/StructureDefinition/obligation',
        },
      ]);
    });

    it('flags missing SHALL:populate elements in producer mode while separating consumer mode', () => {
      const missingCodeCondition = {
        resourceType: 'Condition',
        id: 'c-1',
        subject: { reference: 'Patient/p-1' },
      };

      const producerIssues = validateInstanceObligations({
        resource: missingCodeCondition,
        structureDef: CONDITION_EU_EPS_OBL,
        actorMode: 'producer',
      });
      expect(producerIssues.map(i => i.path)).toEqual(['Condition.code', 'Condition.onset[x]']);
      expect(producerIssues[0]?.message).toContain('SHALL:populate');
      expect(producerIssues[0]?.message).toContain('actor-creator-eu-eps');

      const consumerIssues = validateInstanceObligations({
        resource: missingCodeCondition,
        structureDef: CONDITION_EU_EPS_OBL,
        actorMode: 'consumer',
      });
      expect(consumerIssues.map(i => i.path)).toEqual(['Condition.code']);
      expect(consumerIssues[0]?.message).toContain('SHALL:handle');

      const populated = {
        ...missingCodeCondition,
        code: { coding: [{ system: 'http://snomed.info/sct', code: '38341003' }] },
        onsetDateTime: '2026-01-01',
      };
      expect(validateInstanceObligations({
        resource: populated,
        structureDef: CONDITION_EU_EPS_OBL,
        actorMode: 'producer',
      })).toHaveLength(0);
    });

    it('detects EEHRxF Art. 10 closed-slicing blockers and conflicting required bindings on national profiles', () => {
      const closedNationalProfile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'https://national.example/StructureDefinition/ClosedCondition',
        name: 'ClosedCondition',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Condition',
        fhirVersion: '4.0.1',
        snapshot: {
          element: [
            { id: 'Condition', path: 'Condition', min: 0, max: '*' },
            {
              id: 'Condition.code',
              path: 'Condition.code',
              min: 1,
              max: '1',
              binding: {
                strength: 'required',
                valueSet: 'https://national.example/ValueSet/icd10-national-only',
              },
            },
            {
              id: 'Condition.code.coding',
              path: 'Condition.code.coding',
              min: 1,
              max: '*',
              slicing: { rules: 'closed' },
            },
          ],
        },
      };

      const result = analyzeProfileArt10Compatibility(CONDITION_EU_EPS_OBL, closedNationalProfile);
      expect(result.compatible).toBe(false);
      expect(result.closedSlicingBlockers).toHaveLength(1);
      expect(result.closedSlicingBlockers[0]?.path).toBe('Condition.code.coding');
      expect(result.bindingConflicts).toHaveLength(1);
      expect(result.bindingConflicts[0]?.path).toBe('Condition.code');
    });
  });
});

describe("operation-definition-validator", () => {
  function makeLoader(profiles: Record<string, StructureDefinition>): StructureDefinitionLoader {
    return {
      loadProfile: async (url: string) => profiles[url] ?? null,
    } as unknown as StructureDefinitionLoader;
  }

  describe('validateOperationDefinition', () => {
    it('cross-checks parameter presence, min/max, allowed types, and targetProfiles against inputProfile/outputProfile', async () => {
      const inUrl = 'http://example.org/StructureDefinition/in-params';
      const outUrl = 'http://example.org/StructureDefinition/out-params';

      const loader = makeLoader({
        [inUrl]: {
          resourceType: 'StructureDefinition',
          url: inUrl,
          version: '1.0.0',
          name: 'InParams',
          status: 'active',
          kind: 'resource',
          abstract: false,
          type: 'Parameters',
          differential: {
            element: [
              { id: 'Parameters.parameter:extra', path: 'Parameters.parameter', sliceName: 'extra', min: 1, max: '1' },
              { id: 'Parameters.parameter:extra.name', path: 'Parameters.parameter.name', fixedString: 'in-only' },
              { id: 'Parameters.parameter:q', path: 'Parameters.parameter', sliceName: 'q', min: 1, max: '1' },
              { id: 'Parameters.parameter:q.name', path: 'Parameters.parameter.name', fixedString: 'questionnaire' },
              { id: 'Parameters.parameter:q.value[x]', path: 'Parameters.parameter.value[x]', max: '0' },
              {
                id: 'Parameters.parameter:q.resource',
                path: 'Parameters.parameter.resource',
                type: [{ code: 'QuestionnaireResponse' }],
              },
            ],
          },
        },
        [outUrl]: {
          resourceType: 'StructureDefinition',
          url: outUrl,
          version: '1.0.0',
          name: 'OutParams',
          status: 'active',
          kind: 'resource',
          abstract: false,
          type: 'Parameters',
          differential: {
            element: [
              { id: 'Parameters.parameter:q', path: 'Parameters.parameter', sliceName: 'q', min: 1, max: '1' },
              { id: 'Parameters.parameter:q.name', path: 'Parameters.parameter.name', fixedString: 'questionnaire' },
              { id: 'Parameters.parameter:q.value[x]', path: 'Parameters.parameter.value[x]', max: '0' },
              {
                id: 'Parameters.parameter:q.resource',
                path: 'Parameters.parameter.resource',
                type: [{ code: 'QuestionnaireResponse' }],
              },
              { id: 'Parameters.parameter:test', path: 'Parameters.parameter', sliceName: 'test', min: 0, max: '1' },
              { id: 'Parameters.parameter:test.name', path: 'Parameters.parameter.name', fixedString: 'test' },
              {
                id: 'Parameters.parameter:test.value[x]',
                path: 'Parameters.parameter.value[x]',
                type: [{ code: 'Reference', targetProfile: ['http://example.org/StructureDefinition/target'] }],
              },
              { id: 'Parameters.parameter:test.resource', path: 'Parameters.parameter.resource', max: '0' },
            ],
          },
        },
      });

      const opDef = {
        resourceType: 'OperationDefinition',
        inputProfile: inUrl,
        outputProfile: outUrl,
        parameter: [
          { name: 'missing-in-profile', use: 'in', min: 1, max: '1', type: 'Resource' },
          {
            name: 'questionnaire',
            use: 'in',
            min: 0,
            max: '*',
            type: 'QuestionnaireResponse',
            targetProfile: ['http://example.org/StructureDefinition/target'],
          },
          { name: 'questionnaire', use: 'out', min: 1, max: '1', type: 'Questionnaire' },
          { name: 'test', use: 'out', min: 0, max: '1', type: 'Reference' },
        ],
      };

      const issues = await validateOperationDefinition(opDef, 'R4', loader);

      const errors = issues.filter(i => i.severity === 'error');
      const warnings = issues.filter(i => i.severity === 'warning');
      expect(errors).toHaveLength(6);
      expect(warnings).toHaveLength(2);
      expect(warnings.map(w => w.path)).toEqual([
        'OperationDefinition.inputProfile',
        'OperationDefinition.inputProfile.parameter[0]',
      ]);
      expect(errors.map(e => e.path)).toEqual([
        'OperationDefinition.inputProfile.parameter[1]',
        'OperationDefinition.inputProfile.parameter[1]',
        'OperationDefinition.inputProfile.parameter[1]',
        'OperationDefinition.outputProfile.parameter[2]',
        'OperationDefinition.outputProfile.parameter[2]',
        'OperationDefinition.outputProfile.parameter[3]',
      ]);
    });

    it('supports polymorphic parameters using operationdefinition-allowed-type extensions without false positives', async () => {
      const inUrl = 'http://example.org/StructureDefinition/poly-in';
      const loader = makeLoader({
        [inUrl]: {
          resourceType: 'StructureDefinition',
          url: inUrl,
          name: 'PolyIn',
          status: 'active',
          kind: 'resource',
          abstract: false,
          type: 'Parameters',
          differential: {
            element: [
              { id: 'Parameters.parameter:q', path: 'Parameters.parameter', sliceName: 'q', min: 0, max: '1' },
              { id: 'Parameters.parameter:q.name', path: 'Parameters.parameter.name', fixedString: 'questionnaire' },
              {
                id: 'Parameters.parameter:q.value[x]',
                path: 'Parameters.parameter.value[x]',
                type: [
                  { code: 'uri' },
                  { code: 'Reference', targetProfile: ['http://hl7.org/fhir/StructureDefinition/Questionnaire'] },
                ],
              },
              {
                id: 'Parameters.parameter:q.resource',
                path: 'Parameters.parameter.resource',
                type: [{ code: 'Questionnaire' }],
              },
            ],
          },
        },
      });

      const opDef = {
        resourceType: 'OperationDefinition',
        inputProfile: inUrl,
        parameter: [
          {
            name: 'questionnaire',
            use: 'in',
            min: 0,
            max: '1',
            type: 'Element',
            extension: [
              { url: 'http://hl7.org/fhir/StructureDefinition/operationdefinition-allowed-type', valueUri: 'uri' },
              { url: 'http://hl7.org/fhir/StructureDefinition/operationdefinition-allowed-type', valueUri: 'Reference' },
              { url: 'http://hl7.org/fhir/StructureDefinition/operationdefinition-allowed-type', valueUri: 'Questionnaire' },
            ],
          },
        ],
      };

      const issues = await validateOperationDefinition(opDef, 'R4', loader);
      expect(issues).toEqual([]);
    });
  });
});

describe("pzn-id-validator", () => {
  const system = 'http://fhir.de/CodeSystem/ifa/pzn';
  const medication = (code: string) => ({ resourceType: 'Medication', code: { coding: [{ system, code }] } });

  describe('German PZN check digits', () => {
    // IFA's published PZN and PPN calculation examples, including a leading zero.
    it.each(['27580899', '03752864', '3752864'])(
      'does not reject %s or treat its checksum as catalog membership', code => {
        expect(hasInvalidPznCheckDigit(code)).toBe(false);
        expect(validateCodingHygiene(medication(code), [])).toEqual([]);
      },
    );

    it.each(['27580898', '03752865', '3752865', '28580899', '10000060'])(
      'rejects invalid PZN %s without suggesting a different product', code => {
        const issues = validateCodingHygiene(medication(code), []);
        expect(issues).toHaveLength(1);
        expect(issues[0]).toMatchObject({
          code: 'terminology-code-invalid', severity: 'error', path: 'Medication.code.coding[0].code',
          details: { system, code, reason: 'pzn-check-digit' },
        });
        expect(issues[0].details).not.toHaveProperty('suggestedCode');
      },
    );

    it.each(['110375286414', '375286', '027580899', 'PZN27580899', '2758089A'])(
      'leaves %s outside the numeric PZN check-digit scope', code => {
        expect(hasInvalidPznCheckDigit(code)).toBe(false);
      },
    );

    it('does not apply German PZN weights to another namespace or an Identifier.value', () => {
      expect(validateCodingHygiene({
        resourceType: 'Medication',
        identifier: [{ system, value: '27580898' }],
        code: { coding: [{ system: 'https://example.test/other-product-codes', code: '27580898' }] },
      }, [])).toEqual([]);
    });

    it('supports a PZN in a Coding-valued extension', () => {
      const issues = validateCodingHygiene({ resourceType: 'Medication', extension: [{
        url: 'https://example.test/product', valueCoding: { system, code: '27580898' },
      }] }, []);
      expect(issues).toHaveLength(1);
      expect(issues[0].path).toBe('Medication.extension[0].valueCoding.code');
    });

    it('checks Coding arrays whose field name is code rather than coding', () => {
      const issues = validateCodingHygiene({ resourceType: 'Questionnaire', item: [{
        linkId: 'product', type: 'choice', code: [{ system, code: '27580898' }],
      }] }, []);
      expect(issues).toHaveLength(1);
      expect(issues[0].path).toBe('Questionnaire.item[0].code[0].code');
    });

    it('leaves Bundle entry resources to their own validation pass', () => {
      const resource = medication('27580898');
      expect(validateCodingHygiene({ resourceType: 'Bundle', entry: [{ resource }] }, [])).toEqual([]);
      expect(validateCodingHygiene(resource, [])).toHaveLength(1);
    });

    it('does not duplicate an invalid-code issue already produced for the same field', () => {
      const resource = medication('27580898');
      const existing = validateCodingHygiene(resource, []);
      expect(validateCodingHygiene(resource, existing)).toEqual([]);
    });
  });
});

describe("range-bound-invariants", () => {
  const MG = { system: 'http://unitsofmeasure.org', code: 'mg', unit: 'mg' };

  describe('checkRangeBounds', () => {
      it('reports an inverted Range that carries units', () => {
          const issue = checkRangeBounds(
              { low: { value: 10, ...MG }, high: { value: 2, ...MG } },
              'Observation.valueRange',
              'Range',
              'R4',
          );
          expect(issue?.severity).toBe('error');
          expect(issue?.details).toMatchObject({ constraintKey: 'rng-2', low: 10, high: 2 });
          expect(issue?.message).toContain('Observation.valueRange');
      });

      // fhirpath.js answers `low <= high` with true for two unit-less Quantities,
      // so this pair passed R4 validation before the substitute existed.
      it('reports an inverted Range without units', () => {
          const issue = checkRangeBounds(
              { low: { value: 10 }, high: { value: 2 } },
              'Observation.valueRange',
              'Range',
              'R4',
          );
          expect(issue?.details).toMatchObject({ constraintKey: 'rng-2' });
      });

      it('reports an inverted Range on R5, where the boundary expression cannot run', () => {
          const issue = checkRangeBounds(
              { low: { value: 10, ...MG }, high: { value: 2, ...MG } },
              'Observation.valueRange',
              'Range',
              'R5',
          );
          expect(issue?.severity).toBe('error');
      });

      it('reports an inverted RatioRange on its numerators', () => {
          const issue = checkRangeBounds(
              {
                  lowNumerator: { value: 10, ...MG },
                  highNumerator: { value: 2, ...MG },
                  denominator: { value: 1, ...MG },
              },
              'Dosage.doseAndRate[0].doseRatioRange',
              'RatioRange',
              'R5',
          );
          expect(issue?.details).toMatchObject({ constraintKey: 'ratrng-2' });
          expect(issue?.message).toContain('RatioRange.lowNumerator');
      });

      it('accepts an ordered Range', () => {
          expect(checkRangeBounds(
              { low: { value: 2, ...MG }, high: { value: 10, ...MG } },
              'Observation.valueRange',
              'Range',
              'R5',
          )).toBeNull();
      });

      it('accepts equal bounds', () => {
          expect(checkRangeBounds(
              { low: { value: 5 }, high: { value: 5 } },
              'Observation.valueRange',
              'Range',
              'R4',
          )).toBeNull();
      });

      it('accepts a half-open Range', () => {
          expect(checkRangeBounds(
              { low: { value: 10, ...MG } },
              'Observation.valueRange',
              'Range',
              'R5',
          )).toBeNull();
      });

      // R5 restated rng-2 over precision boundaries: 1.5 and 1.4 still touch at
      // 1.45, so the pair is conformant there while R4 compares as written.
      it('separates the R4 and R5 readings of adjacent precision', () => {
          const adjacent = { low: { value: 1.5 }, high: { value: 1.4 } };
          expect(checkRangeBounds(adjacent, 'Observation.valueRange', 'Range', 'R5')).toBeNull();
          expect(checkRangeBounds(adjacent, 'Observation.valueRange', 'Range', 'R4')).not.toBeNull();
      });

      // fhirpath.js converts commensurable UCUM units before comparing, so the
      // substitute has to as well or R4 would lose a case it used to catch.
      it('converts commensurable UCUM units before ordering', () => {
          const backwards = {
              low: { value: 1, unit: 'g', system: 'http://unitsofmeasure.org', code: 'g' },
              high: { value: 100, ...MG },
          };
          expect(checkRangeBounds(backwards, 'Observation.valueRange', 'Range', 'R4')).not.toBeNull();
          expect(checkRangeBounds(backwards, 'Observation.valueRange', 'Range', 'R5')).not.toBeNull();

          const ordered = {
              low: { value: 1, unit: 'g', system: 'http://unitsofmeasure.org', code: 'g' },
              high: { value: 5000, ...MG },
          };
          expect(checkRangeBounds(ordered, 'Observation.valueRange', 'Range', 'R5')).toBeNull();
      });

      // `1 g` carries precision to the unit, so R5 reads it as [0.5 g, 1.5 g] —
      // which still meets `500 mg`. R4 compares the values as written and does not.
      it('applies the converted precision interval on R5 only', () => {
          const touching = {
              low: { value: 1, unit: 'g', system: 'http://unitsofmeasure.org', code: 'g' },
              high: { value: 500, ...MG },
          };
          expect(checkRangeBounds(touching, 'Observation.valueRange', 'Range', 'R5')).toBeNull();
          expect(checkRangeBounds(touching, 'Observation.valueRange', 'Range', 'R4')).not.toBeNull();
      });

      it('converts an affine unit pair', () => {
          expect(checkRangeBounds(
              {
                  low: { value: 100, unit: '[degF]', system: 'http://unitsofmeasure.org', code: '[degF]' },
                  high: { value: 10, unit: 'Cel', system: 'http://unitsofmeasure.org', code: 'Cel' },
              },
              'Observation.valueRange',
              'Range',
              'R5',
          )).not.toBeNull();
      });

      it('leaves an incommensurable pair alone', () => {
          expect(checkRangeBounds(
              { low: { value: 10, ...MG }, high: { value: 2, system: 'http://unitsofmeasure.org', code: 's', unit: 's' } },
              'Observation.valueRange',
              'Range',
              'R5',
          )).toBeNull();
      });

      it('orders a free-text unit pair only when the labels match', () => {
          expect(checkRangeBounds(
              { low: { value: 10, unit: 'drops' }, high: { value: 2, unit: 'drops' } },
              'Observation.valueRange',
              'Range',
              'R4',
          )).not.toBeNull();
          expect(checkRangeBounds(
              { low: { value: 10, unit: 'drops' }, high: { value: 2, unit: 'puffs' } },
              'Observation.valueRange',
              'Range',
              'R4',
          )).toBeNull();
      });

      it('leaves an open-ended bound alone', () => {
          expect(checkRangeBounds(
              { low: { value: 10, comparator: '>', ...MG }, high: { value: 2, ...MG } },
              'Observation.valueRange',
              'Range',
              'R5',
          )).toBeNull();
      });

      it('ignores a type that carries no ordered bounds', () => {
          expect(isRangeBoundType('Period')).toBe(false);
          expect(checkRangeBounds({ low: { value: 10 }, high: { value: 2 } }, 'x', 'Period', 'R4')).toBeNull();
      });
  });
});

describe("recurring-element-constraints", () => {
  // Keep the published expression literal here so a change to production cannot change the test input.
  const expression = "defineVariable('sc', code).property.all((code = 'alternateCode') implies defineVariable('ac', value).%resource.repeat(concept).where(code = %ac).exists(property.where(code = 'alternateCode').value = %sc))";
  const codeSystem: ElementDefinition[] = [
    { path: 'CodeSystem.concept', type: [{ code: 'BackboneElement' }], constraint: [{
      key: 'csd-6', severity: 'error', human: 'Alternate codes must be reciprocal', expression,
    }] },
    { path: 'CodeSystem.concept.concept', contentReference: '#CodeSystem.concept' },
  ];
  const url = 'http://hl7.org/fhir/StructureDefinition/CodeSystem';
  const alt = (to: string) => ({ code: 'alternateCode', valueCode: to });

  describe('R6 csd-6 compilation', () => {
    for (const cache of [new ConstraintExpressionCache(), new SDFHIRPathExpressionCache()]) {
      it('resolves value[x] and searches only the owning CodeSystem in ' + cache.constructor.name, () => {
        const compiled = cache.getOrCompile(expression, 'R6')!;
        const a = { code: 'A', property: [alt('B')] };
        const b = { code: 'B', property: [alt('A')] };
        const resource = { resourceType: 'CodeSystem', concept: [a, { code: 'parent', concept: [b] }] };
        const env = { resource, rootResource: { resourceType: 'Bundle', entry: [{ resource }] } };
        expect(compiled(a, env)).toEqual([true]);
        expect(compiled(b, env)).toEqual([true]);
        expect(compiled({ code: 'C', property: [{ code: 'unrelated', valueCode: 'B' }] }, env)).toEqual([true]);
        // implies with an absent code: as published, a missing reciprocal still fails.
        expect(compiled({ code: 'C', property: [{ valueCode: 'B' }] }, env)).toEqual([false]);
        // A code with only an extension compares as empty, which implies also checks.
        const absent = { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }] };
        expect(compiled({ code: 'C', property: [{ _code: absent, valueCode: 'B' }] }, env)).toEqual([false]);
        b.property[0].valueCode = 'a';
        expect(compiled(a, env)).toEqual([false]);
        expect(compiled(b, env)).toEqual([false]);
        expect(compiled(a, { ...env, resource: { resourceType: 'CodeSystem', concept: [a] } })).toEqual([false]);
      });
    }
  });

  describe('constraints on a recurring element', () => {
    it('reports csd-6 at the nested concept with an unreciprocated alternate code', async () => {
      const validator = new ConstraintValidator();
      const resource = { resourceType: 'CodeSystem', concept: [
        { code: 'parent', concept: [{ code: 'middle', concept: [{ code: 'a', property: [alt('b')] }] }] },
        { code: 'b' },
      ] };
      const issues = await validator.validate(resource, codeSystem, url, { fhirVersion: 'R6' });
      expect(issues.map(x => [x.ruleId, x.path])).toEqual([['csd-6', 'CodeSystem.concept[0].concept[0].concept[0]']]);
      Object.assign(resource.concept[1], { property: [alt('a')] });
      expect(await validator.validate(resource, codeSystem, url, { fhirVersion: 'R6' })).toEqual([]);
    });

    it('evaluates a profile constraint that uses the same key with another expression', async () => {
      const changed = [{ ...codeSystem[0], constraint: [{ ...codeSystem[0].constraint![0], expression: 'false' }] }];
      const issues = await new ConstraintValidator().validate(
        { resourceType: 'CodeSystem', concept: [{ code: 'A' }] }, changed, url, { fhirVersion: 'R6' });
      expect(issues.map(x => x.ruleId)).toEqual(['csd-6']);
    });

    it('reports vsd-6 at a nested expansion entry', async () => {
      const valueSet: ElementDefinition[] = [
        { path: 'ValueSet.expansion.contains', type: [{ code: 'BackboneElement' }], constraint: [{
          key: 'vsd-6', severity: 'error', human: 'SHALL have a code or a display',
          expression: 'code.exists() or display.exists()',
        }] },
        { path: 'ValueSet.expansion.contains.contains', contentReference: '#ValueSet.expansion.contains' },
      ];
      const resource = { resourceType: 'ValueSet', expansion: { contains: [
        { system: 'http://x', code: 'a', contains: [{ system: 'http://x' }] },
      ] } };
      const issues = await new ConstraintValidator().validate(
        resource, valueSet, 'http://hl7.org/fhir/StructureDefinition/ValueSet', { fhirVersion: 'R4' });
      expect(issues.map(x => [x.ruleId, x.path])).toEqual([['vsd-6', 'ValueSet.expansion.contains[0].contains[0]']]);
    });

    it('keeps a reference to another branch unchanged', async () => {
      const elements: ElementDefinition[] = [
        { path: 'Observation.referenceRange', type: [{ code: 'BackboneElement' }], constraint: [{
          key: 'test-1', severity: 'error', human: 'never', expression: 'false',
        }] },
        { path: 'Observation.component.referenceRange', contentReference: '#Observation.referenceRange' },
      ];
      const issues = await new ConstraintValidator().validate(
        { resourceType: 'Observation', component: [{ referenceRange: [{ text: 'x' }] }] },
        elements, 'http://hl7.org/fhir/StructureDefinition/Observation', { fhirVersion: 'R4' });
      expect(issues).toEqual([]);
    });

    it('leaves an absolute reference, which names another definition, as stock', async () => {
      const elements: ElementDefinition[] = [
        { path: 'Questionnaire.item', type: [{ code: 'BackboneElement' }], constraint: [{
          key: 'prof-1', severity: 'error', human: 'profile only', expression: 'false',
        }] },
        { path: 'Questionnaire.item.item', contentReference: 'http://hl7.org/fhir/StructureDefinition/Questionnaire#Questionnaire.item' },
      ];
      const issues = await new ConstraintValidator().validate(
        { resourceType: 'Questionnaire', item: [{ linkId: 'a', item: [{ linkId: 'b' }] }] },
        elements, 'http://example.org/StructureDefinition/q', { fhirVersion: 'R4' });
      expect(issues.map(x => x.path)).toEqual(['Questionnaire.item[0]']);
    });

    it('keeps a reference to another branch as stock when the snapshot also recurs', async () => {
      const elements: ElementDefinition[] = [
        { path: 'ValueSet.compose.include', type: [{ code: 'BackboneElement' }] },
        { path: 'ValueSet.compose.include.concept', type: [{ code: 'BackboneElement' }], constraint: [{
          key: 'test-2', severity: 'error', human: 'never', expression: 'false',
        }] },
        { path: 'ValueSet.compose.exclude', contentReference: '#ValueSet.compose.include' },
        { path: 'ValueSet.expansion.contains', type: [{ code: 'BackboneElement' }] },
        { path: 'ValueSet.expansion.contains.contains', contentReference: '#ValueSet.expansion.contains' },
      ];
      const issues = await new ConstraintValidator().validate(
        { resourceType: 'ValueSet', compose: { exclude: [{ system: 'http://x', concept: [{ code: 'a' }] }] } },
        elements, 'http://hl7.org/fhir/StructureDefinition/ValueSet', { fhirVersion: 'R4' });
      expect(issues).toEqual([]);
    });

    const contains = (rule?: { key: string; expression: string }): ElementDefinition[] => [
      { path: 'ValueSet.expansion.contains', type: [{ code: 'BackboneElement' }],
        constraint: rule ? [{ severity: 'error', human: rule.key, ...rule }] : [] },
      { path: 'ValueSet.expansion.contains.contains', contentReference: '#ValueSet.expansion.contains' },
    ];
    const valueSetUrl = 'http://hl7.org/fhir/StructureDefinition/ValueSet';

    it('follows a definition changed in place between validations', async () => {
      const validator = new ConstraintValidator();
      const elements = contains();
      const resource = { resourceType: 'ValueSet', expansion: { contains: [{ display: 'a', contains: [{ code: 'b' }] }] } };
      expect(await validator.validate(resource, elements, valueSetUrl, { fhirVersion: 'R4' })).toEqual([]);
      elements[0].constraint = [{ key: 'p-1', severity: 'error', human: 'display', expression: 'display.exists()' }];
      const issues = await validator.validate(resource, elements, valueSetUrl, { fhirVersion: 'R4' });
      expect(issues.map(x => [x.ruleId, x.path])).toEqual([['p-1', 'ValueSet.expansion.contains[0].contains[0]']]);
      elements[0].constraint = [];
      expect(await validator.validate(resource, elements, valueSetUrl, { fhirVersion: 'R4' })).toEqual([]);
    });

    it('evaluates a nested copy with the referenced element type', async () => {
      const resource = { resourceType: 'ValueSet', expansion: { contains: [
        { code: 'a', contains: [{ code: 'b', contains: [{ code: 'c' }] }] },
      ] } };
      const issues = await new ConstraintValidator().validate(resource,
        contains({ key: 'p-2', expression: "%context.type().name = 'BackboneElement'" }), valueSetUrl, { fhirVersion: 'R4' });
      expect(issues).toEqual([]);
    });

    it('finishes on input that contains itself', async () => {
      const concept: Record<string, unknown> = { code: 'a' };
      concept.concept = [concept];
      const issues = await new ConstraintValidator().validate(
        { resourceType: 'CodeSystem', concept: [concept] }, codeSystem, url, { fhirVersion: 'R6' });
      expect(issues).toEqual([]);
    });

    it('gives a nested copy the referenced type when only the copy has rules', async () => {
      const elements: ElementDefinition[] = [
        { path: 'ValueSet.expansion.contains', type: [{ code: 'BackboneElement' }] },
        { path: 'ValueSet.expansion.contains.contains', contentReference: '#ValueSet.expansion.contains', constraint: [{
          key: 'p-4', severity: 'error', human: 'type', expression: "%context.type().name = 'BackboneElement'",
        }] },
      ];
      const resource = { resourceType: 'ValueSet', expansion: { contains: [
        { code: 'a', contains: [{ code: 'b', contains: [{ code: 'c' }] }] },
      ] } };
      expect(await new ConstraintValidator().validate(resource, elements, valueSetUrl, { fhirVersion: 'R4' })).toEqual([]);
    });

    it('still checks the usable rules beside a malformed rule', async () => {
      const elements = contains({ key: 'p-5', expression: 'false' });
      elements[0].constraint = [null as never, ...elements[0].constraint!];
      const resource = { resourceType: 'ValueSet', expansion: { contains: [{ code: 'a', contains: [{ code: 'b' }] }] } };
      const issues = await new ConstraintValidator().validate(resource, elements, valueSetUrl, { fhirVersion: 'R4' });
      expect(issues.map(x => [x.ruleId, x.path])).toEqual([
        ['p-5', 'ValueSet.expansion.contains[0]'], ['p-5', 'ValueSet.expansion.contains[0].contains[0]']]);
    });

    it('still checks the usable definitions beside a malformed entry', async () => {
      const elements = [null, ...contains({ key: 'p-3', expression: 'false' })] as unknown as ElementDefinition[];
      const issues = await new ConstraintValidator().validate(
        { resourceType: 'ValueSet', expansion: { contains: [{ code: 'a' }] } }, elements, valueSetUrl, { fhirVersion: 'R4' });
      expect(issues.map(x => [x.ruleId, x.path])).toEqual([['p-3', 'ValueSet.expansion.contains[0]']]);
    });
  });
});

describe("sd-element-matcher", () => {
  const sdElementMatcher = new SDElementMatcher();

  describe('SDElementMatcher', () => {
    it('does not apply slice-scoped fixed values as global element rules', () => {
      const structureDef: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/PractitionerRoleProfile',
        name: 'PractitionerRoleProfile',
        status: 'draft',
        kind: 'resource',
        abstract: false,
        type: 'PractitionerRole',
        snapshot: {
          element: [
            { id: 'PractitionerRole', path: 'PractitionerRole' },
            { id: 'PractitionerRole.extension', path: 'PractitionerRole.extension' },
            { id: 'PractitionerRole.extension.url', path: 'PractitionerRole.extension.url' },
            {
              id: 'PractitionerRole.extension:qualification',
              path: 'PractitionerRole.extension',
              sliceName: 'qualification',
            },
            {
              id: 'PractitionerRole.extension:qualification.url',
              path: 'PractitionerRole.extension.url',
              fixedUri: 'http://hl7.org/fhir/us/davinci-pdex-plan-net/StructureDefinition/qualification',
            },
          ],
        },
      } as any;

      const resource = {
        resourceType: 'PractitionerRole',
        extension: [
          { url: 'http://example.org/other-extension' },
        ],
      };

      const result = sdElementMatcher.match(resource, structureDef);
      const urlMatch = result.matches.find(match => match.resourcePath === 'PractitionerRole.extension.url');

      expect(urlMatch?.element.fixedUri).toBeUndefined();
    });

    it('reports unmatched paths while retaining later valid matches', () => {
      const structureDef: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/Patient',
        name: 'Patient',
        status: 'draft',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        snapshot: {
          element: [
            { id: 'Patient', path: 'Patient' },
            { id: 'Patient.active', path: 'Patient.active' },
          ],
        },
      };
      const resource = {
        resourceType: 'Patient',
        extra: 'unknown',
        active: true,
      };

      const result = sdElementMatcher.match(resource, structureDef);

      expect(result.unmatchedPaths).toContain('Patient.extra');
      expect(result.matches).toContainEqual(expect.objectContaining({
        resourcePath: 'Patient.active',
        data: true,
      }));
    });

    it('terminates cyclic branches and still evaluates their siblings', () => {
      const structureDef: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/Patient',
        name: 'Patient',
        status: 'draft',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        snapshot: {
          element: [
            { id: 'Patient', path: 'Patient' },
            { id: 'Patient.active', path: 'Patient.active' },
          ],
        },
      };
      const resource: Record<string, unknown> = { resourceType: 'Patient' };
      resource.loop = resource;
      resource.active = true;

      const result = sdElementMatcher.match(resource, structureDef);

      expect(result.matches).toContainEqual(expect.objectContaining({
        resourcePath: 'Patient.active',
        data: true,
      }));
    });

    it('rejects non-resource inputs at the public boundary', () => {
      const structureDef = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/Patient',
        name: 'Patient',
        status: 'draft',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        snapshot: { element: [{ id: 'Patient', path: 'Patient' }] },
      } satisfies StructureDefinition;

      expect(sdElementMatcher.match(null, structureDef).matches).toEqual([]);
      expect(sdElementMatcher.match({ resourceType: 42 }, structureDef).matches).toEqual([]);
    });

    it('uses the profile type for datatype instances without resourceType', () => {
      const structureDef = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/Extension',
        name: 'Extension',
        status: 'draft',
        kind: 'complex-type',
        abstract: false,
        type: 'Extension',
        snapshot: {
          element: [
            { id: 'Extension', path: 'Extension' },
            { id: 'Extension.url', path: 'Extension.url' },
          ],
        },
      } satisfies StructureDefinition;

      const result = sdElementMatcher.match({ url: 'http://example.org/ext' }, structureDef);

      expect(result.matches).toContainEqual(expect.objectContaining({
        resourcePath: 'Extension.url',
        data: 'http://example.org/ext',
      }));
    });

    it('matches choice bases that were absent from the legacy hardcoded list', () => {
      const structureDef = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/MeasureReport',
        name: 'MeasureReport',
        status: 'draft',
        kind: 'resource',
        abstract: false,
        type: 'MeasureReport',
        snapshot: {
          element: [
            { id: 'MeasureReport', path: 'MeasureReport' },
            { id: 'MeasureReport.subject[x]', path: 'MeasureReport.subject[x]' },
          ],
        },
      } satisfies StructureDefinition;
      const subject = { reference: 'Patient/example' };

      const result = sdElementMatcher.match({
        resourceType: 'MeasureReport',
        subjectReference: subject,
      }, structureDef);

      expect(result.matches).toContainEqual(expect.objectContaining({
        resourcePath: 'MeasureReport.subjectReference',
        data: subject,
      }));
    });
  });
});

describe("security-validator-safety", () => {
  const SCAN_ONLY_CONFIG = {
    detectPHI: true,
    detectSensitiveIdentifiers: true,
    requireSecurityLabels: false,
    validateAuditTrail: false,
  } as const;

  describe('SecurityValidator safety and issue identity', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('is total over malformed resource roots and nested values', () => {
      const validator = new SecurityValidator(SCAN_ONLY_CONFIG);

      expect(validator.validate(null)).toEqual([]);
      expect(validator.validate([])).toEqual([]);
      expect(validator.validate(Symbol('resource'))).toEqual([]);
      expect(validator.validate({
        resourceType: Symbol('Patient'),
        text: { div: { malformed: true } },
        identifier: [null, [], 'value', { value: 42 }],
      })).toEqual([]);
    });

    it('creates deterministic IDs while distinguishing identifier paths', () => {
      const validator = new SecurityValidator({
        ...SCAN_ONLY_CONFIG,
        piiLocale: 'us',
      });
      const resource = {
        resourceType: 'Patient',
        identifier: [
          { value: '123-45-6789' },
          { value: '123-45-6789' },
        ],
      };

      const first = validator.validate(resource);
      const second = validator.validate(resource);

      expect(first.map(issue => issue.id)).toEqual(second.map(issue => issue.id));
      expect(new Set(first.map(issue => issue.id)).size).toBe(2);
    });

    it('treats malformed security labels as missing policy evidence, not a crash', () => {
      const validator = new SecurityValidator({
        ...SCAN_ONLY_CONFIG,
        detectPHI: false,
        detectSensitiveIdentifiers: false,
        requireSecurityLabels: true,
      });

      const issues = validator.validate({
        resourceType: 'Patient',
        meta: { security: 'not-an-array' },
      });

      expect(issues.map(issue => issue.code)).toEqual(['security-missing-labels']);
      expect(issues).not.toContainEqual(expect.objectContaining({
        code: 'security-validator-error',
      }));
    });

    it('reports invalid custom patterns and continues with later patterns', () => {
      const sensitivePattern = '[private-token';
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const validator = new SecurityValidator({
        ...SCAN_ONLY_CONFIG,
        detectPHI: false,
        detectSensitiveIdentifiers: false,
        customPatterns: [
          { pattern: sensitivePattern, name: 'Broken rule', severity: 'warning' },
          { pattern: 'secret', name: 'Secret', severity: 'warning' },
        ],
      });

      const issues = validator.validate({
        resourceType: 'DocumentReference',
        description: 'secret',
      });

      expect(issues.map(issue => issue.code)).toEqual([
        'security-custom-pattern-invalid',
        'security-custom-secret',
      ]);
      expect(JSON.stringify(issues)).not.toContain(sensitivePattern);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(sensitivePattern);
    });

    it('promotes an unscannable custom-pattern input to one stable failure issue', () => {
      const validator = new SecurityValidator({
        ...SCAN_ONLY_CONFIG,
        detectPHI: false,
        detectSensitiveIdentifiers: false,
        customPatterns: [
          { pattern: 'secret', name: 'Secret', severity: 'warning' },
        ],
      });
      const resource: Record<string, unknown> = {
        resourceType: 'DocumentReference',
      };
      resource.self = resource;

      const first = validator.validate(resource);
      const second = validator.validate(resource);

      expect(first).toHaveLength(1);
      expect(first[0]).toMatchObject({
        code: 'security-validator-error',
        resourceType: 'DocumentReference',
        message:
          'Security sub-check "custom-pattern-detection" could not be completed because the validator encountered an operational error.',
        details: {
          checkName: 'custom-pattern-detection',
        },
      });
      expect(first[0]?.id).toBe(second[0]?.id);
    });

    it('does not expose failed security-check exception details in issues or logs', () => {
      const sensitiveDetail =
        'https://user:secret@internal.example/security?token=private';
      const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
      const validator = new SecurityValidator({
        ...SCAN_ONLY_CONFIG,
        detectPHI: false,
        detectSensitiveIdentifiers: false,
        customPatterns: [
          { pattern: 'secret', name: 'Secret', severity: 'warning' },
        ],
      });
      const resource = {
        resourceType: 'DocumentReference',
        toJSON() {
          throw new Error(sensitiveDetail);
        },
      };

      const issues = validator.validate(resource);

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'security-validator-error',
        details: expect.objectContaining({
          checkName: 'custom-pattern-detection',
        }),
      }));
      expect(JSON.stringify(issues)).not.toContain(sensitiveDetail);
      expect(JSON.stringify(error.mock.calls)).not.toContain(sensitiveDetail);
    });

    it('does not accept a pipe character as part of an email top-level domain', () => {
      const validator = new SecurityValidator({
        ...SCAN_ONLY_CONFIG,
        piiLocale: 'all',
      });

      const issues = validator.validate({
        resourceType: 'Patient',
        text: { div: '<div>invalid@example.c|</div>' },
      });

      expect(issues).not.toContainEqual(expect.objectContaining({
        code: 'security-phi-email-in-narrative',
      }));
    });
  });
});

describe("unm49-provider-authority", () => {
  const source = getProfileSource();
  const roots: string[] = [];
  const region = { property: 'class', op: '=', value: 'region' };
  afterEach(async () => { vi.restoreAllMocks(); setProfileSource(source); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
  function loader() {
    const cache = new ValueSetCache();
    return { cache, packageLoader: new ValueSetPackageLoader(cache, new ValueSetPackageResourceAccess([])) };
  }
  function validator(include?: ValueSetComposeInclude[], exclude?: ValueSetComposeInclude[]) {
    const instance = new ValueSetValidator(new ValueSetCache(), undefined, []);
    instance.setResolutionConfig({ strategy: 'local-only', reportUnverifiedBindings: true });
    expect(instance.registerExternalTerminologyResource(include ? { ...jurisdiction, compose: { include, exclude } } : jurisdiction, 'R4')).toBe(true);
    return instance;
  }
  function ownCS(overrides: Partial<CodeSystem> = {}): CodeSystem {
    return { resourceType: 'CodeSystem', url: system, content: 'complete', version: '1.0.0', language: 'en',
      concept: [{ code: '001', display: 'Tenant World' }], ...overrides };
  }
  describe('source-pinned UN-M49 provider data authority', () => {
    const snapshot = builtInProviderSnapshot(system)!;
    it('retains source identity, 270 literal rows and no terminology business edition', () => {
      expect(snapshot.source.sha256).toBe('c74f2aee15497470321af64e95d897796e5dda94b70797c47792ca535bee2c60');
      expect(snapshot.businessVersion).toBeNull(); expect(snapshot.rows).toHaveLength(270);
      expect(new Set(snapshot.rows.map(row => row[0])).size).toBe(270);
      expect(snapshot.rows.filter(row => row[3] === 'region')).toHaveLength(29);
      expect(createHash('sha256').update(JSON.stringify(snapshot.rows)).digest('hex')).toBe('fa5d0902be5d064ac6808852edb6923770aead1fe848829da09708233a9e6472');
      expect(Object.isFrozen(snapshot)).toBe(true); expect(Object.isFrozen(snapshot.rows[0])).toBe(true);
    });
    it.each(['0.14.1', '4.0.1', '*', ''])('named edition %j cannot borrow a source revision', version => expect(builtInProviderSnapshot(system, version)).toBeNull());
    it.each([
      ['001', 'World', 'region'], ['004', 'Afghanistan (AFG)', 'country'],
      ['384', "Côte d'Ivoire (CIV)", 'country'], ['830', 'Channel Islands', 'country'], ['680', 'Sark', 'country'],
    ])('genuine %s has its own display/class', (code, display, category) => {
      expect(providerCodeMembership(snapshot, code)).toBe(true);
      expect(providerFilterMembership(snapshot, code, { ...region, value: category })).toBe(true);
      expect(providerFilterMembership(snapshot, code, { ...region, value: category === 'region' ? 'country' : 'region' })).toBe(false);
      expect(providerFilterMembership(snapshot, code, { property: 'type', op: '=', value: category })).toBe(true);
      expect(assessProviderDisplay(snapshot, code, display, 'en-US').outcome).toBe('accepted');
      expect(assessProviderDisplay(snapshot, code, 'Incorrect', 'en').outcome).toBe('mismatch');
      expect(assessProviderDisplay(snapshot, code, display, 'fr').outcome).toBe('unverified');
    });
    it.each(['999', '1', '001 ', 'AFG'])('unlisted %j cannot be rejected or verified from a partial snapshot', code => {
      expect(providerCodeMembership(snapshot, code)).toBeNull(); expect(providerFilterMembership(snapshot, code, region)).toBeNull();
      expect(validateProviderCode(snapshot, code, 'World')).toBeNull();
    });
    it.each([
      { property: 'concept', op: 'is-a', value: '001' }, { property: 'Class', op: '=', value: 'region' },
      { ...region, op: 'in' }, { ...region, value: '' }, { ...region, modifierExtension: [{ url: 'urn:unknown' }] },
    ])('unproven filter %j stays U', filter => expect(providerFilterMembership(snapshot, '001', filter)).toBeNull());
    it.each(['rows', 'source', 'businessVersion', 'language'] as const)('changed %s cannot assert membership/display', field => {
      const changed = structuredClone(snapshot) as unknown as Record<string, unknown>;
      changed[field] = field === 'rows' ? [] : field === 'source' ? {} : 'changed';
      const invalid = changed as unknown as ProviderSnapshot;
      expect(providerCodeMembership(invalid, '001')).toBeNull(); expect(validateProviderCode(invalid, '001', 'World')).toBeNull();
      expect(assessProviderDisplay(invalid, '001', 'World').outcome).toBe('unverified');
    });
    it('integrity check rejects circular input without throwing', () => {
      const circular = { ...snapshot, source: {} }; Object.assign(circular.source, { circular });
      expect(providerCodeMembership(circular as unknown as ProviderSnapshot, '001')).toBeNull();
    });
    it('scope mismatch remains U after a plain-data clone', () => {
      const selected = structuredClone({ kind: 'provider' as const, snapshot, scopeKey: 'A' });
      expect(scopedProviderSnapshot(selected, 'A')).not.toBeNull(); expect(scopedProviderSnapshot(selected, 'B')).toBeNull();
    });
    it('completion marks code evidence while preserving own display U/N', () => {
      for (const [display, language, reason] of [['World', 'en', undefined], ['World', 'fr', 'display-unverified'], ['Wrong', 'en', 'display-mismatch']] as const) {
        const result = validateProviderCode(snapshot, '001', display, language)!;
        expect(isVerifiedCodeSystemResult(result)).toBe(true); expect(result.reason).toBe(reason);
        expect(result.valid).toBe(reason !== 'display-mismatch');
      }
    });
  });
  describe('actual shared selector, cache and capture guards', () => {
    it.each(['code', 'file'] as const)('cache-only %s CodeSystem wins over the provider', async kind => {
      const deps = loader(); setProfileSource({});
      if (kind === 'code') deps.cache.setCodeSystem(system, ownCS()); else deps.cache.setCodeSystemFile(system, ownCS());
      await expect(validateCodeInLocalCodeSystem(deps, '001', system, 'World', 'R4')).resolves.toMatchObject({ valid: false, reason: 'display-mismatch', display: 'Tenant World' });
      await expect(deps.packageLoader.loadLocalTerminologyAuthority(system, 'R4')).resolves.toMatchObject({ kind: 'code-system' });
    });
    it.each(['not-present', 'supplement'] as const)('selected %s cannot borrow provider codes', async content => {
      const deps = loader(); setProfileSource({}); deps.cache.setCodeSystem(system, ownCS({ content }));
      await expect(validateCodeInLocalCodeSystem(deps, '001', system, 'World', 'R4')).resolves.toBeNull();
    });
    it.each(['example', 'fragment'] as const)('selected %s keeps known display N and incomplete missing-code U', async content => {
      const deps = loader(); setProfileSource({}); deps.cache.setCodeSystem(system, ownCS({ content }));
      await expect(validateCodeInLocalCodeSystem(deps, '001', system, 'World', 'R4')).resolves.toMatchObject({ valid: false, reason: 'display-mismatch', display: 'Tenant World' });
      await expect(validateCodeInLocalCodeSystem(deps, '004', system, 'Afghanistan (AFG)', 'R4')).resolves.toMatchObject({ valid: false, reason: 'code-unknown', incompleteCodeSystem: true });
    });
    it('cache-only authority for another canonical is preserved', async () => {
      const deps = loader(); setProfileSource({}); const url = 'https://example.test/CodeSystem/owned';
      deps.cache.setCodeSystem(url, { ...ownCS(), url });
      await expect(validateCodeInLocalCodeSystem(deps, '001', url, 'Tenant World', 'R4')).resolves.toMatchObject({ valid: true });
    });
    it.each(['code', 'file'] as const)('R5 core %s cache cannot speak for an R4 filter/display', async kind => {
      setProfileSource({}); const cache = new ValueSetCache(); const instance = new ValueSetValidator(cache, undefined, []);
      instance.setResolutionConfig({ strategy: 'local-only', reportUnverifiedBindings: true });
      const canonical = 'http://hl7.org/fhir/resource-types';
      const wrong: CodeSystem = { ...ownCS(), url: canonical, version: '5.0.0', property: [{ code: 'class', type: 'code' }],
        concept: [{ code: '001', display: 'Tenant World', property: [{ code: 'class', valueCode: 'region' }] }] };
      if (kind === 'code') cache.setCodeSystem(canonical, wrong); else cache.setCodeSystemFile(canonical, wrong);
      expect(instance.registerExternalTerminologyResource({ ...jurisdiction, compose: { include: [{ system: canonical, filter: [region] }] } }, 'R4')).toBe(true);
      await expect(instance.resolveCodeBindingForBinding('001', canonical, jurisdiction.url, 'required', 'R4')).resolves.toBe('unverified');
      await expect(instance.validateCodeInLocalCodeSystemWithLanguage('001', canonical, 'Tenant World', 'R4')).resolves.toBeNull();
      const issues = await instance.validateBinding({ system: canonical, code: '001', display: 'Tenant World' },
        { strength: 'required', valueSet: jurisdiction.url }, 'Observation.code', { fhirVersion: 'R4' });
      expect(issues.some(issue => issue.code === 'terminology-display-unverified')).toBe(true);
    });
    it('named requested edition cannot take a host same-major fallback', async () => {
      setProfileSource({ findCanonicalResource: async () => ownCS() as unknown as Record<string, unknown> });
      const deps = loader(); deps.packageLoader.setSourceContext({ organizationId: 1, fhirVersion: 'R4' });
      await expect(validateCodeInLocalCodeSystem(deps, '001', system, 'Tenant World', 'R4', '1.1.0')).resolves.toBeNull();
    });
    it('failed host selection stays blocked cold/warm and across captured loaders', async () => {
      const find = vi.fn(async () => { throw new Error('Host unavailable'); }); setProfileSource({ findCanonicalResource: find });
      const first = loader(), second = loader(); for (const deps of [first, second]) deps.packageLoader.setSourceContext({ organizationId: 1, fhirVersion: 'R4' });
      const snapshot = createValidationDependencySnapshot({ requireProfileLookup: false });
      await snapshot.run(async () => {
        for (const deps of [first, second, first]) await expect(deps.packageLoader.loadLocalTerminologyAuthority(system, 'R4')).resolves.toBeNull();
      });
      expect(find).toHaveBeenCalledTimes(1); expect(snapshot.evidence().status).toBe('unattested');
      await expect(first.packageLoader.loadLocalTerminologyAuthority(system, 'R4')).resolves.toBeNull();
      expect(find).toHaveBeenCalledTimes(1);
      first.packageLoader.clearLookupState(); first.cache.clear();
      setProfileSource({ findCanonicalResource: async () => null });
      await expect(first.packageLoader.loadLocalTerminologyAuthority(system, 'R4')).resolves.toMatchObject({ kind: 'provider' });
    });
    it('parallel organizations share neither host authority nor lookup failure', async () => {
      setProfileSource({ findCanonicalResource: async (_url, _type, _version, context) => {
        await Promise.resolve(); if (context?.organizationId === 1) throw new Error('Unavailable');
        return context?.organizationId === 2 ? ownCS() as unknown as Record<string, unknown> : null;
      } });
      const deps = loader();
      const outcomes = await Promise.all([1, 2, 3].map(organizationId => deps.cache.sourceContexts.runWith({ organizationId, fhirVersion: 'R4' },
        () => deps.packageLoader.loadLocalTerminologyAuthority(system, 'R4'))));
      expect(outcomes.map(outcome => outcome?.kind ?? 'unknown')).toEqual(['unknown', 'code-system', 'provider']);
      await deps.cache.sourceContexts.runWith({ organizationId: 1, fhirVersion: 'R4' }, async () => {
        expect(deps.packageLoader.providerSnapshotForContext(outcomes[2], 'R4')).toBeNull();
      });
    });
    it('provider selection is captured, detached and invalidated on source change', async () => {
      setProfileSource({}); const deps = loader(); const captured = createValidationDependencySnapshot({ requireProfileLookup: false });
      await captured.run(async () => {
        const selected = await deps.packageLoader.loadLocalTerminologyAuthority(system, 'R4');
        expect(deps.packageLoader.providerSnapshotForContext(selected, 'R4')).not.toBeNull();
        if (selected?.kind === 'provider') (selected.snapshot.rows as unknown as string[][])[0][0] = 'changed';
        const next = await deps.packageLoader.loadLocalTerminologyAuthority(system, 'R4');
        expect(deps.packageLoader.providerSnapshotForContext(next, 'R4')).not.toBeNull();
        setProfileSource({}); expect(deps.packageLoader.providerSnapshotForContext(next, 'R4')).toBeNull();
      });
      expect(captured.evidence()).toMatchObject({ status: 'captured' });
    });
    it('an inferred R4 publication keeps failed host selection in the actual lookup scope', async () => {
      const root = await mkdtemp(join(tmpdir(), 'records-unm49-publication-')); roots.push(root);
      const packagePath = join(root, 'hl7.fhir.r4.core#4.0.1', 'package'); await mkdir(packagePath, { recursive: true });
      await writeFile(join(packagePath, 'package.json'), JSON.stringify({ name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'] }));
      await writeFile(join(packagePath, 'ValueSet-jurisdiction.json'), JSON.stringify(jurisdiction));
      await writeFile(join(packagePath, '.index.json'), JSON.stringify({ 'index-version': 2, files: [{ filename: 'ValueSet-jurisdiction.json', resourceType: 'ValueSet', url: jurisdiction.url, version: jurisdiction.version }] }));
      setProfileSource({ findCanonicalResource: async (_url, type) => { if (type === 'CodeSystem') throw new Error('Host unavailable'); return null; } });
      const cache = new ValueSetCache(); const packageLoader = new ValueSetPackageLoader(cache, new ValueSetPackageResourceAccess([root]));
      packageLoader.setSourceContext({ organizationId: 1 });
      const selected = await packageLoader.loadValueSetResource(jurisdiction.url);
      expect(selected).not.toBeNull();
      await expect(packageLoader.loadLocalTerminologyAuthority(system, undefined, undefined, selected!)).resolves.toBeNull();
    });
    it.each(['missing', 'invalid-json', 'wrong-url', 'valid'] as const)('declared example %s is distinguished from absent authority cold/warm', async kind => {
      setProfileSource({}); const root = await mkdtemp(join(tmpdir(), 'records-unm49-example-')); roots.push(root);
      const packagePath = join(root, 'fixture#1.0.0', 'package'); await mkdir(join(packagePath, 'example'), { recursive: true });
      await writeFile(join(packagePath, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', fhirVersions: ['4.0.1'] }));
      await writeFile(join(packagePath, '.index.json'), JSON.stringify({ 'index-version': 2, files: [] }));
      await writeFile(join(packagePath, 'example', '.index.json'), JSON.stringify({ 'index-version': 2, files: [{ filename: 'CodeSystem-owned.json', resourceType: 'CodeSystem', url: system }] }));
      if (kind !== 'missing') await writeFile(join(packagePath, 'example', 'CodeSystem-owned.json'), kind === 'invalid-json' ? '{' : JSON.stringify(ownCS(kind === 'wrong-url' ? { url: 'https://wrong.test' } : {})));
      const cache = new ValueSetCache(); const packageLoader = new ValueSetPackageLoader(cache, new ValueSetPackageResourceAccess([root]));
      for (let round = 0; round < 2; round++) {
        const selected = await packageLoader.loadLocalTerminologyAuthority(system, 'R4');
        if (kind === 'valid') expect(selected).toMatchObject({ kind: 'code-system', codeSystem: { concept: [{ code: '001', display: 'Tenant World' }] } });
        else expect(selected).toBeNull();
      }
    });
    it('a declared missing CodeSystem blocks rather than impersonating absence', async () => {
      setProfileSource({}); const root = await mkdtemp(join(tmpdir(), 'records-unm49-missing-')); roots.push(root);
      const packagePath = join(root, 'fixture#1.0.0', 'package'); await mkdir(packagePath, { recursive: true });
      await writeFile(join(packagePath, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', fhirVersions: ['4.0.1'] }));
      await writeFile(join(packagePath, '.index.json'), JSON.stringify({ 'index-version': 2, files: [{ filename: 'CodeSystem-missing.json', resourceType: 'CodeSystem', url: system }] }));
      const cache = new ValueSetCache(); const packageLoader = new ValueSetPackageLoader(cache, new ValueSetPackageResourceAccess([root]));
      await expect(packageLoader.loadLocalTerminologyAuthority(system, 'R4')).resolves.toBeNull();
    });
  });
  describe('actual binding owner compose algebra', () => {
    it.each([
      ['001', undefined, 'valid'], ['004', undefined, 'invalid'], ['999', undefined, 'unverified'], ['001', '4.0.1', 'unverified'],
    ] as const)('genuine jurisdiction %s edition=%s yields %s', async (code, edition, outcome) => {
      setProfileSource({}); const instance = validator();
      for (let round = 0; round < 2; round++) await expect(instance.resolveCodeBindingForBinding(code, system, jurisdiction.url, 'required', 'R4', undefined, edition)).resolves.toBe(outcome);
    });
    it.each([
      ['class N AND U', [{ system, filter: [region, { property: 'unknown', op: '=', value: 'x' }] }], undefined, '004', 'invalid'],
      ['class P AND U', [{ system, filter: [region, { property: 'unknown', op: '=', value: 'x' }] }], undefined, '001', 'unverified'],
      ['class P OR U', [{ system, filter: [region] }, { system, filter: [{ property: 'unknown', op: '=', value: 'x' }] }], undefined, '001', 'valid'],
      ['class P minus known exclusion', [{ system, filter: [region] }], [{ system, concept: [{ code: '001' }] }], '001', 'invalid'],
      ['class P minus unknown exclusion', [{ system, filter: [region] }], [{ system, filter: [{ property: 'unknown', op: '=', value: 'x' }] }], '001', 'unverified'],
    ] as const)('%s preserves proof logic', async (_name, include, exclude, code, outcome) => {
      setProfileSource({}); const instance = validator(structuredClone(include) as ValueSetComposeInclude[], exclude ? structuredClone(exclude) as ValueSetComposeInclude[] : undefined);
      await expect(instance.resolveCodeBindingForBinding(code, system, jurisdiction.url, 'required', 'R4')).resolves.toBe(outcome);
    });
  });
});
