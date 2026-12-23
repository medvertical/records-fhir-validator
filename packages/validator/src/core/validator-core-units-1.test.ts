import { createDefaultEngineValidationSettings as createDefaultValidationSettings, DEFAULT_ENGINE_VALIDATION_SETTINGS_R4 as DEFAULT_VALIDATION_SETTINGS_R4, type EngineValidationSettings as ValidationSettings } from '@records-fhir/validation-types';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProfileCache } from '../cache/profile-cache.js';
import { createValidationSourceContext } from './batch-validator.js';
import { inferCodeBasedProfiles, matchCodeInferredProfile } from './code-inferred-profiles';
import { InvariantExecutor } from './executors';
import { getPrimitiveSidecar, getResolvedPrimitiveSidecarType, isResolvedPrimitiveSidecarValue, resolveFhirSegmentValue } from './fhir-primitive-sidecar';
import { loadProfileForValidation, loadProfileWithSnapshot, type ProfileWarmupCoordinator } from './profile-loader-utils.js';
import { withSelectedProfileDefinition } from './profile-reference-package-inventory.js';
import { profileMatchesCanonical } from './sd-loader-filesystem.js';
import { isPublicProfileUrl } from './sd-loader-load';
import { checkSnapshotProfile, withSnapshotProfileChecks } from './snapshot-element-merger.js';
import { pinProfileReference, StructureDefinitionLoader } from './structure-definition-loader';
import { createValidationCanonicalAliasContext, expandContentReferenceElements, instanceElementPaths, loadContentReferenceSources, normalizeKnownStructureDefinitionCanonicalUrl, normalizeVersionedCoreStructureDefinitionUrl, urlMatchesRequestedFhirVersion, withValidationCanonicalAliases, type ElementDefinition, type StructureDefinition } from './structure-definition-types';
import { runAllAspectValidations } from './validation-orchestrator';
import { getValueAtPath } from './validation-utils';
import { ValidatorProfileAdministration, type RecordsValidatorComponents } from './validator-engine-components';
import { resolveRecordsValidatorConfig } from './validator-engine-config';
import { ValidatorRuntimeControls } from './validator-runtime-controls';
import { buildTerminologyResolutionConfig } from './validator-runtime-settings.js';
import { clearCanonicalPinCaches, lookupProfilePackageProvenance, recordProfilePackageProvenance } from '../package/canonical-pin-context';
import { setProfileSource, type ProfileSourceContext } from '../persistence/profile-source.js';
import { codeSystemCanonicalsEquivalent, normalizeKnownCodeSystemCanonical } from '../validators/code-system-validation-evidence.js';
import { TerminologyResourceValidator } from '../validators/codesystem-resource-validator';
import { TerminologySourceContexts } from '../validators/terminology-operation-cache.js';

describe("code-inferred-profiles", () => {
  describe('inferCodeBasedProfiles', () => {
    it.each([
      ['29463-7', 'bodyweight'],
      ['8302-2', 'bodyheight'],
      ['8329-5', 'bodytemp'],
      ['85354-9', 'bp'],
      ['59408-5', 'oxygensat'],
    ])('infers the core %s Observation profile', (code, profileId) => {
      expect(inferCodeBasedProfiles({
        resourceType: 'Observation',
        code: { coding: [{ system: 'http://loinc.org', code }] },
      })).toEqual([`http://hl7.org/fhir/StructureDefinition/${profileId}`]);
    });

    it('supports the reference validator SNOMED CT inference table', () => {
      expect(inferCodeBasedProfiles({
        resourceType: 'Observation',
        code: { coding: [{ system: 'http://snomed.info/sct', code: '60621009' }] },
      })).toEqual(['http://hl7.org/fhir/StructureDefinition/bmi']);
    });

    it('does not infer from a code in another system', () => {
      expect(inferCodeBasedProfiles({
        resourceType: 'Observation',
        code: { coding: [{ system: 'https://example.org/local', code: '29463-7' }] },
      })).toEqual([]);
    });

    it('uses the same first-match priority as the reference validator', () => {
      expect(inferCodeBasedProfiles({
        resourceType: 'Observation',
        code: {
          coding: [
            { system: 'http://loinc.org', code: '29463-7' },
            { system: 'http://loinc.org', code: '8310-5' },
          ],
        },
      })).toEqual(['http://hl7.org/fhir/StructureDefinition/bodytemp']);
    });
  });

  describe('matchCodeInferredProfile', () => {
    it('reports the triggering coding alongside the implied profile', () => {
      expect(matchCodeInferredProfile({
        resourceType: 'Observation',
        code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] },
      })).toEqual({
        profileUrl: 'http://hl7.org/fhir/StructureDefinition/bp',
        system: 'http://loinc.org',
        code: '8480-6',
      });
    });

    it('does not infer bp from the diastolic-only code 8462-4, matching the reference table', () => {
      // Deliberate upstream parity: the HL7 implied-profiles table lists the
      // systolic code 8480-6 but not the diastolic 8462-4.
      expect(matchCodeInferredProfile({
        resourceType: 'Observation',
        code: { coding: [{ system: 'http://loinc.org', code: '8462-4' }] },
      })).toBeNull();
    });

    it('stays aligned with inferCodeBasedProfiles for non-Observation resources', () => {
      const patient = { resourceType: 'Patient' };
      expect(matchCodeInferredProfile(patient)).toBeNull();
      expect(inferCodeBasedProfiles(patient)).toEqual([]);
    });
  });
});

describe("content-reference-elements", () => {
  describe('contentReference element expansion ownership', () => {
    it('does not reuse an expansion across independent calls', () => {
      const elements: ElementDefinition[] = [
        { id: 'Questionnaire.item', path: 'Questionnaire.item' },
        {
          id: 'Questionnaire.item.item',
          path: 'Questionnaire.item.item',
          contentReference: '#Questionnaire.item',
        },
      ];
      expect(expandContentReferenceElements(elements)).not.toContainEqual(expect.objectContaining({
        id: 'Questionnaire.item.item.linkId',
      }));

      elements.push({
        id: 'Questionnaire.item.linkId',
        path: 'Questionnaire.item.linkId',
      });

      expect(expandContentReferenceElements(elements)).toContainEqual(expect.objectContaining({
        id: 'Questionnaire.item.item.linkId',
        path: 'Questionnaire.item.item.linkId',
      }));
    });

    it('recurses into nested content only as deep as the instance goes', () => {
      const elements: ElementDefinition[] = [
        { id: 'Questionnaire.item', path: 'Questionnaire.item' },
        { id: 'Questionnaire.item.linkId', path: 'Questionnaire.item.linkId' },
        { id: 'Questionnaire.item.item', path: 'Questionnaire.item.item', contentReference: '#Questionnaire.item' },
      ];
      const questionnaire = {
        resourceType: 'Questionnaire',
        item: [{ linkId: '1', item: [{ linkId: '1.1', item: [{ linkId: '1.1.1', _linkId: {} }] }] }],
      };
      const paths = instanceElementPaths(questionnaire);

      expect(paths).toContain('Questionnaire.item.item.item.linkId');
      const expanded = expandContentReferenceElements(elements, undefined, paths).map(element => element.path);
      expect(expanded).toContain('Questionnaire.item.item.item.linkId');
      expect(expanded).not.toContain('Questionnaire.item.item.item.item.linkId');
      // A shallow instance, or none, gets the snapshot's own recursion points only.
      const shallow = instanceElementPaths({ resourceType: 'Questionnaire', item: [{ linkId: '1' }] });
      for (const instance of [shallow, undefined]) {
        expect(expandContentReferenceElements(elements, undefined, instance).map(element => element.path))
          .not.toContain('Questionnaire.item.item.item.linkId');
      }
    });

    it('takes an absolute reference to the base resource from the base, as the reference validator does', async () => {
      const base = 'http://hl7.org/fhir/StructureDefinition/Composition';
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/lab-composition',
        snapshot: { element: [
          { id: 'Composition.section', path: 'Composition.section' },
          { id: 'Composition.section.text', path: 'Composition.section.text', min: 1 },
          { id: 'Composition.section.section', path: 'Composition.section.section', contentReference: `${base}#Composition.section` },
        ] },
      } as StructureDefinition;
      const baseDefinition = {
        resourceType: 'StructureDefinition',
        url: base,
        snapshot: { element: [
          { id: 'Composition.section', path: 'Composition.section' },
          { id: 'Composition.section.text', path: 'Composition.section.text', min: 0 },
          { id: 'Composition.section.section', path: 'Composition.section.section', contentReference: '#Composition.section' },
        ] },
      } as StructureDefinition;
      const sources = await loadContentReferenceSources(profile, async url => (url === base ? baseDefinition : null));
      const nestedText = (expanded: ElementDefinition[], path: string) =>
        expanded.find(element => element.path === path)?.min;

      const instance = { resourceType: 'Composition', section: [{ section: [{ section: [{ title: 'x' }] }] }] };
      const expanded = expandContentReferenceElements(
        profile.snapshot!.element, undefined, instanceElementPaths(instance), sources,
      );
      expect(nestedText(expanded, 'Composition.section.section.text')).toBe(0);
      expect(nestedText(expanded, 'Composition.section.section.section.text')).toBe(0);
      // Without the base definition the profile's own element stands in.
      expect(nestedText(expandContentReferenceElements(profile.snapshot!.element), 'Composition.section.section.text'))
        .toBe(1);
    });

    it('resolves the absolute contentReference form emitted by profile snapshots', () => {
      const elements: ElementDefinition[] = [
        { id: 'QuestionnaireResponse.item', path: 'QuestionnaireResponse.item' },
        { id: 'QuestionnaireResponse.item.linkId', path: 'QuestionnaireResponse.item.linkId' },
        {
          id: 'QuestionnaireResponse.item.item',
          path: 'QuestionnaireResponse.item.item',
          contentReference:
            'http://hl7.org/fhir/StructureDefinition/QuestionnaireResponse#QuestionnaireResponse.item',
        },
      ];

      expect(expandContentReferenceElements(elements)).toContainEqual(expect.objectContaining({
        id: 'QuestionnaireResponse.item.item.linkId',
        path: 'QuestionnaireResponse.item.item.linkId',
      }));
    });

    it('does not copy slice-scoped constraints to the recursion point', () => {
      const elements: ElementDefinition[] = [
        { id: 'Parameters.parameter', path: 'Parameters.parameter' },
        { id: 'Parameters.parameter.value[x]', path: 'Parameters.parameter.value[x]' },
        {
          id: 'Parameters.parameter:status.value[x]',
          path: 'Parameters.parameter.value[x]',
          binding: { strength: 'required', valueSet: 'http://hl7.org/fhir/ValueSet/subscription-status' },
        },
        {
          id: 'Parameters.parameter.part',
          path: 'Parameters.parameter.part',
          contentReference: 'http://hl7.org/fhir/StructureDefinition/Parameters#Parameters.parameter',
        },
        {
          id: 'Parameters.parameter:status.part',
          path: 'Parameters.parameter.part',
          contentReference: 'http://hl7.org/fhir/StructureDefinition/Parameters#Parameters.parameter',
        },
      ];

      const expanded = expandContentReferenceElements(elements);

      expect(expanded).toContainEqual(expect.objectContaining({
        id: 'Parameters.parameter.part.value[x]',
      }));
      expect(expanded).not.toContainEqual(expect.objectContaining({
        binding: expect.objectContaining({ strength: 'required' }),
        path: 'Parameters.parameter.part.value[x]',
      }));
      expect(expanded.filter(element => element.id?.startsWith('Parameters.parameter:status.part.'))).toEqual([]);
    });

    it('lists the paths of input that contains itself or shares a value', () => {
      const concept: Record<string, unknown> = { code: 'a' };
      concept.concept = [concept];
      expect([...instanceElementPaths({ resourceType: 'CodeSystem', concept: [concept] })].sort())
        .toEqual(['CodeSystem.concept', 'CodeSystem.concept.code', 'CodeSystem.concept.concept']);
      const shared = { text: 'x' };
      expect([...instanceElementPaths({ resourceType: 'Observation', code: shared, valueCodeableConcept: shared })].sort())
        .toEqual(['Observation.code', 'Observation.code.text', 'Observation.valueCodeableConcept', 'Observation.valueCodeableConcept.text']);
    });
  });
});

describe("fhir-primitive-sidecar-boundary", () => {
  describe('FHIR primitive sidecar boundaries', () => {
    it('returns undefined for scalar and array containers', () => {
      expect(getPrimitiveSidecar(null, 'value')).toBeUndefined();
      expect(getPrimitiveSidecar([], 'value')).toBeUndefined();
      expect(resolveFhirSegmentValue(42, 'value')).toBeUndefined();
      expect(getValueAtPath('Patient', 'Patient.id')).toBeUndefined();
    });

    it('does not expose a non-string forged primitive type marker', () => {
      const value = {
        [Symbol.for('records.fhirPrimitiveSidecarValue')]: true,
        [Symbol.for('records.fhirPrimitiveSidecarType')]: 42,
      };

      expect(getResolvedPrimitiveSidecarType(value)).toBeUndefined();
    });

    it('marks a resolved sidecar without mutating the input resource', () => {
      const sidecar = Object.freeze({ extension: [{ url: 'data-absent-reason' }] });
      const resource = Object.freeze({ _valueString: sidecar });

      const resolved = resolveFhirSegmentValue(resource, 'value[x]');

      expect(resolved).not.toBe(sidecar);
      expect(isResolvedPrimitiveSidecarValue(resolved)).toBe(true);
      expect(getResolvedPrimitiveSidecarType(resolved)).toBe('string');
      expect(isResolvedPrimitiveSidecarValue(sidecar)).toBe(false);
      expect(Reflect.ownKeys(sidecar)).toEqual(['extension']);
    });
    it('preserves scalar values and resolves explicit null only with meaningful metadata', () => {
      const sidecar = { extension: [{ url: 'data-absent-reason' }] };
      for (const value of [false, 0, '']) {
        expect(resolveFhirSegmentValue({ value, _value: sidecar }, 'value')).toBe(value);
      }
      expect(resolveFhirSegmentValue({ value: null }, 'value')).toBeNull();
      expect(resolveFhirSegmentValue({ value: null, _value: {} }, 'value')).toBeNull();
      expect(isResolvedPrimitiveSidecarValue(resolveFhirSegmentValue({ value: null, _value: sidecar }, 'value'))).toBe(true);
    });

  });
});

describe("profile-reference-pins", () => {
  // Mirrors ISiP 1.0.2 -> ISiK Basismodul 2.0.x -> Basisprofil DE 1.4.0: the
  // ISiP profile's own package declares ISiK 2.0.4 while only 2.0.0 is
  // installed, and Basisprofil 1.4.0 is reachable only through ISiK.
  const ISIP_PROFILE = 'http://example.org/isip/StructureDefinition/Pflegeempfaenger';
  const ISIK_V2_PROFILE = 'http://example.org/isik/v2/StructureDefinition/Patient';
  const KVID_PROFILE = 'http://example.org/basis/StructureDefinition/identifier-kvid-10';
  const ISIP_SOURCE = { url: ISIP_PROFILE, version: '1.0.2' };

  describe('pinProfileReference', () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
      clearCanonicalPinCaches();
      await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })));
      tempDirs.length = 0;
    });

    async function createIsipStore(
      options: { basisReleases?: string[]; isikIndex?: PackageIndex } = {},
    ): Promise<string> {
      const store = await mkdtemp(path.join(tmpdir(), 'profile-reference-pins-'));
      tempDirs.push(store);
      await writePackage(store, 'example.isip', '1.0.2', { 'example.isik': '2.0.4' }, [
        { url: ISIP_PROFILE, version: '1.0.2' },
      ]);
      // Older IG packages ship no .index.json; their resource files are read.
      await writePackage(store, 'example.isik', '2.0.0', { 'example.basis': '1.4.0' }, [
        { url: ISIK_V2_PROFILE, version: '2.0.0' },
      ], options.isikIndex ?? 'none');
      await writePackage(store, 'example.isik', '4.0.3', { 'example.basis': '1.5.4' }, []);
      for (const release of options.basisReleases ?? ['1.4.0', '1.5.4']) {
        await writePackage(store, 'example.basis', release, {}, [{ url: KVID_PROFILE, version: release }]);
      }
      recordProfilePackageProvenance(ISIP_SOURCE, 'example.isip#1.0.2');
      return store;
    }

    it('does not replace the unavailable original literal dependency', async () => {
      const store = await createIsipStore();

      await expect(pinProfileReference(ISIK_V2_PROFILE, ISIP_SOURCE, { storeDirs: [store], packageVersionPins: {} }))
        .rejects.toMatchObject({ name: 'ProfileReferenceUnavailableError', receipt: { cause: 'dependency-missing' } });
    });

    it('does not read the resource files of a package whose index it cannot use', async () => {
      const store = await createIsipStore({ isikIndex: 'unreadable' });

      await expect(pinProfileReference(ISIK_V2_PROFILE, ISIP_SOURCE, { storeDirs: [store], packageVersionPins: {} }))
        .rejects.toMatchObject({ name: 'ProfileReferenceUnavailableError' });
    });

    it('keeps the original missing literal before a transitive canonical', async () => {
      const store = await createIsipStore();

      await expect(pinProfileReference(KVID_PROFILE, ISIP_SOURCE, { storeDirs: [store], packageVersionPins: {} }))
        .rejects.toMatchObject({ name: 'ProfileReferenceUnavailableError' });
    });

    it('retains unavailable dependency evidence rather than handing a bare canonical on', async () => {
      const store = await createIsipStore({ basisReleases: ['1.5.4'] });

      await expect(pinProfileReference(KVID_PROFILE, ISIP_SOURCE, { storeDirs: [store], packageVersionPins: {} }))
        .rejects.toMatchObject({ name: 'ProfileReferenceUnavailableError' });
    });

    it('follows a host package pin over the declared dependency release', async () => {
      const store = await createIsipStore();

      await expect(pinProfileReference(KVID_PROFILE, ISIP_SOURCE, {
        storeDirs: [store],
        packageVersionPins: { 'example.isik': '2.0.0', 'example.basis': '1.5.4' },
      })).resolves.toBe(`${KVID_PROFILE}|1.5.4`);
    });

    it.each(['2.0.0', '2.0.x'])('resolves a genuine installed exact/range dependency %s', async declared => {
      const store = await createIsipStore();
      await writePackage(store, 'example.isip', '1.0.2', { 'example.isik': declared }, [{ url: ISIP_PROFILE, version: '1.0.2' }]);
      await expect(pinProfileReference(KVID_PROFILE, ISIP_SOURCE, { storeDirs: [store], packageVersionPins: {} }))
        .resolves.toBe(`${KVID_PROFILE}|1.4.0`);
    });

    it('keeps references of a profile without package provenance unversioned', async () => {
      const store = await createIsipStore();

      await expect(pinProfileReference(KVID_PROFILE, { url: ISIP_PROFILE, version: '1.0.2' }, { storeDirs: [store], packageVersionPins: {} }))
        .resolves.toBe(KVID_PROFILE);
      await expect(pinProfileReference(KVID_PROFILE, undefined, { storeDirs: [store], packageVersionPins: {} }))
        .resolves.toBe(KVID_PROFILE);
    });

    it('retains authority for versioned IG references while exempting core canonicals', async () => {
      const store = await createIsipStore();
      const scope = { storeDirs: [store], packageVersionPins: {} };

      await expect(pinProfileReference(`${KVID_PROFILE}|1.5.4`, ISIP_SOURCE, scope))
        .rejects.toMatchObject({ name: 'ProfileReferenceUnavailableError' });
      await expect(pinProfileReference('http://hl7.org/fhir/StructureDefinition/Patient', ISIP_SOURCE, scope))
        .resolves.toBe('http://hl7.org/fhir/StructureDefinition/Patient');
    });
  });

  type PackageIndex = 'valid' | 'none' | 'unreadable';

  async function writePackage(
    store: string,
    name: string,
    version: string,
    dependencies: Record<string, string>,
    profiles: Array<{ url: string; version: string }>,
    index: PackageIndex = 'valid',
  ): Promise<void> {
    const packageDir = path.join(store, `${name}#${version}`, 'package');
    await mkdir(packageDir, { recursive: true });
    await writeFile(path.join(packageDir, 'package.json'), JSON.stringify({
      name,
      version,
      fhirVersions: ['4.0.1'],
      dependencies: { 'hl7.fhir.r4.core': '4.0.1', ...dependencies },
    }));
    const files = profiles.map((profile, position) => ({
      filename: `StructureDefinition-${position}.json`,
      resource: { resourceType: 'StructureDefinition', url: profile.url, version: profile.version },
    }));
    for (const file of files) {
      await writeFile(path.join(packageDir, file.filename), JSON.stringify(file.resource));
    }
    if (index === 'none') return;
    await writeFile(path.join(packageDir, '.index.json'), index === 'unreadable' ? '{"files": [' : JSON.stringify({
      'index-version': 2,
      files: files.map(file => ({ filename: file.filename, resourceType: 'StructureDefinition', ...file.resource })),
    }));
  }
});

describe("profile-snapshot-loading", () => {
  const PROFILE_URL = 'https://example.org/StructureDefinition/PackageDiffPatient';

  function makeDifferentialProfile(
    packageRef: string,
    packageDir: string,
    minActive = 1,
  ): StructureDefinition {
    const sd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      id: 'package-diff-patient',
      url: PROFILE_URL,
      version: '1.0.0',
      name: 'PackageDiffPatient',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      fhirVersion: '4.0.1',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
      derivation: 'constraint',
      differential: {
        element: [
          { id: 'Patient', path: 'Patient' },
          { id: 'Patient.active', path: 'Patient.active', min: minActive, max: '1' },
        ],
      },
    };
    recordProfilePackageProvenance(sd, packageRef, packageDir);
    return sd;
  }

  describe('ensureSnapshot package-sourced profile caching', () => {
    it.each(['loadProfileWithSnapshot', 'loadProfileForValidation'] as const)(
      '%s caches package-sourced snapshots with sourceKey and isolates distinct sourceKeys',
      async (api) => {
        const profileCache = new ProfileCache(true, 64);
        const scopeOwner = {};
        const fromPkgA = makeDifferentialProfile('example.pkg#1.0.0', '/packages/store-a/example.pkg#1.0.0/package', 1);
        const fromPkgB = makeDifferentialProfile('example.pkg#1.0.0', '/packages/store-b/example.pkg#1.0.0/package', 0);

        let currentProfile = fromPkgA;
        const sdLoader = {
          loadProfile: vi.fn(async () => currentProfile),
          getDependencyCaptureScope: () => scopeOwner,
        };
        const snapshotGenerator = {
          generateSnapshot: vi.fn(async (sd: StructureDefinition) => [
            { id: 'Patient', path: 'Patient', min: 0, max: '*' },
            ...(sd.differential?.element.slice(1) ?? []),
          ]),
        };

        const load = () => api === 'loadProfileWithSnapshot'
          ? loadProfileWithSnapshot(sdLoader as never, profileCache, snapshotGenerator as never, PROFILE_URL, 'R4')
          : loadProfileForValidation(sdLoader as never, snapshotGenerator as never, PROFILE_URL, 'R4', profileCache);

        // First load for package A generates the snapshot.
        const firstA = await load();
        expect(firstA?.snapshot?.element).toHaveLength(2);
        expect(firstA?.snapshot?.element[1]?.min).toBe(1);
        expect(snapshotGenerator.generateSnapshot).toHaveBeenCalledTimes(1);

        // Repeated load for the same package-sourced definition hits ProfileCache without regenerating.
        const secondA = await load();
        expect(secondA).toBe(firstA);
        expect(snapshotGenerator.generateSnapshot).toHaveBeenCalledTimes(1);

        // Different sourceKey (different package directory / content) is isolated and generates its own snapshot.
        currentProfile = fromPkgB;
        const firstB = await load();
        expect(firstB).not.toBe(firstA);
        expect(firstB?.snapshot?.element[1]?.min).toBe(0);
        expect(snapshotGenerator.generateSnapshot).toHaveBeenCalledTimes(2);

        // Both sourceKeys remain cached independently.
        const secondB = await load();
        expect(secondB).toBe(firstB);
        currentProfile = fromPkgA;
        const thirdA = await load();
        expect(thirdA).toBe(firstA);
        expect(snapshotGenerator.generateSnapshot).toHaveBeenCalledTimes(2);
      },
    );

    it.each(['loadProfileWithSnapshot', 'loadProfileForValidation'] as const)(
      '%s generates and caches a snapshot when a constraint profile has baseDefinition but no differential (Fix #70)',
      async (api) => {
        const profileCache = new ProfileCache(true, 64);
        const scopeOwner = {};
        const aliasProfile: StructureDefinition = {
          resourceType: 'StructureDefinition',
          id: 'alias-comp',
          url: 'https://example.org/StructureDefinition/AliasComposition',
          version: '1.0.0',
          name: 'AliasComposition',
          status: 'draft',
          kind: 'resource',
          abstract: false,
          type: 'Composition',
          fhirVersion: '4.0.1',
          baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Composition',
          derivation: 'constraint',
        };
        const sdLoader = {
          loadProfile: vi.fn(async () => aliasProfile),
          getDependencyCaptureScope: () => scopeOwner,
        };
        const snapshotGenerator = {
          generateSnapshot: vi.fn(async () => [
            { id: 'Composition', path: 'Composition', min: 0, max: '*' },
            { id: 'Composition.status', path: 'Composition.status', min: 1, max: '1', type: [{ code: 'code' }] },
          ]),
        };

        const load = () => api === 'loadProfileWithSnapshot'
          ? loadProfileWithSnapshot(sdLoader as never, profileCache, snapshotGenerator as never, aliasProfile.url, 'R4')
          : loadProfileForValidation(sdLoader as never, snapshotGenerator as never, aliasProfile.url, 'R4', profileCache);

        const first = await load();
        expect(first?.snapshot?.element).toHaveLength(2);
        expect(snapshotGenerator.generateSnapshot).toHaveBeenCalledTimes(1);

        const second = await load();
        expect(second).toBe(first);
        expect(snapshotGenerator.generateSnapshot).toHaveBeenCalledTimes(1);
      },
    );
  });
});

describe("remote-profile-url-policy", () => {
  describe('isPublicProfileUrl', () => {
    it.each([
      'https://fhir.example.org/StructureDefinition/Patient',
      'https://fcorp.example/StructureDefinition/Patient',
      'http://hl7.org/fhir/StructureDefinition/Patient|4.0.1',
    ])('accepts a syntactically public canonical', canonical => {
      expect(isPublicProfileUrl(canonical)).toBe(true);
    });

    it.each([
      'urn:uuid:profile',
      'https://localhost/StructureDefinition/Patient',
      'https://service.internal/StructureDefinition/Patient',
      'http://127.0.0.1/StructureDefinition/Patient',
      'http://2130706433/StructureDefinition/Patient',
      'http://10.1.2.3/StructureDefinition/Patient',
      'http://169.254.169.254/latest/meta-data',
      'http://[::1]/StructureDefinition/Patient',
      'https://user:secret@example.org/StructureDefinition/Patient',
    ])('rejects an internal or unsafe canonical', canonical => {
      expect(isPublicProfileUrl(canonical)).toBe(false);
    });
  });
});

describe("snapshot-profile-checks", () => {
  afterEach(() => setProfileSource({}));
  describe('snapshot profile enforcement', () => {
    it('selects the captured global extension edition before consulting the pinned core package', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'records-sdk-snapshot-extension-'));
      try {
        const url = 'http://hl7.org/fhir/StructureDefinition/data-absent-reason';
        const profile = { resourceType: 'StructureDefinition' as const, url, version: '5.4.0',
          name: 'DataAbsentReason', type: 'Extension', kind: 'complex-type', abstract: false, status: 'active', fhirVersion: '4.0.1' };
        for (const [name, version, definition] of [
          ['hl7.fhir.r4.core', '4.0.1', { ...profile, version: '4.0.1' }],
          ['hl7.fhir.uv.extensions.r4', '5.4.0', profile],
        ] as const) {
          const path = join(directory, `${name}#${version}`, 'package');
          await mkdir(path, { recursive: true });
          await writeFile(join(path, 'package.json'), JSON.stringify({ name, version, fhirVersions: ['4.0.1'] }));
          await writeFile(join(path, 'StructureDefinition-data-absent-reason.json'), JSON.stringify(definition));
        }
        const check = vi.fn(async (request: string, candidate: { version?: string; status?: unknown } | null) => {
          if (request !== url || candidate?.version !== '5.4.0' || candidate.status !== 'active'
            || lookupProfilePackageProvenance(candidate)?.name !== 'hl7.fhir.uv.extensions.r4') throw new Error('Snapshot profile basis changed');
        });
        const pin = vi.fn(async (request: string) => request === url ? `${url}|5.4.0` : request);
        setProfileSource({
          pinSnapshotProfileRequest: pin,
          assertSnapshotProfile: check,
        });
        const loader = new StructureDefinitionLoader(directory, null, {
          autoDownload: false, prewarmProfileSource: false,
          packageVersionPins: { 'hl7.fhir.r4.core': '4.0.1', 'hl7.fhir.uv.extensions.r4': '5.4.0' },
        });
        await loader.waitForInitialization();
        expect((await loader.loadProfile(`${url}|4.0.1`))?.version).toBe('4.0.1');
        loader.setProfileResolutionContext({ organizationId: 1, serverId: 495, fhirVersion: 'R4', terminologySnapshotSha256: 'a'.repeat(64) });
        expect(await loader.loadProfile(url)).toMatchObject(profile);
        expect(pin).toHaveBeenCalledWith(url, expect.objectContaining({ serverId: 495 }));
        expect(check).toHaveBeenCalledWith(url, expect.objectContaining({ version: '5.4.0' }), expect.anything(), undefined);
        await expect(loader.loadProfile(`${url}|4.0.1`)).rejects.toThrow('Snapshot profile basis changed');
      } finally { await rm(directory, { recursive: true, force: true }); }
    });
    it('checks an already selected package definition at its exact edition while retaining global selection guards', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'records-sdk-selected-profile-'));
      try {
        const selected = { resourceType: 'StructureDefinition' as const, url: 'https://example.test/p', version: '1',
          name: 'Selected', type: 'Patient', kind: 'resource', abstract: false, status: 'active' };
        recordProfilePackageProvenance(selected, 'example.profile#1.0.0');
        const resolve = vi.fn(async () => ({ ...selected, version: '2' }));
        const check = vi.fn(async (request: string, profile: { version?: string; status?: unknown } | null) => {
          if (request !== `${selected.url}|1` || profile?.version !== '1' || profile.status !== 'active') throw new Error('Profile selection changed');
        });
        setProfileSource({ resolveProfile: resolve, assertSnapshotProfile: check,
          findSnapshotProfile: async () => ({ profile: { ...selected }, packageEdition: { name: 'example.owner', version: '1.0.0' } }),
        });
        const loader = new StructureDefinitionLoader(directory, null, { autoDownload: false, prewarmProfileSource: false });
        await loader.waitForInitialization();
        loader.setProfileResolutionContext({ organizationId: 1, serverId: 491, fhirVersion: 'R4', terminologySnapshotSha256: 'a'.repeat(64) });
        expect(await withSelectedProfileDefinition(selected, 'R4', () => loader.loadProfile(selected.url))).toMatchObject({ version: '1' });
        expect(resolve).not.toHaveBeenCalled();
        await expect(withSelectedProfileDefinition({ ...selected, status: 'draft' }, 'R4', () => loader.loadProfile(selected.url)))
          .rejects.toThrow('Profile selection changed');
        await expect(loader.loadProfile(selected.url)).rejects.toThrow('Profile selection changed');
      } finally { await rm(directory, { recursive: true, force: true }); }
    });
    it('replays a global snapshot profile with its package identity instead of an unowned database copy', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'records-sdk-global-profile-'));
      try {
        const profile = { resourceType: 'StructureDefinition' as const,
          url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', version: '5.4.0', type: 'Extension' };
        const packageEdition = { name: 'hl7.fhir.uv.extensions.r4', version: '5.4.0' };
        const findByUrl = vi.fn(async () => ({ ...profile }));
        const check = vi.fn(async (_request: string, candidate: { url?: string; version?: string } | null) => {
          if (lookupProfilePackageProvenance(candidate ?? {})?.name !== packageEdition.name) throw new Error('Package authority missing');
        });
        const read = vi.fn(async () => ({ profile: { ...profile }, packageEdition }));
        setProfileSource({ findByUrl, findSnapshotProfile: read, assertSnapshotProfile: check });
        const loader = new StructureDefinitionLoader(directory, null, { autoDownload: false, prewarmProfileSource: false });
        await loader.waitForInitialization();
        loader.setProfileResolutionContext({ organizationId: 1, serverId: 495, fhirVersion: 'R4', terminologySnapshotSha256: 'a'.repeat(64) });
        expect(await loader.loadProfile(profile.url)).toMatchObject(profile);
        expect(read).toHaveBeenCalledWith(profile.url, expect.objectContaining({ serverId: 495 }));
        expect(findByUrl).not.toHaveBeenCalled();
        expect(check).toHaveBeenCalledOnce();
      } finally { await rm(directory, { recursive: true, force: true }); }
    });
    it('replays an explicit unavailable decision without consulting profile sources and keeps conformance unverified', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'records-sdk-missing-profile-'));
      try {
        const resolve = vi.fn(async () => { throw new Error('Mutable source must not be consulted'); });
        const check = vi.fn(async () => {});
        setProfileSource({ resolveProfile: resolve, assertSnapshotProfile: check,
          isSnapshotProfileUnavailable: async request => request === 'https://example.test/missing' });
        const loader = new StructureDefinitionLoader(directory, null, { autoDownload: false, prewarmProfileSource: false });
        await loader.waitForInitialization();
        loader.setProfileResolutionContext({ organizationId: 1, serverId: 491, fhirVersion: 'R4', terminologySnapshotSha256: 'a'.repeat(64) });
        expect(await loader.loadProfile('https://example.test/missing')).toBeNull();
        expect(await loader.loadReferencedProfile('https://example.test/missing', { url: 'https://example.test/parent' })).toBeNull();
        expect(resolve).not.toHaveBeenCalled();
        expect(check).toHaveBeenCalledTimes(2);
      } finally { await rm(directory, { recursive: true, force: true }); }
    });
    it('checks a captured reference with its package authority before considering the live profile', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'records-sdk-captured-profile-'));
      try {
        const profile = { resourceType: 'StructureDefinition' as const, url: 'https://example.test/extension', version: '5.4.0' };
        const parent = { url: 'https://example.test/parent', version: '1' };
        const packageEdition = { name: 'example.extensions.r4', version: '5.4.0' };
        const resolve = vi.fn(async () => ({ ...profile, version: '4.0.1' }));
        setProfileSource({
          resolveProfile: resolve,
          findSnapshotReferencedProfile: async (request, _context, source) =>
            request === profile.url && source.url === parent.url && source.version === parent.version
              ? { profile: { ...profile }, packageEdition } : undefined,
          assertSnapshotProfile: async (_request, candidate) => {
            if (!candidate || candidate.version !== profile.version
              || lookupProfilePackageProvenance(candidate)?.name !== packageEdition.name) throw new Error('Snapshot profile basis changed');
          },
        });
        const loader = new StructureDefinitionLoader(directory, null, { autoDownload: false, prewarmProfileSource: false });
        await loader.waitForInitialization();
        loader.setProfileResolutionContext({ organizationId: 1, serverId: 491, fhirVersion: 'R4', terminologySnapshotSha256: 'a'.repeat(64) });
        expect(await loader.loadReferencedProfile(profile.url, parent)).toMatchObject(profile);
        expect(resolve).not.toHaveBeenCalled();
        await expect(loader.loadReferencedProfile(profile.url, { ...parent, version: '2' })).rejects.toThrow('Snapshot profile basis changed');
      } finally { await rm(directory, { recursive: true, force: true }); }
    });
    it('checks nested input declarations and extension identities before validation without forwarding clinical fields', async () => {
      const context = { organizationId: 1, serverId: 491, terminologySnapshotSha256: 'a'.repeat(64) };
      const claims = vi.fn(async () => {});
      setProfileSource({ assertSnapshotProfileClaims: claims });
      await withSnapshotProfileChecks(context, async () => true, [{ resourceType: 'Patient', name: [{ family: 'private' }],
        contained: [{ resourceType: 'Observation', meta: { profile: ['https://example.test/new'] },
          extension: [{ url: 'https://example.test/extension', extension: [{ url: 'relative-part', valueString: 'private' }] },
            { url: 'urn:oid:1.2.3' }] }] }]);
      expect(claims).toHaveBeenCalledWith(['http://hl7.org/fhir/StructureDefinition/Patient', 'http://hl7.org/fhir/StructureDefinition/Observation',
        'https://example.test/new', 'https://example.test/extension', 'urn:oid:1.2.3'], context);
      claims.mockRejectedValueOnce(new Error('Unknown claim'));
      await expect(withSnapshotProfileChecks(context, async () => {
        try { await withSnapshotProfileChecks(context, async () => true, [{}]); } catch { /* Embedded-resource errors may become issues. */ }
        return true;
      })).rejects.toThrow('Unknown claim');
    });
    it('retains caught violations until the outer operation completes and isolates concurrent runs', async () => {
      const context = { organizationId: 1, serverId: 491, terminologySnapshotSha256: 'a'.repeat(64) };
      setProfileSource({ assertSnapshotProfile: async () => { throw new Error('Profile changed'); } });
      await expect(withSnapshotProfileChecks(context, async () => {
        try { await withSnapshotProfileChecks(context, () => checkSnapshotProfile('https://example.test/p', null, context)); } catch { /* A validator may return a load issue. */ }
        return 'apparently-complete';
      })).rejects.toThrow('Profile changed');
      expect(await withSnapshotProfileChecks({ ...context, terminologySnapshotSha256: 'b'.repeat(64) }, async () => 'unaffected')).toBe('unaffected');
    });

    it('checks repeated loader results and referenced definitions under settings-derived snapshot context', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'records-sdk-profile-scope-'));
      try {
        const profile = { resourceType: 'StructureDefinition' as const, url: 'https://example.test/p', version: '1', type: 'Patient' };
        const check = vi.fn(async () => {});
        setProfileSource({ resolveProfile: async () => profile, assertSnapshotProfile: check });
        const loader = new StructureDefinitionLoader(directory, null, { autoDownload: false, prewarmProfileSource: false });
        await loader.waitForInitialization();
        const settings = createDefaultValidationSettings('R4');
        settings.terminologyResolution!.snapshot = { sha256: 'a'.repeat(64) };
        loader.setProfileResolutionContext({ organizationId: 1, serverId: 491, fhirVersion: 'R4' }, settings);
        await loader.loadProfile(profile.url);
        await loader.loadProfile(profile.url);
        await loader.loadReferencedProfile(profile.url, profile);
        expect(check).toHaveBeenCalledTimes(3);
        expect(check.mock.calls[0]).toEqual([profile.url, profile, expect.objectContaining({ terminologySnapshotSha256: 'a'.repeat(64) }), undefined]);
        check.mockRejectedValueOnce(new Error('Profile changed'));
        await expect(loader.loadProfile(profile.url)).rejects.toThrow('Profile changed');
      } finally { await rm(directory, { recursive: true, force: true }); }
    });

    it('keeps R4 cross-version profile identity and the distinct ICU ECT canonical', () => {
      const url = 'http://hl7.org/fhir/5.0/StructureDefinition/profile-Composition';
      expect(urlMatchesRequestedFhirVersion(url, 'R4')).toBe(true);
      expect(normalizeVersionedCoreStructureDefinitionUrl(url, 'R4')).toBe(url);
      expect(profileMatchesCanonical({ resourceType: 'StructureDefinition', url, fhirVersion: '4.0.1' }, url, 'R4')).toBe(true);
      expect(profileMatchesCanonical({ resourceType: 'StructureDefinition', url, fhirVersion: '5.0.0' }, url, 'R4')).toBe(false);
      const icu = 'https://www.medizininformatik-initiative.de/fhir/ext/modul-icu/StructureDefinition/mii-pr-icu-ect-arterieller-druck';
      expect(normalizeKnownStructureDefinitionCanonicalUrl(icu)).toBe(icu);
      expect(profileMatchesCanonical({ resourceType: 'StructureDefinition', url: icu.replace('-ect-', '-') }, icu, 'R4')).toBe(false);
    });
  });
});

describe("snapshot-terminology-context", () => {
  const scope: ProfileSourceContext = { organizationId: 1, serverId: 491, fhirVersion: 'R4', terminologySnapshotSha256: 'a'.repeat(64) };

  describe('immutable terminology execution scope', () => {
    it('constructs the same snapshot identity for nested execution and rejects malformed selections', () => {
      expect(createValidationSourceContext({ organizationId: 1, serverId: 491,
        settings: { terminologyResolution: { snapshot: { sha256: scope.terminologySnapshotSha256 } } } })).toEqual(scope);
      expect(createValidationSourceContext({ organizationId: 2 })).not.toHaveProperty('terminologySnapshotSha256');
      for (const snapshot of [{}, { sha256: 'invalid' }, null]) {
        expect(() => createValidationSourceContext({ settings: { terminologyResolution: { snapshot } } })).toThrow('Invalid');
      }
    });

    it.each([
      { axis: 'dropped scope', next: undefined },
      { axis: 'dropped snapshot', next: { organizationId: 1, serverId: 491, fhirVersion: 'R4' as const } },
      { axis: 'snapshot', next: { ...scope, terminologySnapshotSha256: 'b'.repeat(64) } },
      { axis: 'tenant', next: { ...scope, organizationId: 2 } },
      { axis: 'server', next: { ...scope, serverId: 492 } },
      { axis: 'FHIR family', next: { ...scope, fhirVersion: 'R5' as const } },
    ])('rejects nested $axis changes before lookup and retains caught failures', async ({ next }) => {
      const contexts = new TerminologySourceContexts();
      const lookup = vi.fn();
      await expect(withSnapshotProfileChecks(scope, () => contexts.runWith(scope, async () => {
        try { contexts.runWith(next, lookup); } catch { /* A terminology pipeline may convert failures to issues. */ }
        return 'apparently-complete';
      }))).rejects.toMatchObject({ code: 'TERMINOLOGY_SNAPSHOT_SCOPE_CHANGED' });
      expect(lookup).not.toHaveBeenCalled();
    });

    it('retains scope for repeated same-context lookups and keeps peer requests isolated', async () => {
      const contexts = new TerminologySourceContexts();
      const other = { ...scope, organizationId: 2, terminologySnapshotSha256: 'b'.repeat(64) };
      const run = (context: ProfileSourceContext) => contexts.runWith(context, async () => {
        await Promise.resolve();
        return contexts.runWith({ ...context }, () => contexts.context());
      });
      expect(await Promise.all([run(scope), run(other)])).toEqual([scope, other]);
      expect(contexts.context()).toBeUndefined();
      expect(() => contexts.runWith(scope, () => contexts.run('R5', () => null)))
        .toThrow('Immutable terminology snapshot scope');
    });
  });
});

describe("validation-canonical-alias-context", () => {
  const previous = 'https://example.test/CodeSystem/previous';
  const current = 'https://example.test/CodeSystem/current';
  const profile = 'https://example.test/StructureDefinition/old-name';
  const renamed = 'https://example.test/StructureDefinition/new-name';

  describe('host canonical aliases', () => {
    it('isolates aliases from concurrent and nested neutral invocations', async () => {
      const configured = createValidationCanonicalAliasContext({
        codeSystems: { [previous]: current },
        profiles: { [profile]: renamed },
      });
      const neutral = createValidationCanonicalAliasContext();
      let release: () => void = () => {};
      const pending = new Promise<void>(resolve => { release = resolve; });
      const [selected, unchanged] = await Promise.all([
        withValidationCanonicalAliases(configured, async () => {
          await pending;
          expect(codeSystemCanonicalsEquivalent(previous, current)).toBe(true);
          expect(withValidationCanonicalAliases(neutral, () => normalizeKnownCodeSystemCanonical(previous))).toBe(previous);
          return [normalizeKnownCodeSystemCanonical(previous), normalizeKnownStructureDefinitionCanonicalUrl(profile)];
        }),
        withValidationCanonicalAliases(neutral, async () => {
          expect(codeSystemCanonicalsEquivalent(previous, current)).toBe(false);
          release();
          await Promise.resolve();
          return normalizeKnownCodeSystemCanonical(previous);
        }),
      ]);
      expect(selected).toEqual([current, renamed]);
      expect(unchanged).toBe(previous);
      expect(normalizeKnownCodeSystemCanonical(previous)).toBe(previous);
    });

    it('rejects cycles and chains', () => {
      expect(() => createValidationCanonicalAliasContext({ codeSystems: { 'urn:a': 'urn:b', 'urn:b': 'urn:a' } })).toThrow('chained');
      expect(() => createValidationCanonicalAliasContext({ profiles: { 'urn:a': 'urn:a' } })).toThrow('Invalid');
    });
  });
});

describe("validation-orchestrator-tenant-scope", () => {
  const disabledAspects = {
    structural: { enabled: false },
    profile: { enabled: false },
    terminology: { enabled: false },
    reference: { enabled: false },
    invariant: { enabled: false },
    metadata: { enabled: false },
    custom_rule: { enabled: true },
  };

  function dependencies(customValidate: ReturnType<typeof vi.fn>) {
    const noop = { validate: vi.fn().mockResolvedValue([]) };
    return {
      structural: noop,
      profile: noop,
      terminology: noop,
      invariant: noop,
      custom: { validate: customValidate },
      metadata: noop,
      reference: noop,
    };
  }

  describe('custom-rule tenant scope', () => {
    it('passes organizationId to the custom-rule executor', async () => {
      const customValidate = vi.fn().mockResolvedValue([]);
      const deps = dependencies(customValidate);

      await runAllAspectValidations({
        resource: { resourceType: 'Patient', id: 'p1' },
        resourceType: 'Patient',
        profileUrl: 'http://hl7.org/fhir/StructureDefinition/Patient',
        fhirVersion: 'R4',
        structureDef: {} as never,
        strictMode: false,
        settings: { autoApplyCustomRules: true, aspects: disabledAspects },
        organizationId: 42,
      }, deps.structural as never, deps.profile as never, deps.terminology as never,
      deps.invariant as never, deps.custom as never, deps.metadata as never, deps.reference as never,
      new TerminologyResourceValidator());

      expect(customValidate).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 42 }));
    });

    it('does not imply tenant custom rules for standalone validation without settings', async () => {
      const customValidate = vi.fn().mockResolvedValue([]);
      const deps = dependencies(customValidate);

      await runAllAspectValidations({
        resource: { resourceType: 'Patient', id: 'p1' },
        resourceType: 'Patient',
        profileUrl: 'http://hl7.org/fhir/StructureDefinition/Patient',
        fhirVersion: 'R4',
        structureDef: {} as never,
        strictMode: false,
      }, deps.structural as never, deps.profile as never, deps.terminology as never,
      deps.invariant as never, deps.custom as never, deps.metadata as never, deps.reference as never,
      new TerminologyResourceValidator());

      expect(customValidate).not.toHaveBeenCalled();
    });
  });

  describe('validation issue profile attribution', () => {
    it('adds the applied profile to issues which do not carry a more specific profile', async () => {
      const profileUrl = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient|7.0.0';
      const issue = {
        id: 'unscoped-id',
        aspect: 'terminology',
        severity: 'warning',
        code: 'terminology-display-mismatch',
        message: 'Wrong display',
        path: 'Patient.maritalStatus',
        resourceType: 'Patient',
      };
      const structural = { validate: vi.fn().mockResolvedValue([issue]) };
      const noop = { validate: vi.fn().mockResolvedValue([]) };

      const result = await runAllAspectValidations({
        resource: { resourceType: 'Patient', id: 'p1' },
        resourceType: 'Patient',
        profileUrl,
        fhirVersion: 'R4',
        structureDef: {} as never,
        strictMode: false,
        settings: {
          aspects: {
            structural: { enabled: true },
            profile: { enabled: false },
            terminology: { enabled: false },
            reference: { enabled: false },
            invariant: { enabled: false },
            metadata: { enabled: false },
            custom_rule: { enabled: false },
          },
        },
      }, structural as never, noop as never, noop as never, noop as never,
      noop as never, noop as never, noop as never, new TerminologyResourceValidator());

      expect(result[0]).toMatchObject({ profile: profileUrl });
      expect(result[0].id).not.toBe('unscoped-id');
    });

    it('preserves an extension-specific issue profile', async () => {
      const parentProfile = 'http://example.org/StructureDefinition/Parent';
      const extensionProfile = 'http://example.org/StructureDefinition/Extension';
      const structural = { validate: vi.fn().mockResolvedValue([{
        aspect: 'profile',
        severity: 'error',
        code: 'profile-extension-missing-value',
        message: 'Missing value',
        profile: extensionProfile,
      }]) };
      const noop = { validate: vi.fn().mockResolvedValue([]) };

      const result = await runAllAspectValidations({
        resource: { resourceType: 'Patient' },
        resourceType: 'Patient',
        profileUrl: parentProfile,
        fhirVersion: 'R4',
        structureDef: {} as never,
        strictMode: false,
        settings: { aspects: { structural: { enabled: true } } },
      }, structural as never, noop as never, noop as never, noop as never,
      noop as never, noop as never, noop as never, new TerminologyResourceValidator());

      expect(result[0].profile).toBe(extensionProfile);
    });
  });

  describe('single-resource universal constraints', () => {
    // ele-1 and its siblings report as `structural`, and the batch path runs them
    // whenever structural is requested. The single-resource path used to gate them
    // on the retired `invariant` switch instead, so the same resource validated
    // differently depending on which path saw it.
    it('inherits ele-1 from the shared invariant executor under the structural switch', async () => {
      const noop = { validate: vi.fn().mockResolvedValue([]) };
      const result = await runAllAspectValidations({
        resource: {
          resourceType: 'Patient',
          id: 'patient-id-only',
          _implicitRules: { id: 'metadata-only' },
        },
        resourceType: 'Patient',
        profileUrl: 'http://hl7.org/fhir/StructureDefinition/Patient',
        fhirVersion: 'R4',
        structureDef: {} as never,
        strictMode: false,
        settings: { aspects: {
          structural: { enabled: true }, profile: { enabled: false },
          terminology: { enabled: false }, reference: { enabled: false },
          invariant: { enabled: false }, metadata: { enabled: false },
        } },
      }, noop as never, noop as never, noop as never, new InvariantExecutor(),
      noop as never, noop as never, noop as never, new TerminologyResourceValidator());

      expect(result).toContainEqual(expect.objectContaining({
        code: 'ele-1-violation',
        path: 'Patient.implicitRules',
      }));
    });
  });
});

describe("validator-engine-config", () => {
  describe('validator engine cache capacity', () => {
    afterEach(() => {
      delete process.env.VALIDATOR_PROFILE_CACHE_MAX_ENTRIES;
    });

    it('uses a bounded profile cache by default', () => {
      expect(resolveRecordsValidatorConfig({}).profileCacheMaxEntries).toBe(192);
    });

    it('allows deployments to tune the profile cache bound', () => {
      process.env.VALIDATOR_PROFILE_CACHE_MAX_ENTRIES = '96';
      expect(resolveRecordsValidatorConfig({}).profileCacheMaxEntries).toBe(96);
    });

    it('prewarms the shared profile source by default', () => {
      expect(resolveRecordsValidatorConfig({}).prewarmProfileSource).toBe(true);
    });

    it('allows scoped validators to skip eager profile-source loading', () => {
      expect(resolveRecordsValidatorConfig({ prewarmProfileSource: false }).prewarmProfileSource)
        .toBe(false);
    });

    it('keeps package discovery eager unless an on-demand source is explicitly configured', () => {
      expect(resolveRecordsValidatorConfig({}).preloadPackageInventory).toBe(true);
      expect(resolveRecordsValidatorConfig({ preloadPackageInventory: false }).preloadPackageInventory).toBe(false);
    });
  });
});

describe("validator-profile-administration", () => {
  describe('ValidatorProfileAdministration', () => {
    it('clears loader, resolved-profile, and generated-snapshot caches together', () => {
      const sdLoader = { clearCache: vi.fn() };
      const profileCache = { clear: vi.fn() };
      const snapshotGenerator = { clearCache: vi.fn() };
      const administration = new ValidatorProfileAdministration(
        sdLoader as any,
        profileCache as any,
        snapshotGenerator as any,
      );

      administration.clearProfileCache();

      expect(sdLoader.clearCache).toHaveBeenCalledOnce();
      expect(profileCache.clear).toHaveBeenCalledOnce();
      expect(snapshotGenerator.clearCache).toHaveBeenCalledOnce();
    });
  });
});

describe("validator-runtime-controls", () => {
  const constraintStats = {
    hits: 2,
    misses: 1,
    compileErrors: 1,
    hitRate: '66.7%',
    size: 3,
  };
  const sdStats = {
    hits: 3,
    misses: 4,
    compileErrors: 0,
    hitRate: '42.9%',
    size: 5,
  };

  function createHarness() {
    const sdLoader = {
      isAutoDownloadEnabled: vi.fn(() => false),
      setAutoDownload: vi.fn(),
      setProfileSourcesConfig: vi.fn(),
      setAllowedPackages: vi.fn(),
      setPackageVersionPins: vi.fn(),
    };
    const profileAdministration = {
      isProfileSupported: vi.fn(async () => true),
      getSupportedProfiles: vi.fn(() => ['profile-a']),
      getSdLoader: vi.fn(() => sdLoader),
      loadProfileWithSnapshot: vi.fn(async () => ({ resourceType: 'StructureDefinition' })),
      clearProfileCache: vi.fn(),
      evictProfile: vi.fn(),
      setPinnedCanonicals: vi.fn(),
      getPinnedCanonicalCount: vi.fn(() => 1),
      getPinnedCanonicalFingerprint: vi.fn(() => ({ count: 1, hash: 'fingerprint' })),
    };
    const terminologyAdministration = {
      configure: vi.fn(),
      clearCache: vi.fn(),
      registerExternalResource: vi.fn(() => true),
    };
    const questionnaire = { resourceType: 'Questionnaire', id: 'questionnaire-a' };
    const questionnaireRegistry = {
      register: vi.fn(() => true),
      get: vi.fn(() => questionnaire),
    };
    const constraintValidator = {
      getDiagnostics: vi.fn(() => ({ evaluated: 3 })),
      clearDiagnostics: vi.fn(),
      getExpressionCacheStats: vi.fn(() => constraintStats),
      clearExpressionCache: vi.fn(),
    };
    const sdFHIRPathExecutor = {
      getExpressionCacheStats: vi.fn(() => sdStats),
      clearExpressionCache: vi.fn(),
    };
    const valuesetValidator = { prewarmValueSet: vi.fn(async () => null) };
    const anomalyDetector = { detect: vi.fn(() => [{ type: 'duplicate' }]) };
    const slicingValidator = { clearPreparationCaches: vi.fn() };
    const profileWarmupCoordinator = { reset: vi.fn() };
    const components = {
      sdLoader,
      profileAdministration,
      terminologyAdministration,
      questionnaireRegistry,
      constraintValidator,
      sdFHIRPathExecutor,
      valuesetValidator,
      anomalyDetector,
      slicingValidator,
    } as unknown as RecordsValidatorComponents;

    return {
      controls: new ValidatorRuntimeControls(
        components,
        profileWarmupCoordinator as unknown as ProfileWarmupCoordinator,
      ),
      sdLoader,
      profileAdministration,
      terminologyAdministration,
      questionnaireRegistry,
      constraintValidator,
      sdFHIRPathExecutor,
      valuesetValidator,
      anomalyDetector,
      slicingValidator,
      profileWarmupCoordinator,
      questionnaire,
    };
  }

  describe('ValidatorRuntimeControls', () => {
    it('applies profile and terminology settings through administration boundaries', () => {
      const harness = createHarness();
      const settings = {
        packageDownload: {
          autoDownload: true,
          approvedPackages: ['example.fhir'],
          pinnedVersions: { 'example.fhir': '1.0.0' },
        },
        profileSources: { simplifier: false, packageRegistry: true },
        terminologyServers: [],
      } as ValidationSettings;

      harness.controls.applySettings(settings);

      expect(harness.sdLoader.setAutoDownload).toHaveBeenCalledWith(true);
      expect(harness.sdLoader.setProfileSourcesConfig).toHaveBeenCalledWith({
        simplifier: false,
        packageRegistry: true,
      });
      expect(harness.sdLoader.setAllowedPackages).toHaveBeenCalledWith(['example.fhir']);
      expect(harness.sdLoader.setPackageVersionPins).toHaveBeenCalledWith({
        'example.fhir': '1.0.0',
      });
      expect(harness.terminologyAdministration.configure).toHaveBeenCalledWith(
        expect.objectContaining({ strategy: 'local-only' }),
      );
    });

    it('routes operational APIs and combines cache diagnostics', async () => {
      const harness = createHarness();
      const pins = new Map([['profile-a', 'profile-a|1.0.0']]);

      await expect(harness.controls.isProfileSupported('profile-a', 'R4')).resolves.toBe(true);
      expect(harness.controls.getSupportedProfiles()).toEqual(['profile-a']);
      expect(harness.controls.getSdLoader()).toBe(harness.sdLoader);
      await expect(harness.controls.loadProfileWithSnapshot('profile-a', 'R4'))
        .resolves.toMatchObject({ resourceType: 'StructureDefinition' });
      expect(harness.controls.registerQuestionnaire(harness.questionnaire)).toBe(true);
      expect(harness.controls.getQuestionnaire('Questionnaire/questionnaire-a'))
        .toBe(harness.questionnaire);
      await harness.controls.prewarmQuestionnaireAnswerValueSets({
        item: [{ answerValueSet: 'https://example.test/ValueSet/answer' }],
      });
      expect(harness.valuesetValidator.prewarmValueSet)
        .toHaveBeenCalledWith('https://example.test/ValueSet/answer');

      expect(harness.controls.getConstraintDiagnostics()).toEqual({ evaluated: 3 });
      expect(harness.controls.getFHIRPathCacheStats().combined).toEqual({
        hits: 5,
        misses: 5,
        compileErrors: 1,
        hitRate: '50.0%',
        size: 8,
      });
      harness.controls.clearTerminologyCache();
      expect(harness.controls.registerTerminologyResource({ resourceType: 'ValueSet' }, 'R4'))
        .toBe(true);
      harness.controls.clearConstraintDiagnostics();
      harness.controls.clearFHIRPathCaches();
      harness.controls.clearProfileCache();
      harness.controls.resetProfileWarmupState();
      harness.controls.evictProfile('profile-a', 'R4');
      harness.controls.setPinnedCanonicals(pins);

      expect(harness.constraintValidator.clearDiagnostics).toHaveBeenCalledOnce();
      expect(harness.terminologyAdministration.clearCache).toHaveBeenCalledOnce();
      expect(harness.terminologyAdministration.registerExternalResource)
        .toHaveBeenCalledWith({ resourceType: 'ValueSet' }, 'R4');
      expect(harness.constraintValidator.clearExpressionCache).toHaveBeenCalledOnce();
      expect(harness.sdFHIRPathExecutor.clearExpressionCache).toHaveBeenCalledOnce();
      expect(harness.profileAdministration.clearProfileCache).toHaveBeenCalledOnce();
      expect(harness.profileWarmupCoordinator.reset).toHaveBeenCalledOnce();
      expect(harness.profileAdministration.evictProfile).toHaveBeenCalledWith('profile-a', 'R4');
      expect(harness.profileAdministration.setPinnedCanonicals).toHaveBeenCalledWith(pins);
      expect(harness.slicingValidator.clearPreparationCaches).toHaveBeenCalledTimes(4);
      expect(harness.controls.getPinnedCanonicalCount()).toBe(1);
      expect(harness.controls.getPinnedCanonicalFingerprint()).toEqual({
        count: 1,
        hash: 'fingerprint',
      });
    });

    it('uses the shared detector by default and an isolated detector for overrides', () => {
      const harness = createHarness();

      expect(harness.controls.detectAnomalies([])).toEqual([{ type: 'duplicate' }]);
      expect(harness.anomalyDetector.detect).toHaveBeenCalledWith([]);
      expect(harness.controls.detectAnomalies([], {})).toEqual([]);
      expect(harness.anomalyDetector.detect).toHaveBeenCalledOnce();
    });
  });
});

describe("validator-runtime-settings", () => {
  describe('buildTerminologyResolutionConfig', () => {
    it('forwards discovered server capabilities into runtime terminology servers', () => {
      const settings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
      settings.terminologyServers = [
        {
          id: 'blaze-mii',
          name: 'Blaze MII Local',
          url: 'http://localhost:8082/fhir',
          enabled: true,
          fhirVersions: ['R4'],
          status: 'healthy',
          failureCount: 0,
          lastFailureTime: null,
          circuitOpen: false,
          responseTimeAvg: 12,
          capabilities: {
            softwareName: 'Blaze',
            softwareVersion: '1.14.0',
            codeSystemCount: 162,
            snomedEditions: ['900000000000207008'],
            notableSystems: ['http://loinc.org', 'http://fhir.de/CodeSystem/bfarm/icd-10-gm'],
            bfarmSystemCount: 4,
            supportsValidateCode: true,
            supportsExpansion: true,
            supportsTranslation: true,
            discoveredAt: '2026-12-01T10:00:00.000Z',
          },
        },
      ];

      const config = buildTerminologyResolutionConfig(settings);

      expect(config.servers).toHaveLength(1);
      expect(config.servers?.[0]?.capabilities).toEqual(settings.terminologyServers[0].capabilities);
    });
  });
});
