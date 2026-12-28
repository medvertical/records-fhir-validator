import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ProfileExecutor, type DatatypeProfileLoader, type ProfileValidationContext } from '../core/executors/profile-executor.js';
import { resolveDefaultBundledProfilesPath } from '../core/sd-loader-bundled-path.js';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { RecordsValidator } from '../core/validator-engine.js';
import {
  applyProfileLoadingSettings,
  getActiveObligationRuntimeSettings,
  getLoaderObligationRuntimeSettings,
  resolveEffectiveObligationSettings,
  resolveObligationRuntimeSettings,
  setLoaderObligationRuntimeSettings,
  withObligationRuntimeSettings,
  type ValidationSettingsWithObligations,
} from '../core/validator-runtime-settings.js';
import type { ConstraintValidator } from '../validators/constraint-validator.js';
import type { ExtensionValidator } from '../validators/extension-validator.js';
import {
  evaluateInstanceObligations,
  evaluateInstanceObligationsWithInheritance,
  extractElementObligations,
  extractInheritedObligationProfiles,
  matchesObligationActor,
  resolveInheritedObligationProfiles,
  summarizeActorObligations,
  validateInstanceObligations,
  validateInstanceObligationsWithInheritance,
  type ObligationProfileLoader,
} from '../validators/obligation-instance-validator.js';
import type { SlicingValidator } from '../validators/slicing-validator.js';

const R4_OBL_EXT = 'http://hl7.org/fhir/tools/StructureDefinition/obligation';
const R5_OBL_EXT = 'http://hl7.org/fhir/StructureDefinition/obligation';
const R4_INHERIT_EXT = 'http://hl7.org/fhir/tools/StructureDefinition/inherit-obligations';
const R5_INHERIT_EXT = 'http://hl7.org/fhir/StructureDefinition/inherit-obligations';

const ACTOR_HDR_CREATOR = 'http://hl7.eu/fhir/hdr/ActorDefinition/actor-creator-eu-hdr';
const ACTOR_HDR_CONSUMER = 'http://hl7.eu/fhir/hdr/ActorDefinition/actor-consumer-eu-hdr';
const ACTOR_IPS_CREATOR_V2 = 'http://hl7.org/fhir/uv/ips/ActorDefinition/Creator|2.0.1';

const BUNDLED_PROFILES_DIR = resolveDefaultBundledProfilesPath();

function makeOblExt(url: string, code: string, actors: string[] = []): Record<string, unknown> {
  return {
    url,
    extension: [
      { url: 'code', valueCode: code },
      ...actors.map(actor => ({ url: 'actor', valueCanonical: actor })),
    ],
  };
}

function createProfileExecutor(profileLoader?: DatatypeProfileLoader): ProfileExecutor {
  const mockExtension = { validateExtensions: vi.fn().mockResolvedValue([]) } as unknown as ExtensionValidator;
  const mockSlicing = {
    setMustSupportSeverity: vi.fn(),
    validateSlicing: vi.fn().mockResolvedValue([]),
  } as unknown as SlicingValidator;
  const mockConstraint = { validate: vi.fn().mockResolvedValue([]) } as unknown as ConstraintValidator;
  return new ProfileExecutor(mockExtension, mockSlicing, mockConstraint, undefined, profileLoader);
}

describe('P3 Block 3A: End-to-End FHIR Actor Obligation Enforcement', () => {
  const PATIENT_OBL_SD: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.eu/fhir/hdr/StructureDefinition/patient-eu-hdr',
    version: '0.1.0-ballot',
    name: 'PatientEuHdr',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    snapshot: {
      element: [
        { id: 'Patient', path: 'Patient', min: 0, max: '*' },
        {
          id: 'Patient.identifier',
          path: 'Patient.identifier',
          min: 0,
          max: '*',
          extension: [
            makeOblExt(R4_OBL_EXT, 'SHALL:populate', [ACTOR_HDR_CREATOR]),
            makeOblExt(R5_OBL_EXT, 'SHALL:handle', [ACTOR_HDR_CONSUMER]),
          ],
        },
        {
          id: 'Patient.name',
          path: 'Patient.name',
          min: 0,
          max: '*',
          extension: [
            makeOblExt(R5_OBL_EXT, 'SHALL:populate-if-known', [ACTOR_HDR_CREATOR]),
            makeOblExt(R5_OBL_EXT, 'SHALL:display', [ACTOR_HDR_CONSUMER]),
          ],
        },
        {
          id: 'Patient.birthDate',
          path: 'Patient.birthDate',
          min: 0,
          max: '1',
          extension: [
            makeOblExt(R4_OBL_EXT, 'SHALL:able-to-populate', [ACTOR_IPS_CREATOR_V2]),
            makeOblExt(R5_OBL_EXT, 'SHALL:persist', [ACTOR_HDR_CONSUMER]),
          ],
        },
        {
          id: 'Patient.gender',
          path: 'Patient.gender',
          min: 0,
          max: '1',
          extension: [
            makeOblExt(R5_OBL_EXT, 'SHALL:no-error', [ACTOR_HDR_CONSUMER]),
          ],
        },
        {
          id: 'Patient.photo',
          path: 'Patient.photo',
          min: 0,
          max: '*',
          extension: [
            makeOblExt(R5_OBL_EXT, 'SHALL:not-populate', [ACTOR_HDR_CREATOR]),
          ],
        },
        {
          id: 'Patient.link',
          path: 'Patient.link',
          min: 0,
          max: '*',
          extension: [
            makeOblExt(R4_OBL_EXT, 'SHALL:will-not-send', [ACTOR_HDR_CREATOR]),
          ],
        },
        {
          id: 'Patient.contact',
          path: 'Patient.contact',
          min: 0,
          max: '*',
        },
        {
          id: 'Patient.contact.telecom',
          path: 'Patient.contact.telecom',
          min: 0,
          max: '*',
          extension: [
            makeOblExt(R5_OBL_EXT, 'SHALL:populate', [ACTOR_HDR_CREATOR]),
          ],
        },
        {
          id: 'Patient.deceased[x]:deceasedBoolean',
          path: 'Patient.deceased[x]',
          sliceName: 'deceasedBoolean',
          min: 0,
          max: '1',
          extension: [
            makeOblExt(R5_OBL_EXT, 'SHOULD:populate', [ACTOR_HDR_CREATOR]),
          ],
        },
      ],
    },
  };

  describe('1. Actor matching (role modes, exact ActorDefinition canonicals, |version, short names)', () => {
    it('matches exact canonical URLs, optional |version, and graceful short names while isolating domains', () => {
      const hdrCreatorObl = { code: 'SHALL:populate', actors: [ACTOR_HDR_CREATOR], sourceExtensionUrl: R4_OBL_EXT };
      const ipsVersionedObl = { code: 'SHALL:able-to-populate', actors: [ACTOR_IPS_CREATOR_V2], sourceExtensionUrl: R4_OBL_EXT };
      const consumerNoErrorObl = { code: 'SHALL:no-error', actors: [ACTOR_HDR_CONSUMER], sourceExtensionUrl: R5_OBL_EXT };
      const actorlessObl = { code: 'SHALL:populate', actors: [], sourceExtensionUrl: R5_OBL_EXT };

      // Exact canonical match
      expect(matchesObligationActor(hdrCreatorObl, ACTOR_HDR_CREATOR)).toBe(true);
      expect(matchesObligationActor(hdrCreatorObl, `${ACTOR_HDR_CREATOR}|0.1.0-ballot`)).toBe(true);
      expect(matchesObligationActor(hdrCreatorObl, ACTOR_HDR_CONSUMER)).toBe(false);
      // Domain isolation for full URLs sharing a short name
      expect(matchesObligationActor(hdrCreatorObl, 'http://other.example/ActorDefinition/actor-creator-eu-hdr')).toBe(false);

      // Versioned canonical matching
      expect(matchesObligationActor(ipsVersionedObl, 'http://hl7.org/fhir/uv/ips/ActorDefinition/Creator|2.0.1')).toBe(true);
      expect(matchesObligationActor(ipsVersionedObl, 'http://hl7.org/fhir/uv/ips/ActorDefinition/Creator')).toBe(true);
      expect(matchesObligationActor(ipsVersionedObl, 'http://hl7.org/fhir/uv/ips/ActorDefinition/Creator|1.0.0')).toBe(false);

      // Graceful short-name matching
      expect(matchesObligationActor(hdrCreatorObl, 'actor-creator-eu-hdr')).toBe(true);
      expect(matchesObligationActor(hdrCreatorObl, 'ACTOR-CREATOR-EU-HDR')).toBe(true);
      expect(matchesObligationActor(ipsVersionedObl, 'Creator')).toBe(true);
      expect(matchesObligationActor(ipsVersionedObl, 'Creator|2.0.1')).toBe(true);
      expect(matchesObligationActor(ipsVersionedObl, 'Creator|1.0.0')).toBe(false);

      // Consumer SHALL:no-error & role modes
      expect(matchesObligationActor(consumerNoErrorObl, 'consumer')).toBe(true);
      expect(matchesObligationActor(consumerNoErrorObl, 'producer')).toBe(false);
      expect(matchesObligationActor(consumerNoErrorObl, 'all')).toBe(true);
      expect(matchesObligationActor(consumerNoErrorObl, ACTOR_HDR_CONSUMER)).toBe(true);

      // Actorless obligation applies to any actor
      expect(matchesObligationActor(actorlessObl, ACTOR_HDR_CREATOR)).toBe(true);
      expect(matchesObligationActor(actorlessObl, 'consumer')).toBe(false); // producer code filtered in consumer role mode
      expect(matchesObligationActor(actorlessObl, 'producer')).toBe(true);
    });

    it('evaluates all R4/R5 positive + negative codes and builds deterministic issues and ActorObligationSummary', () => {
      const resource = {
        resourceType: 'Patient',
        id: 'p-1',
        identifier: [{ system: 'http://example.org/id', value: '123' }],
        // Patient.name missing (SHALL:populate-if-known)
        // Patient.photo populated despite SHALL:not-populate!
        photo: [{ contentType: 'image/png', url: 'https://example.org/p.png' }],
        // Patient.link populated despite SHALL:will-not-send!
        link: [{ other: { reference: 'Patient/p-2' }, type: 'seealso' }],
        // Patient.contact absent -> Patient.contact.telecom skipped
      };

      const evaluation = evaluateInstanceObligations({
        resource,
        structureDef: PATIENT_OBL_SD,
        actor: ACTOR_HDR_CREATOR,
        severity: 'error',
      });

      expect(evaluation.summary).toEqual({
        actor: ACTOR_HDR_CREATOR,
        evaluated: 4, // identifier (satisfied), name (missing), photo (prohibited), link (prohibited)
        satisfied: 1,
        missing: 1,
        prohibited: 2,
      });

      expect(evaluation.issues).toHaveLength(3);
      const missingName = evaluation.issues.find(i => i.path === 'Patient.name');
      expect(missingName).toMatchObject({
        aspect: 'profile',
        severity: 'error',
        code: 'profile-obligation-missing',
        path: 'Patient.name',
        profile: PATIENT_OBL_SD.url,
        details: expect.objectContaining({
          actor: ACTOR_HDR_CREATOR,
          obligationCode: 'SHALL:populate-if-known',
          sourceProfile: PATIENT_OBL_SD.url,
        }),
      });

      const prohibitedPhoto = evaluation.issues.find(i => i.path === 'Patient.photo');
      expect(prohibitedPhoto).toMatchObject({
        aspect: 'profile',
        severity: 'error',
        code: 'profile-obligation-prohibited',
        path: 'Patient.photo',
        details: expect.objectContaining({
          actor: ACTOR_HDR_CREATOR,
          obligationCode: 'SHALL:not-populate',
          sourceProfile: PATIENT_OBL_SD.url,
        }),
      });

      const prohibitedLink = evaluation.issues.find(i => i.path === 'Patient.link');
      expect(prohibitedLink).toMatchObject({
        aspect: 'profile',
        severity: 'error',
        code: 'profile-obligation-prohibited',
        path: 'Patient.link',
        details: expect.objectContaining({
          actor: ACTOR_HDR_CREATOR,
          obligationCode: 'SHALL:will-not-send',
          sourceProfile: PATIENT_OBL_SD.url,
        }),
      });

      // Deterministic IDs across repeated evaluations
      const repeat = evaluateInstanceObligations({
        resource,
        structureDef: PATIENT_OBL_SD,
        actor: ACTOR_HDR_CREATOR,
        severity: 'error',
      });
      expect(repeat.issues.map(i => i.id)).toEqual(evaluation.issues.map(i => i.id));
    });

    it('treats absent negative obligations as satisfied and evaluates consumer SHALL:handle/display/persist/no-error', () => {
      const cleanProducerPatient = {
        resourceType: 'Patient',
        id: 'p-clean',
        identifier: [{ value: '123' }],
        name: [{ family: 'Schmidt' }],
      };

      const producerSummary = summarizeActorObligations({
        resource: cleanProducerPatient,
        structureDef: PATIENT_OBL_SD,
        actor: ACTOR_HDR_CREATOR,
      });
      expect(producerSummary).toEqual({
        actor: ACTOR_HDR_CREATOR,
        evaluated: 4, // identifier, name, photo (absent = satisfied), link (absent = satisfied)
        satisfied: 4,
        missing: 0,
        prohibited: 0,
      });
      expect(validateInstanceObligations({
        resource: cleanProducerPatient,
        structureDef: PATIENT_OBL_SD,
        actor: ACTOR_HDR_CREATOR,
      })).toEqual([]);

      const consumerEval = evaluateInstanceObligations({
        resource: cleanProducerPatient,
        structureDef: PATIENT_OBL_SD,
        actor: 'consumer',
        severity: 'info',
      });
      expect(consumerEval.summary).toEqual({
        actor: 'consumer',
        evaluated: 4, // identifier (handle), name (display), birthDate (persist), gender (no-error)
        satisfied: 2,
        missing: 2,
        prohibited: 0,
      });
      const issueDetails = (details: string | Record<string, unknown> | undefined): Record<string, unknown> | undefined =>
        typeof details === 'object' && details !== null ? details : undefined;
      expect(consumerEval.issues.map(i => ({ path: i.path, code: issueDetails(i.details)?.obligationCode, severity: i.severity }))).toEqual([
        { path: 'Patient.birthDate', code: 'SHALL:persist', severity: 'info' },
        { path: 'Patient.gender', code: 'SHALL:no-error', severity: 'info' },
      ]);
    });
  });

  describe('2. inherit-obligations resolution via StructureDefinitionLoader.loadReferencedProfile', () => {
    const GRANDPARENT_OBL_URL = 'http://hl7.eu/fhir/base/StructureDefinition/patient-base-obl';
    const PARENT_OBL_URL = 'http://hl7.eu/fhir/hdr/StructureDefinition/patient-obl-eu-hdr';
    const CHILD_PROFILE_URL = 'http://hl7.eu/fhir/hdr/StructureDefinition/patient-clinical-eu-hdr';

    const GRANDPARENT_OBL_SD: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: GRANDPARENT_OBL_URL,
      name: 'PatientBaseObl',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      extension: [
        // Deliberate cycle back to child profile to verify cycle protection
        { url: R5_INHERIT_EXT, valueCanonical: CHILD_PROFILE_URL },
      ],
      differential: {
        element: [
          {
            id: 'Patient.birthDate',
            path: 'Patient.birthDate',
            extension: [makeOblExt(R5_OBL_EXT, 'SHALL:populate', [ACTOR_HDR_CREATOR])],
          },
        ],
      },
    };

    const PARENT_OBL_SD: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: PARENT_OBL_URL,
      name: 'PatientOblEuHdr',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      extension: [
        { url: R4_INHERIT_EXT, valueCanonical: GRANDPARENT_OBL_URL },
      ],
      snapshot: {
        element: [
          { id: 'Patient', path: 'Patient' },
          {
            id: 'Patient.name',
            path: 'Patient.name',
            extension: [makeOblExt(R5_OBL_EXT, 'SHALL:populate', [ACTOR_HDR_CREATOR])],
          },
          {
            id: 'Patient.photo',
            path: 'Patient.photo',
            extension: [makeOblExt(R5_OBL_EXT, 'SHALL:not-populate', [ACTOR_HDR_CREATOR])],
          },
        ],
      },
    };

    const CHILD_PROFILE_SD: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: CHILD_PROFILE_URL,
      name: 'PatientClinicalEuHdr',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      extension: [
        { url: R5_INHERIT_EXT, valueCanonical: PARENT_OBL_URL },
        { url: R4_INHERIT_EXT, valueCanonical: 'http://example.org/StructureDefinition/missing-obl' },
      ],
      snapshot: {
        element: [
          { id: 'Patient', path: 'Patient' },
          {
            id: 'Patient.identifier',
            path: 'Patient.identifier',
            extension: [makeOblExt(R4_OBL_EXT, 'SHALL:populate', [ACTOR_HDR_CREATOR])],
          },
          // Also declares Patient.name on root -> must not double-count with PARENT_OBL_SD
          {
            id: 'Patient.name',
            path: 'Patient.name',
            extension: [makeOblExt(R5_OBL_EXT, 'SHALL:populate', [ACTOR_HDR_CREATOR])],
          },
        ],
      },
    };

    it('resolves transitive R4/R5 inherit-obligations via loadReferencedProfile, avoids cycles, and tracks sourceProfile', async () => {
      const profiles = new Map<string, StructureDefinition>([
        [PARENT_OBL_URL, PARENT_OBL_SD],
        [GRANDPARENT_OBL_URL, GRANDPARENT_OBL_SD],
        [CHILD_PROFILE_URL, CHILD_PROFILE_SD],
      ]);
      const loadReferencedProfile = vi.fn(
        async (url: string, _source: StructureDefinition | null | undefined, _fhirVersion?: 'R4' | 'R5' | 'R6') =>
          profiles.get(url) ?? null,
      );
      const loader: ObligationProfileLoader = { loadReferencedProfile };

      expect(extractInheritedObligationProfiles(CHILD_PROFILE_SD)).toEqual([
        PARENT_OBL_URL,
        'http://example.org/StructureDefinition/missing-obl',
      ]);

      const resolved = await resolveInheritedObligationProfiles(CHILD_PROFILE_SD, loader, 'R4');
      expect(resolved.map(sd => sd.url)).toEqual([PARENT_OBL_URL, GRANDPARENT_OBL_URL]);
      expect(loadReferencedProfile).toHaveBeenCalledWith(PARENT_OBL_URL, CHILD_PROFILE_SD, 'R4');
      expect(loadReferencedProfile).toHaveBeenCalledWith(GRANDPARENT_OBL_URL, PARENT_OBL_SD, 'R4');

      const evaluation = await evaluateInstanceObligationsWithInheritance({
        resource: {
          resourceType: 'Patient',
          id: 'p-inh',
          photo: [{ url: 'https://example.org/a.jpg' }],
        },
        structureDef: CHILD_PROFILE_SD,
        actor: ACTOR_HDR_CREATOR,
        profileLoader: loader,
        fhirVersion: 'R4',
      });

      expect(evaluation.resolvedInheritedProfiles).toEqual([PARENT_OBL_URL, GRANDPARENT_OBL_URL]);
      expect(evaluation.summary).toEqual({
        actor: ACTOR_HDR_CREATOR,
        evaluated: 4, // identifier (root), name (deduped to root), photo (parent), birthDate (grandparent)
        satisfied: 0,
        missing: 3,
        prohibited: 1,
      });

      const byPath = new Map(evaluation.issues.map(i => [i.path, i]));
      const detailsOf = (issue: { details?: string | Record<string, unknown> } | undefined): Record<string, unknown> | undefined =>
        issue && typeof issue.details === 'object' && issue.details !== null ? issue.details : undefined;
      expect(detailsOf(byPath.get('Patient.identifier'))?.sourceProfile).toBe(CHILD_PROFILE_URL);
      expect(detailsOf(byPath.get('Patient.name'))?.sourceProfile).toBe(CHILD_PROFILE_URL);
      expect(byPath.get('Patient.photo')?.code).toBe('profile-obligation-prohibited');
      expect(detailsOf(byPath.get('Patient.photo'))?.sourceProfile).toBe(PARENT_OBL_URL);
      expect(byPath.get('Patient.birthDate')?.code).toBe('profile-obligation-missing');
      expect(detailsOf(byPath.get('Patient.birthDate'))?.sourceProfile).toBe(GRANDPARENT_OBL_URL);
    });

    it('caps total resolved inherited obligation profiles on wide fan-out graphs', async () => {
      const fanOutCount = 80;
      const rootWithFanOut: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/patient-wide-fanout',
        name: 'PatientWideFanOut',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        extension: Array.from({ length: fanOutCount }, (_, i) => ({
          url: R5_INHERIT_EXT,
          valueCanonical: `http://example.org/StructureDefinition/obl-fanout-${i}`,
        })),
      };
      const loadReferencedProfile = vi.fn(async (url: string): Promise<StructureDefinition> => ({
        resourceType: 'StructureDefinition',
        url,
        name: 'FanOutObl',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
      }));

      const resolved = await resolveInheritedObligationProfiles(rootWithFanOut, { loadReferencedProfile }, 'R4');
      expect(resolved).toHaveLength(64);
      expect(loadReferencedProfile).toHaveBeenCalledTimes(64);
    });
  });

  describe('3. Opt-in ProfileExecutor & validator-runtime-settings wiring (zero change by default)', () => {
    it('emits zero obligation issues by default and evaluates obligations when opted in via context, ALS, or loader settings', async () => {
      const inheritedOblUrl = 'http://example.org/StructureDefinition/patient-inherited-obl';
      const inheritedOblSd: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: inheritedOblUrl,
        name: 'PatientInheritedObl',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        differential: {
          element: [
            {
              id: 'Patient.gender',
              path: 'Patient.gender',
              extension: [makeOblExt(R5_OBL_EXT, 'SHALL:populate', [ACTOR_HDR_CREATOR])],
            },
          ],
        },
      };

      const rootSd: StructureDefinition = {
        ...PATIENT_OBL_SD,
        extension: [{ url: R5_INHERIT_EXT, valueCanonical: inheritedOblUrl }],
      };

      const loader = {
        loadReferencedProfile: vi.fn(async (url: string) => (url === inheritedOblUrl ? inheritedOblSd : null)),
        isAutoDownloadEnabled: vi.fn(() => false),
        setAutoDownload: vi.fn(),
        setProfileSourcesConfig: vi.fn(),
        setAllowedPackages: vi.fn(),
        setPackageVersionPins: vi.fn(),
      } as unknown as StructureDefinitionLoader;

      const executor = createProfileExecutor(loader);
      const baseContext: ProfileValidationContext = {
        resource: {
          resourceType: 'Patient',
          id: 'p-exec',
          identifier: [{ value: '123' }],
          photo: [{ url: 'https://example.org/photo.png' }],
        },
        resourceType: 'Patient',
        profileUrl: rootSd.url,
        fhirVersion: 'R4',
        structureDef: rootSd,
        strictMode: false,
        getValueAtPath: () => undefined,
      };

      // (a) Default: obligationActor is undefined -> 0 obligation issues and zero loadReferencedProfile calls
      const defaultIssues = await executor.validate(baseContext);
      expect(defaultIssues).toEqual([]);
      expect(loader.loadReferencedProfile).not.toHaveBeenCalled();

      // (b) Explicit ProfileValidationContext opt-in
      const explicitIssues = await executor.validate({
        ...baseContext,
        obligationActor: ACTOR_HDR_CREATOR,
        obligationSeverity: 'error',
      });
      expect(explicitIssues.map(i => ({ code: i.code, path: i.path, severity: i.severity }))).toEqual([
        { code: 'profile-obligation-missing', path: 'Patient.name', severity: 'error' },
        { code: 'profile-obligation-prohibited', path: 'Patient.photo', severity: 'error' },
        { code: 'profile-obligation-missing', path: 'Patient.gender', severity: 'error' },
      ]);
      const detailsRecord = (details: string | Record<string, unknown> | undefined): Record<string, unknown> | undefined =>
        typeof details === 'object' && details !== null ? details : undefined;
      expect(detailsRecord(explicitIssues.find(i => i.path === 'Patient.gender')?.details)?.sourceProfile).toBe(inheritedOblUrl);

      // (c) AsyncLocalStorage scope via withObligationRuntimeSettings (including concurrent isolation)
      const [alsProducerIssues, alsConsumerIssues] = await Promise.all([
        withObligationRuntimeSettings({ obligationActor: 'actor-creator-eu-hdr', obligationSeverity: 'warning' }, async () => {
          await Promise.resolve();
          expect(getActiveObligationRuntimeSettings()).toEqual({
            obligationActor: 'actor-creator-eu-hdr',
            obligationSeverity: 'warning',
          });
          return executor.validate(baseContext);
        }),
        withObligationRuntimeSettings({ obligationActor: 'consumer', obligationSeverity: 'info' }, async () => {
          await Promise.resolve();
          return executor.validate(baseContext);
        }),
      ]);
      expect(alsProducerIssues.some(i => i.code === 'profile-obligation-prohibited' && i.severity === 'warning')).toBe(true);
      expect(alsConsumerIssues.every(i => i.code === 'profile-obligation-missing' && i.severity === 'info')).toBe(true);
      expect(getActiveObligationRuntimeSettings()).toBeUndefined();

      // (d) Loader-bound settings via applyProfileLoadingSettings + precedence check
      applyProfileLoadingSettings(loader, {
        obligationActor: 'consumer',
        obligationSeverity: 'info',
      } as ValidationSettingsWithObligations);
      expect(getLoaderObligationRuntimeSettings(loader)).toEqual({
        obligationActor: 'consumer',
        obligationSeverity: 'info',
      });

      const loaderIssues = await executor.validate(baseContext);
      expect(loaderIssues.every(i => i.severity === 'info' && detailsRecord(i.details)?.actor === 'consumer')).toBe(true);

      // Precedence: explicit > ALS > loader
      expect(resolveEffectiveObligationSettings(
        { obligationActor: 'producer' },
        loader,
      )).toEqual({ obligationActor: 'producer', obligationSeverity: 'info' });
      expect(withObligationRuntimeSettings({ obligationActor: 'all', obligationSeverity: 'error' }, () =>
        resolveEffectiveObligationSettings(undefined, loader),
      )).toEqual({ obligationActor: 'all', obligationSeverity: 'error' });

      // Re-applying plain ValidationSettings without obligation keys clears stale loader-bound settings
      applyProfileLoadingSettings(loader, {} as ValidationSettingsWithObligations);
      expect(getLoaderObligationRuntimeSettings(loader)).toBeUndefined();
      expect(await executor.validate(baseContext)).toEqual([]);

      // Explicit clear helper also works cleanly
      setLoaderObligationRuntimeSettings(loader, { obligationActor: 'producer' });
      expect(getLoaderObligationRuntimeSettings(loader)).toEqual({ obligationActor: 'producer' });
      setLoaderObligationRuntimeSettings(loader, undefined);
      expect(await executor.validate(baseContext)).toEqual([]);
      expect(resolveObligationRuntimeSettings({ obligationActor: '   ', obligationSeverity: 'invalid' as never })).toEqual({});
    });
  });

  describe('4. End-to-end RecordsValidator pipeline with bundled HL7 Europe HDR obligation profile', () => {
    it('enforces actor obligations through RecordsValidator.validate() only when opted in', async () => {
      if (!BUNDLED_PROFILES_DIR) return;
      const hdrAllergyPath = path.join(
        BUNDLED_PROFILES_DIR,
        'hl7.fhir.eu.hdr#0.1.0-ballot',
        'package',
        'StructureDefinition-allergyIntolerance-obl-eu-hdr.json',
      );
      if (!existsSync(hdrAllergyPath)) return;

      const hdrSd = JSON.parse(readFileSync(hdrAllergyPath, 'utf8')) as StructureDefinition;
      expect((hdrSd.snapshot?.element ?? []).some(el => extractElementObligations(el).length > 0)).toBe(true);

      const validator = new RecordsValidator({
        packageCachePath: BUNDLED_PROFILES_DIR,
        bundledProfilesPath: BUNDLED_PROFILES_DIR,
        autoDownload: false,
        preloadPackageInventory: false,
        prewarmProfileSource: false,
        terminologyResolution: { strategy: 'local-only' },
        terminologyPackageDirectories: [BUNDLED_PROFILES_DIR],
      });

      const sparseAllergy = {
        resourceType: 'AllergyIntolerance',
        id: 'hdr-allergy-sparse',
        clinicalStatus: {
          coding: [{ system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical', code: 'active' }],
        },
        patient: { reference: 'Patient/p1' },
      };

      // Default validation: zero actor obligation issues
      const defaultIssues = await validator.validate(sparseAllergy, hdrSd.url, 'R4');
      expect(defaultIssues.filter(i => i.code === 'profile-obligation-missing' || i.code === 'profile-obligation-prohibited')).toEqual([]);

      // Opt-in via withObligationRuntimeSettings using exact HDR ActorDefinition canonical URL
      const exactActor = 'http://hl7.eu/fhir/laboratory/actor-creator-eu-hdr';
      const optInIssues = await withObligationRuntimeSettings(
        { obligationActor: exactActor, obligationSeverity: 'error' },
        () => validator.validate(sparseAllergy, hdrSd.url, 'R4'),
      );
      const obligationIssues = optInIssues.filter(i => i.code === 'profile-obligation-missing');
      expect(obligationIssues.map(i => i.path)).toContain('AllergyIntolerance.code');
      expect(obligationIssues.every(i => i.severity === 'error')).toBe(true);
      expect(obligationIssues.every(i => typeof i.details === 'object' && i.details !== null && i.details.actor === exactActor)).toBe(true);
      expect(obligationIssues.every(i => typeof i.details === 'object' && i.details !== null && i.details.sourceProfile === hdrSd.url)).toBe(true);

      // Opt-in via short name ('actor-consumer-eu-hdr') with info severity
      const consumerIssues = await withObligationRuntimeSettings(
        { obligationActor: 'actor-consumer-eu-hdr', obligationSeverity: 'info' },
        () => validator.validate(sparseAllergy, hdrSd.url, 'R4'),
      );
      const consumerOblIssues = consumerIssues.filter(i => i.code === 'profile-obligation-missing');
      expect(consumerOblIssues.map(i => i.path)).toContain('AllergyIntolerance.code');
      expect(consumerOblIssues.every(i => i.severity === 'info')).toBe(true);

      // Direct async helper sanity check
      const directIssues = await validateInstanceObligationsWithInheritance({
        resource: sparseAllergy,
        structureDef: hdrSd,
        actor: 'actor-creator-eu-hdr',
        profileLoader: validator.getSdLoader(),
        fhirVersion: 'R4',
      });
      expect(directIssues.map(i => i.path)).toContain('AllergyIntolerance.code');
    }, 60_000);
  });
});
