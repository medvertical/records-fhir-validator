import { describe, expect, it, vi } from 'vitest';
import { assessStoredExpansion, expandFiniteValueSet } from '../finite-valueset-expansion.js';
import { qualifiedExpansionMembership } from '../qualified-expansion-membership.js';
import { resolveUnversionedLocalFilteredBinding } from '../valueset-filtered-local-binding.js';
import { resolveVersionedLocalBinding } from '../valueset-versioned-local-binding.js';
import type { CodeSystem, ValueSet, ValueSetComposeInclude } from '../valueset-types.js';

const system = 'https://example.test/compositional-codes';
const version = '2026';
const codeSystem: CodeSystem = { resourceType: 'CodeSystem', url: system, version, compositional: true,
  content: 'complete', caseSensitive: true, count: 2, property: [{ code: 'kind', type: 'string' }],
  concept: [{ code: 'named', property: [{ code: 'kind', valueString: 'selected' }] }, { code: 'unclassified' }] };
function fixture(entry: ValueSetComposeInclude = { system, version }) {
  const definition: ValueSet = { resourceType: 'ValueSet', url: 'https://example.test/compositional-set', status: 'active',
    compose: { include: [entry] }, expansion: { total: 1, contains: [{ system, version, code: 'named' }] } };
  const resolver = { codeSystem: vi.fn(async () => codeSystem as CodeSystem | null),
    valueSet: vi.fn(async () => definition as ValueSet | null) };
  return { definition, resolver };
}

describe('expansion authority from the selected CodeSystem grammar', () => {
  it.each<ValueSetComposeInclude>([
    { system, version },
    { system: `${system}|${version}` },
    { system, version, filter: [{ property: 'kind', op: '=', value: 'selected' }] },
  ])('does not mistake named expansion totals for semantic closure %#', async entry => {
    const { definition, resolver } = fixture(entry);
    expect(assessStoredExpansion(definition, undefined, [codeSystem]))
      .toMatchObject({ coverage: 'partial', reasons: ['codesystem-grammar-not-enumerable'] });
    expect(await expandFiniteValueSet(definition, resolver))
      .toMatchObject({ coverage: 'partial', reasons: ['codesystem-grammar-not-enumerable'] });
    expect(resolver.codeSystem).toHaveBeenCalledWith(system, version);
    expect(qualifiedExpansionMembership(definition, codeSystem, 'named+unclassified', version)).toBeNull();
  });

  it('preserves explicit finite lists and exact edition requirements', async () => {
    const { definition, resolver } = fixture({ system, version, concept: [{ code: 'named' }] });
    expect(await expandFiniteValueSet(definition, resolver)).toMatchObject({ coverage: 'complete' });
    expect(qualifiedExpansionMembership(definition, codeSystem, 'named', version)).toBe(true);
    expect(qualifiedExpansionMembership(definition, codeSystem, 'unclassified', version)).toBe(false);
    expect(qualifiedExpansionMembership(definition, codeSystem, 'named', '2025')).toBeNull();
  });

  it('does not borrow compositional metadata from a different system or edition', async () => {
    const { definition, resolver } = fixture();
    for (const unrelated of [{ ...codeSystem, version: '2025' }, { ...codeSystem, url: 'https://example.test/other' }]) {
      resolver.codeSystem.mockResolvedValue(unrelated);
      expect(assessStoredExpansion(definition, undefined, [unrelated])?.coverage).toBe('complete');
      expect((await expandFiniteValueSet(definition, resolver)).coverage).toBe('complete');
    }
  });

  it.each([true, false])('uses the expansion edition instead of a different default, compositional=%s', async compositional => {
    const { definition, resolver } = fixture({ system });
    resolver.codeSystem.mockImplementation(async (_system?: string, edition?: string) => ({ ...codeSystem,
      compositional: edition === version ? compositional : !compositional, version: edition ?? '2027' }));
    expect((await expandFiniteValueSet(definition, resolver)).coverage).toBe(compositional ? 'partial' : 'complete');
    expect(resolver.codeSystem).toHaveBeenCalledWith(system, version);
    expect(resolver.codeSystem).not.toHaveBeenCalledWith(system, undefined);
  });

  it('uses the declared edition even when a named expansion is empty', async () => {
    const { definition, resolver } = fixture({ system });
    definition.expansion = { total: 0, contains: [], parameter: [{ name: 'system-version', valueUri: `${system}|${version}` }] };
    resolver.codeSystem.mockImplementation(async (_system?: string, edition?: string) => ({ ...codeSystem,
      compositional: edition === version, version: edition ?? '2027' }));
    expect(await expandFiniteValueSet(definition, resolver))
      .toMatchObject({ coverage: 'partial', reasons: ['codesystem-grammar-not-enumerable'] });
    expect(resolver.codeSystem).toHaveBeenCalledWith(system, version);
  });

  it('retains expansion editions through unpinned nested definitions', async () => {
    const { definition, resolver } = fixture({ system });
    const outer: ValueSet = { ...definition, url: 'https://example.test/outer',
      compose: { include: [{ valueSet: [definition.url] }] } };
    resolver.codeSystem.mockImplementation(async (_system?: string, edition?: string) => ({ ...codeSystem,
      compositional: edition === version, version: edition ?? '2027' }));
    expect((await expandFiniteValueSet(outer, resolver)).coverage).toBe('partial');
    expect(resolver.codeSystem).toHaveBeenCalledWith(system, version);
  });

  it.each(['include', 'exclude'] as const)('follows nested %s definitions before trusting an outer stored expansion', async side => {
    const { definition, resolver } = fixture();
    const outer: ValueSet = { ...definition, url: 'https://example.test/outer',
      compose: { include: [{ system, version, concept: [{ code: 'named' }] }], [side]: [{ valueSet: [definition.url] }] } };
    expect(await expandFiniteValueSet(outer, resolver))
      .toMatchObject({ coverage: 'partial', reasons: ['codesystem-grammar-not-enumerable'] });
    expect(qualifiedExpansionMembership(outer, codeSystem, 'named+unclassified', version)).toBeNull();
  });

  it('does not restore an invalid verdict through an outer expansion after a nested filter is unknown', async () => {
    const { definition } = fixture({ system, filter: [{ property: 'kind', op: '=', value: 'selected' }] });
    const outer: ValueSet = { ...definition, url: 'https://example.test/outer',
      compose: { include: [{ valueSet: [definition.url] }] } };
    const loader = { loadCodeSystem: vi.fn(async () => codeSystem),
      loadValueSetResource: vi.fn(async (url: string) => url === outer.url ? outer : definition) };
    expect(await resolveVersionedLocalBinding(loader, 'unclassified', system, version, outer.url, 'R4')).toBe('unverified');
    expect(await resolveVersionedLocalBinding(loader, 'named', system, version, outer.url, 'R4')).toBe('valid');
  });

  it('bounds a stored expansion whose composition cycles', async () => {
    const { definition, resolver } = fixture();
    definition.compose = { include: [{ valueSet: [definition.url] }] };
    expect(await expandFiniteValueSet(definition, resolver))
      .toMatchObject({ coverage: 'partial', reasons: ['composition-cycle-or-depth'] });
  });

  it.each([version, undefined])('keeps unresolved filters unknown while retaining positive facts, edition %s', async edition => {
    const { definition } = fixture({ system, filter: [{ property: 'kind', op: '=', value: 'selected' }] });
    const loader = { loadValueSetResource: vi.fn(async () => definition), loadCodeSystem: vi.fn(async () => codeSystem),
      loadCodeSystemForValueSet: vi.fn(async () => codeSystem) };
    const resolve = async (code: string) => edition
      ? resolveVersionedLocalBinding(loader, code, system, edition, definition.url, 'R4')
      : resolveUnversionedLocalFilteredBinding(loader, code, system, definition.url, 'R4');
    const known = await resolve('named');
    expect(typeof known === 'string' ? known : known.kind === 'evaluated' && known.outcome).toBe('valid');
    const unknown = await resolve('unclassified');
    expect(typeof unknown === 'string' ? unknown : unknown.kind === 'evaluated' && unknown.outcome).toBe('unverified');
  });
});
