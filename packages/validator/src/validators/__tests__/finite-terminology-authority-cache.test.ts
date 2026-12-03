import { describe, expect, it } from 'vitest';
import { finiteTerminologyAuthorityFailure } from '../finite-terminology-authority';
import { isImmutableTerminologyObject, prepareDecodedCodeSystem } from '../immutable-code-system-metadata';

describe('finiteTerminologyAuthorityFailure immutable memoization', () => {
  it('freezes decoded CodeSystem and ValueSet definitions and memoizes only prepared immutable objects', () => {
    const rawValueSet = {
      resourceType: 'ValueSet',
      url: 'http://example.org/ValueSet/prepared-cache',
      version: '1.0.0',
      compose: { include: [{ system: 'http://example.org/cs', concept: [{ code: 'a' }] }] },
      expansion: {
        contains: [{ system: 'http://example.org/cs', code: 'a' }],
      },
    };
    const prepared = prepareDecodedCodeSystem(rawValueSet);
    expect(isImmutableTerminologyObject(prepared)).toBe(true);
    expect(isImmutableTerminologyObject(prepared.expansion)).toBe(true);
    expect(Object.isFrozen(prepared)).toBe(true);
    expect(Object.isFrozen(prepared.expansion)).toBe(true);
    expect(finiteTerminologyAuthorityFailure(prepared, 'ValueSet', 100)).toBeUndefined();
    expect(finiteTerminologyAuthorityFailure(prepared, 'ValueSet', 100)).toBeUndefined();
    expect(finiteTerminologyAuthorityFailure(prepared.expansion, 'expansion', 100)).toBeUndefined();
    expect(finiteTerminologyAuthorityFailure(prepared, 'ValueSet', 0)).toBe('terminology-shape-budget');

    // Mutable caller-provided objects must never be cached across mutations.
    const mutableValueSet: Record<string, unknown> = {
      resourceType: 'ValueSet',
      url: 'http://example.org/ValueSet/mutable',
      compose: { include: [{ system: 'http://example.org/cs', concept: [{ code: 'x' }] }] },
    };
    expect(isImmutableTerminologyObject(mutableValueSet)).toBe(false);
    expect(finiteTerminologyAuthorityFailure(mutableValueSet, 'ValueSet', 100)).toBeUndefined();
    (mutableValueSet.compose as Record<string, unknown>).modifierExtension = [{ url: 'http://example.org/mod' }];
    expect(finiteTerminologyAuthorityFailure(mutableValueSet, 'ValueSet', 100)).toBe('terminology-modifiers-unsupported');
  });
});
