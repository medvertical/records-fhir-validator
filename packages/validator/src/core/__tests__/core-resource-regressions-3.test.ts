import valueSet from '../../validators/__tests__/fixtures/hl7-format-valueset.json';
import codeSystem from '../../validators/__tests__/fixtures/ihe-property-codesystem.json';
import jurisdiction from '../../validators/__tests__/fixtures/unm49-jurisdiction-valueset.json';
import { DEFAULT_ENGINE_VALIDATION_SETTINGS_R4 as DEFAULT_VALIDATION_SETTINGS_R4, type ValidationIssue, type EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import fhirpath from 'fhirpath';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { base, custom, definition, fixture, settings } from './custom-rule-applicability-fixtures.js';
import { canonicalNarrative, generatedNarrative, narrativeDetails, ownedPair, PATIENT_PROFILE, patientDefinition, patientWithoutNarrative } from './patient-narrative-fixtures.js';
import { createIsolatedConstraintStore, declaredProfileDefinitions, expectIsolatedConstraintProfilesLoaded, removeIsolatedConstraintStore } from './portable-core-constraint-profiles';
import { validationIssue as issue } from './validation-issue-test-builders';
import { MultiAspectResourcePreparation } from '../multi-aspect-resource-preparation.js';
import { InvariantExecutor } from '../executors';
import { StructuralExecutor } from '../executors/structural-executor';
import { shouldSkipSnapshotElement } from '../executors/structural-snapshot-validation.js';
import { createResourceDisplayReconciler, createTerminologyEvidencePort, reconcileInvocationDisplayUnknowns } from '../executors/terminology-translation-rules.js';
import { getFhirPathModel } from '../fhirpath-context';
import { buildJsonSourceMap } from '../json-source-map';
import { createBundleReferenceResolver, type MultiAspectDeps } from '../multi-aspect-bundle-entry-validation';
import { projectSemanticAspectResult, resolveSemanticAspectPlan } from '../multi-aspect-profile-conformance';
import { annotateIssueCausalEvidence, causalDependency, copyCausalResourceSubject, issueCausalBasis, loadExtensionTargetDefinition, readIssueCausalEvidence, validateReferenceTargetProfileConformance } from '../multi-aspect-target-profile-conformance';
import { buildMultiAspectValidateCallback } from '../multi-aspect-validate-callback.js';
import { MultiAspectSessionPolicy, MultiAspectValidationSession } from '../multi-aspect-validation-session.js';
import { fromOperationOutcome, toOperationOutcome } from '../operation-outcome-converter.js';
import { ProfileReferenceUnavailableError } from '../profile-reference-package-inventory.js';
import { QuestionnaireContextRegistry } from '../questionnaire-context-registry';
import { normalizeLegacySnapshotSliceChildren, sanitizeProfile } from '../sd-loader-filesystem.js';
import { shouldSuppressServerManagedMetadataIssue } from '../server-managed-metadata-issue-filter';
import { StructureDefinitionLoader } from '../structure-definition-loader.js';
import type { ElementDefinition, StructureDefinition } from '../structure-definition-types.js';
import { carryPatientNarrativeOrigins, reconcilePatientNarrativeIssues, recordPatientNarrativeOrigins } from '../validation-issue-dedupe-rule-predicates.js';
import { aggregateRemoteCodeSystemBudgetIssues, dedupeIssues, getValueAtPath, withoutElementLevelBindingDuplicates, type AspectResult, type MultiAspectValidateResult } from '../validation-utils';
import { RecordsValidator, validateRecordsAspects, validateRecordsBatch, validateRecordsResource } from '../validator-engine.js';
import type { CustomRuleSelectedRelease } from '../../custom-rules/applicability.js';
import { getProfileSource, setCustomRulesSource, setProfileSource, type EngineCustomRule, type ProfileSource } from '../../persistence/index.js';
import { applyBestPracticeSeverity } from '../../strictness/strictness-filter.js';
import { BestPracticeValidator, validateBestPractices } from '../../validators/best-practice-validator.js';
import { CardinalityValidator } from '../../validators/cardinality-validator.js';
import { extractSlicingInfo } from '../../validators/slice-info-extractor.js';
import { SlicingValidator } from '../../validators/slicing-validator.js';
import { displayUnverifiedIssue } from '../../validators/terminology-api-cache.js';
import { parseCodeSystemValidationParameters } from '../../validators/terminology-api-client-runtime.js';
import { getTerminologyHttpTransport, TerminologyHttpError } from '../../validators/terminology-http-transport.js';
import { UcumCodeValidator } from '../../validators/ucum-validator.js';
import { ValueSetCache } from '../../validators/valueset-cache.js';
import { ValueSetPackageLoader } from '../../validators/valueset-package-loader.js';
import { clearPackageCanonicalIndex } from '../../validators/valueset-package-search.js';
import { ValueSetValidator } from '../../validators/valueset-validator.js';

describe("binding-display-cross-aspect", () => {
  const system = 'http://loinc.org', code = '11369-6';
  const valueSet = 'https://records.test/ValueSet/child-display';
  const profileUrl = 'https://records.test/StructureDefinition/child-display';
  const source = getProfileSource(), roots: string[] = [];
  afterEach(async () => {
    vi.restoreAllMocks(); setProfileSource(source);
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  async function fixture(bindingVersion = '2.82') {
    const root = await mkdtemp(join(tmpdir(), 'records-child-display-')); roots.push(root);
    setProfileSource({ findCanonicalResource: async () => null, hasCodeSystem: async () => false });
    const validator = new RecordsValidator({ packageCachePath: root, bundledProfilesPath: null,
      terminologyPackageDirectories: [], autoDownload: false, prewarmProfileSource: false, enableCaching: false });
    await validator.waitForInitialization();
    const definition = (type: string, elements: ElementDefinition[], url = `http://hl7.org/fhir/StructureDefinition/${type}`): StructureDefinition => ({
      resourceType: 'StructureDefinition', url, version: '4.0.1', name: type, type, status: 'active',
      kind: type === 'Observation' ? 'resource' : 'complex-type', abstract: false, fhirVersion: '4.0.1',
      snapshot: { element: [{ id: type, path: type, min: 0, max: '*' }, ...elements] },
    });
    for (const profile of [
      definition('CodeableConcept', [{ id: 'CodeableConcept.coding', path: 'CodeableConcept.coding', min: 0, max: '*', type: [{ code: 'Coding' }] }]),
      definition('Coding', ['system', 'code', 'version', 'display'].map(name => ({ id: `Coding.${name}`, path: `Coding.${name}`,
        min: 0, max: '1', type: [{ code: name === 'system' ? 'uri' : name === 'code' ? 'code' : 'string' }] }))),
      definition('Observation', [
        { id: 'Observation.code', path: 'Observation.code', min: 0, max: '1', type: [{ code: 'CodeableConcept' }] },
        { id: 'Observation.code.coding', path: 'Observation.code.coding', min: 0, max: '*', type: [{ code: 'Coding' }],
          binding: { strength: 'required', valueSet } },
      ], profileUrl),
    ]) expect(validator.getSdLoader().registerExternalProfile(profile, 'R4')).toBe(true);
    expect(validator.registerTerminologyResource({ resourceType: 'ValueSet', url: valueSet,
      compose: { include: [{ system, version: bindingVersion, concept: [{ code }] }] } }, 'R4')).toBe(true);
    const settings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
    for (const aspect of Object.values(settings.aspects)) aspect.enabled = false;
    settings.aspects.structural.enabled = true; settings.aspects.terminology.enabled = true;
    settings.advisorRules = []; settings.profileSources = { simplifier: false, packageRegistry: false };
    if (settings.packageDownload) settings.packageDownload.autoDownload = false;
    settings.terminologyServers = [{ id: 'exact-display', name: 'Exact display', url: 'https://tx.example.test/r4',
      enabled: true, fhirVersions: ['R4'], preferredSystems: [system] }];
    settings.terminologyResolution = { ...settings.terminologyResolution, strategy: 'server-first',
      serverDelegation: { ...settings.terminologyResolution?.serverDelegation, validateCodes: true, expandValueSets: false } };
    return { validator, settings };
  }

  for (const api of ['single', 'multi'] as const) it.each([
    'positive', 'display-negative', 'code-negative', 'wrong-version', 'timeout', 'delegation-disabled', 'different-binding-version',
  ])(`${api} keeps cross-aspect display evidence precise: %s`, async mode => {
    const get = vi.spyOn(getTerminologyHttpTransport(), 'get').mockImplementation(async () => {
      if (mode === 'timeout') throw new TerminologyHttpError('Timeout', { code: 'ECONNABORTED' });
      return { status: 200, statusText: 'OK', headers: {}, data: { resourceType: 'Parameters', parameter: [
        { name: 'result', valueBoolean: !['display-negative', 'code-negative'].includes(mode) },
        { name: 'version', valueString: mode === 'wrong-version' ? '2.81' : '2.82' },
        ...(mode === 'display-negative' ? [{ name: 'issues', resource: { resourceType: 'OperationOutcome', issue: [
          { severity: 'error', code: 'invalid', details: { text: 'Exact edition rejected the display',
            coding: [{ system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'invalid-display' }] } },
        ] } }] : []),
      ] } };
    });
    const { validator, settings } = await fixture(mode === 'different-binding-version' ? '2.83' : '2.82');
    if (mode === 'delegation-disabled') settings.terminologyResolution!.serverDelegation!.validateCodes = false;
    const resource = { resourceType: 'Observation', code: { coding: [{ system, code, version: '2.82', display: 'Supplied' }] } };
    const result = api === 'single' ? await validator.validate(resource, profileUrl, 'R4', settings)
      : await validator.validateAspects(resource, { profileUrl, fhirVersion: 'R4', aspects: ['structural', 'terminology'], settings });
    const issues = Array.isArray(result) ? result : result.aspects.flatMap(aspect => aspect.issues);
    const evidence = Array.isArray(result) ? result : result.aspects.flatMap(aspect => aspect.evidenceIssues ?? aspect.issues);
    if (mode === 'delegation-disabled') expect(get).not.toHaveBeenCalled(); else expect(get).toHaveBeenCalled();
    const resolved = ['positive', 'display-negative', 'code-negative', 'different-binding-version'].includes(mode);
    expect(issues.some(issue => issue.code === 'terminology-display-unverified')).toBe(!resolved);
    expect(evidence.some(issue => issue.code === 'terminology-display-unverified')).toBe(!resolved);
    expect(issues.filter(issue => issue.code === 'terminology-display-mismatch')).toHaveLength(mode === 'display-negative' ? 1 : 0);
    expect(issues.filter(issue => issue.code === 'terminology-code-invalid')).toHaveLength(mode === 'code-negative' ? 1 : 0);
    if (mode === 'different-binding-version') expect(issues).toContainEqual(expect.objectContaining({ code: 'terminology-code-system-version-mismatch' }));
    if (mode === 'positive' && !Array.isArray(result)) expect(result.aspects.find(aspect => aspect.aspect === 'terminology')?.isValid).toBe(true);
  });

  it('limits reconciliation to exact root-owned paths, versions, language and absent local authority', async () => {
    const coding = { system, code, version: '2.82', display: 'Supplied' };
    const values = new ValueSetValidator();
    vi.spyOn(values, 'validateCodeInCodeSystem').mockResolvedValue(parseCodeSystemValidationParameters({ resourceType: 'Parameters',
      parameter: [{ name: 'result', valueBoolean: true }] }, code, system));
    const port = createTerminologyEvidencePort(values);
    await port.validateCodeInCodeSystem(code, system, coding.display, 'R4', coding.version, 'en-NZ');
    const resource = { resourceType: 'Observation', language: 'en-NZ', code: { coding: [coding] },
      contained: [{ resourceType: 'Observation', language: 'en-NZ', code: { coding: [coding] } }] };
    const issue = displayUnverifiedIssue(coding, 'Observation.code.coding[0].display', 'Unknown', 'warning', 'en-NZ', profileUrl,
      { localDisplayAuthority: false, requestedCodeSystemVersions: ['2.82'] });
    const reconcile = createResourceDisplayReconciler(port, resource, 'R4');
    expect(reconcile([issue])).toEqual([]);
    for (const changed of [
      { ...issue, path: 'Observation.contained[0].code.coding[0].display' },
      { ...issue, path: 'Observation.code.coding[1].display' },
      ...[{ display: 'Different' }, { code: 'other' }, { system: 'http://other.test' }, { displayLanguage: 'de-DE' },
        { codeSystemVersion: '2.83' }, { requestedCodeSystemVersions: ['2.83'] }, { localDisplayAuthority: true }]
        .map(details => ({ ...issue, details: { ...issue.details, ...details } })),
    ]) expect(reconcile([changed])).toEqual([changed]);
    expect(createResourceDisplayReconciler(createTerminologyEvidencePort(values), resource, 'R4')([issue])).toEqual([issue]);
    expect(createResourceDisplayReconciler(port, resource, 'R5')([issue])).toEqual([issue]);
    vi.spyOn(values, 'validateCodeInCodeSystem').mockResolvedValue(parseCodeSystemValidationParameters({ resourceType: 'Parameters',
      parameter: [{ name: 'result', valueBoolean: false }] }, code, system));
    const rejectedCode = createTerminologyEvidencePort(values);
    await rejectedCode.validateCodeInCodeSystem(code, system, coding.display, 'R4', coding.version, 'en-NZ');
    expect(createResourceDisplayReconciler(rejectedCode, resource, 'R4')([issue])).toEqual([issue]);
  });
});

describe("binding-display-remote-reconciliation", () => {
  const system = 'http://loinc.org';
  const code = '11369-6';
  const valueSetUrl = 'https://records.test/ValueSet/remote-display-owner';
  const originalSource = getProfileSource();
  const roots: string[] = [];
  afterEach(async () => {
    vi.restoreAllMocks(); setProfileSource(originalSource);
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });
  function parameters(mode: string) {
    return { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: mode === 'positive' },
      ...(mode === 'negative' ? [{ name: 'issues', resource: { resourceType: 'OperationOutcome', issue: [
        { severity: 'error', code: 'invalid', details: { text: 'Confirmed display rejection',
          coding: [{ system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'invalid-display' }] } },
      ] } }] : [])] };
  }
  for (const api of ['single', 'multi'] as const) {
    describe(`${api} exact later remote display authority`, () => {
      it.each(['positive', 'negative', 'outcome422', 'timeout', 'code-negative'])('reconciles only actual display evidence under %s', async mode => {
        const root = await mkdtemp(join(tmpdir(), 'records-remote-binding-display-')); roots.push(root);
        setProfileSource({ findCanonicalResource: async () => null, hasCodeSystem: async () => false });
        const get = vi.spyOn(getTerminologyHttpTransport(), 'get').mockImplementation(async (_url, config) => {
          expect(config?.params).toMatchObject({ url: system, code, display: 'Supplied', version: '2.82', displayLanguage: 'en-NZ' });
          if (mode === 'timeout') throw new TerminologyHttpError('Timeout', { code: 'ECONNABORTED' });
          if (mode === 'outcome422') throw new TerminologyHttpError('Typed display rejection', {
            code: 'ERR_BAD_RESPONSE',
            response: { status: 422, statusText: 'Unprocessable Entity', data: parameters('negative').parameter[1].resource, headers: {} },
          });
          return { status: 200, statusText: 'OK', headers: {}, data: parameters(mode) };
        });
        const defaults = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
        for (const aspect of Object.values(defaults.aspects)) aspect.enabled = false;
        defaults.aspects.terminology.enabled = true; defaults.advisorRules = [];
        defaults.terminologyServers = [{ id: 'actual-parser-control', name: 'Actual parser control', url: 'https://tx.example.test/r4',
          enabled: true, fhirVersions: ['R4'], preferredSystems: [system] }];
        defaults.profileSources = { simplifier: false, packageRegistry: false };
        if (defaults.packageDownload) defaults.packageDownload.autoDownload = false;
        defaults.terminologyResolution = { ...defaults.terminologyResolution, strategy: 'server-first',
          serverDelegation: { ...defaults.terminologyResolution?.serverDelegation, expandValueSets: false, validateCodes: true } };
        const validator = new RecordsValidator({ packageCachePath: join(root, 'cache'), bundledProfilesPath: null,
          terminologyPackageDirectories: [], autoDownload: false, prewarmProfileSource: false, enableCaching: false, timeout: 30_000 });
        await validator.waitForInitialization();
        const profile: StructureDefinition = { resourceType: 'StructureDefinition', url: 'https://records.test/StructureDefinition/remote-binding-display',
          name: 'RemoteBindingDisplay', status: 'draft', kind: 'resource', abstract: false, type: 'Observation', fhirVersion: '4.0.1', snapshot: { element: [
            { id: 'Observation', path: 'Observation', min: 0, max: '*' },
            { id: 'Observation.code', path: 'Observation.code', type: [{ code: 'CodeableConcept' }], binding: { strength: 'required', valueSet: valueSetUrl } },
          ] } };
        expect(validator.getSdLoader().registerExternalProfile(profile, 'R4')).toBe(true);
        expect(validator.registerTerminologyResource({ resourceType: 'ValueSet', url: valueSetUrl, version: '1',
          compose: { include: [{ system, version: '2.82', concept: [{ code }] }] } }, 'R4')).toBe(true);
        const body = { resourceType: 'Observation', language: 'en-NZ', code: { coding: [{ system, code, display: 'Supplied', version: '2.82' }] } };
        for (let round = 0; round < 2; round++) {
          const issues = api === 'single' ? await validator.validate(body, profile.url, 'R4', defaults)
            : (await validator.validateAspects(body, { aspects: ['terminology'], settings: defaults, fhirVersion: 'R4', profileUrl: profile.url })).aspects.flatMap(aspect => aspect.issues);
          expect(issues.filter(issue => issue.code === 'terminology-display-unverified')).toHaveLength(['timeout', 'code-negative'].includes(mode) ? 1 : 0);
          expect(issues.filter(issue => issue.code === 'terminology-display-mismatch')).toHaveLength(['negative', 'outcome422'].includes(mode) ? 1 : 0);
          if (mode === 'code-negative') expect(issues).toContainEqual(expect.objectContaining({ code: 'terminology-code-invalid', severity: 'error' }));
          expect(issues.some(issue => issue.code === 'terminology-codesystem-unverified')).toBe(['timeout', 'outcome422'].includes(mode));
        }
        expect(get).toHaveBeenCalled();
      });
    });
  }

  describe('exact display receipts preserve alternative edition Unknowns', () => {
    it.each(['partial-negative', 'all-negative', 'positive', 'bare-negative'] as const)('%s has the right OR authority', async mode => {
      const values = new ValueSetValidator(new ValueSetCache(), undefined, []);
      values.setResolutionConfig({ strategy: 'local-only', servers: [], serverDelegation: { validateCodes: false, expandValueSets: false } });
      expect(values.registerExternalTerminologyResource({ resourceType: 'ValueSet', url: valueSetUrl,
        compose: { include: [{ system, version: 'edition-A', concept: [{ code }] },
          { system, version: 'edition-B', concept: [{ code }] }] } }, 'R4')).toBe(true);
      const issues = await values.validateBinding({ system, code, display: 'Supplied' },
        { strength: 'required', valueSet: valueSetUrl }, 'Observation.code', { fhirVersion: 'R4', displayLanguage: 'en-NZ' });
      expect(issues.filter(issue => issue.code === 'terminology-display-unverified')).toHaveLength(1);
      vi.spyOn(values, 'validateCodeInCodeSystem').mockImplementation(async () =>
        parseCodeSystemValidationParameters(parameters(mode === 'positive' ? 'positive' : 'negative'), code, system));
      const wrapper = createTerminologyEvidencePort(values);
      await wrapper.validateCodeInCodeSystem(code, system, 'Supplied', 'R4', mode === 'bare-negative' ? undefined : 'edition-A', 'en-NZ');
      if (mode === 'all-negative') await wrapper.validateCodeInCodeSystem(code, system, 'Supplied', 'R4', 'edition-B', 'en-NZ');
      const remaining = reconcileInvocationDisplayUnknowns(wrapper, issues, 'R4', 'en-NZ');
      expect(remaining.filter(issue => issue.code === 'terminology-display-unverified')).toHaveLength(['partial-negative', 'bare-negative'].includes(mode) ? 1 : 0);
      expect(reconcileInvocationDisplayUnknowns(wrapper, issues, 'R4', 'de-DE')).toEqual(issues);
    });

    it('treats non-imported local external CodeSystem display mismatches as reconcilable unknowns while keeping non-external mismatches strict', async () => {
      const values = new ValueSetValidator(new ValueSetCache(), undefined, []);
      values.setResolutionConfig({
        strategy: 'local-first',
        servers: [{ id: 'tx', name: 'TX', url: 'https://tx.example.test/r4', enabled: true, fhirVersions: ['R4'] }],
        serverDelegation: { validateCodes: true, expandValueSets: false },
      });
      expect(values.registerExternalTerminologyResource({
        resourceType: 'CodeSystem', url: system, version: '3.1.0', content: 'complete',
        concept: [{ code: '59261-8', display: 'Hemoglobin A1c/Hemoglobin.total in Blood by IFCC protocol' }],
      }, 'R4')).toBe(true);
      expect(values.registerExternalTerminologyResource({
        resourceType: 'ValueSet', url: 'https://records.test/ValueSet/loinc-obs',
        compose: { include: [{ system }] },
      }, 'R4')).toBe(true);

      const loincIssues = await values.validateBinding(
        { system, code: '59261-8', display: 'Hemoglobin A1c/Hemoglobin.total standardized per IFCC-RMP for CDT in Blood' },
        { strength: 'extensible', valueSet: 'https://records.test/ValueSet/loinc-obs' },
        'Observation.code',
        { fhirVersion: 'R4' },
      );
      expect(loincIssues.filter(issue => issue.code === 'terminology-display-mismatch')).toHaveLength(0);
      expect(loincIssues).toContainEqual(expect.objectContaining({
        code: 'terminology-display-unverified',
        details: expect.objectContaining({ localDisplayAuthority: false }),
      }));

      vi.spyOn(values, 'validateCodeInCodeSystem').mockResolvedValue(
        parseCodeSystemValidationParameters(parameters('positive'), '59261-8', system),
      );
      const wrapper = createTerminologyEvidencePort(values);
      await wrapper.validateCodeInCodeSystem(
        '59261-8', system, 'Hemoglobin A1c/Hemoglobin.total standardized per IFCC-RMP for CDT in Blood', 'R4',
      );
      expect(reconcileInvocationDisplayUnknowns(wrapper, loincIssues, 'R4')).toEqual([]);

      const nonExternalSystem = 'http://terminology.hl7.org/CodeSystem/v2-0203';
      expect(values.registerExternalTerminologyResource({
        resourceType: 'CodeSystem', url: nonExternalSystem, version: '2.9', content: 'complete',
        concept: [{ code: 'DL', display: "Driver's license number" }],
      }, 'R4')).toBe(true);
      expect(values.registerExternalTerminologyResource({
        resourceType: 'ValueSet', url: 'https://records.test/ValueSet/id-type',
        compose: { include: [{ system: nonExternalSystem }] },
      }, 'R4')).toBe(true);
      const nonExternalIssues = await values.validateBinding(
        { system: nonExternalSystem, code: 'DL', display: "Driver's License" },
        { strength: 'required', valueSet: 'https://records.test/ValueSet/id-type' },
        'Patient.identifier[0].type',
        { fhirVersion: 'R4' },
      );
      expect(nonExternalIssues).toContainEqual(expect.objectContaining({
        code: 'terminology-display-mismatch',
        severity: 'error',
      }));
    });
  });
});

describe("binding-issue-repeat-dedupe", () => {
  const notInIdentifierType =
    "Code 'MB' from system 'http://terminology.hl7.org/CodeSystem/v2-0203' is not in value set "
    + "'http://hl7.org/fhir/ValueSet/identifier-type' (binding strength: extensible)";

  function binding(path: string, message = notInIdentifierType) {
    return issue({ aspect: 'terminology', severity: 'warning', code: 'terminology-binding-extensible', path, message });
  }

  describe('withoutElementLevelBindingDuplicates', () => {
    it('drops the element-level copy of a finding that stands at a repeat', () => {
      const atRepeat = binding('Patient.identifier[0].type');
      const atElement = binding('Patient.identifier.type');

      expect(withoutElementLevelBindingDuplicates([atRepeat, atElement])).toEqual([atRepeat]);
    });

    it('keeps an element-level finding about another value set or without a repeat to match', () => {
      const atRepeat = binding('Patient.identifier[0].type');
      const otherValueSet = binding(
        'Patient.identifier.type',
        "Code 'MB' from system 'http://terminology.hl7.org/CodeSystem/v2-0203' is not in value set "
          + "'http://hl7.org/fhir/us/carin-bb/ValueSet/C4BBPatientIdentifierType' (binding strength: extensible)",
      );
      const alone = binding('Coverage.type');

      expect(withoutElementLevelBindingDuplicates([atRepeat, otherValueSet, alone]))
        .toEqual([atRepeat, otherValueSet, alone]);
    });
  });
});

describe("conceptmap-package-selection-public", () => {
  const originalSource = getProfileSource();
  const roots: string[] = [];
  const canonical = 'http://hl7.org/fhir/appointmentstatus';
  const edition = '4.0.1-selection-control';
  const profileUrl = 'http://hl7.org/fhir/StructureDefinition/ConceptMap';

  // Saved definitions are declared unit controls, not published authority editions.
  const selectedCodeSystem = {
    resourceType: 'CodeSystem', url: canonical, version: edition, name: 'SelectionControl',
    status: 'active', content: 'complete', caseSensitive: true,
    concept: [{ code: 'proposed' }, { code: 'waitlist' }],
  };
  const selectedProfile = {
    resourceType: 'StructureDefinition', url: profileUrl, version: edition,
    name: 'ConceptMapSelectionControl', status: 'active', kind: 'resource',
    abstract: false, type: 'ConceptMap', fhirVersion: '4.0.1',
    snapshot: { element: [{ id: 'ConceptMap', path: 'ConceptMap', min: 0, max: '*' }] },
  };
  const controls = [
    { name: 'compound literal is N', code: 'proposed,waitlist', content: 'complete', expected: 'N' },
    { name: 'atomic proposed is P', code: 'proposed', content: 'complete', expected: 'P' },
    { name: 'atomic waitlist is P', code: 'waitlist', content: 'complete', expected: 'P' },
    { name: 'fragment cannot prove N', code: 'proposed,waitlist', content: 'fragment', expected: 'U' },
    { name: 'not-present cannot prove N', code: 'proposed,waitlist', content: 'not-present', expected: 'U' },
    { name: 'supplement cannot prove N', code: 'proposed,waitlist', content: 'supplement', expected: 'U' },
    { name: 'unavailable own edition stays U', code: 'proposed,waitlist', content: 'complete', expected: 'U', requestedVersion: '99.0.0' },
    { name: 'contradictory selected kind stays U', code: 'proposed,waitlist', content: 'complete', expected: 'U', wrongKind: true },
  ] as const;

  afterEach(async () => {
    vi.restoreAllMocks();
    setProfileSource(originalSource);
    clearPackageCanonicalIndex();
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  function settings() {
    const result = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
    for (const aspect of Object.values(result.aspects)) aspect.enabled = false;
    result.aspects.structural.enabled = true;
    result.aspects.terminology.enabled = true;
    result.advisorRules = [];
    result.terminologyServers = [];
    result.profileSources = { simplifier: false, packageRegistry: false };
    if (result.packageDownload) result.packageDownload.autoDownload = false;
    result.terminologyResolution = { ...result.terminologyResolution, strategy: 'local-only' };
    return result;
  }

  for (const api of ['single', 'multi'] as const) {
    describe(`${api} ConceptMap actual package selection`, () => {
      it.each(controls)('$name, cold and warm', async control => {
        const root = await mkdtemp(join(tmpdir(), 'records-cm-selection-'));
        roots.push(root);
        const packagePath = join(root, 'cm-selection-control#1.0.0', 'package');
        await mkdir(packagePath, { recursive: true });
        const body = 'wrongKind' in control ? {
          resourceType: 'ValueSet', url: canonical, version: edition, name: 'ContradictoryKindControl',
          status: 'active', compose: { include: [{ system: canonical, concept: [{ code: 'proposed' }] }] },
        } : { ...selectedCodeSystem, content: control.content };
        await writeFile(join(packagePath, 'package.json'), JSON.stringify({
          name: 'cm-selection-control', version: '1.0.0', fhirVersions: ['4.0.1'],
        }));
        await writeFile(join(packagePath, '.index.json'), JSON.stringify({ 'index-version': 1,
          files: [{ filename: 'CodeSystem-appointmentstatus.json', resourceType: 'CodeSystem',
            url: canonical, version: edition }] }));
        await writeFile(join(packagePath, 'CodeSystem-appointmentstatus.json'), JSON.stringify(body));
        setProfileSource({ packageDirectories: [root] });
        const validator = new RecordsValidator({
          packageCachePath: join(root, 'empty-profile-cache'), bundledProfilesPath: null,
          autoDownload: false, prewarmProfileSource: false, enableCaching: false, timeout: 30_000,
        });
        await validator.waitForInitialization();
        expect(validator.getSdLoader().registerExternalProfile(selectedProfile, 'R4')).toBe(true);
        const codeSystemRead = vi.spyOn(ValueSetPackageLoader.prototype, 'loadCodeSystem');
        const requestedVersion = 'requestedVersion' in control ? control.requestedVersion : edition;
        const resource = { resourceType: 'ConceptMap', status: 'active', group: [{
          source: canonical, sourceVersion: requestedVersion, target: canonical, targetVersion: requestedVersion,
          element: [{ code: control.code, target: [{ code: 'proposed', equivalence: 'equal' }] }],
        }] };
        for (let round = 0; round < 2; round++) {
          codeSystemRead.mockClear();
          let issues: ValidationIssue[];
          if (api === 'single') issues = await validator.validate(resource, profileUrl, 'R4', settings());
          else {
            const batch = await validator.validateBatch([resource], { fhirVersion: 'R4', profileUrl,
              maxConcurrency: 1, aspects: ['structural', 'terminology'], settings: settings() });
            const result = batch.get(resource);
            expect(result).toBeDefined();
            issues = result && 'aspects' in result ? result.aspects.flatMap(aspect => aspect.issues) : [];
          }
          expect(issues.some(issue => issue.code === 'profile-not-resolved')).toBe(false);
          const selectedReads = codeSystemRead.mock.calls.flatMap((call, index) =>
            call[0] === canonical && call[2] === requestedVersion ? [index] : []);
          const unavailable = 'wrongKind' in control || 'requestedVersion' in control;
          expect(selectedReads).toHaveLength(unavailable ? 2 : 1);
          for (const index of selectedReads) {
            const selected = await codeSystemRead.mock.results[index].value;
            if (unavailable) expect(selected).toBeNull();
            else expect(selected).toEqual(body);
          }
          const codeIssues = issues.filter(issue => issue.code === 'tx-conceptmap-source-code-invalid');
          if (control.expected === 'N') expect(codeIssues).toEqual([expect.objectContaining({
            severity: 'error', aspect: 'structural', resourceType: 'ConceptMap',
            validationMethod: 'structural-validation', path: 'ConceptMap.group[0].element[0].code',
            message: `The source code 'proposed,waitlist' is not valid in the code system ${canonical}|${edition}`,
          })]);
          else expect(codeIssues).toEqual([]);
        }
      // Setup and two public calls each retain the validator's own 30-second budget.
      }, 90_000);
    });
  }
});

describe("core-profile-settings-isolation", () => {
  const canonical = 'http://hl7.org/fhir/StructureDefinition/Patient';
  const context = { organizationId: 1, serverId: 2, terminologySnapshotSha256: 'a'.repeat(64) };
  const profile: StructureDefinition = { resourceType: 'StructureDefinition', url: canonical,
    version: '4.0.1', fhirVersion: '4.0.1', type: 'Patient', kind: 'resource',
    snapshot: { element: [{ id: 'Patient', path: 'Patient', min: 0, max: '*' }] } };
  const directories: string[] = [];
  afterEach(async () => {
    vi.restoreAllMocks(); setProfileSource({});
    await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
  });

  async function createLoader() {
    const root = await mkdtemp(join(tmpdir(), 'records-core-settings-')); directories.push(root);
    const directory = join(root, 'hl7.fhir.r4.core#4.0.1', 'package'); await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'package.json'), JSON.stringify({ name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'] }));
    await writeFile(join(directory, 'StructureDefinition-Patient.json'), JSON.stringify(profile));
    const loader = new StructureDefinitionLoader(root, null, { autoDownload: false, prewarmProfileSource: false });
    await loader.waitForInitialization(); loader.setPackageVersionPins({ 'hl7.fhir.r4.core': '4.0.1' });
    return loader;
  }
  const read = (loader: StructureDefinitionLoader, referenced: boolean, url: string) => referenced
    ? loader.loadReferencedProfile(url, null, 'R4') : loader.loadProfile(url, 'R4');

  describe('core profile resolution settings isolation', () => {
    it.each([false, true])('retains scoped content checks without copying unused host settings (referenced=%s)', async referenced => {
      const loader = await createLoader();
      const assertSnapshotProfile = vi.fn<NonNullable<ProfileSource['assertSnapshotProfile']>>(async () => {});
      const resolveProfile = vi.fn<NonNullable<ProfileSource['resolveProfile']>>(async () => null);
      setProfileSource({ assertSnapshotProfile, resolveProfile, isSnapshotProfileUnavailable: async () => false });
      loader.setProfileResolutionContext(context, structuredClone(DEFAULT_VALIDATION_SETTINGS_R4));
      const clone = vi.spyOn(globalThis, 'structuredClone');
      await expect(read(loader, referenced, canonical)).resolves.toMatchObject({ url: canonical, version: '4.0.1' });
      expect(clone.mock.calls.filter(([value]) => value && typeof value === 'object' && Object.hasOwn(value, 'aspects'))).toHaveLength(0);
      expect(resolveProfile).not.toHaveBeenCalled();
      expect(assertSnapshotProfile).toHaveBeenCalledWith(canonical, expect.objectContaining({ url: canonical }), context, undefined);
    });

    it.each([false, true])('still rejects the host snapshot guard for core content (referenced=%s)', async referenced => {
      const loader = await createLoader();
      const failure = new Error('Snapshot profile content changed');
      const assertSnapshotProfile = vi.fn<NonNullable<ProfileSource['assertSnapshotProfile']>>(async () => { throw failure; });
      setProfileSource({ assertSnapshotProfile, isSnapshotProfileUnavailable: async () => false });
      loader.setProfileResolutionContext(context, structuredClone(DEFAULT_VALIDATION_SETTINGS_R4));
      await expect(read(loader, referenced, canonical)).rejects.toBe(failure);
      expect(assertSnapshotProfile).toHaveBeenCalledTimes(1);
    });

    it.each([false, true])('keeps detached settings for every tenant-host lookup (referenced=%s)', async referenced => {
      const loader = await createLoader(), tenantCanonical = 'https://example.test/StructureDefinition/Patient';
      const settings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4), original = structuredClone(settings);
      const resolveProfile = vi.fn<NonNullable<ProfileSource['resolveProfile']>>(async (_url, _version, supplied, suppliedContext) => {
        expect(supplied).toEqual(original); expect(suppliedContext).toMatchObject({ organizationId: 1, serverId: 2 });
        supplied!.performance.batchSize = 789;
        return { ...profile, url: tenantCanonical };
      });
      setProfileSource({ resolveProfile });
      loader.setProfileResolutionContext({ organizationId: 1, serverId: 2 }, settings);
      settings.performance.batchSize = 123;
      await expect(read(loader, referenced, tenantCanonical)).resolves.toMatchObject({ url: tenantCanonical });
      await expect(read(loader, referenced, tenantCanonical)).resolves.toMatchObject({ url: tenantCanonical });
      expect(resolveProfile).toHaveBeenCalledTimes(2);
    });
  });
});

describe("custom-rule-caller-applicability", () => {
  function source(restrictions: Partial<EngineCustomRule>) {
    setCustomRulesSource({ async getRulesByResourceType() {
      return [{ ruleId: 'bounded', name: 'Bounded', expression: 'false', severity: 'error', ...restrictions }];
    } });
  }

  function callback(deps: ReturnType<typeof fixture>, selectedRelease: CustomRuleSelectedRelease | null) {
    return buildMultiAspectValidateCallback(deps as never, ['custom_rule'], settings, 7,
      undefined, undefined, undefined, undefined, undefined, selectedRelease);
  }

  describe('native custom rule caller parity', () => {
    afterEach(() => setCustomRulesSource({ async getRulesByResourceType() { return []; } }));

    it.each(['R4', 'R4B', 'R5', 'R6'] as const)('direct single, multi, direct aspect and batch preserve %s', async selectedRelease => {
      source({ fhirVersions: [selectedRelease], profilesAny: [custom + '|1.0'] });
      const deps = fixture();
      const resource = { resourceType: 'Patient' };
      const fhirVersion = selectedRelease === 'R4B' ? 'R4' : selectedRelease;
      const single = await validateRecordsResource({ resource, profileUrl: custom, fhirVersion,
        selectedRelease, settings, organizationId: 7 }, deps as never);
      const multi = await callback(deps, selectedRelease)(resource, custom, fhirVersion);
      const options = { fhirVersion, selectedRelease, settings, organizationId: 7, profileUrl: custom, aspects: ['custom_rule' as const] };
      const direct = await validateRecordsAspects(resource, options, deps as never);
      const batch = await validateRecordsBatch([resource], options, deps as never);
      for (const issues of [single, multi.aspects.flatMap(aspect => aspect.issues), direct.aspects.flatMap(aspect => aspect.issues),
        (batch.get(resource) as MultiAspectValidateResult).aspects.flatMap(aspect => aspect.issues)]) {
        expect(issues.filter(issue => issue.code === 'custom-rule-violation')).toEqual([
          expect.objectContaining({ details: expect.objectContaining({ selectedRelease }) }),
        ]);
      }
    });

    it.each([null, definition(custom, 'Observation')])('keeps unresolved or incompatible requested profiles incomplete: %j', async loaded => {
      source({ profilesAny: [custom] });
      const deps = fixture(loaded);
      const single = await validateRecordsResource({ resource: { resourceType: 'Patient' }, profileUrl: custom,
        fhirVersion: 'R4', selectedRelease: 'R4B', settings, organizationId: 7 }, deps as never);
      const multi = await callback(deps, 'R4B')({ resourceType: 'Patient' }, custom, 'R4');
      expect(single).toContainEqual(expect.objectContaining({ code: 'custom-rule-applicability-unknown' }));
      expect(multi).toMatchObject({ isValid: false, aspects: [{ aspect: 'custom_rule', isValid: false }] });
      expect(multi.aspects[0].issues).toHaveLength(1);
    });

    it('defaults the internal single sidecar only when omitted, preserving explicit null', async () => {
      source({ fhirVersions: ['R4'], profilesAny: [custom] });
      const deps = fixture();
      const input = { resource: { resourceType: 'Patient' }, profileUrl: custom, fhirVersion: 'R4' as const,
        settings, organizationId: 7 };
      const known = await validateRecordsResource(input, deps as never);
      expect(known).toContainEqual(expect.objectContaining({ code: 'custom-rule-violation',
        details: expect.objectContaining({ selectedRelease: 'R4' }) }));
      const unknown = await validateRecordsResource({ ...input, selectedRelease: null }, deps as never);
      expect(unknown).toContainEqual(expect.objectContaining({ code: 'custom-rule-applicability-unknown',
        details: expect.objectContaining({ selectedRelease: null }) }));
      expect(unknown.some(issue => issue.code === 'custom-rule-violation')).toBe(false);
    });

    it('rejects incoherent direct aspect and batch contexts before any profile preparation', async () => {
      source({});
      const deps = fixture();
      const resource = { resourceType: 'Patient' };
      const options = { fhirVersion: 'R4' as const, selectedRelease: 'R5' as const, settings,
        organizationId: 7, profileUrl: custom, aspects: ['custom_rule' as const] };
      await expect(validateRecordsAspects(resource, options, deps as never)).rejects.toThrow('Selected validation release is incompatible with the validator model');
      await expect(validateRecordsBatch([resource], options, deps as never)).rejects.toThrow('Selected validation release is incompatible with the validator model');
      await expect(callback(deps, 'R5')(resource, custom, 'R4')).rejects.toThrow('Selected validation release is incompatible with the validator model');
      expect(deps.sdLoader.loadProfile).not.toHaveBeenCalled();
      expect(deps.sdLoader.loadProfilesBatch).not.toHaveBeenCalled();
    });

    it('does not substitute declarations for the resolved canonical or selected release', async () => {
      source({ profilesAny: [custom], fhirVersions: ['R4B'] });
      const resource = { resourceType: 'Patient', meta: { profile: [custom] } };
      const different = fixture(definition('urn:actually-loaded'));
      const canonicalResult = await callback(different, 'R4B')(resource, custom, 'R4');
      expect(canonicalResult.aspects[0].issues).toEqual([expect.objectContaining({
        code: 'custom-rule-applicability-unknown', details: expect.objectContaining({ validationComplete: false }),
      })]);
      const unknown = await callback(fixture(), null)(resource, custom, 'R4');
      expect(unknown).toMatchObject({ isValid: false });
      expect(unknown.aspects[0].issues[0]).toMatchObject({ code: 'custom-rule-applicability-unknown' });
    });

    it('returns honest custom-rule-only incompleteness with no SD while preserving structural dependency failure', async () => {
      source({ profilesAny: [custom] });
      const deps = fixture(null);
      deps.sdLoader.loadProfile.mockResolvedValue(null);
      const result = await callback(deps, 'R4B')({ resourceType: 'Patient' }, custom, 'R4');
      expect(result).toMatchObject({ isValid: false, aspects: [{ aspect: 'custom_rule', isValid: false }] });
      expect(result.aspects[0].issues).toHaveLength(1);
      const validate = buildMultiAspectValidateCallback(deps as never, ['structural', 'custom_rule'], settings, 7);
      await expect(validate({ resourceType: 'Patient' }, custom, 'R4')).rejects.toThrow('dependency could not be completed');
    });

    it.each(['contained', 'parameters', 'bundle'])('uses each %s descendant SD, not the parent profile', async kind => {
      source({ fhirVersions: ['R4B'], profilesAny: [custom] });
      const child = { resourceType: 'Patient', id: 'child', meta: { profile: [custom] } };
      const parent = kind === 'contained' ? { resourceType: 'Patient', contained: [child] }
        : kind === 'parameters' ? { resourceType: 'Parameters', parameter: [{ name: 'bounded', resource: child }] }
          : { resourceType: 'Bundle', type: 'collection', entry: [{ resource: child }] };
      const result = await callback(fixture(), 'R4B')(parent, base + parent.resourceType, 'R4');
      const violations = result.aspects.flatMap(aspect => aspect.issues).filter(issue => issue.code === 'custom-rule-violation');
      expect(violations).toHaveLength(1);
      expect(violations[0]).toMatchObject({ path: expect.stringContaining(kind === 'contained' ? '.contained[0]' : kind === 'parameters' ? '.parameter[0]' : '.entry[0]'),
        details: expect.objectContaining({ selectedRelease: 'R4B' }) });
    });
  });
});

describe("dedupe-issues-contained-dom3", () => {
  describe('dedupeIssues contained dom-3 suppression', () => {
    it('suppresses the profile dom-3 copy behind the specific contained-not-referenced code', () => {
      const deduped = dedupeIssues([
        issue({
          aspect: 'profile',
          code: 'profile-constraint-violation',
          severity: 'error',
          path: 'Citation',
          resourceType: 'Citation',
          message: "Constraint 'dom-3' failed: contained resource must be referenced",
          ruleId: 'dom-3',
          details: { constraintKey: 'dom-3', containedId: 'contributor0', fieldPath: 'Citation' },
        }),
        issue({
          aspect: 'structural',
          code: 'structural-contained-not-referenced',
          severity: 'error',
          path: 'Citation.contained[0]',
          resourceType: 'Citation',
          message:
            "The contained resource 'contributor0' is not referenced to from elsewhere in the containing resource nor does it refer to the containing resource",
          details: {
            constraintKey: 'dom-3',
            containedId: 'contributor0',
            fieldPath: 'Citation.contained[0]',
          },
        }),
      ]);

      expect(deduped).toHaveLength(1);
      expect(deduped[0].code).toBe('structural-contained-not-referenced');
    });
  });
});

describe("display-binding-independence-public", () => {
  const originalSource = getProfileSource(); const roots: string[] = [];
  afterEach(async () => { vi.restoreAllMocks(); setProfileSource(originalSource);
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
  function settings() {
    const defaults = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
    for (const aspect of Object.values(defaults.aspects)) aspect.enabled = false;
    defaults.aspects.terminology.enabled = true; defaults.advisorRules = []; defaults.terminologyServers = [];
    defaults.profileSources = { simplifier: false, packageRegistry: false };
    if (defaults.packageDownload) defaults.packageDownload.autoDownload = false;
    defaults.terminologyResolution = { ...defaults.terminologyResolution, strategy: 'local-only' }; return defaults;
  }
  function profile(type: string): StructureDefinition {
    return { resourceType: 'StructureDefinition', url: `http://hl7.org/fhir/StructureDefinition/${type}`, name: type,
      status: 'draft', kind: 'resource', abstract: false, type, fhirVersion: '4.0.1', snapshot: { element: [{ path: type },
        ...(type === 'Observation' ? [{ path: 'Observation.code', type: [{ code: 'CodeableConcept' }], binding: {
          strength: 'required' as const, valueSet: valueSet.url, extension: [
            { url: 'http://hl7.org/fhir/tools/StructureDefinition/additional-binding', extension: [
              { url: 'purpose', valueCode: 'required' }, { url: 'valueSet', valueCanonical: valueSet.url },
            ] },
          ],
        } }] : [])] } };
  }
  for (const api of ['single', 'multi'] as const) {
    describe(`${api} own display with incomplete genuine property binding`, () => {
      it.each([undefined, codeSystem.version])('Coding.version=%s retains separate child P/N/U cold/warm', async version => {
        const root = await mkdtemp(join(tmpdir(), 'records-display-binding-')); roots.push(root);
        setProfileSource({ findCanonicalResource: async () => null, hasCodeSystem: async () => false });
        const get = vi.spyOn(getTerminologyHttpTransport(), 'get').mockImplementation(async () => { throw new Error('Unexpected remote call'); });
        const validator = new RecordsValidator({ packageCachePath: join(root, 'cache'), bundledProfilesPath: null,
          terminologyPackageDirectories: [], autoDownload: false, prewarmProfileSource: false, enableCaching: false, timeout: 30_000 });
        await validator.waitForInitialization();
        for (const type of ['Observation', 'Bundle']) expect(validator.getSdLoader().registerExternalProfile(profile(type), 'R4')).toBe(true);
        expect(validator.registerTerminologyResource(codeSystem, 'R4')).toBe(true);
        expect(validator.registerTerminologyResource(valueSet, 'R4')).toBe(true);
        const bindings = vi.spyOn(ValueSetValidator.prototype, 'validateBinding');
        const selectedValueSets = vi.spyOn(ValueSetPackageLoader.prototype, 'loadValueSetResource');
        const selected = vi.spyOn(ValueSetPackageLoader.prototype, 'loadLocalTerminologyAuthority');
        const effectiveSettings = settings(); const beforeSettings = structuredClone(effectiveSettings);
        const body = { resourceType: 'Bundle', language: 'de-DE', type: 'collection', entry: [
          ['QRPH MCH', undefined], ['Wrong', undefined], ['QRPH MCH', 'fr-FR'],
        ].map(([display, language]) => ({ resource: { resourceType: 'Observation', ...(language ? { language } : {}),
          code: { coding: [{ system: codeSystem.url, code: 'urn:ihe:qrph:mch:2009', display, version }] },
          extension: [{ url: 'https://example.test/independent', valueCoding: { system: 'urn:ietf:rfc:3986', code: 'relative/path' } }],
        } })) }; const beforeBody = structuredClone(body);
        for (let round = 0; round < 2; round++) {
          bindings.mockClear();
          const url = 'http://hl7.org/fhir/StructureDefinition/Bundle';
          const issues = api === 'single' ? await validator.validate(body, url, 'R4', effectiveSettings)
            : (await validator.validateAspects(body, { aspects: ['terminology'], settings: effectiveSettings, fhirVersion: 'R4', profileUrl: url })).aspects.flatMap(aspect => aspect.issues);
          const displayN = issues.filter(issue => issue.code === 'terminology-display-mismatch');
          const displayU = issues.filter(issue => issue.code === 'terminology-display-unverified');
          expect(displayN.length).toBeGreaterThan(0); expect(displayU.length).toBeGreaterThan(0);
          expect(displayN.every(issue => issue.path?.startsWith('Bundle.entry[1]'))).toBe(true);
          expect(displayU.every(issue => issue.path?.startsWith('Bundle.entry[2]'))).toBe(true);
          for (const index of [0, 1, 2]) {
            expect(issues.some(issue => issue.code === 'terminology-binding-unverified' && issue.path?.startsWith(`Bundle.entry[${index}]`)
              && issue.details?.validationStatus === 'incomplete')).toBe(true);
            expect(issues.some(issue => issue.code === 'terminology-code-invalid' && issue.path?.startsWith(`Bundle.entry[${index}]`)
              && issue.details?.system === 'urn:ietf:rfc:3986')).toBe(true);
          }
          const calls = bindings.mock.calls.filter(call => call[2].includes('.code'));
          expect(calls).toHaveLength(6);
          expect(calls.filter(call => call[3]?.displayLanguage === 'fr-FR')).toHaveLength(2);
          expect(calls.filter(call => call[3]?.displayLanguage === undefined)).toHaveLength(4);
          const actualValueSets = await Promise.all(selectedValueSets.mock.results.filter(result => result.type === 'return').map(result => result.value));
          expect(actualValueSets.some(result => JSON.stringify(result) === JSON.stringify(valueSet))).toBe(true);
          const results = await Promise.all(selected.mock.results.filter(result => result.type === 'return').map(result => result.value));
          expect(results.some(result => result?.kind === 'code-system' && JSON.stringify(result.codeSystem) === JSON.stringify(codeSystem))).toBe(true);
          expect(effectiveSettings).toEqual(beforeSettings); expect(body).toEqual(beforeBody);
        }
        expect(get).not.toHaveBeenCalled();
      }, 20_000);
    });
  }
});

describe("eps-reference-resolution-matrix", () => {
  describe('EPS reference resolution matrix', () => {
    const patient = { resourceType: 'Patient', id: 'p1' };
    const bundle = {
      resourceType: 'Bundle',
      entry: [{
        fullUrl: 'https://records.example/fhir/Patient/p1',
        resource: patient,
      }],
    };

    it.each([
      ['relative', 'Patient/p1'],
      ['absolute', 'https://records.example/fhir/Patient/p1'],
      ['cross-origin absolute', 'https://other.example/base/Patient/p1'],
      ['versioned absolute', 'https://other.example/base/Patient/p1/_history/7'],
    ])('resolves %s references within the Bundle', (_label, reference) => {
      expect(createBundleReferenceResolver(bundle, bundle)?.(reference)).toBe(patient);
    });

    it('returns null for an unresolved Bundle reference', () => {
      expect(createBundleReferenceResolver(bundle, bundle)?.('Patient/missing')).toBeNull();
    });

    it('keeps contained references scoped to their containing resource', () => {
      const contained = { resourceType: 'Organization', id: 'org1' };
      const composition = { resourceType: 'Composition', contained: [contained] };
      expect(createBundleReferenceResolver(bundle, composition)?.('#org1')).toBe(contained);
    });
  });
});

describe("extension-target-authority", () => {
  const url = 'https://example.test/independent-extension';
  const targetUrl = 'https://example.test/target';
  const owner: StructureDefinition = { resourceType: 'StructureDefinition', url: 'https://example.test/ResearchStudy',
    version: '1', name: 'Study', status: 'active', kind: 'resource', abstract: false, type: 'ResearchStudy',
    snapshot: { element: [{ id: 'ResearchStudy', path: 'ResearchStudy' }] } };
  const extension: StructureDefinition = { ...owner, url, name: 'Extension', kind: 'complex-type', type: 'Extension', version: '2',
    snapshot: { element: [{ id: 'Extension.value[x]', path: 'Extension.value[x]',
      type: [{ code: 'Reference', targetProfile: [targetUrl] }] }] } };

  function fixture() {
    const loader = {
      loadProfile: vi.fn(async () => extension),
      loadReferencedProfile: vi.fn(async (canonical: string) => {
        throw new ProfileReferenceUnavailableError({ canonical, source: { name: 'owner', version: '1' }, cause: 'dependency-missing' });
      }),
    };
    const generator = { generateSnapshot: vi.fn() };
    return { loader, generator };
  }

  describe('extension reference target authority', () => {
    it.each([true, false])('checks the independently resolved extension target with conformance %s', async accepted => {
      const { loader, generator } = fixture();
      const target = { resourceType: 'Group', id: 'target' };
      const conformsTo = vi.fn(async () => accepted);
      const issues = await validateReferenceTargetProfileConformance({
        resource: { resourceType: 'ResearchStudy', extension: [{ url, valueReference: { reference: 'Group/target' } }] },
        structureDef: owner,
        referenceTargetValidator: { collectProfiledTargetHits: () => [] } as never,
        resolveReference: () => target,
        conformsTo,
        loadExtensionDefinition: canonical => loadExtensionTargetDefinition(loader as never, generator as never, canonical, owner, 'R4'),
      });
      expect(conformsTo).toHaveBeenCalledWith(target, targetUrl, extension);
      expect(issues.filter(issue => issue.code === 'reference-target-profile-noncompliant')).toHaveLength(accepted ? 0 : 1);
      expect(loader.loadProfile).toHaveBeenCalledWith(url, 'R4');
      expect(loader.loadReferencedProfile).not.toHaveBeenCalled();
    });

    it('preserves an unavailable explicitly declared extension edition without borrowing a global definition', async () => {
      const { loader, generator } = fixture();
      const declared: StructureDefinition = { ...owner, snapshot: { element: [...owner.snapshot!.element,
        { id: 'ResearchStudy.extension:declared', path: 'ResearchStudy.extension',
          type: [{ code: 'Extension', profile: [`${url}|1`] }] }] } };
      await expect(loadExtensionTargetDefinition(loader as never, generator as never, url, declared, 'R4'))
        .rejects.toBeInstanceOf(ProfileReferenceUnavailableError);
      expect(loader.loadReferencedProfile).toHaveBeenCalledWith(`${url}|1`, declared, 'R4');
      expect(loader.loadProfile).not.toHaveBeenCalled();
    });

    it('keeps a nested reference extension with the actual parent definition that declares its edition', async () => {
      const nestedUrl = `${url}-nested`;
      const parent: StructureDefinition = { ...extension, snapshot: { element: [
        { id: 'Extension.extension:nested', path: 'Extension.extension',
          type: [{ code: 'Extension', profile: [`${nestedUrl}|1`] }] },
      ] } };
      const nested: StructureDefinition = { ...extension, url: nestedUrl, version: '1' };
      const loader = {
        loadProfile: vi.fn(async (canonical: string) => canonical === url ? parent : extension),
        loadReferencedProfile: vi.fn(async () => nested),
      };
      const target = { resourceType: 'Group', id: 'target' }, conformsTo = vi.fn(async () => false);
      const issues = await validateReferenceTargetProfileConformance({
        resource: { resourceType: 'ResearchStudy', extension: [{ url, extension: [
          { url: nestedUrl, valueReference: { reference: 'Group/target' } },
        ] }] }, structureDef: owner,
        referenceTargetValidator: { collectProfiledTargetHits: () => [] } as never,
        resolveReference: () => target, conformsTo,
        loadExtensionDefinition: (canonical, declaring) => loadExtensionTargetDefinition(loader as never,
          {} as never, canonical, declaring ?? owner, 'R4'),
      });
      expect(loader.loadProfile).toHaveBeenCalledWith(url, 'R4');
      expect(loader.loadProfile).not.toHaveBeenCalledWith(nestedUrl, 'R4');
      expect(loader.loadReferencedProfile).toHaveBeenCalledWith(`${nestedUrl}|1`, parent, 'R4');
      expect(conformsTo).toHaveBeenCalledWith(target, targetUrl, nested);
      expect(issues.filter(issue => issue.code === 'reference-target-profile-noncompliant')).toHaveLength(1);
    });
  });
});

describe("fhirpath-fractional-seconds", () => {
  const compare = (authoredOn: string, lastModified: string) => fhirpath.evaluate(
    { resourceType: 'Task', status: 'draft', intent: 'order', authoredOn, lastModified },
    'lastModified >= authoredOn',
    undefined,
    getFhirPathModel('R4'),
  );

  describe('FHIRPath fractional seconds', () => {
    it('compares microsecond timestamps by their instant, not their digit count', () => {
      expect(compare('2026-09-23T02:13:58.566000+00:00', '2026-09-23T02:14:00.365000+00:00')).toEqual([true]);
      expect(compare('2026-09-23T02:14:00.365000+00:00', '2026-09-23T02:13:58.566000+00:00')).toEqual([false]);
    });

    it('keeps millisecond comparisons unchanged', () => {
      expect(compare('2026-09-23T02:13:58.566+00:00', '2026-09-23T02:13:58.567+00:00')).toEqual([true]);
      expect(compare('2026-09-23T02:13:58.567+00:00', '2026-09-23T02:13:58.566+00:00')).toEqual([false]);
    });

    it('applies to time values as well', () => {
      expect(fhirpath.evaluate({}, "@T10:00:00.123456 < @T10:00:01.1", undefined, getFhirPathModel('R4'))).toEqual([true]);
    });
  });
});

describe("invariant-gated-by-structural", () => {
  const NESTED_CONTAINED = {
    resourceType: 'Patient',
    id: 'outer',
    contained: [{
      resourceType: 'Observation', id: 'inner', status: 'final', code: {},
      contained: [{ resourceType: 'Patient', id: 'innermost' }],
    }],
  };

  describe('base-spec invariants belong to the structural aspect', () => {
    // They were gated by `invariant` on the single-resource path and by
    // `structural` on the batch path, so the same resource validated differently
    // depending on which one saw it.
    it('is scheduled whenever structural is requested', () => {
      expect([...resolveSemanticAspectPlan(['structural']).executors]).toContain('invariant');
      expect([...resolveSemanticAspectPlan(['metadata']).executors]).not.toContain('invariant');
    });

    it('labels what it emits as structural, not as its own aspect', async () => {
      const issues = await new InvariantExecutor().validate({
        resource: NESTED_CONTAINED,
        structureDef: { resourceType: 'StructureDefinition', url: 'http://hl7.org/fhir/StructureDefinition/Patient' } as never,
        profileUrl: 'http://hl7.org/fhir/StructureDefinition/Patient',
      });

      expect(issues.length).toBeGreaterThan(0);
      expect(issues.map(issue => issue.aspect)).not.toContain('invariant');
      expect(issues.some(issue => issue.code === 'contained-nested-violation')).toBe(true);
    });
  });
});

describe("issue-causal-evidence", () => {
  const profile = { resourceType: 'StructureDefinition', url: 'https://example.test/Patient', version: '1', type: 'Patient' } as StructureDefinition;
  const issue = (): ValidationIssue => ({ code: 'constraint-violation-active', path: 'Patient.active', severity: 'error', message: 'Active required' });

  describe('causal evidence capture', () => {
    it('fingerprints exact content, profile definitions, releases and settings', () => {
      const resource = { resourceType: 'Patient', id: 'p1', active: false };
      const basis = issueCausalBasis(resource, profile, 'R4', { strictness: 'strict' });
      expect(issueCausalBasis({ active: false, id: 'p1', resourceType: 'Patient' }, profile, 'R4', { strictness: 'strict' })).toEqual(basis);
      expect(issueCausalBasis({ ...resource, active: true }, profile, 'R4').subjectSha256).not.toBe(basis.subjectSha256);
      for (const other of [issueCausalBasis(resource, { ...profile, version: '2' }, 'R4'), issueCausalBasis(resource, profile, 'R5'),
        issueCausalBasis(resource, profile, 'R4', { strictness: 'standard' })]) expect(other.basisSha256).not.toBe(basis.basisSha256);
    });

    it('preserves source identity when testing a different target-profile assertion', () => {
      const source = { resourceType: 'Patient', meta: { profile: ['https://example.test/source'] } };
      const projected = { ...source, meta: { profile: [profile.url] } };
      copyCausalResourceSubject(source, projected);
      expect(issueCausalBasis(projected, profile, 'R4').subjectSha256).toBe(issueCausalBasis(source, profile, 'R4').subjectSha256);
    });

    it('serializes hashes and assertion coordinates, without input values', () => {
      const raw = issue(); const patient = { resourceType: 'Patient', id: 'private-identifier-unique', name: [{ family: 'private-name-unique' }] };
      const [annotated] = annotateIssueCausalEvidence([raw], issueCausalBasis(patient, profile, 'R4'));
      expect(readIssueCausalEvidence(annotated)?.assertionId).toMatch(/^[a-f0-9]{64}$/);
      expect(JSON.stringify(annotated.details)).not.toContain('private-identifier-unique');
      expect(JSON.stringify(annotated.details)).not.toContain('private-name-unique');
      expect(raw.details).toBeUndefined();
    });

    it('resolves deferred document consequences after their basis is known', () => {
      const raw = issue(), parent = { ...issue(), code: 'reference-target-profile-noncompliant', path: 'Composition.section.entry',
        details: { causalDependency: causalDependency('document-target', [raw]) } };
      const basis = issueCausalBasis({ resourceType: 'Bundle' }, profile, 'R4');
      const [direct, dependent] = annotateIssueCausalEvidence([raw, parent], basis);
      expect(readIssueCausalEvidence(dependent)?.dependency).toMatchObject({ complete: true,
        causes: [{ assertionId: readIssueCausalEvidence(direct)!.assertionId }] });
    });

    it('retains child assertion identity after an outer Bundle prefixes its path', () => {
      const [child] = annotateIssueCausalEvidence([issue()], issueCausalBasis({ resourceType: 'Patient' }, profile, 'R4'));
      const [wrapped] = annotateIssueCausalEvidence([{ ...child, path: `Bundle.entry[0].resource.${child.path}` }],
        issueCausalBasis({ resourceType: 'Bundle' }, { ...profile, type: 'Bundle' }, 'R4'));
      expect(readIssueCausalEvidence(wrapped)).toEqual(readIssueCausalEvidence(child));
    });

    it('keeps exact leaf witnesses through multiple conformance consequences', () => {
      const basis = issueCausalBasis({ resourceType: 'Patient' }, profile, 'R4');
      const [direct] = annotateIssueCausalEvidence([issue()], basis);
      const [dependent] = annotateIssueCausalEvidence([{ ...issue(), code: 'reference-target-profile-noncompliant',
        details: { causalDependency: causalDependency('target-profile', [direct]) } }], basis);
      const outer = causalDependency('document-target', [dependent]);
      expect(outer.complete).toBe(true);
      expect(outer.causes.map(cause => cause.assertionId)).toEqual([readIssueCausalEvidence(direct)!.assertionId]);
    });
  });
});

describe("json-source-map", () => {
  describe('buildJsonSourceMap', () => {
      const PATIENT = [
          '{',
          '  "resourceType": "Patient",',
          '  "id": "example",',
          '  "name": [',
          '    {',
          '      "family": "Doe",',
          '      "given": ["Jane", "Marie"]',
          '    }',
          '  ],',
          '  "active": true',
          '}',
      ].join('\n');

      it('maps primitive fields to their line/character positions', () => {
          const map = buildJsonSourceMap(PATIENT);

          const idRange = map.lookup('id');
          expect(idRange).toBeDefined();
          expect(idRange!.start.line).toBe(2);
          // `"id": ` — the value starts after the colon + space
          expect(idRange!.start.character).toBeGreaterThan(0);
      });

      it('maps nested object fields', () => {
          const map = buildJsonSourceMap(PATIENT);

          const familyRange = map.lookup('name/0/family');
          expect(familyRange).toBeDefined();
          expect(familyRange!.start.line).toBe(5);
      });

      it('maps array elements by numeric index', () => {
          const map = buildJsonSourceMap(PATIENT);

          const firstGiven = map.lookup('name/0/given/0');
          const secondGiven = map.lookup('name/0/given/1');

          expect(firstGiven).toBeDefined();
          expect(secondGiven).toBeDefined();
          expect(firstGiven!.start.line).toBe(6);
          expect(secondGiven!.start.line).toBe(6);
          // Jane comes before Marie on the same line
          expect(firstGiven!.start.character).toBeLessThan(
              secondGiven!.start.character,
          );
      });

      it('falls back to the nearest ancestor when path is unknown', () => {
          const map = buildJsonSourceMap(PATIENT);

          // `name/0/extension/0/value` is not in the document; we should get the
          // `name/0` range as fallback.
          const fallback = map.lookup('name/0/extension/0/value');
          const nameZero = map.lookup('name/0');

          expect(fallback).toBeDefined();
          expect(fallback).toEqual(nameZero);
      });

      it('maps the document root to the empty path', () => {
          const map = buildJsonSourceMap(PATIENT);

          const root = map.lookup('');
          expect(root).toBeDefined();
          expect(root!.start.line).toBe(0);
      });

      it('returns an empty map for empty input instead of throwing', () => {
          const map = buildJsonSourceMap('');
          expect(map.size).toBe(0);
          expect(map.lookup('anything')).toBeUndefined();
      });

      it('is robust against malformed JSON (best-effort partial map)', () => {
          // Missing closing brace — should not throw
          const map = buildJsonSourceMap('{"a": 1, "b": 2');
          // Partial map is acceptable; we only require no crash and at least
          // one entry captured before the parser gave up.
          expect(map.size).toBeGreaterThanOrEqual(1);
      });
  });
});

describe("legacy-snapshot-slice-identity", () => {
  const field = 'Procedure.extension';
  const complex = `${field}:complex`;
  const simple = `${field}:simple`;
  function snapshot(): ElementDefinition[] {
    return [
      { id: 'Procedure', path: 'Procedure' },
      { id: field, path: field, max: '*', type: [{ code: 'Extension' }],
        slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' } },
      { id: complex, path: field, sliceName: 'complex', max: '1', type: [{ code: 'Extension' }] },
      { id: 'Element.id', path: `${field}.id`, min: 0, max: '1' },
      { id: 'Extension.url', path: `${field}.url`, fixedUri: 'https://example.test/complex' },
      { id: `${complex}.extension`, path: `${field}.extension`, max: '*', type: [{ code: 'Extension' }] },
      { id: `${complex}.extension:part`, path: `${field}.extension`, sliceName: 'part', type: [{ code: 'Extension' }] },
      { id: 'Extension.extension:part.url', path: `${field}.extension.url`, fixedUri: 'part' },
      { id: `${complex}.extension:part.value[x]`, path: `${field}.extension.value[x]`, max: '1' },
      { id: 'Extension.value[x]', path: `${field}.value[x]`, min: 0, max: '0' },
      { id: simple, path: field, sliceName: 'simple', max: '1', type: [{ code: 'Extension' }] },
      { id: 'Extension.url', path: `${field}.url`, fixedUri: 'https://example.test/simple' },
      { id: `${simple}.value[x]`, path: `${field}.value[x]`, max: '1', type: [{ code: 'string' }] },
    ];
  }
  function profile(elements = snapshot()): StructureDefinition {
    return { resourceType: 'StructureDefinition', url: 'https://example.test/StructureDefinition/legacy',
      name: 'Legacy', status: 'active', kind: 'resource', abstract: false, type: 'Procedure', snapshot: { element: elements } };
  }
  async function slicedIssues(definition: StructureDefinition, values: unknown[]) {
    return new SlicingValidator({ valueSetLoader: { loadValueSet: async () => null } })
      .validateSlicing(values, field, definition, null, field, 'R4', { resourceType: 'Procedure', extension: values }, field);
  }

  describe('legacy snapshot datatype identities inside owned slices', () => {
    it('returns to the outer owner after a nested slice without changing authored metadata', () => {
      const source = profile();
      const before = JSON.stringify(source);
      const normalized = sanitizeProfile(source);
      expect(normalized.snapshot!.element[3].id).toBe(`${complex}.id`);
      expect(normalized.snapshot!.element[7].id).toBe(`${complex}.extension:part.url`);
      expect(normalized.snapshot!.element[9]).toEqual({ ...source.snapshot!.element[9], id: `${complex}.value[x]` });
      expect(shouldSkipSnapshotElement(normalized.snapshot!.element[9], 'Procedure')).toBe(true);
      expect(normalized.snapshot!.element[12]).toBe(source.snapshot!.element[12]);
      expect(JSON.stringify(source)).toBe(before);
      expect(sanitizeProfile(normalized)).toBe(normalized);
    });

    it('keeps the zero constraint in the complex slice and permits another slice value', async () => {
      const normalized = sanitizeProfile(profile());
      const info = await extractSlicingInfo(field, normalized, null, null, field);
      expect(info!.slices.find(slice => slice.sliceName === 'complex')!.childMax!.get('value[x]')).toBe(0);
      expect(info!.slices.find(slice => slice.sliceName === 'simple')!.childMax!.get('value[x]')).toBe(1);
      const issues = await slicedIssues(normalized, [
        { url: 'https://example.test/complex', extension: [{ url: 'part', valueString: 'nested' }] },
        { url: 'https://example.test/simple', valueString: 'allowed' },
      ]);
      expect(issues.filter(issue => issue.severity === 'error' || issue.severity === 'fatal')).toEqual([]);
      const invalid = await slicedIssues(normalized, [{ url: 'https://example.test/complex', valueString: 'forbidden' }]);
      expect(invalid.some(issue => issue.severity === 'error' && issue.code === 'structural-cardinality-max')).toBe(true);
    });

    it('also preserves an independently prohibited child in the other slice', async () => {
      const elements = snapshot();
      elements[12].max = '0';
      const normalized = sanitizeProfile(profile(elements));
      expect(normalized.snapshot!.element[12]).toBe(elements[12]);
      const issues = await slicedIssues(normalized, [
        { url: 'https://example.test/complex', extension: [{ url: 'part', valueString: 'nested' }] },
        { url: 'https://example.test/simple', valueString: 'forbidden' },
      ]);
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'structural-cardinality-max', severity: 'error', path: `${field}[1].value[x]`,
      }));
    });

    it('preserves an explicit unsliced zero constraint and its structural rejection', () => {
      const elements = snapshot();
      elements.splice(2, 0, { id: `${field}.value[x]`, path: `${field}.value[x]`, max: '0' });
      const normalized = normalizeLegacySnapshotSliceChildren(elements, 'Procedure');
      const unsliced = normalized[2];
      expect(unsliced).toBe(elements[2]);
      expect(shouldSkipSnapshotElement(unsliced, 'Procedure')).toBe(false);
      expect(new CardinalityValidator().validate('forbidden', unsliced, `${field}[0].valueString`))
        .toContainEqual(expect.objectContaining({ code: 'structural-cardinality-max', severity: 'error' }));
    });

    it.each(['duplicate-owner', 'missing-owner', 'conflicting-owner', 'unrelated-type', 'identity-collision'] as const)('leaves an ambiguous or unsupported %s unchanged', mode => {
        const elements = snapshot();
        if (mode === 'duplicate-owner') elements.push({ ...elements[2] });
        if (mode === 'missing-owner') delete elements[2].id;
        if (mode === 'conflicting-owner') elements[2].id = 'Procedure.other:complex';
        if (mode === 'unrelated-type') elements[9].id = 'HumanName.value[x]';
        if (mode === 'identity-collision') elements.push({ id: `${complex}.value[x]`, path: `${field}.value[x]`, max: '1' });
        const normalized = normalizeLegacySnapshotSliceChildren(elements, 'Procedure');
        expect(normalized[9]).toBe(elements[9]);
        expect(shouldSkipSnapshotElement(normalized[9], 'Procedure')).toBe(false);
      });

    it('does not assign a foreign datatype identity after leaving the slice branch', () => {
      const elements = snapshot();
      elements.push({ id: 'Procedure.status', path: 'Procedure.status' },
        { id: 'Extension.value[x]', path: `${field}.value[x]`, max: '0' });
      const normalized = normalizeLegacySnapshotSliceChildren(elements, 'Procedure');
      expect(normalized.at(-1)).toBe(elements.at(-1));
    });
  });
});

describe("memberof-configured-store-public", () => {
  const profileUrl = 'https://records.test/StructureDefinition/configured-memberof';
  const valueSetUrl = 'https://records.test/ValueSet/configured-memberof';
  const system = 'https://records.test/CodeSystem/configured-memberof';
  const expression = `where(category.memberOf('${valueSetUrl}')).exists()`;
  const originalSource = getProfileSource();
  const roots: string[] = [];

  afterEach(async () => {
    setProfileSource(originalSource);
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  function definition(): StructureDefinition {
    return {
      resourceType: 'StructureDefinition', url: profileUrl, name: 'ConfiguredMemberOf',
      status: 'active', kind: 'resource', abstract: false, type: 'Condition', fhirVersion: '4.0.1',
      snapshot: { element: [
        { id: 'Condition', path: 'Condition', min: 0, max: '*', constraint: [{ key: 'scope-1', severity: 'warning',
          human: 'Category must use the configured terminology store', expression, source: profileUrl }] },
        { id: 'Condition.category', path: 'Condition.category', min: 0, max: '*', type: [{ code: 'CodeableConcept' }] },
      ] },
    };
  }

  function settings(): ValidationSettings {
    const defaults = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
    if (!defaults.packageDownload) throw new Error('Maintained package download defaults required');
    return {
      ...defaults, terminologyServers: [], advisorRules: [], validationStrictness: 'standard',
      profileSources: { simplifier: false, packageRegistry: false },
      packageDownload: { ...defaults.packageDownload, autoDownload: false },
      terminologyResolution: { ...defaults.terminologyResolution, strategy: 'local-only',
        serverDelegation: { ...defaults.terminologyResolution?.serverDelegation, expandValueSets: false, validateCodes: false },
        twoPhaseExpansion: { ...defaults.terminologyResolution?.twoPhaseExpansion, enabled: false, mode: 'shadow' } },
      aspects: { ...defaults.aspects, profile: { enabled: true, engine: 'records', severity: 'inherit' } },
    };
  }

  async function store(root: string, name: string, code: string): Promise<string> {
    const directory = join(root, name);
    const folder = join(directory, 'records.memberof-test#1.0.0', 'package');
    await mkdir(folder, { recursive: true });
    const valueSet = { resourceType: 'ValueSet', id: 'configured-memberof', url: valueSetUrl,
      version: '1.0.0', status: 'active', compose: { include: [{ system, concept: [{ code }] }] } };
    await writeFile(join(folder, 'package.json'), JSON.stringify({ name: 'records.memberof-test', version: '1.0.0', fhirVersions: ['4.0.1'] }));
    await writeFile(join(folder, 'ValueSet-configured-memberof.json'), JSON.stringify(valueSet));
    await writeFile(join(folder, '.index.json'), JSON.stringify({ 'index-version': 2, files: [{
      filename: 'ValueSet-configured-memberof.json', resourceType: 'ValueSet', id: valueSet.id,
      url: valueSetUrl, version: valueSet.version,
    }] }));
    return directory;
  }

  async function fixture(localCode: string | null, globalCode: string | null) {
    const root = await mkdtemp(join(tmpdir(), 'records-memberof-public-')); roots.push(root);
    const local = localCode === null ? [] : [await store(root, 'local', localCode)];
    const global = globalCode === null ? [] : [await store(root, 'global', globalCode)];
    setProfileSource({ packageDirectories: global });
    const validator = new RecordsValidator({ packageCachePath: join(root, 'sd-cache'), bundledProfilesPath: null,
      terminologyPackageDirectories: local, autoDownload: false, prewarmProfileSource: false,
      enableCaching: false, timeout: 30_000 });
    await validator.waitForInitialization();
    const selected = definition();
    expect(validator.getSdLoader().registerExternalProfile(selected, 'R4')).toBe(true);
    const validate = async (api: 'single' | 'multi', code: string): Promise<ValidationIssue[]> => {
      const resource = { resourceType: 'Condition', category: [{ coding: [{ system, code }] }] };
      if (api === 'single') return validator.validate(resource, profileUrl, 'R4', settings());
      const result = await validator.validateAspects(resource, { aspects: ['profile'], settings: settings(),
        fhirVersion: 'R4', profileUrl, profileSources: ['explicit-run'] });
      expect(result.structureDef).toEqual(selected);
      return result.aspects.flatMap(aspect => aspect.issues);
    };
    return { validate };
  }

  function selected(issues: ValidationIssue[]) {
    return issues.filter(issue => issue.ruleId === 'scope-1' || issue.details?.constraintKey === 'scope-1');
  }

  describe('configured memberOf resolver owns public constraint verdicts', () => {
    for (const api of ['single', 'multi'] as const) {
      it.each([['a', 'b'], ['b', 'a']])(`${api} uses configured codes %s despite global codes %s`, async (local, global) => {
        const { validate } = await fixture(local, global);
        for (let round = 0; round < 2; round++) {
          expect(selected(await validate(api, local))).toEqual([]);
          const rejected = selected(await validate(api, global));
          expect(rejected.length).toBeGreaterThan(0);
          expect(rejected.every(issue => issue.severity === 'warning' && issue.details?.validationComplete !== false)).toBe(true);
        }
      });

      it(`${api} resolves positive and negative controls despite absent global terminology`, async () => {
        const { validate } = await fixture('a', null);
        expect(selected(await validate(api, 'a'))).toEqual([]);
        const rejected = selected(await validate(api, 'b'));
        expect(rejected.length).toBeGreaterThan(0);
        expect(rejected.every(issue => issue.severity === 'warning' && issue.details?.validationComplete !== false)).toBe(true);
      });

      it(`${api} keeps an explicitly closed store incomplete despite a global positive answer`, async () => {
        const { validate } = await fixture(null, 'a');
        const unchecked = selected(await validate(api, 'a'));
        expect(unchecked.length).toBeGreaterThan(0);
        expect(unchecked.every(issue => issue.details?.validationComplete === false && issue.details?.validationStatus === 'incomplete')).toBe(true);
      });
    }
  });
});

describe("patient-narrative-issue-reconciliation", () => {
  function governedPair(configured: 'info' | 'warning' | undefined) {
    const raw = ownedPair();
    const before = JSON.stringify(raw);
    const governed = carryPatientNarrativeOrigins([raw], applyBestPracticeSeverity(raw, configured));
    return { raw, before, governed };
  }

  describe('actual Patient narrative owners after policy', () => {
    it.each([undefined, 'info', 'warning'] as const)(
      'keeps the richer canonical occurrence after %s policy without mutating raw issues', configured => {
        const { raw, before, governed } = governedPair(configured);
        const canonical = governed[0];
        const result = reconcilePatientNarrativeIssues(governed, patientDefinition(), 'R4');
        expect(result).toEqual([canonical]);
        expect(result[0]).toBe(canonical);
        expect(result[0].id).toBe(raw[0].id);
        expect(result[0].details).toBe(raw[0].details);
        expect(result[0]).toMatchObject({ ruleId: 'dom-6', path: 'Patient.text', profile: PATIENT_PROFILE });
        expect(JSON.stringify(raw)).toBe(before);
      },
    );

    it.each(['R4', 'R5'] as const)('recognizes the actual canonical root metadata for %s', release => {
      const { governed } = governedPair(undefined);
      expect(reconcilePatientNarrativeIssues(governed, patientDefinition(release), release)).toEqual([governed[0]]);
    });

    it('does not reconcile before canonical and advisory severities agree', () => {
      const issues = ownedPair();
      expect(reconcilePatientNarrativeIssues(issues, patientDefinition(), 'R4')).toEqual(issues);
    });

    it('preserves a strict error beside the independent advice', () => {
      const raw = ownedPair(canonicalNarrative(true));
      const governed = carryPatientNarrativeOrigins([raw], applyBestPracticeSeverity(raw, 'warning'));
      expect(governed[0]).toMatchObject({ severity: 'error', details: { escalated: true } });
      expect(reconcilePatientNarrativeIssues(governed, patientDefinition(), 'R4')).toEqual(governed);
    });

    it('requires both actual owner receipts, even for copied lookalike fields', () => {
      const canonical = canonicalNarrative();
      const generated = generatedNarrative();
      for (const selected of [{ canonical: [canonical] }, { generated: [generated] }, {}]) {
        const raw = recordPatientNarrativeOrigins([canonical, generated], selected);
        const governed = carryPatientNarrativeOrigins([raw], applyBestPracticeSeverity(raw, 'warning'));
        expect(reconcilePatientNarrativeIssues(governed, patientDefinition(), 'R4')).toHaveLength(2);
      }
    });

    it('keeps each enabled owner when the other owner is absent', () => {
      for (const selected of [canonicalNarrative(), generatedNarrative()]) {
        const issues = recordPatientNarrativeOrigins([selected], { canonical: [selected], generated: [selected] });
        expect(reconcilePatientNarrativeIssues(issues, patientDefinition(), 'R4')).toEqual([selected]);
      }
      expect(validateBestPractices(new BestPracticeValidator(), {
        resource: patientWithoutNarrative, resourceType: 'Patient', profileUrl: PATIENT_PROFILE,
      }, { enableBestPracticeChecks: false })).toEqual([]);
    });

    it('carries only surviving IDs through policy arrays and never invents ownership', () => {
      const raw = ownedPair();
      const replacements = raw.map(issue => ({ ...issue, id: `replacement-${issue.id}`, severity: 'warning' as const }));
      const carried = carryPatientNarrativeOrigins([raw], replacements);
      expect(reconcilePatientNarrativeIssues(carried, patientDefinition(), 'R4')).toHaveLength(2);
      expect(reconcilePatientNarrativeIssues(applyBestPracticeSeverity(ownedPair(), 'warning'), patientDefinition(), 'R4'))
        .toHaveLength(2);
    });

    it('retains the existing empty-versus-whitespace recommendation semantics', () => {
      const validator = new BestPracticeValidator();
      for (const [div, count] of [['', 1], ['   ', 0], ['<div xmlns="http://www.w3.org/1999/xhtml">Test</div>', 0]] as const) {
        const result = validator.validate({
          resource: { ...patientWithoutNarrative, text: { status: 'generated', div } },
          resourceType: 'Patient', profileUrl: PATIENT_PROFILE,
        });
        expect(result.filter(issue => issue.code === 'dom-6')).toHaveLength(count);
      }
    });
  });
});

describe("patient-narrative-release-boundary", () => {
  const settings = { validationStrictness: 'standard', aspects: {} } as ValidationSettings;

  /** Force the selected body independently of the requested release at the real session boundary. */
  async function runSession(
    requested: 'R4' | 'R5' | 'R6', selectedVersion: unknown,
  ): Promise<{ narrative: ValidationIssue[]; raw: ValidationIssue[] }> {
    const definition = patientDefinition(selectedVersion === '4.0.1' ? 'R4' : 'R5');
    definition.fhirVersion = selectedVersion;
    const canonical = canonicalNarrative();
    const canonicalBefore = JSON.stringify(canonical);
    const preparation = vi.spyOn(MultiAspectResourcePreparation.prototype, 'prepare')
      .mockImplementation(async (resource, profileUrl, fhirVersion) => ({
        kind: 'ready' as const, profileFallbackIssue: null, profileSourceContext: { fhirVersion },
        context: {
          resource: resource as Record<string, unknown>, resourceType: 'Patient', profileUrl,
          fhirVersion, structureDef: definition, strictMode: false, settings,
        },
      }));
    const publication = vi.spyOn(MultiAspectSessionPolicy.prototype, 'buildResult');
    const structural = vi.fn().mockResolvedValue([]);
    const profile = vi.fn().mockResolvedValue([canonical]);
    try {
      const session = new MultiAspectValidationSession({
        aspects: ['structural', 'profile'], settings,
        deps: {
          strictMode: false, sdLoader: {}, snapshotGenerator: {},
          structuralExecutor: { validate: structural },
          profileExecutor: { validate: profile },
          invariantExecutor: { validate: vi.fn().mockResolvedValue([]) },
          terminologyExecutor: {}, bestPracticeValidator: new BestPracticeValidator(),
          sdFHIRPathExecutor: {},
        } as unknown as MultiAspectDeps,
      });
      const result = await session.validate(patientWithoutNarrative, PATIENT_PROFILE, requested);
      expect(preparation).toHaveBeenCalledWith(patientWithoutNarrative, PATIENT_PROFILE, requested, undefined, undefined);
      expect(publication).toHaveBeenCalledTimes(1);
      expect(publication).toHaveBeenCalledWith(expect.any(Array), definition, null, requested, patientWithoutNarrative);
      expect(structural).toHaveBeenCalledTimes(1);
      expect(profile).toHaveBeenCalledTimes(1);
      expect(profile.mock.calls[0][0]).toMatchObject({ fhirVersion: requested, structureDef: definition });
      expect(JSON.stringify(canonical)).toBe(canonicalBefore);
      const issues = result.aspects.flatMap(aspect => aspect.issues);
      expect(issues.some(issue => ['internal-error', 'validation-error', 'profile-not-found'].includes(issue.code ?? ''))).toBe(false);
      return {
        narrative: issues.filter(issue => issue.code === 'dom-6'),
        raw: result.aspects.flatMap(aspect => aspect.evidenceIssues ?? []).filter(issue => issue.code === 'dom-6'),
      };
    } finally {
      preparation.mockRestore();
      publication.mockRestore();
    }
  }

  describe('requested release reaches the actual batch normalization owner', () => {
    it.each([['R4', '4.0.1'], ['R5', '5.0.0']] as const)(
      'keeps one canonical occurrence for compatible requested %s and selected %s', async (requested, version) => {
        const result = await runSession(requested, version);
        expect(result.narrative).toHaveLength(1);
        expect(result.narrative[0]).toMatchObject({ ruleId: 'dom-6', schemaVersion: requested });
        expect(result.raw).toHaveLength(2);
      },
    );

    it('retains both findings for actual R6 request normalized against an R5 fallback body', async () => {
      const result = await runSession('R6', '5.0.0');
      expect(result.narrative).toHaveLength(2);
      expect(result.narrative.every(issue => issue.schemaVersion === 'R6')).toBe(true);
      expect(result.narrative.filter(issue => issue.ruleId === 'dom-6')).toHaveLength(1);
      expect(result.narrative.filter(issue => narrativeDetails(issue).bestPractice === true)).toHaveLength(1);
      expect(result.raw).toHaveLength(2);
    });

    it.each([undefined, null, 4, '', 'R4', '4.bad', '5.bad', '7.0.0'])(
      'retains both through the actual caller for unknown/malformed selected version %s', async version => {
        for (const release of ['R4', 'R5'] as const) {
          const result = await runSession(release, version);
          expect(result.narrative).toHaveLength(2);
          expect(result.raw).toHaveLength(2);
        }
      },
    );

    it.each([['R4', '5.0.0'], ['R5', '4.0.1']] as const)(
      'retains both for requested %s with incompatible selected %s', async (release, version) => {
        expect((await runSession(release, version)).narrative).toHaveLength(2);
      },
    );

    it('does not borrow a selected R5 version when the policy boundary has no requested release', async () => {
      const policy = new MultiAspectSessionPolicy(settings);
      const collected: AspectResult[] = [];
      const run = policy.createRunner({
        collectedAspects: collected, fhirVersion: 'R5', profileUrl: PATIENT_PROFILE, throwIfStopped() {},
      });
      const canonical = canonicalNarrative();
      const generated = generatedNarrative();
      await run('profile', async () => recordPatientNarrativeOrigins([canonical], { canonical: [canonical] }));
      await run('structural', async () => recordPatientNarrativeOrigins([generated], { generated: [generated] }));
      const result = policy.buildResult(collected, patientDefinition('R5'), null, undefined);
      expect(result.aspects.flatMap(aspect => aspect.issues).filter(issue => issue.code === 'dom-6')).toHaveLength(2);
      expect(result.aspects.flatMap(aspect => aspect.evidenceIssues ?? []).filter(issue => issue.code === 'dom-6')).toHaveLength(2);
    });
  });
});

describe("property-filter-membership-public", () => {
  const originalSource = getProfileSource();
  const roots: string[] = [];
  const active = 'urn:ihe:pcc:xphr:2007';
  const deprecated = 'urn:ihe:qrph:mch:2009';
  const excludedUrl = 'https://example.test/ValueSet/derived-explicit-exclusion';
  afterEach(async () => {
    vi.restoreAllMocks(); setProfileSource(originalSource);
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });
  function settings() {
    const defaults = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
    for (const aspect of Object.values(defaults.aspects)) aspect.enabled = false;
    defaults.aspects.terminology.enabled = true;
    defaults.advisorRules = []; defaults.terminologyServers = [];
    defaults.profileSources = { simplifier: false, packageRegistry: false };
    if (defaults.packageDownload) defaults.packageDownload.autoDownload = false;
    defaults.terminologyResolution = { ...defaults.terminologyResolution, strategy: 'local-only' };
    return defaults;
  }
  // Caller profiles/compose exclusion are derived controls; the IHE/HL7 fixture bytes are upstream metadata.
  function profile(type: string): StructureDefinition {
    return { resourceType: 'StructureDefinition', url: `http://hl7.org/fhir/StructureDefinition/${type}`,
      name: type, status: 'draft', kind: 'resource', abstract: false, type, fhirVersion: '4.0.1',
      snapshot: { element: [{ id: type, path: type, min: 0, max: '*' },
        ...(type === 'Observation' ? ['code', 'method'].map(field => ({ id: `Observation.${field}`, path: `Observation.${field}`, min: 0, max: '1',
          type: [{ code: 'CodeableConcept' }], binding: { strength: 'required' as const, valueSet: field === 'code' ? valueSet.url : excludedUrl } })) : [])] } };
  }
  function child(code: string, language?: string, version?: string) {
    const coding = { system: codeSystem.url, code, version, display: code === active ? 'PCC XPHR' : 'QRPH MCH' };
    return { resourceType: 'Observation', ...(language ? { language } : {}), code: { coding: [coding] },
      method: { coding: [{ system: codeSystem.url, code: active, version, display: 'PCC XPHR' }] },
      extension: [{ url: 'https://example.test/independent', valueCoding: { system: 'urn:ietf:rfc:3986', code: 'relative/path' } }] };
  }
  for (const api of ['single', 'multi'] as const) {
    describe(`${api} genuine declared-property public owners`, () => {
      it.each([undefined, codeSystem.version])('Coding.version=%s preserves own child P/N/U cold/warm', async version => {
        const root = await mkdtemp(join(tmpdir(), 'records-property-filter-public-')); roots.push(root);
        setProfileSource({ findCanonicalResource: async () => null, hasCodeSystem: async () => false });
        const get = vi.spyOn(getTerminologyHttpTransport(), 'get').mockImplementation(async () => { throw new Error('Unexpected remote call'); });
        const validator = new RecordsValidator({ packageCachePath: join(root, 'cache'), bundledProfilesPath: null,
          terminologyPackageDirectories: [], autoDownload: false, prewarmProfileSource: false, enableCaching: false, timeout: 30_000 });
        await validator.waitForInitialization();
        for (const type of ['Observation', 'Bundle']) expect(validator.getSdLoader().registerExternalProfile(profile(type), 'R4')).toBe(true);
        expect(validator.registerTerminologyResource(codeSystem, 'R4')).toBe(true);
        expect(validator.registerTerminologyResource(valueSet, 'R4')).toBe(true);
        expect(validator.registerTerminologyResource({ ...valueSet, url: excludedUrl, compose: {
          include: [{ system: codeSystem.url, version: codeSystem.version, filter: [{ property: 'status', op: '=', value: 'active' }] }],
          exclude: [{ system: codeSystem.url, version: codeSystem.version, concept: [{ code: active }] }],
        } }, 'R4')).toBe(true);
        const binding = vi.spyOn(ValueSetValidator.prototype, 'validateBinding');
        const local = vi.spyOn(ValueSetValidator.prototype, 'validateCodeInLocalCodeSystemWithLanguage');
        const selection = vi.spyOn(ValueSetPackageLoader.prototype, 'loadCodeSystem');
        const valueSetSelection = vi.spyOn(ValueSetPackageLoader.prototype, 'loadValueSetResource');
        const cache = vi.spyOn(ValueSetCache.prototype, 'getCodeSystem');
        const effectiveSettings = settings();
        const beforeSettings = structuredClone(effectiveSettings);
        for (let round = 0; round < 2; round++) {
          binding.mockClear(); local.mockClear(); selection.mockClear(); valueSetSelection.mockClear(); cache.mockClear();
          const body = { resourceType: 'Bundle', language: 'de-DE', type: 'collection',
            entry: [child(active, undefined, version), child(deprecated, undefined, version), child(active, 'fr-FR', version)].map(resource => ({ resource })) };
          const url = 'http://hl7.org/fhir/StructureDefinition/Bundle';
          const issues = api === 'single' ? await validator.validate(body, url, 'R4', effectiveSettings)
            : (await validator.validateAspects(body, { aspects: ['terminology'], settings: effectiveSettings, fhirVersion: 'R4', profileUrl: url })).aspects.flatMap(aspect => aspect.issues);
          expect(issues.some(issue => issue.code === 'terminology-code-invalid' && issue.details?.system === 'urn:ietf:rfc:3986')).toBe(true);
          const displayUnknown = issues.filter(issue => issue.code === 'terminology-display-unverified');
          expect(displayUnknown.length).toBeGreaterThan(0);
          expect(displayUnknown.some(issue => issue.path?.startsWith('Bundle.entry[2]'))).toBe(true);
          expect(displayUnknown.every(issue => issue.path?.startsWith('Bundle.entry[2]'))).toBe(true);
          const bindingUnknown = issues.filter(issue => issue.code === 'terminology-binding-unverified');
          expect(bindingUnknown.length).toBeGreaterThan(0);
          expect(bindingUnknown.every(issue => issue.path?.startsWith('Bundle.entry[1]') && issue.path.includes('.code'))).toBe(true);
          for (const index of [0, 1, 2]) expect(issues.some(issue => issue.severity === 'error'
            && issue.path?.startsWith(`Bundle.entry[${index}]`) && issue.details?.valueSet === excludedUrl)).toBe(true);
          expect(issues.some(issue => issue.severity === 'error' && issue.details?.valueSet === valueSet.url)).toBe(false);
          expect(issues.some(issue => issue.code === 'terminology-display-mismatch')).toBe(false);
          const calls = binding.mock.calls.filter(call => call[2].includes('.code'));
          expect(calls.length).toBeGreaterThan(0);
          expect(calls.some(call => call[3]?.displayLanguage === 'fr-FR')).toBe(true);
          expect(calls.some(call => call[3]?.displayLanguage === undefined)).toBe(true);
          expect(calls.some(call => call[3]?.displayLanguage === 'de-DE')).toBe(false);
          expect(local.mock.calls.some(call => call[5] === 'fr-FR')).toBe(true);
          expect(local.mock.calls.some(call => call[5] === 'de-DE')).toBe(false);
          const selected = (await Promise.all(selection.mock.results.filter(result => result.type === 'return').map(result => result.value)))
            .concat(cache.mock.results.filter(result => result.type === 'return').map(result => result.value));
          expect(selected.some(resource => resource?.url === codeSystem.url && resource.version === codeSystem.version
            && JSON.stringify(resource.concept) === JSON.stringify(codeSystem.concept) && JSON.stringify(resource.property) === JSON.stringify(codeSystem.property))).toBe(true);
          const selectedValueSets = await Promise.all(valueSetSelection.mock.results.filter(result => result.type === 'return').map(result => result.value));
          expect(selectedValueSets.some(resource => resource?.url === valueSet.url && resource.version === valueSet.version
            && JSON.stringify(resource.compose) === JSON.stringify(valueSet.compose))).toBe(true);
          expect(effectiveSettings).toEqual(beforeSettings);
        }
        expect(get).not.toHaveBeenCalled();
      }, 20_000);
    });
  }
});

describe("publication-workgroup-public", () => {
  const originalSource = getProfileSource();
  const roots: string[] = [];
  const WG = 'http://hl7.org/fhir/StructureDefinition/structuredefinition-wg';
  const VS = 'https://publication.test/ValueSet/unknown-region';
  const CS = 'https://publication.test/CodeSystem/unknown-region';
  afterEach(async () => {
    vi.restoreAllMocks(); setProfileSource(originalSource);
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });
  function settings(forPublication: boolean) {
    const defaults = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
    for (const aspect of Object.values(defaults.aspects)) aspect.enabled = false;
    defaults.aspects.structural.enabled = true; defaults.aspects.terminology.enabled = true;
    defaults.advisorRules = []; defaults.terminologyServers = []; defaults.forPublication = forPublication;
    defaults.profileSources = { simplifier: false, packageRegistry: false };
    if (defaults.packageDownload) defaults.packageDownload.autoDownload = false;
    defaults.terminologyResolution = { ...defaults.terminologyResolution, strategy: 'local-only' };
    return defaults;
  }
  function profile(type: string): StructureDefinition {
    return { resourceType: 'StructureDefinition', url: `http://hl7.org/fhir/StructureDefinition/${type}`,
      name: type, status: 'draft', kind: 'resource', abstract: false, type, fhirVersion: '4.0.1',
      snapshot: { element: [{ id: type, path: type, min: 0, max: '*' },
        ...(type === 'ValueSet' ? [{ id: 'ValueSet.jurisdiction', path: 'ValueSet.jurisdiction', min: 0, max: '*',
          type: [{ code: 'CodeableConcept' }], binding: { strength: 'required' as const, valueSet: VS } }] : [])] } };
  }
  function canonical(fields: Record<string, unknown> = {}) {
    return { resourceType: 'ValueSet', id: 'publication-control', status: 'draft',
      url: 'http://hl7.org/fhir/ValueSet/PublicationControl', ...fields };
  }
  const good = { extension: [{ url: WG, valueCode: 'fhir' }], publisher: 'HL7 International / FHIR Infrastructure',
    contact: [{ telecom: [{ system: 'url', value: 'http://www.hl7.org/Special/committees/fiwg' }] }] };
  const scenarios = [
    { name: 'missing own WG', resource: canonical(), missingPath: 'ValueSet', unknown: false },
    { name: 'known own WG', resource: canonical(good), missingPath: undefined, unknown: false },
    { name: 'SID exemption', resource: canonical({ url: 'http://hl7.org/fhir/sid/control' }), missingPath: undefined, unknown: false },
    { name: 'vendor canonical', resource: canonical({ url: 'https://vendor.test/ValueSet/control' }), missingPath: undefined, unknown: false },
    { name: 'independent negative and unknown', resource: canonical({ id: 'bad/id',
      jurisdiction: [{ coding: [{ system: CS, code: '001' }] }] }), missingPath: 'ValueSet', unknown: true },
    { name: 'own missing Bundle child', resource: { resourceType: 'Bundle', type: 'collection', ...good,
      entry: [{ resource: canonical() }] }, missingPath: 'Bundle.entry[0].resource', unknown: false },
    { name: 'own missing contained child', resource: canonical({ ...good,
      contained: [canonical({ id: 'child' })], extension: [...good.extension, { url: 'https://publication.test/reference', valueReference: { reference: '#child' } }] }),
      missingPath: 'ValueSet.contained[0]', unknown: false },
    { name: 'own missing Parameters child', resource: { resourceType: 'Parameters', ...good,
      parameter: [{ name: 'metadata', resource: canonical() }] }, missingPath: 'Parameters.parameter[0].resource', unknown: false },
  ];
  for (const api of ['single', 'multi'] as const) {
    describe(`${api} publication workgroup caller context`, () => {
      it.each(scenarios)('$name preserves own policy across normal/publication repeats', async scenario => {
        const root = await mkdtemp(join(tmpdir(), 'records-publication-control-')); roots.push(root);
        setProfileSource({ findCanonicalResource: async () => null, hasCodeSystem: async () => false });
        const get = vi.spyOn(getTerminologyHttpTransport(), 'get').mockImplementation(async () => { throw new Error('Unexpected remote call'); });
        const validator = new RecordsValidator({ packageCachePath: join(root, 'cache'), bundledProfilesPath: null,
          terminologyPackageDirectories: [], autoDownload: false, prewarmProfileSource: false, enableCaching: true, timeout: 30_000 });
        await validator.waitForInitialization();
        for (const type of ['ValueSet', 'Bundle', 'Parameters']) expect(validator.getSdLoader().registerExternalProfile(profile(type), 'R4')).toBe(true);
        expect(validator.registerTerminologyResource({ resourceType: 'CodeSystem', url: CS, content: 'complete', caseSensitive: true,
          concept: [{ code: '001' }] }, 'R4')).toBe(true);
        expect(validator.registerTerminologyResource({ resourceType: 'ValueSet', url: VS,
          compose: { include: [{ system: CS, filter: [{ property: 'class', op: '=', value: 'region' }] }] } }, 'R4')).toBe(true);
        for (const forPublication of [true, false, false, true]) {
          const body = structuredClone(scenario.resource);
          const url = `http://hl7.org/fhir/StructureDefinition/${body.resourceType}`;
          const snapshot = settings(forPublication);
          const before = structuredClone(snapshot);
          const issues = api === 'single' ? await validator.validate(body, url, 'R4', snapshot)
            : (await validator.validateAspects(body, { aspects: ['structural', 'terminology'], settings: snapshot, fhirVersion: 'R4', profileUrl: url })).aspects.flatMap(aspect => aspect.issues);
          expect(snapshot).toEqual(before);
          const missing = issues.filter(issue => issue.code === 'business-rule-wg-missing');
          expect(missing).toHaveLength(forPublication && scenario.missingPath ? 1 : 0);
          if (missing[0]) {
            expect(missing[0].severity).toBe('error'); expect(missing[0].path?.startsWith(scenario.missingPath!)).toBe(true);
          }
          expect(issues.some(issue => issue.code === 'structural-validation-error' || issue.code === 'profile-validation-error')).toBe(false);
          if (scenario.unknown) {
            expect(issues.some(issue => issue.code === 'terminology-binding-unverified' && issue.details?.valueSet === VS)).toBe(true);
            expect(issues.some(issue => issue.severity === 'error' && issue.code === 'structural-invalid-id')).toBe(true);
          }
        }
        expect(get).not.toHaveBeenCalled();
      }, 20_000);
    });
  }
});

describe("questionnaire-context-registry", () => {
  // Small owner fixtures exercise registry policy, not original corpus authority.
  const canonical = 'https://example.org/Questionnaire/registered-editions';
  function questionnaire(version?: string) {
    return {
      resourceType: 'Questionnaire', id: 'registered-editions', url: canonical,
      status: 'active', ...(version ? { version } : {}),
    };
  }

  describe('QuestionnaireContextRegistry edition selection', () => {
    it.each([
      ['1.0.0', '2.0.0'],
      ['2.0.0', '1.0.0'],
    ])('retains own editions when %s is registered before %s', (firstVersion, lastVersion) => {
      const registry = new QuestionnaireContextRegistry();
      const first = questionnaire(firstVersion);
      const last = questionnaire(lastVersion);
      expect(registry.register(first)).toBe(true);
      expect(registry.register(last)).toBe(true);

      expect(registry.get(`${canonical}|${firstVersion}`)).toBe(first);
      expect(registry.get(`${canonical}|${lastVersion}`)).toBe(last);
      expect(registry.get(canonical)).toBe(last);
      expect(registry.get(`${canonical}|3.0.0`)).toBeNull();
    });

    it('preserves the existing id aliases and their requested editions', () => {
      const registry = new QuestionnaireContextRegistry();
      const first = questionnaire('1.0.0');
      const last = questionnaire('2.0.0');
      registry.register(first);
      registry.register(last);

      for (const alias of ['Questionnaire/registered-editions', '#registered-editions']) {
        expect(registry.get(alias)).toBe(last);
        expect(registry.get(`${alias}|1.0.0`)).toBe(first);
        expect(registry.get(`${alias}|2.0.0`)).toBe(last);
        expect(registry.get(`${alias}|3.0.0`)).toBeNull();
      }
    });

    it('does not treat an unversioned registered body as an explicitly requested edition', () => {
      const registry = new QuestionnaireContextRegistry();
      const unversioned = questionnaire();
      registry.register(unversioned);

      expect(registry.get(canonical)).toBe(unversioned);
      expect(registry.get(`${canonical}|1.0.0`)).toBeNull();
      expect(registry.resolveForResponse({
        resourceType: 'QuestionnaireResponse', questionnaire: `${canonical}|1.0.0`,
      })).toBeUndefined();
    });

    it('checks the actual body version even when a cached edition alias is stale', () => {
      const registry = new QuestionnaireContextRegistry();
      const registered = questionnaire('1.0.0');
      registry.register(registered);
      registered.version = '2.0.0';

      expect(registry.get(`${canonical}|1.0.0`)).toBeNull();
      expect(registry.get(`${canonical}|2.0.0`)).toBe(registered);
    });
  });
});

describe("remote-code-system-budget-aggregation", () => {
  describe('aggregateRemoteCodeSystemBudgetIssues', () => {
    it('keeps small sets of remote budget exhaustion issues path-specific', () => {
      const issues = [
        remoteBudgetIssue('1111-1', 'Questionnaire.item[0].code'),
        remoteBudgetIssue('2222-2', 'Questionnaire.item[1].code'),
      ];

      expect(aggregateRemoteCodeSystemBudgetIssues(issues)).toEqual(issues);
    });

    it('aggregates noisy remote budget exhaustion issues by code system', () => {
      const issues = Array.from({ length: 6 }, (_, index) =>
        remoteBudgetIssue(`10000-${index}`, `Questionnaire.item[${index}].code`)
      );

      const aggregated = aggregateRemoteCodeSystemBudgetIssues(issues);

      expect(aggregated).toHaveLength(1);
      expect(aggregated[0]).toMatchObject({
        aspect: 'terminology',
        severity: 'information',
        code: 'terminology-codesystem-unverified',
        details: {
          system: 'http://loinc.org',
          reason: 'remote-budget-exhausted',
          count: 6,
          sampleCodes: ['10000-0', '10000-1', '10000-2', '10000-3', '10000-4'],
        },
      });
      expect(aggregated[0].message).toContain('6 codes from http://loinc.org');
      expect(aggregated[0].details).not.toHaveProperty('code');
      expect(aggregated[0].details).not.toHaveProperty('display');
    });

    it('keeps a single snapshot-unavailable issue path-specific and aggregates 2+ for the same system', () => {
      const single = [snapshotUnavailableIssue('2.16.840.1.113883.3.1937.777.24.5.3.6', 'Consent.provision.provision[0].code[0].coding[0].code')];
      expect(aggregateRemoteCodeSystemBudgetIssues(single)).toEqual(single);

      const repeated = [
        snapshotUnavailableIssue('2.16.840.1.113883.3.1937.777.24.5.3.6', 'Consent.provision.provision[0].code[0].coding[0].code'),
        snapshotUnavailableIssue('2.16.840.1.113883.3.1937.777.24.5.3.1', 'Consent.provision.provision[2].code[0].coding[0].code'),
      ];
      const aggregated = aggregateRemoteCodeSystemBudgetIssues(repeated);
      expect(aggregated).toHaveLength(1);
      expect(aggregated[0]).toMatchObject({
        aspect: 'terminology',
        severity: 'information',
        code: 'terminology-codesystem-unverified',
        path: 'Consent.provision.provision[0].code[0].coding[0].code',
        details: {
          system: 'urn:oid:2.16.840.1.113883.3.1937.777.24.5.3',
          reason: 'snapshot-unavailable',
          count: 2,
          sampleCodes: ['2.16.840.1.113883.3.1937.777.24.5.3.6', '2.16.840.1.113883.3.1937.777.24.5.3.1'],
          samplePaths: [
            'Consent.provision.provision[0].code[0].coding[0].code',
            'Consent.provision.provision[2].code[0].coding[0].code',
          ],
        },
      });
      expect(aggregated[0].message).toContain("CodeSystem 'urn:oid:2.16.840.1.113883.3.1937.777.24.5.3'");
      expect(aggregated[0].message).toContain('2 codes were not verified');
      expect(aggregated[0].details).not.toHaveProperty('code');
    });
  });

  function snapshotUnavailableIssue(code: string, path: string): ValidationIssue {
    return issue({
      aspect: 'terminology',
      severity: 'information',
      code: 'terminology-codesystem-unverified',
      message: `The selected terminology snapshot has no complete authority for CodeSystem 'urn:oid:2.16.840.1.113883.3.1937.777.24.5.3'; code '${code}' remains unverified.`,
      path,
      details: {
        code,
        system: 'urn:oid:2.16.840.1.113883.3.1937.777.24.5.3',
        reason: 'snapshot-unavailable',
        validationComplete: false,
        validationStatus: 'incomplete',
      },
    });
  }

  function remoteBudgetIssue(code: string, path: string): ValidationIssue {
    return issue({
      aspect: 'terminology',
      severity: 'information',
      code: 'terminology-codesystem-unverified',
      message: `Remote CodeSystem validation budget was exhausted; http://loinc.org#${code} was not verified against the terminology server`,
      path,
      details: {
        code,
        display: `Display ${code}`,
        system: 'http://loinc.org',
        reason: 'remote-budget-exhausted',
      },
    });
  }
});

describe("remote-display-evidence-public", () => {
  const system = 'http://loinc.org';
  const profileUrl = 'https://records.test/StructureDefinition/remote-display-evidence';
  const originalSource = getProfileSource();
  const roots: string[] = [];
  afterEach(async () => {
    vi.restoreAllMocks(); setProfileSource(originalSource);
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  function parameters(positive: boolean, inactive = false) {
    const message = "Wrong Display Name 'Inactive finding'. Valid display is 'Inactive finding' (en-US) (for the language(s) 'en-NZ')";
    return { resourceType: 'Parameters', parameter: [
      { name: 'result', valueBoolean: positive }, { name: 'display', valueString: 'Inactive finding' },
      { name: 'inactive', valueBoolean: inactive },
      ...(!positive ? [{ name: 'message', valueString: message }] : []),
      { name: 'issues', resource: { resourceType: 'OperationOutcome', issue: [
        ...(!positive ? [{ severity: 'error', code: 'invalid', details: { text: message,
          coding: [{ system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'invalid-display' }] } }] : []),
        ...(inactive ? [{ severity: 'warning', code: 'business-rule', details: { text: 'Concept is inactive',
          coding: [{ system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'code-comment' }] } }] : []),
      ] } },
    ] };
  }
  function settings(mode: string): ValidationSettings {
    const defaults = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
    if (!defaults.packageDownload) throw new Error('Maintained package download defaults required');
    return { ...defaults, advisorRules: [], validationStrictness: 'standard',
      terminologyServers: mode === 'none' ? [] : [
        { id: 'primary', name: 'Primary control', url: 'https://primary.example.test/r4', enabled: true,
          fhirVersions: ['R4'], preferredSystems: [system] },
        ...(['timeout', 'http500', 'fallback-positive', 'status'].includes(mode) ? [{
          id: 'fallback', name: 'Fallback control', url: 'https://fallback.example.test/r4', enabled: true, fhirVersions: ['R4' as const],
        }] : []),
      ],
      profileSources: { simplifier: false, packageRegistry: false },
      packageDownload: { ...defaults.packageDownload, autoDownload: false },
      terminologyResolution: { ...defaults.terminologyResolution, strategy: 'server-first',
        serverDelegation: { ...defaults.terminologyResolution?.serverDelegation, expandValueSets: false, validateCodes: true },
        twoPhaseExpansion: { ...defaults.terminologyResolution?.twoPhaseExpansion, enabled: false, mode: 'shadow' } },
      aspects: { ...defaults.aspects, terminology: { enabled: true, engine: 'records', severity: 'inherit' } },
    };
  }

  for (const api of ['single', 'multi'] as const) {
    describe(`${api} real remote display evidence`, () => {
      it.each(['positive', 'negative', 'timeout', 'http500', 'fallback-positive', 'status', 'outcome422', 'none'])(
        'keeps P/N/U and an independent local N through %s', async mode => {
          const root = await mkdtemp(join(tmpdir(), 'records-display-public-')); roots.push(root);
          setProfileSource({ findCanonicalResource: async () => null, hasCodeSystem: async () => false });
          const requests: { url: string; params: Record<string, unknown> }[] = [];
          const get = vi.spyOn(getTerminologyHttpTransport(), 'get').mockImplementation(async (url, config) => {
            const params = config?.params as Record<string, unknown>;
            requests.push({ url: String(url), params });
            if (String(url).startsWith('https://fallback.example.test')) {
              if (mode === 'timeout' || mode === 'http500') throw new TerminologyHttpError('Control failure', {
                code: mode === 'timeout' ? 'ECONNABORTED' : 'ERR_BAD_RESPONSE',
                ...(mode === 'http500' ? { response: { status: 500, statusText: 'Control failure', data: {}, headers: {} } } : {}),
              });
              return { status: 200, statusText: 'OK', headers: {}, data: parameters(mode === 'fallback-positive' || (mode === 'status' && params.display === undefined)) };
            }
            if (mode === 'outcome422') {
              const payload = parameters(false).parameter.find(parameter => parameter.name === 'issues')?.resource;
              throw new TerminologyHttpError('Typed display rejection', {
                code: 'ERR_BAD_RESPONSE',
                response: { status: 422, statusText: 'Unprocessable Entity', data: payload, headers: {} },
              });
            }
            return { status: 200, statusText: 'OK', headers: {}, data: parameters(mode === 'positive', mode === 'status') };
          });
          const validator = new RecordsValidator({ packageCachePath: join(root, 'cache'), bundledProfilesPath: null,
            terminologyPackageDirectories: [], autoDownload: false, prewarmProfileSource: false,
            enableCaching: false, timeout: 30_000 });
          await validator.waitForInitialization();
          const selected: StructureDefinition = { resourceType: 'StructureDefinition', url: profileUrl,
            name: 'RemoteDisplayEvidence', status: 'draft', kind: 'resource', abstract: false,
            type: 'Observation', fhirVersion: '4.0.1', snapshot: { element: [
              { id: 'Observation', path: 'Observation', min: 0, max: '*' },
              { id: 'Observation.code', path: 'Observation.code', min: 0, max: '1', type: [{ code: 'CodeableConcept' }] },
            ] } };
          expect(validator.getSdLoader().registerExternalProfile(selected, 'R4')).toBe(true);
          const resource = { resourceType: 'Observation', language: 'en-NZ', code: { coding: [
            { system, code: '11369-6', version: '2.82', display: 'Inactive finding' },
            { system: 'urn:ietf:rfc:3986', code: 'relative/path' },
          ] } };
          for (let round = 0; round < 2; round++) {
            const issues = api === 'single' ? await validator.validate(resource, profileUrl, 'R4', settings(mode))
              : (await validator.validateAspects(resource, { aspects: ['terminology'], settings: settings(mode),
                fhirVersion: 'R4', profileUrl, profileSources: ['explicit-run'] })).aspects.flatMap(aspect => aspect.issues);
            const displays = issues.filter(issue => issue.code === 'terminology-display-mismatch');
            expect(displays).toHaveLength(['negative', 'timeout', 'http500', 'status', 'outcome422'].includes(mode) ? 1 : 0);
            if (displays.length) expect(displays[0]).toMatchObject({ severity: 'error', path: 'Observation.code.coding[0].display' });
            expect(issues).toContainEqual(expect.objectContaining({ severity: 'error', code: 'terminology-code-invalid',
              path: 'Observation.code.coding[1].code' }));
            expect(issues.some(issue => issue.details?.validationComplete === false && issue.details?.system === system))
              .toBe(mode === 'none' || mode === 'outcome422');
            if (mode === 'status') expect(issues.some(issue => issue.code === 'terminology-code-inactive')).toBe(false);
          }
          if (mode === 'none') expect(get).not.toHaveBeenCalled();
          else {
            expect(requests.length).toBeGreaterThan(0);
            expect(requests.every(({ params }) => params.url === system && params.code === '11369-6'
              && params.version === '2.82' && params.displayLanguage === 'en-NZ')).toBe(true);
            expect(requests.every(({ params }) => params.display === 'Inactive finding' || (mode === 'status' && params.display === undefined))).toBe(true);
            expect(requests.every(({ url }) => url === 'https://primary.example.test/r4/CodeSystem/$validate-code'
              || url === 'https://fallback.example.test/r4/CodeSystem/$validate-code')).toBe(true);
          }
        },
      );
    });
  }
});

describe("semantic-aspect-plan", () => {
  const bucket = (aspect: string, issues: ValidationIssue[] = []): AspectResult => ({
    aspect, issues, evidenceIssues: issues, validationTime: 0,
    isValid: !issues.some(issue => issue.severity === 'error'),
  });

  describe('semantic aspect execution and projection', () => {
    it('retains custom-rule incompleteness without a loaded definition or thrown profile dependency', () => {
      const result = projectSemanticAspectResult({ isValid: true, aspects: [bucket('custom_rule', [
        { aspect: 'custom_rule', code: 'custom-rule-applicability-unknown', severity: 'warning', message: 'Unknown', details: { validationComplete: false, checkOutcome: 'unknown' } },
      ])] }, resolveSemanticAspectPlan(['custom_rule']));
      expect(result).toMatchObject({ isValid: false, aspects: [{ aspect: 'custom_rule', isValid: false }] });
    });
    it.each(['structural', 'profile', 'terminology', 'reference', 'invariant'])('%s includes cross-producing executors', aspect => {
      expect(resolveSemanticAspectPlan([aspect]).executors).toEqual(new Set([aspect, 'structural', 'profile', 'invariant']));
    });

    it('does not publish ordinary foreign findings or invalidate the requested bucket with them', () => {
      const result = projectSemanticAspectResult({ isValid: false, aspects: [bucket('structural'),
        bucket('profile', [{ aspect: 'profile', severity: 'error', code: 'profile-constraint-violation', message: 'Constraint' }])],
      }, resolveSemanticAspectPlan(['structural']));
      expect(result).toMatchObject({ isValid: true, aspects: [{ aspect: 'structural', issues: [] }] });
    });

    it.each(['internal-error', 'validation-error', 'profile-not-found', 'profile-not-resolved', 'structural-resource-type-mismatch'])(
    'rejects incomplete dependency %s, even when advisor suppressed it', code => {
      const dependency = bucket('profile');
      dependency.evidenceIssues = [{ aspect: 'profile', code, severity: 'warning', disposition: 'suppressed', message: 'Unavailable' }];
      expect(() => projectSemanticAspectResult({ isValid: true, aspects: [bucket('structural'), dependency] },
        resolveSemanticAspectPlan(['structural']))).toThrow('dependency could not be completed');
    });

    it('honors explicit incomplete evidence independently of its issue code', () => {
      expect(() => projectSemanticAspectResult({ isValid: true, aspects: [bucket('structural'), bucket('profile', [
        { aspect: 'profile', message: 'Incomplete', severity: 'information', details: { validationComplete: false } },
      ])] }, resolveSemanticAspectPlan(['structural']))).toThrow('dependency could not be completed');
    });

    it.each(['structural', 'profile', 'reference', 'terminology', 'invariant'])('keeps %s explicitly incomplete with a usable base definition', aspect => {
      const dependency = { ...bucket('profile'), isValid: false };
      dependency.evidenceIssues = [{ aspect: 'profile', code: 'profile-not-resolved', severity: 'warning',
        disposition: 'suppressed', message: 'Missing requested profile', details: { validationComplete: false } }];
      const result = projectSemanticAspectResult({ isValid: false,
        structureDef: definition(base + 'Patient'),
        aspects: aspect === 'profile' ? [dependency] : [bucket(aspect), dependency],
      }, resolveSemanticAspectPlan([aspect]));
      expect(result).toMatchObject({ isValid: false, aspects: [{ aspect, isValid: false, issues: [] }] });
    });

    it('ignores an unrelated unresolved profile for metadata-only execution', () => {
      const result = projectSemanticAspectResult({ isValid: false, aspects: [bucket('metadata'),
        { ...bucket('profile', [{ aspect: 'profile', code: 'profile-not-resolved', severity: 'warning', message: 'Missing' }]), isValid: false }],
      }, resolveSemanticAspectPlan(['metadata']));
      expect(result).toMatchObject({ isValid: true, aspects: [{ aspect: 'metadata', isValid: true }] });
    });

    it('rejects a missing requested bucket instead of inferring a clean result', () => {
      expect(() => projectSemanticAspectResult({ isValid: true, aspects: [bucket('structural')] },
        resolveSemanticAspectPlan(['profile']))).toThrow('aspect could not be completed');
    });
  });
});

describe("server-managed-metadata-issue-filter", () => {
  function issue(overrides: Partial<ValidationIssue>): ValidationIssue {
    return {
      aspect: 'structural',
      severity: 'error',
      code: 'structural-cardinality-max',
      message: 'too many values',
      path: 'Bundle.meta.versionId',
      ...overrides,
    };
  }

  describe('server-managed metadata issue filter', () => {
    it('suppresses root-resource meta.versionId and meta.lastUpdated cardinality max issues', () => {
      expect(shouldSuppressServerManagedMetadataIssue(issue({
        path: 'Bundle.meta.versionId',
      }))).toBe(true);
      expect(shouldSuppressServerManagedMetadataIssue(issue({
        path: 'Bundle.meta.lastUpdated',
      }))).toBe(true);
      expect(shouldSuppressServerManagedMetadataIssue(issue({
        path: 'Coverage.meta.versionId',
      }))).toBe(true);
      expect(shouldSuppressServerManagedMetadataIssue(issue({
        path: 'Coverage.meta.lastUpdated',
      }))).toBe(true);
      expect(shouldSuppressServerManagedMetadataIssue(issue({
        path: undefined,
        details: { fieldPath: 'Patient.meta.lastUpdated' },
      }))).toBe(true);
    });

    it('does not suppress other structural or metadata issues', () => {
      expect(shouldSuppressServerManagedMetadataIssue(issue({
        path: 'Bundle.meta.profile',
      }))).toBe(false);
      expect(shouldSuppressServerManagedMetadataIssue(issue({
        code: 'structural-cardinality-min',
      }))).toBe(false);
      expect(shouldSuppressServerManagedMetadataIssue(issue({
        aspect: 'metadata',
      }))).toBe(false);
      expect(shouldSuppressServerManagedMetadataIssue(issue({
        path: 'Coverage.meta.profile',
      }))).toBe(false);
      expect(shouldSuppressServerManagedMetadataIssue(issue({
        path: 'ResearchStudy.contained[1]/*Organization/hms*/.meta.versionId',
      }))).toBe(false);
    });
  });
});

describe("structural-content-reference", () => {
  const testScriptStructureDefinition: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/TestScript',
    name: 'TestScript',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'TestScript',
    snapshot: {
      element: [
        element('TestScript', 0, '*'),
        element('TestScript.name', 0, '1', 'string'),
        element('TestScript.status', 0, '1', 'code'),
        element('TestScript.setup', 0, '1'),
        element('TestScript.setup.action', 0, '*'),
        element('TestScript.setup.action.operation', 0, '1'),
        element('TestScript.setup.action.operation.type', 0, '1'),
        element('TestScript.setup.action.operation.encodeRequestUrl', 1, '1', 'boolean'),
        element('TestScript.setup.action.assert', 0, '1'),
        element('TestScript.setup.action.assert.stopTestOnFail', 1, '1', 'boolean'),
        element('TestScript.setup.action.assert.warningOnly', 1, '1', 'boolean'),
        element('TestScript.test', 0, '*'),
        element('TestScript.test.action', 1, '*'),
        contentReferenceElement('TestScript.test.action.operation', 0, '1', '#TestScript.setup.action.operation'),
        contentReferenceElement('TestScript.test.action.assert', 0, '1', '#TestScript.setup.action.assert'),
        element('TestScript.teardown', 0, '1'),
        element('TestScript.teardown.action', 0, '*'),
        contentReferenceElement('TestScript.teardown.action.operation', 1, '1', '#TestScript.setup.action.operation'),
      ],
    },
  };

  function element(path: string, min: number, max: string, type?: string): ElementDefinition {
    return {
      id: path,
      path,
      min,
      max,
      ...(type ? { type: [{ code: type }] } : {}),
    };
  }

  function contentReferenceElement(path: string, min: number, max: string, contentReference: string): ElementDefinition {
    return {
      id: path,
      path,
      min,
      max,
      contentReference,
    };
  }

  const mockSdLoader = {
    loadProfile: async () => testScriptStructureDefinition,
    getBaseResourceType: () => undefined,
  } as unknown as StructureDefinitionLoader;

  describe('StructuralExecutor contentReference support', () => {
    it('validates required children under concrete contentReference paths', async () => {
      const executor = new StructuralExecutor(mockSdLoader);
      const resource = {
        resourceType: 'TestScript',
        name: 'BasicTestScriptExample',
        status: 'active',
        setup: {
          action: [{
            operation: {
              type: { code: 'create' },
            },
          }],
        },
        test: [{
          action: [
            {
              operation: {
                type: { code: 'read' },
              },
            },
            {
              assert: {
                operator: 'equals',
              },
            },
          ],
        }],
        teardown: {
          action: [{
            operation: {
              type: { code: 'delete' },
            },
          }],
        },
      };

      const issues = await executor.validate(resource, {
        resource,
        resourceType: 'TestScript',
        structureDef: testScriptStructureDefinition,
        fhirVersion: 'R5',
        getValueAtPath,
      });

      const missingPaths = issues
        .filter(issue => issue.code === 'structural-cardinality-min' || issue.code === 'structural-required-element-missing')
        .map(issue => issue.path);

      expect(missingPaths).toEqual(expect.arrayContaining([
        'TestScript.setup.action[0].operation.encodeRequestUrl',
        'TestScript.test[0].action[0].operation.encodeRequestUrl',
        'TestScript.test[0].action[1].assert.stopTestOnFail',
        'TestScript.test[0].action[1].assert.warningOnly',
        'TestScript.teardown.action[0].operation.encodeRequestUrl',
      ]));
    });
  });
});

describe("top-level-declared-profiles", () => {
  describe('top-level resources with several declared profiles', () => {
    let validator: RecordsValidator;
    let packageRoot: string;

    beforeAll(async () => {
      packageRoot = await createIsolatedConstraintStore(declaredProfileDefinitions());
      validator = new RecordsValidator({ packageCachePath: packageRoot, bundledProfilesPath: packageRoot,
        terminologyPackageDirectories: [], prewarmProfileSource: false, autoDownload: false, enableCaching: true, strictMode: false });
      await validator.waitForInitialization();
      await expectIsolatedConstraintProfilesLoaded(validator, declaredProfileDefinitions());
    }, 120_000);
    afterAll(async () => { await removeIsolatedConstraintStore(packageRoot); });

    it('validates every profile in meta.profile, not only the first', async () => {
      const observation = {
        resourceType: 'Observation',
        id: 'weight',
        meta: {
          // The base resource first, the constraining profile second — a common
          // server pattern the reference validator checks in full.
          profile: [
            'http://hl7.org/fhir/StructureDefinition/Observation',
            'http://hl7.org/fhir/StructureDefinition/bodyweight',
          ],
        },
        status: 'final',
        code: { text: 'weight' },
        subject: { reference: 'Patient/p' },
        effectiveDateTime: '2024-01-01',
        valueQuantity: { value: 70, unit: 'kg', system: 'http://unitsofmeasure.org', code: 'kg' },
      };

      const effectiveSettings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
      if (!effectiveSettings.packageDownload) throw new Error('Maintained R4 defaults must declare package download policy');
      effectiveSettings.packageDownload.autoDownload = false;
      effectiveSettings.profileSources = { simplifier: false, packageRegistry: false };
      effectiveSettings.terminologyServers = [];
      effectiveSettings.terminologyResolution = { ...effectiveSettings.terminologyResolution, strategy: 'local-only' };
      const result = await validator.validateAspects(observation, {
        aspects: ['structural', 'profile'],
        settings: effectiveSettings,
        fhirVersion: 'R4',
      });
      const issues = result.aspects.flatMap(aspect => aspect.issues);
      expect(issues.some(issue => ['profile-not-found', 'profile-not-resolved', 'validation-error'].includes(issue.code ?? ''))).toBe(false);
      expect(issues).toContainEqual(expect.objectContaining({ severity: 'error', code: 'structural-cardinality-min', path: 'Observation.category' }));
      const errors = issues.filter(issue => issue.severity === 'error');

      expect(errors.some(issue => issue.profile === 'http://hl7.org/fhir/StructureDefinition/bodyweight'
        || String(issue.message).includes('bodyweight')
        || String(issue.path).startsWith('Observation.category'))).toBe(true);

      const single = await validator.validate(observation, undefined, 'R4', effectiveSettings);
      expect(single.filter(issue => issue.code === 'structural-cardinality-min' && issue.path === 'Observation.category')).toHaveLength(1);

      const explicitBase = await validator.validate(observation, observation.meta.profile[0], 'R4', effectiveSettings);
      expect(explicitBase.some(issue => issue.code === 'structural-cardinality-min' && issue.path === 'Observation.category')).toBe(false);
    }, 120_000);

    it('reports an unresolved secondary claim once and retains its incomplete assessment', async () => {
      const missing = 'https://example.test/StructureDefinition/unavailable-secondary';
      const resource = { resourceType: 'Observation', status: 'final', code: { text: 'synthetic' },
        meta: { profile: ['http://hl7.org/fhir/StructureDefinition/Observation', missing, missing] } };
      const issues = await validator.validate(resource, undefined, 'R4');
      expect(issues.filter(issue => issue.code === 'profile-not-resolved')).toEqual([
        expect.objectContaining({ profile: missing, details: expect.objectContaining({ validationComplete: false }) }),
      ]);
    });

    it('warns on unresolvable meta.profile[i] without applying resolved secondary profiles during explicit-profile runs', async () => {
      const unresolved = 'https://example.test/StructureDefinition/unavailable-explicit-secondary';
      const effectiveSettings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
      effectiveSettings.packageDownload = { ...effectiveSettings.packageDownload, autoDownload: false };
      effectiveSettings.profileSources = { simplifier: false, packageRegistry: false };
      effectiveSettings.terminologyServers = [];
      effectiveSettings.terminologyResolution = { ...effectiveSettings.terminologyResolution, strategy: 'local-only' };
      const resource = {
        resourceType: 'Observation',
        id: 'explicit-with-declared',
        status: 'final',
        code: { text: 'weight' },
        meta: {
          profile: [unresolved, 'http://hl7.org/fhir/StructureDefinition/bodyweight'],
        },
      };
      const issues = await validator.validate(
        resource,
        'http://hl7.org/fhir/StructureDefinition/Observation',
        'R4',
        effectiveSettings,
      );
      expect(issues.filter(issue => issue.code === 'profile-not-resolved')).toEqual([
        expect.objectContaining({
          severity: 'warning',
          path: 'Observation.meta.profile[0]',
          profile: unresolved,
        }),
      ]);
      expect(issues.some(issue => issue.code === 'structural-cardinality-min' && issue.path === 'Observation.category')).toBe(false);

      const aspectResult = await validator.validateAspects(resource, {
        aspects: ['structural', 'profile'],
        profileUrl: 'http://hl7.org/fhir/StructureDefinition/Observation',
        fhirVersion: 'R4',
        settings: effectiveSettings,
      });
      const aspectIssues = aspectResult.aspects.flatMap(aspect => aspect.issues);
      expect(aspectIssues.filter(issue => issue.code === 'profile-not-resolved')).toEqual([
        expect.objectContaining({
          severity: 'warning',
          path: 'Observation.meta.profile[0]',
          profile: unresolved,
        }),
      ]);
      expect(aspectIssues.some(issue => issue.code === 'structural-cardinality-min' && issue.path === 'Observation.category')).toBe(false);
    }, 120_000);
  });
});

describe("ucum-completeness-public", () => {
  const profileUrl = 'https://records.test/StructureDefinition/ucum-completeness';
  const originalSource = getProfileSource();
  const roots: string[] = [];
  const originalValidate = UcumCodeValidator.prototype.validate;
  const paths = ['Observation.code.coding[0].code', 'Observation.valueQuantity.code', 'Observation.referenceRange[0].low.code'];

  afterEach(async () => {
    vi.restoreAllMocks();
    setProfileSource(originalSource);
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  async function fixture() {
    const root = await mkdtemp(join(tmpdir(), 'records-ucum-public-')); roots.push(root);
    setProfileSource({ packageDirectories: [] });
    const validator = new RecordsValidator({ packageCachePath: root, bundledProfilesPath: null,
      terminologyPackageDirectories: [], autoDownload: false, prewarmProfileSource: false, enableCaching: false });
    await validator.waitForInitialization();
    const definition: StructureDefinition = {
      resourceType: 'StructureDefinition', url: profileUrl, name: 'UcumCompleteness', status: 'active',
      kind: 'resource', abstract: false, type: 'Observation', fhirVersion: '4.0.1',
      snapshot: { element: [
        { id: 'Observation', path: 'Observation', min: 0, max: '*' },
        { id: 'Observation.code', path: 'Observation.code', min: 0, max: '1', type: [{ code: 'CodeableConcept' }] },
        { id: 'Observation.value[x]', path: 'Observation.value[x]', min: 0, max: '1', type: [{ code: 'Quantity' }] },
      ] },
    };
    expect(validator.getSdLoader().registerExternalProfile(definition, 'R4')).toBe(true);
    const settings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
    for (const aspect of Object.values(settings.aspects)) aspect.enabled = false;
    settings.aspects.terminology.enabled = true;
    settings.terminologyServers = []; settings.advisorRules = [];
    settings.profileSources = { simplifier: false, packageRegistry: false };
    if (settings.packageDownload) settings.packageDownload.autoDownload = false;
    settings.terminologyResolution = { ...settings.terminologyResolution, strategy: 'local-only',
      serverDelegation: { expandValueSets: false, validateCodes: false, cacheResults: true, cacheTTLSeconds: 3600 } };
    await validator.configureTerminologyResolution(settings.terminologyResolution);
    return async (api: 'single' | 'multi', code: string,
      editions: { defaultVersion?: string; codingVersion?: string; quantityVersion?: string } = {}) => {
      settings.terminologyResolution = { ...settings.terminologyResolution,
        defaultCodeSystemVersions: editions.defaultVersion === undefined ? undefined
          : { 'http://unitsofmeasure.org': editions.defaultVersion } };
      await validator.configureTerminologyResolution(settings.terminologyResolution);
      const quantity = { system: 'http://unitsofmeasure.org', code };
      const coding = { ...quantity, ...(editions.codingVersion === undefined ? {} : { version: editions.codingVersion }) };
      const resource = { resourceType: 'Observation', code: { coding: [coding] },
        valueQuantity: { ...quantity, value: 1, ...(editions.quantityVersion === undefined ? {} : { version: editions.quantityVersion }) },
        referenceRange: [{ low: { ...quantity, value: 0 } }] };
      const original = JSON.stringify(resource);
      if (api === 'single') {
        const issues = await validator.validate(resource, profileUrl, 'R4', settings);
        expect(JSON.stringify(resource)).toBe(original);
        return { issues };
      }
      const result = await validator.validateAspects(resource, { aspects: ['terminology'], fhirVersion: 'R4',
        profileUrl, profileSources: ['explicit-run'], settings });
      expect(JSON.stringify(resource)).toBe(original);
      return { issues: result.aspects.flatMap(aspect => aspect.issues), isValid: result.isValid };
    };
  }

  function parserFault(mode: 'unavailable' | 'throws' | 'error-status' | 'malformed') {
    const fault = new UcumCodeValidator();
    if (mode === 'unavailable') Object.assign(fault, { initFailed: true });
    else Object.assign(fault, { ucumUtils: { validateUnitString: () => {
      if (mode === 'throws') throw new Error('Controlled UCUM parser failure');
      return mode === 'error-status' ? { status: 'error', msg: ['Controlled parser error'] } : null;
    } } });
    vi.spyOn(UcumCodeValidator.prototype, 'validate').mockImplementation(code => originalValidate.call(fault, code));
  }

  describe('public UCUM completeness', () => {
    for (const api of ['single', 'multi'] as const) {
      it(`${api} accepts 2.2 units in Coding and Quantity without rewriting inputs`, async () => {
        const validate = await fixture();
        for (const code of ['[NTU]', '[FNU]', '[NTU]/mL', '[FNU]{water sample}']) {
          const result = await validate(api, code, { defaultVersion: '2.2', codingVersion: '2.2' });
          expect(result.issues.filter(issue => ['terminology-code-invalid', 'terminology-ucum-unverified'].includes(issue.code ?? '')))
            .toEqual([]);
        }
      });

      it(`${api} keeps unsupported editions incomplete, honours explicit Coding.version, and resets defaults`, async () => {
        const validate = await fixture();
        const unsupported = await validate(api, 'mgDL', { defaultVersion: '2.1' });
        expect(unsupported.issues.filter(issue => issue.code === 'terminology-ucum-unverified').map(issue => issue.path).sort())
          .toEqual([...paths].sort());
        expect(unsupported.issues.some(issue => issue.code === 'terminology-code-invalid')).toBe(false);
        const mixed = await validate(api, '[NTU]', { defaultVersion: '2.2', codingVersion: '2.1' });
        expect(mixed.issues.filter(issue => issue.code === 'terminology-ucum-unverified').map(issue => issue.path))
          .toEqual([paths[0]]);
        expect(mixed.issues.some(issue => issue.code === 'terminology-code-invalid')).toBe(false);
        const explicit = await validate(api, '[NTU]', { defaultVersion: '2.1', codingVersion: '2.2' });
        expect(explicit.issues.filter(issue => issue.code === 'terminology-ucum-unverified').map(issue => issue.path).sort())
          .toEqual(paths.slice(1).sort());
        const reset = await validate(api, '[NTU]', { quantityVersion: '2.1' });
        expect(reset.issues.filter(issue => ['terminology-code-invalid', 'terminology-ucum-unverified'].includes(issue.code ?? '')))
          .toEqual([]);
      });

      it(`${api} accepts proved units and rejects invalid units at every path`, async () => {
        const validate = await fixture();
        expect((await validate(api, 'mg/dL')).issues.filter(issue => ['error', 'fatal'].includes(issue.severity))).toEqual([]);
        const invalid = (await validate(api, 'records-no-such-unit')).issues.filter(issue => issue.code === 'terminology-code-invalid');
        expect(invalid.map(issue => issue.path).sort()).toEqual([...paths].sort());
        expect(invalid.every(issue => issue.severity === 'error' && issue.details?.validationComplete !== false)).toBe(true);
      });

      it.each(['unavailable', 'throws'] as const)(`${api} preserves independently proved character errors with a %s parser`, async mode => {
        parserFault(mode);
        const validate = await fixture();
        const issues = (await validate(api, 'µg')).issues;
        const rejected = issues.filter(issue => issue.code === 'terminology-code-invalid');
        expect(rejected.map(issue => issue.path).sort()).toEqual([...paths].sort());
        expect(rejected.every(issue => issue.severity === 'error' && issue.details?.validationComplete !== false)).toBe(true);
        expect(issues.some(issue => issue.code === 'terminology-ucum-unverified')).toBe(false);
      });

      it.each(['unavailable', 'throws', 'error-status', 'malformed'] as const)(`${api} keeps %s parser evidence unknown and deduplicated`, async mode => {
        parserFault(mode);
        const validate = await fixture();
        for (let round = 0; round < 2; round++) {
          const result = await validate(api, 'mg/dL');
          const unchecked = result.issues.filter(issue => issue.code === 'terminology-ucum-unverified');
          expect(unchecked.map(issue => issue.path).sort()).toEqual([...paths].sort());
          expect(unchecked.every(issue => issue.details?.validationComplete === false && issue.details?.validationStatus === 'incomplete')).toBe(true);
          expect(result.issues.filter(issue => ['error', 'fatal'].includes(issue.severity))).toEqual([]);
          if (api === 'multi') expect(result.isValid).toBe(false);
          const published = fromOperationOutcome(toOperationOutcome(result.issues));
          expect(published.filter(issue => issue.code === 'terminology-ucum-unverified'))
            .toHaveLength(paths.length);
          expect(published.filter(issue => issue.code === 'terminology-ucum-unverified')
            .every(issue => issue.details?.validationComplete === false)).toBe(true);
        }
      });
    }

    it.each(['throws', 'error-status', 'malformed'] as const)('does not cache an unchecked %s answer as later validity or invalidity', mode => {
      const parser = vi.fn().mockImplementationOnce(() => {
        if (mode === 'throws') throw new Error('Temporary parser failure');
        return mode === 'error-status' ? { status: 'error' } : null;
      })
        .mockReturnValueOnce({ status: 'valid' }).mockReturnValue({ status: 'invalid', msg: ['Unknown unit'] });
      const validator = new UcumCodeValidator(); Object.assign(validator, { ucumUtils: { validateUnitString: parser } });
      expect(validator.validate('mg/dL')).toMatchObject({ validationComplete: false });
      expect(validator.validate('mg/dL')).toEqual({ valid: true });
      expect(validator.validate('records-no-such-unit')).toMatchObject({ valid: false });
      expect(parser).toHaveBeenCalledTimes(3);
    });
  });
});

describe("unm49-provider-public", () => {
  const system = 'http://unstats.un.org/unsd/methods/m49/m49.htm';
  const originalSource = getProfileSource();
  const roots: string[] = [];
  afterEach(async () => { vi.restoreAllMocks(); setProfileSource(originalSource); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
  function settings() {
    const result = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
    for (const aspect of Object.values(result.aspects)) aspect.enabled = false;
    result.aspects.terminology.enabled = true; result.advisorRules = []; result.terminologyServers = [];
    result.profileSources = { simplifier: false, packageRegistry: false };
    if (result.packageDownload) result.packageDownload.autoDownload = false;
    result.terminologyResolution = { ...result.terminologyResolution, strategy: 'local-only' };
    return result;
  }
  // The caller profiles are derived controls; the jurisdiction ValueSet bytes are genuine HL7 R4 metadata.
  function profile(type: string): StructureDefinition {
    return { resourceType: 'StructureDefinition', url: `http://hl7.org/fhir/StructureDefinition/${type}`, name: type, status: 'draft',
      kind: 'resource', abstract: false, type, fhirVersion: '4.0.1', snapshot: { element: [{ id: type, path: type, min: 0, max: '*' },
        ...(type === 'Observation' ? [{ id: 'Observation.code', path: 'Observation.code', min: 0, max: '1', type: [{ code: 'CodeableConcept' }],
          binding: { strength: 'required' as const, valueSet: jurisdiction.url } }] : [])] } };
  }
  function child(code: string, display: string, language?: string, version?: string) {
    return { resourceType: 'Observation', ...(language ? { language } : {}), code: { coding: [{ system, code, display, ...(version ? { version } : {}) }] },
      extension: [{ url: 'https://example.test/independent', valueCoding: { system: 'urn:ietf:rfc:3986', code: 'relative/path' } }] };
  }
  for (const api of ['single', 'multi'] as const) describe(`${api} actual UN-M49 provider public owners`, () => {
    it('own code/class/display P/N/U survives same-instance repetition and parent language', async () => {
      const root = await mkdtemp(join(tmpdir(), 'records-unm49-public-')); roots.push(root);
      setProfileSource({ findCanonicalResource: async () => null, hasCodeSystem: async () => false });
      const get = vi.spyOn(getTerminologyHttpTransport(), 'get').mockImplementation(async () => { throw new Error('Unexpected remote call'); });
      const instance = new RecordsValidator({ packageCachePath: join(root, 'cache'), bundledProfilesPath: null,
        terminologyPackageDirectories: [], autoDownload: false, prewarmProfileSource: false, enableCaching: false });
      await instance.waitForInitialization();
      for (const type of ['Observation', 'Bundle']) expect(instance.getSdLoader().registerExternalProfile(profile(type), 'R4')).toBe(true);
      expect(instance.registerTerminologyResource(jurisdiction, 'R4')).toBe(true);
      const binding = vi.spyOn(ValueSetValidator.prototype, 'validateBinding');
      const local = vi.spyOn(ValueSetValidator.prototype, 'validateCodeInLocalCodeSystemWithLanguage');
      const effectiveSettings = settings(); const beforeSettings = structuredClone(effectiveSettings);
      const body = { resourceType: 'Bundle', type: 'collection', language: 'de-DE', entry: [
        child('001', 'World'), child('004', 'Afghanistan (AFG)'), child('001', 'Incorrect', 'en'),
        child('001', 'World', 'fr'), child('999', 'Unknown'), child('001', 'World', undefined, '4.0.1'),
      ].map(resource => ({ resource })) };
      const before = structuredClone(body);
      for (let round = 0; round < 2; round++) {
        binding.mockClear(); local.mockClear();
        const url = 'http://hl7.org/fhir/StructureDefinition/Bundle';
        const issues = api === 'single' ? await instance.validate(body, url, 'R4', effectiveSettings)
          : (await instance.validateAspects(body, { aspects: ['terminology'], settings: effectiveSettings, fhirVersion: 'R4', profileUrl: url })).aspects.flatMap(aspect => aspect.issues);
        const own = (index: number) => issues.filter(issue => issue.details?.system === system && issue.path?.startsWith(`Bundle.entry[${index}]`));
        expect(own(0)).toEqual([]);
        expect(own(1).some(issue => issue.severity === 'error' && issue.details?.valueSet === jurisdiction.url)).toBe(true);
        expect(own(1).some(issue => issue.code.includes('unverified'))).toBe(false);
        expect(own(2).some(issue => issue.code === 'terminology-display-mismatch' || issue.details?.reason === 'display-mismatch')).toBe(true);
        expect(own(3).some(issue => issue.code === 'terminology-display-unverified' && issue.details?.displayLanguage === 'fr')).toBe(true);
        expect(own(3).some(issue => issue.code === 'terminology-binding-unverified')).toBe(false);
        for (const index of [4, 5]) {
          expect(own(index).some(issue => issue.code === 'terminology-binding-unverified')).toBe(true);
          expect(own(index).some(issue => issue.severity === 'error')).toBe(false);
        }
        for (let index = 0; index < 6; index++) expect(issues.some(issue => issue.code === 'terminology-code-invalid'
          && issue.details?.system === 'urn:ietf:rfc:3986' && issue.path?.startsWith(`Bundle.entry[${index}]`))).toBe(true);
        expect(binding.mock.calls.some(call => call[3]?.displayLanguage === 'fr')).toBe(true);
        expect(binding.mock.calls.some(call => call[3]?.displayLanguage === 'de-DE')).toBe(false);
        expect(local.mock.calls.some(call => call[5] === 'de-DE')).toBe(false);
        expect(body).toEqual(before); expect(effectiveSettings).toEqual(beforeSettings);
      }
      expect(get).not.toHaveBeenCalled();
    }, 20_000);
  });
});
