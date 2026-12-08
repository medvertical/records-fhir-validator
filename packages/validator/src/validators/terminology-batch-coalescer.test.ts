import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TerminologyApiClient } from './terminology-api-client.js';
import {
  TerminologyBatchCoalescer,
  buildValidateCodeParametersResource,
} from './terminology-batch-coalescer.js';
import {
  setTerminologyHttpTransport,
  TerminologyHttpError,
  type TerminologyHttpResponse,
  type TerminologyHttpTransport,
} from './terminology-http-transport.js';
import { TerminologyRequestBroker } from './terminology-request-broker.js';
import {
  clearTerminologyServerCapabilitiesCache,
  isTerminologyServerBatchSupported,
  isTerminologyServerBatchUnsupported,
  probeTerminologyServerCapabilities,
} from './terminology-server-capabilities-probe.js';
import type { TerminologyResolutionConfig, ValueSet } from './valueset-types.js';

const SERVER_A = 'https://tx-batch-a.example/fhir';
const SERVER_B = 'https://tx-batch-b.example/fhir';
const SYSTEM = 'http://example.org/CodeSystem/test';
const VS_URL = 'http://example.org/ValueSet/test';

function makeBatchCapableMetadata(fhirVersion = '4.0.1') {
  return {
    resourceType: 'CapabilityStatement',
    fhirVersion,
    rest: [{ mode: 'server', interaction: [{ code: 'batch' }, { code: 'search-system' }] }],
  };
}

function makeParametersResponse(valid: boolean) {
  return {
    resourceType: 'Parameters',
    parameter: [{ name: 'result', valueBoolean: valid }],
  };
}

function okResponse<T>(data: T): TerminologyHttpResponse<T> {
  return { data, status: 200, statusText: 'OK', headers: {} };
}

describe('TerminologyBatchCoalescer', () => {
  const transport = { get: vi.fn(), post: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    clearTerminologyServerCapabilitiesCache();
    setTerminologyHttpTransport(transport as unknown as TerminologyHttpTransport);
  });

  afterEach(() => {
    setTerminologyHttpTransport(null);
    clearTerminologyServerCapabilitiesCache();
  });

  async function probeBatchServer(serverUrl: string, auth?: TerminologyResolutionConfig['auth']) {
    transport.get.mockImplementation(async (url: string) => {
      if (url.endsWith('/metadata')) return okResponse(makeBatchCapableMetadata());
      if (url.endsWith('/metadata?mode=terminology')) {
        return okResponse({ resourceType: 'TerminologyCapabilities', fhirVersion: '4.0.1' });
      }
      throw new Error(`Unexpected GET ${url}`);
    });
    const probed = await probeTerminologyServerCapabilities({ serverUrl, auth });
    expect(probed.supportsBatch).toBe(true);
    transport.get.mockReset();
  }

  it('coalesces N concurrent uncached $validate-code requests into 1 FHIR batch Bundle POST', async () => {
    await probeBatchServer(SERVER_A);
    transport.post.mockImplementation(async (url: string, body: unknown) => {
      expect(url).toBe(SERVER_A);
      const bundle = body as { resourceType: string; type: string; entry: Array<{ resource: { parameter: Array<{ name: string; valueCode?: string }> }; request: { method: string; url: string } }> };
      expect(bundle.resourceType).toBe('Bundle');
      expect(bundle.type).toBe('batch');
      expect(bundle.entry).toHaveLength(4);
      return okResponse({
        resourceType: 'Bundle',
        type: 'batch-response',
        entry: bundle.entry.map(entry => {
          const code = entry.resource.parameter.find(p => p.name === 'code')?.valueCode;
          return {
            resource: makeParametersResponse(code !== 'bad-code'),
            response: { status: '200 OK' },
          };
        }),
      });
    });

    const broker = new TerminologyRequestBroker({ batchOptions: { windowMs: 10, maxBatchSize: 20 } });
    const client = new TerminologyApiClient(
      { strategy: 'server-first', serverUrl: SERVER_A },
      undefined, undefined, undefined, broker,
    );

    const results = await Promise.all([
      client.validateCodeOutcome('c1', SYSTEM, VS_URL, 'required'),
      client.validateCodeOutcome('c2', SYSTEM, VS_URL, 'required'),
      client.validateCodeOutcome('bad-code', SYSTEM, VS_URL, 'required'),
      client.validateCodeOutcome('c3', SYSTEM, VS_URL, 'required'),
    ]);

    expect(results).toEqual(['valid', 'valid', 'invalid', 'valid']);
    expect(transport.post).toHaveBeenCalledTimes(1);
    expect(transport.get).not.toHaveBeenCalled();
  });

  it('isolates per-entry 200 valid, 200 invalid, 404 OperationOutcome, and 500 errors cleanly', async () => {
    await probeBatchServer(SERVER_A);
    transport.post.mockResolvedValueOnce(okResponse({
      resourceType: 'Bundle',
      type: 'batch-response',
      entry: [
        { resource: makeParametersResponse(true), response: { status: '200 OK' } },
        { resource: makeParametersResponse(false), response: { status: '200 OK' } },
        {
          response: {
            status: '404 Not Found',
            outcome: {
              resourceType: 'OperationOutcome',
              issue: [{ severity: 'error', code: 'not-found', diagnostics: 'ValueSet not found' }],
            },
          },
        },
        {
          response: {
            status: '500 Internal Server Error',
            outcome: {
              resourceType: 'OperationOutcome',
              issue: [{ severity: 'error', code: 'exception', diagnostics: 'Internal error' }],
            },
          },
        },
      ],
    }));

    const broker = new TerminologyRequestBroker({ batchOptions: { windowMs: 10, maxBatchSize: 20 } });
    const client = new TerminologyApiClient(
      { strategy: 'server-first', serverUrl: SERVER_A },
      undefined, undefined, undefined, broker,
    );

    const [r1, r2, r3, r4] = await Promise.all([
      client.validateCodeAttempt('ok', SYSTEM, `${VS_URL}/1`, 'required'),
      client.validateCodeAttempt('bad', SYSTEM, `${VS_URL}/2`, 'required'),
      client.validateCodeAttempt('missing', SYSTEM, `${VS_URL}/3`, 'required'),
      client.validateCodeAttempt('boom', SYSTEM, `${VS_URL}/4`, 'required'),
    ]);

    expect(r1).toMatchObject({ outcome: 'valid', accepted: true });
    expect(r2).toMatchObject({ outcome: 'invalid', accepted: false });
    expect(r3).toMatchObject({ outcome: 'unverified', reason: 'value-set-not-found', accepted: true });
    expect(r4).toMatchObject({ outcome: 'unverified', reason: 'server-failure', accepted: false });
    expect(transport.post).toHaveBeenCalledTimes(1);
  });

  it('falls back to individual requests and negatively caches batch support on HTTP 405', async () => {
    await probeBatchServer(SERVER_A);
    transport.post.mockRejectedValueOnce(new TerminologyHttpError('Method Not Allowed', {
      response: { status: 405, statusText: 'Method Not Allowed', data: { resourceType: 'OperationOutcome' } },
    }));
    transport.get.mockResolvedValue(okResponse(makeParametersResponse(true)));

    const broker = new TerminologyRequestBroker({ batchOptions: { windowMs: 10, maxBatchSize: 20 } });
    const client = new TerminologyApiClient(
      { strategy: 'server-first', serverUrl: SERVER_A },
      undefined, undefined, undefined, broker,
    );

    const firstWave = await Promise.all([
      client.validateCodeOutcome('a1', SYSTEM, VS_URL, 'required'),
      client.validateCodeOutcome('a2', SYSTEM, VS_URL, 'required'),
    ]);

    expect(firstWave).toEqual(['valid', 'valid']);
    expect(transport.post).toHaveBeenCalledTimes(1);
    expect(transport.get).toHaveBeenCalledTimes(2);
    expect(isTerminologyServerBatchUnsupported(SERVER_A)).toBe(true);
    expect(isTerminologyServerBatchSupported(SERVER_A)).toBe(false);

    // Subsequent wave skips batching completely and uses direct GET requests
    const secondWave = await Promise.all([
      client.validateCodeOutcome('b1', SYSTEM, VS_URL, 'required'),
      client.validateCodeOutcome('b2', SYSTEM, VS_URL, 'required'),
    ]);

    expect(secondWave).toEqual(['valid', 'valid']);
    expect(transport.post).toHaveBeenCalledTimes(1);
    expect(transport.get).toHaveBeenCalledTimes(4);
  });

  it('falls back and caches batch unsupported on malformed non-Bundle response and network errors', async () => {
    await probeBatchServer(SERVER_A);
    await probeBatchServer(SERVER_B);

    transport.post.mockImplementation(async (url: string) => {
      if (url === SERVER_A) return okResponse({ resourceType: 'OperationOutcome', issue: [] });
      throw new Error('ECONNRESET');
    });
    transport.get.mockResolvedValue(okResponse(makeParametersResponse(true)));

    const broker = new TerminologyRequestBroker({ batchOptions: { windowMs: 10, maxBatchSize: 20 } });
    const clientA = new TerminologyApiClient(
      { strategy: 'server-first', serverUrl: SERVER_A },
      undefined, undefined, undefined, broker,
    );
    const clientB = new TerminologyApiClient(
      { strategy: 'server-first', serverUrl: SERVER_B },
      undefined, undefined, undefined, broker,
    );

    const [resA, resB] = await Promise.all([
      Promise.all([
        clientA.validateCodeOutcome('m1', SYSTEM, VS_URL, 'required'),
        clientA.validateCodeOutcome('m2', SYSTEM, VS_URL, 'required'),
      ]),
      Promise.all([
        clientB.validateCodeOutcome('n1', SYSTEM, VS_URL, 'required'),
        clientB.validateCodeOutcome('n2', SYSTEM, VS_URL, 'required'),
      ]),
    ]);

    expect(resA).toEqual(['valid', 'valid']);
    expect(resB).toEqual(['valid', 'valid']);
    expect(isTerminologyServerBatchUnsupported(SERVER_A)).toBe(true);
    expect(isTerminologyServerBatchUnsupported(SERVER_B)).toBe(true);
    expect(transport.get).toHaveBeenCalledTimes(4);
  });

  it('never mixes separate servers or different auth/header signatures into one batch', async () => {
    const authOne: TerminologyResolutionConfig['auth'] = { type: 'bearer', token: 'token-1' };
    const authTwo: TerminologyResolutionConfig['auth'] = { type: 'bearer', token: 'token-2' };
    await probeBatchServer(SERVER_A, authOne);
    await probeBatchServer(SERVER_A, authTwo);
    await probeBatchServer(SERVER_B, authOne);

    const recordedBatches: Array<{ url: string; authHeader: string | undefined; count: number }> = [];
    transport.post.mockImplementation(async (url: string, body: unknown, cfg?: { headers?: Record<string, string> }) => {
      const bundle = body as { entry: unknown[] };
      recordedBatches.push({ url, authHeader: cfg?.headers?.Authorization, count: bundle.entry.length });
      return okResponse({
        resourceType: 'Bundle',
        type: 'batch-response',
        entry: bundle.entry.map(() => ({
          resource: makeParametersResponse(true),
          response: { status: '200 OK' },
        })),
      });
    });

    const broker = new TerminologyRequestBroker({ batchOptions: { windowMs: 10, maxBatchSize: 20 } });
    const client = new TerminologyApiClient(
      { strategy: 'server-first', serverUrl: SERVER_A, auth: authOne },
      undefined, undefined, undefined, broker,
    );

    await Promise.all([
      client.validateCodeOutcome('x1', SYSTEM, VS_URL, 'required', { url: SERVER_A, auth: authOne }),
      client.validateCodeOutcome('x2', SYSTEM, VS_URL, 'required', { url: SERVER_A, auth: authOne }),
      client.validateCodeOutcome('y1', SYSTEM, VS_URL, 'required', { url: SERVER_A, auth: authTwo }),
      client.validateCodeOutcome('y2', SYSTEM, VS_URL, 'required', { url: SERVER_A, auth: authTwo }),
      client.validateCodeOutcome('z1', SYSTEM, VS_URL, 'required', { url: SERVER_B, auth: authOne }),
      client.validateCodeOutcome('z2', SYSTEM, VS_URL, 'required', { url: SERVER_B, auth: authOne }),
    ]);

    expect(recordedBatches).toHaveLength(3);
    expect(recordedBatches).toEqual(expect.arrayContaining([
      { url: SERVER_A, authHeader: 'Bearer token-1', count: 2 },
      { url: SERVER_A, authHeader: 'Bearer token-2', count: 2 },
      { url: SERVER_B, authHeader: 'Bearer token-1', count: 2 },
    ]));
  });

  it('skips coalescing when server is not known to support batch and flushes immediately at maxBatchSize', async () => {
    transport.get.mockResolvedValue(okResponse(makeParametersResponse(true)));
    const brokerNoBatch = new TerminologyRequestBroker({ batchOptions: { windowMs: 50, maxBatchSize: 20 } });
    const clientNoBatch = new TerminologyApiClient(
      { strategy: 'server-first', serverUrl: 'https://unprobed.example/fhir' },
      undefined, undefined, undefined, brokerNoBatch,
    );
    const results = await Promise.all([
      clientNoBatch.validateCodeOutcome('u1', SYSTEM, VS_URL, 'required'),
      clientNoBatch.validateCodeOutcome('u2', SYSTEM, VS_URL, 'required'),
    ]);
    expect(results).toEqual(['valid', 'valid']);
    expect(transport.post).not.toHaveBeenCalled();
    expect(transport.get).toHaveBeenCalledTimes(2);

    // Immediate flush when maxBatchSize is reached (long windowMs proves flush didn't wait for timer)
    const coalescer = new TerminologyBatchCoalescer({ windowMs: 5_000, maxBatchSize: 2 });
    const inlineVs: ValueSet = {
      resourceType: 'ValueSet', url: VS_URL, status: 'active',
      compose: { include: [{ system: SYSTEM, concept: [{ code: 'k1' }, { code: 'k2' }] }] },
    };
    transport.post.mockResolvedValueOnce(okResponse({
      resourceType: 'Bundle',
      type: 'batch-response',
      entry: [
        { resource: makeParametersResponse(true), response: { status: '200 OK' } },
        { resource: makeParametersResponse(false), response: { status: '200 OK' } },
      ],
    }));

    const startedAt = Date.now();
    const batchResults = await Promise.all([
      coalescer.enqueue({
        serverUrl: SERVER_A,
        serverScope: `${SERVER_A}|auth:anonymous`,
        requestConfig: { headers: { Accept: 'application/fhir+json' } },
        parametersResource: buildValidateCodeParametersResource({
          code: 'k1', canonicalSystem: SYSTEM, inlineParameters: [{ name: 'valueSet', resource: inlineVs }],
        }),
        executeSingle: async () => ({ response: okResponse(makeParametersResponse(true)), startedAt: Date.now() }),
      }),
      coalescer.enqueue({
        serverUrl: SERVER_A,
        serverScope: `${SERVER_A}|auth:anonymous`,
        requestConfig: { headers: { Accept: 'application/fhir+json' } },
        parametersResource: buildValidateCodeParametersResource({
          code: 'k2', canonicalSystem: SYSTEM, inlineParameters: [{ name: 'valueSet', resource: inlineVs }],
        }),
        executeSingle: async () => ({ response: okResponse(makeParametersResponse(false)), startedAt: Date.now() }),
      }),
    ]);

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(batchResults[0].response.data).toEqual(makeParametersResponse(true));
    expect(batchResults[1].response.data).toEqual(makeParametersResponse(false));
    expect(transport.post).toHaveBeenCalledTimes(1);
    coalescer.clear();
  });
});
