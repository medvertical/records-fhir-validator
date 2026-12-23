import { createDefaultEngineValidationSettings, createDefaultEngineValidationSettings as createDefaultValidationSettings, DEFAULT_ENGINE_VALIDATION_SETTINGS_R4 as DEFAULT_VALIDATION_SETTINGS_R4, type EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { validationIssue as issue } from './validation-issue-test-builders';
import type { MultiAspectDeps } from '../multi-aspect-bundle-entry-validation.js';
import { createOfflineProfileConformanceReuse, createProfileConformanceCheck } from '../multi-aspect-profile-conformance.js';
import { currentPreparedPackageBasis, isPackageCatalogPreparationActive, preparedPackageCatalog, withPackageCatalogPreparation } from '../package-catalog-preparation.js';
import { isPreparedProfileDefinition, preparedProfileBasis } from '../prepared-profile-definitions.js';
import { loadProfileForValidation } from '../profile-loader-utils.js';
import { SnapshotGenerator } from '../snapshot-generator.js';
import { StructureDefinitionLoader } from '../structure-definition-loader.js';
import type { ElementDefinition, StructureDefinition } from '../structure-definition-types.js';
import { createValidationErrorIssue, createValidationInfoIssue, createValidationWarningIssue, dedupeExactIssues, dedupeIssues, dedupeIssuesWithTrace, dedupeResourceTreeIssues, suppressRedundantBindingWarnings, type MultiAspectValidateResult, type ValidateOneFn } from '../validation-utils.js';
import { RecordsValidator, validateRecordsBatch, validateRecordsResource, validateResourceStructure, type RecordsBatchValidationContext } from '../validator-engine.js';
import { validateBundleEntryResources } from '../validator-initialization';
import { applyProfileLoadingSettings, buildTerminologyResolutionConfig } from '../validator-runtime-settings';
import { getEngineLogger, logger, setEngineLogger, type EngineLogger } from '../../logger.js';
import { clearCanonicalPinCaches, recordProfilePackageProvenance } from '../../package/canonical-pin-context.js';
import { getCustomRulesSource, getProfileSource, setCustomRulesSource, setProfileSource, type CustomRulesSource, type ProfileSource } from '../../persistence/index.js';
import { getTerminologyHttpTransport, setTerminologyHttpTransport, type TerminologyHttpResponse, type TerminologyHttpTransport } from '../../validators/terminology-http-transport.js';
import { getTerminologyBrokerObserver, setTerminologyBrokerObserver, type TerminologyBrokerObservation } from '../../validators/terminology-subsumes-request.js';
import { ValueSetValidator } from '../../validators/valueset-validator.js';

describe("validation-issue-dedupe-bundle-constraints", () => {
  function specificConstraint(entryIndex: number) {
    return issue({
      code: 'constraint-violation-pat-1',
      path: `Bundle.entry[${entryIndex}].resource/*Patient/p${entryIndex}*/.contact[0]`,
      resourceType: 'Patient',
      message: 'pat-1: contact requires identifying information',
    });
  }

  function genericConstraint(entryIndex: number) {
    return issue({
      code: 'profile-constraint-violation',
      path: `Bundle.entry[${entryIndex}].resource/*Patient/p${entryIndex}*/.contact[0]`,
      resourceType: 'Patient',
      message: "Constraint 'pat-1' failed",
      ruleId: 'pat-1',
      details: { constraintKey: 'pat-1' },
    });
  }

  describe('Bundle entry constraint dedupe', () => {
    it('suppresses a generic copy in the same Bundle entry', () => {
      const specific = specificConstraint(0);

      expect(dedupeIssues([specific, genericConstraint(0)])).toEqual([specific]);
    });

    it('keeps an independent generic finding from another Bundle entry', () => {
      const specific = specificConstraint(0);
      const independent = genericConstraint(1);

      expect(dedupeIssues([specific, independent])).toEqual([specific, independent]);
    });
  });
});

describe("validation-issue-dedupe-bundle-terminology", () => {
  const terminologyDetails = {
    system: 'http://terminology.hl7.org/CodeSystem/v2-0203',
    code: 'PRN',
    display: 'Provider identifier',
  };

  describe('Bundle entry terminology dedupe', () => {
    it('prefers the resource-qualified child display finding over its parent copy', () => {
      const parent = issue({
        aspect: 'terminology',
        severity: 'warning',
        code: 'terminology-display-mismatch',
        message: 'Wrong Display Name Provider identifier',
        path: 'Bundle.entry[0].resource.identifier[0].type.coding[0].display',
        resourceType: 'Bundle',
        details: terminologyDetails,
      });
      const child = issue({
        aspect: 'terminology',
        severity: 'error',
        code: 'terminology-display-mismatch',
        message: 'Wrong Display Name Provider identifier',
        path:
          'Bundle.entry[0].resource/*Practitioner/practitioner-1*/.identifier[0].type.coding[0].display',
        resourceType: 'Practitioner',
        details: {
          ...terminologyDetails,
          fieldPath: 'Practitioner.identifier[0].type.coding[0].display',
          bundleUnit: {
            entryIndex: 0,
            resourceType: 'Practitioner',
            resourceId: 'practitioner-1',
          },
        },
      });

      expect(dedupeIssues([parent, child])).toEqual([child]);
    });

    it('prefers a resource-qualified child for otherwise exact terminology copies', () => {
      const parent = issue({
        aspect: 'terminology',
        severity: 'warning',
        code: 'terminology-code-inactive',
        message: 'The concept PRN is inactive',
        path: 'Bundle.entry[0].resource.identifier[0].type.coding[0].code',
        resourceType: 'Bundle',
        details: terminologyDetails,
      });
      const child = issue({
        ...parent,
        id: 'child-inactive-code',
        path:
          'Bundle.entry[0].resource/*Practitioner/practitioner-1*/.identifier[0].type.coding[0].code',
        resourceType: 'Practitioner',
      });

      expect(dedupeIssues([parent, child])).toEqual([child]);
    });

    it('keeps equivalent findings from different Bundle entries distinct', () => {
      const firstEntry = issue({
        aspect: 'terminology',
        severity: 'warning',
        code: 'terminology-display-mismatch',
        message: 'Wrong Display Name Provider identifier',
        path: 'Bundle.entry[0].resource.identifier[0].type.coding[0].display',
        resourceType: 'Bundle',
        details: terminologyDetails,
      });
      const secondEntry = {
        ...firstEntry,
        id: 'second-entry',
        path: 'Bundle.entry[1].resource.identifier[0].type.coding[0].display',
      };

      expect(dedupeIssues([firstEntry, secondEntry])).toEqual([
        firstEntry,
        secondEntry,
      ]);
    });

    it('suppresses lower-severity information terminology-coding-missing-system when a warning exists at the same path (Fix #74b)', () => {
      const withWarning = dedupeIssues([
        issue({
          aspect: 'terminology',
          severity: 'warning',
          code: 'terminology-coding-missing-system',
          path: 'Questionnaire.item[0].answerOption[0].valueCoding',
          resourceType: 'Questionnaire',
          message: 'Coding has no system',
        }),
        issue({
          aspect: 'terminology',
          severity: 'information',
          code: 'terminology-coding-missing-system',
          path: 'Questionnaire.item[0].answerOption[0].valueCoding',
          resourceType: 'Questionnaire',
          message: 'Coding has no system',
        }),
      ]);
      expect(withWarning).toHaveLength(1);
      expect(withWarning[0].severity).toBe('warning');

      const standaloneInfo = dedupeIssues([
        issue({
          aspect: 'terminology',
          severity: 'information',
          code: 'terminology-coding-missing-system',
          path: 'Questionnaire.item[0].answerOption[0].valueCoding',
          resourceType: 'Questionnaire',
          message: 'Coding has no system',
        }),
      ]);
      expect(standaloneInfo).toHaveLength(1);
      expect(standaloneInfo[0].severity).toBe('information');
    });

    it('suppresses sd-pattern-coding-missing-code when terminology-coding-missing-code exists at the Coding path (Fix #113)', () => {
      const codingIssue = issue({
        aspect: 'terminology',
        severity: 'warning',
        code: 'terminology-coding-missing-code',
        path: 'StructureDefinition.differential.element[0].patternCodeableConcept.coding[0]',
        resourceType: 'StructureDefinition',
        message: "No code provided for CodeSystem 'https://gematik.de/fhir/isik/CodeSystem/TestCodeSystem'",
      });
      const sdPatternCopy = issue({
        aspect: 'profile',
        severity: 'warning',
        code: 'sd-pattern-coding-missing-code',
        path: 'StructureDefinition.differential.element[0].patternCodeableConcept.coding[0].code',
        resourceType: 'StructureDefinition',
        message: "No code provided for CodeSystem 'https://gematik.de/fhir/isik/CodeSystem/TestCodeSystem'",
      });

      expect(dedupeIssues([sdPatternCopy, codingIssue])).toEqual([codingIssue]);
      expect(dedupeIssues([sdPatternCopy])).toEqual([sdPatternCopy]);
    });
  });
});

describe("validation-issue-dedupe-pattern-mismatch", () => {
  const CATEGORY_PATTERN = {
    coding: [{ code: 'vital-signs', system: 'http://terminology.hl7.org/CodeSystem/observation-category' }],
  };

  function parentMismatch(path = 'Observation.category[0]') {
    return issue({
      aspect: 'profile',
      code: 'profile-pattern-mismatch',
      severity: 'error',
      path,
      resourceType: 'Observation',
      message: `Element ${path} does not match required pattern: expected ${JSON.stringify(CATEGORY_PATTERN)}`,
      details: { expectedPattern: JSON.stringify(CATEGORY_PATTERN) },
    });
  }

  function childMismatch(path = 'Observation.category[0].coding[0]') {
    return issue({
      aspect: 'structural',
      code: 'profile-pattern-mismatch',
      severity: 'error',
      path,
      resourceType: 'Observation',
      message: `Element '${path}' does not contain an item matching pattern entry 0`,
    });
  }

  describe('pattern mismatch dedupe', () => {
    it('keeps only the deeper diagnostic when both walks report one violation', () => {
      const deduped = dedupeIssues([parentMismatch(), childMismatch()]);

      expect(deduped).toHaveLength(1);
      expect(deduped[0].path).toBe('Observation.category[0].coding[0]');
    });

    it('records the suppression under a named rule', () => {
      const { suppressions } = dedupeIssuesWithTrace([parentMismatch(), childMismatch()]);

      expect(suppressions.map(entry => entry.ruleId)).toContain('specific-pattern-mismatch-over-parent');
    });

    it('keeps a lone parent diagnostic when nothing deeper was reported', () => {
      const deduped = dedupeIssues([parentMismatch()]);

      expect(deduped).toHaveLength(1);
      expect(deduped[0].path).toBe('Observation.category[0]');
    });

    it('keeps mismatches on sibling elements that share a path prefix', () => {
      const deduped = dedupeIssues([
        parentMismatch('Observation.category[0]'),
        childMismatch('Observation.categoryExtra[0].coding[0]'),
      ]);

      expect(deduped.map(entry => entry.path)).toEqual(expect.arrayContaining([
        'Observation.category[0]',
        'Observation.categoryExtra[0].coding[0]',
      ]));
      expect(deduped).toHaveLength(2);
    });

    it('keeps mismatches reported on different repeats of the same element', () => {
      const deduped = dedupeIssues([
        parentMismatch('Observation.category[0]'),
        childMismatch('Observation.category[1].coding[0]'),
      ]);

      expect(deduped.map(entry => entry.path)).toEqual(expect.arrayContaining([
        'Observation.category[0]',
        'Observation.category[1].coding[0]',
      ]));
      expect(deduped).toHaveLength(2);
    });

    it('suppresses parent or same-path profile-slice-pattern-mismatch when deeper profile-pattern-mismatch exists', () => {
      const bundleSliceMismatch = issue({
        aspect: 'profile',
        code: 'profile-slice-pattern-mismatch',
        severity: 'error',
        path: 'Bundle.entry[3].resource.category[0]',
        resourceType: 'Bundle',
        message: 'Slice ServiceRequest pattern mismatch',
      });
      const entryPatternMismatch = issue({
        aspect: 'profile',
        code: 'profile-pattern-mismatch',
        severity: 'error',
        path: 'Bundle.entry[3].resource/*ServiceRequest/sr-1*/.category[0].coding[0]',
        resourceType: 'ServiceRequest',
        message: 'Pattern mismatch at coding[0]',
      });
      const samePathSlice = issue({
        aspect: 'profile',
        code: 'profile-slice-pattern-mismatch',
        severity: 'error',
        path: 'Observation.category[0].coding[0]',
        resourceType: 'Observation',
        message: 'Same path slice mismatch',
      });
      const siblingSlice = issue({
        aspect: 'profile',
        code: 'profile-slice-pattern-mismatch',
        severity: 'error',
        path: 'Observation.category[1]',
        resourceType: 'Observation',
        message: 'Distinct repeat slice mismatch',
      });

      const deduped = dedupeIssues([bundleSliceMismatch, entryPatternMismatch]);
      expect(deduped).toHaveLength(1);
      expect(deduped[0].code).toBe('profile-pattern-mismatch');

      expect(dedupeIssues([samePathSlice, childMismatch()])).toHaveLength(1);
      expect(dedupeIssues([bundleSliceMismatch])).toHaveLength(1);
      expect(dedupeIssues([siblingSlice, childMismatch()])).toHaveLength(2);
    });
  });
});

describe("validation-issue-helpers", () => {
  describe("core issue helpers", () => {
    it("creates deterministic IDs while preserving the lean engine issue shape", () => {
      const first = createValidationErrorIssue(
        "profile",
        "profile-not-found",
        "Profile was not found",
        { profile: "https://example.org/Profile" },
        "meta.profile",
      );
      const second = createValidationErrorIssue(
        "profile",
        "profile-not-found",
        "Profile was not found",
        { profile: "https://example.org/Profile" },
        "meta.profile",
      );

      expect(first.id).toBe(second.id);
      expect(first).toMatchObject({
        aspect: "profile",
        severity: "error",
        code: "profile-not-found",
        path: "meta.profile",
        details: { profile: "https://example.org/Profile" },
      });
      expect(first.timestamp).toBeInstanceOf(Date);
    });

    it("includes the path and details in issue identity", () => {
      const atSubject = createValidationErrorIssue(
        "reference",
        "internal-error",
        "Resolution failed",
        { reference: "Patient/example" },
        "subject",
      );
      const atPerformer = createValidationErrorIssue(
        "reference",
        "internal-error",
        "Resolution failed",
        { reference: "Patient/example" },
        "performer[0]",
      );

      expect(atSubject.id).not.toBe(atPerformer.id);
    });

    it("handles cyclic details and keeps information severity", () => {
      const details: Record<string, unknown> = {};
      details.self = details;

      const issueResult = createValidationInfoIssue(
        "profile",
        "profile-not-found",
        "Profile unavailable",
        details,
      );

      expect(issueResult).toMatchObject({
        severity: "info",
        details,
      });
    });

    it("creates warning issues through the same identity policy", () => {
      const warning = createValidationWarningIssue(
        "profile",
        "profile-not-resolved",
        "Profile unavailable",
        { profile: "https://example.org/Profile" },
        "meta.profile",
      );

      expect(warning).toMatchObject({
        severity: "warning",
        path: "meta.profile",
      });
    });
  });
});

describe("validation-utils-binding-type-mismatch", () => {
  function typeMismatch(path: string) {
    return issue({
      aspect: 'structural',
      severity: 'error',
      code: 'structural-type-mismatch',
      path,
      resourceType: 'Observation',
      message: 'Expected Quantity, found string',
    });
  }

  function undeterminedSystem(path: string) {
    return issue({
      aspect: 'terminology',
      severity: 'error',
      code: 'terminology-system-undetermined',
      path,
      resourceType: 'Observation',
      message: 'The code system cannot be inferred from the ValueSet',
    });
  }

  describe('binding diagnostics on structurally mismatched values', () => {
    it('keeps the type error without a secondary code-system inference error', () => {
      const structural = typeMismatch('Observation.valueString');
      const terminology = undeterminedSystem('Observation.value[x]');

      expect(suppressRedundantBindingWarnings([structural, terminology]))
        .toEqual([structural]);
    });

    it('retains system inference errors without a type error at that value', () => {
      const unrelated = typeMismatch('Observation.valueString');
      const terminology = undeterminedSystem('Observation.status');

      expect(suppressRedundantBindingWarnings([unrelated, terminology]))
        .toEqual([unrelated, terminology]);
      expect(suppressRedundantBindingWarnings([terminology])).toEqual([terminology]);
    });

    it('does not suppress findings for another repeated element', () => {
      const structural = typeMismatch('Observation.component[0].valueString');
      const secondary = undeterminedSystem('Observation.component[0].value[x]');
      const independent = undeterminedSystem('Observation.component[1].value[x]');
      const warning = issue({
        aspect: 'terminology',
        severity: 'warning',
        code: 'terminology-binding-extensible',
        path: 'Observation.component[1].value[x]',
        message: 'Value is outside the extensible binding',
      });

      expect(suppressRedundantBindingWarnings([structural, secondary, independent, warning]))
        .toEqual([structural, independent, warning]);
    });

    it('preserves a definitive required-membership violation', () => {
      const structural = typeMismatch('Observation.valueString');
      const binding = issue({
        aspect: 'terminology',
        severity: 'error',
        code: 'terminology-binding-required',
        path: 'Observation.value[x]',
        message: 'Code is not in the required ValueSet',
      });

      expect(suppressRedundantBindingWarnings([structural, binding]))
        .toEqual([structural, binding]);
    });
  });

  describe('binding warnings next to an invalid code', () => {
    it('drops only the preferred warning of the repeat whose code is invalid', () => {
      const invalidCode = issue({
        aspect: 'terminology',
        severity: 'error',
        code: 'terminology-code-invalid',
        path: 'ImagingStudy.series[0].performer[1].function.coding[0].code',
        message: "Unknown code 'ZZZZ'",
      });
      const binding = (index: number) => issue({
        aspect: 'terminology',
        severity: 'warning',
        code: 'terminology-binding-preferred',
        path: `ImagingStudy.series[0].performer[${index}].function`,
        message: 'Code is not in the preferred ValueSet',
      });

      const [first, second] = [binding(0), binding(1)];

      expect(suppressRedundantBindingWarnings([invalidCode, first, second]))
        .toEqual([invalidCode, first]);
    });

    it('retains extensible binding warnings alongside invalid CodeSystem code errors', () => {
      const legalStateInvalid = issue({
        aspect: 'terminology',
        severity: 'error',
        code: 'terminology-code-invalid',
        path: 'Contract.legalState.coding[0].code',
        message: "Unknown code 'invalid-code-test'",
      });
      const legalStateExtensible = issue({
        aspect: 'terminology',
        severity: 'warning',
        code: 'terminology-binding-extensible',
        path: 'Contract.legalState',
        message: 'Code is not in extensible ValueSet',
      });
      const relationshipInvalid = issue({
        aspect: 'terminology',
        severity: 'error',
        code: 'terminology-code-invalid',
        path: 'Contract.term[0].asset[0].relationship.code',
        message: "Unknown code 'invalid-code-test'",
      });
      const relationshipExtensible = issue({
        aspect: 'terminology',
        severity: 'warning',
        code: 'terminology-binding-extensible',
        path: 'Contract.term[0].asset[0].relationship',
        message: 'Code is not in extensible ValueSet',
      });

      const all = [legalStateInvalid, legalStateExtensible, relationshipInvalid, relationshipExtensible];
      expect(suppressRedundantBindingWarnings(all)).toEqual(all);
    });
  });
});

describe("validation-utils-dedupe-regressions", () => {
  describe("validation issue dedupe regressions", () => {
    it("keeps a best-practice warning beside weaker MustSupport advice on the same field", () => {
      const support = issue({ code: "profile-mustsupport-missing", severity: "information", path: "Observation.effective[x]" });
      const practice = issue({ code: "best-practice-missing-effective", severity: "warning", path: support.path });
      expect(dedupeIssues([support, practice])).toContain(practice);
      expect(dedupeIssues([support, { ...practice, severity: "information" }])).toEqual([support]);
      expect(dedupeIssues([{ ...support, severity: "warning" }, practice])).toHaveLength(1);
    });

    it("reports one wrong display once whether its extension is named by position or by url", () => {
      const display = (path: string, severity: "error" | "warning", aspect: "terminology" | "profile") => issue({
        aspect,
        code: "terminology-display-mismatch",
        severity,
        path,
        resourceType: "Patient",
        message: "Wrong Display Name 'Other' for urn:oid:2.16.840.1.113883.6.238#2135-2",
        details: { fieldPath: path, system: "urn:oid:2.16.840.1.113883.6.238", code: "2135-2", display: "Other" },
      });

      expect(dedupeIssues([
        display("Patient.extension[0].extension[0].valueCoding.display", "warning", "terminology"),
        display("Patient.extension[0].extension[url='ombCategory'].valueCoding.display", "error", "profile"),
      ]).map(finding => finding.severity)).toEqual(["error"]);
    });

    it("keeps the same invalid uri in two repeats as two findings", () => {
      const invalidUri = (path: string) => issue({
        aspect: "structural",
        code: "structural-invalid-uri",
        severity: "error",
        path,
        resourceType: "Patient",
        message: "URI 'not a uri' contains whitespace and is not a valid absolute URI",
        details: { fieldPath: path, value: "not a uri" },
      });

      expect(dedupeIssues([
        invalidUri("Patient.identifier[0].system"),
        invalidUri("Patient.identifier[1].system"),
      ]).map(finding => finding.path)).toEqual([
        "Patient.identifier[0].system",
        "Patient.identifier[1].system",
      ]);
    });

    it("can remove exact child copies without re-running cross-code suppression", () => {
      const dom3 = issue({
        aspect: "profile",
        code: "profile-constraint-violation",
        severity: "error",
        path: "Patient",
        message: "Constraint 'dom-3' failed",
        details: { constraintKey: "dom-3", containedId: "null" },
      });
      const structural = issue({
        aspect: "structural",
        code: "invalid",
        severity: "error",
        path: "Patient.contained[3]",
        message: "The contained resource 'null' is not referenced",
      });

      expect(dedupeExactIssues([dom3, structural, { ...structural }])).toEqual([
        dom3,
        structural,
      ]);
    });

    it("treats info and information as the same severity when deduping", () => {
      const deduped = dedupeIssues([
        issue({
          code: "dom-6",
          severity: "info",
          path: "Patient.text",
          resourceType: "Patient",
          message: "A resource should have narrative for robust management",
        }),
        issue({
          code: "dom-6",
          severity: "information",
          path: "Patient.text",
          resourceType: "Patient",
          message: "A resource should have narrative for robust management",
        }),
      ]);

      expect(deduped).toHaveLength(1);
    });

    it("prefers a contained CodeSystem canonical diagnostic over a generic URI copy", () => {
      const specific = issue({
        aspect: "terminology",
        code: "tx-codesystem-url-not-absolute",
        severity: "error",
        path: "ValueSet.contained[0].url",
        message: "Canonical URLs in contained resources must be absolute URLs",
      });
      const generic = issue({
        aspect: "structural",
        code: "structural-invalid-uri",
        severity: "error",
        path: "ValueSet.contained[0].url",
        message: "URI 'c1' is not a valid absolute URI",
      });

      expect(dedupeIssues([specific, generic])).toEqual([specific]);
    });

    it("uses rebased resource-tree paths instead of stale child fieldPath details", () => {
      const specific = issue({
        code: "tx-codesystem-url-not-absolute",
        path: "ValueSet.contained[0].url",
        details: { fieldPath: "ValueSet.contained[0].url" },
      });
      const recursive = issue({
        code: "structural-invalid-uri",
        path: "ValueSet.contained[0].url",
        details: { fieldPath: "CodeSystem.url", originalPath: "CodeSystem.url" },
      });

      expect(dedupeResourceTreeIssues([specific, recursive])).toEqual([specific]);
    });

    it("dedupes the same missing slice child reported by structural and profile walks", () => {
      const message =
        "Element Patient.identifier[0].system has too few values: expected at least 1, found 0";
      const deduped = dedupeIssues([
        {
          id: "structural-copy",
          aspect: "structural",
          severity: "error",
          code: "structural-cardinality-min",
          message,
          path: "Patient.identifier[0].system",
          profile: "http://example.org/Patient",
          timestamp: new Date(),
          details: { min: 1, actual: 0 },
        },
        {
          id: "slice-copy",
          aspect: "profile",
          severity: "error",
          code: "structural-cardinality-min",
          message,
          path: "Patient.identifier[0].system",
          profile: "http://example.org/Patient|2.0.0",
          timestamp: new Date(),
          details: { sliceName: "memberid", expectedMin: 1, actualCount: 0 },
        },
      ]);

      expect(deduped).toHaveLength(1);
    });

    it("prefers a rebased Bundle child cardinality over the parent slice copy", () => {
      const parentSlice = issue({
        aspect: "structural",
        code: "structural-cardinality-min",
        severity: "error",
        path: "Bundle.entry[4].resource.effective[x]",
        resourceType: "Bundle",
        message:
          "Element Bundle.entry[4].resource.effective[x] has too few values: expected at least 1, found 0",
        details: { sliceName: "medicationstatement", expectedMin: 1, actualCount: 0 },
      });
      const rebasedChild = issue({
        aspect: "structural",
        code: "structural-cardinality-min",
        severity: "error",
        path: "Bundle.entry[4].resource/*MedicationStatement/example*/.effective[x]",
        resourceType: "Bundle",
        message:
          "Element MedicationStatement.effective[x] has too few values: expected at least 1, found 0",
        details: { min: 1, actual: 0 },
      });

      expect(dedupeIssues([parentSlice, rebasedChild])).toEqual([rebasedChild]);
    });

    it("prefers the CodeSystem property diagnostic over its generic Coding duplicate", () => {
      const deduped = dedupeIssues([
        issue({
          aspect: "terminology",
          code: "terminology-code-invalid",
          severity: "error",
          path: "CodeSystem.concept[1].property[0].valueCoding.code",
          resourceType: "CodeSystem",
          message: "Unknown code",
          details: { system: "http://example.org/cs", code: "missing" },
        }),
        issue({
          aspect: "terminology",
          code: "tx-codesystem-concept-property-code-invalid",
          severity: "error",
          path: "CodeSystem.concept[1].property[0].value.ofType(Coding).code",
          resourceType: "CodeSystem",
          message: "Unknown property code",
          details: { system: "http://example.org/cs", code: "missing" },
        }),
      ]);

      expect(deduped).toHaveLength(1);
      expect(deduped[0].code).toBe("tx-codesystem-concept-property-code-invalid");
    });

    it("dedupes the same contained issue with and without navigation comments", () => {
      const deduped = dedupeIssues([
        issue({
          code: "structural-invalid-id",
          severity: "error",
          path: "Condition.contained[0]/*Practitioner/too-long*/.id",
          resourceType: "Condition",
          message: "Invalid Resource id: Too long",
        }),
        issue({
          code: "structural-invalid-id",
          severity: "error",
          path: "Condition.contained[0].id",
          resourceType: "Condition",
          message: "Invalid Resource id: Too long",
        }),
      ]);

      expect(deduped).toHaveLength(1);
    });

    it("suppresses generic presence advice when MustSupport already owns the same missing path", () => {
      const mustSupport = issue({
        aspect: "profile",
        code: "profile-mustsupport-missing",
        severity: "info",
        path: "Observation.effective[x]",
        resourceType: "Observation",
      });
      const bestPractice = issue({
        aspect: "structural",
        code: "best-practice-missing-effective",
        severity: "info",
        path: "Observation.effective[x]",
        resourceType: "Observation",
      });

      const traced = dedupeIssuesWithTrace([bestPractice, mustSupport]);

      expect(traced.issues).toEqual([mustSupport]);
      expect(traced.suppressions).toContainEqual({
        ruleId: "mustsupport-over-best-practice-presence",
        issue: bestPractice,
      });
    });

    it("keeps one extension max-cardinality issue when generic slicing reports the same excess", () => {
      const extensionIssue = issue({
        aspect: "profile",
        code: "profile-extension-max-cardinality",
        severity: "error",
        path: "PractitionerRole.extension",
        resourceType: "PractitionerRole",
        details: {
          url: "http://example.test/StructureDefinition/network-reference",
          max: "1",
          found: 2,
        },
      });
      const sliceIssue = issue({
        aspect: "profile",
        code: "profile-slice-max-cardinality",
        severity: "error",
        path: "PractitionerRole.extension",
        resourceType: "PractitionerRole",
        details: {
          sliceName: "network-reference",
          max: "1",
          actual: 2,
        },
      });

      const traced = dedupeIssuesWithTrace([sliceIssue, extensionIssue]);

      expect(traced.issues).toEqual([extensionIssue]);
      expect(traced.suppressions).toContainEqual({
        ruleId: "extension-max-over-slice-max",
        issue: sliceIssue,
      });
    });

    it("reports the suppression rule when tracing dedupe decisions", () => {
      const specific = issue({
        code: "questionnaire-missing-status",
        path: "Questionnaire.status",
        message: "Questionnaire.status is required",
      });
      const generic = issue({
        code: "structural-cardinality-min",
        path: "Questionnaire.status",
        message: "Questionnaire.status is required",
      });

      const traced = dedupeIssuesWithTrace([specific, generic]);

      expect(traced.issues).toEqual([specific]);
      expect(traced.suppressions).toEqual([
        {
          ruleId: "specific-required-over-cardinality-min",
          issue: generic,
        },
      ]);
    });

    it("preserves distinct slice issues on the same path", () => {
      const deduped = dedupeIssues([
        issue({ ruleId: "slice-min-Slice1", details: { sliceName: "Slice1" } }),
        issue({ ruleId: "slice-min-Slice2", details: { sliceName: "Slice2" } }),
        issue({ ruleId: "slice-min-Slice1", details: { sliceName: "Slice1" } }),
      ]);

      expect(deduped).toHaveLength(2);
      expect(deduped.map((i) => i.ruleId)).toEqual([
        "slice-min-Slice1",
        "slice-min-Slice2",
      ]);
    });

    it("preserves same slice issues that originate from different imposed profiles", () => {
      const deduped = dedupeIssues([
        issue({
          ruleId: "slice-min-composition-conformance",
          path: "Bundle",
          details: {
            sliceName: "composition",
            sourceProfile:
              "http://hl7.eu/fhir/eps/StructureDefinition/bundle-eu-eps",
          },
        }),
        issue({
          ruleId: "slice-min-composition-conformance",
          path: "Bundle",
          details: {
            sliceName: "composition",
            sourceProfile:
              "http://hl7.org/fhir/uv/ips/StructureDefinition/Bundle-uv-ips",
          },
        }),
      ]);

      expect(deduped).toHaveLength(2);
    });

    it("dedupes equivalent resource-prefixed and relative paths", () => {
      const deduped = dedupeIssues([
        issue({
          code: "terminology-code-invalid",
          severity: "warning",
          path: "Organization.meta.tag",
          resourceType: "Organization",
          details: { resourceType: "Organization" },
        }),
        issue({
          code: "terminology-code-invalid",
          severity: "warning",
          path: "meta.tag",
          resourceType: "Organization",
          details: { resourceType: "Organization" },
        }),
      ]);

      expect(deduped).toHaveLength(1);
    });

    it("dedupes abstract and indexed MustSupport paths for the same missing element", () => {
      const deduped = dedupeIssues([
        issue({
          aspect: "profile",
          code: "profile-mustsupport-missing",
          severity: "info",
          path: "ServiceRequest.category.coding.display",
          resourceType: "ServiceRequest",
          message:
            "MustSupport element is not populated; verify support or availability when applicable: ServiceRequest.category.coding.display",
        }),
        issue({
          aspect: "profile",
          code: "profile-mustsupport-missing",
          severity: "info",
          path: "ServiceRequest.category[0].coding[0].display",
          resourceType: "ServiceRequest",
          message:
            "MustSupport element is not populated; verify support or availability when applicable: ServiceRequest.category[0].coding[0].display",
        }),
      ]);

      expect(deduped).toHaveLength(1);
      expect(deduped[0].path).toBe("ServiceRequest.category.coding.display");
    });

    it("prefers slice-specific MustSupport issues over generic copies in the same bundle entry", () => {
      const deduped = dedupeIssues([
        issue({
          aspect: "profile",
          code: "profile-mustsupport-missing",
          severity: "info",
          path: "Bundle.entry[1].resource/*Patient/p1*/.name.prefix",
          resourceType: "Patient",
          details: {
            fieldPath: "Patient.name.prefix",
            bundleUnit: {
              entryIndex: 1,
              resourceType: "Patient",
              resourceId: "p1",
            },
          },
        }),
        issue({
          aspect: "profile",
          code: "profile-mustsupport-missing",
          severity: "warning",
          path: "Bundle.entry[1].resource/*Patient/p1*/.name[0]:name.prefix",
          resourceType: "Patient",
          details: {
            sliceName: "name",
            fieldPath: "Patient.name[0]:name.prefix",
            bundleUnit: {
              entryIndex: 1,
              resourceType: "Patient",
              resourceId: "p1",
            },
          },
        }),
      ]);

      expect(deduped).toHaveLength(1);
      expect(deduped[0].path).toBe(
        "Bundle.entry[1].resource/*Patient/p1*/.name[0]:name.prefix",
      );
      expect(deduped[0].severity).toBe("warning");
    });

    it("folds cross-selector extension[0] and extension[url=...] constraint duplicates in bundle entries while keeping distinct indices apart", () => {
      const message = "MwSt Format muss 1-5 Stellen inkl. Trenner und 2 Nachkommastellen haben.";
      const url = "http://fhir.abda.de/eRezeptAbgabedaten/StructureDefinition/DAV-EX-ERP-MwStSatz";
      const deduped = dedupeExactIssues([
        issue({
          aspect: "profile",
          code: "constraint-violation-EX-MwStSatz-1",
          severity: "error",
          path: "Bundle.entry[3].resource.lineItem[0].priceComponent[0].extension[0].valueDecimal",
          resourceType: "Bundle",
          ruleId: "EX-MwStSatz-1",
          message,
          details: { constraintKey: "EX-MwStSatz-1" },
        }),
        issue({
          aspect: "profile",
          code: "constraint-violation-EX-MwStSatz-1",
          severity: "error",
          path: `Bundle.entry[3].resource/*Invoice/inv-1*/.lineItem[0].priceComponent[0].extension[url='${url}'].valueDecimal`,
          resourceType: "Bundle",
          ruleId: "EX-MwStSatz-1",
          message,
          details: { constraintKey: "EX-MwStSatz-1" },
        }),
        issue({
          aspect: "profile",
          code: "constraint-violation-EX-MwStSatz-1",
          severity: "error",
          path: "Bundle.entry[3].resource.lineItem[1].priceComponent[0].extension[0].valueDecimal",
          resourceType: "Bundle",
          ruleId: "EX-MwStSatz-1",
          message,
          details: { constraintKey: "EX-MwStSatz-1" },
        }),
      ]);

      expect(deduped.map(finding => finding.path)).toEqual([
        `Bundle.entry[3].resource/*Invoice/inv-1*/.lineItem[0].priceComponent[0].extension[url='${url}'].valueDecimal`,
        "Bundle.entry[3].resource.lineItem[1].priceComponent[0].extension[0].valueDecimal",
      ]);
    });

    it("suppresses redundant extension-resolution-undetermined info beside profile-extension-not-found for the same path and URL", () => {
      const extUrl = "http://ns.electronichealth.net.au/id/hi/ihi/1.0/StructureDefinition/ihi-status";
      const path = "MedicationRequest.contained[0].identifier[0].extension[0]";
      const notFound = issue({
        aspect: "profile",
        code: "profile-extension-not-found",
        severity: "error",
        path,
        resourceType: "Patient",
        details: { reason: "extension-definition-unavailable", extensionType: "extension", url: extUrl },
      });
      const undeterminedSame = issue({
        aspect: "profile",
        code: "profile-extension-validation-error",
        severity: "information",
        path,
        resourceType: "Patient",
        details: { reason: "extension-resolution-undetermined", extensionType: "extension", url: extUrl },
      });
      const undeterminedOtherUrl = issue({
        aspect: "profile",
        code: "profile-extension-validation-error",
        severity: "information",
        path: "MedicationRequest.contained[0].identifier[0].extension[1]",
        resourceType: "Patient",
        details: {
          reason: "extension-resolution-undetermined",
          extensionType: "extension",
          url: "http://example.test/StructureDefinition/other",
        },
      });
      const unrelatedLoaderError = issue({
        aspect: "profile",
        code: "profile-extension-validation-error",
        severity: "error",
        path,
        resourceType: "Patient",
        details: { reason: "unexpected-loader-exception", url: extUrl },
      });

      const traced = dedupeIssuesWithTrace([
        notFound,
        undeterminedSame,
        undeterminedOtherUrl,
        unrelatedLoaderError,
      ]);

      expect(traced.issues).toEqual([notFound, undeterminedOtherUrl, unrelatedLoaderError]);
      expect(traced.suppressions).toContainEqual({
        ruleId: "extension-not-found-over-undetermined",
        issue: undeterminedSame,
      });
    });
  });
});

describe("validation-utils-required-binding-dedupe", () => {
  describe("required-binding issue dedupe", () => {
    it("keeps the specific terminology error over the generic profile copy", () => {
      const path = "Procedure.statusReason.coding[0]";
      const valueSet =
        "https://www.medizininformatik-initiative.de/fhir/ext/modul-mtb/ValueSet/mii-vs-mtb-therapiestatusgrund";
      const terminologyIssue = issue({
        aspect: "terminology",
        code: "terminology-binding-required-code",
        severity: "error",
        path,
        resourceType: "Procedure",
        message: `Code 'regular-completion' is not in value set '${valueSet}'`,
        details: { valueSet, code: "regular-completion" },
      });
      const genericProfileIssue = issue({
        aspect: "structural",
        code: "profile-required-binding-violation",
        severity: "error",
        path,
        resourceType: "Procedure",
        message: `Value does not satisfy required binding to ${valueSet}`,
        details: { valueSet, codingCount: 1 },
      });

      expect(dedupeIssues([genericProfileIssue, terminologyIssue])).toEqual([
        terminologyIssue,
      ]);
    });

    it("keeps required-binding errors for different value sets at the same path", () => {
      const path = "Observation.code";
      const profileIssue = issue({
        aspect: "structural",
        code: "profile-required-binding-violation",
        severity: "error",
        path,
        resourceType: "Observation",
        message:
          "Value does not satisfy required binding to https://example.test/vs/a",
        details: { valueSet: "https://example.test/vs/a" },
      });
      const terminologyIssue = issue({
        aspect: "terminology",
        code: "terminology-binding-required",
        severity: "error",
        path,
        resourceType: "Observation",
        message: "Code x is not in value set https://example.test/vs/b",
        details: { valueSet: "https://example.test/vs/b", code: "x" },
      });

      expect(dedupeIssues([profileIssue, terminologyIssue])).toHaveLength(2);
    });
  });
});

describe("validator-cache-fast-paths", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    setProfileSource({});
    clearCanonicalPinCaches();
    await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });

  async function createTempPackageRoot(): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), 'records-cache-fast-paths-'));
    tempDirs.push(root);
    return root;
  }

  function makeCorePatient(description = 'Core Patient'): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      id: 'Patient',
      url: 'http://hl7.org/fhir/StructureDefinition/Patient',
      version: '4.0.1',
      fhirVersion: '4.0.1',
      name: 'Patient',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      description,
      snapshot: {
        element: [
          { id: 'Patient', path: 'Patient', min: 0, max: '*' },
          { id: 'Patient.active', path: 'Patient.active', min: 0, max: '1', type: [{ code: 'boolean' }] },
        ],
      },
    };
  }

  describe('validator cache fast paths', () => {
    it('reuses SnapshotGenerator results inside withPackageCatalogPreparation without reloading base profiles', async () => {
      const root = await createTempPackageRoot();
      const coreDir = path.join(root, 'hl7.fhir.r4.core#4.0.1', 'package');
      const igDir = path.join(root, 'example.ig#1.0.0', 'package');
      await mkdir(coreDir, { recursive: true });
      await mkdir(igDir, { recursive: true });
      const corePatient = makeCorePatient();
      const derivedUrl = 'https://example.test/StructureDefinition/DerivedPatient';
      const derived: StructureDefinition = {
        resourceType: 'StructureDefinition',
        id: 'DerivedPatient',
        url: derivedUrl,
        version: '1.0.0',
        fhirVersion: '4.0.1',
        name: 'DerivedPatient',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        baseDefinition: corePatient.url,
        differential: { element: [{ id: 'Patient.active', path: 'Patient.active', min: 1 }] },
      };
      await writeFile(path.join(coreDir, 'package.json'), JSON.stringify({ name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'] }));
      await writeFile(path.join(coreDir, 'StructureDefinition-Patient.json'), JSON.stringify(corePatient));
      await writeFile(path.join(igDir, 'package.json'), JSON.stringify({ name: 'example.ig', version: '1.0.0', fhirVersions: ['4.0.1'] }));
      await writeFile(path.join(igDir, 'StructureDefinition-DerivedPatient.json'), JSON.stringify(derived));

      const loader = new StructureDefinitionLoader(root, null, { autoDownload: false, prewarmProfileSource: false });
      await loader.waitForInitialization();
      loader.setPackageVersionPins({ 'hl7.fhir.r4.core': '4.0.1' });
      const generator = new SnapshotGenerator(loader);

      await withPackageCatalogPreparation(async () => {
        const loaded = await loader.loadProfile(`${derivedUrl}|1.0.0`, 'R4');
        expect(loaded).not.toBeNull();
        const loadRefSpy = vi.spyOn(loader, 'loadReferencedProfile');
        const first = await generator.generateSnapshot(loaded!, { fhirVersion: 'R4' });
        const second = await generator.generateSnapshot(loaded!, { fhirVersion: 'R4' });
        expect(first.find(el => el.path === 'Patient.active')?.min).toBe(1);
        expect(second.find(el => el.path === 'Patient.active')?.min).toBe(1);
        expect(second).not.toBe(first);
        expect(loadRefSpy).toHaveBeenCalledTimes(1);

        const materialized = await loadProfileForValidation(loader, generator, `${derivedUrl}|1.0.0`, 'R4');
        expect(materialized?.snapshot?.element?.length).toBeGreaterThan(0);
        expect(isPreparedProfileDefinition(materialized)).toBe(true);
        expect(preparedProfileBasis(materialized!)).toBe(currentPreparedPackageBasis());
      });
    });

    it('does not invalidate SDLoader scope on unrelated settings changes but does on profile-resolution changes', async () => {
      const root = await createTempPackageRoot();
      const loader = new StructureDefinitionLoader(root, null, { autoDownload: false, prewarmProfileSource: false });
      await loader.waitForInitialization();

      const first = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
      first.performance.batchSize = 10;
      loader.setProfileResolutionContext({ organizationId: 1, serverId: 2 }, first);
      const scope1 = loader.getDependencyCaptureScope();

      const unrelated = structuredClone(first);
      unrelated.performance.batchSize = 50;
      unrelated.advisorRules = [{ id: 'r1', enabled: true, priority: 1, match: {}, action: 'suppress' }];
      loader.setProfileResolutionContext({ organizationId: 1, serverId: 2 }, unrelated);
      expect(loader.getDependencyCaptureScope()).toBe(scope1);

      const resolveProfile = vi.fn<NonNullable<ProfileSource['resolveProfile']>>(async (_url, _version, supplied) => {
        expect(supplied?.performance.batchSize).toBe(50);
        return null;
      });
      setProfileSource({ resolveProfile });
      await loader.loadProfile('https://example.test/StructureDefinition/TenantOnly', 'R4');
      expect(resolveProfile).toHaveBeenCalledTimes(1);

      const resolutionChange = structuredClone(unrelated);
      resolutionChange.mode = 'offline';
      loader.setProfileResolutionContext({ organizationId: 1, serverId: 2 }, resolutionChange);
      expect(loader.getDependencyCaptureScope()).not.toBe(scope1);
    });

    it('uses batch cache for core URLs while keeping tenant URLs on resolveProfile', async () => {
      const root = await createTempPackageRoot();
      const loader = new StructureDefinitionLoader(root, null, { autoDownload: false, prewarmProfileSource: false });
      await loader.waitForInitialization();
      const corePatient = makeCorePatient();
      loader.cacheProfile(corePatient.url, corePatient, 'R4');
      const tenantUrl = 'https://example.test/StructureDefinition/TenantPatient';
      const tenantProfile: StructureDefinition = { ...corePatient, url: tenantUrl, version: '1.0.0' };
      const resolveProfile = vi.fn<NonNullable<ProfileSource['resolveProfile']>>(async () => tenantProfile);
      setProfileSource({ resolveProfile });
      loader.setProfileResolutionContext({ organizationId: 42 }, structuredClone(DEFAULT_VALIDATION_SETTINGS_R4));

      const loadProfileSpy = vi.spyOn(loader, 'loadProfile');
      const batch = await loader.loadProfilesBatch([corePatient.url, tenantUrl], 'R4');
      expect(batch.get(corePatient.url)?.url).toBe(corePatient.url);
      expect(batch.get(tenantUrl)?.url).toBe(tenantUrl);
      expect(resolveProfile).toHaveBeenCalledTimes(1);
      expect(loadProfileSpy).toHaveBeenCalledTimes(1);
      expect(loadProfileSpy).toHaveBeenCalledWith(tenantUrl, 'R4');
    });

    it('avoids warm local package reloads for unchanged pinned core files and detects file overwrites', async () => {
      const root = await createTempPackageRoot();
      const coreDir = path.join(root, 'hl7.fhir.r4.core#4.0.1', 'package');
      await mkdir(coreDir, { recursive: true });
      const filePath = path.join(coreDir, 'StructureDefinition-Patient.json');
      await writeFile(path.join(coreDir, 'package.json'), JSON.stringify({ name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'] }));
      await writeFile(filePath, JSON.stringify(makeCorePatient('Initial')));

      const loader = new StructureDefinitionLoader(root, null, { autoDownload: false, prewarmProfileSource: false });
      await loader.waitForInitialization();
      loader.setPackageVersionPins({ 'hl7.fhir.r4.core': '4.0.1' });

      const infoSpy = vi.spyOn(logger, 'info');
      const first = await loader.loadProfile('http://hl7.org/fhir/StructureDefinition/Patient', 'R4');
      const second = await loader.loadProfile('http://hl7.org/fhir/StructureDefinition/Patient', 'R4');
      expect(first?.description).toBe('Initial');
      expect(second?.description).toBe('Initial');
      const localLoadLogs = () => infoSpy.mock.calls.filter(([msg]) => msg === '[SDLoader] Loaded profile from local package source').length;
      expect(localLoadLogs()).toBe(1);

      await writeFile(filePath, JSON.stringify(makeCorePatient('Updated on disk')));
      const third = await loader.loadProfile('http://hl7.org/fhir/StructureDefinition/Patient', 'R4');
      expect(third?.description).toBe('Updated on disk');
      expect(localLoadLogs()).toBe(2);
    });

    it('skips no-op ValueSetValidator.setResolutionConfig updates and logs only on real changes', () => {
      const validator = new ValueSetValidator();
      const infoSpy = vi.spyOn(logger, 'info');
      const config = { strategy: 'local-only' as const, servers: [] };
      validator.setResolutionConfig(config);
      validator.setResolutionConfig(config);
      validator.setResolutionConfig({ ...config });
      const updates = () => infoSpy.mock.calls.filter(([msg]) =>
        typeof msg === 'string' && msg.includes('[ValueSetValidator] Resolution config updated')).length;
      expect(updates()).toBe(1);

      validator.setResolutionConfig({ strategy: 'local-first', servers: [] });
      expect(updates()).toBe(2);
    });

    it('prepares package catalog per profiled resource in onResourceValidated batches and verifies before callback', async () => {
      const profileUrl = 'https://example.test/StructureDefinition/ObservedPatient';
      const structureDef = { ...makeCorePatient(), url: profileUrl };
      const read = vi.fn(async () => 'catalog-data');
      let activeDuringValidation = false;
      let activeDuringCallback: boolean | undefined;

      const ctx = {
        sdLoader: {
          loadProfile: vi.fn(async () => structureDef),
          loadProfilesBatch: vi.fn(async () => new Map([[profileUrl, structureDef]])),
          setProfileResolutionContext: vi.fn(),
        },
        profileCache: { get: vi.fn(), set: vi.fn() },
        snapshotGenerator: {},
        structuralExecutor: {
          validate: vi.fn(async () => {
            activeDuringValidation = isPackageCatalogPreparationActive();
            await preparedPackageCatalog('test-key', read);
            await preparedPackageCatalog('test-key', read);
            return [];
          }),
        },
        profileExecutor: { validate: vi.fn(async () => []) },
        terminologyExecutor: { validate: vi.fn(async () => []) },
        referenceExecutor: { validate: vi.fn(async () => []) },
        invariantExecutor: { validate: vi.fn(async () => []) },
        metadataExecutor: { validate: vi.fn(async () => []) },
        customRuleExecutor: { validate: vi.fn(async () => []) },
        terminologyResourceValidator: { validate: vi.fn(() => []) },
        bestPracticeValidator: { validate: vi.fn(() => []) },
        strictMode: false,
      } as unknown as RecordsBatchValidationContext;

      const onResourceValidated = vi.fn(() => {
        activeDuringCallback = isPackageCatalogPreparationActive();
      });

      await validateRecordsBatch(
        [{ resourceType: 'Patient', id: 'p1', meta: { profile: [profileUrl] } }],
        {
          fhirVersion: 'R4',
          aspects: ['structural', 'profile'],
          settings: createDefaultValidationSettings('R4'),
          onResourceValidated,
        },
        ctx,
      );

      expect(activeDuringValidation).toBe(true);
      expect(activeDuringCallback).toBe(false);
      expect(onResourceValidated).toHaveBeenCalledTimes(1);
      // 1 initial read + 1 end-of-preparation verification read (not 2 uncached reads)
      expect(read).toHaveBeenCalledTimes(2);
    });

    it('enables ProfileConformanceReuse for all deterministic aspects within withPackageCatalogPreparation', async () => {
      const reuse = createOfflineProfileConformanceReuse({
        hasLiveInputs: false,
        executors: new Set(['structural', 'profile', 'terminology', 'reference', 'invariant', 'metadata', 'custom_rule']),
      });
      expect(reuse).toBeDefined();

      const profileUrl = 'https://example.test/StructureDefinition/PackagedPatient';
      const profile: StructureDefinition = { ...makeCorePatient(), url: profileUrl };
      recordProfilePackageProvenance(profile, 'example.pkg#1.0.0');
      const owner = {};
      const sdLoader = {
        loadProfile: vi.fn(async () => profile),
        getDependencyCaptureScope: () => owner,
      } as unknown as MultiAspectDeps['sdLoader'];
      const validateOne = vi.fn<ValidateOneFn>(async () => ({
        isValid: true,
        aspects: [{ aspect: 'profile', issues: [], validationTime: 0, isValid: true }],
      }));

      const patient = { resourceType: 'Patient', id: 'p-1' };
      await withPackageCatalogPreparation(async () => {
        const check = createProfileConformanceCheck({
          sdLoader,
          validateOne,
          fhirVersion: 'R4',
          recursionDepth: 0,
          reuse,
        })!;
        await expect(check(patient, profileUrl)).resolves.toBe(true);
        await expect(check(patient, profileUrl)).resolves.toBe(true);
      });
      expect(validateOne).toHaveBeenCalledTimes(1);

      // Separate preparation basis must re-evaluate rather than borrowing from a closed preparation.
      await withPackageCatalogPreparation(async () => {
        const check = createProfileConformanceCheck({
          sdLoader,
          validateOne,
          fhirVersion: 'R4',
          recursionDepth: 0,
          reuse,
        })!;
        await expect(check(patient, profileUrl)).resolves.toBe(true);
      });
      expect(validateOne).toHaveBeenCalledTimes(2);
    });

    it('coalesces and reuses verified-basis snapshots across separate SnapshotGenerator instances even with cacheResults: false', async () => {
      const root = await createTempPackageRoot();
      const coreDir = path.join(root, 'hl7.fhir.r4.core#4.0.1', 'package');
      const igDir = path.join(root, 'example.ext#1.0.0', 'package');
      await mkdir(coreDir, { recursive: true });
      await mkdir(igDir, { recursive: true });
      const coreExtension: StructureDefinition = {
        resourceType: 'StructureDefinition',
        id: 'Extension',
        url: 'http://hl7.org/fhir/StructureDefinition/Extension',
        version: '4.0.1',
        fhirVersion: '4.0.1',
        name: 'Extension',
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        type: 'Extension',
        snapshot: {
          element: [
            { id: 'Extension', path: 'Extension', min: 0, max: '*' },
            { id: 'Extension.url', path: 'Extension.url', min: 1, max: '1', type: [{ code: 'uri' }] },
            { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 0, max: '1', type: [{ code: 'string' }] },
          ],
        },
      };
      const extUrl = 'https://example.test/StructureDefinition/MyExtension';
      const extProfile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        id: 'MyExtension',
        url: extUrl,
        version: '1.0.0',
        fhirVersion: '4.0.1',
        name: 'MyExtension',
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        type: 'Extension',
        baseDefinition: coreExtension.url,
        differential: { element: [{ id: 'Extension.value[x]', path: 'Extension.value[x]', min: 1 }] },
      };
      await writeFile(path.join(coreDir, 'package.json'), JSON.stringify({ name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'] }));
      await writeFile(path.join(coreDir, 'StructureDefinition-Extension.json'), JSON.stringify(coreExtension));
      await writeFile(path.join(igDir, 'package.json'), JSON.stringify({ name: 'example.ext', version: '1.0.0', fhirVersions: ['4.0.1'] }));
      await writeFile(path.join(igDir, 'StructureDefinition-MyExtension.json'), JSON.stringify(extProfile));

      const loader = new StructureDefinitionLoader(root, null, { autoDownload: false, prewarmProfileSource: false });
      await loader.waitForInitialization();

      const infoSpy = vi.spyOn(logger, 'info');
      const generatingLogs = () => infoSpy.mock.calls.filter(([msg]) => msg === '[SnapshotGenerator] Generating snapshot').length;
      const localLoadLogs = () => infoSpy.mock.calls.filter(([msg]) => msg === '[SDLoader] Loaded profile from local package source').length;

      // First preparation: concurrent + sequential throwaway SnapshotGenerator(loader) with cacheResults: false
      await withPackageCatalogPreparation(async () => {
        const loaded = (await loader.loadProfile(`${extUrl}|1.0.0`, 'R4'))!;
        const genA = new SnapshotGenerator(loader);
        const genB = new SnapshotGenerator(loader);
        const [first, second] = await Promise.all([
          genA.generateSnapshot(loaded, { fhirVersion: 'R4', cacheResults: false }),
          genB.generateSnapshot(loaded, { fhirVersion: 'R4', cacheResults: false }),
        ]);
        expect(first.find(el => el.path === 'Extension.value[x]')?.min).toBe(1);
        expect(second.find(el => el.path === 'Extension.value[x]')?.min).toBe(1);
        expect(second).not.toBe(first);
        first.find(el => el.path === 'Extension.value[x]')!.min = 0;

        const third = await new SnapshotGenerator(loader).generateSnapshot(loaded, { fhirVersion: 'R4', cacheResults: false });
        expect(third.find(el => el.path === 'Extension.value[x]')?.min).toBe(1);
        expect(generatingLogs()).toBe(1);
        expect(genA.getCacheStats().size).toBe(0);
        expect(genB.getCacheStats().size).toBe(0);
      });

      const loadsAfterPrep1 = localLoadLogs();
      // Second preparation (unpinned core): base Extension refreshes basis via VerifiedLocalProfileCache with 0 disk reloads,
      // so Tier-1 verifiedBasis still reuses across throwaway SnapshotGenerator calls inside Prep 2.
      await withPackageCatalogPreparation(async () => {
        const loaded = (await loader.loadProfile(`${extUrl}|1.0.0`, 'R4'))!;
        await new SnapshotGenerator(loader).generateSnapshot(loaded, { fhirVersion: 'R4', cacheResults: false });
        await new SnapshotGenerator(loader).generateSnapshot(loaded, { fhirVersion: 'R4', cacheResults: false });
        expect(generatingLogs()).toBe(2);
      });
      expect(localLoadLogs()).toBe(loadsAfterPrep1);
    });

    it('shares stat-verified local profiles across separate scoped loaders and skips no-op allowlist reordering', async () => {
      const root = await createTempPackageRoot();
      const coreDir = path.join(root, 'hl7.fhir.r4.core#4.0.1', 'package');
      await mkdir(coreDir, { recursive: true });
      const filePath = path.join(coreDir, 'StructureDefinition-Patient.json');
      await writeFile(path.join(coreDir, 'package.json'), JSON.stringify({ name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'] }));
      await writeFile(filePath, JSON.stringify(makeCorePatient('Scoped V1')));

      const loaderA = new StructureDefinitionLoader(root, null, {
        autoDownload: false,
        prewarmProfileSource: false,
        preloadPackageInventory: false,
        allowedPackages: ['kbv.*', 'de.basisprofil.*'],
      });
      const loaderB = new StructureDefinitionLoader(root, null, {
        autoDownload: false,
        prewarmProfileSource: false,
        preloadPackageInventory: false,
        allowedPackages: ['kbv.*', 'de.basisprofil.*'],
      });
      await Promise.all([loaderA.waitForInitialization(), loaderB.waitForInitialization()]);

      const infoSpy = vi.spyOn(logger, 'info');
      const localLoadLogs = () => infoSpy.mock.calls.filter(([msg]) => msg === '[SDLoader] Loaded profile from local package source').length;
      const allowedLogs = () => infoSpy.mock.calls.filter(([msg]) => msg === '[SDLoader] Allowed packages updated').length;

      const fromA = await loaderA.loadProfile('http://hl7.org/fhir/StructureDefinition/Patient', 'R4');
      const fromB = await loaderB.loadProfile('http://hl7.org/fhir/StructureDefinition/Patient', 'R4');
      expect(fromA?.description).toBe('Scoped V1');
      expect(fromB?.description).toBe('Scoped V1');
      expect(localLoadLogs()).toBe(1);

      // Reordering / duplicating allowedPackages is a no-op and does not rotate capture scope.
      const scopeBefore = loaderA.getDependencyCaptureScope();
      loaderA.setAllowedPackages(['de.basisprofil.*', 'kbv.*', 'kbv.*']);
      expect(loaderA.getDependencyCaptureScope()).toBe(scopeBefore);
      expect(allowedLogs()).toBe(0);

      // Overwriting on disk invalidates the shared stat-verified cache immediately.
      await writeFile(filePath, JSON.stringify(makeCorePatient('Scoped V2')));
      const loaderC = new StructureDefinitionLoader(root, null, {
        autoDownload: false,
        prewarmProfileSource: false,
        preloadPackageInventory: false,
      });
      await loaderC.waitForInitialization();
      const fromC = await loaderC.loadProfile('http://hl7.org/fhir/StructureDefinition/Patient', 'R4');
      expect(fromC?.description).toBe('Scoped V2');
      expect(localLoadLogs()).toBe(2);

      // Lazy scoped validator avoids noisy unavailable/config info logs.
      infoSpy.mockClear();
      const lazyValidator = new RecordsValidator({
        packageCachePath: root,
        bundledProfilesPath: null,
        autoDownload: false,
        prewarmProfileSource: false,
        preloadPackageInventory: false,
      });
      await lazyValidator.waitForInitialization();
      expect(infoSpy.mock.calls.some(([msg]) =>
        typeof msg === 'string' && (msg.includes('Validator not available') || msg.includes('Package sources configured')))).toBe(false);
    });

    it('coalesces concurrent local package loads for the same profile across parallel callers', async () => {
      const root = await createTempPackageRoot();
      const coreDir = path.join(root, 'hl7.fhir.r4.core#4.0.1', 'package');
      await mkdir(coreDir, { recursive: true });
      await writeFile(path.join(coreDir, 'package.json'), JSON.stringify({ name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'] }));
      await writeFile(path.join(coreDir, 'StructureDefinition-Patient.json'), JSON.stringify(makeCorePatient('Concurrent V1')));

      const loader = new StructureDefinitionLoader(root, null, {
        autoDownload: false,
        prewarmProfileSource: false,
        preloadPackageInventory: false,
      });
      const loaderB = new StructureDefinitionLoader(root, null, {
        autoDownload: false,
        prewarmProfileSource: false,
        preloadPackageInventory: false,
      });
      await Promise.all([loader.waitForInitialization(), loaderB.waitForInitialization()]);

      const infoSpy = vi.spyOn(logger, 'info');
      const localLoadLogs = () => infoSpy.mock.calls.filter(([msg]) => msg === '[SDLoader] Loaded profile from local package source').length;

      const results = await Promise.all([
        ...Array.from({ length: 4 }, () => loader.loadProfile('http://hl7.org/fhir/StructureDefinition/Patient', 'R4')),
        ...Array.from({ length: 4 }, () => loaderB.loadProfile('http://hl7.org/fhir/StructureDefinition/Patient', 'R4')),
      ]);

      expect(results.every(profile => profile?.description === 'Concurrent V1')).toBe(true);
      expect(new Set(results).size).toBe(2);
      expect(localLoadLogs()).toBe(1);
    });
  });
});

describe("validator-constraint-completeness", () => {
  const known = 'https://example.test/StructureDefinition/known-patient';
  const unknown = 'https://example.test/StructureDefinition/unknown-patient';

  function definition(url: string, expression?: string): StructureDefinition {
    return {
      resourceType: 'StructureDefinition', url, name: 'CompletenessPatient', status: 'active',
      kind: 'resource', abstract: false, type: 'Patient', fhirVersion: '4.0.1',
      snapshot: { element: [
        { id: 'Patient', path: 'Patient', min: 0, max: '*', constraint: expression
          ? [{ key: 'parity-membership-1', severity: 'error', human: 'Known membership', expression }] : [] },
        { id: 'Patient.meta', path: 'Patient.meta', min: 0, max: '1', type: [{ code: 'Meta' }] },
        { id: 'Patient.gender', path: 'Patient.gender', min: 0, max: '1', type: [{ code: 'code' }] },
      ] },
    };
  }

  describe('public validator constraint completeness', () => {
    it.each([false, true])('preserves single and batch unknown checks with advisor suppression=%s', async suppressed => {
      const cache = await mkdtemp(join(tmpdir(), 'records-constraint-completeness-'));
      const validator = new RecordsValidator({ packageCachePath: cache, bundledProfilesPath: null, autoDownload: false });
      try {
        await validator.waitForInitialization();
        const loader = validator.getSdLoader();
        loader.registerExternalProfile(definition('http://hl7.org/fhir/StructureDefinition/Patient'), 'R4');
        loader.registerExternalProfile(definition(known, "gender = 'female'"), 'R4');
        loader.registerExternalProfile(definition(unknown, "where(gender.memberOf('https://example.test/ValueSet/unavailable')).exists()"), 'R4');
        const settings = { validationStrictness: 'standard', aspects: {},
          advisorRules: suppressed ? [{ id: 'hide-unchecked', enabled: true, action: 'suppress',
            match: { code: 'profile-constraint-evaluation-error' } }] : [],
        } as unknown as ValidationSettings;
        const resource = (gender: string, profile: string) => ({ resourceType: 'Patient', gender, meta: { profile: [profile] } });
        const valid = resource('female', known);
        const invalid = resource('male', known);
        const incomplete = resource('female', unknown);
        const single = await validator.validate(incomplete, unknown, 'R4');
        expect(single).toContainEqual(expect.objectContaining({ code: 'profile-constraint-evaluation-error',
          ruleId: 'parity-membership-1', details: expect.objectContaining({ validationComplete: false }) }));
        const options = { aspects: ['profile', 'invariant'] as const, settings, maxConcurrency: 3 };
        const batch = await validator.validateBatch([valid, invalid, incomplete], { ...options, aspects: [...options.aspects] });
        const result = batch.get(incomplete) as MultiAspectValidateResult;
        expect((batch.get(valid) as MultiAspectValidateResult).isValid).toBe(true);
        expect((batch.get(invalid) as MultiAspectValidateResult).isValid).toBe(false);
        expect(result.isValid).toBe(false);
        expect(result.aspects.flatMap(aspect => aspect.evidenceIssues ?? [])).toContainEqual(expect.objectContaining({
          code: 'profile-constraint-evaluation-error', ruleId: 'parity-membership-1',
          disposition: suppressed ? 'suppressed' : 'active', details: expect.objectContaining({ validationComplete: false }),
        }));
        if (suppressed) expect(result.aspects.flatMap(aspect => aspect.issues)).not.toContainEqual(
          expect.objectContaining({ code: 'profile-constraint-evaluation-error' }));
        const direct = await validator.validateAspects(incomplete, { ...options, aspects: [...options.aspects] });
        expect(direct.isValid).toBe(false);
      } finally {
        await rm(cache, { recursive: true, force: true });
      }
    });
  });
});

describe("validator-engine-profile-support", () => {
  const CRD_DEVICE_REQUEST_URL = 'http://hl7.org/fhir/us/davinci-crd/StructureDefinition/profile-devicerequest';
  const CRD_DEVICE_REQUEST_R4_ALIAS_URL = 'http://hl7.org/fhir/us/davinci-crd/R4/StructureDefinition/profile-devicerequest-r4';

  function makeCrdDeviceRequestSd(): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      id: 'profile-devicerequest',
      url: CRD_DEVICE_REQUEST_URL,
      version: '2.2.1',
      name: 'CRDDeviceRequestProfile',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'DeviceRequest',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/DeviceRequest',
      derivation: 'constraint',
      fhirVersion: '4.0.1',
      snapshot: {
        element: [{ id: 'DeviceRequest', path: 'DeviceRequest' }],
      },
    } as StructureDefinition;
  }

  describe('RecordsValidator profile support', () => {
    it('reports support for the published canonical and leaves its spelling alias unresolved', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'records-validator-profile-support-'));
      const validator = new RecordsValidator({
        packageCachePath: dir,
        bundledProfilesPath: null,
        autoDownload: false,
      });

      try {
        await validator.waitForInitialization();
        validator.getSdLoader().registerExternalProfile(makeCrdDeviceRequestSd(), 'R4');

        await expect(
          validator.isProfileSupported(CRD_DEVICE_REQUEST_R4_ALIAS_URL, 'R4'),
        ).resolves.toBe(false);
        await expect(validator.isProfileSupported(CRD_DEVICE_REQUEST_URL, 'R4')).resolves.toBe(true);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("validator-error-boundaries", () => {
  const hostileThrowValue = {
    toString() {
      throw new Error('must not escape the validation boundary');
    },
  };

  describe('core validator error boundaries', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('keeps single-resource fallback creation safe for hostile throw values', async () => {
      const logError = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
      const resource = {
        get resourceType(): never {
          throw hostileThrowValue;
        },
      };
      const context = {
        sdLoader: {
          setProfileResolutionContext: vi.fn(),
        },
      };

      const first = await validateRecordsResource({
        resource,
        profileUrl: 'http://example.org/StructureDefinition/test',
        fhirVersion: 'R4',
      }, context as never);
      const second = await validateRecordsResource({
        resource,
        profileUrl: 'http://example.org/StructureDefinition/test',
        fhirVersion: 'R4',
      }, context as never);

      expect(first[0]).toMatchObject({
        code: 'validation-error',
        message:
          'Validation could not be completed because the validator encountered an operational error.',
        schemaVersion: 'R4',
      });
      expect(first[0]?.id).toBe(second[0]?.id);
      expect(logError).toHaveBeenCalledWith(
        '[RecordsValidator] Validation failed',
        { failureKind: 'unknown' },
      );
      expect(JSON.stringify(logError.mock.calls)).not.toContain(
        'must not escape the validation boundary',
      );
    });

    it('keeps structural fallback creation safe for hostile throw values', async () => {
      const resource = {
        get resourceType(): never {
          throw hostileThrowValue;
        },
      };

      const issues = await validateResourceStructure(
        resource,
        'R5',
        0,
        {} as never,
      );

      expect(issues[0]).toMatchObject({
        code: 'validation-error',
        message:
          'Structure validation could not be completed because the validator encountered an operational error.',
        schemaVersion: 'R5',
      });
    });

    it('returns a visible stable issue when one Bundle entry validator throws', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [{
          resource: {
            resourceType: 'Patient',
            id: 'p1',
          },
        }],
      };
      const deps = {
        sdLoader: {
          loadProfile: vi.fn().mockResolvedValue(null),
        },
        profileCache: {
          get: vi.fn(),
          set: vi.fn(),
        },
        snapshotGenerator: {},
        maxDepth: 3,
        structuralExecutor: {
          validateResourceIdAndArrays: vi.fn().mockReturnValue([]),
        },
        validateResource: vi.fn().mockRejectedValue(hostileThrowValue),
        validateNestedBundleEntries: vi.fn().mockResolvedValue([]),
      };

      const first = await validateBundleEntryResources(
        bundle,
        'R4',
        0,
        deps as never,
      );
      const second = await validateBundleEntryResources(
        bundle,
        'R4',
        0,
        deps as never,
      );

      expect(first).toContainEqual(expect.objectContaining({
        code: 'validation-error',
        message:
          'Bundle entry[0] validation could not be completed because the validator encountered an operational error.',
        path: 'Bundle.entry[0].resource',
        details: {
          entryIndex: 0,
          resourceType: 'Patient',
        },
      }));
      expect(first[0]?.id).toBe(second[0]?.id);
    });
  });
});

describe("validator-instance-di-isolation", () => {
  const PROFILE_URL = 'https://example.org/fhir/StructureDefinition/di-tenant-patient';
  const VALUESET_URL = 'https://example.org/fhir/ValueSet/di-tenant-marital';
  const SYSTEM_URL = 'https://example.org/fhir/CodeSystem/di-tenant-marital';
  const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

  const field = (path: string, type: string, extra: Partial<ElementDefinition> = {}): ElementDefinition => ({
    id: path, path, min: 0, max: '1', type: [{ code: type }], ...extra,
  });

  function baseDef(type: string, kind: 'resource' | 'complex-type', children: ElementDefinition[]): StructureDefinition {
    return {
      resourceType: 'StructureDefinition', id: type, url: `http://hl7.org/fhir/StructureDefinition/${type}`,
      version: '4.0.1', fhirVersion: '4.0.1', name: type, status: 'active', kind, abstract: type === 'Resource', type,
      snapshot: { element: [{ id: type, path: type, min: 0, max: '*' }, ...children] },
    };
  }

  function tenantProfile(requiredField: 'birthDate' | 'gender' | 'id'): StructureDefinition {
    return {
      resourceType: 'StructureDefinition', id: `di-patient-${requiredField}`, url: PROFILE_URL,
      version: '1.0.0', fhirVersion: '4.0.1', name: `DiPatientRequire_${requiredField}`, status: 'active',
      kind: 'resource', abstract: false, type: 'Patient',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient', derivation: 'constraint',
      snapshot: {
        element: [
          { id: 'Patient', path: 'Patient', min: 0, max: '*' },
          field('Patient.id', 'id', { min: requiredField === 'id' ? 1 : 0 }),
          field('Patient.meta', 'Meta'),
          field('Patient.birthDate', 'date', { min: requiredField === 'birthDate' ? 1 : 0 }),
          field('Patient.gender', 'code', { min: requiredField === 'gender' ? 1 : 0 }),
          field('Patient.maritalStatus', 'CodeableConcept', {
            binding: { strength: 'required', valueSet: VALUESET_URL },
          }),
        ],
      },
    };
  }

  function makeLogger(): { logger: EngineLogger; messages: string[] } {
    const messages: string[] = [];
    const push = (lvl: string) => (msg: string | Error) => {
      messages.push(`${lvl}:${typeof msg === 'string' ? msg : msg.message}`);
    };
    return { messages, logger: { debug: vi.fn(push('debug')), info: vi.fn(push('info')), warn: vi.fn(push('warn')), error: vi.fn(push('error')) } };
  }

  function makeRule(ruleId: string, expression: string, validationMessage: string, delayMs = 0): CustomRulesSource {
    return {
      getRulesByResourceType: vi.fn(async () => {
        if (delayMs > 0) await delay(delayMs);
        return [{ ruleId, name: ruleId, expression, severity: 'error' as const, validationMessage }];
      }),
    };
  }

  function makeTxTransport(acceptedCode: string, rejectionTag: string, delayMs: number): { transport: TerminologyHttpTransport; urls: string[] } {
    const urls: string[] = [];
    const respond = async <T>(url: string, body?: unknown, params?: Record<string, unknown>): Promise<TerminologyHttpResponse<T>> => {
      urls.push(url);
      await delay(delayMs);
      if (url.includes('/metadata')) {
        return { status: 200, statusText: 'OK', headers: {}, data: { resourceType: 'CapabilityStatement', fhirVersion: '4.0.1' } as T };
      }
      const accepted = JSON.stringify({ url, body, params }).includes(acceptedCode);
      return {
        status: 200, statusText: 'OK', headers: {},
        data: {
          resourceType: 'Parameters',
          parameter: [
            { name: 'result', valueBoolean: accepted },
            ...(accepted ? [] : [{ name: 'message', valueString: rejectionTag }]),
          ],
        } as T,
      };
    };
    return {
      urls,
      transport: {
        get: vi.fn((url, config) => respond(url, undefined, config?.params)),
        post: vi.fn((url, data, config) => respond(url, data, config?.params)),
      },
    };
  }

  function makeSettings(serverUrl?: string) {
    const settings = createDefaultEngineValidationSettings('R4');
    settings.autoApplyCustomRules = true;
    if (serverUrl) {
      settings.aspects.terminology.enabled = true;
      settings.terminologyServers = [{
        id: 'di-tx',
        name: 'DI Test TX',
        url: serverUrl,
        enabled: true,
        fhirVersions: ['R4'],
      }];
      settings.terminologyResolution = {
        strategy: 'server-only',
        serverDelegation: { validateCodes: true, expandValueSets: true, cacheResults: false, cacheTTLSeconds: 60 },
      };
    }
    return settings;
  }

  describe('RecordsValidator instance-scoped DI isolation', () => {
    let tempRoot: string;
    let packageCachePath: string;
    let bundledProfilesPath: string;

    const originalLogger = getEngineLogger();
    const originalProfileSource = getProfileSource();
    const originalCustomRulesSource = getCustomRulesSource();
    const originalTransport = getTerminologyHttpTransport();
    const originalObserver = getTerminologyBrokerObserver();

    beforeAll(async () => {
      tempRoot = await mkdtemp(join(tmpdir(), 'records-instance-di-'));
      packageCachePath = join(tempRoot, 'packages');
      bundledProfilesPath = join(tempRoot, 'bundled');
      const coreDir = join(packageCachePath, 'hl7.fhir.r4.core#4.0.1', 'package');
      await mkdir(coreDir, { recursive: true });
      await mkdir(bundledProfilesPath, { recursive: true });

      const coreDefs: StructureDefinition[] = [
        baseDef('Resource', 'resource', [field('Resource.id', 'id'), field('Resource.meta', 'Meta')]),
        baseDef('Patient', 'resource', [
          field('Patient.id', 'id'), field('Patient.meta', 'Meta'), field('Patient.birthDate', 'date'),
          field('Patient.gender', 'code'), field('Patient.maritalStatus', 'CodeableConcept'),
        ]),
        baseDef('Meta', 'complex-type', [
          field('Meta.versionId', 'id'), field('Meta.lastUpdated', 'instant'), field('Meta.profile', 'canonical', { max: '*' }),
        ]),
        baseDef('CodeableConcept', 'complex-type', [
          field('CodeableConcept.coding', 'Coding', { max: '*' }), field('CodeableConcept.text', 'string'),
        ]),
        baseDef('Coding', 'complex-type', [
          field('Coding.system', 'uri'), field('Coding.version', 'string'), field('Coding.code', 'code'), field('Coding.display', 'string'),
        ]),
      ];

      await writeFile(join(coreDir, 'package.json'), JSON.stringify({ name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'] }));
      await writeFile(join(coreDir, '.index.json'), JSON.stringify({
        'index-version': 2,
        files: coreDefs.map(def => ({ filename: `StructureDefinition-${def.type}.json`, resourceType: def.resourceType, url: def.url, version: def.version })),
      }));
      await Promise.all(coreDefs.map(def => writeFile(join(coreDir, `StructureDefinition-${def.type}.json`), JSON.stringify(def))));
    });

    afterEach(() => {
      setEngineLogger(originalLogger);
      setProfileSource(originalProfileSource);
      setCustomRulesSource(originalCustomRulesSource);
      setTerminologyHttpTransport(originalTransport);
      setTerminologyBrokerObserver(originalObserver);
    });

    afterAll(async () => { await rm(tempRoot, { recursive: true, force: true }); });

    const baseConfig = () => ({
      packageCachePath, bundledProfilesPath, autoDownload: false, prewarmProfileSource: false, terminologyPackageDirectories: [] as string[],
    });

    it('isolates all five DI hooks across concurrent RecordsValidator instances with zero cross-bleed', async () => {
      const globalLog = makeLogger();
      const globalResolve = vi.fn(async () => tenantProfile('id'));
      const globalRules = makeRule('rule-global', 'id.exists()', 'global-rule-violation');
      const globalTx = makeTxTransport('GLOBAL_ONLY', 'rejected-by-global', 2);
      const globalObs: TerminologyBrokerObservation[] = [];

      setEngineLogger(globalLog.logger);
      setProfileSource({ findByUrl: globalResolve, resolveProfile: globalResolve });
      setCustomRulesSource(globalRules);
      setTerminologyHttpTransport(globalTx.transport);
      setTerminologyBrokerObserver(obs => globalObs.push(obs));

      const logA = makeLogger();
      const logB = makeLogger();
      const resolveA = vi.fn(async (url: string) => { await delay(15); return url === PROFILE_URL ? tenantProfile('birthDate') : null; });
      const resolveB = vi.fn(async (url: string) => { await delay(5); return url === PROFILE_URL ? tenantProfile('gender') : null; });
      const profileSourceA: ProfileSource = { findByUrl: resolveA, resolveProfile: resolveA };
      const profileSourceB: ProfileSource = { findByUrl: resolveB, resolveProfile: resolveB };
      const txA = makeTxTransport('ALPHA_CODE', 'rejected-by-transport-a', 12);
      const txB = makeTxTransport('BETA_CODE', 'rejected-by-transport-b', 4);
      const obsA: TerminologyBrokerObservation[] = [];
      const obsB: TerminologyBrokerObservation[] = [];

      const validatorA = new RecordsValidator({
        ...baseConfig(), profileSource: profileSourceA, customRulesSource: makeRule('rule-alpha', 'gender.exists()', 'alpha-only-violation', 10),
        logger: logA.logger, terminologyHttpTransport: txA.transport, terminologyBrokerObserver: obs => obsA.push(obs),
      });
      const validatorB = new RecordsValidator({
        ...baseConfig(), profileSource: profileSourceB, customRulesSource: makeRule('rule-beta', 'birthDate.exists()', 'beta-only-violation', 5),
        logger: logB.logger, terminologyHttpTransport: txB.transport, terminologyBrokerObserver: obs => obsB.push(obs),
      });

      const patient = { resourceType: 'Patient', maritalStatus: { coding: [{ system: SYSTEM_URL, code: 'ALPHA_CODE' }] } };

      const [issuesA, issuesB] = await Promise.all([
        validatorA.validate(patient, PROFILE_URL, 'R4', makeSettings('https://tx-a.example.test/r4'), undefined, undefined, 101),
        validatorB.validate(patient, PROFILE_URL, 'R4', makeSettings('https://tx-b.example.test/r4'), undefined, undefined, 202),
      ]);

      expect(profileSourceA.resolveProfile).toHaveBeenCalled();
      expect(profileSourceB.resolveProfile).toHaveBeenCalled();
      expect(issuesA.some(i => i.path?.includes('birthDate'))).toBe(true);
      expect(issuesA.some(i => i.path?.includes('gender') && i.aspect === 'profile')).toBe(false);
      expect(issuesB.some(i => i.path?.includes('gender'))).toBe(true);
      expect(issuesB.some(i => i.path?.includes('birthDate') && i.aspect === 'profile')).toBe(false);

      expect(issuesA.some(i => i.message.includes('alpha-only-violation'))).toBe(true);
      expect(issuesA.some(i => i.message.includes('beta-only-violation') || i.message.includes('global-rule-violation'))).toBe(false);
      expect(issuesB.some(i => i.message.includes('beta-only-violation'))).toBe(true);
      expect(issuesB.some(i => i.message.includes('alpha-only-violation') || i.message.includes('global-rule-violation'))).toBe(false);

      expect(logA.messages.length).toBeGreaterThan(0);
      expect(logB.messages.length).toBeGreaterThan(0);
      expect(globalLog.messages).toEqual([]);

      expect(txA.urls.length).toBeGreaterThan(0);
      expect(txB.urls.length).toBeGreaterThan(0);
      expect(txA.urls.every(u => u.startsWith('https://tx-a.example.test/r4'))).toBe(true);
      expect(txB.urls.every(u => u.startsWith('https://tx-b.example.test/r4'))).toBe(true);
      expect(issuesA.some(i => i.aspect === 'terminology' && i.severity === 'error')).toBe(false);
      expect(issuesB.some(i => i.aspect === 'terminology' && i.severity === 'error')).toBe(true);

      expect(obsA.length).toBeGreaterThan(0);
      expect(obsB.length).toBeGreaterThan(0);
      expect(globalResolve).not.toHaveBeenCalled();
      expect(globalRules.getRulesByResourceType).not.toHaveBeenCalled();
      expect(globalTx.urls).toEqual([]);
      expect(globalObs).toEqual([]);
    });

    it('falls back cleanly to module-global defaults when an instance has no DI overrides', async () => {
      const globalLog = makeLogger();
      const globalTx = makeTxTransport('GLOBAL_OK', 'rejected-by-global-fallback', 5);
      const globalObs: TerminologyBrokerObservation[] = [];

      const globalFind = vi.fn(async (url: string) => (url === PROFILE_URL ? tenantProfile('id') : null));
      const scopedFind = vi.fn(async (url: string) => (url === PROFILE_URL ? tenantProfile('birthDate') : null));
      setEngineLogger(globalLog.logger);
      setProfileSource({ findByUrl: globalFind, resolveProfile: globalFind });
      setCustomRulesSource(makeRule('rule-global', 'id.exists()', 'global-fallback-violation'));
      setTerminologyHttpTransport(globalTx.transport);
      setTerminologyBrokerObserver(obs => globalObs.push(obs));

      const scopedTx = makeTxTransport('SCOPED_OK', 'rejected-by-scoped', 8);
      const scopedObs: TerminologyBrokerObservation[] = [];
      const defaultValidator = new RecordsValidator(baseConfig());
      const scopedValidator = new RecordsValidator({
        ...baseConfig(),
        profileSource: { findByUrl: scopedFind, resolveProfile: scopedFind },
        customRulesSource: makeRule('rule-scoped', 'gender.exists()', 'scoped-only-violation'),
        logger: makeLogger().logger,
        terminologyHttpTransport: scopedTx.transport,
        terminologyBrokerObserver: obs => scopedObs.push(obs),
      });

      const patient = { resourceType: 'Patient', maritalStatus: { coding: [{ system: SYSTEM_URL, code: 'SCOPED_OK' }] } };
      const [defaultIssues, scopedIssues] = await Promise.all([
        defaultValidator.validate(patient, PROFILE_URL, 'R4', makeSettings('https://tx-global.example.test/r4'), undefined, undefined, 303),
        scopedValidator.validate(patient, PROFILE_URL, 'R4', makeSettings('https://tx-scoped.example.test/r4'), undefined, undefined, 404),
      ]);

      expect(defaultIssues.some(i => i.path?.includes('id'))).toBe(true);
      expect(defaultIssues.some(i => i.message.includes('global-fallback-violation'))).toBe(true);
      expect(defaultIssues.some(i => i.message.includes('scoped-only-violation'))).toBe(false);
      expect(defaultIssues.some(i => i.aspect === 'terminology' && i.severity === 'error')).toBe(true);
      expect(globalLog.messages.length).toBeGreaterThan(0);
      expect(globalTx.urls.length).toBeGreaterThan(0);
      expect(globalTx.urls.every(u => u.startsWith('https://tx-global.example.test/r4'))).toBe(true);
      expect(globalObs.length).toBeGreaterThan(0);

      expect(scopedIssues.some(i => i.path?.includes('birthDate'))).toBe(true);
      expect(scopedIssues.some(i => i.message.includes('scoped-only-violation'))).toBe(true);
      expect(scopedIssues.some(i => i.message.includes('global-fallback-violation'))).toBe(false);
      expect(scopedIssues.some(i => i.aspect === 'terminology' && i.severity === 'error')).toBe(false);
      expect(scopedTx.urls.every(u => u.startsWith('https://tx-scoped.example.test/r4'))).toBe(true);
      expect(scopedObs.length).toBeGreaterThan(0);
    });

    it('propagates instance-scoped DI through validateBatch, loadProfileWithSnapshot, and partial overrides', async () => {
      const globalResolve = vi.fn(async (url: string) => (url === PROFILE_URL ? tenantProfile('id') : null));
      setProfileSource({ findByUrl: globalResolve, resolveProfile: globalResolve });

      const partialLog = makeLogger();
      const partialValidator = new RecordsValidator({
        ...baseConfig(),
        logger: partialLog.logger,
        customRulesSource: makeRule('rule-partial', 'gender.exists()', 'partial-override-violation'),
      });
      const batchResolve = async (url: string) => (url === PROFILE_URL ? tenantProfile('birthDate') : null);
      const batchValidator = new RecordsValidator({
        ...baseConfig(),
        logger: makeLogger().logger,
        profileSource: { findByUrl: batchResolve, resolveProfile: batchResolve },
        customRulesSource: makeRule('rule-batch', 'birthDate.exists()', 'batch-override-violation'),
      });

      const settings = makeSettings();
      const patient = { resourceType: 'Patient' };
      const [partialBatch, batchResult, loadedProfile] = await Promise.all([
        partialValidator.validateBatch([patient], { profileUrl: PROFILE_URL, fhirVersion: 'R4', settings, organizationId: 505 }),
        batchValidator.validateBatch([patient], { profileUrl: PROFILE_URL, fhirVersion: 'R4', settings, organizationId: 606 }),
        batchValidator.loadProfileWithSnapshot(PROFILE_URL, 'R4'),
      ]);

      const partialIssues = partialBatch.get(patient) as Array<{ message: string; path?: string }>;
      const batchIssues = batchResult.get(patient) as Array<{ message: string; path?: string }>;

      expect(globalResolve).toHaveBeenCalled();
      expect(partialLog.messages.length).toBeGreaterThan(0);
      expect(partialIssues.some(i => i.message.includes('partial-override-violation'))).toBe(true);
      expect(partialIssues.some(i => i.path?.includes('id'))).toBe(true);
      expect(batchIssues.some(i => i.message.includes('batch-override-violation'))).toBe(true);
      expect(batchIssues.some(i => i.path?.includes('birthDate'))).toBe(true);
      expect(loadedProfile?.id).toBe('di-patient-birthDate');
    });
  });
});

describe("validator-runtime-settings", () => {
  describe('buildTerminologyResolutionConfig', () => {
    it('passes two-phase expansion settings to the validator runtime', () => {
      const settings = {
        terminologyServers: [{
          id: 'tx',
          url: 'https://tx.example/fhir',
          enabled: true,
          circuitOpen: false,
          fhirVersions: ['R4'],
        }],
        terminologyResolution: {
          strategy: 'local-first',
          twoPhaseExpansion: {
            enabled: true,
            mode: 'shadow',
            logMismatches: true,
          },
        },
      } as ValidationSettings;

      expect(buildTerminologyResolutionConfig(settings).twoPhaseExpansion).toEqual({
        enabled: true,
        mode: 'shadow',
        logMismatches: true,
      });
    });

    it('uses local-only terminology when no enabled, closed server is available', () => {
      const settings = {
        terminologyServers: [{
          id: 'open-circuit',
          url: 'https://tx.example/fhir',
          enabled: true,
          circuitOpen: true,
          fhirVersions: ['R4'],
        }],
        terminologyResolution: {
          strategy: 'server-first',
        },
      } as ValidationSettings;

      const config = buildTerminologyResolutionConfig(settings);

      expect(config.strategy).toBe('local-only');
      expect(config.serverUrl).toBeUndefined();
      expect(config.servers).toEqual([expect.objectContaining({
        id: 'open-circuit',
        circuitOpen: true,
      })]);
    });

    it('preserves default server delegation when settings omit explicit delegation flags', () => {
      const settings = {
        terminologyServers: [{
          id: 'tx',
          url: 'https://tx.example/fhir',
          enabled: true,
          circuitOpen: false,
          fhirVersions: ['R4'],
        }],
        terminologyResolution: {
          strategy: 'local-first',
        },
      } as ValidationSettings;

      const config = buildTerminologyResolutionConfig(settings);

      expect(config.serverDelegation).toEqual({
        expandValueSets: true,
        validateCodes: true,
        cacheResults: true,
        cacheTTLSeconds: 3600,
      });
      expect(config.reportUnverifiedBindings).toBe(true);
      expect(config.strictUnverifiedRequiredBindings).toBe(true);
    });

    it('honors an explicit opt-out from unverified binding diagnostics', () => {
      const settings = {
        terminologyServers: [],
        terminologyResolution: {
          strategy: 'local-only',
          reportUnverifiedBindings: false,
          strictUnverifiedRequiredBindings: false,
        },
      } as unknown as ValidationSettings;

      const config = buildTerminologyResolutionConfig(settings);

      expect(config.reportUnverifiedBindings).toBe(false);
      expect(config.strictUnverifiedRequiredBindings).toBe(false);
    });

    it('selects the first enabled closed terminology server as primary', () => {
      const settings = {
        terminologyServers: [
          {
            id: 'disabled',
            url: 'https://disabled.example/fhir',
            enabled: false,
            circuitOpen: false,
            fhirVersions: ['R4'],
          },
          {
            id: 'primary',
            url: 'https://primary.example/fhir',
            enabled: true,
            circuitOpen: false,
            authConfig: { type: 'bearer', token: 'secret-token' },
            fhirVersions: ['R4'],
          },
        ],
        terminologyResolution: {
          strategy: 'server-first',
          reportUnverifiedBindings: true,
          strictUnverifiedRequiredBindings: true,
        },
      } as ValidationSettings;

      const config = buildTerminologyResolutionConfig(settings);

      expect(config.strategy).toBe('server-first');
      expect(config.serverUrl).toBe('https://primary.example/fhir');
      expect(config.auth).toEqual({ type: 'bearer', token: 'secret-token' });
      expect(config.reportUnverifiedBindings).toBe(true);
      expect(config.strictUnverifiedRequiredBindings).toBe(true);
    });

    it('ignores enabled servers without URL for primary resolution but keeps them for diagnostics', () => {
      const settings = {
        terminologyServers: [
          {
            id: 'missing-url',
            url: '',
            enabled: true,
            circuitOpen: false,
            fhirVersions: ['R4'],
          },
          {
            id: 'healthy',
            url: 'https://healthy.example/fhir',
            enabled: true,
            circuitOpen: false,
            fhirVersions: ['R4'],
          },
        ],
        terminologyResolution: {
          strategy: 'server-first',
          serverDelegation: {
            enabled: true,
            maxRequestsPerRun: 25,
          },
          reportUnverifiedBindings: true,
        },
      } as ValidationSettings;

      const config = buildTerminologyResolutionConfig(settings);

      expect(config.serverUrl).toBe('https://healthy.example/fhir');
      expect(config.strategy).toBe('server-first');
      expect(config.serverDelegation).toMatchObject({
        expandValueSets: true,
        validateCodes: true,
        cacheResults: true,
        cacheTTLSeconds: 3600,
        enabled: true,
        maxRequestsPerRun: 25,
      });
      expect(config.reportUnverifiedBindings).toBe(true);
      expect(config.servers).toEqual([
        expect.objectContaining({ id: 'missing-url', url: '' }),
        expect.objectContaining({ id: 'healthy', url: 'https://healthy.example/fhir' }),
      ]);
    });
  });

  describe('applyProfileLoadingSettings', () => {
    it('maps package and profile-source settings to the StructureDefinitionLoader contract', () => {
      let autoDownloadEnabled = true;
      const loader = {
        isAutoDownloadEnabled: vi.fn(() => autoDownloadEnabled),
        setAutoDownload: vi.fn((enabled: boolean) => {
          autoDownloadEnabled = enabled;
        }),
        setProfileSourcesConfig: vi.fn(),
        setAllowedPackages: vi.fn(),
        setPackageVersionPins: vi.fn(),
      } as unknown as StructureDefinitionLoader;

      applyProfileLoadingSettings(loader, {
        packageDownload: {
          autoDownload: false,
          approvedPackages: ['hl7.fhir.us.core', 'de.basisprofil.r4'],
          pinnedVersions: {
            'de.basisprofil.r4': '1.5.4',
          },
        },
        profileSources: {
          simplifier: false,
        },
      } as ValidationSettings);

      expect(loader.setAutoDownload).toHaveBeenCalledWith(false);
      expect(loader.setProfileSourcesConfig).toHaveBeenCalledWith({
        simplifier: false,
        packageRegistry: true,
      });
      expect(loader.setAllowedPackages).toHaveBeenCalledWith(['hl7.fhir.us.core', 'de.basisprofil.r4']);
      expect(loader.setPackageVersionPins).toHaveBeenCalledWith({
        'de.basisprofil.r4': '1.5.4',
      });
    });

    it('does not rewrite auto-download when the setting is omitted or unchanged', () => {
      const loader = {
        isAutoDownloadEnabled: vi.fn(() => true),
        setAutoDownload: vi.fn(),
        setProfileSourcesConfig: vi.fn(),
        setAllowedPackages: vi.fn(),
        setPackageVersionPins: vi.fn(),
      } as unknown as StructureDefinitionLoader;

      applyProfileLoadingSettings(loader, {} as ValidationSettings);
      applyProfileLoadingSettings(loader, {
        packageDownload: { autoDownload: true },
      } as ValidationSettings);

      expect(loader.setAutoDownload).not.toHaveBeenCalled();
    });

    it('preserves constructor basePackageVersionPins when applyProfileLoadingSettings merges settings pins', () => {
      const loader = {
        isAutoDownloadEnabled: vi.fn(() => true),
        setAutoDownload: vi.fn(),
        setProfileSourcesConfig: vi.fn(),
        setAllowedPackages: vi.fn(),
        setPackageVersionPins: vi.fn(),
      } as unknown as StructureDefinitionLoader;

      applyProfileLoadingSettings(
        loader,
        { packageDownload: { pinnedVersions: { 'de.basisprofil.r4': '1.5.4' } } } as ValidationSettings,
        { 'de.gematik.erezept-workflow.r4': '1.6.4', 'de.basisprofil.r4': '1.5.0' },
      );
      expect(loader.setPackageVersionPins).toHaveBeenCalledWith({
        'de.gematik.erezept-workflow.r4': '1.6.4',
        'de.basisprofil.r4': '1.5.4',
      });
    });
  });
});
