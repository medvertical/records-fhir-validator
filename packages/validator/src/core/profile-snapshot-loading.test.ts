import { describe, expect, it, vi } from 'vitest';
import { ProfileCache } from '../cache/profile-cache.js';
import { recordProfilePackageProvenance } from '../package/canonical-pin-provenance.js';
import { loadProfileForValidation, loadProfileWithSnapshot } from './profile-snapshot-loading.js';
import type { StructureDefinition } from './structure-definition-types.js';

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
