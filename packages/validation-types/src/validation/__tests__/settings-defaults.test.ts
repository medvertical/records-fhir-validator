import { describe, expect, it } from 'vitest';
import { PERFORMANCE_LIMITS } from '../settings-performance';
import {
  R4_DEFAULT_INCLUDED_RESOURCE_TYPES,
  R5_DEFAULT_INCLUDED_RESOURCE_TYPES,
  getDefaultPerformanceSettings,
  getDefaultEngineValidationSettingsForVersion,
} from '../settings-utils';
import { parseEngineSettings } from '../settings-schema';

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
