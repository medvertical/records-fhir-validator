import { logger } from '../logger.js';
import { extractReferencesFromBundle, extractReferencesFromResource } from './bundle-reference-finder.js';
import { ReferenceCircuitBreaker } from './reference-circuit-breaker.js';
import { createReferenceHttpClient, executeReferenceProbe, normalizeReferenceMaxConcurrent, parseReference, ReferenceCheckCache, resolveBatchCheckConfig, type BatchCheckConfig, type BatchCheckResult, type ParsedReferenceCheck, type ReferenceExistenceCheck, type ReferenceHttpClient, type ResolvedBatchCheckConfig } from './reference-type-extractor.js';

export type { BatchCheckConfig } from './reference-type-extractor.js';
export type { BatchCheckResult, ReferenceExistenceCheck } from './reference-type-extractor.js';

export class BatchedReferenceChecker {
  private cache = new ReferenceCheckCache();
  private httpClient: ReferenceHttpClient;
  private config: ResolvedBatchCheckConfig;
  private pendingChecks: Map<string, Promise<ReferenceExistenceCheck>> = new Map();

  private circuitBreaker = new ReferenceCircuitBreaker();

  constructor(config?: Partial<BatchCheckConfig>) {
    this.config = resolveBatchCheckConfig(config);

    logger.info('[BatchedReferenceChecker] Task 10.9: Initialized with optimized config:', {
      maxConcurrent: this.config.maxConcurrent,
      timeoutMs: this.config.timeoutMs,
      cacheTtlMs: `${this.config.cacheTtlMs / 1000 / 60}min`,
    });

    this.httpClient = createReferenceHttpClient(this.config);
  }

  async checkBatch(
    references: string[],
    config?: Partial<BatchCheckConfig>
  ): Promise<BatchCheckResult> {
    const fullConfig = resolveBatchCheckConfig({ ...this.config, ...config });
    const startTime = Date.now();

    logger.info(`[BatchedReferenceChecker] Checking ${references.length} references (max concurrent: ${fullConfig.maxConcurrent})`);

    const parsedRefs = parseReferenceBatch(references);

    const uncachedRefs: ParsedReferenceCheck[] = [];
    const results: ReferenceExistenceCheck[] = [];
    let cacheHits = 0;

    const httpClient = config && (
      config.headers !== undefined
      || config.timeoutMs !== undefined
      || config.followRedirects !== undefined
    ) ? createReferenceHttpClient(fullConfig) : this.httpClient;

    for (const ref of parsedRefs) {
      const cacheKey = referenceCacheKey(ref.reference, fullConfig.baseUrl);
      if (fullConfig.enableCache) {
        const cached = this.cache.get(cacheKey, fullConfig.cacheTtlMs);
        if (cached) {
          results.push({
            reference: ref.reference,
            parseResult: ref.parseResult,
            exists: cached.exists,
            statusCode: cached.statusCode,
            fromCache: true,
            responseTimeMs: 0,
          });
          cacheHits++;
          continue;
        }
      }
      uncachedRefs.push(ref);
    }

    logger.info(`[BatchedReferenceChecker] ${cacheHits} cache hits, ${uncachedRefs.length} uncached`);

    const uncachedResults = await this.checkReferencesInParallel(
      uncachedRefs,
      fullConfig,
      httpClient,
    );

    results.push(...uncachedResults);

    const summary = summarizeReferenceBatch(results, cacheHits, startTime);

    logger.info(
      `[BatchedReferenceChecker] Complete: ${summary.existCount} exist, ${summary.notExistCount} not found, ` +
      `${summary.failedCount} failed, ${summary.cacheHitCount} cached (${summary.totalTimeMs}ms)`
    );

    return {
      results,
      ...summary,
    };
  }

  private async checkReferencesInParallel(
    refs: ParsedReferenceCheck[],
    config: ResolvedBatchCheckConfig,
    httpClient: ReferenceHttpClient,
  ): Promise<ReferenceExistenceCheck[]> {
    const results: ReferenceExistenceCheck[] = [];
    const maxConcurrent = normalizeReferenceMaxConcurrent(config.maxConcurrent, 10);

    for (let i = 0; i < refs.length; i += maxConcurrent) {
      const chunk = refs.slice(i, i + maxConcurrent);

      const chunkResults = await Promise.all(
        chunk.map(ref => this.checkWithDeduplication(ref.reference, ref.parseResult, config, httpClient))
      );
      results.push(...chunkResults);
    }

    return results;
  }

  private async checkWithDeduplication(
    reference: string,
    parseResult: ParsedReferenceCheck['parseResult'],
    config: ResolvedBatchCheckConfig,
    httpClient: ReferenceHttpClient,
  ): Promise<ReferenceExistenceCheck> {
    const cacheKey = referenceCacheKey(reference, config.baseUrl);
    let pendingCheck = this.pendingChecks.get(cacheKey);

    if (!pendingCheck) {
      pendingCheck = executeReferenceProbe({
        reference,
        cacheKey,
        parseResult,
        config,
        httpClient,
        cache: this.cache,
        circuitBreaker: this.circuitBreaker,
      })
        .finally(() => {
          this.pendingChecks.delete(cacheKey);
        });

      this.pendingChecks.set(cacheKey, pendingCheck);
    } else {
      logger.debug('[BatchedReferenceChecker] Reusing in-flight reference check');
    }

    return pendingCheck;
  }

  public resetCircuits(): void {
    this.circuitBreaker.reset();
  }

  clearCache(): void {
    this.cache.clear();
    logger.info('[BatchedReferenceChecker] Cache cleared');
  }

  getCacheStats(): {
    size: number;
    entries: Array<{ reference: string; exists: boolean; age: number }>;
  } {
    return this.cache.getStats();
  }

  extractReferences(resource: unknown): string[] {
    return extractResourceReferenceBatch(resource);
  }

  async checkResourceReferences(
    resource: unknown,
    config?: Partial<BatchCheckConfig>
  ): Promise<BatchCheckResult> {
    const references = this.extractReferences(resource);
    return this.checkBatch(references, config);
  }

  async checkBundleReferences(
    bundle: unknown,
    config?: Partial<BatchCheckConfig>
  ): Promise<BatchCheckResult> {
    return this.checkBatch(extractBundleReferenceBatch(bundle), config);
  }

  async filterExistingReferences(
    references: string[],
    config?: Partial<BatchCheckConfig>
  ): Promise<string[]> {
    const result = await this.checkBatch(references, config);
    return result.results
      .filter(r => r.exists)
      .map(r => r.reference);
  }

  async filterNonExistingReferences(
    references: string[],
    config?: Partial<BatchCheckConfig>
  ): Promise<string[]> {
    const result = await this.checkBatch(references, config);
    return result.results
      .filter(r => !r.exists && !r.errorMessage)
      .map(r => r.reference);
  }

  async allReferencesExist(
    references: string[],
    config?: Partial<BatchCheckConfig>
  ): Promise<boolean> {
    const result = await this.checkBatch(references, config);
    return result.existCount === references.length && result.failedCount === 0;
  }

  getDeduplicationStats(): {
    pendingChecks: number;
    cacheSize: number;
    estimatedSavedRequests: number;
  } {
    return {
      pendingChecks: this.pendingChecks.size,
      cacheSize: this.cache.size,
      estimatedSavedRequests: this.pendingChecks.size,
    };
  }

  clearPendingChecks(): void {
    this.pendingChecks.clear();
  }

  getOptimizationConfig(): {
    maxConcurrent: number;
    timeoutMs: number;
    cacheTtlMs: number;
    keepAlive: boolean;
  } {
    return {
      maxConcurrent: this.config.maxConcurrent,
      timeoutMs: this.config.timeoutMs,
      cacheTtlMs: this.config.cacheTtlMs,
      keepAlive: true,
    };
  }

}

function referenceCacheKey(reference: string, baseUrl?: string): string {
  return baseUrl ? `${baseUrl}|${reference}` : reference;
}

export function getBatchedReferenceChecker(config?: Partial<BatchCheckConfig>): BatchedReferenceChecker {
  return new BatchedReferenceChecker(config);
}

export function resetBatchedReferenceChecker(): void {
  // Compatibility no-op: checker instances and their caches are caller-owned.
}

function parseReferenceBatch(references: string[]): ParsedReferenceCheck[] {
  return references.map(reference => ({
    reference,
    parseResult: parseReference(reference),
  }));
}

function extractResourceReferenceBatch(resource: unknown): string[] {
  return extractReferencesFromResource(resource);
}

function extractBundleReferenceBatch(bundle: unknown): string[] {
  return extractReferencesFromBundle(bundle);
}

interface ReferenceBatchSummary {
  existCount: number;
  notExistCount: number;
  failedCount: number;
  cacheHitCount: number;
  totalTimeMs: number;
  averageResponseTimeMs: number;
}

function summarizeReferenceBatch(
  results: Array<{ exists: boolean; errorMessage?: string; responseTimeMs?: number }>,
  cacheHitCount: number,
  startTimeMs: number,
): ReferenceBatchSummary {
  const totalTimeMs = Date.now() - startTimeMs;
  const existCount = results.filter(result => result.exists).length;
  const notExistCount = results.filter(result => !result.exists && !result.errorMessage).length;
  const failedCount = results.filter(result => result.errorMessage).length;
  const responseTimes = results
    .filter(result => result.responseTimeMs !== undefined && result.responseTimeMs > 0)
    .map(result => result.responseTimeMs!);
  const averageResponseTimeMs = responseTimes.length > 0
    ? responseTimes.reduce((sum, time) => sum + time, 0) / responseTimes.length
    : 0;

  return {
    existCount,
    notExistCount,
    failedCount,
    cacheHitCount,
    totalTimeMs,
    averageResponseTimeMs,
  };
}
