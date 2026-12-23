import { computeValidationIssueId, FHIR_CORE_EXTENSION_PACKAGE_SET, FHIR_CORE_EXTENSION_PACKAGE_VERSIONS, FHIR_CORE_PACKAGE_SET, FHIR_CORE_PACKAGE_VERSIONS, FHIR_CORE_TERMINOLOGY_PACKAGE_SET, FHIR_CORE_TERMINOLOGY_PACKAGE_VERSIONS, normalizeCanonicalPath, normalizeMessageText, removeAsciiControlCharacters } from '../index.js';
import { buildValidationIssueProvenance, inferValidationIssueSourceExecutor } from '../issue-provenance';
import { PERFORMANCE_LIMITS } from '../settings-performance';
import { EngineValidationSettingsUpdateSchema, parseEngineSettings } from '../settings-schema.js';
import { TerminologyResolutionSchema } from '../settings-terminology-schema.js';
import { getDefaultEngineValidationSettingsForVersion, getDefaultPerformanceSettings, R4_DEFAULT_INCLUDED_RESOURCE_TYPES, R5_DEFAULT_INCLUDED_RESOURCE_TYPES } from '../settings-utils';
import { describe, expect, it } from 'vitest';

describe("core-package-pins", () => {
  describe('FHIR core package pins', () => {
    it('pins R4B core as a distinct maintenance-release package', () => {
      expect(FHIR_CORE_PACKAGE_SET)
        .toHaveLength(Object.keys(FHIR_CORE_PACKAGE_VERSIONS).length);
      expect(FHIR_CORE_PACKAGE_SET).toContainEqual({
        id: 'hl7.fhir.r4b.core',
        version: '4.3.0',
      });
    });

    it('pins core terminology packages for deterministic local binding checks', () => {
      expect(FHIR_CORE_TERMINOLOGY_PACKAGE_SET)
        .toHaveLength(Object.keys(FHIR_CORE_TERMINOLOGY_PACKAGE_VERSIONS).length);
      expect(FHIR_CORE_TERMINOLOGY_PACKAGE_SET).toContainEqual({
        id: 'hl7.terminology.r5',
        version: '7.1.0',
      });
    });

    it('pins core extension packages for deterministic local extension checks', () => {
      expect(FHIR_CORE_EXTENSION_PACKAGE_SET)
        .toHaveLength(Object.keys(FHIR_CORE_EXTENSION_PACKAGE_VERSIONS).length);
      expect(FHIR_CORE_EXTENSION_PACKAGE_SET).toContainEqual({
        id: 'hl7.fhir.uv.extensions.r4',
        version: '5.3.0',
      });
      expect(FHIR_CORE_EXTENSION_PACKAGE_SET).toContainEqual({
        id: 'hl7.fhir.uv.extensions.r5',
        version: '5.3.0',
      });
    });
  });
});

describe("issue-identity", () => {
  describe('validation issue identity', () => {
    it('normalizes Bundle embedded-resource markers and array indexes out of canonical paths', () => {
      expect(normalizeCanonicalPath(
        'Bundle.entry[12].resource/*Composition/comp-1*/.section[7].entry[11]'
      )).toEqual({
        normalized: 'bundle.entry.resource.section.entry',
        truncated: false,
      });
    });

    it('normalizes FHIR choice placeholders for canonical identity', () => {
      expect(normalizeCanonicalPath('Observation.effective[x]')).toEqual({
        normalized: 'observation.effective',
        truncated: false,
      });
    });

    it('removes ASCII control characters consistently from paths and messages', () => {
      expect(removeAsciiControlCharacters('A\u0000B\u007fC')).toBe('ABC');
      expect(normalizeCanonicalPath('\tPatient.\nname\u0000')).toEqual({
        normalized: 'patient.name',
        truncated: false,
      });
      expect(normalizeMessageText('  Invalid\n\tname\u007f  ')).toEqual({
        normalized: 'invalid name',
        truncated: false,
      });
    });

    it('keeps issue ids stable across concrete array indexes and embedded resource ids', () => {
      const base = {
        aspect: 'profile',
        severity: 'error',
        code: 'profile-constraint-violation',
        resourceType: 'Bundle',
        message: 'Composition section entry is invalid',
        ruleId: 'cmp-1',
      };

      expect(computeValidationIssueId({
        ...base,
        path: 'Bundle.entry[0].resource/*Composition/comp-1*/.section[7].entry[11]',
      })).toBe(computeValidationIssueId({
        ...base,
        path: 'Bundle.entry[3].resource/*Composition/comp-9*/.section[2].entry[4]',
      }));
    });
  });
});

describe("issue-provenance", () => {
  describe('validation issue provenance', () => {
    it('preserves raw and canonical codes for normalized issue taxonomy', () => {
      expect(buildValidationIssueProvenance({
        rawCode: 'invalid',
        canonicalCode: 'terminology-coding-system-valueset',
        ruleId: null,
        profile: 'http://example.test/Profile',
      })).toEqual({
        rawCode: 'invalid',
        canonicalCode: 'terminology-coding-system-valueset',
        sourceExecutor: 'terminology',
        profile: 'http://example.test/Profile',
        verification: 'verified',
        confidence: 'high',
      });
    });

    it('classifies terminology coverage gaps as medium-confidence unverified issues', () => {
      expect(buildValidationIssueProvenance({
        rawCode: 'terminology-code-invalid',
        canonicalCode: 'terminology-codesystem-unresolvable',
        message: 'CodeSystem could not be validated',
      })).toEqual(expect.objectContaining({
        sourceExecutor: 'terminology',
        verification: 'unverified',
        confidence: 'medium',
      }));
    });

    it('verifies a missing Coding.system finding despite terminology wording in its message', () => {
      expect(buildValidationIssueProvenance({
        canonicalCode: 'terminology-coding-missing-system',
        message: 'Coding has no system. A code with no system has no defined meaning, and it cannot be validated. A system should be provided',
      })).toMatchObject({ verification: 'verified', confidence: 'high' });
    });

    it('infers source executor from aspect before code heuristics', () => {
      expect(inferValidationIssueSourceExecutor({
        aspect: 'profile',
        canonicalCode: 'binding-required-missing',
      })).toBe('profile');
    });

    it('infers source executor from known issue code families', () => {
      expect(inferValidationIssueSourceExecutor({ canonicalCode: 'reference-not-found' })).toBe('reference');
      expect(inferValidationIssueSourceExecutor({ canonicalCode: 'profile-slice-min-cardinality' })).toBe('profile');
      expect(inferValidationIssueSourceExecutor({ canonicalCode: 'structural-cardinality-min' })).toBe('structural');
    });
  });
});

describe("settings-defaults", () => {
  describe('validation settings defaults', () => {
    it.each(['R4', 'R5', 'R6'] as const)('starts %s without domain package pins', version => {
      const settings = getDefaultEngineValidationSettingsForVersion(version);
      expect(settings.packageDownload?.pinnedVersions).toEqual({});
      expect('hapiConfig' in settings).toBe(false);
      expect('listViewPollingInterval' in settings).toBe(false);
    });
    it('includes Bundle in default R4 and R5 validation resource types', () => {
      expect(R4_DEFAULT_INCLUDED_RESOURCE_TYPES).toContain('Bundle');
      expect(R5_DEFAULT_INCLUDED_RESOURCE_TYPES).toContain('Bundle');
    });

    it('enables Bundle validation in generated default settings', () => {
      expect(getDefaultEngineValidationSettingsForVersion('R4').resourceTypes.includedTypes).toContain('Bundle');
      expect(getDefaultEngineValidationSettingsForVersion('R5').resourceTypes.includedTypes).toContain('Bundle');
    });

    it.each(['R4', 'R5', 'R6'] as const)('exposes %s as the canonical top-level version', version => {
      expect(getDefaultEngineValidationSettingsForVersion(version).fhirVersion).toBe(version);
    });

    it('covers clinical R4 resource types that must not be omitted from a default full run', () => {
      expect(R4_DEFAULT_INCLUDED_RESOURCE_TYPES).toEqual(expect.arrayContaining([
        'MedicationStatement',
        'MedicationAdministration',
        'Specimen',
        'Consent',
        'RequestGroup',
        'QuestionnaireResponse',
        'ImagingStudy',
        'RiskAssessment',
      ]));
    });

    it('disables imposed profile policies by default', () => {
      expect(getDefaultEngineValidationSettingsForVersion('R4').imposedProfiles).toEqual({
        enabled: false,
        policies: [],
      });
      expect(getDefaultEngineValidationSettingsForVersion('R5').imposedProfiles).toEqual({
        enabled: false,
        policies: [],
      });
    });

    it('allows the curated NPHIES R4 package to resolve declared profiles', () => {
      expect(
        getDefaultEngineValidationSettingsForVersion('R4').packageDownload?.approvedPackages,
      ).toContain('nphies-fs');
    });

    it('excludes core example archives and includes DE/EU/DACH/Benelux/International allowlists', () => {
      const r4Approved = getDefaultEngineValidationSettingsForVersion('R4').packageDownload?.approvedPackages ?? [];
      const r5Approved = getDefaultEngineValidationSettingsForVersion('R5').packageDownload?.approvedPackages ?? [];

      expect(r4Approved).not.toContain('hl7.fhir.r4.examples');
      expect(r5Approved).not.toContain('hl7.fhir.r5.examples');

      expect(r4Approved).toEqual(expect.arrayContaining([
        'de.abda.*',
        'de.gkvsv.*',
        'de.fhir.*',
        'dvmd.*',
        'xtehr.eu.*',
        'myhealth.eu.*',
        'ch.fhir.*',
        'nictiz.fhir.*',
        'hl7.at.fhir.*',
        'hl7.fhir.at.*',
        'hl7.fhir.fr.*',
        'ans.fr.*',
        'hl7.fhir.au.*',
        'jp-core.*',
        'jpfhir-*',
      ]));

      expect(r5Approved).toEqual(expect.arrayContaining([
        'hl7.eu.*',
        'hl7.fhir.eu.*',
        'ihe.*',
        'de.einwilligungsmanagement',
        'de.abda.*',
        'de.gkvsv.*',
        'de.fhir.*',
        'xtehr.eu.*',
        'ch.fhir.*',
        'nictiz.fhir.*',
        'hl7.at.fhir.*',
        'hl7.fhir.at.*',
        'hl7.fhir.fr.*',
        'ans.fr.*',
      ]));
    });

    it('uses high-throughput performance defaults consistently across R4, R5, and limits', () => {
      expect(PERFORMANCE_LIMITS.maxConcurrent.default).toBe(12);
      expect(PERFORMANCE_LIMITS.batchSize.default).toBe(100);
      expect(getDefaultPerformanceSettings()).toEqual({
        maxConcurrent: 12,
        batchSize: 100,
      });
      expect(getDefaultEngineValidationSettingsForVersion('R4').performance).toEqual(getDefaultPerformanceSettings());
      expect(getDefaultEngineValidationSettingsForVersion('R5').performance).toEqual(getDefaultPerformanceSettings());
    });

    it('restores runtime health defaults for legacy terminology servers', () => {
      const defaults = getDefaultEngineValidationSettingsForVersion('R4');
      const terminologyServers = defaults.terminologyServers?.map(({
        failureCount: _failureCount,
        lastFailureTime: _lastFailureTime,
        circuitOpen: _circuitOpen,
        responseTimeAvg: _responseTimeAvg,
        ...server
      }) => server);

      const parsed = parseEngineSettings({ ...defaults, terminologyServers });

      expect(parsed.terminologyServers?.[0]).toMatchObject({
        failureCount: 0,
        lastFailureTime: null,
        circuitOpen: false,
        responseTimeAvg: 0,
      });
    });
  });
});

describe("settings-terminology-defaults", () => {
  describe('default CodeSystem edition settings', () => {
    const parse = (defaultCodeSystemVersions: unknown) => TerminologyResolutionSchema.safeParse({
      strategy: 'local-only', defaultCodeSystemVersions,
    });

    it('keeps defaults opt-in and preserves exact edition values', () => {
      expect(TerminologyResolutionSchema.parse({ strategy: 'local-only' }).defaultCodeSystemVersions).toBeUndefined();
      const editions = { 'http://snomed.info/sct': 'http://snomed.info/sct/900000000000207008/version/20250201' };
      const parsed = parse(editions);
      expect(parsed.success).toBe(true);
      if (parsed.success) expect(parsed.data.defaultCodeSystemVersions).toEqual(editions);
    });

    it.each([
      { '': '1' }, { '__proto__': '1', bad: '1' }, { 'not-a-canonical': '1' },
      { 'http://snomed.info/sct|1': '1' }, { 'http://snomed.info/sct': '' },
      { 'http://snomed.info/sct': ' 1' }, { 'http://snomed.info/sct': '1|2' },
      { 'http://snomed.info/sct': 1 }, { 'http://snomed.info/sct': '1'.repeat(513) },
    ])('rejects malformed canonical/version pins %#', editions => {
      expect(parse(editions).success).toBe(false);
    });

    it('bounds the configured authority map', () => {
      const editions = Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`urn:system:${index}`, '1']));
      expect(parse(editions).success).toBe(false);
    });
  });
});

describe("settings-update-contract", () => {
  describe('settings update wire compatibility', () => {
    it.each([
      {},
      { aspects: { terminology: { enabled: false } } },
      { performance: { batchSize: 25 } },
      { resourceTypes: { includedTypes: ['Observation'] } },
      { mii: { allowHighVolumeOntoserver: false } },
      { recursiveReferenceValidation: { validateTargetProfiles: true } },
      { cacheConfig: { layers: { L1: 'disabled' }, ttl: { validation: 60 } } },
      { terminologyResolution: { snapshot: {}, serverDelegation: { validateCodes: true } } },
      { terminologyResolution: { twoPhaseExpansion: { logMismatches: true } } },
      { advancedTerminology: { hierarchyValidation: { enabled: true } } },
      { advancedTerminology: { crossMappingValidation: { checkPairs: [{ sourceSystem: 'urn:test' }] } } },
      { terminologyFallback: { local: 'cache' }, offlineConfig: { profileCachePath: 'profiles' } },
    ])('preserves a sparse update without inserting absent settings: %j', update => {
      expect(EngineValidationSettingsUpdateSchema.parse(update)).toEqual(update);
    });

    it.each([
      { unexpected: true },
      { hapiConfig: { enabled: false } },
      { listViewPollingInterval: 10000 },
      { aspects: { anomaly: { enabled: false } } },
      { aspects: { unexpected: { enabled: false } } },
      { performance: { batchSize: 0 } },
      { performance: { enableDeltaSearch: true } },
      { terminologyServers: [{ id: 'incomplete' }] },
      { circuitBreaker: { failureThreshold: 3 } },
      { profileSources: { simplifier: true } },
      { imposedProfiles: { policies: [{ resourceType: 'Patient' }] } },
      { advisorRules: [{ id: 'incomplete' }] },
      { packageDownload: { workspaceTemplates: [{ id: 'template' }] } },
      { packageDownload: { serverBindings: [{ packageId: 'hl7.fhir.uv.ips' }] } },
    ])('retains strict keys, limits and atomic replacement objects: %j', update => {
      expect(EngineValidationSettingsUpdateSchema.safeParse(update).success).toBe(false);
    });
  });
});
