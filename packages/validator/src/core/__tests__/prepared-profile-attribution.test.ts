import { describe, expect, it, vi } from 'vitest';
import type { ValidationIssue } from '@records-fhir/validation-types';
import type { ElementDefinition, StructureDefinition } from '../structure-definition-types';
import { applyDeclaredProfileAttribution } from '../declared-profile-attribution';
import { prepareFileProfileDefinition, copyPreparedProfileDefinition } from '../prepared-profile-definitions';
import { bindPreparedProfileRules, compileProfileRules } from '../prepared-profile-rules';
import * as choicePaths from '../choice-type-path';

const canonical = 'https://example.test/Observation';
const issue = (path = 'Observation.valueString'): ValidationIssue => ({
  id: 'test', aspect: 'structural', severity: 'error', code: 'structural-cardinality-min',
  message: 'Missing value', path, profile: canonical,
});
const profile = (elements: ElementDefinition[]): StructureDefinition => ({
  resourceType: 'StructureDefinition', url: canonical, type: 'Observation', snapshot: { element: elements },
});
const choice = (min: number, baseMin: number): ElementDefinition => ({
  path: 'Observation.value[x]', min, base: { path: 'Observation.value[x]', min: baseMin },
});
const aspect = (definition: StructureDefinition) => applyDeclaredProfileAttribution([issue()], canonical, definition)[0].aspect;

describe('prepared declared-profile attribution', () => {
  it('uses installed minima through owned copies without rebuilding snapshot paths', () => {
    const original = profile([{ path: 'Observation' }, choice(1, 0)]);
    const plan = compileProfileRules(original);
    const owned = prepareFileProfileDefinition(original);
    bindPreparedProfileRules(owned, plan);
    const copy = copyPreparedProfileDefinition(owned);
    const normalize = vi.spyOn(choicePaths, 'normalizeChoiceTypePath');
    try {
      expect(aspect(owned)).toBe('profile');
      expect(aspect(copy)).toBe('profile');
      expect(normalize.mock.calls.map(([path]) => path)).toEqual(['Observation.valueString', 'Observation.valueString']);
    } finally { normalize.mockRestore(); }
  });

  it('preserves the first unsliced normalized choice definition, even when its minimum is not tightened', () => {
    const concrete = { ...choice(0, 0), path: 'Observation.valueString' };
    const namedSlice = { ...choice(1, 0), sliceName: 'named' };
    expect(aspect(prepareFileProfileDefinition(profile([namedSlice, concrete, choice(1, 0)])))).toBe('structural');
    expect(aspect(prepareFileProfileDefinition(profile([namedSlice, choice(1, 0), concrete])))).toBe('profile');
  });

  it('does not reuse plans for shallowly frozen host definitions with mutable inherited metadata', () => {
    const element = choice(1, 0);
    const inherited = element.base as { min: number };
    Object.freeze(element);
    const definition = profile(Object.freeze([element]) as unknown as ElementDefinition[]);
    expect(aspect(definition)).toBe('profile');
    inherited.min = 1;
    expect(aspect(definition)).toBe('structural');
  });

  it('replans changed content under the same canonical and does not retain caller-owned plan arrays', () => {
    const original = profile([choice(1, 0)]);
    const plan = compileProfileRules(original);
    const owned = prepareFileProfileDefinition(original);
    bindPreparedProfileRules(owned, plan);
    Object.assign(plan, { declaredMinimums: [] });
    expect(aspect(owned)).toBe('profile');
    expect(aspect(prepareFileProfileDefinition(profile([choice(1, 1)])))).toBe('structural');
  });
});
