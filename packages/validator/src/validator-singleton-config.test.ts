import { afterEach, describe, expect, it } from 'vitest';

import { resolveScopedProfileCacheMaxEntries } from './validator-singleton';
import { resolveMaxScopedValidatorInstances } from './validator-singleton-defaults';

const ORIGINAL_CACHE_SIZE = process.env.VALIDATION_SCOPED_PROFILE_CACHE_MAX_ENTRIES;

describe('scoped Records validator profile cache', () => {
  afterEach(() => {
    if (ORIGINAL_CACHE_SIZE === undefined) {
      delete process.env.VALIDATION_SCOPED_PROFILE_CACHE_MAX_ENTRIES;
    } else {
      process.env.VALIDATION_SCOPED_PROFILE_CACHE_MAX_ENTRIES = ORIGINAL_CACHE_SIZE;
    }
  });

  it('fits a prewarmed multi-profile run by default', () => {
    delete process.env.VALIDATION_SCOPED_PROFILE_CACHE_MAX_ENTRIES;
    expect(resolveScopedProfileCacheMaxEntries()).toBe(192);
  });

  it('accepts a bounded deployment override', () => {
    process.env.VALIDATION_SCOPED_PROFILE_CACHE_MAX_ENTRIES = '512';
    expect(resolveScopedProfileCacheMaxEntries()).toBe(512);

    process.env.VALIDATION_SCOPED_PROFILE_CACHE_MAX_ENTRIES = '999999';
    expect(resolveScopedProfileCacheMaxEntries()).toBe(4_096);
  });

  it('scales max retained scoped validator instances to the container memory budget', () => {
    expect(resolveMaxScopedValidatorInstances({})).toBe(8);
    expect(resolveMaxScopedValidatorInstances({ MEMORY_LIMIT_MB: '2048' })).toBe(2);
    expect(resolveMaxScopedValidatorInstances({ MEMORY_LIMIT_MB: '4096' })).toBe(4);
    expect(resolveMaxScopedValidatorInstances({ MEMORY_LIMIT_MB: '8192' })).toBe(8);
    expect(resolveMaxScopedValidatorInstances({ MEMORY_LIMIT_MB: '2048', VALIDATION_MAX_SCOPED_INSTANCES: '3' })).toBe(3);
    expect(resolveMaxScopedValidatorInstances({ VALIDATION_MAX_SCOPED_INSTANCES: '99' })).toBe(8);
  });
});
