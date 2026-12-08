import { describe, expect, it } from 'vitest';
import { EngineValidationSettingsUpdateSchema } from '../settings-schema.js';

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
