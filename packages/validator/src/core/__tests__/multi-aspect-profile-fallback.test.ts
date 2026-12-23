/**
 * multi-aspect-profile-fallback.test.ts
 * -------------------------------------
 *
 * Regression test for the bug where the multi-aspect batch validator
 * early-returned with a single `profile-not-found` info issue when the
 * declared profile URL couldn't be resolved. All other aspects (structural,
 * invariant, reference, metadata, custom_rule, terminology) were skipped,
 * which meant a typo in `meta.profile` silently suppressed real validation
 * errors.
 *
 * The fix (see `loadProfileOrBase` in profile-loader-utils) falls back to
 * the resource type's base StructureDefinition and emits a warning on the
 * `profile` aspect. This matches HAPI's behaviour.
 */

import { describe, it, expect, vi } from 'vitest';
import { buildMultiAspectValidateCallback } from '../multi-aspect-validate-callback';
import type { ValidationIssue } from '@records-fhir/validation-types';

vi.mock('../profile-loader-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../profile-loader-utils')>()),
  // loadProfileOrBase: declared URL fails, base SD succeeds → usedBaseFallback=true
  loadProfileOrBase: vi.fn().mockResolvedValue({
    structureDef: { id: 'base-observation', resourceType: 'StructureDefinition' },
    declaredProfileUrl: 'http://example.org/DoesNotExist',
    usedBaseFallback: true,
  }),
  createProfileFallbackIssue: (profileUrl: string, resourceType: string): ValidationIssue => ({
    id: 'records-profile-not-resolved-stub',
    aspect: 'profile',
    severity: 'warning',
    code: 'profile-not-resolved',
    message: `Profile ${profileUrl} could not be resolved; validated against base ${resourceType} instead`,
    path: 'meta.profile',
    timestamp: new Date(),
    details: { profile: profileUrl },
  }),
  createProfileResourceTypeMismatchIssue: vi.fn(),
}));

const cardinalityError: ValidationIssue = {
  severity: 'error',
  code: 'structural-cardinality-min',
  message: 'Observation.status: minimum cardinality 1 not met',
  path: 'Observation.status',
};

function makeDeps() {
  return {
    sdLoader: {} as any,
    snapshotGenerator: {} as any,
    // The structural executor DOES find an error against the base SD —
    // exactly what should surface when we fall back.
    structuralExecutor: { validate: async () => [{ ...cardinalityError }] } as any,
    profileExecutor: { validate: async () => [] } as any,
    terminologyExecutor: { validate: async () => [] } as any,
    referenceExecutor: { validate: async () => [] } as any,
    invariantExecutor: { validate: async () => [] } as any,
    customRuleExecutor: { validate: async () => [] } as any,
    metadataExecutor: { validate: async () => [] } as any,
    bestPracticeValidator: { validate: () => [] } as any,
    terminologyResourceValidator: { validate: () => [] } as any,
    strictMode: false,
  };
}

describe('multi-aspect-validate-callback — profile fallback', () => {
  it('still runs non-profile aspects when declared profile is unresolvable', async () => {
    const callback = buildMultiAspectValidateCallback(
      makeDeps(),
      ['structural', 'profile', 'invariant', 'reference', 'metadata'],
      { validationStrictness: 'standard', aspects: {} },
    );

    const result = await callback(
      { resourceType: 'Observation' },
      'http://example.org/DoesNotExist',
      'R4',
    );

    // Structural must surface the cardinality error — without the fix this
    // aspect was never invoked and the error was swallowed.
    const structural = result.aspects.find(a => a.aspect === 'structural');
    expect(structural).toBeDefined();
    expect(structural!.issues).toHaveLength(1);
    expect(structural!.issues[0].code).toBe('structural-cardinality-min');
    expect(structural!.issues[0].profile).toBe('http://example.org/DoesNotExist');

    // Profile aspect carries the fallback warning.
    const profile = result.aspects.find(a => a.aspect === 'profile');
    expect(profile).toBeDefined();
    const fallback = profile!.issues.find(i => i.code === 'profile-not-resolved');
    expect(fallback).toBeDefined();
    expect(fallback!.severity).toBe('warning');

    // All requested aspects actually ran (were not short-circuited).
    const aspectNames = result.aspects.map(a => a.aspect).sort();
    expect(aspectNames).toEqual(['invariant', 'metadata', 'profile', 'reference', 'structural']);
  });

  it('preserves base findings but marks the projected aspect incomplete', async () => {
    const callback = buildMultiAspectValidateCallback(
      makeDeps(), ['structural'], { validationStrictness: 'standard', aspects: {} },
    );
    const result = await callback({ resourceType: 'Observation' }, 'http://example.org/DoesNotExist', 'R4');
    expect(result.isValid).toBe(false);
    expect(result.aspects).toMatchObject([{ aspect: 'structural', isValid: false,
      issues: [{ code: 'structural-cardinality-min' }] }]);
  });

  it('never reports a successful validation when only the base fallback was applied', async () => {
    const deps = makeDeps();
    deps.structuralExecutor = { validate: async () => [] } as any;
    const callback = buildMultiAspectValidateCallback(
      deps,
      ['structural', 'profile'],
      { validationStrictness: 'standard', aspects: {} },
    );

    const result = await callback(
      { resourceType: 'Observation' },
      'http://example.org/DoesNotExist',
      'R4',
    );

    expect(result.isValid).toBe(false);
    expect(result.aspects.find(aspect => aspect.aspect === 'profile')?.isValid).toBe(false);
  });

  it('applies central issue dedupe to multi-aspect results', async () => {
    const requiredElementCopy: ValidationIssue = {
      severity: 'error',
      code: 'structural-required-element-missing',
      message: 'Required element Observation.status is missing',
      path: 'Observation.status',
      details: { fieldPath: 'Observation.status' },
    };
    const deps = makeDeps();
    deps.structuralExecutor = {
      validate: async () => [
        {
          ...cardinalityError,
          details: { fieldPath: 'Observation.status' },
        },
        requiredElementCopy,
      ],
    } as any;

    const callback = buildMultiAspectValidateCallback(
      deps,
      ['structural', 'profile'],
      { validationStrictness: 'standard', aspects: {} },
    );

    const result = await callback(
      { resourceType: 'Observation' },
      'http://example.org/DoesNotExist',
      'R4',
    );

    const structural = result.aspects.find(a => a.aspect === 'structural');
    expect(structural).toBeDefined();
    expect(structural!.issues.map(issue => issue.code)).toEqual([
      'structural-cardinality-min',
    ]);
  });

  it('stamps multi-aspect issues with the requested FHIR version', async () => {
    const callback = buildMultiAspectValidateCallback(
      makeDeps(),
      ['structural', 'profile'],
      { validationStrictness: 'standard', aspects: {} },
    );

    const result = await callback(
      { resourceType: 'Observation' },
      'http://example.org/DoesNotExist',
      'R5',
    );

    const issues = result.aspects.flatMap(aspect => aspect.issues);
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.every(issue => issue.schemaVersion === 'R5')).toBe(true);
  });
});
