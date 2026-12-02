import { describe, expect, it } from 'vitest';
import {
  getScopedExpansionCacheKey,
  resolveTerminologyServerForSystem,
} from '../valueset-server-routing.js';
import type { TerminologyResolutionConfig } from '../valueset-types.js';

const ICD10_GM = 'http://fhir.de/CodeSystem/bfarm/icd-10-gm';
const BFARM_ICF = 'https://terminologien.bfarm.de/fhir/CodeSystem/icf';
const LOINC = 'http://loinc.org';
const SNOMED = 'http://snomed.info/sct';

describe('capability-based zero-config terminology server routing', () => {
  it('routes BfArM and LOINC requests to a Blaze server declaring them in TerminologyCapabilities without manual preferredSystems', () => {
    const config: TerminologyResolutionConfig = {
      strategy: 'local-first',
      serverUrl: 'https://tx.fhir.org/r4',
      servers: [
        {
          id: 'tx-fhir',
          url: 'https://tx.fhir.org/r4',
          enabled: true,
          fhirVersions: ['R4'],
          capabilities: {
            notableSystems: [SNOMED],
            bfarmSystemCount: 0,
            supportsValidateCode: true,
            supportsExpansion: true,
          },
        },
        {
          id: 'blaze-local',
          url: 'http://127.0.0.1:8082/fhir',
          enabled: true,
          fhirVersions: ['R4'],
          capabilities: {
            notableSystems: [ICD10_GM, LOINC],
            bfarmSystemCount: 4,
            supportsValidateCode: true,
            supportsExpansion: true,
          },
        },
      ],
    };

    expect(resolveTerminologyServerForSystem(config, ICD10_GM, '2025', 'R4')?.url).toBe('http://127.0.0.1:8082/fhir');
    expect(resolveTerminologyServerForSystem(config, BFARM_ICF, undefined, 'R4')?.url).toBe('http://127.0.0.1:8082/fhir');
    expect(resolveTerminologyServerForSystem(config, LOINC, undefined, 'R4')?.url).toBe('http://127.0.0.1:8082/fhir');
  });

  it('keeps explicit preferredSystems ahead of discovered capabilities', () => {
    const config: TerminologyResolutionConfig = {
      strategy: 'local-first',
      servers: [
        {
          id: 'blaze-caps',
          url: 'http://127.0.0.1:8082/fhir',
          enabled: true,
          fhirVersions: ['R4'],
          capabilities: {
            notableSystems: [LOINC],
            supportsValidateCode: true,
          },
        },
        {
          id: 'loinc-official',
          url: 'https://fhir.loinc.org',
          enabled: true,
          fhirVersions: ['R4'],
          preferredSystems: [LOINC],
        },
      ],
    };

    expect(resolveTerminologyServerForSystem(config, LOINC, undefined, 'R4')?.url).toBe('https://fhir.loinc.org');
  });

  it('skips servers whose TerminologyCapabilities declare neither $validate-code nor $expand', () => {
    const config: TerminologyResolutionConfig = {
      strategy: 'local-first',
      servers: [
        {
          id: 'plain-blaze',
          url: 'http://127.0.0.1:8082/fhir',
          enabled: true,
          fhirVersions: ['R4'],
          capabilities: {
            notableSystems: [ICD10_GM],
            bfarmSystemCount: 4,
            supportsValidateCode: false,
            supportsExpansion: false,
          },
        },
        {
          id: 'tx-fallback',
          url: 'https://tx.example.test/fhir',
          enabled: true,
          fhirVersions: ['R4'],
        },
      ],
    };

    expect(resolveTerminologyServerForSystem(config, ICD10_GM, '2025', 'R4')?.url).toBe('https://tx.example.test/fhir');
  });

  it('still requires authoritative snomedEditions for edition-pinned SNOMED requests', () => {
    const config: TerminologyResolutionConfig = {
      strategy: 'local-first',
      servers: [
        {
          id: 'unpinned-sct',
          url: 'https://tx.example.test/fhir',
          enabled: true,
          fhirVersions: ['R4'],
          capabilities: {
            notableSystems: [SNOMED],
            supportsValidateCode: true,
          },
        },
      ],
    };

    expect(
      resolveTerminologyServerForSystem(
        config,
        SNOMED,
        'http://snomed.info/sct/11000274103/version/20261115',
        'R4',
      ),
    ).toBeUndefined();
  });

  it('includes discovered capability routing inputs in expansion cache keys', () => {
    const base: TerminologyResolutionConfig = {
      strategy: 'local-first',
      servers: [
        {
          id: 'blaze',
          url: 'http://127.0.0.1:8082/fhir',
          enabled: true,
          fhirVersions: ['R4'],
        },
      ],
    };
    const withCaps: TerminologyResolutionConfig = {
      ...base,
      servers: [
        {
          ...base.servers![0],
          capabilities: { notableSystems: [ICD10_GM], bfarmSystemCount: 4 },
        },
      ],
    };

    expect(getScopedExpansionCacheKey('http://example.org/vs', base, 'R4'))
      .not.toBe(getScopedExpansionCacheKey('http://example.org/vs', withCaps, 'R4'));
  });
});
