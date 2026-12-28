import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCodeSystemResultIssues } from '../core/executors/terminology-code-system-result-issues';
import { TerminologyExecutor } from '../core/executors/terminology-executor';
import { setProfileSource } from '../persistence';
import { extractSubsumptionOutcome, extractTerminologyIssues, isVerifiedCodeSystemResult, mapOperationOutcomeIssues, operationOutcomeCannotResolveBinding, validateCodeSucceeded, valueSetValidationOutcome } from './code-system-validation-evidence';
import { validateValueSetExpansion } from './codesystem-resource-validator';
import { operationOutcomeToCodeSystemResult, parseCodeSystemValidationParameters } from './terminology-api-client-runtime';
import { TerminologyApiClient } from './terminology-api-client.js';
import { buildValidateCodeParametersResource, TerminologyBatchCoalescer } from './terminology-api-remote-policy.js';
import { setTerminologyHttpTransport, TerminologyHttpError, type TerminologyHttpResponse, type TerminologyHttpTransport } from './terminology-http-transport.js';
import { TerminologyOperationCache } from './terminology-operation-cache';
import { clearTerminologyServerCapabilitiesCache, FAILED_PROBE_COOLDOWN_MS, isTerminologyServerBatchSupported, isTerminologyServerBatchUnsupported, maybeAutoProbeTerminologyServerCapabilities, probeTerminologyServerCapabilities, TerminologyRequestConfigBuilder } from './terminology-server-capabilities-probe.js';
import { executeWithRateLimitRetry, expandValueSetViaTerminologyServerWithProvenance, HOST_REACHABILITY_BREAKER_CONFIG, isHostUnreachableError, setTerminologyBrokerObserver, TerminologyCircuitBreakerRegistry, TerminologyRequestBroker } from './terminology-subsumes-request';
import { ValueSetCache } from './valueset-cache.js';
import { assessLocalCodeSystemAuthority } from './valueset-code-system-operations.js';
import { collectCodesFromValueSet } from './valueset-package-expansion';
import { ValueSetPackageLoader } from './valueset-package-loader.js';
import { ValueSetPackageResourceAccess } from './valueset-package-resource-access';
import { createConceptFilterEvaluator, findResourceByCanonicalScan, findResourceInPackages, ImmutableCodeSystemCache, prepareDecodedCodeSystem, ValueSetPackageIndexCache } from './valueset-package-search.js';
import { loadInlineValueSet, validateCodeViaTerminologyServerResult, validateCodeViaTerminologyServerWithFilters } from './valueset-terminology-server-validation';
import type { CodeSystem, TerminologyResolutionConfig, ValueSet } from './valueset-types.js';
import { ValueSetValidator } from './valueset-validator';

describe("immutable-code-system-metadata", () => {
  const definition = (): CodeSystem => ({ resourceType: 'CodeSystem', url: 'urn:test:immutable-codes',
    version: '1', content: 'complete', count: 2, caseSensitive: true, hierarchyMeaning: 'is-a',
    concept: [{ code: 'parent', concept: [{ code: 'child', display: 'Child' }] }],
  });

  describe('immutable CodeSystem metadata', () => {
    it('reuses catalog analysis while retaining every selected code assessment', () => {
      const source = prepareDecodedCodeSystem(definition());
      const cache = new ImmutableCodeSystemCache<object>(), build = vi.fn(() => ({}));
      expect(cache.getOrCreate(source, build)).toBe(cache.getOrCreate(source, build));
      expect(build).toHaveBeenCalledOnce();
      expect(Object.isFrozen(source.concept?.[0].concept?.[0])).toBe(true);
      expect(assessLocalCodeSystemAuthority(source, 'parent')).toMatchObject({ kind: 'present' });
      expect(assessLocalCodeSystemAuthority(source, 'child')).toMatchObject({ kind: 'present', concept: { display: 'Child' } });
      expect(assessLocalCodeSystemAuthority(source, 'missing')).toEqual({ kind: 'absent', complete: true });
      expect(assessLocalCodeSystemAuthority(source, 'CHILD')).toEqual({ kind: 'absent', complete: true });
    });

    it.each([false, true])('observes edits to mutable nested definitions even with a frozen root: %s', freezeRoot => {
      const source = definition();
      if (freezeRoot) Object.freeze(source);
      expect(assessLocalCodeSystemAuthority(source, 'child')).toMatchObject({ kind: 'present' });
      source.concept![0].concept![0].code = 'changed';
      expect(assessLocalCodeSystemAuthority(source, 'child')).toEqual({ kind: 'absent', complete: true });
      expect(assessLocalCodeSystemAuthority(source, 'changed')).toMatchObject({ kind: 'present' });
    });

    it('does not reuse metadata across changed versions or catalog objects', () => {
      const first = prepareDecodedCodeSystem(definition());
      const changed = definition();
      changed.version = '2'; changed.concept![0].concept![0].code = 'replacement';
      const second = prepareDecodedCodeSystem(changed);
      expect(assessLocalCodeSystemAuthority(first, 'child')).toMatchObject({ kind: 'present' });
      expect(assessLocalCodeSystemAuthority(second, 'child')).toEqual({ kind: 'absent', complete: true });
      expect(assessLocalCodeSystemAuthority(second, 'replacement')).toMatchObject({ kind: 'present' });
      const sameVersion = prepareDecodedCodeSystem({ ...definition(), concept: [{ code: 'different' }] });
      expect(assessLocalCodeSystemAuthority(sameVersion, 'child')).toEqual({ kind: 'absent', complete: false });
    });

    it('retains BCP-47 equality and ambiguity rules including non-language codes', () => {
      const source = prepareDecodedCodeSystem({ ...definition(), url: 'urn:ietf:bcp:47', count: 3,
        concept: [{ code: 'en-US' }, { code: 'x_ABC' }, { code: 'x_abc' }] });
      expect(assessLocalCodeSystemAuthority(source, 'EN-us')).toMatchObject({ kind: 'present', concept: { code: 'en-US' } });
      expect(assessLocalCodeSystemAuthority(source, 'x_ABC')).toMatchObject({ kind: 'present', concept: { code: 'x_ABC' } });
      const duplicate = prepareDecodedCodeSystem({ ...source, concept: [{ code: 'en-US' }, { code: 'EN-us' }] });
      expect(assessLocalCodeSystemAuthority(duplicate, 'en-us')).toEqual({ kind: 'unverified' });
    });

    it('keeps hierarchy results identical across evaluators and incomplete catalogs', () => {
      for (const content of ['complete', 'fragment'] as const) {
        const mutable = { ...definition(), content };
        const immutable = prepareDecodedCodeSystem(structuredClone(mutable));
        for (let repeat = 0; repeat < 2; repeat++) for (const code of ['parent', 'child', 'missing']) {
          for (const op of ['=', 'is-a', 'descendent-of', 'is-not-a']) {
            const filter = { property: 'concept', op, value: 'parent' };
            expect(createConceptFilterEvaluator()(immutable, code, filter))
              .toBe(createConceptFilterEvaluator()(mutable, code, filter));
          }
        }
      }
    });

    it('does not inspect accessors or proxies to admit metadata, or freeze unsupported inputs', () => {
      const accessor = vi.fn(() => []);
      const source = { ...definition(), get concept() { return accessor(); } };
      expect(prepareDecodedCodeSystem(source)).toBe(source);
      expect(Object.isFrozen(source)).toBe(false);
      const cache = new ImmutableCodeSystemCache<object>(), create = vi.fn(() => ({}));
      expect(cache.getOrCreate(Object.freeze(source), create)).toBeUndefined();
      const proxy = new Proxy(definition(), { ownKeys: () => { throw new Error('Unexpected proxy access'); } });
      expect(prepareDecodedCodeSystem(proxy)).toBe(proxy);
      expect(cache.getOrCreate(proxy, create)).toBeUndefined();
      expect(accessor).not.toHaveBeenCalled(); expect(create).not.toHaveBeenCalled();
    });

    it('bounds retained catalog analyses and re-evaluates evicted metadata', () => {
      const cache = new ImmutableCodeSystemCache<object>(), create = vi.fn(() => ({}));
      const first = prepareDecodedCodeSystem(definition());
      cache.getOrCreate(first, create);
      for (let index = 0; index < 64; index++) cache.getOrCreate(prepareDecodedCodeSystem(definition()), create);
      cache.getOrCreate(first, create);
      expect(create).toHaveBeenCalledTimes(66);
    });

    it('keeps oversized catalogs outside the cache and still checks changed nested codes', () => {
      const source = Object.freeze({ ...definition(), description: 'x'.repeat(49 * 1024 * 1024) });
      const create = vi.fn(() => ({}));
      for (let index = 0; index < 3; index++) {
        expect(new ImmutableCodeSystemCache().getOrCreate(source, create)).toBeUndefined();
      }
      expect(create).not.toHaveBeenCalled();
      expect(assessLocalCodeSystemAuthority(source, 'child')).toMatchObject({ kind: 'present' });
      source.concept![0].concept![0].code = 'replacement';
      expect(assessLocalCodeSystemAuthority(source, 'child')).toEqual({ kind: 'absent', complete: true });
      expect(assessLocalCodeSystemAuthority(source, 'replacement')).toMatchObject({ kind: 'present' });
    });

    it('indexes large decoded inventories without losing late concepts or absence evidence', () => {
      const source = prepareDecodedCodeSystem({ ...definition(), count: 120_000, concept: Array.from({ length: 120_000 },
        (_, index) => ({ code: String(index), display: `Concept ${index}` })) });
      const cache = new ImmutableCodeSystemCache<object>(), create = vi.fn(() => ({}));
      expect(Object.isFrozen(source.concept[119_999])).toBe(true);
      expect(cache.getOrCreate(source, create)).toBe(cache.getOrCreate(source, create));
      expect(create).toHaveBeenCalledTimes(1);
      expect(assessLocalCodeSystemAuthority(source, '119999')).toMatchObject({ kind: 'present', concept: { code: '119999' } });
      expect(assessLocalCodeSystemAuthority(source, 'missing')).toEqual({ kind: 'absent', complete: true });
    });

    it('evicts large inventories when their combined metadata weight exceeds the budget', () => {
      const description = 'x'.repeat(33 * 1024 * 1024);
      const first = prepareDecodedCodeSystem({ ...definition(), description });
      const second = prepareDecodedCodeSystem({ ...definition(), description });
      const cache = new ImmutableCodeSystemCache<object>(), create = vi.fn(() => ({}));
      cache.getOrCreate(first, create);
      cache.getOrCreate(second, create);
      cache.getOrCreate(first, create);
      expect(create).toHaveBeenCalledTimes(3);
    });
  });
});

describe("terminology-batch-coalescer", () => {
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

    it('rejects queued batch items on HTTP 503 gateway overload without fanning out individual retry storms or poisoning batch capability', async () => {
      await probeBatchServer(SERVER_A);
      transport.post.mockRejectedValueOnce(new TerminologyHttpError('Service Unavailable', {
        response: { status: 503, statusText: 'Service Unavailable', data: { resourceType: 'OperationOutcome' } },
      }));

      const broker = new TerminologyRequestBroker({ batchOptions: { windowMs: 10, maxBatchSize: 20 } });
      const client = new TerminologyApiClient(
        { strategy: 'server-first', serverUrl: SERVER_A },
        undefined, undefined, undefined, broker,
      );

      const results = await Promise.all([
        client.validateCodeAttempt('s1', SYSTEM, VS_URL, 'required'),
        client.validateCodeAttempt('s2', SYSTEM, VS_URL, 'required'),
        client.validateCodeAttempt('s3', SYSTEM, VS_URL, 'required'),
      ]);

      expect(results.map(r => r.reason)).toEqual(['server-failure', 'server-failure', 'server-failure']);
      expect(transport.post).toHaveBeenCalledTimes(1);
      expect(transport.get).not.toHaveBeenCalled();
      expect(isTerminologyServerBatchUnsupported(SERVER_A)).toBe(false);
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
});

describe("terminology-code-system-unavailable", () => {
  const get = vi.fn();

  const system = 'http://snomed.info/sct';
  const version = 'http://snomed.info/sct/900000000000207008/version/20260701';

  describe('unavailable CodeSystem validation', () => {
    beforeEach(() => {
      get.mockReset();
      setTerminologyHttpTransport({ get, post: vi.fn() } as unknown as TerminologyHttpTransport);
    });
    afterEach(() => {
      setTerminologyHttpTransport(undefined);
      vi.restoreAllMocks();
    });

    it('reports a missing server without making a request', async () => {
      const client = new TerminologyApiClient({ strategy: 'server-first' });
      const result = await client.validateCodeInCodeSystem('53741008', system, undefined, undefined, version);
      expect(result).toMatchObject({ valid: true, reason: 'no-server' });
      expect(isVerifiedCodeSystemResult(result)).toBe(false);
      expect(buildCodeSystemResultIssues(
        { code: '53741008', system, version }, result, 'Observation.code.coding', 0, true,
      )).toEqual([expect.objectContaining({
        code: 'terminology-codesystem-unverified', severity: 'information',
        path: 'Observation.code.coding[0].code',
        details: expect.objectContaining({
          reason: 'no-server', validationComplete: false, validationStatus: 'incomplete',
          codeSystemVersion: version,
        }),
      })]);
      expect(get).not.toHaveBeenCalled();
    });

    it('reports timeouts and open circuits rather than successful validation', async () => {
      get.mockRejectedValue(new Error('timeout'));
      const client = new TerminologyApiClient({ strategy: 'server-first', serverUrl: 'https://timeouts.example/fhir' });
      for (const code of ['A', 'B']) {
        const result = await client.validateCodeInCodeSystem(code, system, undefined, undefined, version);
        expect(result).toMatchObject({ valid: false, reason: 'server-failure' });
        expect(isVerifiedCodeSystemResult(result)).toBe(false);
        expect(buildCodeSystemResultIssues(
          { code, system, version }, result, 'Observation.code.coding', 0, true,
        )).toEqual([expect.objectContaining({
          code: 'terminology-server-failure', severity: 'warning',
          path: 'Observation.code.coding[0].system',
          details: expect.objectContaining({
            reason: 'server-failure', checkOutcome: 'execution-failure', codeSystemVersion: version,
          }),
        })]);
      }
      const skipped = await client.validateCodeInCodeSystem('C', system, undefined, undefined, version);
      expect(skipped).toMatchObject({ valid: true, reason: 'circuit-open' });
      expect(isVerifiedCodeSystemResult(skipped)).toBe(false);
      expect(buildCodeSystemResultIssues(
        { code: 'C', system, version }, skipped, 'Observation.code.coding', 0, true,
      )).toEqual([expect.objectContaining({
        code: 'terminology-codesystem-unverified', severity: 'information',
        path: 'Observation.code.coding[0].code',
        details: expect.objectContaining({
          reason: 'circuit-open', validationComplete: false, validationStatus: 'incomplete',
          codeSystemVersion: version,
        }),
      })]);
      expect(get).toHaveBeenCalledTimes(2);
      expect(get.mock.calls.every(([, config]) => config.params.version === version)).toBe(true);
    });

    it('trips the shared host reachability breaker across all 4 operations after 2 transport timeouts and auto-recovers after resetTimeout', async () => {
      vi.useFakeTimers();
      try {
        const serverUrl = 'https://offline-tx.example/fhir';
        const client = new TerminologyApiClient({ strategy: 'server-first', serverUrl });

        const connectTimeout = Object.assign(new Error('connect ETIMEDOUT 198.51.100.1:443'), { code: 'ETIMEDOUT' });
        const abortTimeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
        get
          .mockRejectedValueOnce(new TypeError('fetch failed', { cause: connectTimeout }))
          .mockRejectedValueOnce(abortTimeout);

        // 1st transport failure on $expand + 2nd transport failure on ValueSet/$validate-code
        expect(await client.expandValueSet('http://example.org/ValueSet/offline-1')).toBeNull();
        expect(await client.validateCodeAttempt('A', system, 'http://example.org/ValueSet/offline-2', 'required'))
          .toMatchObject({ accepted: false, outcome: 'unverified', reason: 'server-failure' });
        expect(get).toHaveBeenCalledTimes(2);

        // Remaining operations (CodeSystem/$validate-code, $subsumes, $expand, ValueSet/$validate-code) fast-fail with 0 network calls
        expect(await client.validateCodeInCodeSystem('B', system)).toMatchObject({ valid: true, reason: 'circuit-open' });
        expect(await client.subsumes(system, '1', '2')).toBe('unknown');
        expect(await client.expandValueSet('http://example.org/ValueSet/offline-3')).toBeNull();
        expect(await client.validateCodeAttempt('C', system, 'http://example.org/ValueSet/offline-3', 'required'))
          .toMatchObject({ accepted: false, outcome: 'unverified', reason: 'circuit-open' });
        expect(get).toHaveBeenCalledTimes(2);

        // After host resetTimeout (2 min), one successful HALF_OPEN probe closes the shared host breaker
        await vi.advanceTimersByTimeAsync(HOST_REACHABILITY_BREAKER_CONFIG.resetTimeout + 1);
        get.mockResolvedValue({
          data: { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: true }] },
        });
        expect(await client.validateCodeInCodeSystem('D', system)).toMatchObject({ valid: true });
        expect(await client.validateCodeAttempt('E', system, 'http://example.org/ValueSet/online', 'required'))
          .toMatchObject({ accepted: true, outcome: 'valid' });
        expect(get).toHaveBeenCalledTimes(4);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not trip the shared host reachability breaker on HTTP 400/404 or HTTP 5xx application errors', async () => {
      const serverUrl = 'https://http-errors.example/fhir';
      const client = new TerminologyApiClient({ strategy: 'server-first', serverUrl });

      const http503 = new TerminologyHttpError('Service Unavailable', {
        response: { status: 503, data: { resourceType: 'OperationOutcome' } },
      });
      const http404 = new TerminologyHttpError('Not Found', {
        response: { status: 404, data: { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'not-found' }] } },
      });
      const http400 = new TerminologyHttpError('Bad Request', {
        response: { status: 400, data: { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'code-invalid' }] } },
      });

      expect(isHostUnreachableError(http503)).toBe(false);
      expect(isHostUnreachableError(http404)).toBe(false);
      expect(isHostUnreachableError(http400)).toBe(false);
      expect(isHostUnreachableError(new TerminologyHttpError('Request timed out', { code: 'ECONNABORTED' }))).toBe(true);

      // 2 HTTP 503s across $expand + ValueSet/$validate-code + HTTP 404/400 do NOT open the shared host breaker
      get
        .mockRejectedValueOnce(http503)
        .mockRejectedValueOnce(http503)
        .mockRejectedValueOnce(http404)
        .mockRejectedValueOnce(http400)
        .mockResolvedValueOnce({
          data: { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: true }] },
        });

      expect(await client.expandValueSet('http://example.org/ValueSet/err-503')).toBeNull();
      expect(await client.validateCodeAttempt('X1', system, 'http://example.org/ValueSet/err-503', 'required'))
        .toMatchObject({ reason: 'server-failure' });
      expect(await client.expandValueSet('http://example.org/ValueSet/err-404')).toBeNull();
      expect(await client.validateCodeInCodeSystem('X2', system)).toMatchObject({ valid: false, reason: 'code-unknown' });
      // CodeSystem/$validate-code still executes normally (host breaker stayed closed)
      expect(await client.validateCodeInCodeSystem('X3', system)).toMatchObject({ valid: true });
      expect(get).toHaveBeenCalledTimes(5);
    });

    it('propagates caller timeout (capped at 10s) to OAuth2 token acquisition', async () => {
      const post = vi.fn().mockResolvedValue({ data: { access_token: 'tok-1', expires_in: 3600 } });
      setTerminologyHttpTransport({ get, post } as unknown as TerminologyHttpTransport);

      const builder = new TerminologyRequestConfigBuilder(() => undefined);
      const oauth2Auth = {
        type: 'oauth2' as const,
        clientId: 'client-a',
        clientSecret: 'secret-a',
        tokenUrl: 'https://auth.example/oauth/token',
      };

      await builder.build(oauth2Auth, 2_500);
      expect(post).toHaveBeenLastCalledWith(
        'https://auth.example/oauth/token',
        expect.any(String),
        expect.objectContaining({ timeout: 2_500 }),
      );

      builder.resetAuthCache();
      await builder.build(oauth2Auth, 6_000);
      expect(post).toHaveBeenLastCalledWith(
        'https://auth.example/oauth/token',
        expect.any(String),
        expect.objectContaining({ timeout: 6_000 }),
      );

      builder.resetAuthCache();
      await builder.build(oauth2Auth, 25_000);
      expect(post).toHaveBeenLastCalledWith(
        'https://auth.example/oauth/token',
        expect.any(String),
        expect.objectContaining({ timeout: 10_000 }),
      );
    });

    it('throttles maybeAutoProbeTerminologyServerCapabilities during failed-probe cooldown until expiry or cache clear', async () => {
      vi.useFakeTimers();
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(
        Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      );
      try {
        setTerminologyHttpTransport(null);
        clearTerminologyServerCapabilitiesCache();

        const serverUrl = 'https://offline-probe.example/fhir';
        const config: TerminologyResolutionConfig = { strategy: 'server-first', serverUrl };

        // 1st auto-probe triggers /metadata + /metadata?mode=terminology, both fail -> enters 2-min cooldown
        maybeAutoProbeTerminologyServerCapabilities({ serverUrl, config });
        await vi.advanceTimersByTimeAsync(0);
        expect(fetchSpy).toHaveBeenCalledTimes(2);

        // Subsequent calls during cooldown do NOT re-trigger probes
        maybeAutoProbeTerminologyServerCapabilities({ serverUrl, config });
        await vi.advanceTimersByTimeAsync(FAILED_PROBE_COOLDOWN_MS - 1_000);
        maybeAutoProbeTerminologyServerCapabilities({ serverUrl, config });
        await vi.advanceTimersByTimeAsync(0);
        expect(fetchSpy).toHaveBeenCalledTimes(2);

        // After cooldown expires, auto-probe retries once
        await vi.advanceTimersByTimeAsync(1_001);
        maybeAutoProbeTerminologyServerCapabilities({ serverUrl, config });
        await vi.advanceTimersByTimeAsync(0);
        expect(fetchSpy).toHaveBeenCalledTimes(4);

        // Explicit cache clear also resets the failed-probe cooldown immediately
        clearTerminologyServerCapabilitiesCache();
        maybeAutoProbeTerminologyServerCapabilities({ serverUrl, config });
        await vi.advanceTimersByTimeAsync(0);
        expect(fetchSpy).toHaveBeenCalledTimes(6);
      } finally {
        clearTerminologyServerCapabilitiesCache();
        fetchSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('does not cache a transient failure as a passing result', async () => {
      get.mockRejectedValueOnce({ isAxiosError: true, response: { status: 503 } })
        .mockResolvedValueOnce({ data: { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: true }] } });
      const client = new TerminologyApiClient({ strategy: 'server-first', serverUrl: 'https://retry.example/fhir' });
      const failed = await client.validateCodeInCodeSystem('53741008', system, undefined, undefined, version);
      expect(failed).toMatchObject({ valid: false, reason: 'server-failure' });
      expect(isVerifiedCodeSystemResult(failed)).toBe(false);
      const recovered = await client.validateCodeInCodeSystem('53741008', system, undefined, undefined, version);
      expect(recovered).toMatchObject({ valid: true });
      expect(isVerifiedCodeSystemResult(recovered)).toBe(true);
      expect(get).toHaveBeenCalledTimes(2);
      expect(get).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({
        params: expect.objectContaining({ version }),
      }));
    });

    it('tries only configured fallback servers without dropping the requested edition', async () => {
      const validator = new ValueSetValidator();
      validator.setResolutionConfig({ strategy: 'server-first', serverUrl: 'https://primary.example/fhir', servers: [
        { id: 'primary', url: 'https://primary.example/fhir', enabled: true, fhirVersions: ['R4'], snomedEditions: ['900000000000207008'] },
        { id: 'fallback', url: 'https://fallback.example/fhir', enabled: true, fhirVersions: ['R4'], snomedEditions: ['900000000000207008'] },
      ] });
      get.mockRejectedValueOnce(new Error('timeout'))
        .mockResolvedValueOnce({ data: { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: true }] } });
      const recovered = await validator.validateCodeInCodeSystem('53741008', system, undefined, 'R4', version);
      expect(recovered).toMatchObject({ valid: true });
      expect(isVerifiedCodeSystemResult(recovered)).toBe(true);
      expect(get).toHaveBeenCalledTimes(2);
      expect(get).toHaveBeenNthCalledWith(2, 'https://fallback.example/fhir/CodeSystem/$validate-code', expect.objectContaining({
        params: expect.objectContaining({ version }),
      }));
    });

    it('splits a piped version out of system instead of duplicating version on $validate-code', async () => {
      get.mockResolvedValue({
        data: { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: true }] },
      });
      const client = new TerminologyApiClient({ strategy: 'server-first', serverUrl: 'https://tx.example/fhir' });
      await client.validateCodeInCodeSystem('410668003', `${system}|${version}`, undefined, undefined, version);
      expect(get).toHaveBeenCalledWith('https://tx.example/fhir/CodeSystem/$validate-code', expect.objectContaining({
        params: expect.objectContaining({ url: system, version, code: '410668003' }),
      }));
      await client.validateCode('410668003', `${system}|${version}`, 'http://example.org/ValueSet/test', 'required', undefined, version);
      expect(get).toHaveBeenLastCalledWith('https://tx.example/fhir/ValueSet/$validate-code', expect.objectContaining({
        params: expect.objectContaining({ system, systemVersion: version, code: '410668003' }),
      }));
    });

    it('does not leak primary server Authorization credentials to unauthenticated fallback servers', async () => {
      const validator = new ValueSetValidator();
      validator.setResolutionConfig({
        strategy: 'server-first',
        serverUrl: 'https://primary-auth.example/fhir',
        auth: { type: 'bearer', token: 'secret-primary-token' },
        servers: [
          {
            id: 'primary-auth',
            url: 'https://primary-auth.example/fhir',
            enabled: true,
            fhirVersions: ['R4'],
            authConfig: { type: 'bearer', token: 'secret-primary-token' },
          },
          {
            id: 'public-fallback',
            url: 'https://public-fallback.example/fhir',
            enabled: true,
            fhirVersions: ['R4'],
          },
        ],
      });
      get
        .mockResolvedValueOnce({
          data: {
            resourceType: 'Parameters',
            parameter: [
              { name: 'result', valueBoolean: false },
              { name: 'message', valueString: 'The code system `http://fhir.de/CodeSystem/bfarm/atc|2026` was not found.' },
            ],
          },
        })
        .mockResolvedValueOnce({
          data: { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: true }] },
        });

      const result = await validator.validateCodeInCodeSystem('C09CA01', 'http://fhir.de/CodeSystem/bfarm/atc', undefined, 'R4', '2026');
      expect(result).toMatchObject({ valid: true });
      expect(get).toHaveBeenCalledTimes(2);
      expect(get.mock.calls[0]?.[0]).toBe('https://primary-auth.example/fhir/CodeSystem/$validate-code');
      expect(get.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: 'Bearer secret-primary-token' });
      expect(get.mock.calls[1]?.[0]).toBe('https://public-fallback.example/fhir/CodeSystem/$validate-code');
      expect(get.mock.calls[1]?.[1]?.headers?.Authorization).toBeUndefined();
    });
  });
});

describe("terminology-inline-value-set", () => {
  const transport = { get: vi.fn(), post: vi.fn() };
  const canonical = 'https://example.org/ValueSet/audit';
  const system = 'https://example.org/CodeSystem/audit';
  const response = (valid: boolean) => ({ data: {
    resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: valid }],
  } });
  const definition = (code: string): ValueSet => ({
    resourceType: 'ValueSet', url: canonical, version: '1.0.0', status: 'active',
    compose: { include: [{ system, concept: [{ code }] }] },
  });
  const config: TerminologyResolutionConfig = {
    strategy: 'server-first', serverUrl: 'https://inline-terminology.example/fhir',
    auth: { type: 'bearer', token: 'fixture-token' },
  };

  describe('remote validation with a package ValueSet definition', () => {
    beforeEach(() => {
      vi.clearAllMocks();
      transport.get.mockResolvedValue(response(true));
      transport.post.mockResolvedValue(response(true));
      setTerminologyHttpTransport(transport as unknown as TerminologyHttpTransport);
    });
    afterEach(() => {
      setTerminologyHttpTransport(undefined);
    });

    it('sends the ValueSet version separately from its canonical URL and CodeSystem version', async () => {
      const client = new TerminologyApiClient(config);
      await client.validateCodeOutcome('alpha', system, `${canonical}|1.0.0`, 'required', undefined, '2026');
      expect(transport.get).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ params: {
        url: canonical, valueSetVersion: '1.0.0', code: 'alpha', system, systemVersion: '2026', _format: 'json',
      } }));
    });

    it('asks the server to infer the code system for a binding without one', async () => {
      const client = new TerminologyApiClient(config);
      await client.validateCodeOutcome('MA', undefined, canonical, 'extensible');
      expect(transport.get).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ params: {
        url: canonical, code: 'MA', inferSystem: 'true', _format: 'json',
      } }));

      transport.get.mockResolvedValue({ data: { resourceType: 'OperationOutcome', issue: [{ code: 'not-found' }] } });
      const states: ValueSet = {
        resourceType: 'ValueSet', url: canonical, status: 'active',
        compose: { include: [{ system: 'https://www.usps.com/' }] },
      };
      expect(await client.validateCodeOutcome('MA', undefined, canonical, 'extensible', undefined, undefined, states)).toBe('valid');
      expect(transport.post).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
        parameter: expect.arrayContaining([{ name: 'inferSystem', valueBoolean: true }]),
      }), expect.anything());
      const posted = transport.post.mock.calls[0][1] as { parameter: Array<{ name: string }> };
      expect(posted.parameter.map(entry => entry.name)).not.toContain('system');
    });

    it('isolates inline definitions from unresolved canonical lookups and from other definition contents', async () => {
      transport.get.mockResolvedValue({ data: { resourceType: 'OperationOutcome', issue: [{ code: 'not-found' }] } });
      const client = new TerminologyApiClient(config);
      expect(await client.validateCodeOutcome('alpha', system, canonical, 'required')).toBe('unverified');
      expect(await client.validateCodeOutcome('alpha', system, canonical, 'required', undefined, '2026', definition('alpha'))).toBe('valid');
      transport.post.mockResolvedValue(response(false));
      expect(await client.validateCodeOutcome('alpha', system, canonical, 'required', undefined, '2026', definition('beta'))).toBe('invalid');
      expect(transport.post).toHaveBeenCalledTimes(2);
      expect(transport.post).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
        resourceType: 'Parameters', parameter: expect.arrayContaining([
          { name: 'valueSet', resource: definition('alpha') },
          { name: 'systemVersion', valueString: '2026' },
        ]),
      }), expect.objectContaining({ headers: expect.objectContaining({
        Authorization: 'Bearer fixture-token', 'Content-Type': 'application/fhir+json',
      }) }));
    });

    it('preserves exclusions when a code is subsumed by an include ancestor', async () => {
      transport.get.mockResolvedValue(response(false));
      const client = new TerminologyApiClient(config);
      const subsumes = vi.spyOn(client, 'subsumes').mockResolvedValue('subsumes');
      const local = { ...definition('alpha'), compose: {
        include: [{ system, filter: [{ property: 'concept', op: 'is-a', value: 'parent' }] }],
        exclude: [{ system, concept: [{ code: 'alpha' }] }],
      } };
      const packageLoader = { loadValueSetResource: vi.fn().mockResolvedValue(local) };
      const result = await validateCodeViaTerminologyServerWithFilters({
        apiClient: client, packageLoader: packageLoader as never, hasTerminologyServer: () => true,
        code: 'alpha', system, valueSetUrl: canonical, bindingStrength: 'required', override: undefined,
      });
      expect(result).toBe('invalid');
      expect(subsumes).not.toHaveBeenCalled();
    });

    it('carries nested definitions without mutating the loaded package or dropping intersections', async () => {
      const root = { ...definition('alpha'), compose: {
        include: [{ system, filter: [{ property: 'concept', op: 'is-a', value: 'parent' }], valueSet: ['https://example.org/nested'] }],
        exclude: [{ valueSet: ['https://example.org/nested'] }],
      } };
      const nested = { ...definition('beta'), url: 'https://example.org/nested' };
      const before = structuredClone(root);
      const loader = { loadValueSetResource: vi.fn(async (url: string) => url === `${canonical}|1.0.0` ? root : nested) };
      const inline = await loadInlineValueSet(loader, `${canonical}|1.0.0`, 'R4');
      expect(inline?.compose?.include?.[0]).toEqual({ ...root.compose.include[0], valueSet: ['#vs-1'] });
      expect(inline?.compose?.exclude?.[0].valueSet).toEqual(['#vs-1']);
      expect(inline?.contained).toEqual([{ ...nested, id: 'vs-1' }]);
      expect(root).toEqual(before);
    });

    it('does not substitute a different package ValueSet version for an explicit binding', async () => {
      const loader = { loadValueSetResource: vi.fn().mockResolvedValue(definition('alpha')) };
      expect(await loadInlineValueSet(loader, `${canonical}|1.1.0`, 'R4')).toBeUndefined();
    });

    it('omits unrelated CodeSystems from a lookup without broadening its intersection', async () => {
      const root: ValueSet = { ...definition('alpha'), compose: { include: [
        { system, concept: [{ code: 'alpha' }] },
        { system: 'https://unavailable.example/system' },
        { system, valueSet: ['https://example.org/unrelated'] },
      ] } };
      const nested: ValueSet = { ...definition('beta'), compose: { include: [{ system: 'https://unrelated.example/system' }] } };
      const loader = { loadValueSetResource: vi.fn(async (url: string) => url === canonical ? root : nested) };
      const inline = await loadInlineValueSet(loader, canonical, 'R4', system);
      expect(inline?.compose?.include).toEqual([{ system, concept: [{ code: 'alpha' }] }]);
      expect(inline?.contained).toBeUndefined();
      expect(root.compose?.include).toHaveLength(3);
    });

    it('retries with inline POST ValueSet/$validate-code across >3 Blaze HTTP 400 missing-ValueSet responses without opening the circuit', async () => {
      transport.get.mockRejectedValue({
        isAxiosError: true,
        response: {
          status: 400,
          data: {
            resourceType: 'OperationOutcome',
            issue: [{
              severity: 'error',
              code: 'not-found',
              details: {
                coding: [{ system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'not-found' }],
                text: 'A definition for the value Set `http://hl7.org/fhir/uv/ips/ValueSet/results-laboratory-pathology-observations-uv-ips` could not be found.',
              },
            }],
          },
        },
      });
      transport.post.mockResolvedValue(response(true));

      const client = new TerminologyApiClient(config);
      const ipsVs: ValueSet = {
        resourceType: 'ValueSet',
        url: 'http://hl7.org/fhir/uv/ips/ValueSet/results-laboratory-pathology-observations-uv-ips',
        version: '2.0.1',
        status: 'active',
        compose: {
          include: [{ system: 'http://loinc.org', filter: [{ property: 'CLASSTYPE', op: '=', value: '1' }] }],
        },
      };
      const packageLoader = { loadValueSetResource: vi.fn().mockResolvedValue(ipsVs) };

      for (const loincCode of ['718-7', '4548-4', '2160-0', '2951-2']) {
        const outcome = await validateCodeViaTerminologyServerWithFilters({
          apiClient: client,
          packageLoader: packageLoader as never,
          hasTerminologyServer: () => true,
          code: loincCode,
          system: 'http://loinc.org',
          valueSetUrl: ipsVs.url!,
          bindingStrength: 'extensible',
          override: undefined,
          fhirVersion: 'R4',
        });
        expect(outcome).toBe('valid');
      }

      // Canonical GET ran once and cached not-resolvable; all 4 codes validated via inline POST without circuit opening
      expect(transport.get).toHaveBeenCalledTimes(1);
      expect(transport.post).toHaveBeenCalledTimes(4);
    });

    it('emits nested imported ValueSets as tx-resource parameters instead of contained fragment references on POST', async () => {
      transport.get.mockRejectedValue({
        isAxiosError: true,
        response: {
          status: 400,
          data: {
            resourceType: 'OperationOutcome',
            issue: [{ severity: 'error', code: 'not-found', diagnostics: 'ValueSet definition could not be found.' }],
          },
        },
      });
      transport.post.mockResolvedValue(response(true));

      const edqmUrl = 'http://ig.fhir.de/igs/medication/ValueSet/EDQMUnitOfPresentation';
      const dosageUrl = 'http://ig.fhir.de/igs/medication/ValueSet/DosageDoseQuantityDE';
      const edqmVs: ValueSet = {
        resourceType: 'ValueSet',
        url: edqmUrl,
        version: '1.0.7',
        status: 'active',
        compose: { include: [{ system: 'http://standardterms.edqm.eu', concept: [{ code: '15054000' }] }] },
      };
      const dosageVs: ValueSet = {
        resourceType: 'ValueSet',
        url: dosageUrl,
        version: '1.0.7',
        status: 'active',
        compose: { include: [{ system: 'http://unitsofmeasure.org' }, { valueSet: [edqmUrl] }] },
      };
      const packageLoader = {
        loadValueSetResource: vi.fn(async (url: string) => url.startsWith(dosageUrl) ? dosageVs : edqmVs),
      };
      const client = new TerminologyApiClient(config);

      const outcome = await validateCodeViaTerminologyServerWithFilters({
        apiClient: client,
        packageLoader: packageLoader as never,
        hasTerminologyServer: () => true,
        code: '15054000',
        system: 'http://standardterms.edqm.eu',
        valueSetUrl: dosageUrl,
        bindingStrength: 'required',
        override: undefined,
        fhirVersion: 'R4',
      });

      expect(outcome).toBe('valid');
      expect(transport.post).toHaveBeenCalledWith(
        expect.stringContaining('/ValueSet/$validate-code'),
        expect.objectContaining({
          resourceType: 'Parameters',
          parameter: expect.arrayContaining([
            { name: 'tx-resource', resource: edqmVs },
            {
              name: 'valueSet',
              resource: {
                resourceType: 'ValueSet',
                url: dosageUrl,
                version: '1.0.7',
                status: 'active',
                compose: { include: [{ valueSet: [`${edqmUrl}|1.0.7`] }] },
              },
            },
          ]),
        }),
        expect.anything(),
      );
    });

    it('falls back to CodeSystem/$validate-code for unfiltered whole-CodeSystem ValueSets when inline POST is unsupported', async () => {
      const atcSystem = 'http://fhir.de/CodeSystem/bfarm/atc';
      const ballotAtcVs: ValueSet = {
        resourceType: 'ValueSet',
        url: 'https://www.medizininformatik-initiative.de/fhir/core/modul-medikation/ValueSet/mii-vs-medikation-atc',
        version: '2027.0.0',
        status: 'active',
        compose: { include: [{ system: atcSystem, version: '2026' }, { system: 'http://www.whocc.no/atc' }] },
      };
      transport.get.mockImplementation(async (url: string, req?: { params?: Record<string, string> }) => {
        if (url.endsWith('/ValueSet/$validate-code')) {
          throw {
            isAxiosError: true,
            response: {
              status: 404,
              data: { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'not-found' }] },
            },
          };
        }
        const valid = req?.params?.code !== 'INVALID99';
        return {
          data: {
            resourceType: 'Parameters',
            parameter: [
              { name: 'result', valueBoolean: valid },
              { name: 'version', valueString: '2026' },
            ],
          },
        };
      });
      transport.post.mockRejectedValue({
        isAxiosError: true,
        response: {
          status: 400,
          data: {
            resourceType: 'OperationOutcome',
            issue: [{ severity: 'error', code: 'required', diagnostics: "Missing required parameter 'url'" }],
          },
        },
      });

      const client = new TerminologyApiClient(config);
      const packageLoader = { loadValueSetResource: vi.fn().mockResolvedValue(ballotAtcVs) };
      for (const atcCode of ['C09CA01', 'A10BA02', 'N02BE01', 'B01AC06']) {
        const res = await validateCodeViaTerminologyServerResult({
          apiClient: client, packageLoader: packageLoader as never, hasTerminologyServer: () => true,
          code: atcCode, system: atcSystem, valueSetUrl: ballotAtcVs.url!, bindingStrength: 'required',
          override: undefined, fhirVersion: 'R4',
        });
        expect(res).toMatchObject({
          outcome: 'valid', accepted: true, codeSystemUrl: atcSystem,
          requestedCodeSystemVersion: '2026', codeSystemVersion: '2026', valueSetVersion: '2027.0.0',
        });
      }
      const invalid = await validateCodeViaTerminologyServerResult({
        apiClient: client, packageLoader: packageLoader as never, hasTerminologyServer: () => true,
        code: 'INVALID99', system: atcSystem, valueSetUrl: ballotAtcVs.url!, bindingStrength: 'required',
        override: undefined, fhirVersion: 'R4',
      });
      expect(invalid).toMatchObject({ outcome: 'invalid', accepted: false, codeSystemUrl: atcSystem });
      // Canonical GET and inline POST each ran once and cached not-resolvable without opening the circuit
      expect(transport.post).toHaveBeenCalledTimes(1);
      expect(transport.get).toHaveBeenCalledTimes(6);
    });

    it('does not bypass ValueSet filters or excludes via CodeSystem/$validate-code when inline POST is unsupported', async () => {
      const filteredVs: ValueSet = {
        resourceType: 'ValueSet', url: 'https://example.org/ValueSet/filtered', version: '1.0.0', status: 'active',
        compose: { include: [{ system, filter: [{ property: 'concept', op: 'is-a', value: 'root' }] }] },
      };
      transport.get.mockRejectedValue({
        isAxiosError: true,
        response: { status: 404, data: { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'not-found' }] } },
      });
      transport.post.mockRejectedValue({
        isAxiosError: true,
        response: { status: 400, data: { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'required', diagnostics: 'Parameter url fehlt' }] } },
      });
      const client = new TerminologyApiClient(config);
      const csSpy = vi.spyOn(client, 'validateCodeInCodeSystem');
      const outcome = await validateCodeViaTerminologyServerWithFilters({
        apiClient: client, packageLoader: { loadValueSetResource: vi.fn().mockResolvedValue(filteredVs) } as never,
        hasTerminologyServer: () => true, code: 'alpha', system, valueSetUrl: filteredVs.url!,
        bindingStrength: 'required', override: undefined, fhirVersion: 'R4',
      });
      expect(outcome).toBe('unverified');
      expect(csSpy).not.toHaveBeenCalled();
    });
  });
});

describe("terminology-operation-cache", () => {
  describe('TerminologyOperationCache ownership', () => {
    it('does not share remote terminology results between validator graphs', () => {
      const first = new TerminologyOperationCache();
      const second = new TerminologyOperationCache();

      first.storeValidateCode('validate', true);
      first.storeCodeSystemValidateCode('code-system', { valid: false });
      first.storeSubsumes('subsumes', 'subsumes');

      expect(second.getValidateCode('validate')).toBeUndefined();
      expect(second.getCodeSystemValidateCode('code-system')).toBeUndefined();
      expect(second.getSubsumes('subsumes')).toBeUndefined();
    });

    it('clears all operation domains owned by the instance', () => {
      const cache = new TerminologyOperationCache();
      cache.storeValidateCode('validate', true);
      cache.storeValueSetNotResolvable('missing');
      cache.storeCodeSystemValidateCode('code-system', { valid: true });
      cache.storeSubsumes('subsumes', 'equivalent');

      cache.clear();

      expect(cache.getValidateCode('validate')).toBeUndefined();
      expect(cache.getValueSetNotResolvable('missing')).toBeUndefined();
      expect(cache.getCodeSystemValidateCode('code-system')).toBeUndefined();
      expect(cache.getSubsumes('subsumes')).toBeUndefined();
    });
  });
});

describe("terminology-request-broker", () => {
  afterEach(() => {
    setTerminologyBrokerObserver(undefined);
    vi.useRealTimers();
  });

  describe('TerminologyRequestBroker', () => {
    it('bounds concurrency per server and preserves FIFO start order', async () => {
      const broker = new TerminologyRequestBroker();
      const releases: Array<() => void> = [];
      const started: number[] = [];
      let active = 0;
      let peakActive = 0;

      const requests = Array.from({ length: 5 }, (_, index) => broker.run(
        'server-a',
        'valueset-validate-code',
        2,
        async () => {
          started.push(index);
          active++;
          peakActive = Math.max(peakActive, active);
          await new Promise<void>(resolve => releases.push(resolve));
          active--;
          return index;
        },
      ));

      await vi.waitFor(() => expect(started).toEqual([0, 1]));
      releases.shift()?.();
      await vi.waitFor(() => expect(started).toEqual([0, 1, 2]));
      releases.shift()?.();
      await vi.waitFor(() => expect(started).toEqual([0, 1, 2, 3]));
      releases.shift()?.();
      await vi.waitFor(() => expect(started).toEqual([0, 1, 2, 3, 4]));
      while (releases.length > 0) releases.shift()?.();

      await expect(Promise.all(requests)).resolves.toEqual([0, 1, 2, 3, 4]);
      expect(peakActive).toBe(2);
      expect(broker.getStats('server-a')).toEqual({ active: 0, queued: 0 });
    });

    it('does not let one server consume another server concurrency budget', async () => {
      const broker = new TerminologyRequestBroker();
      let releaseA: (() => void) | undefined;
      let startedB = false;

      const requestA = broker.run('server-a', 'valueset-expand', 1, async () => {
        await new Promise<void>(resolve => { releaseA = resolve; });
        return 'a';
      });
      const requestB = broker.run('server-b', 'valueset-expand', 1, async () => {
        startedB = true;
        return 'b';
      });

      await expect(requestB).resolves.toBe('b');
      expect(startedB).toBe(true);
      releaseA?.();
      await expect(requestA).resolves.toBe('a');
    });

    it('reports queue wait and remaining depth without exposing server identity', async () => {
      const broker = new TerminologyRequestBroker();
      const observations: Array<{ queueDepth: number; queueWaitMs: number }> = [];
      setTerminologyBrokerObserver(({ queueDepth, queueWaitMs }) => {
        observations.push({ queueDepth, queueWaitMs });
      });
      let release: (() => void) | undefined;

      const first = broker.run('secret-server-scope', 'codesystem-subsumes', 1, async () => {
        await new Promise<void>(resolve => { release = resolve; });
      });
      const second = broker.run('secret-server-scope', 'codesystem-subsumes', 1, async () => undefined);

      await vi.waitFor(() => expect(broker.getStats('secret-server-scope').queued).toBe(1));
      release?.();
      await Promise.all([first, second]);

      expect(observations).toHaveLength(2);
      expect(observations[1]?.queueDepth).toBe(0);
      expect(observations[1]?.queueWaitMs).toBeGreaterThanOrEqual(0);
    });

    it('pauses queued dispatches for a rate-limited serverScope without blocking other servers', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-28T10:00:00.000Z'));

      const broker = new TerminologyRequestBroker();
      const started: string[] = [];

      broker.noteRateLimit('server-a', 400);
      expect(broker.getCooldownRemainingMs('server-a')).toBe(400);

      const requestA1 = broker.run('server-a', 'valueset-validate-code', 4, async () => {
        started.push(`a1@${Date.now()}`);
        return 'a1';
      });
      const requestA2 = broker.run('server-a', 'valueset-validate-code', 4, async () => {
        started.push(`a2@${Date.now()}`);
        return 'a2';
      });
      const requestB = broker.run('server-b', 'valueset-validate-code', 4, async () => {
        started.push('b');
        return 'b';
      });

      await expect(requestB).resolves.toBe('b');
      expect(started).toEqual(['b']);
      expect(broker.getStats('server-a')).toEqual({ active: 0, queued: 2 });

      await vi.advanceTimersByTimeAsync(200);
      // Extend cooldown before expiry -> still paused
      broker.noteRateLimit('server-a', 400);
      await vi.advanceTimersByTimeAsync(250);
      expect(started).toEqual(['b']);

      await vi.advanceTimersByTimeAsync(150);
      await expect(Promise.all([requestA1, requestA2])).resolves.toEqual(['a1', 'a2']);
      expect(started).toHaveLength(3);
      expect(broker.getCooldownRemainingMs('server-a')).toBe(0);
      expect(broker.getStats('server-a')).toEqual({ active: 0, queued: 0 });
    });

    it('releases the broker slot during rate-limit backoff and pauses queued siblings', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-28T10:00:00.000Z'));

      const broker = new TerminologyRequestBroker();
      const activeDuringSleep: number[] = [];
      const dispatchTimes: number[] = [];
      let firstAttempts = 0;

      const first = broker.run('blaze-scope', 'codesystem-validate-code', 1, () =>
        executeWithRateLimitRetry(
          async () => {
            dispatchTimes.push(Date.now());
            firstAttempts++;
            if (firstAttempts === 1) {
              throw { isAxiosError: true, response: { status: 429, headers: { 'retry-after': '0.5' } } };
            }
            return 'first-ok';
          },
          {
            sleep: async ms => {
              activeDuringSleep.push(broker.getStats('blaze-scope').active);
              await new Promise(resolve => setTimeout(resolve, ms));
            },
          },
        ),
      );

      const sibling = broker.run('blaze-scope', 'codesystem-validate-code', 1, async () => {
        dispatchTimes.push(Date.now());
        return 'sibling-ok';
      });

      // Advance just enough for first attempt to throw 429 and enter sleep
      await vi.advanceTimersByTimeAsync(0);
      expect(activeDuringSleep).toEqual([0]);
      expect(dispatchTimes).toHaveLength(1);
      expect(broker.getStats('blaze-scope')).toEqual({ active: 0, queued: 1 });

      // Before 500ms cooldown expires, neither sibling nor retry should dispatch
      await vi.advanceTimersByTimeAsync(499);
      expect(dispatchTimes).toHaveLength(1);

      // At 500ms cooldown expires -> both finish cleanly
      await vi.advanceTimersByTimeAsync(1);
      const [firstResult, siblingResult] = await Promise.all([first, sibling]);
      expect(firstResult.response).toBe('first-ok');
      expect(siblingResult).toBe('sibling-ok');
      expect(dispatchTimes).toHaveLength(3);
      expect(dispatchTimes[1]! - dispatchTimes[0]!).toBeGreaterThanOrEqual(500);
      expect(broker.getStats('blaze-scope')).toEqual({ active: 0, queued: 0 });
    });
  });
});

describe("terminology-response-boundary", () => {
  describe('terminology response boundaries', () => {
    it('preserves the unavailable SNOMED version instead of replacing it with a generic error', () => {
      const message = "A definition for CodeSystem 'http://snomed.info/sct' version 'http://snomed.info/sct/900000000000207008/version/20260701' could not be found, so the code cannot be validated.";
      const issue = { severity: 'error', code: 'not-found', details: { text: `${message} Valid versions: older-edition` } };
      const parameters = { resourceType: 'Parameters', parameter: [
        { name: 'result', valueBoolean: false },
        { name: 'message', valueString: `${message} Valid versions: older-edition` },
        { name: 'issues', resource: { resourceType: 'OperationOutcome', issue: [issue] } },
      ] };
      expect(parseCodeSystemValidationParameters(parameters, '53741008', 'http://snomed.info/sct'))
        .toMatchObject({ valid: false, reason: 'system-unresolvable', message: `${message} Valid versions: older-edition` });
      expect(operationOutcomeToCodeSystemResult({ resourceType: 'OperationOutcome', issue: [issue] }, '53741008', 'http://snomed.info/sct'))
        .toMatchObject({ valid: false, reason: 'system-unresolvable', message: `${message} Valid versions: older-edition` });
      expect(parseCodeSystemValidationParameters({ ...parameters, parameter: parameters.parameter.filter(entry => entry.name !== 'message') }, '53741008', 'http://snomed.info/sct').message)
        .toBe(`${message} Valid versions: older-edition`);
    });

    it('treats unsupported CodeSystem wording as missing terminology coverage', () => {
      const message = 'The terminology server does not support this code system';
      expect(parseCodeSystemValidationParameters({ resourceType: 'Parameters', parameter: [
        { name: 'result', valueBoolean: false }, { name: 'message', valueString: message },
      ] }, 'code', 'http://example.org/system')).toMatchObject({ reason: 'system-unresolvable' });
      expect(operationOutcomeToCodeSystemResult({ resourceType: 'OperationOutcome', issue: [
        { code: 'exception', diagnostics: message },
      ] }, 'code', 'http://example.org/system')).toMatchObject({ reason: 'system-unresolvable' });
    });

    it.each([
      null,
      { resourceType: 'Parameters', parameter: [] },
      { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: 'false' }] },
      { resourceType: 'OperationOutcome', issue: [{ code: 'not-found' }] },
      { resourceType: 'Parameters', parameter: [
        { name: 'result', valueBoolean: false },
        { name: 'issues', resource: { resourceType: 'OperationOutcome', issue: [
          { code: 'not-found', details: { text: "A definition for the value Set '#nested-0' could not be found" } },
        ] } },
      ] },
      { resourceType: 'Parameters', parameter: [
        { name: 'result', valueBoolean: false },
        { name: 'message', valueString: 'ValueSet could not be resolved by this terminology server' },
      ] },
    ])('leaves incomplete ValueSet responses unverified: %j', response => {
      expect(valueSetValidationOutcome(response)).toBe('unverified');
    });

    it('preserves a definitive non-membership result', () => {
      expect(valueSetValidationOutcome({ resourceType: 'Parameters', parameter: [
        { name: 'result', valueBoolean: false },
        { name: 'issues', resource: { resourceType: 'OperationOutcome', issue: [
          { code: 'code-invalid', details: { text: "The provided code was not found in the value set 'https://example.org/vs'" } },
        ] } },
      ] })).toBe('invalid');

      // Blaze inferSystem=true non-membership includes issue.code="not-found" with tx-issue-type="cannot-infer"
      expect(valueSetValidationOutcome({ resourceType: 'Parameters', parameter: [
        { name: 'result', valueBoolean: false },
        { name: 'message', valueString: 'The provided code `NOT_A_UNIT` was not found in the value set `http://example.org/ValueSet/ucum-only|1.0.0`.' },
        { name: 'issues', resource: { resourceType: 'OperationOutcome', issue: [
          {
            severity: 'error',
            code: 'code-invalid',
            details: {
              coding: [{ system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'not-in-vs' }],
              text: 'The provided code `NOT_A_UNIT` was not found in the value set `http://example.org/ValueSet/ucum-only|1.0.0`.',
            },
          },
          {
            severity: 'error',
            code: 'not-found',
            details: {
              coding: [{ system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'cannot-infer' }],
              text: 'The provided code `NOT_A_UNIT` is not known to belong to the inferred code system `http://unitsofmeasure.org`.',
            },
          },
        ] } },
      ] })).toBe('invalid');
    });

    it.each([
      {
        resourceType: 'OperationOutcome',
        issue: [{
          severity: 'error',
          code: 'not-found',
          details: {
            coding: [{ system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'not-found' }],
            text: 'A definition for the value Set `https://www.medizininformatik-initiative.de/fhir/core/modul-diagnose/ValueSet/diagnoses-icd-10-gm` could not be found.',
          },
        }],
      },
      {
        resourceType: 'OperationOutcome',
        issue: [{
          severity: 'error',
          code: 'not-found',
          diagnostics: 'The code system `http://snomed.info/sct` was not found.',
        }],
      },
      {
        resourceType: 'OperationOutcome',
        issue: [{
          severity: 'error',
          code: 'not-found',
          diagnostics: 'The code system `http://fhir.de/CodeSystem/bfarm/icd-10-gm|2099` was not found.',
        }],
      },
      {
        resourceType: 'OperationOutcome',
        issue: [{
          severity: 'error',
          code: 'exception',
          diagnostics: 'Error while expanding the value set `https://www.medizininformatik-initiative.de/fhir/core/modul-diagnose/ValueSet/diagnoses-sct`. The code system `http://snomed.info/sct|http://snomed.info/sct/900000000000207008/version/20250701` was not found.',
        }],
      },
    ])('matches Blaze missing-ValueSet and missing-CodeSystem OperationOutcomes: %j', outcome => {
      expect(operationOutcomeCannotResolveBinding(outcome)).toBe(true);
    });

    it('does not accept malformed Parameters as successful validation', () => {
      expect(validateCodeSucceeded(null)).toBe(false);
      expect(validateCodeSucceeded({ resourceType: 'Parameters', parameter: [null] })).toBe(false);

      expect(parseCodeSystemValidationParameters(
        { resourceType: 'Patient', parameter: [] },
        'code',
        'http://example.com/system',
      )).toMatchObject({
        valid: false,
        reason: 'server-failure',
      });
    });

    it.each([
      [{ resourceType: 'Parameters', parameter: [] }, 'server-failure'],
      [{ resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: 'false' }] }, 'server-failure'],
      [{ resourceType: 'Parameters', parameter: [
        { name: 'result', valueBoolean: false },
        { name: 'issues', resource: { resourceType: 'OperationOutcome', issue: [{ code: 'not-found' }] } },
      ] }, 'system-unresolvable'],
    ])('does not turn an incomplete CodeSystem response into an invalid code: %j', (response, reason) => {
      expect(parseCodeSystemValidationParameters(response, 'code', 'http://example.com/system'))
        .toMatchObject({ valid: false, reason });
    });

    it('keeps the server\'s account of a CodeSystem release it does not hold', () => {
      const message = "A definition for CodeSystem 'http://snomed.info/sct' version "
        + "'http://snomed.info/sct/900000000000207008/version/20230731' could not be found, so the code cannot be validated. "
        + 'Valid versions: http://snomed.info/sct/900000000000207008/version/20250201';
      expect(parseCodeSystemValidationParameters({ resourceType: 'Parameters', parameter: [
        { name: 'result', valueBoolean: false },
        { name: 'message', valueString: message },
        { name: 'issues', resource: { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'not-found' }] } },
      ] }, '38266002', 'http://snomed.info/sct')).toEqual({
        valid: false,
        reason: 'system-unresolvable',
        message,
        issues: [{ severity: 'error', code: 'not-found', message: 'Terminology server reported a code issue' }],
      });
    });

    it('distinguishes an unknown CodeSystem from a rejected code', () => {
      expect(operationOutcomeToCodeSystemResult({ resourceType: 'OperationOutcome',
        issue: [{ code: 'not-found' }] }, 'code', 'http://example.com/system'))
        .toMatchObject({ reason: 'system-unresolvable' });
      expect(parseCodeSystemValidationParameters({ resourceType: 'Parameters',
        parameter: [{ name: 'result', valueBoolean: false }] }, 'code', 'http://example.com/system'))
        .toMatchObject({ valid: false, reason: 'code-unknown' });
    });

    it('accepts only declared FHIR subsumption outcomes', () => {
      const response = (valueCode: unknown) => ({
        resourceType: 'Parameters',
        parameter: [{ name: 'outcome', valueCode }],
      });

      expect(extractSubsumptionOutcome(response('subsumes'))).toBe('subsumes');
      expect(extractSubsumptionOutcome(response('invented-outcome'))).toBeUndefined();
      expect(extractSubsumptionOutcome(response(42))).toBeUndefined();
    });

    it('reads cannot-resolve evidence only from structured string fields', () => {
      expect(operationOutcomeCannotResolveBinding({
        resourceType: 'OperationOutcome',
        issue: [{ details: { text: 'Unable to resolve the requested ValueSet' } }],
      })).toBe(true);
      expect(operationOutcomeCannotResolveBinding({
        resourceType: 'OperationOutcome',
        issue: [{ details: { text: { message: 'Unable to resolve' } } }],
      })).toBe(false);
    });

    it('normalizes malformed issue fields without leaking non-strings', () => {
      const outcome = {
        resourceType: 'OperationOutcome',
        issue: [{
          severity: 'fatal',
          code: 42,
          diagnostics: { text: 'not a string' },
          expression: ['Patient.code', 7],
        }],
      };

      expect(mapOperationOutcomeIssues(outcome)).toEqual([{
        severity: 'error',
        code: 'terminology-issue',
        message: 'Terminology server reported a code issue',
        expression: ['Patient.code'],
      }]);
      expect(operationOutcomeToCodeSystemResult(
        outcome,
        'code',
        'http://example.com/system',
      ).message).toBe('Terminology server reported a code issue');
    });

    it('extracts nested OperationOutcome issues only from Parameters entries', () => {
      expect(extractTerminologyIssues({
        resourceType: 'Parameters',
        parameter: [{
          name: 'issues',
          resource: {
            resourceType: 'OperationOutcome',
            issue: [{ severity: 'warning', diagnostics: 'Check display' }],
          },
        }],
      })).toEqual([expect.objectContaining({
        severity: 'warning',
        message: 'Check display',
      })]);
    });
  });
});

describe("terminology-valueset-expand-request", () => {
  afterEach(() => {
    setTerminologyHttpTransport(undefined);
    vi.restoreAllMocks();
  });

  function createExpandRequest(valueSetUrl: string, cache: ValueSetCache) {
    return {
      broker: new TerminologyRequestBroker(),
      circuitBreakers: new TerminologyCircuitBreakerRegistry(),
      cache,
      config: {
        strategy: 'server-first',
        serverUrl: 'https://tx.example.test/fhir',
        serverDelegation: { cacheResults: true, maxConcurrentRequests: 4 },
      } as TerminologyResolutionConfig,
      requestConfigBuilder: new TerminologyRequestConfigBuilder(() => undefined),
      valueSetUrl,
    };
  }

  describe('expandValueSetViaTerminologyServerWithProvenance', () => {
    it('coalesces concurrent $expand requests for the same server scope and ValueSet URL', async () => {
      let resolveGet!: (value: unknown) => void;
      const get = vi.fn().mockImplementation(
        () => new Promise(resolve => { resolveGet = resolve; }),
      );
      setTerminologyHttpTransport({ get, post: vi.fn() } as unknown as TerminologyHttpTransport);

      const cache = new ValueSetCache();
      const request = createExpandRequest('http://example.test/ValueSet/shared', cache);
      const pending = Promise.all([
        expandValueSetViaTerminologyServerWithProvenance(request),
        expandValueSetViaTerminologyServerWithProvenance(request),
        expandValueSetViaTerminologyServerWithProvenance(request),
      ]);

      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(1));
      resolveGet({
        status: 200,
        data: {
          resourceType: 'ValueSet',
          version: '1.0.0',
          expansion: {
            contains: [{ system: 'http://example.test/cs', code: 'abc' }],
          },
        },
      });

      const results = await pending;
      expect(get).toHaveBeenCalledTimes(1);
      expect(results).toHaveLength(3);
      for (const entry of results) {
        expect(entry?.codes.has('http://example.test/cs|abc')).toBe(true);
      }
    });

    it('negative-caches non-transient 404 failures without caching transient 503 failures', async () => {
      const get = vi.fn()
        .mockRejectedValueOnce(Object.assign(new Error('Not Found'), { isAxiosError: true, response: { status: 404 } }))
        .mockRejectedValueOnce(Object.assign(new Error('Service Unavailable'), { isAxiosError: true, response: { status: 503 } }))
        .mockResolvedValueOnce({
          status: 200,
          data: {
            resourceType: 'ValueSet',
            expansion: { contains: [{ system: 'http://example.test/cs', code: 'recovered' }] },
          },
        });
      setTerminologyHttpTransport({ get, post: vi.fn() } as unknown as TerminologyHttpTransport);

      const cache = new ValueSetCache();
      const missingReq = createExpandRequest('http://example.test/ValueSet/missing', cache);
      await expect(expandValueSetViaTerminologyServerWithProvenance(missingReq)).resolves.toBeNull();
      await expect(expandValueSetViaTerminologyServerWithProvenance(missingReq)).resolves.toBeNull();
      expect(get).toHaveBeenCalledTimes(1);

      const transientReq = createExpandRequest('http://example.test/ValueSet/transient', cache);
      await expect(expandValueSetViaTerminologyServerWithProvenance(transientReq)).resolves.toBeNull();
      const recovered = await expandValueSetViaTerminologyServerWithProvenance(transientReq);
      expect(recovered?.codes.has('http://example.test/cs|recovered')).toBe(true);
      expect(get).toHaveBeenCalledTimes(3);
    });
  });
});

describe("valueset-cache", () => {
  describe('ValueSetCache bounds', () => {
    it('evicts the least recently used entry in each cache domain', () => {
      const cache = new ValueSetCache(2);
      cache.setExpandedCodes('a', new Set(['a']));
      cache.setExpandedCodes('b', new Set(['b']));
      expect(cache.getExpandedCodes('a')).toEqual(new Set(['a']));

      cache.setExpandedCodes('c', new Set(['c']));

      expect(cache.getExpandedCodes('a')).toEqual(new Set(['a']));
      expect(cache.getExpandedCodes('b')).toBeUndefined();
      expect(cache.getExpandedCodes('c')).toEqual(new Set(['c']));
    });

    it('removes expired remote expansions instead of retaining stale entries', () => {
      vi.useFakeTimers();
      const cache = new ValueSetCache(2);
      cache.setServerExpansion('server|valueset', new Set(['one']));
      vi.advanceTimersByTime(2_000);

      expect(cache.getServerExpansion('server|valueset', 1)).toBeNull();
      expect(cache.getStats().serverExpansionCount).toBe(0);
      vi.useRealTimers();
    });
  });

  describe('ValueSetValidator cache ownership', () => {
    it('clears only the explicitly injected cache', () => {
      const firstCache = new ValueSetCache(2);
      const secondCache = new ValueSetCache(2);
      firstCache.setExpandedCodes('first', new Set(['A']));
      secondCache.setExpandedCodes('second', new Set(['B']));
      const firstValidator = new ValueSetValidator(firstCache);
      new ValueSetValidator(secondCache);

      firstValidator.clearCache();

      expect(firstCache.getExpandedCodes('first')).toBeUndefined();
      expect(secondCache.getExpandedCodes('second')).toEqual(new Set(['B']));
    });

    it('uses the executor cache when constructing its default validator', () => {
      const executorCache = new ValueSetCache(2);
      const independentCache = new ValueSetCache(2);
      executorCache.setExpandedCodes('executor-owned', new Set(['A']));
      independentCache.setExpandedCodes('independent', new Set(['B']));

      new TerminologyExecutor(undefined, executorCache).clearCache();

      expect(executorCache.getExpandedCodes('executor-owned')).toBeUndefined();
      expect(independentCache.getExpandedCodes('independent')).toEqual(new Set(['B']));
    });
  });
});

describe("valueset-compose-intersection", () => {
  const system = 'https://example.org/system';
  const terminology: CodeSystem = { resourceType: 'CodeSystem', url: system, content: 'complete',
    concept: [{ code: 'parent', concept: [{ code: 'alpha' }, { code: 'beta' }] }, { code: 'gamma' }],
  };
  const enumerated = (url: string, codes: string[], codeSystem = system): ValueSet => ({
    resourceType: 'ValueSet', url, status: 'active',
    compose: { include: [{ system: codeSystem, concept: codes.map(code => ({ code })) }] },
  });
  const subsets = new Map([
    ['https://example.org/a', enumerated('https://example.org/a', ['alpha', 'gamma'])],
    ['https://example.org/b', enumerated('https://example.org/b', ['beta', 'gamma'])],
    ['https://example.org/foreign', enumerated('https://example.org/foreign', ['alpha', 'gamma'], 'https://example.org/foreign-system')],
  ]);
  const resolver = {
    loadValueSetResource: async (canonical: string) => subsets.get(canonical) ?? null,
    loadCodeSystem: async () => terminology,
  };
  const expand = (compose: ValueSet['compose']) => collectCodesFromValueSet({
    resourceType: 'ValueSet', url: 'https://example.org/result', status: 'active', compose,
  }, resolver, new Set(), 0, '4');

  describe('FHIR ValueSet composition intersections and exclusions', () => {
    it('requires every filter in a clause to match', async () => {
      const codes = await expand({ include: [{ system, filter: [
        { property: 'concept', op: 'is-a', value: 'parent' },
        { property: 'concept', op: '=', value: 'alpha' },
      ] }] });
      expect(codes).toEqual([`${system}|alpha`, 'alpha']);
    });

    it('intersects multiple referenced ValueSets within one include', async () => {
      const codes = await expand({ include: [{ valueSet: ['https://example.org/a', 'https://example.org/b'] }] });
      expect(codes).toEqual([`${system}|gamma`, 'gamma']);
    });

    it('intersects the system filter and the referenced ValueSet', async () => {
      const codes = await expand({ include: [{ system, valueSet: ['https://example.org/a'],
        filter: [{ property: 'concept', op: 'is-a', value: 'parent' }],
      }] });
      expect(codes).toEqual([`${system}|alpha`, 'alpha']);
    });

    it('does not join identical code strings across different CodeSystems', async () => {
      expect(await expand({ include: [{ valueSet: ['https://example.org/a', 'https://example.org/foreign'] }] })).toEqual([]);
    });

    it('applies an exclusion even when the referenced ValueSet also appeared in an include', async () => {
      const codes = await expand({
        include: [{ valueSet: ['https://example.org/a'] }, { valueSet: ['https://example.org/b'] }],
        exclude: [{ valueSet: ['https://example.org/a'] }],
      });
      expect(codes).toEqual([`${system}|beta`, 'beta']);
    });

    it('does not accept a partially known intersection when a referenced ValueSet is missing', async () => {
      expect(await expand({ include: [{ valueSet: ['https://example.org/a', 'https://example.org/missing'] }] })).toEqual([]);
    });
  });
});

describe("valueset-expansion-validator", () => {
  describe('ValueSet expansion validation', () => {
    it('checks unversioned systems inside nested contains trees', () => {
      const issues = validateValueSetExpansion({
        identifier: 'urn:uuid:expansion',
        parameter: [{ name: 'offset', valueInteger: 0 }],
        contains: [{
          system: 'http://example.com/parent',
          code: 'parent',
          contains: [{
            system: 'http://example.com/nested',
            code: 'child',
          }],
        }],
      });

      expect(issues.filter(issue => issue.code === 'tx-valueset-expansion-system-no-version'))
        .toHaveLength(2);
    });

    it('uses used-codesystem parameters for nested expansion entries', () => {
      const issues = validateValueSetExpansion({
        identifier: 'urn:uuid:expansion',
        parameter: [{
          name: 'used-codesystem',
          valueUri: 'http://example.com/nested|1.0.0',
        }],
        contains: [{
          system: 'http://example.com/nested',
          code: 'child',
        }],
      });

      expect(issues.some(issue => issue.code === 'tx-valueset-expansion-system-no-version'))
        .toBe(false);
    });

    it('detects parent-filter anchors even when the extra code is nested', () => {
      const issues = validateValueSetExpansion({
        identifier: 'urn:uuid:expansion',
        parameter: [{ name: 'offset', valueInteger: 0 }],
        contains: [{
          contains: [{
            system: 'http://example.com/system',
            code: 'anchor',
            version: '1',
          }],
        }],
      }, {
        include: [{
          system: 'http://example.com/system',
          filter: [{ property: 'parent', op: '=', value: 'anchor' }],
        }],
      });

      expect(issues.some(issue => issue.code === 'tx-valueset-expansion-extra-code')).toBe(true);
    });

    it('terminates on cyclic in-memory contains trees', () => {
      const concept: Record<string, unknown> = {
        system: 'http://example.com/system',
        code: 'one',
        version: '1',
      };
      concept.contains = [concept];

      expect(() => validateValueSetExpansion({
        identifier: 'urn:uuid:expansion',
        parameter: [{ name: 'offset', valueInteger: 0 }],
        contains: [concept],
      })).not.toThrow();
    });

    it('returns recommendations rather than throwing for malformed expansion input', () => {
      const issues = validateValueSetExpansion(null);

      expect(issues.map(issue => issue.code)).toEqual([
        'tx-valueset-expansion-no-parameters',
        'tx-valueset-expansion-no-identifier',
      ]);
    });

    it('warns when the page holds more concepts, nested ones included, than the stated total leaves', () => {
      const concept = (code: string, contains?: unknown[]) => ({ system: 'http://example.com/cs', code, contains });
      const expansion = {
        identifier: 'urn:uuid:expansion',
        parameter: [{ name: 'offset', valueInteger: 0 }],
        total: 3,
        contains: [concept('a', [concept('a1'), concept('a2')]), concept('b')],
      };

      expect(validateValueSetExpansion(expansion).filter(issue => issue.code === 'tx-valueset-expansion-total-exceeded'))
        .toEqual([expect.objectContaining({
          severity: 'warning',
          message: 'The expansion offset (0) + the count of items (4) is greater than the stated total (3)',
        })]);
      expect(validateValueSetExpansion({ ...expansion, total: 4 })
        .some(issue => issue.code === 'tx-valueset-expansion-total-exceeded')).toBe(false);
    });
  });
});

describe("valueset-package-loader", () => {
  const VS_URL = 'https://example.org/ValueSet/memoized-codes';
  const CS_URL = 'https://example.org/CodeSystem/memoized-codes';

  function makeValueSet(version: string, codes: string[]): ValueSet {
    return {
      resourceType: 'ValueSet',
      url: VS_URL,
      version,
      status: 'active',
      compose: {
        include: [{ system: CS_URL, concept: codes.map(code => ({ code })) }],
      },
    };
  }

  describe('ValueSetPackageLoader extracted code memoization', () => {
    it('memoizes extracted codes across repeated loadValueSet calls and returns defensive copies', async () => {
      const vs = makeValueSet('1.0.0', ['one', 'two']);
      const findResource = vi.fn(async () => vs);
      const cache = new ValueSetCache();
      const loader = new ValueSetPackageLoader(cache, {
        clear: vi.fn(),
        findResource,
        getPackageDirectories: vi.fn(() => []),
        getSourceContext: vi.fn(() => undefined),
        setSourceContext: vi.fn(() => false),
        getPublicationContext: vi.fn(async () => undefined),
      } as never);
      const extractSpy = vi.spyOn(loader, 'extractCodesFromValueSet');

      const first = await loader.loadValueSet(VS_URL, 'R4');
      expect(first).toEqual(expect.arrayContaining(['one', 'two', `${CS_URL}|one`, `${CS_URL}|two`]));
      expect(extractSpy).toHaveBeenCalledTimes(1);
      expect(findResource).toHaveBeenCalledTimes(1);

      // Mutate returned array to prove memoized entries are isolated.
      first!.push('mutated');

      const second = await loader.loadValueSet(VS_URL, 'R4');
      expect(second).not.toContain('mutated');
      expect(second).toEqual(expect.arrayContaining(['one', 'two', `${CS_URL}|one`, `${CS_URL}|two`]));
      expect(extractSpy).toHaveBeenCalledTimes(1);
      expect(findResource).toHaveBeenCalledTimes(1);
    });

    it('isolates memoized codes across FHIR versions, clearLookupState, and cache registrations', async () => {
      const r4Vs = makeValueSet('4.0.1', ['r4-only']);
      const r5Vs = makeValueSet('5.0.0', ['r5-only']);
      const findResource = vi.fn(async (_c: string, _n: string[], _t: string, preferredMajor?: string) =>
        preferredMajor === '5' ? r5Vs : r4Vs);
      const cache = new ValueSetCache();
      const loader = new ValueSetPackageLoader(cache, {
        clear: vi.fn(),
        findResource,
        getPackageDirectories: vi.fn(() => []),
        getSourceContext: vi.fn(() => undefined),
        setSourceContext: vi.fn(() => false),
        getPublicationContext: vi.fn(async () => undefined),
      } as never);
      const extractSpy = vi.spyOn(loader, 'extractCodesFromValueSet');

      expect(await loader.loadValueSet(VS_URL, 'R4')).toContain('r4-only');
      expect(await loader.loadValueSet(VS_URL, 'R5')).toContain('r5-only');
      expect(extractSpy).toHaveBeenCalledTimes(2);

      // Both versions hit the memoized cache.
      expect(await loader.loadValueSet(VS_URL, 'R4')).toContain('r4-only');
      expect(await loader.loadValueSet(VS_URL, 'R5')).toContain('r5-only');
      expect(extractSpy).toHaveBeenCalledTimes(2);

      // clearLookupState invalidates memoized extracted codes.
      loader.clearLookupState();
      expect(await loader.loadValueSet(VS_URL, 'R4')).toContain('r4-only');
      expect(extractSpy).toHaveBeenCalledTimes(3);

      // Registering a new external ValueSet advances resolutionRevision and yields fresh codes.
      cache.registerResource('ValueSet', VS_URL, '2.0.0', 'R4', makeValueSet('2.0.0', ['registered']));
      const afterRegister = await loader.loadValueSet(VS_URL, 'R4');
      expect(afterRegister).toContain('registered');
      expect(afterRegister).not.toContain('r4-only');
      expect(extractSpy).toHaveBeenCalledTimes(4);
    });
  });
});

describe("valueset-package-resource-access", () => {
  const MONOREPO_ROOT = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..', '..', '..', '..',
  );

  describe('ValueSetPackageResourceAccess directory resolution', () => {
    const temporaryRoots: string[] = [];

    afterEach(async () => {
      setProfileSource({});
      await Promise.all(temporaryRoots.splice(0).map(root =>
        fs.rm(root, { force: true, recursive: true }),
      ));
    });

    it('anchors default monorepo stores at the module location, not process.cwd()', async () => {
      const originalCwd = process.cwd();
      const temporaryCwd = await fs.mkdtemp(path.join(os.tmpdir(), 'records-valueset-cwd-'));
      temporaryRoots.push(temporaryCwd);
      try {
        process.chdir(temporaryCwd);
        const directories = new ValueSetPackageResourceAccess().getPackageDirectories();

        expect(directories).toContain(
          path.join(MONOREPO_ROOT, 'server', 'storage', 'profiles', 'bundled'),
        );
        expect(directories).not.toContain(
          path.join(temporaryCwd, 'server', 'storage', 'profiles', 'bundled'),
        );
      } finally {
        process.chdir(originalCwd);
      }
    });

    it('ranks the user package cache after every repo-bundled store', () => {
      const originalCachePath = process.env.FHIR_PACKAGE_CACHE_PATH;
      delete process.env.FHIR_PACKAGE_CACHE_PATH;
      try {
        const directories = new ValueSetPackageResourceAccess().getPackageDirectories();
        const cacheIndex = directories.indexOf(path.join(os.homedir(), '.fhir', 'packages'));
        const bundledIndex = directories.indexOf(
          path.join(MONOREPO_ROOT, 'server', 'storage', 'profiles', 'bundled'),
        );

        expect(cacheIndex).toBe(directories.length - 1);
        expect(bundledIndex).toBeGreaterThanOrEqual(0);
        expect(bundledIndex).toBeLessThan(cacheIndex);
      } finally {
        if (originalCachePath !== undefined) {
          process.env.FHIR_PACKAGE_CACHE_PATH = originalCachePath;
        }
      }
    });

    it('findResource upgrades a same-major fallback to an exact pin found only by canonical scan', async () => {
      const store = await fs.mkdtemp(path.join(os.tmpdir(), 'records-valueset-pin-scan-'));
      temporaryRoots.push(store);
      const canonical = 'https://example.test/ValueSet/pinned';

      const fallbackPackage = path.join(store, 'example.newer#1.2.0', 'package');
      await fs.mkdir(fallbackPackage, { recursive: true });
      await fs.writeFile(
        path.join(fallbackPackage, 'ValueSet-pinned.json'),
        JSON.stringify({ resourceType: 'ValueSet', url: canonical, version: '1.2.0' }),
      );

      const pinnedPackage = path.join(store, 'example.pinned#1.0.0', 'package');
      await fs.mkdir(pinnedPackage, { recursive: true });
      await fs.writeFile(
        path.join(pinnedPackage, 'ValueSet-FriendlyName.json'),
        JSON.stringify({ resourceType: 'ValueSet', url: canonical, version: '1.0.0' }),
      );

      const access = new ValueSetPackageResourceAccess([store]);

      await expect(access.findResource<{ version?: string }>(
        canonical,
        ['ValueSet-pinned.json', 'pinned.json'],
        'ValueSet',
        undefined,
        '1.0.0',
      )).resolves.toMatchObject({ version: '1.0.0' });
    });

    it('searches package stores declared via setProfileSource before defaults', async () => {
      const hostStore = await fs.mkdtemp(path.join(os.tmpdir(), 'records-valueset-host-store-'));
      temporaryRoots.push(hostStore);
      const packagePath = path.join(hostStore, 'example.host#1.0.0', 'package');
      await fs.mkdir(packagePath, { recursive: true });

      const canonical = 'https://example.test/CodeSystem/host-store';
      await fs.writeFile(
        path.join(packagePath, 'CodeSystem-host-store.json'),
        JSON.stringify({
          resourceType: 'CodeSystem',
          url: canonical,
          version: '1.0.0',
          content: 'complete',
          concept: [{ code: 'hosted' }],
        }),
      );

      setProfileSource({ packageDirectories: [hostStore] });
      const loader = new ValueSetPackageLoader();

      expect(loader.getPackageDirectories()[0]).toBe(hostStore);
      await expect(loader.loadCodeSystem(canonical)).resolves.toMatchObject({
        url: canonical,
        concept: [{ code: 'hosted' }],
      });
    });

    it('honors a profile source installed after loader construction', async () => {
      const loader = new ValueSetPackageLoader();
      expect(loader.getPackageDirectories()).not.toContain('/tmp/records-late-host-store');

      setProfileSource({ packageDirectories: ['/tmp/records-late-host-store'] });
      expect(loader.getPackageDirectories()[0]).toBe('/tmp/records-late-host-store');
    });

    it('keeps explicitly constructed directories isolated from host stores', () => {
      setProfileSource({ packageDirectories: ['/tmp/records-host-store'] });
      const access = new ValueSetPackageResourceAccess([]);

      expect(access.getPackageDirectories()).toEqual([]);
    });

    it('carries a terminology lookup release to the host without mutating the tenant source context', async () => {
      const canonical = 'http://hl7.org/fhir/encounter-status';
      const findCanonicalResource = vi.fn(async (_url, _type, _version, context) => ({
        resourceType: 'CodeSystem', url: canonical, version: context.fhirVersion === 'R5' ? '5.0.0' : '4.0.1',
      }));
      setProfileSource({ findCanonicalResource });
      const access = new ValueSetPackageResourceAccess([]);
      access.setSourceContext({ organizationId: 7, fhirVersion: 'R4' });
      await expect(access.findResource(canonical, [], 'CodeSystem', '5')).resolves.toMatchObject({ version: '5.0.0' });
      expect(findCanonicalResource).toHaveBeenLastCalledWith(canonical, 'CodeSystem', undefined, { organizationId: 7, fhirVersion: 'R5' });
      await expect(access.findResource(canonical, [], 'CodeSystem', '4')).resolves.toMatchObject({ version: '4.0.1' });
      expect(access.getSourceContext()).toEqual({ organizationId: 7, fhirVersion: 'R4' });
    });
  });
});

describe("valueset-package-search", () => {
  describe('ValueSet package index cache', () => {
    const temporaryRoots: string[] = [];

    afterEach(async () => {
      await Promise.all(temporaryRoots.splice(0).map(root =>
        fs.rm(root, { force: true, recursive: true }),
      ));
    });

    it('reloads a package index after the index file changes', async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'records-valueset-index-'));
      temporaryRoots.push(root);
      const packagePath = path.join(root, 'example.package#1.0.0', 'package');
      await fs.mkdir(packagePath, { recursive: true });

      const canonical = 'https://example.test/ValueSet/revisioned';
      await writePackageRevision(packagePath, canonical, 'first', '1.0.0');
      const indexCache = new ValueSetPackageIndexCache();

      await expect(findResourceByCanonicalScan<{ url: string; version: string }>(
        [root],
        canonical,
        'ValueSet',
        undefined,
        undefined,
        indexCache,
      )).resolves.toMatchObject({ version: '1.0.0' });

      await fs.rm(path.join(packagePath, 'ValueSet-first.json'));
      await writePackageRevision(packagePath, canonical, 'second-longer', '2.0.0');

      await expect(findResourceByCanonicalScan<{ url: string; version: string }>(
        [root],
        canonical,
        'ValueSet',
        undefined,
        undefined,
        indexCache,
      )).resolves.toMatchObject({ version: '2.0.0' });
    });

    it('reuses Questionnaire declarations, rereads bodies and observes replaced indexes', async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'records-questionnaire-index-'));
      temporaryRoots.push(root);
      const dir = path.join(root, 'test.ig#1', 'package');
      await fs.mkdir(dir, { recursive: true });
      const cache = new ValueSetPackageIndexCache({ byResourceType: true });
      const url = 'https://example.org/Questionnaire/item';
      const index = path.join(dir, '.index.json');
      const body = (name: string, title: string) => fs.writeFile(path.join(dir, name),
        JSON.stringify({ resourceType: 'Questionnaire', url, title }));
      const publish = (name: string) => fs.writeFile(index, JSON.stringify({ files: [
        { filename: name, resourceType: 'Questionnaire', url },
      ] }));
      const lookup = () => findResourceByCanonicalScan([root], url, 'Questionnaire', '4', undefined, cache);
      await publish('one.json');
      await body('one.json', 'first');
      const reads = vi.spyOn(fs, 'readFile');
      try {
        // The alternative filename can only resolve from the index. Retry a transient read failure.
        reads.mockImplementationOnce(() => Promise.reject(new Error('interrupted')));
        await expect(lookup()).resolves.toBeNull();
        await expect(lookup()).resolves.toMatchObject({ title: 'first' });
        await body('one.json', 'edited body');
        reads.mockClear();
        await expect(lookup()).resolves.toMatchObject({ title: 'edited body' });
        expect(reads.mock.calls.some(([file]) => String(file) === index)).toBe(false);
        await body('other-name.json', 'new definition');
        await publish('other-name.json');
        await expect(lookup()).resolves.toMatchObject({ title: 'new definition' });
        expect(reads.mock.calls.some(([file]) => String(file) === index)).toBe(true);
      } finally {
        reads.mockRestore();
      }
    });

    it('resolves packages reached through a symlinked package directory', async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'records-valueset-symlink-root-'));
      temporaryRoots.push(root);
      const realStore = await fs.mkdtemp(path.join(os.tmpdir(), 'records-valueset-symlink-real-'));
      temporaryRoots.push(realStore);

      const realPackageDir = path.join(realStore, 'example.linked#1.0.0');
      const packagePath = path.join(realPackageDir, 'package');
      await fs.mkdir(packagePath, { recursive: true });

      const canonical = 'https://example.test/ValueSet/linked';
      await writePackageRevision(packagePath, canonical, 'linked', '1.0.0');
      await fs.symlink(realPackageDir, path.join(root, 'example.linked#1.0.0'), 'dir');

      await expect(findResourceInPackages<{ url: string; version: string }>(
        [root],
        canonical,
        ['ValueSet-linked.json'],
      )).resolves.toMatchObject({ version: '1.0.0' });

      await expect(findResourceByCanonicalScan<{ url: string; version: string }>(
        [root],
        canonical,
        'ValueSet',
        undefined,
        undefined,
        new ValueSetPackageIndexCache(),
      )).resolves.toMatchObject({ version: '1.0.0' });
    });

    it('ignores symlinked package entries whose target is missing', async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'records-valueset-symlink-broken-'));
      temporaryRoots.push(root);
      await fs.symlink(path.join(root, 'does-not-exist'), path.join(root, 'example.broken#1.0.0'), 'dir');

      await expect(findResourceInPackages(
        [root],
        'https://example.test/ValueSet/absent',
        ['ValueSet-absent.json'],
      )).resolves.toBeNull();
    });
  });

  describe('requested-version fallback', () => {
    const temporaryRoots: string[] = [];
    const canonical = 'http://hl7.org/fhir/ValueSet/encounter-status';

    afterEach(async () => {
      await Promise.all(temporaryRoots.splice(0).map(root =>
        fs.rm(root, { force: true, recursive: true }),
      ));
    });

    async function makeRoot(
      copies: Array<{ packageName: string; version: string }>,
      withIndex = false,
    ): Promise<string> {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'records-valueset-version-'));
      temporaryRoots.push(root);
      for (const copy of copies) {
        const packagePath = path.join(root, copy.packageName, 'package');
        await fs.mkdir(packagePath, { recursive: true });
        const filename = 'ValueSet-encounter-status.json';
        await fs.writeFile(
          path.join(packagePath, filename),
          JSON.stringify({ resourceType: 'ValueSet', url: canonical, version: copy.version }),
        );
        if (withIndex) {
          await fs.writeFile(
            path.join(packagePath, '.index.json'),
            JSON.stringify({
              files: [{ filename, resourceType: 'ValueSet', url: canonical, version: copy.version }],
            }),
          );
        }
      }
      return root;
    }

    it('findResourceInPackages returns null when only a cross-major copy exists', async () => {
      const root = await makeRoot([{ packageName: 'hl7.fhir.r4.core#4.0.1', version: '4.0.1' }]);

      await expect(findResourceInPackages(
        [root],
        canonical,
        ['ValueSet-encounter-status.json'],
        '5',
        '5.0.0',
      )).resolves.toBeNull();
    });

    it.each([false, true])('resolves wildcard versions with package index %s', async withIndex => {
      const root = await makeRoot([{ packageName: 'hl7.fhir.r5.core#5.0.0', version: '5.0.0' }], withIndex);
      await expect(findResourceInPackages([root], canonical, ['ValueSet-encounter-status.json'], '5', '*'))
        .resolves.toMatchObject({ version: '5.0.0' });
      await expect(findResourceByCanonicalScan([root], canonical, 'ValueSet', '5', '*'))
        .resolves.toMatchObject({ version: '5.0.0' });
    });

    it('findResourceByCanonicalScan returns null when only a cross-major copy exists', async () => {
      const root = await makeRoot([{ packageName: 'hl7.fhir.r4.core#4.0.1', version: '4.0.1' }]);

      await expect(findResourceByCanonicalScan(
        [root],
        canonical,
        'ValueSet',
        '5',
        '5.0.0',
      )).resolves.toBeNull();
    });

    it('findResourceByCanonicalScan via package index returns null when only a cross-major copy exists', async () => {
      const root = await makeRoot([{ packageName: 'hl7.fhir.r4.core#4.0.1', version: '4.0.1' }], true);

      await expect(findResourceByCanonicalScan(
        [root],
        canonical,
        'ValueSet',
        '5',
        '5.0.0',
      )).resolves.toBeNull();
    });

    it('still resolves the exact version when a same-canonical cross-major copy is also present', async () => {
      const root = await makeRoot([
        { packageName: 'hl7.fhir.r4.core#4.0.1', version: '4.0.1' },
        { packageName: 'hl7.fhir.r5.core#5.0.0', version: '5.0.0' },
      ]);

      await expect(findResourceInPackages<{ version?: string }>(
        [root],
        canonical,
        ['ValueSet-encounter-status.json'],
        '5',
        '5.0.0',
      )).resolves.toMatchObject({ version: '5.0.0' });
      await expect(findResourceByCanonicalScan<{ version?: string }>(
        [root],
        canonical,
        'ValueSet',
        '5',
        '5.0.0',
      )).resolves.toMatchObject({ version: '5.0.0' });
    });

    it('keeps same-major minor-version mismatches as acceptable fallbacks', async () => {
      const root = await makeRoot([{ packageName: 'hl7.fhir.r4b.core#4.3.0', version: '4.3.0' }]);

      await expect(findResourceInPackages<{ version?: string }>(
        [root],
        canonical,
        ['ValueSet-encounter-status.json'],
        '4',
        '4.0.1',
      )).resolves.toMatchObject({ version: '4.3.0' });
      await expect(findResourceByCanonicalScan<{ version?: string }>(
        [root],
        canonical,
        'ValueSet',
        '4',
        '4.0.1',
      )).resolves.toMatchObject({ version: '4.3.0' });
    });
  });

  describe('pinned versions and deterministic store order', () => {
    const temporaryRoots: string[] = [];
    const canonical = 'https://example.test/ValueSet/kontaktart';

    afterEach(async () => {
      await Promise.all(temporaryRoots.splice(0).map(root =>
        fs.rm(root, { force: true, recursive: true }),
      ));
    });

    interface StoreCopy {
      packageName: string;
      version: string;
      marker?: string;
      withIndex?: boolean;
    }

    async function makeStore(copies: StoreCopy[]): Promise<string> {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'records-valueset-store-'));
      temporaryRoots.push(root);
      for (const copy of copies) {
        const packagePath = path.join(root, copy.packageName, 'package');
        await fs.mkdir(packagePath, { recursive: true });
        const filename = 'ValueSet-kontaktart.json';
        await fs.writeFile(
          path.join(packagePath, filename),
          JSON.stringify({
            resourceType: 'ValueSet',
            url: canonical,
            version: copy.version,
            ...(copy.marker ? { name: copy.marker } : {}),
          }),
        );
        if (copy.withIndex) {
          await fs.writeFile(
            path.join(packagePath, '.index.json'),
            JSON.stringify({
              files: [{ filename, resourceType: 'ValueSet', url: canonical, version: copy.version }],
            }),
          );
        }
      }
      return root;
    }

    it('resolves a pinned version from any store even when an earlier store has a newer copy', async () => {
      const cacheStore = await makeStore([{ packageName: 'de.basisprofil#1.6.0', version: '1.6.0' }]);
      const bundledStore = await makeStore([{ packageName: 'de.basisprofil#1.5.4', version: '1.5.4' }]);

      for (const stores of [[cacheStore, bundledStore], [bundledStore, cacheStore]]) {
        await expect(findResourceInPackages<{ version?: string }>(
          stores,
          canonical,
          ['ValueSet-kontaktart.json'],
          undefined,
          '1.5.4',
        )).resolves.toMatchObject({ version: '1.5.4' });
        await expect(findResourceByCanonicalScan<{ version?: string }>(
          stores,
          canonical,
          'ValueSet',
          undefined,
          '1.5.4',
        )).resolves.toMatchObject({ version: '1.5.4' });
      }
    });

    it('resolves the same resource version from the earlier store, even against a newer package directory', async () => {
      const bundledStore = await makeStore([
        { packageName: 'example.pkg#1.0.0', version: '1.0.0', marker: 'FromBundled', withIndex: true },
      ]);
      const cacheStore = await makeStore([
        { packageName: 'example.pkg#2.0.0', version: '1.0.0', marker: 'FromCache', withIndex: true },
      ]);

      await expect(findResourceInPackages<{ name?: string }>(
        [bundledStore, cacheStore],
        canonical,
        ['ValueSet-kontaktart.json'],
      )).resolves.toMatchObject({ name: 'FromBundled' });
      await expect(findResourceByCanonicalScan<{ name?: string }>(
        [bundledStore, cacheStore],
        canonical,
        'ValueSet',
      )).resolves.toMatchObject({ name: 'FromBundled' });
    });

    it('still prefers a newer same-major resource from a later store when nothing is pinned', async () => {
      const bundledStore = await makeStore([{ packageName: 'de.basisprofil#1.5.4', version: '1.5.4' }]);
      const cacheStore = await makeStore([{ packageName: 'de.basisprofil#1.6.0', version: '1.6.0' }]);

      await expect(findResourceInPackages<{ version?: string }>(
        [bundledStore, cacheStore],
        canonical,
        ['ValueSet-kontaktart.json'],
      )).resolves.toMatchObject({ version: '1.6.0' });
    });

    it('breaks equal-version ties inside one store by package name, not readdir order', async () => {
      const store = await makeStore([
        { packageName: 'zz.example#1.0.0', version: '1.0.0', marker: 'FromZz' },
        { packageName: 'aa.example#1.0.0', version: '1.0.0', marker: 'FromAa' },
      ]);

      await expect(findResourceInPackages<{ name?: string }>(
        [store],
        canonical,
        ['ValueSet-kontaktart.json'],
      )).resolves.toMatchObject({ name: 'FromAa' });
    });

    it('keeps the cross-major guard for pinned versions despite a newer cache copy', async () => {
      const cacheStore = await makeStore([{ packageName: 'de.basisprofil#2.0.0', version: '2.0.0' }]);

      await expect(findResourceInPackages(
        [cacheStore],
        canonical,
        ['ValueSet-kontaktart.json'],
        undefined,
        '1.5.4',
      )).resolves.toBeNull();
    });
  });

  describe('terminology.hl7.org authority preference', () => {
    const temporaryRoots: string[] = [];
    const canonical = 'http://terminology.hl7.org/CodeSystem/adverse-event-seriousness';

    afterEach(async () => {
      await Promise.all(temporaryRoots.splice(0).map(root =>
        fs.rm(root, { force: true, recursive: true }),
      ));
    });

    async function makeRoot(
      copies: Array<{ packageName: string; version: string; code: string }>,
    ): Promise<string> {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'records-tho-authority-'));
      temporaryRoots.push(root);
      for (const copy of copies) {
        const packagePath = path.join(root, copy.packageName, 'package');
        await fs.mkdir(packagePath, { recursive: true });
        await fs.writeFile(
          path.join(packagePath, 'CodeSystem-adverse-event-seriousness.json'),
          JSON.stringify({
            resourceType: 'CodeSystem',
            url: canonical,
            version: copy.version,
            concept: [{ code: copy.code }],
          }),
        );
      }
      return root;
    }

    it('prefers the hl7.terminology copy over the stale core snapshot', async () => {
      // R4 core ships a frozen pre-THO copy (version 4.0.1, capitalised codes);
      // THO is the maintained home of the canonical and must win even though
      // the core package matches the preferred FHIR major and carries the
      // numerically higher resource version.
      const root = await makeRoot([
        { packageName: 'hl7.fhir.r4.core#4.0.1', version: '4.0.1', code: 'Non-serious' },
        { packageName: 'hl7.terminology.r4#6.5.0', version: '1.0.1', code: 'non-serious' },
      ]);

      await expect(findResourceInPackages(
        [root],
        canonical,
        ['CodeSystem-adverse-event-seriousness.json'],
        '4',
      )).resolves.toMatchObject({ version: '1.0.1' });
    });

    it('keeps normal ranking for canonicals outside terminology.hl7.org', async () => {
      const coreCanonical = 'http://hl7.org/fhir/CodeSystem/task-status';
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'records-tho-authority-'));
      temporaryRoots.push(root);
      for (const copy of [
        { packageName: 'hl7.fhir.r4.core#4.0.1', version: '4.0.1' },
        { packageName: 'hl7.terminology.r4#6.5.0', version: '1.0.1' },
      ]) {
        const packagePath = path.join(root, copy.packageName, 'package');
        await fs.mkdir(packagePath, { recursive: true });
        await fs.writeFile(
          path.join(packagePath, 'CodeSystem-task-status.json'),
          JSON.stringify({ resourceType: 'CodeSystem', url: coreCanonical, version: copy.version }),
        );
      }

      await expect(findResourceInPackages(
        [root],
        coreCanonical,
        ['CodeSystem-task-status.json'],
        '4',
      )).resolves.toMatchObject({ version: '4.0.1' });
    });
  });

  async function writePackageRevision(
    packagePath: string,
    canonical: string,
    suffix: string,
    version: string,
  ): Promise<void> {
    const filename = `ValueSet-${suffix}.json`;
    await fs.writeFile(
      path.join(packagePath, filename),
      JSON.stringify({ resourceType: 'ValueSet', url: canonical, version }),
    );
    await fs.writeFile(
      path.join(packagePath, '.index.json'),
      JSON.stringify({ files: [{ filename, resourceType: 'ValueSet', url: canonical, version }] }),
    );
  }
});
