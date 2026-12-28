import type { ValidationIssue } from '@records-fhir/validation-types';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, expect, it, vi } from 'vitest';
import { getCompositionEntryTargetProfiles } from '../core/bundle-document-context.js';
import { appendBundleEntryValidationResults } from '../core/multi-aspect-bundle-entry-validation.js';
import {
  createProfileConformanceCheck,
  createProfileConformanceCycleTracker,
  runWithProfileConformanceCycle,
} from '../core/multi-aspect-profile-conformance.js';
import { withPackageCatalogPreparation } from '../core/package-catalog-preparation.js';
import { prepareFileProfileDefinition } from '../core/prepared-profile-definitions.js';
import {
  ProfileConformanceReuse,
  recordBundleEntryConformanceResult,
  withBatchInputDigestScope,
} from '../core/profile-conformance-reuse.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import type { MultiAspectValidateResult, ValidateOneFn } from '../core/validation-utils.js';
import { RecordsValidator } from '../core/validator-engine.js';
import { createValidationInfoIssue } from '../core/validation-utils.js';
import { recordProfilePackageProvenance, withPinnedCanonicalSource } from '../package/canonical-pin-context.js';
import { createValidationDependencySnapshot } from '../validation-dependency-snapshot.js';
import type { extractSlicingInfo } from '../validators/slice-info-extractor.js';
import {
  PreparedSlicingPlanCache,
  validateSingleTypeProfileResolution,
} from '../validators/slicing-validator.js';

type BatchMultiAspectResult = {
  aspects: Array<{ aspect: string; validationTime: number; issues: ValidationIssue[] }>;
};

function makeIpsDocumentBundle(clinicalEntryCount: number, introduceTargetDefect = false): Record<string, unknown> {
  const patient: Record<string, unknown> = {
    resourceType: 'Patient',
    id: 'pat-1',
    meta: { profile: ['http://hl7.org/fhir/uv/ips/StructureDefinition/Patient-uv-ips'] },
    identifier: [{ system: 'urn:oid:2.16.840.1.113883.2.4.6.3', value: '574687583' }],
    ...(introduceTargetDefect ? {} : { name: [{ family: 'Noelle', given: ['Marie'] }] }),
    gender: 'female',
    birthDate: '1998-05-01',
  };
  const prac1 = {
    resourceType: 'Practitioner',
    id: 'prac-1',
    meta: { profile: ['http://hl7.org/fhir/uv/ips/StructureDefinition/Practitioner-uv-ips'] },
    name: [{ family: 'Heig', given: ['Beetje'] }],
  };
  const prac2 = {
    resourceType: 'Practitioner',
    id: 'prac-2',
    meta: { profile: ['http://hl7.org/fhir/uv/ips/StructureDefinition/Practitioner-uv-ips'] },
    name: [{ family: 'Schmidt', given: ['Karl'] }],
  };
  const org = {
    resourceType: 'Organization',
    id: 'org-1',
    meta: { profile: ['http://hl7.org/fhir/uv/ips/StructureDefinition/Organization-uv-ips'] },
    name: 'Anorg Aniza Tion BV',
  };
  const clinicalEntries: Array<Record<string, unknown>> = [];
  const obsRefs: Array<{ reference: string }> = [];
  const medRefs: Array<{ reference: string }> = [];
  for (let i = 0; i < clinicalEntryCount; i++) {
    if (i % 2 === 0) {
      const id = `obs-${i}`;
      obsRefs.push({ reference: `Observation/${id}` });
      clinicalEntries.push({
        fullUrl: `https://example.org/fhir/Observation/${id}`,
        resource: {
          resourceType: 'Observation',
          id,
          meta: { profile: ['http://hl7.org/fhir/uv/ips/StructureDefinition/Observation-results-laboratory-uv-ips'] },
          status: 'final',
          category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' }] }],
          code: { coding: [{ system: 'http://loinc.org', code: '882-1', display: 'ABO and Rh group [Type] in Blood' }] },
          subject: { reference: 'Patient/pat-1' },
          effectiveDateTime: '2023-10-10T09:35:00+01:00',
          performer: [{ reference: 'Practitioner/prac-1' }, { reference: 'Organization/org-1' }],
          valueQuantity: { value: 5.4, unit: 'mmol/L', system: 'http://unitsofmeasure.org', code: 'mmol/L' },
        },
      });
    } else {
      const id = `med-${i}`;
      medRefs.push({ reference: `MedicationStatement/${id}` });
      clinicalEntries.push({
        fullUrl: `https://example.org/fhir/MedicationStatement/${id}`,
        resource: {
          resourceType: 'MedicationStatement',
          id,
          meta: { profile: ['http://hl7.org/fhir/uv/ips/StructureDefinition/MedicationStatement-uv-ips'] },
          status: 'active',
          medicationCodeableConcept: {
            coding: [{ system: 'http://www.whocc.no/atc', code: 'B01AC06', display: 'acetylsalicylic acid' }],
          },
          subject: { reference: 'Patient/pat-1' },
          effectivePeriod: { start: '2023-01-01' },
          informationSource: { reference: 'Practitioner/prac-1' },
        },
      });
    }
  }
  const composition = {
    resourceType: 'Composition',
    id: 'comp-1',
    meta: { profile: ['http://hl7.org/fhir/uv/ips/StructureDefinition/Composition-uv-ips'] },
    status: 'final',
    type: { coding: [{ system: 'http://loinc.org', code: '60591-5', display: 'Patient summary Document' }] },
    subject: { reference: 'Patient/pat-1' },
    date: '2023-12-10T14:30:00+01:00',
    author: [{ reference: 'Practitioner/prac-1' }, { reference: 'Practitioner/prac-2' }],
    title: 'Patient Summary',
    custodian: { reference: 'Organization/org-1' },
    section: [
      {
        title: 'Medication Summary',
        code: { coding: [{ system: 'http://loinc.org', code: '10160-0' }] },
        text: { status: 'generated', div: '<div xmlns="http://www.w3.org/1999/xhtml"><p>Medications</p></div>' },
        entry: medRefs,
      },
      {
        title: 'Results',
        code: { coding: [{ system: 'http://loinc.org', code: '30954-2' }] },
        text: { status: 'generated', div: '<div xmlns="http://www.w3.org/1999/xhtml"><p>Results</p></div>' },
        entry: obsRefs,
      },
      {
        title: 'Allergies',
        code: { coding: [{ system: 'http://loinc.org', code: '48765-2' }] },
        text: { status: 'generated', div: '<div xmlns="http://www.w3.org/1999/xhtml"><p>None</p></div>' },
        emptyReason: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/list-empty-reason', code: 'nilknown' }] },
      },
      {
        title: 'Problems',
        code: { coding: [{ system: 'http://loinc.org', code: '11450-4' }] },
        text: { status: 'generated', div: '<div xmlns="http://www.w3.org/1999/xhtml"><p>None</p></div>' },
        emptyReason: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/list-empty-reason', code: 'nilknown' }] },
      },
    ],
  };
  return {
    resourceType: 'Bundle',
    id: 'ips-bundle-100',
    meta: { profile: ['http://hl7.org/fhir/uv/ips/StructureDefinition/Bundle-uv-ips'] },
    identifier: { system: 'urn:oid:2.16.724.4.8.10.200.10', value: 'ips-100' },
    type: 'document',
    timestamp: '2023-12-10T14:30:00+01:00',
    entry: [
      { fullUrl: 'https://example.org/fhir/Composition/comp-1', resource: composition },
      { fullUrl: 'https://example.org/fhir/Patient/pat-1', resource: patient },
      { fullUrl: 'https://example.org/fhir/Practitioner/prac-1', resource: prac1 },
      { fullUrl: 'https://example.org/fhir/Practitioner/prac-2', resource: prac2 },
      { fullUrl: 'https://example.org/fhir/Organization/org-1', resource: org },
      ...clinicalEntries,
    ],
  };
}

function projectIssuesForParity(result: BatchMultiAspectResult) {
  return result.aspects
    .flatMap(aspect => aspect.issues.map(issue => ({
      aspect: aspect.aspect,
      code: issue.code,
      severity: issue.severity,
      path: issue.path,
      profile: issue.profile,
      message: issue.message,
      causalEvidence: (issue.details as Record<string, unknown> | undefined)?.causalEvidence,
    })))
    .sort((left, right) =>
      `${left.aspect}|${left.severity}|${left.code}|${left.path}|${left.profile ?? ''}|${left.message}`
        .localeCompare(`${right.aspect}|${right.severity}|${right.code}|${right.path}|${right.profile ?? ''}|${right.message}`),
    );
}

function computeCanonicalDigest(result: BatchMultiAspectResult): string {
  const lines = result.aspects
    .flatMap(aspect => aspect.issues.map(issue => `${aspect.aspect}|${issue.severity}|${issue.code}|${issue.path}|${issue.message}`))
    .sort();
  return createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 16);
}

function makePreparedProfile(url: string, type: string, version = '1.0.0'): StructureDefinition {
  const sd: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url,
    version,
    name: url.split('/').pop() ?? type,
    status: 'active',
    kind: 'resource',
    abstract: false,
    type,
    snapshot: {
      element: [{ id: type, path: type, min: 0, max: '*' }],
    },
  };
  recordProfilePackageProvenance(sd, 'example.ig#1.0.0');
  return prepareFileProfileDefinition(sd);
}

describe('p2-bundle-turbo: warm large-Bundle throughput & lossless deterministic parity', () => {
  it('withBatchInputDigestScope detects mid-flight bundle mutations and transparently recomputes', async () => {
    const bundle: { resourceType: string; entry: Array<{ resource: { resourceType: string; id: string; gender: string } }> } = {
      resourceType: 'Bundle',
      entry: [{ resource: { resourceType: 'Patient', id: 'p-mut', gender: 'female' } }],
    };
    const reuse = new ProfileConformanceReuse();
    const owner = {};
    let attempts = 0;

    const finalGender = await createValidationDependencySnapshot({ requireProfileLookup: false }).run(() =>
      withBatchInputDigestScope([bundle], async () => {
        attempts++;
        const firstQ = reuse.question({
          profileKey: '["http://example.org/Patient|1.0.0","k1"]',
          fhirVersion: 'R4',
          resource: bundle.entry[0].resource,
          enclosingBundle: bundle,
          currentOwner: () => owner,
        });
        expect(firstQ).toBeDefined();
        if (attempts === 1) {
          // Mutate the nested resource mid-flight; post-scope verification must detect it and rerun.
          bundle.entry[0].resource.gender = 'male';
        }
        return bundle.entry[0].resource.gender;
      }),
    );

    expect(attempts).toBe(2);
    expect(finalGender).toBe('male');
  });

  it('caches local-only terminology-incomplete conformance outcomes while replaying onIncomplete and keeping online mode uncached', async () => {
    const referencingProfile = makePreparedProfile('http://example.org/StructureDefinition/BundleProfile', 'Bundle');
    const targetProfile = makePreparedProfile('http://example.org/StructureDefinition/MedProfile', 'MedicationStatement');

    let owner = {};
    const loadReferencedProfile = vi.fn(async () => targetProfile);
    const sdLoader = {
      loadProfile: vi.fn(async () => targetProfile),
      loadReferencedProfile,
      getDependencyCaptureScope: () => owner,
    } as unknown as StructureDefinitionLoader;

    const unverifiedCodeIssue = createValidationInfoIssue(
      'terminology',
      'terminology-codesystem-unverified',
      'CodeSystem not available locally.',
      { validationComplete: false, validationStatus: 'incomplete' },
    );

    const cycleTracker = createProfileConformanceCycleTracker();
    const reuse = new ProfileConformanceReuse();
    const med = { resourceType: 'MedicationStatement', id: 'med-1', status: 'active' };
    const bundle = { resourceType: 'Bundle', type: 'document', entry: [{ resource: med }] };

    const validateOne = vi.fn<ValidateOneFn>(async (res, url) => {
      const outcome = await runWithProfileConformanceCycle(cycleTracker, res, url, async (): Promise<MultiAspectValidateResult> => ({
        isValid: true,
        structureDef: targetProfile,
        aspects: [{
          aspect: 'terminology',
          isValid: true,
          issues: [unverifiedCodeIssue],
          evidenceIssues: [unverifiedCodeIssue],
          validationTime: 1,
        }],
      }));
      return outcome.shortCircuited
        ? { isValid: true, structureDef: targetProfile, aspects: [] }
        : outcome.result;
    });

    const localOnlySettings = { terminologyResolution: { strategy: 'local-only' as const } };
    const onIncomplete = vi.fn();

    await createValidationDependencySnapshot({ requireProfileLookup: false }).run(async () => {
      const checkLocal = createProfileConformanceCheck({
        sdLoader,
        referencingProfile,
        onIncomplete,
        validateOne,
        fhirVersion: 'R4',
        recursionDepth: 0,
        enclosingBundle: bundle,
        reuse,
        cycleTracker,
        settings: localOnlySettings,
      })!;

      // First call executes validateOne; second & third calls hit cache and still replay onIncomplete.
      await expect(checkLocal(med, targetProfile.url)).resolves.toBeUndefined();
      await expect(checkLocal(med, targetProfile.url)).resolves.toBeUndefined();
      await expect(checkLocal(med, targetProfile.url)).resolves.toBeUndefined();
      expect(validateOne).toHaveBeenCalledTimes(1);
      expect(loadReferencedProfile).toHaveBeenCalledTimes(1);
      expect(onIncomplete).toHaveBeenCalledTimes(3);

      // Owner scope change invalidates both resolvedProfile and verdict caches.
      owner = {};
      await expect(checkLocal(med, targetProfile.url)).resolves.toBeUndefined();
      expect(validateOne).toHaveBeenCalledTimes(2);
      expect(loadReferencedProfile).toHaveBeenCalledTimes(2);

      // Online / default settings MUST still re-evaluate incomplete evidence on every call.
      const checkOnline = createProfileConformanceCheck({
        sdLoader,
        referencingProfile,
        onIncomplete,
        validateOne,
        fhirVersion: 'R4',
        recursionDepth: 0,
        enclosingBundle: bundle,
        reuse,
        cycleTracker,
        settings: undefined,
      })!;
      await expect(checkOnline(med, targetProfile.url)).resolves.toBeUndefined();
      await expect(checkOnline(med, targetProfile.url)).resolves.toBeUndefined();
      expect(validateOne).toHaveBeenCalledTimes(4);
    });
  });

  it('PreparedSlicingPlanCache and validateSingleTypeProfileResolution skip redundant verification within one package basis and re-verify across bases/owners', async () => {
    const parentProfile = makePreparedProfile('http://example.org/StructureDefinition/ObsParent', 'Observation');
    const childProfile = makePreparedProfile('http://example.org/StructureDefinition/CodingChild', 'Coding');

    const resolveDep = vi.fn(async () => childProfile);
    const extract = vi.fn<typeof extractSlicingInfo>(async (path, _sd, resolver) => {
      await resolver?.(childProfile.url);
      return { slicing: { rules: 'open' }, slices: [{ sliceName: 's', path, min: 0, max: '*' }] };
    });
    const cache = new PreparedSlicingPlanCache();

    // Within ONE withPackageCatalogPreparation basis: concurrent & sequential calls verify only once.
    await withPackageCatalogPreparation(async () => {
      const [a, b, c] = await Promise.all([
        cache.extract(extract, ['Observation.code', parentProfile, resolveDep, null], 'R4'),
        cache.extract(extract, ['Observation.code', parentProfile, resolveDep, null], 'R4'),
        cache.extract(extract, ['Observation.code', parentProfile, resolveDep, null], 'R4'),
      ]);
      const d = await cache.extract(extract, ['Observation.code', parentProfile, resolveDep, null], 'R4');
      expect(a).toBe(b);
      expect(b).toBe(c);
      expect(c).toBe(d);
    });
    expect(extract).toHaveBeenCalledTimes(1);
    expect(resolveDep).toHaveBeenCalledTimes(1);

    // A NEW withPackageCatalogPreparation basis MUST re-verify dependencies once.
    await withPackageCatalogPreparation(async () => {
      await cache.extract(extract, ['Observation.code', parentProfile, resolveDep, null], 'R4');
      await cache.extract(extract, ['Observation.code', parentProfile, resolveDep, null], 'R4');
    });
    expect(extract).toHaveBeenCalledTimes(1);
    expect(resolveDep).toHaveBeenCalledTimes(2);

    // validateSingleTypeProfileResolution caches positive hits within a basis and isolates owner changes.
    let owner = {};
    const loadReferencedProfile = vi.fn(async () => childProfile);
    const sdLoader = {
      loadReferencedProfile,
      loadProfile: vi.fn(async () => childProfile),
      getDependencyCaptureScope: () => owner,
    } as unknown as StructureDefinitionLoader;

    await withPackageCatalogPreparation(async () => {
      expect(await validateSingleTypeProfileResolution({
        profileUrl: childProfile.url,
        basePath: 'Observation.code.coding',
        parentStructureDef: parentProfile,
        fhirVersion: 'R4',
        sdLoader,
      })).toBeNull();
      expect(await validateSingleTypeProfileResolution({
        profileUrl: childProfile.url,
        basePath: 'Observation.code.coding',
        parentStructureDef: parentProfile,
        fhirVersion: 'R4',
        sdLoader,
      })).toBeNull();
      expect(loadReferencedProfile).toHaveBeenCalledTimes(1);

      owner = {};
      expect(await validateSingleTypeProfileResolution({
        profileUrl: childProfile.url,
        basePath: 'Observation.code.coding',
        parentStructureDef: parentProfile,
        fhirVersion: 'R4',
        sdLoader,
      })).toBeNull();
      expect(loadReferencedProfile).toHaveBeenCalledTimes(2);
    });
  });

  it('PreparedSlicingPlanCache isolates distinct canonical pins and ValueSet loaders within the same package basis', async () => {
    const parentProfile = makePreparedProfile('http://example.org/StructureDefinition/PinnedSliceObs', 'Observation');
    const pinA = { canonical: 'http://example.org/ValueSet/code', version: '1.0.0', packageDirName: 'pkg.a#1.0.0' };
    const pinB = { canonical: 'http://example.org/ValueSet/code', version: '2.0.0', packageDirName: 'pkg.b#2.0.0' };
    let activeCodes = ['code-a'];
    const loaderA = { loadValueSet: vi.fn(async () => activeCodes) };
    const loaderB = { loadValueSet: vi.fn(async () => ['code-b']) };
    const extract = vi.fn<typeof extractSlicingInfo>(async (path, _sd, _resolver, bindings) => {
      const codes = await bindings?.loadValueSet('http://example.org/ValueSet/code');
      return { slicing: { rules: 'open' }, slices: [{ sliceName: codes?.[0] ?? 'none', path, min: 0, max: '*' }] };
    });
    const cache = new PreparedSlicingPlanCache();

    await withPackageCatalogPreparation(async () => {
      const first = await withPinnedCanonicalSource(pinA, () =>
        cache.extract(extract, ['Observation.code', parentProfile, null, loaderA], 'R4'));
      expect(first?.slices[0]?.sliceName).toBe('code-a');
      expect(loaderA.loadValueSet).toHaveBeenCalledTimes(1);

      // Same pin + same loader hits fast path without re-reading ValueSet.
      const repeat = await withPinnedCanonicalSource(pinA, () =>
        cache.extract(extract, ['Observation.code', parentProfile, null, loaderA], 'R4'));
      expect(repeat).toBe(first);
      expect(loaderA.loadValueSet).toHaveBeenCalledTimes(1);

      // Different canonical pin under the SAME package basis MUST re-verify and rebuild when codes differ.
      activeCodes = ['code-a-v2'];
      const second = await withPinnedCanonicalSource(pinB, () =>
        cache.extract(extract, ['Observation.code', parentProfile, null, loaderA], 'R4'));
      expect(second?.slices[0]?.sliceName).toBe('code-a-v2');
      expect(extract).toHaveBeenCalledTimes(2);

      // Different ValueSet loader under the SAME pin and basis MUST NOT reuse loaderA's entry without re-verifying.
      const third = await withPinnedCanonicalSource(pinB, () =>
        cache.extract(extract, ['Observation.code', parentProfile, null, loaderB], 'R4'));
      expect(third?.slices[0]?.sliceName).toBe('code-b');
      expect(loaderB.loadValueSet).toHaveBeenCalledTimes(1);
    });
  });

  it('refuses Composition target result reuse for malformed meta.profile or bare meta.profile issues', async () => {
    const compSd = prepareFileProfileDefinition({
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/DocComp',
      version: '1.0.0',
      name: 'DocComp',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Composition',
      snapshot: {
        element: [
          { id: 'Composition', path: 'Composition' },
          {
            id: 'Composition.section.entry',
            path: 'Composition.section.entry',
            type: [{ code: 'Reference', targetProfile: ['http://example.org/StructureDefinition/TargetObs|1.0.0'] }],
          },
        ],
      },
    });
    const obsSd = makePreparedProfile('http://example.org/StructureDefinition/TargetObs', 'Observation', '1.0.0');
    const owner = {};
    const sdLoader = {
      loadProfile: vi.fn(async () => obsSd),
      loadReferencedProfile: vi.fn(async () => obsSd),
      getDependencyCaptureScope: () => owner,
    } as unknown as StructureDefinitionLoader;

    const runCase = async (obsMeta: Record<string, unknown>, cachedIssuePath?: string) => {
      const obs: Record<string, unknown> = { resourceType: 'Observation', id: 'obs-bad-meta', status: 'final', meta: obsMeta };
      const comp: Record<string, unknown> = {
        resourceType: 'Composition',
        id: 'comp-1',
        section: [{ entry: [{ reference: 'Observation/obs-bad-meta' }] }],
      };
      const bundle: Record<string, unknown> = {
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          { fullUrl: 'https://example.org/Composition/comp-1', resource: comp },
          { fullUrl: 'https://example.org/Observation/obs-bad-meta', resource: obs },
        ],
      };

      const targetCalls: string[] = [];
      const validateOne = vi.fn<ValidateOneFn>(async (res, profileUrl) => {
        const rec = res as Record<string, unknown>;
        if (rec.resourceType === 'Composition') {
          return { isValid: true, structureDef: compSd, aspects: [{ aspect: 'profile', isValid: true, issues: [], evidenceIssues: [], validationTime: 1 }] };
        }
        targetCalls.push(profileUrl);
        return { isValid: true, structureDef: obsSd, aspects: [{ aspect: 'profile', isValid: true, issues: [], evidenceIssues: [], validationTime: 1 }] };
      });

      const cachedResult: MultiAspectValidateResult = {
        isValid: true,
        structureDef: obsSd,
        aspects: [{
          aspect: 'metadata',
          isValid: true,
          issues: cachedIssuePath
            ? [{ id: 'm1', aspect: 'metadata', severity: 'warning', code: 'meta-profile-invalid', message: 'bad meta', path: cachedIssuePath }]
            : [],
          evidenceIssues: [],
          validationTime: 1,
        }],
      };

      await withPackageCatalogPreparation(() =>
        withBatchInputDigestScope([bundle], async () => {
          recordBundleEntryConformanceResult({
            owner,
            bundle,
            resource: obs,
            fhirVersion: 'R4',
            profileUrl: 'http://example.org/StructureDefinition/TargetObs|1.0.0',
            settings: undefined,
            result: cachedResult,
          });
          await appendBundleEntryValidationResults(
            bundle,
            'R4',
            0,
            validateOne,
            [],
            undefined,
            issues => ({ resultIssues: issues, evidenceIssues: issues }),
            undefined,
            undefined,
            undefined,
            sdLoader,
          );
        }),
      );
      return targetCalls;
    };

    // Malformed non-array meta.profile MUST bypass cached Step 1 result and call validateOne on projected target.
    expect(await runCase({ profile: 'not-an-array' })).toContain('http://example.org/StructureDefinition/TargetObs|1.0.0');
    // Bare 'meta.profile[0]' issue path MUST also bypass cached Step 1 result.
    expect(await runCase({ profile: ['http://example.org/StructureDefinition/OtherObs'] }, 'meta.profile[0]'))
      .toContain('http://example.org/StructureDefinition/TargetObs|1.0.0');
    // Valid single-element meta.profile with no meta.profile issues reuses the cached Step 1 result.
    expect(await runCase({ profile: ['http://example.org/StructureDefinition/OtherObs'] }))
      .not.toContain('http://example.org/StructureDefinition/TargetObs|1.0.0');
  });

  it('getCompositionEntryTargetProfiles resolves section slice targetProfiles via O(1) compiled index and respects nested base contentReference', () => {
    const compSd = prepareFileProfileDefinition({
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/CompProfile',
      version: '1.0.0',
      name: 'CompProfile',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Composition',
      snapshot: {
        element: [
          { id: 'Composition', path: 'Composition' },
          { id: 'Composition.section', path: 'Composition.section', slicing: { rules: 'open' } },
          {
            id: 'Composition.section.section',
            path: 'Composition.section.section',
            contentReference: 'http://hl7.org/fhir/StructureDefinition/Composition#Composition.section',
          },
          { id: 'Composition.section:results', path: 'Composition.section', sliceName: 'results' },
          {
            id: 'Composition.section:results.code',
            path: 'Composition.section.code',
            patternCodeableConcept: { coding: [{ system: 'http://loinc.org', code: '30954-2' }] },
          },
          {
            id: 'Composition.section:results.entry',
            path: 'Composition.section.entry',
            type: [{ code: 'Reference', targetProfile: ['http://example.org/StructureDefinition/LabObs'] }],
          },
        ],
      },
    });

    const section = { code: { coding: [{ system: 'http://loinc.org', code: '30954-2' }] } };
    expect(getCompositionEntryTargetProfiles(compSd, section, 'section[0].entry[0]'))
      .toEqual(['http://example.org/StructureDefinition/LabObs']);
    expect(getCompositionEntryTargetProfiles(compSd, section, 'section[0].section[0].entry[0]'))
      .toEqual([]);
  });

  it('validates the 100-entry IPS Document Bundle with 100% byte-identical issues & SHA-256 digest and fast warm throughput', async () => {
    const bundledProfilesPath = process.env.FHIR_BUNDLED_PROFILES_PATH;
    const hasFullR4Core = Boolean(
      bundledProfilesPath
      && existsSync(join(bundledProfilesPath, 'hl7.fhir.r4.core#4.0.1', 'package', 'StructureDefinition-Composition.json')),
    );
    const validator = new RecordsValidator({
      ...(bundledProfilesPath ? { bundledProfilesPath } : {}),
      autoDownload: false,
    });
    await validator.waitForInitialization();

    const settings = {
      terminologyResolution: { strategy: 'local-only' as const },
      aspects: {
        structural: { enabled: true },
        profile: { enabled: true },
        terminology: { enabled: true },
        reference: { enabled: true },
        invariant: { enabled: true },
        metadata: { enabled: true },
        custom_rule: { enabled: false },
      },
    };
    const aspects = ['structural', 'profile', 'terminology', 'reference', 'invariant', 'metadata'] as const;

    // Warm up profile & terminology caches once.
    const warmupBundle = makeIpsDocumentBundle(95, false);
    await validator.validateBatch([warmupBundle], {
      fhirVersion: 'R4',
      aspects: [...aspects],
      settings: settings as never,
    });

    // Warm optimized 100-entry clean IPS Document Bundle run.
    const warmCleanBundle = makeIpsDocumentBundle(95, false);
    const t0 = performance.now();
    const warmCleanMap = await validator.validateBatch([warmCleanBundle], {
      fhirVersion: 'R4',
      aspects: [...aspects],
      settings: settings as never,
    });
    const warmCleanMs = performance.now() - t0;
    const warmCleanResult = warmCleanMap.get(warmCleanBundle) as unknown as BatchMultiAspectResult;
    const warmCleanProjected = projectIssuesForParity(warmCleanResult);
    const warmCleanDigest = computeCanonicalDigest(warmCleanResult);

    if (hasFullR4Core) {
      expect(warmCleanProjected.length).toBe(600);
    } else {
      expect(warmCleanProjected.length).toBeGreaterThan(0);
    }
    expect(warmCleanMs).toBeLessThan(15_000);

    // Warm optimized 100-entry defective IPS Document Bundle run.
    const warmDefectBundle = makeIpsDocumentBundle(95, true);
    const warmDefectMap = await validator.validateBatch([warmDefectBundle], {
      fhirVersion: 'R4',
      aspects: [...aspects],
      settings: settings as never,
    });
    const warmDefectResult = warmDefectMap.get(warmDefectBundle) as unknown as BatchMultiAspectResult;
    const warmDefectProjected = projectIssuesForParity(warmDefectResult);
    if (hasFullR4Core) {
      expect(warmDefectProjected.length).toBe(840);
    } else {
      expect(warmDefectProjected.length).toBeGreaterThanOrEqual(warmCleanProjected.length);
    }

    // Prove 100% byte-identical parity against uncached conformance reuse on a 30-entry IPS bundle
    // (clean + defective) so CI stays fast while verifying every issue, path, profile, and causalEvidence hash.
    const origQuestion = ProfileConformanceReuse.prototype.question;
    let disableReuse = false;
    const questionSpy = vi.spyOn(ProfileConformanceReuse.prototype, 'question').mockImplementation(function (
      this: ProfileConformanceReuse,
      input,
    ) {
      if (disableReuse) return undefined;
      return origQuestion.call(this, input);
    });

    try {
      for (const defect of [false, true]) {
        disableReuse = false;
        const fastBundle = makeIpsDocumentBundle(25, defect);
        const fastMap = await validator.validateBatch([fastBundle], {
          fhirVersion: 'R4',
          aspects: [...aspects],
          settings: settings as never,
        });
        const fastRes = fastMap.get(fastBundle) as unknown as BatchMultiAspectResult;

        disableReuse = true;
        const uncachedBundle = makeIpsDocumentBundle(25, defect);
        const uncachedMap = await validator.validateBatch([uncachedBundle], {
          fhirVersion: 'R4',
          aspects: [...aspects],
          settings: settings as never,
        });
        const uncachedRes = uncachedMap.get(uncachedBundle) as unknown as BatchMultiAspectResult;

        expect(projectIssuesForParity(fastRes)).toEqual(projectIssuesForParity(uncachedRes));
        expect(computeCanonicalDigest(fastRes)).toBe(computeCanonicalDigest(uncachedRes));
      }
    } finally {
      questionSpy.mockRestore();
    }

    // Ensure clean 100-entry digest is deterministic across consecutive warm runs.
    const warmCleanBundle2 = makeIpsDocumentBundle(95, false);
    const warmCleanMap2 = await validator.validateBatch([warmCleanBundle2], {
      fhirVersion: 'R4',
      aspects: [...aspects],
      settings: settings as never,
    });
    const warmCleanResult2 = warmCleanMap2.get(warmCleanBundle2) as unknown as BatchMultiAspectResult;
    expect(computeCanonicalDigest(warmCleanResult2)).toBe(warmCleanDigest);
    expect(projectIssuesForParity(warmCleanResult2)).toEqual(warmCleanProjected);
  }, 180_000);
});
