import { createHash } from 'node:crypto';
import {
  isRejectedCodeSystemDisplayResult,
  isVerifiedCodeSystemResult,
  rejectedCodeSystemDisplayResult,
  verifiedCodeSystemResult,
} from './code-system-validation-evidence.js';
import { TerminologySourceContexts } from './terminology-source-context.js';
import type {
  CodeSystemValidationResult,
  RemoteValueSetValidationResult,
  SubsumptionOutcome,
} from './terminology-api-types.js';
import {
  clearPersistentTerminologyOperationCache,
  readPersistentTerminologyEntry,
  writePersistentTerminologyEntry,
} from './terminology-operation-cache-store.js';
import { TerminologyTimedLruCache } from './terminology-timed-lru-cache.js';

type CachedSubsumption = Exclude<SubsumptionOutcome, 'unknown'>;
type PersistedCodeSystemEnvelope = {
  value: CodeSystemValidationResult;
  verified?: boolean;
  rejectedDisplay?: boolean;
};

function wrapCodeSystemEntry(result: CodeSystemValidationResult): PersistedCodeSystemEnvelope {
  return {
    value: result,
    verified: isVerifiedCodeSystemResult(result),
    rejectedDisplay: isRejectedCodeSystemDisplayResult(result),
  };
}

function unwrapCodeSystemEntry(envelope: PersistedCodeSystemEnvelope | undefined): CodeSystemValidationResult | undefined {
  const value = envelope?.value;
  if (!value || typeof value.valid !== 'boolean') return undefined;
  if (envelope.verified === true) verifiedCodeSystemResult(value);
  if (envelope.rejectedDisplay === true) rejectedCodeSystemDisplayResult(value);
  return value;
}

/** Mutable remote-operation cache owned by one terminology client graph. */
export class TerminologyOperationCache {
  private sourceContexts: TerminologySourceContexts | undefined;
  bindSourceContexts(contexts: TerminologySourceContexts): void { this.sourceContexts = contexts; }
  contextKey(key: string): string { return this.key(key); }
  private key(key: string): string { return this.sourceContexts?.key(key) ?? key; }

  private persistentKey(key: string): string | null {
    const snapshot = this.sourceContexts?.current();
    const context = snapshot ? snapshot.context : this.sourceContexts?.context();
    if (context?.terminologySnapshotSha256) return null;
    return `${JSON.stringify([
      context?.organizationId ?? null,
      context?.serverId ?? null,
      context?.fhirVersion ?? null,
    ])}:${createHash('sha256').update(key).digest('hex')}`;
  }

  private readonly codeSystemValidateCode = new TerminologyTimedLruCache<CodeSystemValidationResult>();
  private readonly subsumes = new TerminologyTimedLruCache<{ outcome: CachedSubsumption; scope: string }>();
  private readonly validateCode = new TerminologyTimedLruCache<RemoteValueSetValidationResult>();
  private readonly valueSetNotResolvable = new TerminologyTimedLruCache<boolean>({ ttlMs: 15 * 60 * 1000, maxSize: 5_000 });

  getCodeSystemValidateCode(key: string): CodeSystemValidationResult | undefined {
    const scopedKey = this.key(key);
    const cached = this.codeSystemValidateCode.get(scopedKey);
    if (cached !== undefined) return cached;
    const pKey = this.persistentKey(key);
    if (!pKey) return undefined;
    const persisted = readPersistentTerminologyEntry<PersistedCodeSystemEnvelope>('codeSystemValidateCode', pKey);
    const unwrapped = unwrapCodeSystemEntry(persisted);
    if (unwrapped !== undefined) this.codeSystemValidateCode.set(scopedKey, unwrapped);
    return unwrapped;
  }

  storeCodeSystemValidateCode(key: string, result: CodeSystemValidationResult): void {
    this.codeSystemValidateCode.set(this.key(key), result);
    // Keep responses carrying input-derived diagnostics or displays in memory.
    const outcomeFields = ['valid', 'reason', 'inactive', 'incompleteCodeSystem'];
    if (result.reason === 'server-failure' || !Object.keys(result).every(field => outcomeFields.includes(field))) return;
    const pKey = this.persistentKey(key);
    if (pKey) writePersistentTerminologyEntry('codeSystemValidateCode', pKey, wrapCodeSystemEntry(result));
  }

  getSubsumes(key: string): SubsumptionOutcome | undefined {
    const scopedKey = this.key(key);
    const cached = this.subsumes.get(scopedKey)?.outcome;
    if (cached !== undefined) return cached;
    const pKey = this.persistentKey(key);
    if (!pKey) return undefined;
    const persisted = readPersistentTerminologyEntry<CachedSubsumption>('subsumes', pKey);
    if (persisted !== undefined) this.subsumes.set(scopedKey, { outcome: persisted, scope: this.key('') });
    return persisted;
  }

  storeSubsumes(key: string, result: SubsumptionOutcome): void {
    if (result !== 'unknown') {
      this.subsumes.set(this.key(key), { outcome: result, scope: this.key('') });
      const pKey = this.persistentKey(key);
      if (pKey) writePersistentTerminologyEntry('subsumes', pKey, result);
    }
  }

  findSubsumesBySuffix(suffix: string): SubsumptionOutcome | undefined {
    for (const key of this.subsumes.keys()) {
      if (!key.startsWith(this.key('')) || !key.endsWith(suffix)) continue;
      const cached = this.subsumes.get(key);
      if (cached?.scope === this.key('')) return cached.outcome;
    }
    return undefined;
  }

  getValidateCode(key: string): RemoteValueSetValidationResult | undefined {
    const scopedKey = this.key(key);
    const cached = this.validateCode.get(scopedKey);
    if (cached !== undefined) return cached;
    const pKey = this.persistentKey(key);
    if (!pKey) return undefined;
    const persisted = readPersistentTerminologyEntry<RemoteValueSetValidationResult>('validateCode', pKey);
    if (persisted !== undefined) this.validateCode.set(scopedKey, persisted);
    return persisted;
  }

  storeValidateCode(key: string, result: RemoteValueSetValidationResult | boolean): void {
    const normalized: RemoteValueSetValidationResult = typeof result === 'boolean'
      ? { accepted: result, outcome: result ? 'valid' : 'invalid' }
      : result;
    // The dedicated ValueSet-wide entry owns this negative result and its TTL.
    if (normalized.reason === 'value-set-not-found') return;
    this.validateCode.set(this.key(key), normalized);
    if (normalized.outcome === 'unverified') return;
    const pKey = this.persistentKey(key);
    if (pKey) writePersistentTerminologyEntry('validateCode', pKey, normalized);
  }

  getValueSetNotResolvable(key: string): boolean | undefined {
    const scopedKey = this.key(key);
    const cached = this.valueSetNotResolvable.get(scopedKey);
    if (cached !== undefined) return cached;
    const pKey = this.persistentKey(key);
    if (!pKey) return undefined;
    return readPersistentTerminologyEntry<boolean>('valueSetNotResolvable', pKey);
  }

  storeValueSetNotResolvable(key: string): void {
    this.valueSetNotResolvable.set(this.key(key), true);
    const pKey = this.persistentKey(key);
    if (pKey) writePersistentTerminologyEntry('valueSetNotResolvable', pKey, true);
  }

  clearCodeSystemValidateCode(): void {
    this.codeSystemValidateCode.clear();
    void clearPersistentTerminologyOperationCache(undefined, ['codeSystemValidateCode']);
  }

  clearSubsumes(): void {
    this.subsumes.clear();
    void clearPersistentTerminologyOperationCache(undefined, ['subsumes']);
  }

  clearValidateCode(): void {
    this.validateCode.clear();
    this.valueSetNotResolvable.clear();
    void clearPersistentTerminologyOperationCache(undefined, ['validateCode', 'valueSetNotResolvable']);
  }

  clear(): void {
    this.clearCodeSystemValidateCode();
    this.clearSubsumes();
    this.clearValidateCode();
  }

  getStats(): { subsumesResultCount: number; validateCodeResultCount: number } {
    return {
      subsumesResultCount: this.subsumes.size,
      validateCodeResultCount: this.validateCode.size,
    };
  }
}
