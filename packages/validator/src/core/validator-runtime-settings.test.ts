import { describe, expect, it } from 'vitest';
import { DEFAULT_ENGINE_VALIDATION_SETTINGS_R4 as DEFAULT_VALIDATION_SETTINGS_R4 } from '@records-fhir/validation-types';
import { buildTerminologyResolutionConfig } from './validator-runtime-settings.js';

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
