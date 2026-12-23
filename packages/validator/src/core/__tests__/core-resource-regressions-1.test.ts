import { DEFAULT_ENGINE_VALIDATION_SETTINGS_R4 as DEFAULT_VALIDATION_SETTINGS_R4, type ValidationIssue, type EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { NARRATIVE_EXPRESSION, narrativeDetails, PATIENT_PROFILE, patientWithoutNarrative } from './patient-narrative-fixtures.js';
import { createIsolatedConstraintStore, expectIsolatedConstraintProfilesLoaded, narrativePublicationDefinitions, removeIsolatedConstraintStore } from './portable-core-constraint-profiles.js';
import { getCompiledProfilePlan } from '../compiled-profile-plan.js';
import { ProfileExecutor } from '../executors/profile-executor.js';
import { StructuralExecutor } from '../executors/structural-executor';
import { attachAppliedProfile } from '../multi-aspect-aspect-execution';
import type { MultiAspectDeps } from '../multi-aspect-bundle-entry-validation';
import { createProfileConformanceCheck, createProfileConformanceCycleTracker, profileConformanceCycleKey, projectSemanticAspectResult, resolveSemanticAspectPlan, runWithProfileConformanceCycle } from '../multi-aspect-profile-conformance';
import { collectExtensionTargetHits, targetProfileResolver, validateReferenceTargetProfileConformance } from '../multi-aspect-target-profile-conformance';
import { detailedResultToOperationOutcome, fromOperationOutcome, issueToOperationOutcomeIssue, mapToHl7IssueType, normalizeToHl7Severity, toOperationOutcome, type FhirOperationOutcome } from '../operation-outcome-converter.js';
import { copyPreparedProfileDefinition, PreparedProfileDefinitions, prepareFileProfileDefinition, sealPreparedProfileDefinition } from '../prepared-profile-definitions.js';
import { SnapshotGenerator } from '../snapshot-generator.js';
import { StructureDefinitionLoader } from '../structure-definition-loader.js';
import type { ElementDefinition, StructureDefinition } from '../structure-definition-types.js';
import { getValueAtPath, type ValidateOneFn } from '../validation-utils';
import { RecordsValidator, validateStructureProfile } from '../validator-engine';
import { clearCanonicalPinCaches, lookupProfilePackageProvenance } from '../../package/canonical-pin-context.js';
import { setProfileSource } from '../../persistence/profile-source.js';
import { ConstraintValidator } from '../../validators/constraint-validator';
import type { ExtensionValidator } from '../../validators/extension-validator';
import type { ProfileConformanceCheck } from '../../validators/fhirpath-as-operator-rewrite';
import { ReferenceTargetValidator } from '../../validators/reference-target-validator';

describe("abstract-profile-conformance", () => {
  const definition = (type: string, publication?: unknown): StructureDefinition => ({
    resourceType: 'StructureDefinition', url: 'https://example.test/StructureDefinition/' + type,
    name: 'SyntheticAbstract', status: 'active', kind: 'resource', abstract: true, type,
    ...(publication === undefined ? {} : { fhirVersion: publication }),
    snapshot: { element: [{ id: type, path: type }] },
  });
  const complete = (hardError = false) => vi.fn<ValidateOneFn>(async () => ({
    isValid: !hardError,
    aspects: [{ aspect: 'profile', validationTime: 0, isValid: !hardError,
      issues: hardError ? [{ id: 'synthetic-hard', aspect: 'profile', severity: 'error',
        code: 'synthetic-independent-error', message: 'Synthetic hard finding', timestamp: new Date() }] : [] }],
  }));
  const loader = (profile: StructureDefinition) =>
    ({ loadProfile: vi.fn(async () => profile) }) as unknown as MultiAspectDeps['sdLoader'];

  describe('abstract resource profile applicability by request family', () => {
    it.each([
      ['R4', 'Resource', 'Patient'], ['R4', 'DomainResource', 'Patient'], ['R4', 'Resource', 'Bundle'],
      ['R5', 'DomainResource', 'Patient'], ['R5', 'DomainResource', 'ActorDefinition'],
    ] as const)('evaluates %s %s against known subtype %s', async (fhirVersion, type, resourceType) => {
      const profile = definition(type);
      const validateOne = complete();
      const check = createProfileConformanceCheck({ sdLoader: loader(profile), validateOne, fhirVersion, recursionDepth: 0 })!;
      const resource = { resourceType };
      await expect(check(resource, profile.url)).resolves.toBe(true);
      expect(validateOne).toHaveBeenCalledWith(resource, profile.url, fhirVersion, 1, undefined, false, undefined, true);
    });

    it.each([
      ['R4', 'DomainResource', 'Bundle'], ['R5', 'DomainResource', 'Bundle'], ['R4', 'Resource', 'Identifier'],
    ] as const)('keeps %s %s foreign type %s inapplicable', async (fhirVersion, type, resourceType) => {
      const profile = definition(type);
      const validateOne = complete();
      const onIncomplete = vi.fn();
      const check = createProfileConformanceCheck({ sdLoader: loader(profile), validateOne, fhirVersion, recursionDepth: 0, onIncomplete })!;
      await expect(check({ resourceType }, profile.url)).resolves.toBe('not-applicable');
      expect(validateOne).not.toHaveBeenCalled();
      expect(onIncomplete).not.toHaveBeenCalled();
    });

    it.each([
      ['R6', 'Patient', undefined], ['R4', 'ActorDefinition', undefined], ['R4', 'SyntheticUnknown', undefined],
      ['R4', 'Patient', '5.0.0'], ['R4', 'Patient', ['4.0.1']],
    ] as const)('keeps unsupported hierarchy %s/%s/%j incomplete without evaluating', async (fhirVersion, resourceType, publication) => {
      const profile = definition('DomainResource', publication);
      const load = loader(profile);
      const validateOne = complete();
      const onIncomplete = vi.fn();
      const check = createProfileConformanceCheck({ sdLoader: load, validateOne, fhirVersion, recursionDepth: 0, onIncomplete })!;
      const resource = { resourceType };
      await expect(check(resource, profile.url)).resolves.toBeUndefined();
      await expect(check(resource, profile.url)).resolves.toBeUndefined();
      expect(validateOne).not.toHaveBeenCalled();
      expect(load.loadProfile).toHaveBeenCalledTimes(2);
      expect(onIncomplete).toHaveBeenCalledTimes(2);
      expect(onIncomplete).toHaveBeenLastCalledWith(expect.objectContaining({
        code: 'profile-conformance-incomplete', severity: 'info',
        details: { validationComplete: false, profile: profile.url, causes: ['profile-type-applicability-unverified'] },
      }));
    });

    it('retains a genuinely evaluated hard failure while rechecking its dependencies', async () => {
      const profile = definition('DomainResource', '4.0.1');
      const validateOne = complete(true);
      const check = createProfileConformanceCheck({ sdLoader: loader(profile), validateOne, fhirVersion: 'R4', recursionDepth: 0 })!;
      const resource = { resourceType: 'Patient' };
      await expect(check(resource, profile.url)).resolves.toBe(false);
      await expect(check(resource, profile.url)).resolves.toBe(false);
      expect(validateOne).toHaveBeenCalledTimes(2);
    });

    it('rechecks unsupported publication and a later evaluated result', async () => {
      const profile = definition('DomainResource', '5.0.0');
      const load = loader(profile);
      const validateOne = complete();
      const onIncomplete = vi.fn();
      const check = createProfileConformanceCheck({ sdLoader: load, validateOne, fhirVersion: 'R4', recursionDepth: 0, onIncomplete })!;
      const resource = { resourceType: 'Patient' };
      await expect(check(resource, profile.url)).resolves.toBeUndefined();
      profile.fhirVersion = '4.0.1';
      await expect(check(resource, profile.url)).resolves.toBe(true);
      await expect(check(resource, profile.url)).resolves.toBe(true);
      expect(load.loadProfile).toHaveBeenCalledTimes(3);
      expect(validateOne).toHaveBeenCalledTimes(2);
      expect(onIncomplete).toHaveBeenCalledTimes(1);
    });
  });

  function inheritedRules() {
    const profile = definition('DomainResource', '4.0.1');
    profile.snapshot!.element.push(
      { id: 'DomainResource.text', path: 'DomainResource.text', type: [{ code: 'Narrative' }],
        constraint: [{ key: 'synthetic-narrative-kind', severity: 'error', human: 'Synthetic narrative kind',
          expression: "status = 'additional'", source: profile.url }] },
      { id: 'DomainResource.text.status', path: 'DomainResource.text.status', type: [{ code: 'code' }], fixedCode: 'additional' },
    );
    return profile;
  }
  async function actualExecutor(profile: StructureDefinition) {
    const directory = await mkdtemp(join(tmpdir(), 'abstract-profile-unit-'));
    const validator = new RecordsValidator({ packageCachePath: directory, bundledProfilesPath: null,
      terminologyPackageDirectories: [], autoDownload: false, prewarmProfileSource: false });
    try {
      await validator.waitForInitialization();
      const components = Reflect.get(validator, 'components') as {
        extensionValidator: ExtensionValidator; profileExecutor: ProfileExecutor;
      };
      const selected = vi.spyOn(components.extensionValidator, 'validateExtensions');
      const resource = { resourceType: 'Patient', text: { status: 'generated', div: '<div xmlns="http://www.w3.org/1999/xhtml">Synthetic</div>' } };
      const issues = await components.profileExecutor.validate({ resource, resourceType: 'Patient', profileUrl: profile.url,
        fhirVersion: 'R4', structureDef: profile, strictMode: false, getValueAtPath });
      return { issues, selected };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  describe('inherited profile element rules on a concrete instance', () => {
    it('actually evaluates an ordinary child constraint at the concrete path', async () => {
      const profile = inheritedRules();
      const original = structuredClone(profile);
      const { issues } = await actualExecutor(profile);
      expect(issues).toContainEqual(expect.objectContaining({ severity: 'error',
        code: 'constraint-violation-synthetic-narrative-kind', path: 'Patient.text' }));
      expect(profile).toEqual(original);
    });

    it('actually checks a fixed child value instead of reading a fictitious abstract root property', async () => {
      const profile = inheritedRules();
      const original = structuredClone(profile);
      const { issues } = await actualExecutor(profile);
      expect(issues).toContainEqual(expect.objectContaining({ severity: 'error',
        code: 'profile-fixed-value-mismatch', path: 'Patient.text.status' }));
      expect(profile).toEqual(original);
    });

    it('keeps source identity and every rule while mapping local element addresses in a private view', async () => {
      const profile = inheritedRules();
      profile.snapshot!.element.push({ id: 'DomainResource.extension:synthetic', path: 'DomainResource.extension',
        contentReference: '#DomainResource.text' });
      profile.differential = { element: [{ id: 'DomainResource.text', path: 'DomainResource.text',
        contentReference: 'https://example.test/StructureDefinition/Foreign#DomainResource.text' }] };
      const original = structuredClone(profile);
      const { selected } = await actualExecutor(profile);
      const view = selected.mock.calls[0][1];
      expect(view).not.toBe(profile);
      expect({ url: view.url, type: view.type, fhirVersion: view.fhirVersion }).toEqual({
        url: profile.url, type: profile.type, fhirVersion: profile.fhirVersion,
      });
      expect(view.snapshot?.element.map(element => element.path)).toEqual(['Patient', 'Patient.text', 'Patient.text.status', 'Patient.extension']);
      expect(view.snapshot?.element[1].constraint).toEqual(profile.snapshot?.element[1].constraint);
      expect(view.snapshot?.element[2].fixedCode).toBe('additional');
      expect(view.snapshot?.element[3]).toEqual({ id: 'Patient.extension:synthetic', path: 'Patient.extension', contentReference: '#Patient.text' });
      expect(view.differential?.element[0]).toEqual({ id: 'Patient.text', path: 'Patient.text',
        contentReference: 'https://example.test/StructureDefinition/Foreign#DomainResource.text' });
      expect(profile).toEqual(original);
    });
  });


  describe('abstract instance marker admission before equality and inheritance', () => {
    it.each([
      ['R4', 'Resource', 'Resource'], ['R5', 'Resource', 'Resource'],
      ['R4', 'DomainResource', 'DomainResource'], ['R5', 'DomainResource', 'DomainResource'],
      ['R4', 'Resource', 'DomainResource'], ['R5', 'Resource', 'DomainResource'],
      ['R5', 'Resource', 'CanonicalResource'], ['R5', 'DomainResource', 'CanonicalResource'],
      ['R5', 'Resource', 'MetadataResource'], ['R5', 'DomainResource', 'MetadataResource'],
    ] as const)('does not route %s %s instance marker into %s evaluation', async (fhirVersion, type, resourceType) => {
      const profile = definition(type);
      const validateOne = vi.fn<ValidateOneFn>(async () => { throw new Error('Forbidden abstract instance evaluation'); });
      const onIncomplete = vi.fn();
      const load = loader(profile);
      const check = createProfileConformanceCheck({ sdLoader: load, validateOne, fhirVersion, recursionDepth: 0, onIncomplete })!;
      const resource = { resourceType };
      const expected = resourceType === 'Resource' || resourceType === 'DomainResource' ? 'not-applicable' : undefined;
      await expect(check(resource, profile.url)).resolves.toBe(expected);
      await expect(check(resource, profile.url)).resolves.toBe(expected);
      expect(validateOne).not.toHaveBeenCalled();
      expect(load.loadProfile).toHaveBeenCalledTimes(2);
      if (expected === undefined) {
        expect(onIncomplete).toHaveBeenCalledTimes(2);
        expect(onIncomplete).toHaveBeenLastCalledWith(expect.objectContaining({
          code: 'profile-conformance-incomplete', severity: 'info',
          details: { validationComplete: false, profile: profile.url, causes: ['profile-type-applicability-unverified'] },
        }));
      } else expect(onIncomplete).not.toHaveBeenCalled();
    });
  });
});

describe("applied-profile-context", () => {
  const issue: ValidationIssue = { aspect: 'metadata', severity: 'information', code: 'missing-meta', path: 'meta', message: 'Resource should have a meta field' };

  describe('applied profile attribution', () => {
    it('records a fallback as validation context without changing the rule category', () => {
      const result = attachAppliedProfile(issue, 'https://example.test/Patient');
      expect(result.aspect).toBe('metadata');
      expect(result.profile).toBe('https://example.test/Patient');
      expect(result.details?.profileAttribution).toBe('validation-context');
      expect(issue.profile).toBeUndefined();
    });
    it('preserves an explicit rule profile', () => {
      const attributed = { ...issue, profile: 'https://example.test/RuleSource' };
      expect(attachAppliedProfile(attributed, 'https://example.test/Patient')).toBe(attributed);
    });
  });
});

describe("compiled-profile-plan", () => {
  function makeObservationProfile(): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url: 'https://example.test/StructureDefinition/test-observation',
      version: '1.0.0',
      name: 'TestObservation',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Observation',
      snapshot: {
        element: [
          { id: 'Observation', path: 'Observation', min: 0, max: '*' },
          { id: 'Observation.active', path: 'Observation.active', min: 0, max: '1', type: [{ code: 'boolean' }] },
          { id: 'Observation.status', path: 'Observation.status', min: 1, max: '1', fixedCode: 'final', type: [{ code: 'code' }] },
          {
            id: 'Observation.code',
            path: 'Observation.code',
            min: 1,
            max: '1',
            type: [{ code: 'CodeableConcept' }],
            binding: { strength: 'required', valueSet: 'http://hl7.org/fhir/ValueSet/observation-codes' },
          },
          {
            id: 'Observation.subject',
            path: 'Observation.subject',
            min: 0,
            max: '1',
            type: [{ code: 'Reference', targetProfile: ['http://hl7.org/fhir/StructureDefinition/Patient'] }],
          },
          {
            id: 'Observation.note',
            path: 'Observation.note',
            min: 0,
            max: '0',
            type: [{ code: 'Annotation' }],
          },
          {
            id: 'Observation.identifier',
            path: 'Observation.identifier',
            min: 0,
            max: '*',
            slicing: { rules: 'open', discriminator: [{ type: 'value', path: 'system' }] },
          },
          { id: 'Observation.identifier:mrn', path: 'Observation.identifier', sliceName: 'mrn', min: 1, max: '1' },
          { id: 'Observation.identifier:mrn.system', path: 'Observation.identifier.system', min: 1, max: '1', fixedUri: 'urn:mrn' },
          { id: 'Observation.identifier:mrnExtra', path: 'Observation.identifier', sliceName: 'mrnExtra', min: 0, max: '1' },
          { id: 'Observation.identifier:mrnExtra.system', path: 'Observation.identifier.system', fixedUri: 'urn:mrn-extra' },
          {
            id: 'Observation.value[x]',
            path: 'Observation.value[x]',
            min: 0,
            max: '1',
            type: [{ code: 'Quantity' }, { code: 'CodeableConcept' }, { code: 'string' }],
          },
          {
            id: 'Observation.component',
            path: 'Observation.component',
            min: 0,
            max: '*',
            constraint: [{ key: 'obs-c1', severity: 'error', human: 'component rule', expression: 'code.exists()' }],
          },
          {
            id: 'Observation.component.code',
            path: 'Observation.component.code',
            min: 1,
            max: '1',
            patternCodeableConcept: { coding: [{ system: 'http://loinc.org' }] },
          },
          {
            id: 'Observation.component.value[x]',
            path: 'Observation.component.value[x]',
            min: 0,
            max: '1',
            type: [{ code: 'Quantity' }],
          },
          {
            id: 'Observation.extension',
            path: 'Observation.extension',
            min: 0,
            max: '*',
            slicing: { rules: 'open', discriminator: [{ type: 'value', path: 'url' }] },
          },
          { id: 'Observation.extension:extA', path: 'Observation.extension', sliceName: 'extA' },
          { id: 'Observation.extension:extA.value[x]', path: 'Observation.extension.value[x]' },
        ],
      },
    };
  }

  function makeLargeProfile(elementCount: number): StructureDefinition {
    const elements: ElementDefinition[] = [
      { id: 'Patient', path: 'Patient', min: 0, max: '*' },
      {
        id: 'Patient.identifier',
        path: 'Patient.identifier',
        min: 1,
        max: '*',
        slicing: { rules: 'open', discriminator: [{ type: 'value', path: 'system' }] },
      },
      { id: 'Patient.deceased[x]', path: 'Patient.deceased[x]', min: 0, max: '1', type: [{ code: 'boolean' }, { code: 'dateTime' }] },
    ];
    for (let i = 0; i < 20; i++) {
      elements.push(
        { id: `Patient.identifier:s${i}`, path: 'Patient.identifier', sliceName: `s${i}`, min: 0, max: '1' },
        { id: `Patient.identifier:s${i}.system`, path: 'Patient.identifier.system', fixedUri: `urn:id:${i}` },
      );
    }
    while (elements.length < elementCount) {
      const idx = elements.length;
      elements.push({
        id: `Patient.field${idx}`,
        path: `Patient.field${idx}`,
        min: 0,
        max: '1',
        type: [{ code: 'string' }],
      });
    }
    return {
      resourceType: 'StructureDefinition',
      url: 'https://example.test/StructureDefinition/large-patient',
      version: '1.0.0',
      name: 'LargePatient',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      snapshot: { element: elements },
    };
  }

  describe('CompiledProfilePlan', () => {
    it('indexes elementsByPath, elementsListByPath, elementsById, and directChildrenByParent in O(1)', () => {
      const sd = makeObservationProfile();
      const plan = getCompiledProfilePlan(sd);

      expect(plan.hasSnapshot).toBe(true);
      expect(plan.hasContentReferences).toBe(false);
      expect(plan.elementsByPath.get('Observation.identifier')?.id).toBe('Observation.identifier');
      expect(plan.elementsListByPath.get('Observation.identifier')?.map(el => el.id)).toEqual([
        'Observation.identifier',
        'Observation.identifier:mrn',
        'Observation.identifier:mrnExtra',
      ]);
      expect(plan.elementsById.get('Observation.identifier:mrn.system')?.fixedUri).toBe('urn:mrn');

      const rootChildPaths = plan.directChildrenByParent.get('Observation')?.map(el => el.path);
      expect(rootChildPaths).toEqual([
        'Observation.active',
        'Observation.status',
        'Observation.code',
        'Observation.subject',
        'Observation.note',
        'Observation.identifier',
        'Observation.value[x]',
        'Observation.component',
        'Observation.extension',
      ]);
      expect(plan.directChildrenByParent.get('Observation.component')?.map(el => el.path)).toEqual([
        'Observation.component.code',
        'Observation.component.value[x]',
      ]);
    });

    it('indexes concrete choice [x] properties per parent path and falls back for open choices', () => {
      const sd = makeObservationProfile();
      const plan = getCompiledProfilePlan(sd);

      const obsChoices = plan.choicePropertyMap.get('Observation');
      expect(obsChoices?.get('valueQuantity')?.path).toBe('Observation.value[x]');
      expect(obsChoices?.get('valueCodeableConcept')?.path).toBe('Observation.value[x]');
      expect(obsChoices?.get('valueString')?.path).toBe('Observation.value[x]');
      expect(obsChoices?.get('valueBoolean')).toBeUndefined();

      const compChoices = plan.choicePropertyMap.get('Observation.component');
      expect(compChoices?.get('valueQuantity')?.path).toBe('Observation.component.value[x]');
      expect(compChoices?.get('valueString')).toBeUndefined();

      const openChoiceSd: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'https://example.test/StructureDefinition/open-ext',
        name: 'OpenExt',
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        type: 'Extension',
        snapshot: {
          element: [
            { id: 'Extension', path: 'Extension' },
            { id: 'Extension.value[x]', path: 'Extension.value[x]' },
          ],
        },
      };
      const openPlan = getCompiledProfilePlan(openChoiceSd);
      expect(openPlan.choicePropertyMap.get('Extension')?.get('valueQuantity')?.path).toBe('Extension.value[x]');
      expect(openPlan.choicePropertyMap.get('Extension')?.get('valueString')?.path).toBe('Extension.value[x]');
    });

    it('pre-groups slices, slicing roots, slice descendants, ancestors, and constrained paths', () => {
      const sd = makeObservationProfile();
      const plan = getCompiledProfilePlan(sd);

      expect(plan.slicesByPath.get('Observation.identifier')?.map(el => el.sliceName)).toEqual(['mrn', 'mrnExtra']);
      expect(plan.slicingRoots.get('Observation.identifier')?.id).toBe('Observation.identifier');
      expect(plan.slicingRoots.get('Observation.extension')?.id).toBe('Observation.extension');
      expect(plan.slicingElements.map(el => el.path)).toEqual(['Observation.identifier', 'Observation.extension']);

      // Sibling prefix isolation (`:mrn.` must not return `:mrnExtra.system`)
      expect(plan.getSliceDescendants('Observation.identifier:mrn.').map(el => el.id)).toEqual([
        'Observation.identifier:mrn.system',
      ]);
      expect(plan.getAncestorsById('Observation.identifier:mrn.system').map(el => el.id)).toEqual([
        'Observation',
        'Observation.identifier:mrn',
      ]);

      expect(plan.constrainedPaths.has('Observation.status')).toBe(true); // min + fixed
      expect(plan.constrainedPaths.has('Observation.code')).toBe(true); // min + binding
      expect(plan.constrainedPaths.has('Observation.subject')).toBe(true); // targetProfile
      expect(plan.constrainedPaths.has('Observation.note')).toBe(true); // max: '0'
      expect(plan.constrainedPaths.has('Observation.component')).toBe(true); // constraint
      expect(plan.constrainedPaths.has('Observation.component.code')).toBe(true); // pattern
      expect(plan.constrainedPaths.has('Observation.component.value[x]')).toBe(true); // narrowed single-type choice
      expect(plan.constrainedPaths.has('Observation.active')).toBe(false); // unconstrained optional boolean
    });

    it('reuses the exact WeakMap-cached plan across repeated lookups and PreparedProfileDefinitions', () => {
      const sd = makeObservationProfile();
      const first = getCompiledProfilePlan(sd);
      const second = getCompiledProfilePlan(sd);
      expect(second).toBe(first);

      const definitions = new PreparedProfileDefinitions();
      const prepared = definitions.prepare(sd);
      const preparedPlan = definitions.getPlan(prepared);
      expect(preparedPlan.isFrozen).toBe(true);
      expect(getCompiledProfilePlan(prepared)).toBe(preparedPlan);
      expect(definitions.prepare(sd)).toBe(prepared);

      const plainSd: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'https://example.test/StructureDefinition/plain-patient',
        version: '1',
        name: 'PlainPatient',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        snapshot: {
          element: [
            { id: 'Patient', path: 'Patient', min: 0, max: '*' },
            { id: 'Patient.active', path: 'Patient.active', min: 0, max: '1', type: [{ code: 'boolean' }] },
          ],
        },
      };
      const template = prepareFileProfileDefinition(plainSd);
      const templatePlan = getCompiledProfilePlan(template);
      const copy = copyPreparedProfileDefinition(template);
      expect(getCompiledProfilePlan(copy)).toBe(templatePlan);
      const sealed = sealPreparedProfileDefinition(copy);
      expect(getCompiledProfilePlan(sealed)).toBe(templatePlan);
    });

    it('handles differential-only definitions and mutable in-place updates safely', () => {
      const diffSd: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'https://example.test/StructureDefinition/diff-only',
        name: 'DiffOnly',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        differential: {
          element: [
            { id: 'Patient.identifier:mrn', path: 'Patient.identifier', sliceName: 'mrn', min: 1 },
          ],
        },
      };
      const diffPlan = getCompiledProfilePlan(diffSd);
      expect(diffPlan.hasSnapshot).toBe(false);
      expect(diffPlan.slicesByPath.get('Patient.identifier')?.length).toBe(1);

      const mutableSd = makeObservationProfile();
      const initialPlan = getCompiledProfilePlan(mutableSd);
      mutableSd.snapshot!.element.push({ id: 'Observation.issued', path: 'Observation.issued', min: 1, max: '1' });
      const afterPush = getCompiledProfilePlan(mutableSd);
      expect(afterPush).not.toBe(initialPlan);
      expect(afterPush.elementsByPath.get('Observation.issued')?.min).toBe(1);

      mutableSd.snapshot!.element[8].id = 'Observation.identifier:mrnExtra.value';
      const afterIdEdit = getCompiledProfilePlan(mutableSd, { verifyMutable: true });
      expect(afterIdEdit).not.toBe(afterPush);
      expect(afterIdEdit.elementsById.get('Observation.identifier:mrnExtra.value')).toBeDefined();
    });

    it('serves cached repeat lookups on a 1000-element frozen profile near-instantly', () => {
      const definitions = new PreparedProfileDefinitions();
      const largePrepared = definitions.prepare(makeLargeProfile(1000));
      const initialPlan = getCompiledProfilePlan(largePrepared);

      const iterations = 10_000;
      const startMs = performance.now();
      let hits = 0;
      for (let i = 0; i < iterations; i++) {
        const plan = getCompiledProfilePlan(largePrepared);
        if (
          plan === initialPlan
          && plan.elementsByPath.get('Patient.field950')?.path === 'Patient.field950'
          && plan.choicePropertyMap.get('Patient')?.get('deceasedDateTime')?.path === 'Patient.deceased[x]'
          && plan.slicesByPath.get('Patient.identifier')?.length === 20
          && plan.slicingRoots.has('Patient.identifier')
          && plan.constrainedPaths.has('Patient.identifier')
        ) {
          hits++;
        }
      }
      const elapsedMs = performance.now() - startMs;

      expect(hits).toBe(iterations);
      expect(elapsedMs).toBeLessThan(100);
    });
  });
});

describe("constraint-validation", () => {
  // Helper to find a constraint violation by key
  const findConstraintIssue = (issues: any[], constraintKey: string) =>
    issues.find(i => (i.ruleId === constraintKey || i.details?.constraintKey === constraintKey) &&
      (i.code === constraintKey || i.code === 'profile-constraint-violation' || i.code === 'profile-constraint-warning' || i.code?.includes('constraint')));

  // Minimal inline element definitions with core FHIR DomainResource constraints
  const PATIENT_ELEMENTS_WITH_CONSTRAINTS = [
    {
      id: 'Patient',
      path: 'Patient',
      constraint: [
        { key: 'dom-2', severity: 'error' as const, human: 'If the resource is contained in another resource, it SHALL NOT contain nested Resources', expression: 'contained.contained.empty()' },
        { key: 'dom-3', severity: 'error' as const, human: 'If the resource is contained in another resource, it SHALL be referred to from elsewhere in the resource', expression: "contained.where((('#'+id in (%resource.descendants().reference | %resource.descendants().as(canonical) | %resource.descendants().as(uri) | %resource.descendants().as(url))) or descendants().where(reference = '#').exists() or descendants().where(as(canonical) = '#').exists() or descendants().where(as(uri) = '#').exists() or descendants().where(as(url) = '#').exists()).not()).trace('unmatched', id).empty()" },
        { key: 'dom-4', severity: 'error' as const, human: 'If a resource is contained in another resource, it SHALL NOT have a meta.versionId or a meta.lastUpdated', expression: 'contained.meta.versionId.empty() and contained.meta.lastUpdated.empty()' },
        { key: 'dom-5', severity: 'error' as const, human: 'If a resource is contained in another resource, it SHALL NOT have a security label', expression: 'contained.meta.security.empty()' },
        { key: 'dom-6', severity: 'warning' as const, human: 'A resource should have narrative for robust management', expression: "text.`div`.exists()" },
      ]
    }
  ];

  describe('Constraint Validation', () => {
    let constraintValidator: ConstraintValidator;

    beforeAll(() => {
      constraintValidator = new ConstraintValidator();
    });

    describe('Core FHIR Constraints (dom-2 through dom-6)', () => {
      it('should evaluate dom-2: contained.contained.empty()', async () => {
        const resourceWithNestedContained = {
          resourceType: 'Patient',
          id: 'test-patient',
          contained: [{
            resourceType: 'Organization',
            id: 'org1',
            contained: [{
              resourceType: 'Practitioner',
              id: 'prac1'
            }]
          }]
        };

        const issues = await constraintValidator.validate(
          resourceWithNestedContained,
          PATIENT_ELEMENTS_WITH_CONSTRAINTS,
          'http://hl7.org/fhir/StructureDefinition/Patient'
        );

        const dom2Violation = findConstraintIssue(issues, 'dom-2');
        expect(dom2Violation).toBeDefined();
        expect(dom2Violation?.severity).toBe('error');
      }, 120000);

      it('should evaluate dom-3: contained references must be valid', async () => {
        const resourceWithUnreferencedContained = {
          resourceType: 'Patient',
          id: 'test-patient',
          contained: [{
            resourceType: 'Organization',
            id: 'org1'
          }]
          // No reference to #org1 anywhere in the resource
        };

        const issues = await constraintValidator.validate(
          resourceWithUnreferencedContained,
          PATIENT_ELEMENTS_WITH_CONSTRAINTS,
          'http://hl7.org/fhir/StructureDefinition/Patient'
        );

        const dom3Violation = findConstraintIssue(issues, 'dom-3');
        expect(dom3Violation).toBeDefined();
        expect(['error', 'warning']).toContain(dom3Violation?.severity);
      }, 120000);

      it('should pass dom-3 when contained resources are referenced locally', async () => {
        const resourceWithReferencedContained = {
          resourceType: 'Patient',
          id: 'test-patient',
          contained: [{
            resourceType: 'Organization',
            id: 'org1'
          }],
          managingOrganization: {
            reference: '#org1'
          }
        };

        const issues = await constraintValidator.validate(
          resourceWithReferencedContained,
          PATIENT_ELEMENTS_WITH_CONSTRAINTS,
          'http://hl7.org/fhir/StructureDefinition/Patient'
        );

        expect(findConstraintIssue(issues, 'dom-3')).toBeUndefined();
        expect(issues.find(issue => issue.code === 'profile-constraint-evaluation-error')).toBeUndefined();
      }, 120000);

      it('should pass dom-3 when a contained resource refers to its container', async () => {
        const resourceWithContainerReference = {
          resourceType: 'Patient',
          id: 'test-patient',
          contained: [{
            resourceType: 'Provenance',
            id: 'provenance',
            target: [{ reference: '#' }],
          }],
        };

        const issues = await constraintValidator.validate(
          resourceWithContainerReference,
          PATIENT_ELEMENTS_WITH_CONSTRAINTS,
          'http://hl7.org/fhir/StructureDefinition/Patient',
        );

        expect(findConstraintIssue(issues, 'dom-3')).toBeUndefined();
      }, 120000);

      it('should evaluate dom-4: contained resources should not have meta.versionId', async () => {
        const resourceWithContainedVersionId = {
          resourceType: 'Patient',
          id: 'test-patient',
          contained: [{
            resourceType: 'Organization',
            id: 'org1',
            meta: { versionId: '1' }
          }]
        };

        const issues = await constraintValidator.validate(
          resourceWithContainedVersionId,
          PATIENT_ELEMENTS_WITH_CONSTRAINTS,
          'http://hl7.org/fhir/StructureDefinition/Patient'
        );

        const dom4Violation = findConstraintIssue(issues, 'dom-4');
        expect(dom4Violation).toBeDefined();
        expect(dom4Violation?.severity).toBe('error');
      }, 120000);

      it('should evaluate dom-5: contained resources should not have security labels', async () => {
        const resourceWithContainedSecurity = {
          resourceType: 'Patient',
          id: 'test-patient',
          contained: [{
            resourceType: 'Organization',
            id: 'org1',
            meta: {
              security: [{
                system: 'http://terminology.hl7.org/CodeSystem/v3-Confidentiality',
                code: 'R'
              }]
            }
          }]
        };

        const issues = await constraintValidator.validate(
          resourceWithContainedSecurity,
          PATIENT_ELEMENTS_WITH_CONSTRAINTS,
          'http://hl7.org/fhir/StructureDefinition/Patient'
        );

        const dom5Violation = findConstraintIssue(issues, 'dom-5');
        expect(dom5Violation).toBeDefined();
        expect(dom5Violation?.severity).toBe('error');
      }, 120000);

      it('should evaluate dom-6: resource should have narrative', async () => {
        const resourceWithoutNarrative = {
          resourceType: 'Patient',
          id: 'test-patient'
          // No text.div element
        };

        const issues = await constraintValidator.validate(
          resourceWithoutNarrative,
          PATIENT_ELEMENTS_WITH_CONSTRAINTS,
          'http://hl7.org/fhir/StructureDefinition/Patient'
        );

        const dom6Violation = findConstraintIssue(issues, 'dom-6');
        expect(dom6Violation).toBeDefined();
        // dom-6 is a warning but may be demoted to info in standard mode
        expect(['warning', 'info']).toContain(dom6Violation?.severity);
        expect(dom6Violation?.code).toBe('dom-6');
        expect(dom6Violation?.path).toBe('Patient.text');
      }, 120000);
    });

    describe('Profile-Specific Constraints', () => {
      it('should evaluate pat-de-1: gender extension validation', async () => {
        const miiElements = [
          {
            id: 'Patient',
            path: 'Patient',
            constraint: [
              {
                key: 'pat-de-1',
                severity: 'error' as const,
                human: 'Falls die Geschlechtsangabe other ist, muss eine Differenzierung vorliegen',
                expression: "gender.exists() implies (_gender.extension('http://fhir.de/StructureDefinition/gender-amtlich-de').exists().not() or gender = 'other')"
              }
            ]
          }
        ];

        // Patient with gender extension but gender != 'other' (violates pat-de-1)
        const resourceWithInvalidGenderExtension = {
          resourceType: 'Patient',
          id: 'test-patient',
          gender: 'male',
          _gender: {
            extension: [{
              url: 'http://fhir.de/StructureDefinition/gender-amtlich-de',
              valueCoding: {
                system: 'http://fhir.de/CodeSystem/gender-amtlich-de',
                code: 'D'
              }
            }]
          }
        };

        const issues = await constraintValidator.validate(
          resourceWithInvalidGenderExtension,
          miiElements,
          'https://www.medizininformatik-initiative.de/fhir/core/modul-person/StructureDefinition/Patient'
        );

        const patDe1Violation = findConstraintIssue(issues, 'pat-de-1');
        expect(patDe1Violation).toBeDefined();
        expect(patDe1Violation?.severity).toBe('error');
      }, 120000);
    });

    describe('Constraint Evaluation Logic', () => {
      it('should always evaluate root element constraints', async () => {
        const mockElements = [{
          id: 'Patient',
          path: 'Patient',
          constraint: [{
            key: 'test-constraint',
            severity: 'error' as const,
            human: 'Test constraint that should always be evaluated',
            expression: 'true' // This will pass
          }]
        }];

        const resource = { resourceType: 'Patient', id: 'test' };

        const issues = await constraintValidator.validate(
          resource,
          mockElements,
          'http://hl7.org/fhir/StructureDefinition/Patient'
        );

        // Should have evaluated the constraint (no violations since expression is 'true')
        expect(issues.length).toBe(0);
      }, 120000);

      it('should skip constraints for missing optional elements', async () => {
        const mockElements = [{
          id: 'Patient.optionalField',
          path: 'Patient.optionalField',
          min: 0, // Optional
          constraint: [{
            key: 'test-constraint',
            severity: 'error' as const,
            human: 'Test constraint that should be skipped',
            expression: 'false' // This would fail if evaluated
          }]
        }];

        const resource = { resourceType: 'Patient', id: 'test' }; // optionalField not present

        const issues = await constraintValidator.validate(
          resource,
          mockElements,
          'http://hl7.org/fhir/StructureDefinition/Patient'
        );

        // Should not have evaluated the constraint (no violations)
        expect(issues.length).toBe(0);
      }, 120000);
    });
  });
});

describe("open-profile-contracts", () => {
  // New verification of five retained open contracts; these are not reconstructed original inputs.
  const roots: string[] = [];
  const parentUrl = 'https://example.test/StructureDefinition/Referrer';
  const targetUrl = 'https://example.test/StructureDefinition/DependentPatient';
  const baseUrl = 'https://example.test/StructureDefinition/BasePatient';
  const childUrl = 'https://example.test/StructureDefinition/ChildPatient';
  const element = (id: string, extra: Partial<ElementDefinition> = {}): ElementDefinition => ({ id, path: id, ...extra });
  const definition = (url: string, min: number, differential = false): StructureDefinition => {
    const elements = [element('Patient', { min: 0, max: '*' }),
      element('Patient.active', { min, max: '1', type: [{ code: 'boolean' }] })];
    return { resourceType: 'StructureDefinition', id: url.split('/').pop()!, url,
      version: '7.0.0', fhirVersion: '4.0.1', name: 'PatientProfile', status: 'active', abstract: false,
      kind: 'resource', type: 'Patient', derivation: 'constraint',
      baseDefinition: differential ? targetUrl : 'http://hl7.org/fhir/StructureDefinition/Patient',
      ...(differential ? { differential: { element: [elements[0]] } } : { snapshot: { element: elements } }) };
  };
  afterEach(async () => {
    vi.restoreAllMocks(); setProfileSource({}); clearCanonicalPinCaches();
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });
  async function store() {
    const root = await mkdtemp(join(tmpdir(), 'records-new-profile-contract-')); roots.push(root);
    const writePackage = async (name: string, version: string, definitions: StructureDefinition[],
      dependencies: Record<string, string> = {}, fhirVersions = ['4.0.1']) => {
      const directory = join(root, `${name}#${version}`, 'package'); await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'package.json'), JSON.stringify({ name, version, fhirVersions, dependencies }));
      await writeFile(join(directory, '.index.json'), JSON.stringify({ 'index-version': 2, files: definitions.map((sd, index) => ({
        filename: `StructureDefinition-${index}.json`, resourceType: sd.resourceType, url: sd.url, version: sd.version,
      })) }));
      await Promise.all(definitions.map((sd, index) => writeFile(join(directory, `StructureDefinition-${index}.json`), JSON.stringify(sd))));
    };
    await writePackage('hl7.fhir.r4.core', '4.0.1', [
      { ...definition('http://hl7.org/fhir/StructureDefinition/Patient', 0), version: '4.0.1' },
      { ...definition('http://hl7.org/fhir/StructureDefinition/Observation', 0), version: '4.0.1', type: 'Observation', baseDefinition: undefined,
        snapshot: { element: [element('Observation')] } },
    ]);
    return { root, writePackage };
  }
  async function validatorFor(root: string) {
    const validator = new RecordsValidator({ packageCachePath: root, bundledProfilesPath: root, autoDownload: false,
      prewarmProfileSource: false, terminologyPackageDirectories: [], enableCaching: false });
    await validator.waitForInitialization(); return validator;
  }
  function settingsFor() {
    const settings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
    settings.profileSources = { simplifier: false, packageRegistry: false };
    settings.terminologyServers = []; settings.advisorRules = [];
    settings.aspects.reference.enabled = true; settings.aspects.custom_rule.enabled = false;
    return settings;
  }
  async function validate(validator: RecordsValidator, api: 'single' | 'multi', resource: Record<string, unknown>,
    profile: string, settings = settingsFor()): Promise<ValidationIssue[]> {
    return api === 'single' ? validator.validate(resource, `${profile}|7.0.0`, 'R4', settings)
      : (await validator.validateAspects(resource, { aspects: ['structural', 'profile', 'reference'], settings,
        fhirVersion: 'R4', profileUrl: `${profile}|7.0.0` })).aspects.flatMap(aspect => aspect.issues);
  }
  const incomplete = (issues: ValidationIssue[]) => issues.some(issue => issue.details?.validationComplete === false);

  describe('Explicit retained open-profile contracts', () => {
    it.each(['single', 'multi'] as const)('uses the inherited targetProfile actual PackageDefiner through %s', async api => {
      for (const mode of ['inherited', 'override', 'missing-base-dependency'] as const) {
        const { root, writePackage } = await store();
        const target = (fixedBoolean: boolean): StructureDefinition => {
          const sd = definition(targetUrl, 1); sd.snapshot!.element[1].fixedBoolean = fixedBoolean; return sd;
        };
        await writePackage('example.target', '1.0.0', [target(true)]);
        await writePackage('example.target', '2.0.0', [target(false)]);
        const base: StructureDefinition = { ...definition(baseUrl, 0), type: 'Observation', baseDefinition: undefined,
          snapshot: { element: [element('Observation'), element('Observation.subject', {
            min: 1, max: '1', type: [{ code: 'Reference', targetProfile: [targetUrl] }],
          })] } };
        await writePackage('example.base', '1.0.0', [base], { 'example.target': mode === 'missing-base-dependency' ? '9.0.0' : '1.0.0' });
        const child: StructureDefinition = { ...base, url: childUrl, id: 'ChildPatient', snapshot: undefined, baseDefinition: baseUrl,
          differential: { element: [element('Observation'), element('Observation.subject', {
            mustSupport: true, ...(mode === 'override' ? { type: [{ code: 'Reference', targetProfile: [targetUrl] }] } : {}),
          })] } };
        await writePackage('example.child', '1.0.0', [child], { 'example.base': '1.0.0', 'example.target': '2.0.0' });
        const validator = await validatorFor(root); const loader = validator.getSdLoader();
        const original = loader.loadReferencedProfile.bind(loader);
        const receipts: Array<{ source?: ReturnType<typeof lookupProfilePackageProvenance>; selected?: ReturnType<typeof lookupProfilePackageProvenance> }> = [];
        vi.spyOn(loader, 'loadReferencedProfile').mockImplementation(async (...args) => {
          try {
            const result = await original(...args);
            if (args[0] === targetUrl) receipts.push({ source: args[1] ? lookupProfilePackageProvenance(args[1]) : undefined,
              selected: result ? lookupProfilePackageProvenance(result) : undefined });
            return result;
          } catch (error: unknown) {
            if (args[0] === targetUrl) receipts.push({ source: args[1] ? lookupProfilePackageProvenance(args[1]) : undefined });
            throw error;
          }
        });
        for (const active of mode === 'missing-base-dependency' ? [false] : [true, false]) {
          const resource = { resourceType: 'Observation', contained: [{ resourceType: 'Patient', id: 'p1', active }],
            subject: { reference: '#p1' } };
          for (let repeat = 0; repeat < 2; repeat++) {
            receipts.length = 0; const issues = await validate(validator, api, resource, childUrl);
            expect(issues.some(issue => issue.code === 'reference-target-profile-noncompliant')).toBe(
              mode !== 'missing-base-dependency' && active !== (mode === 'inherited'));
            expect(incomplete(issues)).toBe(mode === 'missing-base-dependency');
            expect(receipts).toContainEqual(expect.objectContaining({ source: {
              name: mode === 'override' ? 'example.child' : 'example.base', version: '1.0.0',
            }, ...(mode === 'missing-base-dependency' ? {} : { selected: {
              name: 'example.target', version: mode === 'override' ? '2.0.0' : '1.0.0',
            } }) }));
          }
        }
        vi.restoreAllMocks();
      }
    });

    it('refreshes an unscoped changing parent basis under one unchanged host owner', async () => {
      const { root } = await store(); let min = 1;
      const child = definition(parentUrl, 0, true);
      const host = { findByUrl: async (url: string) => url.split('|')[0] === targetUrl ? definition(targetUrl, min) : null };
      setProfileSource(host);
      const loader = new StructureDefinitionLoader(root, root, { autoDownload: false, prewarmProfileSource: false });
      await loader.waitForInitialization(); const generator = new SnapshotGenerator(loader);
      const childBytes = JSON.stringify(child);
      for (const required of [1, 0, 1]) {
        min = required;
        const coldLoader = new StructureDefinitionLoader(root, root, { autoDownload: false, prewarmProfileSource: false });
        await coldLoader.waitForInitialization();
        const cold = await new SnapshotGenerator(coldLoader).generateSnapshot(structuredClone(child), { fhirVersion: 'R4', cacheResults: false });
        expect(cold.find(item => item.path === 'Patient.active')?.min).toBe(required);
        const warm = await generator.generateSnapshot(child, { fhirVersion: 'R4', cacheResults: true });
        expect(warm).toEqual(cold);
        expect(JSON.stringify(child)).toBe(childBytes);
      }
      expect(generator.getCacheStats().size).toBeGreaterThan(0);
    });

    it('retains exact differential rules for explicit null base and untyped null base', async () => {
      const { root } = await store();
      const loader = new StructureDefinitionLoader(root, root, { autoDownload: false, prewarmProfileSource: false });
      await loader.waitForInitialization(); const generator = new SnapshotGenerator(loader);
      for (const typed of [true, false]) {
        const profile = { ...definition(parentUrl, 0, true), differential: { element: [
          element('Patient'), element('Patient.active', { min: 1, max: '1', type: [{ code: 'boolean' }] }),
        ] } };
        Reflect.set(profile, 'baseDefinition', null);
        if (!typed) Reflect.deleteProperty(profile, 'type');
        const bytes = JSON.stringify(profile);
        const snapshot = await generator.generateSnapshot(profile, { fhirVersion: 'R4', cacheResults: false });
        expect(snapshot).toEqual(profile.differential.element);
        expect(snapshot.find(item => item.path === 'Patient.active')).toMatchObject({ min: 1, max: '1' });
        expect(JSON.stringify(profile)).toBe(bytes);
      }
    });

    it.each(['single', 'multi'] as const)('retains actual selected ancestor pattern P/N/U through %s', async api => {
      const { root, writePackage } = await store();
      for (const [release, patternBoolean] of [['1.0.0', true], ['2.0.0', false]] as const) {
        const base = definition(targetUrl, 0); base.snapshot!.element[1].patternBoolean = patternBoolean;
        await writePackage('example.dependency', release, [base]);
      }
      await writePackage('example.referrer', '3.0.0', [definition(parentUrl, 0, true)], { 'example.dependency': '1.0.0' });
      const validator = await validatorFor(root); const settings = settingsFor();
      for (const release of ['1.0.0', '2.0.0', '9.0.0', '1.0.0']) {
        settings.packageDownload.pinnedVersions = { 'example.dependency': release };
        for (const active of [true, false]) {
          const issues = await validate(validator, api, { resourceType: 'Patient', active }, parentUrl, settings);
          expect(issues.some(issue => issue.code === 'profile-pattern-mismatch')).toBe(
            release !== '9.0.0' && active !== (release === '1.0.0'));
          expect(incomplete(issues)).toBe(release === '9.0.0');
        }
      }
    });

    it.each(['single', 'multi'] as const)('refuses wrong-FHIR dependency manifest authority through %s', async api => {
      for (const fhirVersions of [['4.0.1'], ['5.0.0']]) {
        const { root, writePackage } = await store();
        await writePackage('example.referrer', '3.0.0', [definition(parentUrl, 0, true)], { 'example.dependency': '1.0.0' });
        await writePackage('example.dependency', '1.0.0', [definition(targetUrl, 1)], {}, fhirVersions);
        const validator = await validatorFor(root); const wrongManifest = fhirVersions[0] === '5.0.0';
        for (const activePresent of [false, true]) for (let repeat = 0; repeat < 2; repeat++) {
          const issues = await validate(validator, api, { resourceType: 'Patient', ...(activePresent ? { active: true } : {}) }, parentUrl);
          expect(issues.some(issue => issue.code === 'structural-cardinality-min' && issue.path === 'Patient.active')).toBe(!wrongManifest && !activePresent);
          expect(issues.some(issue => issue.code === 'profile-reference-unavailable')).toBe(wrongManifest);
          expect(incomplete(issues)).toBe(wrongManifest);
        }
      }
    });
  });


  describe('Profile basis compatibility guards', () => {
    it.each(['5.0.0', undefined])('refuses a wrong-family canonical claim with own SD FHIR %s', async fhirVersion => {
      const { root, writePackage } = await store();
      await writePackage('example.referrer', '3.0.0', [definition(parentUrl, 0, true)], { 'example.dependency': '1.0.0' });
      await writePackage('example.dependency', '1.0.0', [{ ...definition(targetUrl, 1), fhirVersion }], {}, ['5.0.0']);
      await writePackage('example.foreign', '4.0.0', [definition(targetUrl, 0)]);
      const validator = await validatorFor(root); const loader = validator.getSdLoader();
      const parent = await loader.loadProfile(`${parentUrl}|7.0.0`, 'R4');
      if (!parent) throw new Error('Referrer fixture was not selected');
      await expect(loader.loadReferencedProfile(targetUrl, parent, 'R4')).rejects.toMatchObject({
        name: 'ProfileReferenceUnavailableError', receipt: { canonical: targetUrl,
          source: { name: 'example.referrer', version: '3.0.0' },
          dependency: { name: 'example.dependency', version: '1.0.0' }, cause: 'dependency-fhir-version-incompatible' },
      });
    });

    it('keeps normal global fallback after readable incompatible dependency proves the canonical absent', async () => {
      const { root, writePackage } = await store();
      await writePackage('example.referrer', '3.0.0', [definition(parentUrl, 0, true)], { 'example.dependency': '1.0.0' });
      await writePackage('example.dependency', '1.0.0', [
        { ...definition('https://example.test/StructureDefinition/Unrelated', 1), fhirVersion: '5.0.0' },
      ], {}, ['5.0.0']);
      await writePackage('example.foreign', '4.0.0', [definition(targetUrl, 0)]);
      const validator = await validatorFor(root); const loader = validator.getSdLoader();
      const parent = await loader.loadProfile(`${parentUrl}|7.0.0`, 'R4');
      if (!parent) throw new Error('Referrer fixture was not selected');
      const selected = await loader.loadReferencedProfile(targetUrl, parent, 'R4');
      expect(selected?.snapshot?.element.find(item => item.path === 'Patient.active')?.min).toBe(0);
      expect(selected && lookupProfilePackageProvenance(selected)).toEqual({ name: 'example.foreign', version: '4.0.0' });
    });

    it('preserves an explicit registered basis before a host lookup and reads the host after explicit removal', async () => {
      const { root } = await store(); let min = 0;
      setProfileSource({ findByUrl: async url => url.split('|')[0] === targetUrl ? definition(targetUrl, min) : null });
      const loader = new StructureDefinitionLoader(root, root, { autoDownload: false, prewarmProfileSource: false });
      await loader.waitForInitialization();
      expect(loader.registerExternalProfile(definition(targetUrl, 1), 'R4')).toBe(true);
      expect((await loader.loadReferencedProfile(targetUrl, definition(parentUrl, 0, true), 'R4'))
        ?.snapshot?.element.find(item => item.path === 'Patient.active')?.min).toBe(1);
      expect(loader.clearExternalProfiles()).toBeGreaterThan(0);
      for (const current of [0, 1, 0]) {
        min = current;
        expect((await loader.loadReferencedProfile(targetUrl, definition(parentUrl, 0, true), 'R4'))
          ?.snapshot?.element.find(item => item.path === 'Patient.active')?.min).toBe(current);
      }
    });
  });


  describe('Inherited extension targetProfile public authority', () => {
    it.each(['single', 'multi'] as const)('retains inherited and overridden valueReference definer through %s', async api => {
      const baseExtensionUrl = 'https://example.test/StructureDefinition/AbstractReferenceExtension';
      const extensionUrl = 'https://example.test/StructureDefinition/ReferenceExtension';
      for (const mode of ['inherited', 'override'] as const) {
        const { root, writePackage } = await store();
        const target = (fixedBoolean: boolean) => {
          const sd = definition(targetUrl, 1); sd.snapshot!.element[1].fixedBoolean = fixedBoolean; return sd;
        };
        await writePackage('example.target', '1.0.0', [target(true)]);
        await writePackage('example.target', '2.0.0', [target(false)]);
        const baseExtension: StructureDefinition = { ...definition(baseExtensionUrl, 0), kind: 'complex-type',
          type: 'Extension', abstract: true, baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Extension',
          context: [{ type: 'element', expression: 'Patient' }], snapshot: { element: [
            element('Extension', { min: 0, max: '*' }),
            element('Extension.url', { min: 1, max: '1', type: [{ code: 'uri' }] }),
            element('Extension.value[x]', { min: 1, max: '1', type: [{ code: 'Reference', targetProfile: [targetUrl] }] }),
          ] } };
        await writePackage('example.extension-base', '1.0.0', [baseExtension], { 'example.target': '1.0.0' });
        const extension: StructureDefinition = { ...baseExtension, url: extensionUrl, id: 'ReferenceExtension',
          abstract: false, snapshot: undefined, baseDefinition: baseExtensionUrl, differential: { element: [
            element('Extension'), element('Extension.url', { fixedUri: extensionUrl }),
            element('Extension.value[x]', { mustSupport: true,
              ...(mode === 'override' ? { type: [{ code: 'Reference', targetProfile: [targetUrl] }] } : {}),
            }),
          ] } };
        await writePackage('example.extension-child', '1.0.0', [extension], {
          'example.extension-base': '1.0.0', 'example.target': '2.0.0',
        });
        const parent: StructureDefinition = { ...definition(parentUrl, 0), snapshot: { element: [
          element('Patient', { min: 0, max: '*' }),
          element('Patient.extension', { min: 0, max: '*', type: [{ code: 'Extension', profile: [extensionUrl] }] }),
        ] } };
        await writePackage('example.referrer', '3.0.0', [parent], { 'example.extension-child': '1.0.0' });
        const validator = await validatorFor(root); const loader = validator.getSdLoader();
        const original = loader.loadReferencedProfile.bind(loader);
        const receipts: Array<{ source?: ReturnType<typeof lookupProfilePackageProvenance>; selected?: ReturnType<typeof lookupProfilePackageProvenance> }> = [];
        vi.spyOn(loader, 'loadReferencedProfile').mockImplementation(async (...args) => {
          const result = await original(...args);
          if (args[0] === targetUrl) receipts.push({ source: args[1] ? lookupProfilePackageProvenance(args[1]) : undefined,
            selected: result ? lookupProfilePackageProvenance(result) : undefined });
          return result;
        });
        for (const active of [true, false]) for (let repeat = 0; repeat < 2; repeat++) {
          receipts.length = 0;
          const resource = { resourceType: 'Patient', contained: [{ resourceType: 'Patient', id: 'own-target', active }],
            extension: [{ url: extensionUrl, valueReference: { reference: '#own-target' } }] };
          const issues = await validate(validator, api, resource, parentUrl);
          expect(issues.some(issue => issue.code === 'reference-target-profile-noncompliant')).toBe(active !== (mode === 'inherited'));
          expect(incomplete(issues)).toBe(false);
          expect(receipts).toContainEqual(expect.objectContaining({ source: {
            name: mode === 'override' ? 'example.extension-child' : 'example.extension-base', version: '1.0.0',
          }, selected: { name: 'example.target', version: mode === 'override' ? '2.0.0' : '1.0.0' } }));
        }
        vi.restoreAllMocks();
      }
    });
  });

  describe('Package-authorized exhausted host basis', () => {
    it('reads the actual cold and warm host min1→0→1 after the selected package graph proves the canonical absent', async () => {
      const { root, writePackage } = await store(); let min = 1;
      await writePackage('example.referrer', '3.0.0', [definition(parentUrl, 0, true)]);
      setProfileSource({ findByUrl: async url => url.split('|')[0] === targetUrl ? definition(targetUrl, min) : null });
      const loader = new StructureDefinitionLoader(root, root, { autoDownload: false, prewarmProfileSource: false });
      await loader.waitForInitialization(); const generator = new SnapshotGenerator(loader);
      const parent = await loader.loadProfile(`${parentUrl}|7.0.0`, 'R4');
      if (!parent) throw new Error('Actual package referrer fixture missing');
      expect(lookupProfilePackageProvenance(parent)).toEqual({ name: 'example.referrer', version: '3.0.0' });
      const bytes = JSON.stringify(parent);
      for (const required of [1, 0, 1]) {
        min = required;
        const coldLoader = new StructureDefinitionLoader(root, root, { autoDownload: false, prewarmProfileSource: false });
        await coldLoader.waitForInitialization();
        const cold = await new SnapshotGenerator(coldLoader).generateSnapshot(parent, { fhirVersion: 'R4', cacheResults: false });
        expect(cold.find(item => item.path === 'Patient.active')?.min).toBe(required);
        const warm = await generator.generateSnapshot(parent, { fhirVersion: 'R4', cacheResults: true });
        expect(warm).toEqual(cold);
        expect(JSON.stringify(parent)).toBe(bytes);
      }
    });
  });
});

describe("operation-outcome-converter", () => {
  // ============================================================================
  // mapToHl7IssueType
  // ============================================================================

  describe('mapToHl7IssueType', () => {
    it('maps structural codes to correct HL7 types', () => {
      expect(mapToHl7IssueType('structural-required-element')).toBe('structure');
      expect(mapToHl7IssueType('structural-missing-resource-type')).toBe('structure');
      expect(mapToHl7IssueType('structural-resource-type-mismatch')).toBe('value');
      expect(mapToHl7IssueType('structural-invalid-json')).toBe('structure');
      expect(mapToHl7IssueType('structural-cardinality')).toBe('structure');
      // Java emits 'structure' for type mismatches (see bb-obs-value-is-not-quantity baseline)
      expect(mapToHl7IssueType('structural-type-mismatch')).toBe('structure');
      expect(mapToHl7IssueType('structural-unknown-element')).toBe('structure');
      expect(mapToHl7IssueType('structural-invalid-format')).toBe('invalid');
      expect(mapToHl7IssueType('structural-invalid-base64-format')).toBe('structure');
      expect(mapToHl7IssueType('structural-validation-error')).toBe('invalid');
      expect(mapToHl7IssueType('structural-primitive-type-mismatch')).toBe('invalid');
      expect(mapToHl7IssueType('structural-primitive-array-alignment')).toBe('invalid');
      expect(mapToHl7IssueType('structural-resource-id-extension')).toBe('business-rule');
      expect(mapToHl7IssueType('structural-invalid-id')).toBe('invalid');
      expect(mapToHl7IssueType('structural-empty-array')).toBe('invalid');
      expect(mapToHl7IssueType('structural-contained-id-missing')).toBe('invalid');
      expect(mapToHl7IssueType('structural-additional-resource-definition-invalid')).toBe('invalid');
      expect(mapToHl7IssueType('string-whitespace-only')).toBe('invalid');
      expect(mapToHl7IssueType('bundle-link-relation-duplicate')).toBe('invalid');
      expect(mapToHl7IssueType('structural-other-thing')).toBe('structure');
    });

    it('maps profile codes to correct HL7 types', () => {
      expect(mapToHl7IssueType('constraint-violation-que-1b')).toBe('invariant');
      expect(mapToHl7IssueType('profile-constraint-violation')).toBe('invariant');
      expect(mapToHl7IssueType('profile-slice-fixed-value-mismatch')).toBe('invalid');
      expect(mapToHl7IssueType('profile-slice-ambiguous-match')).toBe('invalid');
      expect(mapToHl7IssueType('profile-slice-pattern-mismatch')).toBe('value');
      expect(mapToHl7IssueType('profile-min-value-duration-violation')).toBe('invalid');
      expect(mapToHl7IssueType('profile-max-value-duration-violation')).toBe('invalid');
      expect(mapToHl7IssueType('ele-1-violation')).toBe('invariant');
      expect(mapToHl7IssueType('cmp-1-violation')).toBe('invariant');
      expect(mapToHl7IssueType('cmp-2-violation')).toBe('invariant');
      expect(mapToHl7IssueType('profile-slice-matching')).toBe('structure');
      expect(mapToHl7IssueType('narrative-missing-div')).toBe('structure');
      expect(mapToHl7IssueType('structural-xml-element-empty')).toBe('invalid');
      expect(mapToHl7IssueType('profile-extension-missing')).toBe('extension');
      expect(mapToHl7IssueType('profile-extension-url-not-absolute')).toBe('invalid');
      expect(mapToHl7IssueType('profile-extension-context-wrong')).toBe('structure');
      expect(mapToHl7IssueType('profile-not-found')).toBe('structure');
      expect(mapToHl7IssueType('profile-not-resolved')).toBe('structure');
      expect(mapToHl7IssueType('profile-download')).toBe('transient');
      expect(mapToHl7IssueType('profile-load-error')).toBe('transient');
      expect(mapToHl7IssueType('profile-other')).toBe('invalid');
    });

    it('maps terminology codes to code-invalid', () => {
      expect(mapToHl7IssueType('terminology-display-mismatch')).toBe('invalid');
      expect(mapToHl7IssueType('terminology-binding-strength')).toBe('code-invalid');
      expect(mapToHl7IssueType('terminology-valueset-expansion')).toBe('code-invalid');
      expect(mapToHl7IssueType('terminology-unknown')).toBe('code-invalid');
    });

    it('maps unresolvable CodeSystem diagnostics to not-found', () => {
      expect(mapToHl7IssueType('terminology-codesystem-unresolvable')).toBe('not-found');
      expect(mapToHl7IssueType('terminology-ucum-annotation')).toBe('business-rule');
    });

    it('maps reference codes to correct HL7 types', () => {
      expect(mapToHl7IssueType('reference-empty')).toBe('structure');
      expect(mapToHl7IssueType('reference-invalid-format')).toBe('value');
      expect(mapToHl7IssueType('reference-type-mismatch')).toBe('value');
      expect(mapToHl7IssueType('reference-contained-not-found')).toBe('not-found');
      expect(mapToHl7IssueType('reference-not-found')).toBe('not-found');
      expect(mapToHl7IssueType('reference-circular')).toBe('invalid');
      expect(mapToHl7IssueType('reference-unresolved')).toBe('not-found');
      expect(mapToHl7IssueType('reference-recursive-timeout')).toBe('timeout');
      expect(mapToHl7IssueType('reference-bundle-entry')).toBe('structure');
      expect(mapToHl7IssueType('reference-syntax-suspicious')).toBe('structure');
      expect(mapToHl7IssueType('reference-other')).toBe('invalid');
    });

    it('maps metadata codes to correct HL7 types', () => {
      expect(mapToHl7IssueType('metadata-missing-id')).toBe('structure');
      expect(mapToHl7IssueType('metadata-invalid-url')).toBe('value');
      expect(mapToHl7IssueType('metadata-chronological-order')).toBe('business-rule');
      expect(mapToHl7IssueType('metadata-other')).toBe('value');
    });

    it('maps business-rule codes', () => {
      expect(mapToHl7IssueType('business-rule-custom')).toBe('business-rule');
      expect(mapToHl7IssueType('business-other')).toBe('business-rule');
    });

    it('maps invariant codes', () => {
      expect(mapToHl7IssueType('dom-6')).toBe('invariant');
      expect(mapToHl7IssueType('invariant-dom-6')).toBe('invariant');
    });

    it('maps dom-3 violations to invalid at the issue boundary', () => {
      const outcome = issueToOperationOutcomeIssue({
        id: 'dom-3',
        aspect: 'profile',
        severity: 'error',
        code: 'profile-constraint-violation',
        message: 'Contained resource is not referenced',
        path: 'Condition',
        timestamp: new Date(),
        details: { constraintKey: 'dom-3' },
      });
      expect(outcome.code).toBe('invalid');
    });

    it('preserves exact HL7 issue-type codes', () => {
      expect(mapToHl7IssueType('structure')).toBe('structure');
      expect(mapToHl7IssueType('duplicate')).toBe('duplicate');
      expect(mapToHl7IssueType('not-found')).toBe('not-found');
      expect(mapToHl7IssueType('business-rule')).toBe('business-rule');
    });

    it('maps bundle searchset rules to "invalid" (matches Java baselines)', () => {
      expect(mapToHl7IssueType('bundle-searchset-missing-self-link')).toBe('invalid');
      expect(mapToHl7IssueType('bundle-searchset-missing-search-mode')).toBe('invalid');
      expect(mapToHl7IssueType('bundle-searchset-entry-missing-id')).toBe('invalid');
      expect(mapToHl7IssueType('bundle-searchset-outcome-wrong-type')).toBe('invalid');
      // The generic bundle- prefix still maps to business-rule (bdl-11/12)
      expect(mapToHl7IssueType('bundle-document-first-entry-not-composition')).toBe('business-rule');
    });

    it('uses fallback heuristics for unknown codes', () => {
      expect(mapToHl7IssueType('some-error-code')).toBe('invalid');
      expect(mapToHl7IssueType('field-invalid-value')).toBe('invalid');
      expect(mapToHl7IssueType('field-missing-data')).toBe('structure');
      expect(mapToHl7IssueType('field-required-element')).toBe('structure');
      expect(mapToHl7IssueType('resource-not-found')).toBe('not-found');
      expect(mapToHl7IssueType('operation-timeout')).toBe('timeout');
    });

    it('returns "processing" for completely unknown codes', () => {
      expect(mapToHl7IssueType('xyz-abc-123')).toBe('processing');
    });

    it('returns "processing" for undefined/empty', () => {
      expect(mapToHl7IssueType(undefined)).toBe('processing');
      expect(mapToHl7IssueType('')).toBe('processing');
    });
  });

  // ============================================================================
  // normalizeToHl7Severity
  // ============================================================================

  describe('normalizeToHl7Severity', () => {
    it('passes through HL7 severities unchanged', () => {
      expect(normalizeToHl7Severity('fatal')).toBe('fatal');
      expect(normalizeToHl7Severity('error')).toBe('error');
      expect(normalizeToHl7Severity('warning')).toBe('warning');
      expect(normalizeToHl7Severity('information')).toBe('information');
    });

    it('maps Records "info" to HL7 "information"', () => {
      expect(normalizeToHl7Severity('info')).toBe('information');
    });

    it('maps "inherit" to "warning" as safe default', () => {
      expect(normalizeToHl7Severity('inherit')).toBe('warning');
    });

    it('defaults to "information" for unknown/undefined', () => {
      expect(normalizeToHl7Severity(undefined)).toBe('information');
      expect(normalizeToHl7Severity('unknown')).toBe('information');
      expect(normalizeToHl7Severity('')).toBe('information');
    });
  });

  // ============================================================================
  // issueToOperationOutcomeIssue
  // ============================================================================

  describe('issueToOperationOutcomeIssue', () => {
    const baseIssue: ValidationIssue = {
      aspect: 'structural',
      severity: 'error',
      message: 'Element is required but missing',
      code: 'structural-required-element',
      path: 'Patient.identifier',
    };

    it('converts severity and code correctly', () => {
      const result = issueToOperationOutcomeIssue(baseIssue);
      expect(result.severity).toBe('error');
      expect(result.code).toBe('structure');
    });

    it('includes both HL7 and Records coding in details', () => {
      const result = issueToOperationOutcomeIssue(baseIssue);
      expect(result.details?.coding).toHaveLength(2);
      expect(result.details?.coding?.[0]).toEqual({
        system: 'http://hl7.org/fhir/issue-type',
        code: 'structure',
      });
      expect(result.details?.coding?.[1]).toEqual({
        system: 'https://records.medvertical.com/fhir/issue-code',
        code: 'structural-required-element',
      });
    });

    it('sets details.text from humanReadable or message', () => {
      const withHumanReadable: ValidationIssue = {
        ...baseIssue,
        humanReadable: 'A required element is missing',
      };
      expect(issueToOperationOutcomeIssue(withHumanReadable).details?.text)
        .toBe('A required element is missing');

      // Falls back to message
      expect(issueToOperationOutcomeIssue(baseIssue).details?.text)
        .toBe('Element is required but missing');
    });

    it('sets diagnostics from message', () => {
      const result = issueToOperationOutcomeIssue(baseIssue);
      expect(result.diagnostics).toBe('Element is required but missing');
    });

    it('sets expression from expression field, falls back to path', () => {
      const withExpression: ValidationIssue = {
        ...baseIssue,
        expression: 'Patient.identifier.where(system = "http://example.com")',
      };
      const result = issueToOperationOutcomeIssue(withExpression);
      expect(result.expression).toEqual([
        'Patient.identifier.where(system = "http://example.com")',
      ]);

      // Without expression, uses path
      const result2 = issueToOperationOutcomeIssue(baseIssue);
      expect(result2.expression).toEqual(['Patient.identifier']);
    });

    it('sets location from path (deprecated but expected)', () => {
      const result = issueToOperationOutcomeIssue(baseIssue);
      expect(result.location).toEqual(['Patient.identifier']);
    });

    it('handles issue without path', () => {
      const noPath: ValidationIssue = {
        aspect: 'structural',
        severity: 'warning',
        message: 'General warning',
      };
      const result = issueToOperationOutcomeIssue(noPath);
      expect(result.expression).toBeUndefined();
      expect(result.location).toBeUndefined();
    });

    it('handles issue without code (only HL7 coding)', () => {
      const noCode: ValidationIssue = {
        aspect: 'structural',
        severity: 'error',
        message: 'Something went wrong',
      };
      const result = issueToOperationOutcomeIssue(noCode);
      expect(result.code).toBe('processing');
      expect(result.details?.coding).toHaveLength(1);
      expect(result.details?.coding?.[0].system).toBe('http://hl7.org/fhir/issue-type');
    });

    it('maps "info" severity to "information"', () => {
      const infoIssue: ValidationIssue = {
        aspect: 'structural',
        severity: 'info',
        message: 'Info message',
      };
      const result = issueToOperationOutcomeIssue(infoIssue);
      expect(result.severity).toBe('information');
    });
  });

  // ============================================================================
  // toOperationOutcome (round-trip entry point)
  // ============================================================================

  describe('toOperationOutcome', () => {
    it('produces valid OperationOutcome structure', () => {
      const issues: ValidationIssue[] = [
        {
          aspect: 'structural',
          severity: 'error',
          message: 'Missing required element',
          code: 'structural-required-element',
          path: 'Patient.name',
        },
        {
          aspect: 'terminology',
          severity: 'warning',
          message: 'Code not in ValueSet',
          code: 'terminology-binding-required',
          path: 'Patient.gender',
        },
      ];

      const outcome = toOperationOutcome(issues);
      expect(outcome.resourceType).toBe('OperationOutcome');
      expect(outcome.issue).toHaveLength(2);
      expect(outcome.issue[0].severity).toBe('error');
      expect(outcome.issue[0].code).toBe('structure');
      expect(outcome.issue[1].severity).toBe('warning');
      expect(outcome.issue[1].code).toBe('code-invalid');
    });

    it('represents empty issue input as a neutral unverified finding', () => {
      const outcome = toOperationOutcome([]);
      expect(outcome.resourceType).toBe('OperationOutcome');
      expect(outcome.issue).toHaveLength(1);
      expect(outcome.issue[0]).toMatchObject({ severity: 'information', code: 'informational' });
      expect(fromOperationOutcome(outcome)[0].details).toMatchObject({ validationComplete: false });
    });
  });

  // ============================================================================
  // fromOperationOutcome (inverse conversion)
  // ============================================================================

  describe('fromOperationOutcome', () => {
    it('extracts Records-specific code from details.coding', () => {
      const outcome: FhirOperationOutcome = {
        resourceType: 'OperationOutcome',
        issue: [{
          severity: 'error',
          code: 'required',
          details: {
            coding: [
              { system: 'http://hl7.org/fhir/issue-type', code: 'required' },
              { system: 'https://records.medvertical.com/fhir/issue-code', code: 'structural-required-element' },
            ],
            text: 'Required element missing',
          },
          diagnostics: 'Element Patient.name is required',
          expression: ['Patient.name'],
          location: ['Patient.name'],
        }],
      };

      const issues = fromOperationOutcome(outcome);
      expect(issues).toHaveLength(1);
      expect(issues[0].code).toBe('structural-required-element');
      expect(issues[0].aspect).toBe('structural');
      expect(issues[0].severity).toBe('error');
      expect(issues[0].message).toBe('Element Patient.name is required');
      expect(issues[0].path).toBe('Patient.name');
      expect(issues[0].expression).toBe('Patient.name');
      expect(issues[0].humanReadable).toBe('Required element missing');
    });

    it('maps HL7 code to aspect when no Records code present', () => {
      const outcome: FhirOperationOutcome = {
        resourceType: 'OperationOutcome',
        issue: [{
          severity: 'warning',
          code: 'code-invalid',
          details: { text: 'Code not in ValueSet' },
        }],
      };

      const issues = fromOperationOutcome(outcome);
      expect(issues[0].aspect).toBe('terminology');
      expect(issues[0].code).toBe('code-invalid');
    });

    it('maps "information" severity back to "info"', () => {
      const outcome: FhirOperationOutcome = {
        resourceType: 'OperationOutcome',
        issue: [{
          severity: 'information',
          code: 'informational',
        }],
      };

      const issues = fromOperationOutcome(outcome);
      expect(issues[0].severity).toBe('info');
    });

    it('keeps empty/null outcomes unverified', () => {
      for (const outcome of [{ resourceType: 'OperationOutcome', issue: [] }, null, undefined]) {
        const issues = fromOperationOutcome(outcome);
        expect(issues).toHaveLength(1);
        expect(issues[0]).toMatchObject({ severity: 'information', details: { validationComplete: false } });
      }
    });

    it('uses location as path fallback when expression missing', () => {
      const outcome: FhirOperationOutcome = {
        resourceType: 'OperationOutcome',
        issue: [{
          severity: 'error',
          code: 'value',
          location: ['Bundle.entry[0].resource'],
        }],
      };

      const issues = fromOperationOutcome(outcome);
      expect(issues[0].path).toBe('Bundle.entry[0].resource');
    });

    it('creates deterministic IDs for identical imported findings', () => {
      const outcome: FhirOperationOutcome = {
        resourceType: 'OperationOutcome',
        issue: [{
          severity: 'error',
          code: 'value',
          diagnostics: 'Invalid value',
          expression: ['Patient.birthDate'],
        }],
      };

      expect(fromOperationOutcome(outcome)[0].id)
        .toBe(fromOperationOutcome(outcome)[0].id);
    });

    it.each([
      ['business-final-status-no-value', 'custom_rule'],
      ['constraint-violation-pat-1', 'profile'],
    ])('maps Records code %s to the canonical aspect', (recordsCode, aspect) => {
      const issues = fromOperationOutcome({
        resourceType: 'OperationOutcome',
        issue: [{
          severity: 'error',
          code: 'business-rule',
          details: {
            coding: [{
              system: 'https://records.medvertical.com/fhir/issue-code',
              code: recordsCode,
            }],
          },
        }],
      });

      expect(issues[0].aspect).toBe(aspect);
    });

    it('ignores malformed issue entries and malformed codings', () => {
      const issues = fromOperationOutcome({
        resourceType: 'OperationOutcome',
        issue: [
          null,
          'invalid',
          {
            severity: 'unexpected',
            code: 'processing',
            details: { coding: [null, 'invalid'] },
          },
        ],
      });

      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        aspect: 'structural',
        severity: 'info',
        code: 'processing',
      });
    });

    it('keeps malformed OperationOutcome roots unverified', () => {
      for (const outcome of [{ issue: 'invalid' }, 42]) {
        const issues = fromOperationOutcome(outcome);
        expect(issues).toHaveLength(1);
        expect(issues[0].details).toMatchObject({ validationComplete: false });
      }
    });
  });

  describe('detailedResultToOperationOutcome boundary', () => {
    it('ignores malformed result roots and issue entries', () => {
      const unavailable = detailedResultToOperationOutcome(null);
      expect(unavailable.issue).toHaveLength(1);
      expect(unavailable.issue[0]).toMatchObject({ severity: 'information', code: 'informational' });
      expect(fromOperationOutcome(unavailable)[0].details).toMatchObject({ validationComplete: false });
      expect(detailedResultToOperationOutcome({
        issues: [null, 'invalid', { severity: 'error', message: 'Failure' }],
      }).issue).toHaveLength(1);
    });
  });

  // ============================================================================
  // Round-trip: toOperationOutcome → fromOperationOutcome
  // ============================================================================

  describe('round-trip conversion', () => {
    it('preserves key fields through round-trip', () => {
      const original: ValidationIssue[] = [
        {
          aspect: 'structural',
          severity: 'error',
          message: 'Required element missing',
          code: 'structural-required-element',
          path: 'Patient.identifier',
          humanReadable: 'The identifier element is required',
        },
        {
          aspect: 'terminology',
          severity: 'warning',
          message: 'Code XYZ not found in ValueSet',
          code: 'terminology-binding-required',
          path: 'Observation.code',
        },
        {
          aspect: 'reference',
          severity: 'info',
          message: 'Reference target not validated',
          code: 'reference-unresolved',
          path: 'Encounter.subject',
          expression: 'Encounter.subject.reference',
        },
      ];

      const outcome = toOperationOutcome(original);
      const restored = fromOperationOutcome(outcome);

      expect(restored).toHaveLength(3);

      // Issue 0
      expect(restored[0].code).toBe('structural-required-element');
      expect(restored[0].severity).toBe('error');
      expect(restored[0].message).toBe('Required element missing');
      expect(restored[0].path).toBe('Patient.identifier');
      expect(restored[0].humanReadable).toBe('The identifier element is required');

      // Issue 1
      expect(restored[1].code).toBe('terminology-binding-required');
      expect(restored[1].severity).toBe('warning');
      expect(restored[1].message).toBe('Code XYZ not found in ValueSet');

      // Issue 2 — info → information → info
      expect(restored[2].code).toBe('reference-unresolved');
      expect(restored[2].severity).toBe('info');
      expect(restored[2].expression).toBe('Encounter.subject.reference');
    });
  });
});

describe("operation-outcome-metadata", () => {
  const metadataUrl = 'https://records.medvertical.com/fhir/StructureDefinition/validation-issue-metadata';
  const base: ValidationIssue = { aspect: 'terminology', severity: 'information', code: 'terminology-codesystem-unverified',
    message: 'Synthetic unknown diagnostic', path: 'Observation.code.coding[0].code',
    details: { validationComplete: false, validationStatus: 'incomplete' } };
  const details = (issue: ValidationIssue | undefined) => issue?.details && typeof issue.details === 'object' ? issue.details : {};
  const projection = (issues: ValidationIssue[], aspect = 'terminology') => {
    const accepted = !issues.some(issue => ['error', 'fatal'].includes(issue.severity));
    return projectSemanticAspectResult({ isValid: accepted, structureDef: { resourceType: 'StructureDefinition', url: 'https://example.test/StructureDefinition/synthetic',
        name: 'Synthetic', status: 'active', kind: 'resource', abstract: false, type: 'Observation' },
      aspects: [{ aspect, isValid: accepted, issues, validationTime: 0 }] }, resolveSemanticAspectPlan([aspect])).isValid;
  };
  const capsule = (extension: unknown[]) => ({ url: metadataUrl, extension });
  const external = (extension: unknown, severity = 'information') => ({ resourceType: 'OperationOutcome', issue: [
    { severity, code: 'processing', diagnostics: 'Synthetic external diagnostic', extension },
  ] });

  describe('OperationOutcome completeness and identity metadata', () => {
    for (const severity of ['information', 'warning', 'error'] as const) it(`explicit unknown ${severity} roundtrip stays incomplete`, () => {
      const original = { ...base, severity }; const recovered = fromOperationOutcome(toOperationOutcome([original]));
      expect(details(recovered[0])).toMatchObject({ validationComplete: false, validationStatus: 'incomplete' });
      expect(projection(recovered)).toBe(projection([original])); expect(projection(recovered)).toBe(false);
    });
    it('preserves known positive typed evidence without inferring it from severity', () => {
      const original: ValidationIssue = { ...base, code: 'terminology-known-local-member', details: { validationComplete: true } };
      const recovered = fromOperationOutcome(toOperationOutcome([original]));
      expect(details(recovered[0]).validationComplete).toBe(true); expect(projection(recovered)).toBe(true);
    });
    it('known invalid stays invalid even with explicit complete evidence', () => {
      const original: ValidationIssue = { ...base, severity: 'error', code: 'terminology-code-invalid', details: { validationComplete: true } };
      const recovered = fromOperationOutcome(toOperationOutcome([original]));
      expect(recovered[0].severity).toBe('error'); expect(projection(recovered)).toBe(false);
    });
    it('preserves original identity/aspect/profile and both path representations', () => {
      const original: ValidationIssue = { ...base, id: 'original-issue-identity', aspect: 'structural', ruleId: 'synthetic-constraint',
        profile: 'https://example.test/StructureDefinition/source|1', path: 'Observation.code', expression: 'Observation.code.coding',
        details: { validationComplete: false, validationStatus: 'incomplete', constraintKey: 'dom-3',
          profileUrl: 'https://example.test/StructureDefinition/source|1', targetProfile: 'https://example.test/StructureDefinition/target|2' } };
      const recovered = fromOperationOutcome(toOperationOutcome([original]))[0];
      expect(recovered).toMatchObject({ id: original.id, aspect: original.aspect, ruleId: original.ruleId, profile: original.profile,
        path: original.path, expression: original.expression, details: original.details });
      expect(toOperationOutcome([recovered]).issue[0].code).toBe('invalid');
    });
    it('keeps distinct identical-text finding IDs and multiplicities', () => {
      const originals = [{ ...base, id: 'first', profile: 'https://example.test/StructureDefinition/first' },
        { ...base, id: 'second', profile: 'https://example.test/StructureDefinition/second' }];
      expect(fromOperationOutcome(toOperationOutcome(originals)).map(issue => issue.id)).toEqual(['first', 'second']);
    });
    it('detailed host export selects the same bounded fields', () => {
      const original: ValidationIssue = { ...base, id: 'host-identity', rawSeverity: 'warning', disposition: 'suppressed',
        details: { validationComplete: false, validationStatus: 'incomplete', patient: { resourceType: 'Patient', syntheticPayload: true }, arbitrary: 'do not export' } };
      const outcome = detailedResultToOperationOutcome({ isValid: true, issues: [original], clinicalPayload: { synthetic: true } });
      const recovered = fromOperationOutcome(outcome)[0];
      expect(recovered).toMatchObject({ id: 'host-identity', rawSeverity: 'warning', disposition: 'suppressed' });
      expect(details(recovered)).toEqual({ validationComplete: false, validationStatus: 'incomplete' });
      expect(JSON.stringify(outcome)).not.toContain('syntheticPayload'); expect(JSON.stringify(outcome)).not.toContain('arbitrary');
    });
    it('suppressed unknown evidence remains incomplete', () => {
      const original: ValidationIssue = { ...base, rawSeverity: 'information', disposition: 'suppressed' };
      const recovered = fromOperationOutcome(toOperationOutcome([original]));
      expect(recovered[0]).toMatchObject({ rawSeverity: 'information', disposition: 'suppressed' }); expect(projection(recovered)).toBe(false);
    });
    it('raw-severity and disposition annotations cannot remove an actual error', () => {
      const recovered = fromOperationOutcome(external([capsule([
        { url: 'aspect', valueString: 'terminology' }, { url: 'rawSeverity', valueString: 'information' },
        { url: 'disposition', valueString: 'suppressed' }, { url: 'validationComplete', valueBoolean: true },
      ])], 'error'));
      expect(recovered[0].severity).toBe('error'); expect(projection(recovered)).toBe(false);
    });
    it('explicit incomplete status dominates contradictory complete true', () => {
      const recovered = fromOperationOutcome(external([capsule([
        { url: 'aspect', valueString: 'terminology' }, { url: 'validationComplete', valueBoolean: true },
        { url: 'validationStatus', valueString: 'incomplete' },
      ])]));
      expect(details(recovered[0]).validationComplete).toBe(false); expect(projection(recovered)).toBe(false);
    });
    const malformed = [
      ['wrong boolean type', [capsule([{ url: 'validationComplete', valueBoolean: 'false' }])]],
      ['wrong value choice', [capsule([{ url: 'validationComplete', valueString: 'false' }])]],
      ['both value choices', [capsule([{ url: 'validationComplete', valueBoolean: false, valueString: 'false' }])]],
      ['nested and primitive value', [capsule([{ url: 'validationComplete', valueBoolean: false, extension: [] }])]],
      ['duplicate fields', [capsule([{ url: 'validationComplete', valueBoolean: false }, { url: 'validationComplete', valueBoolean: true }])]],
      ['duplicate containers', [capsule([{ url: 'validationComplete', valueBoolean: false }]), capsule([{ url: 'validationComplete', valueBoolean: true }])]],
      ['nonarray children', [{ url: metadataUrl, extension: {} }]],
      ['container primitive plus children', [{ url: metadataUrl, valueBoolean: true, extension: [{ url: 'validationComplete', valueBoolean: false }] }]],
      ['empty container', [capsule([])]],
      ['invalid raw severity', [capsule([{ url: 'rawSeverity', valueString: 'not-a-severity' }])]],
      ['invalid disposition', [capsule([{ url: 'disposition', valueString: 'discard-error' }])]],
      ['object payload in identity', [capsule([{ url: 'id', valueString: { resourceType: 'Patient' } }])]],
      ['complete boolean alone', [capsule([{ url: 'validationComplete', valueBoolean: true }])]],
      ['nonarray recognized container', capsule([{ url: 'validationComplete', valueBoolean: false }])],
    ] as const;
    it.each(malformed)('malformed recognized %s becomes unverified metadata', (_name, extension) => {
      const recovered = fromOperationOutcome(external(extension));
      expect(details(recovered[0])).toMatchObject({ validationComplete: false, validationStatus: 'incomplete' });
      expect(recovered[0].severity).toBe('info'); expect(projection(recovered)).toBe(false);
    });
    it('malformed FHIR severity cannot become complete-valid through metadata', () => {
      const recovered = fromOperationOutcome(external([capsule([
        { url: 'aspect', valueString: 'terminology' }, { url: 'validationComplete', valueBoolean: true },
      ])], 'unexpected'));
      expect(details(recovered[0]).validationComplete).toBe(false); expect(projection(recovered)).toBe(false);
    });
    it('ordinary external HAPI/MII issue semantics remain severity-compatible', () => {
      for (const severity of ['fatal', 'error', 'warning', 'information']) {
        const recovered = fromOperationOutcome(external([{ url: 'https://other.test/extension', valueBoolean: false }], severity));
        expect(recovered[0].severity).toBe(severity === 'information' ? 'info' : severity);
        expect(recovered[0].details).toBeUndefined();
      }
    });
  });

  describe('OperationOutcome neutral empty/unavailable output', () => {
    for (const input of [[], { isValid: true, issues: [] }, { isValid: false, issues: [] }, null, { isValid: true }]) {
      it(`empty detailed/issue input ${JSON.stringify(input)} makes no complete-valid claim`, () => {
        const outcome = Array.isArray(input) ? toOperationOutcome(input) : detailedResultToOperationOutcome(input);
        expect(outcome.issue).toHaveLength(1); expect(outcome.issue[0]).toMatchObject({ severity: 'information', code: 'informational' });
        const recovered = fromOperationOutcome(outcome); expect(details(recovered[0]).validationComplete).toBe(false);
        expect(projection(recovered, 'structural')).toBe(false);
      });
    }
    for (const input of [null, undefined, 42, { issue: 'invalid' }, { resourceType: 'OperationOutcome', issue: [] }]) {
      it(`unavailable inverse input ${JSON.stringify(input)} remains unverified`, () => {
        const recovered = fromOperationOutcome(input); expect(recovered).toHaveLength(1);
        expect(details(recovered[0]).validationComplete).toBe(false); expect(recovered[0].severity).toBe('information');
      });
    }
    it('discarded malformed entries cannot upgrade explicit complete evidence', () => {
      const outcome = toOperationOutcome([{ ...base, details: { validationComplete: true } }]);
      const recovered = fromOperationOutcome({ ...outcome, issue: [...outcome.issue, null] });
      expect(recovered).toHaveLength(1); expect(details(recovered[0]).validationComplete).toBe(false);
    });
  });


  describe('OperationOutcome malformed evidence boundaries', () => {
    it.each([
      { issues: [{}], isValid: true },
      { issues: [{ aspect: 'structural', severity: 'unexpected', message: 'Synthetic diagnostic' }], isValid: true },
      { issues: [{ aspect: 'structural', severity: 'information', details: { validationComplete: 'true' } }], isValid: true },
      { issues: [{ aspect: 'structural', severity: 'information', details: { validationStatus: 'not-a-status' } }], isValid: true },
      { issues: [{ ...base, details: { validationComplete: true } }, null], isValid: true },
    ])('malformed host evidence remains unverified: %j', input => {
      const recovered = fromOperationOutcome(detailedResultToOperationOutcome(input));
      expect(recovered).toHaveLength(1);
      expect(details(recovered[0]).validationComplete).toBe(false);
    });
    it('missing mandatory FHIR issue code does not claim completeness', () => {
      const recovered = fromOperationOutcome({ resourceType: 'OperationOutcome', issue: [{ severity: 'information' }] });
      expect(details(recovered[0]).validationComplete).toBe(false);
    });
    it('unknown metadata field does not silently vouch for a recognized capsule', () => {
      const recovered = fromOperationOutcome(external([capsule([
        { url: 'aspect', valueString: 'terminology' }, { url: 'validationComplete', valueBoolean: true },
        { url: 'unexpected', valueString: 'unchecked evidence' },
      ])]));
      expect(details(recovered[0]).validationComplete).toBe(false);
    });
  });


  it('complete true plus an aspect does not vouch for absent executed Records issue evidence', () => {
    const recovered = fromOperationOutcome(external([capsule([
      { url: 'aspect', valueString: 'terminology' }, { url: 'validationComplete', valueBoolean: true },
    ])]));
    expect(details(recovered[0]).validationComplete).toBe(false); expect(projection(recovered)).toBe(false);
  });


  it('internal info alias is not a valid complete FHIR issue severity', () => {
    const outcome = toOperationOutcome([{ ...base, code: 'terminology-known-local-member', details: { validationComplete: true } }]);
    const recovered = fromOperationOutcome({ ...outcome, issue: [{ ...outcome.issue[0], severity: 'info' }] });
    expect(recovered[0].severity).toBe('info'); expect(details(recovered[0]).validationComplete).toBe(false);
  });
});

describe("patient-narrative-publication", () => {
  function settings(overrides: Partial<ValidationSettings> = {}): ValidationSettings {
    const baseline = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
    if (!baseline.packageDownload) throw new Error('Maintained R4 defaults must declare package download policy');
    return {
      ...baseline,
      terminologyServers: [],
      terminologyResolution: { ...baseline.terminologyResolution, strategy: 'local-only' },
      profileSources: { simplifier: false, packageRegistry: false },
      packageDownload: { ...baseline.packageDownload, autoDownload: false },
      ...overrides,
    };
  }

  function narrativeIssues(issues: ValidationIssue[]): ValidationIssue[] {
    expect(issues.some(issue => ['profile-not-found', 'profile-not-resolved'].includes(issue.code ?? ''))).toBe(false);
    return issues.filter(issue => issue.code === 'dom-6');
  }

  function expectPublishedDetails(published: ValidationIssue, raw: ValidationIssue) {
    const { causalEvidence, ...details } = narrativeDetails(published);
    expect(details).toEqual(raw.details);
    expect(causalEvidence).toMatchObject({ code: 'dom-6', ruleId: 'dom-6', path: 'Patient.text' });
  }

  function expectCanonical(issues: ValidationIssue[], severity: 'information' | 'warning', type = 'Patient') {
    const narrative = narrativeIssues(issues);
    expect(narrative).toHaveLength(1);
    expect(narrative[0]).toMatchObject({
      code: 'dom-6', ruleId: 'dom-6', severity, resourceType: type,
      path: `${type}.text`, profile: `http://hl7.org/fhir/StructureDefinition/${type}`,
      details: { constraintKey: 'dom-6', expression: NARRATIVE_EXPRESSION, originalSeverity: 'warning' },
    });
    expect(narrativeDetails(narrative[0]).bestPractice).not.toBe(true);
    return narrative[0];
  }

  describe('Patient narrative publication through real single and batch owners', () => {
    let validator: RecordsValidator;
    let packageRoot: string;
    beforeAll(async () => {
      packageRoot = await createIsolatedConstraintStore(narrativePublicationDefinitions());
      validator = new RecordsValidator({ packageCachePath: packageRoot, bundledProfilesPath: packageRoot,
        terminologyPackageDirectories: [], prewarmProfileSource: false, enableCaching: false, strictMode: false, timeout: 30_000, autoDownload: false });
      validator.configureTerminologyResolution({
        strategy: 'local-only', serverUrl: undefined,
        serverDelegation: { expandValueSets: false, validateCodes: false, cacheResults: true, cacheTTLSeconds: 3600 },
      });
      await validator.waitForInitialization();
      await expectIsolatedConstraintProfilesLoaded(validator, narrativePublicationDefinitions());
    }, 120_000);
    afterAll(async () => { await removeIsolatedConstraintStore(packageRoot); });

    async function both(
      resource: Record<string, unknown>, release: 'R4' | 'R5' = 'R4',
      effective = settings(), aspects: Array<'structural' | 'profile'> = ['structural', 'profile'],
    ) {
      const profile = `http://hl7.org/fhir/StructureDefinition/${resource.resourceType}`;
      const single = await validator.validate(resource, profile, release, effective);
      const results = await validator.validateBatch([resource], {
        fhirVersion: release, profileUrl: profile, maxConcurrency: 1, aspects, settings: effective,
      });
      const batch = results.get(resource);
      expect(batch).toBeDefined();
      if (!batch || Array.isArray(batch)) throw new Error('Expected actual multi-aspect result');
      return { single, batch: batch.aspects.flatMap(aspect => aspect.issues), raw: batch.aspects.flatMap(aspect => aspect.evidenceIssues ?? []) };
    }

    it.each(['R4', 'R5'] as const)('publishes one canonical occurrence under default and warning policies for %s', async release => {
      for (const configured of [undefined, 'info', 'warning'] as const) {
        const resource = { ...patientWithoutNarrative, id: `narrative-${release}-${configured ?? 'default'}` };
        const result = await both(resource, release, settings({ bestPracticeSeverity: configured }));
        const severity = configured === 'warning' ? 'warning' : 'information';
        expectCanonical(result.single, severity);
        expectCanonical(result.batch, severity);
        expect(narrativeIssues(result.raw)).toHaveLength(2);
      }
    }, 120_000);

    it('keeps the real ProfileExecutor return intact and retains its identity at publication', async () => {
      const original = ProfileExecutor.prototype.validate;
      const observed: Array<{ issues: ValidationIssue[]; bytes: string }> = [];
      const spy = vi.spyOn(ProfileExecutor.prototype, 'validate').mockImplementation(async function (this: ProfileExecutor, ...args) {
        const issues: ValidationIssue[] = await Reflect.apply(original, this, args);
        observed.push({ issues, bytes: JSON.stringify(issues) });
        return issues;
      });
      try {
        const result = await both({ ...patientWithoutNarrative, id: 'raw-owner-preserved' });
        const rawCanonical = observed.flatMap(row => row.issues).filter(issue => issue.code === 'dom-6');
        expect(rawCanonical).toHaveLength(2);
        expect(rawCanonical.every(issue => issue.severity === 'warning' && issue.ruleId === 'dom-6')).toBe(true);
        for (const row of observed) expect(JSON.stringify(row.issues)).toBe(row.bytes);
        for (const [index, published] of [expectCanonical(result.single, 'information'), expectCanonical(result.batch, 'information')].entries()) {
          const raw = rawCanonical[index];
          expect(published.id).toBe(raw.id);
          expectPublishedDetails(published, raw);
        }
      } finally {
        spy.mockRestore();
      }
    }, 120_000);

    it('retains a real strict canonical error beside generated advice on single and batch validation', async () => {
      const strictValidator = new RecordsValidator({
        packageCachePath: packageRoot, bundledProfilesPath: packageRoot, terminologyPackageDirectories: [], prewarmProfileSource: false,
        enableCaching: false, strictMode: true, timeout: 30_000, autoDownload: false,
      });
      strictValidator.configureTerminologyResolution({
        strategy: 'local-only', serverUrl: undefined,
        serverDelegation: { expandValueSets: false, validateCodes: false, cacheResults: true, cacheTTLSeconds: 3600 },
      });
      await strictValidator.waitForInitialization();
      await expectIsolatedConstraintProfilesLoaded(strictValidator, narrativePublicationDefinitions());
      const original = ProfileExecutor.prototype.validate;
      const observed: Array<{ issues: ValidationIssue[]; bytes: string }> = [];
      const spy = vi.spyOn(ProfileExecutor.prototype, 'validate').mockImplementation(async function (this: ProfileExecutor, ...args) {
        const issues: ValidationIssue[] = await Reflect.apply(original, this, args);
        observed.push({ issues, bytes: JSON.stringify(issues) });
        return issues;
      });
      try {
        const resource = { ...patientWithoutNarrative, id: 'strict-narrative-owners' };
        const effective = settings({ validationStrictness: 'strict', bestPracticeSeverity: 'warning' });
        const single = await strictValidator.validate(resource, PATIENT_PROFILE, 'R4', effective);
        const results = await strictValidator.validateBatch([resource], {
          fhirVersion: 'R4', profileUrl: PATIENT_PROFILE, maxConcurrency: 1,
          aspects: ['structural', 'profile'], settings: effective,
        });
        const batch = results.get(resource);
        expect(batch).toBeDefined();
        if (!batch || Array.isArray(batch)) throw new Error('Expected actual multi-aspect result');
        const rawCanonical = observed.flatMap(row => row.issues).filter(issue => issue.code === 'dom-6');
        expect(rawCanonical).toHaveLength(2);
        expect(rawCanonical.every(issue => issue.severity === 'error' && narrativeDetails(issue).escalated === true)).toBe(true);
        for (const row of observed) expect(JSON.stringify(row.issues)).toBe(row.bytes);
        for (const [index, issues] of [single, batch.aspects.flatMap(aspect => aspect.issues)].entries()) {
          const narrative = narrativeIssues(issues);
          expect(narrative).toHaveLength(2);
          const canonical = narrative.find(issue => issue.ruleId === 'dom-6');
          const generated = narrative.find(issue => narrativeDetails(issue).bestPractice === true);
          expect(canonical).toMatchObject({
            severity: 'error', ruleId: 'dom-6', path: 'Patient.text', profile: PATIENT_PROFILE,
            details: { escalated: true, originalSeverity: 'warning', expression: NARRATIVE_EXPRESSION },
          });
          expect(generated).toMatchObject({ severity: 'warning', path: 'Patient.text', details: { bestPractice: true } });
          const raw = rawCanonical[index];
          expect(canonical?.id).toBe(raw.id);
          expectPublishedDetails(canonical!, raw);
        }
        expect(narrativeIssues(batch.aspects.flatMap(aspect => aspect.evidenceIssues ?? []))).toHaveLength(2);
      } finally {
        spy.mockRestore();
      }
    }, 120_000);

    it('preserves the canonical owner when generated advice is disabled', async () => {
      const result = await both({ ...patientWithoutNarrative, id: 'advice-disabled' }, 'R4', settings({ enableBestPracticeChecks: false }));
      expectCanonical(result.single, 'information');
      expectCanonical(result.batch, 'information');
      expect(narrativeIssues(result.raw)).toHaveLength(1);
    }, 120_000);

    it('preserves generated advice on single validate when the profile owner is disabled', async () => {
      const result = await validator.validate(
        { ...patientWithoutNarrative, id: 'profile-disabled' }, PATIENT_PROFILE, 'R4', settings({
          aspects: {
            ...DEFAULT_VALIDATION_SETTINGS_R4.aspects,
            profile: { enabled: false, engine: 'records', severity: 'inherit' },
          },
        }),
      );
      const narrative = narrativeIssues(result);
      expect(narrative).toHaveLength(1);
      expect(narrative[0]).toMatchObject({ severity: 'information', details: { bestPractice: true } });
      expect(narrative[0].ruleId).toBeUndefined();
    }, 120_000);

    it('preserves batch semantic aspect projection after dependency execution', async () => {
      const resource = { ...patientWithoutNarrative, id: 'selected-owner' };
      for (const aspect of ['structural', 'profile'] as const) {
        const results = await validator.validateBatch([resource], {
          fhirVersion: 'R4', profileUrl: PATIENT_PROFILE, maxConcurrency: 1,
          aspects: [aspect], settings: settings(),
        });
        const result = results.get(resource);
        expect(result).toBeDefined();
        if (!result || Array.isArray(result)) throw new Error('Expected actual multi-aspect result');
        expect(result.aspects.every(selected => selected.aspect === aspect)).toBe(true);
        const issues = result.aspects.flatMap(selected => selected.issues);
        if (aspect === 'structural') expectCanonical(issues, 'information');
        else expect(narrativeIssues(issues)).toHaveLength(0);
      }
    }, 120_000);

    it('does not invent a failed canonical constraint for existing empty or whitespace div', async () => {
      for (const div of ['', '   ', '<div xmlns="http://www.w3.org/1999/xhtml">Test</div>']) {
        const result = await both({ ...patientWithoutNarrative, id: `div-${div.length}`, text: { status: 'generated', div } });
        for (const issues of [result.single, result.batch]) {
          const narrative = narrativeIssues(issues);
          expect(narrative).toHaveLength(0);
          if (div === '') expect(issues.some(issue => issue.code === 'narrative-missing-div')).toBe(true);
        }
        if (div === '') {
          const advice = narrativeIssues(result.raw);
          expect(advice).toHaveLength(1);
          expect(advice[0]).toMatchObject({ details: { bestPractice: true } });
          expect(advice[0].ruleId).toBeUndefined();
        }
      }
    }, 120_000);

    it('preserves Condition and Observation canonical narrative constraints', async () => {
      for (const resource of [
        { resourceType: 'Condition', id: 'condition-narrative', code: { text: 'Test' }, subject: { reference: 'Patient/test' } },
        { resourceType: 'Observation', id: 'observation-narrative', status: 'final', code: { text: 'Test' } },
      ]) {
        const result = await both(resource);
        expectCanonical(result.single, 'information', resource.resourceType);
        expectCanonical(result.batch, 'information', resource.resourceType);
      }
    }, 120_000);

    it('preserves distinct indexed Patient occurrences in a recursively validated Bundle', async () => {
      const resource = {
        resourceType: 'Bundle', id: 'narrative-occurrences', type: 'collection',
        entry: ['first', 'second'].map(id => ({
          fullUrl: `urn:uuid:${id}`, resource: { ...patientWithoutNarrative, id },
        })),
      };
      const result = await both(resource);
      for (const issues of [result.single, result.batch]) {
        const narrative = narrativeIssues(issues);
        expect(narrative).toHaveLength(2);
        expect(narrative.every(issue => issue.ruleId === 'dom-6')).toBe(true);
        expect(new Set(narrative.map(issue => issue.path)).size).toBe(2);
        expect(narrative.some(issue => issue.path?.includes('entry[0]'))).toBe(true);
        expect(narrative.some(issue => issue.path?.includes('entry[1]'))).toBe(true);
      }
    }, 120_000);
  });
});

describe("structure-profile-validation", () => {
  const PROFILE_URL = 'http://example.org/StructureDefinition/test-patient';

  function createDeps(structureDef: unknown, requiredFieldIssues: ValidationIssue[] = []) {
    return {
      sdLoader: {
        loadProfile: vi.fn().mockResolvedValue(structureDef),
      },
      profileCache: {
        get: vi.fn().mockReturnValue(null),
        set: vi.fn(),
      },
      snapshotGenerator: {
        generateSnapshot: vi.fn(),
      },
      structuralExecutor: {
        validateRequiredFields: vi.fn().mockResolvedValue(requiredFieldIssues),
      },
    };
  }

  describe('structure profile validation', () => {
    it('returns no issues when the profile cannot be loaded', async () => {
      const deps = createDeps(null);

      await expect(validateStructureProfile(
        { resourceType: 'Patient' },
        PROFILE_URL,
        'R4',
        deps as never,
      )).resolves.toEqual([]);
      expect(deps.structuralExecutor.validateRequiredFields).not.toHaveBeenCalled();
    });

    it('retains the mismatch without claiming base validation when the base is unavailable', async () => {
      const deps = createDeps({
        resourceType: 'StructureDefinition',
        url: PROFILE_URL,
        type: 'Observation',
        snapshot: { element: [{ id: 'Observation', path: 'Observation' }] },
      });
      deps.sdLoader.loadProfile.mockResolvedValueOnce({
        resourceType: 'StructureDefinition',
        url: PROFILE_URL,
        type: 'Observation',
        snapshot: { element: [{ id: 'Observation', path: 'Observation' }] },
      }).mockResolvedValue(null);

      const issues = await validateStructureProfile(
        { resourceType: 'Patient' },
        PROFILE_URL,
        'R4',
        deps as never,
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'structural-resource-type-mismatch',
        path: 'meta.profile',
        details: {
          profile: PROFILE_URL,
          profileResourceType: 'Observation',
          resourceType: 'Patient',
          validatedAgainstBase: false,
          validationComplete: false,
        },
      }));
      expect(deps.structuralExecutor.validateRequiredFields).not.toHaveBeenCalled();
      expect(issues[0].message).not.toContain('validated against base Patient instead');
    });

    it('combines required-field and choice-property issues for a compatible profile', async () => {
      const requiredIssue = {
        id: 'required-issue',
        severity: 'error',
        category: 'structural',
          aspect: 'structural',
        code: 'required-field',
        message: 'Required field is missing',
      } as ValidationIssue;
      const resource = {
        resourceType: 'Group',
        characteristic: [{ value: true }],
      };
      const structureDef = {
        resourceType: 'StructureDefinition',
        url: PROFILE_URL,
        type: 'Group',
        snapshot: {
          element: [{
            id: 'Group.characteristic.value[x]',
            path: 'Group.characteristic.value[x]',
            type: [{ code: 'boolean' }],
          }],
        },
      };
      const deps = createDeps(structureDef, [requiredIssue]);

      const issues = await validateStructureProfile(
        resource,
        PROFILE_URL,
        'R5',
        deps as never,
      );

      expect(issues[0]).toBe(requiredIssue);
      expect(issues[1]).toMatchObject({
        code: 'structural-unknown-element',
        path: 'Group.characteristic[0].value',
      });
      expect(deps.structuralExecutor.validateRequiredFields).toHaveBeenCalledWith(
        resource,
        structureDef,
        PROFILE_URL,
        expect.any(Function),
        'R5',
      );
    });
  });

  const coreDefinition = (type: string): StructureDefinition => ({
    resourceType: 'StructureDefinition', url: 'http://hl7.org/fhir/StructureDefinition/' + type,
    name: type, status: 'active', kind: 'resource', type, abstract: type === 'DomainResource',
    fhirVersion: '4.0.1', snapshot: { element: [{ id: type, path: type }] },
  });

  describe('declared abstract profile in the targeted structure path', () => {
    it('runs the actual Bundle base required-field rule after the mismatch', async () => {
      const domain = coreDefinition('DomainResource');
      const bundle = coreDefinition('Bundle');
      bundle.snapshot!.element.push({ id: 'Bundle.type', path: 'Bundle.type', min: 1, max: '1', type: [{ code: 'code' }] });
      const sdLoader = { loadProfile: vi.fn(async (url: string) => url === domain.url ? domain : bundle),
        getBaseResourceType: (url: string) => url.split('/').at(-1) };
      const executor = new StructuralExecutor(sdLoader as never);
      const executed = vi.spyOn(executor, 'validateRequiredFields');
      const resource = { resourceType: 'Bundle', meta: { profile: [domain.url] } };
      const issues = await validateStructureProfile(resource, domain.url, 'R4', {
        sdLoader: sdLoader as never, profileCache: { get: () => null, set: () => {} } as never,
        snapshotGenerator: {} as never, structuralExecutor: executor,
      });
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'structural-resource-type-mismatch', path: 'meta.profile', severity: 'error',
      }));
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'required-element-missing', path: 'Bundle.type', profile: bundle.url,
      }));
      expect(executed).toHaveBeenCalledExactlyOnceWith(resource, bundle, bundle.url, expect.any(Function), 'R4');
      expect(sdLoader.loadProfile.mock.calls.map(([url]) => url)).toEqual([domain.url, bundle.url]);
    });

    it('keeps the established mismatch when loading the base throws', async () => {
      const domain = coreDefinition('DomainResource');
      const deps = createDeps(domain);
      deps.sdLoader.loadProfile.mockResolvedValueOnce(domain).mockRejectedValue(new Error('Synthetic base store failure'));
      const issues = await validateStructureProfile({ resourceType: 'Bundle' }, domain.url, 'R4', deps as never);
      expect(issues).toContainEqual(expect.objectContaining({ code: 'structural-resource-type-mismatch',
        details: expect.objectContaining({ validatedAgainstBase: false, validationComplete: false }) }));
      expect(issues).toContainEqual(expect.objectContaining({ code: 'profile-unreadable',
        details: expect.objectContaining({ validationStatus: 'incomplete' }) }));
      expect(deps.structuralExecutor.validateRequiredFields).not.toHaveBeenCalled();
    });

    it.each(['wrong-type', 'wrong-canonical', 'empty', 'abstract', 'wrong-kind', 'wrong-family'] as const)(
      'does not execute an unusable %s returned base', async reason => {
        const domain = coreDefinition('DomainResource');
        const base = coreDefinition('Bundle');
        if (reason === 'wrong-type') base.type = 'DomainResource';
        if (reason === 'wrong-canonical') base.url = 'https://example.test/OtherBundle';
        if (reason === 'empty') base.snapshot = { element: [] };
        if (reason === 'abstract') base.abstract = true;
        if (reason === 'wrong-kind') base.kind = 'complex-type';
        if (reason === 'wrong-family') base.fhirVersion = '5.0.0';
        const deps = createDeps(domain);
        deps.sdLoader.loadProfile.mockResolvedValueOnce(domain).mockResolvedValue(base);
        const issues = await validateStructureProfile({ resourceType: 'Bundle' }, domain.url, 'R4', deps as never);
        expect(issues).toHaveLength(1);
        expect(issues[0]).toMatchObject({ code: 'structural-resource-type-mismatch',
          details: { validatedAgainstBase: false, validationComplete: false } });
        expect(deps.structuralExecutor.validateRequiredFields).not.toHaveBeenCalled();
      },
    );

    it('validates base required elements for a differential-less constraint profile with baseDefinition (Fix #70)', async () => {
      const baseComposition = coreDefinition('Composition');
      baseComposition.snapshot!.element.push(
        { id: 'Composition.status', path: 'Composition.status', min: 1, max: '1', type: [{ code: 'code' }] },
        { id: 'Composition.type', path: 'Composition.type', min: 1, max: '1', type: [{ code: 'CodeableConcept' }] },
        { id: 'Composition.date', path: 'Composition.date', min: 1, max: '1', type: [{ code: 'dateTime' }] },
        { id: 'Composition.author', path: 'Composition.author', min: 1, max: '*', type: [{ code: 'Reference' }] },
        { id: 'Composition.title', path: 'Composition.title', min: 1, max: '1', type: [{ code: 'string' }] },
      );
      const aliasComposition: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'https://example.test/StructureDefinition/AliasComposition',
        name: 'AliasComposition',
        status: 'draft',
        kind: 'resource',
        type: 'Composition',
        abstract: false,
        fhirVersion: '4.0.1',
        baseDefinition: baseComposition.url,
        derivation: 'constraint',
      };
      const sdLoader = {
        loadProfile: vi.fn(async (url: string) => (url === aliasComposition.url ? aliasComposition : baseComposition)),
        loadReferencedProfile: vi.fn(async (url: string) => (url === aliasComposition.url ? aliasComposition : baseComposition)),
        getBaseResourceType: (url: string) => url.split('/').at(-1),
      };
      const executor = new StructuralExecutor(sdLoader as never);
      const issues = await validateStructureProfile(
        { resourceType: 'Composition', meta: { profile: [aliasComposition.url] } },
        aliasComposition.url,
        'R4',
        {
          sdLoader: sdLoader as never,
          profileCache: { get: () => null, set: () => {} } as never,
          snapshotGenerator: new SnapshotGenerator(sdLoader as never),
          structuralExecutor: executor,
        },
      );

      const missingPaths = issues
        .filter((issue) => issue.code === 'required-element-missing')
        .map((issue) => issue.path);
      expect(missingPaths).toEqual([
        'Composition.status',
        'Composition.type',
        'Composition.date',
        'Composition.author',
        'Composition.title',
      ]);
    });
  });
});

describe("target-profile-conformance", () => {
  const SPECIAL_PATIENT = 'http://example.org/StructureDefinition/special-patient|1.0.0';
  const OTHER_PATIENT = 'http://example.org/StructureDefinition/not-this-patient';
  const CORE_PATIENT = 'http://hl7.org/fhir/StructureDefinition/Patient';

  const profileWithSubject = (targetProfile: string[]): StructureDefinition => ({
    resourceType: 'StructureDefinition',
    url: 'http://example.org/StructureDefinition/obs-profiled-subject',
    name: 'ObsProfiledSubject',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Observation',
    snapshot: {
      element: [
        { id: 'Observation', path: 'Observation' },
        { id: 'Observation.subject', path: 'Observation.subject', type: [{ code: 'Reference', targetProfile }] } as any,
        { id: 'Observation.performer', path: 'Observation.performer', type: [{ code: 'Reference', targetProfile: ['http://hl7.org/fhir/StructureDefinition/Practitioner'] }] } as any,
      ],
    },
  });

  const validator = new ReferenceTargetValidator();
  const observation = { resourceType: 'Observation', subject: { reference: 'urn:uuid:p1' }, performer: [{ reference: 'urn:uuid:pr1' }] };
  const patient = { resourceType: 'Patient', id: 'p1' };

  describe('ReferenceTargetValidator.collectProfiledTargetHits', () => {
    it('enumerates references with profiled targetProfiles, keeping versions and every choice', () => {
      const hits = validator.collectProfiledTargetHits(observation, profileWithSubject([SPECIAL_PATIENT, CORE_PATIENT]));
      expect(hits).toEqual([{
        path: 'Observation.subject',
        reference: 'urn:uuid:p1',
        profiles: [SPECIAL_PATIENT],
        choices: [SPECIAL_PATIENT, CORE_PATIENT].sort(),
      }]);
    });
  });

  describe('profiled target canonicals', () => {
    // KBV names its profiles with underscores.
    it('include names with underscores and dots', () => {
      const kbvPatient = 'https://fhir.kbv.de/StructureDefinition/KBV_PR_MIO_Vaccination_Patient|1.1.0';
      const hits = validator.collectProfiledTargetHits(observation, profileWithSubject([kbvPatient]));
      expect(hits.map(hit => hit.profiles)).toEqual([[kbvPatient]]);
    });
  });

  describe('validateReferenceTargetProfileConformance', () => {
    const run = (
      targetProfile: string[],
      conformsTo: ProfileConformanceCheck | undefined,
      resolve: ((reference: string) => unknown) | null = () => patient,
    ) => validateReferenceTargetProfileConformance({
      resource: observation,
      structureDef: profileWithSubject(targetProfile),
      referenceTargetValidator: validator,
      resolveReference: resolve as any,
      conformsTo,
    });

    it('reports one error naming every choice when the target conforms to none', async () => {
      const issues = await run([SPECIAL_PATIENT, OTHER_PATIENT], async () => false);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'reference-target-profile-noncompliant',
        severity: 'error',
        aspect: 'reference',
        path: 'Observation.subject',
        message: `Unable to find a profile match for urn:uuid:p1 among choices: ${OTHER_PATIENT}, ${SPECIAL_PATIENT}`,
      });
    });

    it('treats the choices as alternatives', async () => {
      const issues = await run([OTHER_PATIENT, SPECIAL_PATIENT], async (_target, profile) => profile === SPECIAL_PATIENT);
      expect(issues).toEqual([]);
    });

    // The reference validator holds the target to the core definition too when
    // it is a choice beside a profile (EU Lab's Composition|4.0.1).
    it('accepts a target the core definition among the choices accepts', async () => {
      expect(await run([SPECIAL_PATIENT, CORE_PATIENT], async (_target, profile) => profile === CORE_PATIENT)).toEqual([]);
      expect(await run([SPECIAL_PATIENT, CORE_PATIENT], async () => false)).toHaveLength(1);
    });

    it('leaves a target to its own validation when no profiled choice is made for its type', async () => {
      expect(await run([SPECIAL_PATIENT], async () => undefined)).toEqual([]);
      expect(await run([SPECIAL_PATIENT, 'http://hl7.org/fhir/StructureDefinition/Resource'], async () => false)).toEqual([]);
    });

    it.each([undefined, 'throw'] as const)('keeps an unavailable OR alternative undecided (%s)', async unknown => {
      expect(await run([SPECIAL_PATIENT, OTHER_PATIENT], async (_target, profile) => {
        if (profile === SPECIAL_PATIENT) return false;
        if (unknown === 'throw') throw new Error('unavailable');
        return undefined;
      })).toEqual([]);
    });

    it('can reject applicable profiles while ignoring profiles for another resource type', async () => {
      expect(await run([SPECIAL_PATIENT, OTHER_PATIENT], async (_target, profile) =>
        profile === SPECIAL_PATIENT ? false : 'not-applicable')).toHaveLength(1);
    });

    it('fails open on an unresolvable target, a missing resolver or check, and errors', async () => {
      expect(await run([SPECIAL_PATIENT], async () => false, () => null)).toEqual([]);
      expect(await run([SPECIAL_PATIENT], async () => false, null)).toEqual([]);
      expect(await run([SPECIAL_PATIENT], undefined)).toEqual([]);
      expect(await run([SPECIAL_PATIENT], async () => false, () => { throw new Error('resolver unavailable'); })).toEqual([]);
      expect(await run([SPECIAL_PATIENT], async () => { throw new Error('engine'); })).toEqual([]);
    });
  });

  describe('targetProfileResolver', () => {
    const local = () => patient;
    const all = () => patient;
    const recursive = (overrides: Record<string, unknown>) => ({
      recursiveReferenceValidation: { enabled: true, maxDepth: 3, validateExternal: false, validateContained: true, validateBundleEntries: true, ...overrides },
    });

    it('checks the targets the content holds by default, and fetched ones only on request', () => {
      expect(targetProfileResolver(undefined, { local, all })).toBe(local);
      expect(targetProfileResolver(recursive({}), { local, all })).toBe(local);
      expect(targetProfileResolver(recursive({ validateTargetProfiles: true }), { local, all })).toBe(all);
      expect(targetProfileResolver(recursive({ validateTargetProfiles: false }), { local, all })).toBeUndefined();
      expect(targetProfileResolver(recursive({ enabled: false }), { local, all })).toBeUndefined();
    });
  });

  describe('collectExtensionTargetHits', () => {
    // VhDir's usage-restriction extension points at a contained vhdir-restriction Consent.
    const RESTRICTION = 'http://hl7.org/fhir/uv/vhdir/StructureDefinition/vhdir-restriction';
    const USAGE_RESTRICTION = 'http://hl7.org/fhir/uv/vhdir/StructureDefinition/usage-restriction';
    const definition = {
      resourceType: 'StructureDefinition',
      url: USAGE_RESTRICTION,
      type: 'Extension',
      snapshot: { element: [{ id: 'Extension.value[x]', path: 'Extension.value[x]', type: [{ code: 'Reference', targetProfile: [RESTRICTION] }] }] },
    } as unknown as StructureDefinition;
    const restricted = { url: USAGE_RESTRICTION, valueReference: { reference: '#restrict' } };

    it('holds a reference in an extension value to the targetProfiles its definition names', async () => {
      const location = {
        resourceType: 'Location',
        telecom: [{ system: 'url' }, { system: 'phone', extension: [restricted] }],
        _status: { extension: [restricted] },
        contained: [{ resourceType: 'Consent', id: 'restrict', extension: [restricted] }],
      };
      const hits = await collectExtensionTargetHits(location, async url => (url === USAGE_RESTRICTION ? definition : null));

      expect(hits).toEqual([
        { path: 'Location.telecom[1].extension[0].valueReference', reference: '#restrict', profiles: [RESTRICTION], choices: [RESTRICTION], referencingProfile: definition },
        { path: 'Location.status.extension[0].valueReference', reference: '#restrict', profiles: [RESTRICTION], choices: [RESTRICTION], referencingProfile: definition },
      ]);
    });
  });

  describe('profileConformanceCycle (Fix #55)', () => {
    it('short-circuits active ancestor back-edges and tracks cycle hits so reuse does not leak across sibling roots', async () => {
      const tracker = createProfileConformanceCycleTracker();
      const source = { resourceType: 'Patient', id: 'p-source' };
      const relay = { resourceType: 'Patient', id: 'p-relay' };
      const profileUrl = 'http://example.test/StructureDefinition/circle|1.0';
      expect(profileConformanceCycleKey(source, profileUrl)).toBe('Patient/p-source|http://example.test/StructureDefinition/circle');

      const outer = await runWithProfileConformanceCycle(tracker, source, profileUrl, async () => {
        const inner = await runWithProfileConformanceCycle(tracker, relay, profileUrl, async () => {
          const backEdge = await runWithProfileConformanceCycle(tracker, source, profileUrl, async () => false);
          expect(backEdge).toEqual({ shortCircuited: true });
          return true;
        });
        expect(inner).toEqual({ shortCircuited: false, result: true, cycleHitOccurred: true });
        return inner;
      });

      expect(outer).toMatchObject({ shortCircuited: false, cycleHitOccurred: true });
      expect(tracker.active.size).toBe(0);
    });
  });
});
