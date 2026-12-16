import { DEFAULT_ENGINE_VALIDATION_SETTINGS_R4 as DEFAULT_VALIDATION_SETTINGS_R4 } from '@records-fhir/validation-types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RecordsValidator } from '../validator-engine';
import { createIsolatedConstraintStore, expectIsolatedConstraintProfilesLoaded, declaredProfileDefinitions, removeIsolatedConstraintStore } from './portable-core-constraint-profiles';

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
