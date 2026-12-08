import type { TerminologyHttpResponse as AxiosResponse } from '../terminology-http-transport.js';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setTerminologyHttpTransport } from '../terminology-http-transport.js';
import {
  isRejectedCodeSystemDisplayResult,
  isVerifiedCodeSystemResult,
  rejectedCodeSystemDisplayResult,
  verifiedCodeSystemResult,
} from '../code-system-validation-evidence.js';
import type { CodeSystemValidationResult } from '../terminology-api-types.js';
import { TerminologyOperationCache } from '../terminology-operation-cache.js';
import {
  clearPersistentTerminologyOperationCache,
  configurePersistentTerminologyOperationCache,
  flushPersistentTerminologyOperationCache,
  resetPersistentTerminologyOperationCacheConfigurationForTesting,
} from '../terminology-operation-cache-store.js';
import { TerminologySourceContexts } from '../terminology-source-context.js';
import { TxKnowledgeLookupClient } from '../terminology-knowledge/tx-knowledge-lookup.js';
import type { TerminologyResolutionConfig } from '../valueset-types.js';

describe('terminology-operation-cache-store persistence', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    setTerminologyHttpTransport(null);
    await flushPersistentTerminologyOperationCache();
    resetPersistentTerminologyOperationCacheConfigurationForTesting();
    await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });

  async function makeCacheFile(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), 'tx-op-cache-'));
    dirs.push(dir);
    const cacheFile = path.join(dir, 'tx-cache.json');
    configurePersistentTerminologyOperationCache(cacheFile);
    return cacheFile;
  }

  it('persists validateCode, codeSystemValidateCode, subsumes, and valueSetNotResolvable across instances and skips transient failures', async () => {
    const cacheFile = await makeCacheFile();

    const first = new TerminologyOperationCache();
    first.storeValidateCode('vs-ok', { accepted: true, outcome: 'valid', serverUrl: 'https://tx.test' });
    first.storeValidateCode('vs-transient', { accepted: false, outcome: 'unverified', reason: 'server-failure' });
    const verifiedCs: CodeSystemValidationResult = verifiedCodeSystemResult({ valid: true });
    const rejectedDisplayCs: CodeSystemValidationResult = rejectedCodeSystemDisplayResult(
      verifiedCodeSystemResult({ valid: false, reason: 'display-mismatch' }),
    );
    const unverifiedCs: CodeSystemValidationResult = { valid: true, reason: 'no-server' };
    first.storeCodeSystemValidateCode('cs-ok', verifiedCs);
    first.storeCodeSystemValidateCode('cs-rejected-display', rejectedDisplayCs);
    first.storeCodeSystemValidateCode('cs-unverified', unverifiedCs);
    first.storeCodeSystemValidateCode('cs-fail', { valid: false, reason: 'server-failure' });
    first.storeSubsumes('sub-ok', 'subsumes');
    first.storeValueSetNotResolvable('vs-missing');

    await flushPersistentTerminologyOperationCache();
    resetPersistentTerminologyOperationCacheConfigurationForTesting();
    configurePersistentTerminologyOperationCache(cacheFile);

    const second = new TerminologyOperationCache();
    expect(second.getValidateCode('vs-ok')).toEqual({ accepted: true, outcome: 'valid', serverUrl: 'https://tx.test' });
    expect(second.getValidateCode('vs-transient')).toBeUndefined();
    const loadedCs = second.getCodeSystemValidateCode('cs-ok');
    expect(loadedCs).toEqual({ valid: true });
    expect(isVerifiedCodeSystemResult(loadedCs!)).toBe(true);
    expect(isRejectedCodeSystemDisplayResult(loadedCs!)).toBe(false);
    const loadedRejected = second.getCodeSystemValidateCode('cs-rejected-display');
    expect(loadedRejected).toEqual({ valid: false, reason: 'display-mismatch' });
    expect(isVerifiedCodeSystemResult(loadedRejected!)).toBe(true);
    expect(isRejectedCodeSystemDisplayResult(loadedRejected!)).toBe(true);
    const loadedUnverified = second.getCodeSystemValidateCode('cs-unverified');
    expect(loadedUnverified).toEqual({ valid: true, reason: 'no-server' });
    expect(isVerifiedCodeSystemResult(loadedUnverified!)).toBe(false);
    expect(second.getCodeSystemValidateCode('cs-fail')).toBeUndefined();
    expect(second.getSubsumes('sub-ok')).toBe('subsumes');
    expect(second.getValueSetNotResolvable('vs-missing')).toBe(true);
  });

  it('hashes operation keys and keeps response text in memory', async () => {
    const cacheFile = await makeCacheFile();
    const first = new TerminologyOperationCache();
    const textResult = { valid: false, display: 'synthetic-response-display', message: 'synthetic-diagnostic' };
    first.storeCodeSystemValidateCode('input-with-display', textResult);
    first.storeCodeSystemValidateCode('synthetic-input-text', { valid: true });
    await flushPersistentTerminologyOperationCache();
    const persisted = await readFile(cacheFile, 'utf8');

    expect(first.getCodeSystemValidateCode('input-with-display')).toEqual(textResult);
    expect(persisted).not.toMatch(/synthetic-|input-with-display/);
    expect(new TerminologyOperationCache().getCodeSystemValidateCode('input-with-display')).toBeUndefined();
    expect(new TerminologyOperationCache().getCodeSystemValidateCode('synthetic-input-text')).toEqual({ valid: true });
  });

  it('replaces the old cache format on configuration without reusing its entries', async () => {
    const cacheFile = await makeCacheFile();
    resetPersistentTerminologyOperationCacheConfigurationForTesting();
    await writeFile(cacheFile, JSON.stringify({
      version: 2,
      entries: { codeSystemValidateCode: [['legacy-cache-key', Date.now(), { value: { valid: true } }]] },
    }));

    configurePersistentTerminologyOperationCache(cacheFile);
    await flushPersistentTerminologyOperationCache();
    expect(await readFile(cacheFile, 'utf8')).not.toContain('legacy-cache-key');
  });

  it('expires valueSetNotResolvable at 15m while keeping validateCode for 24h', async () => {
    const cacheFile = await makeCacheFile();
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    const first = new TerminologyOperationCache();
    first.storeValidateCode('vs-ok', { accepted: true, outcome: 'valid' });
    first.storeValidateCode('vs-missing-code', { accepted: true, outcome: 'unverified', reason: 'value-set-not-found' });
    first.storeValueSetNotResolvable('vs-missing');
    await flushPersistentTerminologyOperationCache();

    now += 14 * 60 * 1000;
    const warmed = new TerminologyOperationCache();
    expect(warmed.getValueSetNotResolvable('vs-missing')).toBe(true);

    // Advance 16 minutes: valueSetNotResolvable expires (15m TTL), validateCode stays (24h TTL).
    now += 2 * 60 * 1000;
    expect(warmed.getValueSetNotResolvable('vs-missing')).toBeUndefined();
    resetPersistentTerminologyOperationCacheConfigurationForTesting();
    configurePersistentTerminologyOperationCache(cacheFile);

    const second = new TerminologyOperationCache();
    expect(second.getValueSetNotResolvable('vs-missing')).toBeUndefined();
    expect(second.getValidateCode('vs-missing-code')).toBeUndefined();
    expect(second.getValidateCode('vs-ok')).toEqual({ accepted: true, outcome: 'valid' });

    // Advance past 24 hours total: validateCode expires too.
    now += 24 * 60 * 60 * 1000;
    resetPersistentTerminologyOperationCacheConfigurationForTesting();
    configurePersistentTerminologyOperationCache(cacheFile);
    const third = new TerminologyOperationCache();
    expect(third.getValidateCode('vs-ok')).toBeUndefined();
  });

  it('keeps concurrent lookup requests distinct by authentication scope and FHIR release', async () => {
    await makeCacheFile();
    const get = vi.fn(async () => ({
      data: { resourceType: 'Parameters', parameter: [{ name: 'display', valueString: 'Synthetic concept' }] },
    }));
    setTerminologyHttpTransport({
      get: async <T>() => await get() as AxiosResponse<T>,
      post: async () => { throw new Error('Unexpected POST'); },
    });

    const lookup = new TxKnowledgeLookupClient();
    const config: TerminologyResolutionConfig = { strategy: 'server-first', serverUrl: 'https://tx.test' };
    const first: TerminologyResolutionConfig = { ...config, auth: { type: 'bearer', token: 'test-scope-a' } };
    const second: TerminologyResolutionConfig = { ...config, auth: { type: 'bearer', token: 'test-scope-b' } };
    await Promise.all([
      lookup.lookupLoinc('8867-4', first, 'R4'),
      lookup.lookupLoinc('8867-4', second, 'R4'),
      lookup.lookupLoinc('8867-4', first, 'R5'),
      lookup.lookupLoinc('8867-4', first, 'R4'),
    ]);
    expect(get).toHaveBeenCalledTimes(3);
    expect(await lookup.lookupLoinc('8867-4', second, 'R4')).toMatchObject({ display: 'Synthetic concept' });
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('bypasses persisted cache completely when terminologySnapshotSha256 is active and supports org-scoped invalidation', async () => {
    const cacheFile = await makeCacheFile();
    const contexts = new TerminologySourceContexts();
    const first = new TerminologyOperationCache();
    first.bindSourceContexts(contexts);

    contexts.runWith({ organizationId: 2, serverId: 10, fhirVersion: 'R4' }, () => {
      first.storeValidateCode('k1', { accepted: true, outcome: 'valid' });
    });
    contexts.runWith({ organizationId: 3, serverId: 10, fhirVersion: 'R4' }, () => {
      first.storeValidateCode('k1', { accepted: false, outcome: 'invalid' });
    });
    contexts.runWith({ organizationId: 2, serverId: 10, fhirVersion: 'R4', terminologySnapshotSha256: 'deadbeef' }, () => {
      expect(first.getValidateCode('k1')).toBeUndefined();
      first.storeValidateCode('snap-only', { accepted: true, outcome: 'valid' });
    });

    await flushPersistentTerminologyOperationCache();
    resetPersistentTerminologyOperationCacheConfigurationForTesting();
    configurePersistentTerminologyOperationCache(cacheFile);

    const secondContexts = new TerminologySourceContexts();
    const second = new TerminologyOperationCache();
    second.bindSourceContexts(secondContexts);

    secondContexts.runWith({ organizationId: 2, serverId: 10, fhirVersion: 'R4', terminologySnapshotSha256: 'deadbeef' }, () => {
      expect(second.getValidateCode('k1')).toBeUndefined();
      expect(second.getValidateCode('snap-only')).toBeUndefined();
    });

    await clearPersistentTerminologyOperationCache('[2,');
    await flushPersistentTerminologyOperationCache();

    secondContexts.runWith({ organizationId: 2, serverId: 10, fhirVersion: 'R4' }, () => {
      expect(second.getValidateCode('k1')).toBeUndefined();
    });
    secondContexts.runWith({ organizationId: 3, serverId: 10, fhirVersion: 'R4' }, () => {
      expect(second.getValidateCode('k1')).toEqual({ accepted: false, outcome: 'invalid' });
    });
  });

  it('persists TxKnowledgeLookupClient LOINC, SNOMED, and lateralizable hits across instances without persisting null misses', async () => {
    const cacheFile = await makeCacheFile();
    const config: TerminologyResolutionConfig = {
      strategy: 'server-first',
      serverUrl: 'https://tx.knowledge.test/r4',
    };

    let httpCalls = 0;
    let failNullLookup = false;
    setTerminologyHttpTransport({
      async get<T = unknown>(url: string): Promise<AxiosResponse<T>> {
        httpCalls++;
        if (failNullLookup) throw new Error('network error');
        const parsedUrl = new URL(url);
        const code = parsedUrl.searchParams.get('code') ?? '';
        const isLat = parsedUrl.pathname.endsWith('/ValueSet/$validate-code');
        const data = isLat
          ? { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: true }] }
          : { resourceType: 'Parameters', parameter: [{ name: 'display', valueString: `Display ${code}` }] };
        return { data: data as T } as AxiosResponse<T>;
      },
      async post<T = unknown>(): Promise<AxiosResponse<T>> {
        throw new Error('unexpected POST');
      },
    });

    const first = new TxKnowledgeLookupClient();
    expect(await first.lookupLoinc('8867-4', config, 'R4')).toMatchObject({ code: '8867-4', display: 'Display 8867-4' });
    expect(await first.lookupSnomed('55822004', config, 'R4')).toMatchObject({ code: '55822004', display: 'Display 55822004' });
    expect(await first.isSnomedLateralizable('55822004', config, 'R4')).toBe(true);

    failNullLookup = true;
    expect(await first.lookupLoinc('9999-9', config, 'R4')).toBeNull();
    expect(httpCalls).toBe(4);

    await flushPersistentTerminologyOperationCache();
    resetPersistentTerminologyOperationCacheConfigurationForTesting();
    configurePersistentTerminologyOperationCache(cacheFile);

    failNullLookup = false;
    const second = new TxKnowledgeLookupClient();
    expect(await second.lookupLoinc('8867-4', config, 'R4')).toMatchObject({ code: '8867-4', display: 'Display 8867-4' });
    expect(await second.lookupSnomed('55822004', config, 'R4')).toMatchObject({ code: '55822004', display: 'Display 55822004' });
    expect(await second.isSnomedLateralizable('55822004', config, 'R4')).toBe(true);
    expect(httpCalls).toBe(4);

    // The transient null miss was not persisted, so second client retries HTTP.
    expect(await second.lookupLoinc('9999-9', config, 'R4')).toMatchObject({ code: '9999-9', display: 'Display 9999-9' });
    expect(httpCalls).toBe(5);
  });
});
