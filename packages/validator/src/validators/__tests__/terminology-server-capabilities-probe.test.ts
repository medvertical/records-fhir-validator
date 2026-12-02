import { afterEach, describe, expect, it } from 'vitest';
import { setTerminologyHttpTransport } from '../terminology-http-transport.js';
import {
  clearTerminologyServerCapabilitiesCache,
  getCachedTerminologyServerCapabilities,
  probeAndApplyServerCapabilities,
  probeTerminologyServerCapabilities,
} from '../terminology-server-capabilities-probe.js';
import {
  isSnomedEditionRouteMissing,
  resolveTerminologyServerForSystem,
} from '../valueset-server-routing.js';

describe('terminology-server-capabilities-probe', () => {
  afterEach(() => {
    setTerminologyHttpTransport(null);
    clearTerminologyServerCapabilitiesCache();
  });

  it('probes /metadata and /metadata?mode=terminology once per server scope and caches the result', async () => {
    const requestedUrls: string[] = [];
    setTerminologyHttpTransport({
      async get(url) {
        requestedUrls.push(url);
        if (url.endsWith('/metadata')) {
          return {
            status: 200,
            data: { resourceType: 'CapabilityStatement', fhirVersion: '4.0.1' },
          } as any;
        }
        if (url.endsWith('/metadata?mode=terminology')) {
          return {
            status: 200,
            data: {
              resourceType: 'TerminologyCapabilities',
              fhirVersion: '4.0.1',
              codeSystem: [
                {
                  uri: 'http://snomed.info/sct',
                  version: [
                    { code: 'http://snomed.info/sct/900000000000207008/version/20250201' },
                    { code: 'http://snomed.info/sct/11000172109/version/20250301' },
                  ],
                },
                { uri: 'http://loinc.org' },
              ],
            },
          } as any;
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
      post: () => { throw new Error('Unexpected POST'); },
    });

    const first = await probeTerminologyServerCapabilities({
      serverUrl: 'https://tx.example.org/fhir/',
    });
    expect(first.fhirVersions).toEqual(['R4']);
    expect(first.snomedEditions).toEqual(['900000000000207008', '11000172109']);
    expect(first.notableSystems).toEqual(['http://snomed.info/sct', 'http://loinc.org']);

    const second = await probeTerminologyServerCapabilities({
      serverUrl: 'https://tx.example.org/fhir',
    });
    expect(second).toBe(first);
    expect(getCachedTerminologyServerCapabilities('https://tx.example.org/fhir')).toBe(first);
    expect(requestedUrls).toEqual([
      'https://tx.example.org/fhir/metadata',
      'https://tx.example.org/fhir/metadata?mode=terminology',
    ]);
  });

  it('falls back gracefully when /metadata?mode=terminology fails', async () => {
    setTerminologyHttpTransport({
      async get(url) {
        if (url.endsWith('/metadata')) {
          return {
            status: 200,
            data: { resourceType: 'CapabilityStatement', fhirVersion: '5.0.0' },
          } as any;
        }
        throw new Error('404 Not Found');
      },
      post: () => { throw new Error('Unexpected POST'); },
    });

    const probed = await probeTerminologyServerCapabilities({
      serverUrl: 'https://r5-only.example.org/fhir',
    });
    expect(probed.fhirVersions).toEqual(['R5']);
    expect(probed.snomedEditions).toEqual([]);
  });

  it('skips probing when descriptor already declares fhirVersions and snomedEditions', async () => {
    let getCalls = 0;
    setTerminologyHttpTransport({
      async get() {
        getCalls++;
        return { status: 200, data: {} } as any;
      },
      post: () => { throw new Error('Unexpected POST'); },
    });

    const enriched = await probeAndApplyServerCapabilities({
      id: 'explicit',
      url: 'https://explicit.example.org/fhir',
      enabled: true,
      fhirVersions: ['R4'],
      snomedEditions: ['900000000000207008'],
    });
    expect(getCalls).toBe(0);
    expect(enriched.fhirVersions).toEqual(['R4']);
    expect(enriched.snomedEditions).toEqual(['900000000000207008']);
  });

  it('wires probed SNOMED editions and notableSystems into runtime server routing', async () => {
    setTerminologyHttpTransport({
      async get(url) {
        if (url.endsWith('/metadata')) {
          return { status: 200, data: { resourceType: 'CapabilityStatement', fhirVersion: '4.0.1' } } as any;
        }
        if (url.endsWith('/metadata?mode=terminology')) {
          return {
            status: 200,
            data: {
              resourceType: 'TerminologyCapabilities',
              fhirVersion: '4.0.1',
              codeSystem: [
                {
                  uri: 'http://snomed.info/sct',
                  version: [{ code: 'http://snomed.info/sct/11000172109/version/20250301' }],
                },
                { uri: 'http://loinc.org' },
              ],
            },
          } as any;
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
      post: () => { throw new Error('Unexpected POST'); },
    });

    const serverUrl = 'https://probed-tx.example.org/fhir';
    await probeAndApplyServerCapabilities({ id: 'probed', url: serverUrl, enabled: true, fhirVersions: [] });

    const bareConfig = { strategy: 'local-first' as const, serverUrl };
    const snomedOverride = resolveTerminologyServerForSystem(
      bareConfig,
      'http://snomed.info/sct',
      'http://snomed.info/sct/11000172109/version/20250301',
      'R4',
    );
    expect(snomedOverride).toEqual({
      url: serverUrl,
      auth: undefined,
      authoritativeSnomedEdition: true,
    });
    expect(isSnomedEditionRouteMissing(
      'http://snomed.info/sct',
      'http://snomed.info/sct/11000172109/version/20250301',
      snomedOverride,
    )).toBe(false);

    const loincOverride = resolveTerminologyServerForSystem(
      bareConfig,
      'http://loinc.org',
      undefined,
      'R4',
    );
    expect(loincOverride).toEqual({ url: serverUrl, auth: undefined });
  });
});
