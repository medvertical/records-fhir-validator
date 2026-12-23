import metadata from './__fixtures__/memberof-mcode-metadata.json';
import fhirpath from 'fhirpath';
import { describe, expect, it, vi } from 'vitest';
import { getFhirPathModel } from '../core/fhirpath-context';
import type { StructureDefinitionLoader } from '../core/structure-definition-loader';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { atoms, definition, membershipExpression, metadataCache, requestedVersion, sdk, valueSetUrl, versionCache, versionCanonical, versionEvidence, type AtomName, type Verdict } from './__tests__/memberof-sync-fixtures';
import { CompliesWithValidator } from './complies-with-validator';
import { ConstraintValidator } from './constraint-validator.js';
import { evaluateResolveExistsConstraint } from './constraint-violation-issue';
import { DecimalSourceUnavailableError, FhirPathDecimalInput, ProfileConformanceUnavailableError } from './fhirpath-as-operator-rewrite';
import { aggregateFunction, conformsToFunction, createBoundaryFunction, createMemberOfFunction, createSubsumesFunction, descendantsFunction, highBoundaryFunction, htmlChecksFunction, lowBoundaryFunction, resolveFunction, subsetOfFunction, supersetOfFunction } from './fhirpath-custom-functions';
import type { FHIRPathTerminologyResolver } from './fhirpath-document-functions.js';
import { evaluateAsyncFHIRPathTerminology } from './fhirpath-functions.js';
import { evaluateOptionalMemberOfUnion } from './fhirpath-memberof-precheck';
import { createConstraintEvaluationError, isUnsupportedAsyncFHIRPathError } from './sd-fhirpath-choice-utils';
import { SDFHIRPathExecutor } from './sd-fhirpath-executor.js';
import { makeSubsumesCacheKey } from './terminology-api-cache';
import { TerminologyOperationCache } from './terminology-operation-cache';
import { ValueSetCache } from './valueset-cache.js';
import type { CodeSystem, ValueSet } from './valueset-types';

describe("complies-with-profile-load-failure", () => {
  const COMPLIES_WITH_EXT = 'http://hl7.org/fhir/StructureDefinition/structuredefinition-compliesWithProfile';
  const CLAIMED = 'http://example.org/StructureDefinition/Parent';

  const derived = {
    resourceType: 'StructureDefinition',
    url: 'http://example.org/StructureDefinition/Derived',
    extension: [{ url: COMPLIES_WITH_EXT, valueCanonical: CLAIMED }],
    differential: { element: [{ path: 'Patient.name', min: 0 }] },
  };

  function validatorWith(loadReferencedProfile: () => Promise<unknown>): CompliesWithValidator {
    return new CompliesWithValidator({ loadReferencedProfile } as unknown as StructureDefinitionLoader);
  }

  describe('compliesWithProfile when the claimed profile cannot be loaded', () => {
    it('reports the load failure instead of dropping the compliance check', async () => {
      const validator = validatorWith(() => Promise.reject(new Error('store unreadable')));

      const issues = await validator.validate(derived, 'R4');

      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'profile-unreadable',
        severity: 'warning',
        details: { validationStatus: 'incomplete', reason: 'claimed-profile' },
      });
    });

    it('reports an absent claimed profile as incomplete', async () => {
      const validator = validatorWith(() => Promise.resolve(null));
      expect(await validator.validate(derived, 'R4')).toMatchObject([{
        code: 'sd-complies-with-unresolved', severity: 'error',
        details: { validationStatus: 'incomplete', complianceStatus: 'unresolved' },
      }]);
    });

    it('keeps the profile canonical out of the details as a raw value', async () => {
      const validator = validatorWith(() => Promise.reject(new Error('boom')));

      const [issue] = await validator.validate(derived, 'R4');

      expect(JSON.stringify(issue.details)).not.toContain(CLAIMED);
      expect(issue.details).toMatchObject({ profileRef: expect.any(String) });
    });

    it('does not fire for a profile that has no claim at all', async () => {
      const validator = validatorWith(() => Promise.reject(new Error('boom')));
      const noClaim = { ...derived, extension: [] };
      expect(await validator.validate(noClaim, 'R4')).toEqual([]);
    });
  });
});

describe("fhirpath-custom-functions-boundary", () => {
  const memberOfFunction = createMemberOfFunction(new ValueSetCache());

  describe('FHIRPath custom function boundaries', () => {
    it('resolves exact relative, absolute, and versioned bundle references only', () => {
      const patient12 = { resourceType: 'Patient', id: '12' };
      const resolver = resolveFunction({
        rootResource: { resourceType: 'Observation' },
        bundle: {
          entry: [{
            fullUrl: 'https://server.example/fhir/Patient/12',
            resource: patient12,
          }],
        },
      });

      expect(resolver.fn([{ reference: 'Patient/1' }])).toEqual([]);
      expect(resolver.fn([{
        reference: 'https://other.example/fhir/Patient/12/_history/2',
      }])).toEqual([patient12]);
    });

    it('leaves malformed profile and ValueSet arguments unevaluated', () => {
      expect(() => conformsToFunction.fn([
        { resourceType: 'Patient', meta: { profile: [42] } },
      ], { url: 'not-a-string' })).toThrow(ProfileConformanceUnavailableError);
      expect(memberOfFunction.fn(['DE'], { url: 'not-a-string' })).toEqual([]);
    });

    it('propagates empty conformsTo input instead of failing the constraint', () => {
      expect(conformsToFunction.fn([], 'http://example.org/StructureDefinition/x')).toEqual([]);
    });

    it('reads memberOf codes through fhirpath.js ResourceNode wrappers', () => {
      const codeNode = { data: 'DE', fhirNodeDataType: 'code' };
      expect(memberOfFunction.fn(
        [codeNode],
        'http://hl7.org/fhir/ValueSet/iso3166-1-2',
      )).toEqual([true]);
    });

    it('resolves references handed over as ResourceNode wrappers', () => {
      const patient12 = { resourceType: 'Patient', id: '12' };
      const resolver = resolveFunction({
        rootResource: { resourceType: 'Observation' },
        bundle: {
          entry: [{
            fullUrl: 'https://server.example/fhir/Patient/12',
            resource: patient12,
          }],
        },
      });

      const referenceNode = {
        data: { reference: 'Patient/12' },
        fhirNodeDataType: 'Reference',
      };
      expect(resolver.fn([referenceNode])).toEqual([patient12]);
    });

    it('walks descendants iteratively and terminates on cycles', () => {
      const root: Record<string, unknown> = {
        name: 'Patient',
        _name: { extension: [] },
      };
      root.self = root;

      const descendants = descendantsFunction.fn([root]);

      expect(descendants).toContain('Patient');
      expect(descendants).toContain(root);
      expect(descendants).not.toContain(root._name);
    });

    it('does not concatenate numeric aggregates with a malformed initial value', () => {
      expect(aggregateFunction.fn([1, 2], ['not-a-number'])).toEqual([3]);
      expect(aggregateFunction.fn([1, 2], [10])).toEqual([13]);
    });

    it('compares cyclic collections without JSON serialization failures', () => {
      const value: Record<string, unknown> = {};
      value.self = value;
      const other: Record<string, unknown> = {};
      other.self = other;

      expect(subsetOfFunction.fn([value], [value])).toEqual([true]);
      expect(subsetOfFunction.fn([value], [other])).toEqual([false]);
      expect(supersetOfFunction.fn([value], [value])).toEqual([true]);
    });

    it('evaluates htmlChecks() for narrative divs, xhtml fragments, and empty/non-string inputs', () => {
      expect(htmlChecksFunction.fn([])).toEqual([]);
      expect(htmlChecksFunction.fn([42])).toEqual([]);
      expect(htmlChecksFunction.fn(['<p>Safe fragment</p>'])).toEqual([true]);
      expect(htmlChecksFunction.fn(['<script>alert(1)</script>'])).toEqual([false]);
      expect(htmlChecksFunction.fn([
        { data: '<div xmlns="http://www.w3.org/1999/xhtml"><p>Valid</p></div>', fhirNodeDataType: 'xhtml' },
      ])).toEqual([true]);
      expect(htmlChecksFunction.fn([
        { data: '<div/>', fhirNodeDataType: 'xhtml' },
      ])).toEqual([false]);
      expect(htmlChecksFunction.fn([
        { status: 'generated', div: '<div xmlns="http://www.w3.org/1999/xhtml"><p>Valid</p></div>' },
      ])).toEqual([true]);
    });

    it('computes lowBoundary() and highBoundary() on FHIR Quantity, FP_Quantity literals, and decimals', () => {
      const table = {
        lowBoundary: createBoundaryFunction('lowBoundary', 'R5'),
        highBoundary: createBoundaryFunction('highBoundary', 'R5'),
      };
      const r5 = getFhirPathModel('R5');

      expect(lowBoundaryFunction.fn([])).toEqual([]);
      expect(highBoundaryFunction.fn([{ value: 1.5, unit: 'mg' }])).toEqual([{ value: 1.55, unit: 'mg' }]);
      expect(lowBoundaryFunction.fn([{ value: 1.5, unit: 'mg' }])).toEqual([{ value: 1.45, unit: 'mg' }]);

      expect(fhirpath.evaluate(
        {},
        "(5.0 'mg').lowBoundary() <= 5 'mg'",
        {},
        r5,
        { preciseMath: true, userInvocationTable: table },
      )).toEqual([true]);

      expect(fhirpath.evaluate(
        { low: { value: 1.5, system: 'http://unitsofmeasure.org', code: 'mg' }, high: { value: 1.3, system: 'http://unitsofmeasure.org', code: 'mg' } },
        { base: 'Range', expression: 'low.lowBoundary() <= high.highBoundary()' },
        {},
        r5,
        { preciseMath: true, userInvocationTable: table },
      )).toEqual([false]);

      expect(fhirpath.evaluate(
        { start: '2024-02', end: '2024-01' },
        { base: 'Period', expression: 'start.lowBoundary() <= end.highBoundary()' },
        {},
        r5,
        { preciseMath: true, userInvocationTable: table },
      )).toEqual([false]);
    });

    it('preserves decimal source guards in lowBoundary() and highBoundary()', () => {
      const projected = new FhirPathDecimalInput('R5', 'Range').project({
        low: { value: 1.5, system: 'http://unitsofmeasure.org', code: 'mg' },
      });
      expect(() => lowBoundaryFunction.fn([projected.low])).toThrow(DecimalSourceUnavailableError);
      expect(() => highBoundaryFunction.fn([projected.low])).toThrow(DecimalSourceUnavailableError);
    });
  });
});

describe("fhirpath-memberof-local-evidence", () => {
  const known = 'https://example.test/ValueSet/memberof-complete';
  const partial = 'https://example.test/ValueSet/memberof-partial';
  const cold = 'https://example.test/ValueSet/memberof-cold';
  const system = 'https://example.test/CodeSystem/memberof';
  const implementations = ['general', 'StructureDefinition'] as const;
  const shapes = ['simple', 'trailing', 'optional'] as const;

  function evidence() {
    const cache = new ValueSetCache();
    for (const url of [known, partial]) {
      cache.setValueSetFile(`${url}|R4`, { resourceType: 'ValueSet', url, status: 'active',
        expansion: { total: url === partial ? 2 : 1, contains: [{ system, code: 'accepted' }] } });
      cache.setExpandedCodes(url, new Set([`${system}|accepted`, 'accepted']));
    }
    cache.setValueSetFile(`${cold}|R4`, null);
    return cache;
  }

  function profile(expression: string): StructureDefinition {
    return { resourceType: 'StructureDefinition', url: 'https://example.test/Profile/memberof-evidence',
      name: 'MembershipEvidence', status: 'active', kind: 'resource', abstract: false, type: 'Observation',
      snapshot: { element: [{ id: 'Observation', path: 'Observation', constraint: [{
        key: 'membership-evidence', severity: 'error', human: 'Membership is required', expression,
      }] }] } };
  }

  function expression(shape: typeof shapes[number], url: string) {
    if (shape === 'simple') return `where(code.memberOf('${url}')).exists()`;
    if (shape === 'trailing') return `code.memberOf('${url}')`;
    return `code.empty() or (code.memberOf('${url}'))`;
  }

  function run(implementation: typeof implementations[number], cache: ValueSetCache, definition: StructureDefinition,
    coding: { system: string; code: string }, resolver?: FHIRPathTerminologyResolver) {
    const resource = { resourceType: 'Observation', code: coding };
    return implementation === 'general'
      ? new ConstraintValidator(resolver, undefined, cache).validate(resource, definition.snapshot!.element, definition.url!)
      : new SDFHIRPathExecutor(cache).execute({ resource, resourceType: 'Observation', structureDef: definition, terminologyResolver: resolver });
  }

  function resolver(outcome: 'valid' | 'invalid' | 'unverified'): FHIRPathTerminologyResolver {
    return { resolveCodeMembership: vi.fn().mockImplementation(async (code: string, codingSystem: string | undefined) =>
      code === 'accepted' && codingSystem === system ? 'valid' : outcome),
    resolveSubsumption: vi.fn().mockResolvedValue('unknown') };
  }

  describe.each(implementations)('%s local memberOf evidence', implementation => {
    it.each(shapes)('preserves accepted and wrong-system Coding identities through %s', async shape => {
      const cache = evidence();
      const definition = profile(expression(shape, known));
      await expect(run(implementation, cache, definition, { system, code: 'accepted' })).resolves.toEqual([]);
      const rejected = await run(implementation, cache, definition, { system: `${system}-other`, code: 'accepted' });
      expect(rejected).toEqual([expect.objectContaining({ severity: 'error', ruleId: 'membership-evidence' })]);
      expect(rejected[0].details?.validationComplete).not.toBe(false);
    });

    it.each(shapes)('keeps an unavailable partial-expansion miss incomplete through %s', async shape => {
      const rejected = await run(implementation, evidence(), profile(expression(shape, partial)), { system, code: 'missing' });
      expect(rejected).toEqual([expect.objectContaining({ severity: 'information', ruleId: 'membership-evidence',
        details: expect.objectContaining({ validationComplete: false }) })]);
    });

    it.each(shapes)('uses the resolver to decide a partial-expansion miss through %s', async shape => {
      for (const outcome of ['valid', 'invalid', 'unverified'] as const) {
        const scoped = resolver(outcome);
        const issues = await run(implementation, evidence(), profile(expression(shape, partial)), { system, code: 'missing' }, scoped);
        if (outcome === 'valid') expect(issues).toEqual([]);
        else if (outcome === 'invalid') expect(issues).toEqual([expect.objectContaining({ severity: 'error', ruleId: 'membership-evidence' })]);
        else expect(issues).toEqual([expect.objectContaining({ severity: 'information', details: expect.objectContaining({ validationComplete: false }) })]);
        expect(scoped.resolveCodeMembership).toHaveBeenCalledWith('missing', system, partial, 'R4');
      }
    });

    it.each(['valid', 'invalid', 'unverified'] as const)('does not decide an unknown OR branch before its %s resolver result', async outcome => {
      const scoped = resolver('invalid');
      vi.mocked(scoped.resolveCodeMembership).mockImplementation(async (_code, _system, url) => url === cold ? outcome : 'invalid');
      const definition = profile(`code.empty() or (code.memberOf('${known}') or code.memberOf('${cold}'))`);
      const issues = await run(implementation, evidence(), definition, { system, code: 'missing' }, scoped);
      if (outcome === 'valid') expect(issues).toEqual([]);
      else if (outcome === 'invalid') expect(issues).toEqual([expect.objectContaining({ severity: 'error' })]);
      else expect(issues).toEqual([expect.objectContaining({ severity: 'information', details: expect.objectContaining({ validationComplete: false }) })]);
      expect(scoped.resolveCodeMembership).toHaveBeenCalledWith('missing', system, cold, 'R4');
    });

    it.each([false, true])('keeps a partial OR alternative incomplete with resolver=%s', async configured => {
      const scoped = configured ? resolver('unverified') : undefined;
      const definition = profile(`code.empty() or (code.memberOf('${partial}') or code.memberOf('${known}'))`);
      const issues = await run(implementation, evidence(), definition, { system, code: 'missing' }, scoped);
      expect(issues).toEqual([expect.objectContaining({ severity: 'information',
        details: expect.objectContaining({ validationComplete: false }) })]);
    });

    it.each(['optional', 'trailing'] as const)('keeps cold %s membership incomplete without a resolver', async shape => {
      const constraintExpression = shape === 'trailing' ? expression(shape, cold)
        : `code.empty() or (code.memberOf('${known}') or code.memberOf('${cold}'))`;
      const issues = await run(implementation, evidence(), profile(constraintExpression), { system, code: 'missing' });
      expect(issues).toEqual([expect.objectContaining({ severity: 'information',
        details: expect.objectContaining({ validationComplete: false }) })]);
    });

    it.each([false, true])('preserves proved OR membership with resolver=%s', async configured => {
      const cache = evidence();
      cache.setValueSetFile(`${partial}|R4`, { resourceType: 'ValueSet', url: partial, status: 'active',
        expansion: { total: 2, contains: [{ system, code: 'partial-only' }] } });
      cache.setExpandedCodes(partial, new Set([`${system}|partial-only`, 'partial-only']));
      const scoped = configured ? resolver('unverified') : undefined;
      if (scoped) vi.mocked(scoped.resolveCodeMembership).mockImplementation(async (_code, _system, url) =>
        url === known ? 'valid' : 'unverified');
      const definition = profile(`code.empty() or (code.memberOf('${partial}') or code.memberOf('${known}'))`);
      await expect(run(implementation, cache, definition, { system, code: 'accepted' }, scoped)).resolves.toEqual([]);
      if (scoped) {
        expect(scoped.resolveCodeMembership).toHaveBeenCalledWith('accepted', system, partial, 'R4');
        expect(scoped.resolveCodeMembership).toHaveBeenCalledWith('accepted', system, known, 'R4');
      }
    });

    it.each([['code.exists()', true], ['code.empty()', false]] as const)(
      'evaluates non-membership constraint %s through the existing entry point', async (constraintExpression, expected) => {
        const issues = await run(implementation, evidence(), profile(constraintExpression), { system, code: 'accepted' });
        expect(issues).toEqual(expected ? [] : [expect.objectContaining({ severity: 'error', ruleId: 'membership-evidence' })]);
      });

    it('does not treat a commented memberOf as an expansion dependency', async () => {
      const constraintExpression = `code /* .memberOf('${partial}') */.memberOf('${known}')`;
      await expect(run(implementation, evidence(), profile(constraintExpression), { system, code: 'missing' }))
        .resolves.toEqual([expect.objectContaining({ severity: 'error', ruleId: 'membership-evidence' })]);
    });
  });

  describe('synchronous membership identities and OR truth table', () => {
    it('does not infer a supplied Coding system from a matching bare code', () => {
      expect(createMemberOfFunction(evidence()).fn([{ system: `${system}-other`, code: 'accepted' }], [known])).toEqual([false]);
    });
    it.each(['http://hl7.org/fhir/ValueSet/iso3166-1-2', 'http://hl7.org/fhir/ValueSet/iso3166-1-3'])('preserves Coding.system for %s', url => {
      const code = url.endsWith('-2') ? 'DE' : 'DEU';
      const fn = createMemberOfFunction(evidence()).fn;
      expect(fn([{ system: 'urn:iso:std:iso:3166', code }], [url])).toEqual([true]);
      expect(fn([{ system, code }], [url])).toEqual([false]);
    });
    it.each([['accepted', true], ['missing', null]] as const)('returns %s with a cold alternative', (code, expected) => {
      expect(evaluateOptionalMemberOfUnion(`code.empty() or (code.memberOf('${known}') or code.memberOf('${cold}'))`,
        { code: { system, code } }, evidence())).toBe(expected);
    });
  });
});

describe("fhirpath-memberof-mcode-metadata", () => {
  const definition = metadata.definition as StructureDefinition;
  const valueSet = metadata.valueSet as ValueSet;
  const codeSystem = metadata.codeSystem as CodeSystem;
  const constraint = definition.snapshot!.element[0].constraint![0];
  const system = 'http://hl7.org/fhir/us/core/CodeSystem/condition-category';

  // This preserves the original rule and terminology metadata, not a full profile verdict.
  describe('mCODE us-core-1 source metadata', () => {
    it('pins the reference source bytes and business versions', () => {
      expect(metadata.origins).toEqual({
        sd: { package: 'hl7.fhir.us.mcode#2.1.0', file: 'StructureDefinition-mcode-primary-cancer-condition.json',
          sha256: '9d894b7290a0a5474cc54594ed5cb46864693634b16f5df7b8a4939d94c302de' },
        vs: { package: 'hl7.fhir.us.core#4.0.0', file: 'ValueSet-us-core-condition-category.json',
          sha256: 'c187cb4b0e750538c9bc77d4a4596362fa4b3707af0e215d5b3c8b9e20962990' },
        cs: { package: 'hl7.terminology.r4#7.2.0', file: 'CodeSystem-condition-category.json',
          sha256: '8ec95bcebb940efc083466cdbbed153f6e50b37e1a5fb49cc41934257cbf5df5' },
      });
      expect(definition.version).toBe('2.1.0');
      expect(valueSet.version).toBe('4.0.0');
      expect(codeSystem.content).toBe('complete');
      expect(constraint.expression).toBe("where(category.memberOf('http://hl7.org/fhir/us/core/ValueSet/us-core-condition-category')).exists()");
      expect(valueSet.compose?.include).toContainEqual(expect.objectContaining({ system,
        concept: expect.arrayContaining([expect.objectContaining({ code: 'health-concern' })]) }));
    });

    describe.each(['general', 'StructureDefinition'] as const)('%s isolated constraint', implementation => {
      it.each(['valid', 'wrong-system', 'rejected'] as const)('decides %s Coding identity', async variant => {
        const cache = new ValueSetCache();
        cache.setValueSetFile(`${valueSet.url}|R4`, valueSet);
        cache.setCodeSystemFile(`${codeSystem.url}|fhir4`, codeSystem);
        const resource = { resourceType: 'Condition', category: [{ coding: [{
          system: variant === 'wrong-system' ? 'https://example.test/CodeSystem/wrong' : system,
          code: variant === 'rejected' ? 'absent' : 'health-concern',
        }] }] };
        const resolver = { resolveCodeMembership: async (code: string, codingSystem: string | undefined) =>
          code === 'health-concern' && codingSystem === system ? 'valid' as const : 'invalid' as const,
        resolveSubsumption: async () => 'unknown' as const };
        const issues = implementation === 'general'
          ? await new ConstraintValidator(resolver, undefined, cache).validate(resource, definition.snapshot!.element, definition.url!)
          : await new SDFHIRPathExecutor(cache).execute({ resource, resourceType: 'Condition', structureDef: definition, terminologyResolver: resolver });
        if (variant === 'valid') expect(issues).toEqual([]);
        else {
          expect(issues).toEqual([expect.objectContaining({ severity: constraint.severity, ruleId: constraint.key })]);
          expect(issues[0].details?.validationComplete).not.toBe(false);
        }
      });
    });
  });
});

describe("fhirpath-memberof-sync", () => {
  describe('synchronous memberOf CodeableConcept membership', () => {
    it('pins complete original CodeSystem metadata and the distinct SDK-default reference', () => {
      expect(sdk.codeSystems.usCore.origin.sha256).toBe('df226e59ef0dba28efe2a411dcc527033f400f92dc0653cc2877ef9c271c76f1');
      expect(sdk.codeSystems.administrativeGender.origin.sha256).toBe('928e86ab4bd68d6c4d2a306f97b6c28f0ac5e5d11e1c1d5e7a72b96fa5cc3b7f');
      expect(sdk.codeSystems.usCore.metadata.content).toBe('complete');
      expect(sdk.codeSystems.administrativeGender.metadata.content).toBe('complete');
      expect(sdk.oracle.membershipOnly).toBe(false);
      expect(sdk.oracle.sha256).toBe('3b1c7de6528a229942490bf7983cde1c574ba92f9a5c4d798e326f0043d7df19');
      expect(sdk.oracle.controls.map(control => control.result)).toEqual([true, false, true, true, false]);
      expect(sdk.codeSystems.administrativeGender.metadata.concept.map(concept => concept.code)).toContain('male');
      expect(sdk.codeSystems.administrativeGender.metadata.concept.map(concept => concept.code)).toContain('female');
    });

    it.each<[AtomName[], boolean]>([
      [['member'], true], [['male'], false], [['male', 'member'], true], [['member', 'male'], true],
      [['male', 'female', 'member'], true], [['member', 'female', 'male'], true], [['male', 'female'], false],
    ])('decides genuine valid Coding sequence %j', async (names, expected) => {
      const fn = createMemberOfFunction(await metadataCache()).fn;
      expect(fn([{ coding: names.map(name => atoms[name]) }], valueSetUrl)).toEqual([expected]);
    });

    it.each([
      { coding: [null, atoms.member], expected: [true] },
      { coding: [atoms.member, null], expected: [true] },
      { coding: [null, atoms.male], expected: [] },
      { coding: [atoms.male, { system: atoms.member.system }], expected: [] },
      { coding: [atoms.male, atoms.member.code], expected: [] },
      { coding: [atoms.male, { coding: [atoms.member] }], expected: [] },
      { coding: [{ data: atoms.male, fhirNodeDataType: 'Coding' }, { data: atoms.member, fhirNodeDataType: 'Coding' }], expected: [true] },
      { coding: [null], expected: [] },
      { coding: [], expected: [] },
    ])('keeps unknown Coding values distinct from known nonmembers: %j', async ({ coding, expected }) => {
      expect(createMemberOfFunction(await metadataCache()).fn([{ coding }], valueSetUrl)).toEqual(expected);
    });

    it('preserves primitive, supplied-system Coding and wrapper behavior', async () => {
      const fn = createMemberOfFunction(await metadataCache()).fn;
      expect(fn([atoms.member.code], valueSetUrl)).toEqual([true]);
      expect(fn([atoms.member], valueSetUrl)).toEqual([true]);
      expect(fn([{ system: atoms.male.system, code: atoms.member.code }], valueSetUrl)).toEqual([false]);
      expect(fn([{ data: { coding: [atoms.male, atoms.member] }, fhirNodeDataType: 'CodeableConcept' }], valueSetUrl)).toEqual([true]);
    });

    it('keeps cold Coding.version input unverified without claiming version attestation', async () => {
      expect(createMemberOfFunction(await metadataCache(false)).fn([
        { ...atoms.member, version: 'unattested-version' },
      ], valueSetUrl)).toEqual([]);
    });

    it('does not combine separate FHIRPath input nodes as a CodeableConcept', async () => {
      const fn = createMemberOfFunction(await metadataCache()).fn;
      expect(fn([], valueSetUrl)).toEqual([]);
      expect(fn([atoms.member, atoms.male], valueSetUrl)).toEqual([]);
      expect(fn([{ coding: [atoms.member] }, { coding: [atoms.male] }], valueSetUrl)).toEqual([]);
    });

    it('checks all ISO Coding candidates while retaining supplied-system identity', async () => {
      const fn = createMemberOfFunction(await metadataCache()).fn;
      const iso = { system: 'urn:iso:std:iso:3166', code: 'DE' };
      const url = 'http://hl7.org/fhir/ValueSet/iso3166-1-2';
      expect(fn([{ coding: [atoms.male, iso] }], url)).toEqual([true]);
      expect(fn([{ coding: [iso, atoms.male] }], url)).toEqual([true]);
      expect(fn([{ coding: [atoms.male, null] }], url)).toEqual([]);
      expect(fn([{ system: atoms.male.system, code: 'DE' }], url)).toEqual([false]);
    });
  });

  describe('explicit ValueSet business-version cache selection', () => {
    it.each(versionEvidence)('$name', evidence => {
      const requested = evidence.unversioned ? versionCanonical : requestedVersion;
      const expected = evidence.partial && evidence.exact === 'male' ? [false]
        : evidence.expected === 'unverified' ? [] : [evidence.expected === 'valid'];
      expect(createMemberOfFunction(versionCache(evidence)).fn([atoms.member], requested)).toEqual(expected);
    });
  });

  describe('subsumes dispatch remains independent of the memberOf refactor', () => {
    it('retains the existing first CodeableConcept pair contract without claiming full subsumes parity', () => {
      const system = 'http://snomed.info/sct';
      const cache = new TerminologyOperationCache();
      cache.storeSubsumes(makeSubsumesCacheKey('https://tx.example', system, 'first', 'target'), 'not-subsumed');
      cache.storeSubsumes(makeSubsumesCacheKey('https://tx.example', system, 'second', 'target'), 'subsumes');
      expect(createSubsumesFunction(cache).fn([{ coding: [
        { system, code: 'first' }, { system, code: 'second' },
      ] }], [{ system, code: 'target' }])).toEqual([false]);
    });
  });
});

describe("fhirpath-memberof-sync-pipeline", () => {
  const implementations = ['general', 'SD'] as const;
  const shapes = ['trailing', 'optional'] as const;

  function expectedIssues(verdict: Verdict) {
    if (verdict === 'valid') return [];
    return [expect.objectContaining(verdict === 'invalid'
      ? { severity: 'warning', ruleId: 'us-core-1' }
      : { severity: 'information', ruleId: 'us-core-1', details: expect.objectContaining({ validationComplete: false }) })];
  }

  function resolver(outcome: Verdict): FHIRPathTerminologyResolver {
    return { resolveCodeMembership: vi.fn().mockResolvedValue(outcome), resolveSubsumption: vi.fn().mockResolvedValue('unknown') };
  }

  function run(implementation: typeof implementations[number], shape: typeof shapes[number], cache: ValueSetCache,
    coding: unknown[], requested: string, scoped?: FHIRPathTerminologyResolver) {
    const resource = { resourceType: 'Condition', category: [{ coding }] };
    const profile = definition(membershipExpression(shape, requested));
    return implementation === 'general'
      ? new ConstraintValidator(scoped, undefined, cache).validate(resource, profile.snapshot!.element, profile.url!)
      : new SDFHIRPathExecutor(cache).execute({ resource, resourceType: 'Condition', structureDef: profile, terminologyResolver: scoped });
  }

  describe.each(implementations)('%s synchronous memberOf pipeline', implementation => {
    describe.each(shapes)('%s constraint', shape => {
      it.each<[AtomName[], Verdict]>([
        [['member'], 'valid'], [['male'], 'invalid'], [['male', 'member'], 'valid'], [['member', 'male'], 'valid'],
        [['male', 'female', 'member'], 'valid'], [['member', 'female', 'male'], 'valid'], [['male', 'female'], 'invalid'],
      ])('uses original valid Coding sequence %j', async (names, expected) => {
        for (const configured of [false, true]) {
          const scoped = configured ? resolver('invalid') : undefined;
          if (scoped) vi.mocked(scoped.resolveCodeMembership).mockImplementation(async (code, system, url) =>
            code === atoms.member.code && system === atoms.member.system && url === valueSetUrl ? 'valid' : 'invalid');
          await expect(run(implementation, shape, await metadataCache(), names.map(name => atoms[name]), valueSetUrl, scoped))
            .resolves.toEqual(expectedIssues(expected));
        }
      });

      it('does not reject unknown Coding values without an authoritative resolver', async () => {
        await expect(run(implementation, shape, await metadataCache(), [atoms.male, null], valueSetUrl))
          .resolves.toEqual(expectedIssues('unverified'));
      });

      it.each(versionEvidence)('uses $name', async evidence => {
        const requested = evidence.unversioned ? versionCanonical : requestedVersion;
        for (const configured of [false, true]) {
          const scoped = configured ? resolver(evidence.expected) : undefined;
          await expect(run(implementation, shape, versionCache(evidence), [atoms.member], requested, scoped))
            .resolves.toEqual(expectedIssues(evidence.expected));
          if (scoped && evidence.expected === 'unverified') {
            expect(scoped.resolveCodeMembership).toHaveBeenCalledWith(atoms.member.code, atoms.member.system, requested, 'R4');
          }
        }
      });

      it.each(['valid', 'invalid', 'unverified'] as const)('defers missing exact version to its %s resolver result', async outcome => {
        const scoped = resolver(outcome);
        const cache = versionCache({ name: 'missing exact', base: 'member', expected: 'unverified' });
        await expect(run(implementation, shape, cache, [atoms.member], requestedVersion, scoped)).resolves.toEqual(expectedIssues(outcome));
        expect(scoped.resolveCodeMembership).toHaveBeenCalledWith(atoms.member.code, atoms.member.system, requestedVersion, 'R4');
      });
    });
  });
});

describe("fhirpath-memberof-sync-safety", () => {
  type AccessorField = 'code' | 'system' | 'data';
  const accessorFields: AccessorField[] = ['code', 'system', 'data'];
  const malformedSystems: unknown[] = [42, null, {}, undefined, ''];

  function accessorCoding(field: AccessorField, reads: { count: number }, throws = true): unknown {
    const coding = field === 'data' ? { fhirNodeDataType: 'Coding' } : { ...atoms.member };
    return Object.defineProperty(coding, field, { enumerable: true, get() {
      reads.count++;
      if (throws) throw new Error('memberOf control getter must not execute');
      return field === 'code' ? atoms.member.code : field === 'system' ? atoms.member.system : atoms.member;
    } });
  }

  async function evaluate(implementation: 'general' | 'SD', shape: 'trailing' | 'optional', coding: unknown[]) {
    const cache = await metadataCache();
    const profile = definition(membershipExpression(shape, valueSetUrl));
    const resource = { resourceType: 'Condition', category: [{ coding }] };
    return implementation === 'general'
      ? new ConstraintValidator(undefined, undefined, cache).validate(resource, profile.snapshot!.element, profile.url!)
      : new SDFHIRPathExecutor(cache).execute({ resource, resourceType: 'Condition', structureDef: profile });
  }

  function incompleteIssues() {
    return [expect.objectContaining({ severity: 'information', ruleId: 'us-core-1',
      details: expect.objectContaining({ validationComplete: false }) })];
  }

  describe('memberOf local Coding evidence boundaries', () => {
    it.each(malformedSystems)('does not turn present malformed system %j into bare-code evidence', async system => {
      const fn = createMemberOfFunction(await metadataCache()).fn;
      const malformed = { system, code: atoms.member.code };
      expect(fn([{ coding: [atoms.male, malformed] }], valueSetUrl)).toEqual([]);
      expect(fn([malformed], valueSetUrl)).toEqual([]);
      expect(fn([{ coding: [malformed, atoms.member] }], valueSetUrl)).toEqual([true]);
      expect(fn([{ coding: [atoms.member, malformed] }], valueSetUrl)).toEqual([true]);
    });

    it.each(accessorFields)('short-circuits before a later %s getter', async field => {
      const reads = { count: 0 };
      expect(createMemberOfFunction(await metadataCache()).fn([
        { coding: [atoms.member, accessorCoding(field, reads)] },
      ], valueSetUrl)).toEqual([true]);
      expect(reads.count).toBe(0);
    });

    it.each(accessorFields)('treats an encountered %s getter as unknown without invoking it', async field => {
      const reads = { count: 0 };
      const fn = createMemberOfFunction(await metadataCache()).fn;
      expect(fn([{ coding: [accessorCoding(field, reads), atoms.member] }], valueSetUrl)).toEqual([true]);
      expect(fn([{ coding: [atoms.male, accessorCoding(field, reads)] }], valueSetUrl)).toEqual([]);
      expect(reads.count).toBe(0);
    });

    it('does not invoke even a nonthrowing later accessor', async () => {
      const reads = { count: 0 };
      expect(createMemberOfFunction(await metadataCache()).fn([
        { coding: [atoms.member, accessorCoding('code', reads, false)] },
      ], valueSetUrl)).toEqual([true]);
      expect(reads.count).toBe(0);
    });

    it('does not treat inherited Coding or CodeableConcept fields as own data evidence', async () => {
      const fn = createMemberOfFunction(await metadataCache()).fn;
      expect(fn([{ coding: [atoms.male, Object.create(atoms.member)] }], valueSetUrl)).toEqual([]);
      expect(fn([Object.create({ coding: [atoms.male, atoms.member] })], valueSetUrl)).toEqual([]);
      expect(fn([{ coding: [atoms.male, Object.assign(Object.create({ system: atoms.member.system }), { code: atoms.member.code })] }], valueSetUrl)).toEqual([]);
      expect(fn([{ coding: [atoms.male, Object.assign(Object.create({ code: atoms.member.code }), { system: atoms.member.system })] }], valueSetUrl)).toEqual([]);
      expect(fn([Object.assign(Object.create(null), { coding: [atoms.male, atoms.member] })], valueSetUrl)).toEqual([true]);
    });

    it('does not invoke Coding-array accessors after a proved member', async () => {
      const reads = { count: 0 };
      const coding: unknown[] = [atoms.member];
      Object.defineProperty(coding, '1', { get() { reads.count++; throw new Error('later array getter'); } });
      expect(createMemberOfFunction(await metadataCache()).fn([{ coding }], valueSetUrl)).toEqual([true]);
      expect(reads.count).toBe(0);
    });
  });

  describe.each(['general', 'SD'] as const)('%s local memberOf evidence safety', implementation => {
    describe.each(['trailing', 'optional'] as const)('%s constraint', shape => {
      it.each(malformedSystems)('leaves malformed system %j incomplete instead of inferring membership', async system => {
        await expect(evaluate(implementation, shape, [atoms.male, { system, code: atoms.member.code }]))
          .resolves.toEqual(incompleteIssues());
      });

      it.each(accessorFields)(implementation === 'SD'
        ? 'preserves the existing SD matcher rejection for a later %s getter'
        : 'retains a proved member without touching a later %s getter', async field => {
        const reads = { count: 0 };
        const evaluation = evaluate(implementation, shape, [atoms.member, accessorCoding(field, reads)]);
        if (implementation === 'SD') {
          await expect(evaluation).rejects.toThrow('memberOf control getter must not execute');
          expect(reads.count).toBe(1);
        } else {
          await expect(evaluation).resolves.toEqual([]);
          expect(reads.count).toBe(0);
        }
      });
    });
  });
});

describe("fhirpath-optional-union-resolver", () => {
  const canonical = 'https://records.test/ValueSet/union';
  const system = 'https://records.test/CodeSystem/union';
  const urls = [`${canonical}-first|1.0.0`, `${canonical}-second|2.0.0`];
  type Outcome = 'valid' | 'invalid' | 'unverified';
  const decisions: [Outcome, Outcome, boolean | null][] = [
    ['valid', 'unverified', true], ['unverified', 'valid', true],
    ['invalid', 'invalid', false], ['invalid', 'unverified', null],
    ['unverified', 'invalid', null], ['unverified', 'unverified', null],
  ];

  function definition(): StructureDefinition {
    return { resourceType: 'StructureDefinition', url: 'https://records.test/Profile/union',
      name: 'UnionResolver', status: 'active', kind: 'resource', abstract: false, type: 'Observation',
      snapshot: { element: [{ id: 'Observation', path: 'Observation', constraint: [{
        key: 'union-rule', severity: 'error', human: 'Membership required',
        expression: `code.empty() or (code.memberOf('${urls[0]}') or code.memberOf('${urls[1]}'))`,
      }] }] } };
  }

  function evidence(warm: boolean) {
    const cache = new ValueSetCache();
    for (const url of urls) {
      cache.setValueSetFile(url, warm ? { resourceType: 'ValueSet', url: url.split('|')[0],
        version: url.split('|')[1], status: 'active', expansion: { total: 1, contains: [{ system, code: 'accepted' }] } } : null);
      if (warm) cache.setExpandedCodes(url, new Set([`${system}|accepted`, 'accepted']));
    }
    return cache;
  }

  function run(implementation: 'general' | 'SD', cache: ValueSetCache,
    resolver: FHIRPathTerminologyResolver, code: unknown = { system, code: 'accepted' }) {
    const profile = definition();
    const resource = { resourceType: 'Observation', ...(code === undefined ? {} : { code }) };
    return implementation === 'general'
      ? new ConstraintValidator(resolver, undefined, cache).validate(resource, profile.snapshot!.element, profile.url!)
      : new SDFHIRPathExecutor(cache).execute({ resource, resourceType: 'Observation', structureDef: profile, terminologyResolver: resolver });
  }

  function expected(decision: boolean | null) {
    return decision === true ? [] : [expect.objectContaining(decision === false
      ? { severity: 'error', ruleId: 'union-rule' }
      : { severity: 'information', ruleId: 'union-rule', details: expect.objectContaining({ validationComplete: false }) })];
  }

  function resolver(first: Outcome, second: Outcome): FHIRPathTerminologyResolver {
    return { resolveCodeMembership: vi.fn(async (code, codingSystem, url) =>
      code === 'accepted' && codingSystem === system ? url === urls[0] ? first : second : 'invalid'),
    resolveSubsumption: vi.fn().mockResolvedValue('unknown') };
  }

  describe.each(['general', 'SD'] as const)('%s optional OR resolver truth', implementation => {
    for (const warm of [false, true]) {
      it.each(decisions)(`keeps %s OR %s as %s with local cache warm=${warm}`, async (first, second, decision) => {
        const scoped = resolver(first, second);
        await expect(run(implementation, evidence(warm), scoped)).resolves.toEqual(expected(decision));
        expect(scoped.resolveCodeMembership).toHaveBeenCalledWith('accepted', system, urls[0], 'R4');
        if (first !== 'valid') expect(scoped.resolveCodeMembership).toHaveBeenCalledWith('accepted', system, urls[1], 'R4');
      });
    }

    it('does not substitute a warm bare code for a wrong supplied system', async () => {
      const scoped = resolver('valid', 'valid');
      const issues = await run(implementation, evidence(true), scoped, { system: `${system}-other`, code: 'accepted' });
      expect(issues).toEqual(expected(false));
      expect(scoped.resolveCodeMembership).toHaveBeenCalledWith('accepted', `${system}-other`, urls[1], 'R4');
    });

    it('preserves string input and exact canonical versions', async () => {
      const scoped = resolver('unverified', 'valid');
      vi.mocked(scoped.resolveCodeMembership).mockImplementation(async (code, codingSystem, url) =>
        code === 'DE' && codingSystem === undefined && url === urls[1] ? 'valid' : 'unverified');
      await expect(run(implementation, evidence(true), scoped, 'DE')).resolves.toEqual([]);
      expect(scoped.resolveCodeMembership).toHaveBeenCalledWith('DE', undefined, urls[1], 'R4');
    });

    it('accepts an absent optional element without a terminology call', async () => {
      const scoped = resolver('unverified', 'unverified');
      await expect(run(implementation, evidence(false), scoped, null)).resolves.toEqual([]);
      expect(scoped.resolveCodeMembership).not.toHaveBeenCalled();
    });

    it('does not swallow unexpected resolver failures as an invalid OR alternative', async () => {
      const scoped = resolver('invalid', 'valid');
      vi.mocked(scoped.resolveCodeMembership).mockRejectedValue(new Error('Controlled resolver failure'));
      const issues = await run(implementation, evidence(false), scoped);
      expect(issues).toEqual([expect.objectContaining({ severity: 'information',
        details: expect.objectContaining({ validationComplete: false }) })]);
    });
  });

  describe('optional OR canonical/input guards', () => {
    it('preserves true OR empty without resolving an oversized canonical', async () => {
      const scoped = resolver('invalid', 'valid');
      expect(await evaluateAsyncFHIRPathTerminology({
        expression: `code.empty() or (code.memberOf('${'x'.repeat(2049)}') or code.memberOf('${urls[1]}'))`,
        context: { resourceType: 'Observation', code: { system, code: 'accepted' } },
        rootResource: {}, fhirVersion: 'R4', resolver: scoped,
      })).toEqual([true]);
      expect(scoped.resolveCodeMembership).toHaveBeenCalledTimes(1);
      expect(scoped.resolveCodeMembership).toHaveBeenCalledWith('accepted', system, urls[1], 'R4');
    });
    it('retains the existing compiled path for multiple input values', async () => {
      const scoped = resolver('valid', 'valid');
      expect(await evaluateAsyncFHIRPathTerminology({
        expression: `code.empty() or (code.memberOf('${urls[0]}') or code.memberOf('${urls[1]}'))`,
        context: { resourceType: 'Observation', code: [{ system, code: 'accepted' }, { system, code: 'rejected' }] },
        rootResource: {}, fhirVersion: 'R4', resolver: scoped,
      })).toEqual([false]);
      expect(scoped.resolveCodeMembership).toHaveBeenCalledWith('rejected', system, urls[0], 'R4');
    });
  });

  function addressProfile(expression: string): StructureDefinition {
    return { resourceType: 'StructureDefinition', url: 'https://records.test/Profile/address-union', name: 'AddressUnion',
      status: 'active', kind: 'resource', abstract: false, type: 'Patient', snapshot: { element: [
        { id: 'Patient', path: 'Patient' }, { id: 'Patient.address', path: 'Patient.address', type: [{ code: 'Address' }],
          constraint: [{ key: 'indexed-union', severity: 'warning', human: 'Country membership', expression }] },
      ] } };
  }

  describe.each(['general', 'SD'] as const)('%s complex-context singleton index selection', implementation => {
    it.each(['valid', 'invalid', 'unverified'] as const)('selects scalar country[0] before resolver outcome %s', async outcome => {
      const profile = addressProfile(`country[0].empty() or (country[0].memberOf('${urls[0]}') or country[0].memberOf('${urls[1]}'))`);
      const resource = { resourceType: 'Patient', address: [{ country: 'XX' }] };
      const scoped = resolver('invalid', 'invalid');
      vi.mocked(scoped.resolveCodeMembership).mockResolvedValue(outcome);
      const issues = implementation === 'general'
        ? await new ConstraintValidator(scoped).validate(resource, profile.snapshot!.element, profile.url!)
        : await new SDFHIRPathExecutor().execute({ resource, resourceType: 'Patient', structureDef: profile, terminologyResolver: scoped });
      expect(issues).toEqual(outcome === 'valid' ? [] : [expect.objectContaining(outcome === 'invalid'
        ? { severity: 'warning', ruleId: 'indexed-union', path: 'Patient.address[0]' }
        : { severity: 'information', details: expect.objectContaining({ validationComplete: false }) })]);
      expect(scoped.resolveCodeMembership).toHaveBeenCalledWith('XX', undefined, urls[0], 'R4');
      if (outcome !== 'valid') expect(scoped.resolveCodeMembership).toHaveBeenCalledWith('XX', undefined, urls[1], 'R4');
    });
    it('does not treat a metadata-only primitive as an absent optional selection', async () => {
      const profile = addressProfile(`country.empty() or (country.memberOf('${urls[0]}') or country.memberOf('${urls[1]}'))`);
      const resource = { resourceType: 'Patient', address: [{ _country: { extension: [{
        url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'masked',
      }] } }] };
      const scoped = resolver('valid', 'valid');
      const issues = implementation === 'general'
        ? await new ConstraintValidator(scoped).validate(resource, profile.snapshot!.element, profile.url!)
        : await new SDFHIRPathExecutor().execute({ resource, resourceType: 'Patient', structureDef: profile, terminologyResolver: scoped });
      expect(issues).toEqual([expect.objectContaining({ severity: 'information', ruleId: 'indexed-union',
        details: expect.objectContaining({ validationComplete: false }) })]);
      expect(scoped.resolveCodeMembership).not.toHaveBeenCalled();
    });

  });

  describe.each(['general', 'SD'] as const)('%s optional OR retains mixed primitive presence', implementation => {
    it('does not collapse actual plus metadata-only inputs to a verified singleton', async () => {
      const profile: StructureDefinition = { resourceType: 'StructureDefinition', url: 'https://records.test/Profile/mixed-union',
        name: 'MixedUnion', status: 'active', kind: 'resource', abstract: false, type: 'Patient', snapshot: { element: [
          { id: 'Patient', path: 'Patient', constraint: [{ key: 'mixed-union', severity: 'warning', human: 'Country membership',
            expression: `address.country.empty() or (address.country.memberOf('${urls[0]}') or address.country.memberOf('${urls[1]}'))` }] },
        ] } };
      const resource = { resourceType: 'Patient', address: [{ country: 'DE' }, { _country: { extension: [{
        url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'masked',
      }] } }] };
      const scoped = resolver('valid', 'valid');
      vi.mocked(scoped.resolveCodeMembership).mockResolvedValue('valid');
      const issues = implementation === 'general'
        ? await new ConstraintValidator(scoped).validate(resource, profile.snapshot!.element, profile.url!)
        : await new SDFHIRPathExecutor().execute({ resource, resourceType: 'Patient', structureDef: profile, terminologyResolver: scoped });
      expect(issues).toEqual([expect.objectContaining({ severity: 'information', ruleId: 'mixed-union',
        details: expect.objectContaining({ validationComplete: false }) })]);
    });
  });
});

describe("fhirpath-resolve-precheck", () => {
  describe('FHIRPath resolve exists precheck', () => {
    it('resolves contained references and applies type filters', () => {
      const rootResource = {
        resourceType: 'Patient',
        contained: [{ resourceType: 'Observation', id: 'obs-1' }],
      };

      expect(evaluateResolveExistsConstraint({
        expression: 'resolve().ofType(Observation).exists()',
        context: { reference: '#obs-1' },
        rootResource,
      })).toBe(true);
      expect(evaluateResolveExistsConstraint({
        expression: 'resolve().ofType(Condition).exists()',
        context: { reference: '#obs-1' },
        rootResource,
      })).toBe(false);
    });

    it('keeps unresolved external references indeterminate without a closed bundle', () => {
      expect(evaluateResolveExistsConstraint({
        expression: 'resolve().exists()',
        context: { reference: 'Patient/external' },
        rootResource: { resourceType: 'Observation' },
      })).toBeNull();
    });

    it('treats a missing contained reference as deterministically unresolved', () => {
      expect(evaluateResolveExistsConstraint({
        expression: 'resolve().exists()',
        context: { reference: '#missing' },
        rootResource: { resourceType: 'Observation', contained: [] },
      })).toBe(false);
    });

    it('terminates when the reference path contains a cyclic array', () => {
      const subject: unknown[] = [];
      subject.push(subject);

      expect(evaluateResolveExistsConstraint({
        expression: 'subject.resolve().exists()',
        context: { subject },
        rootResource: { resourceType: 'Observation' },
      })).toBe(false);
    });

    it('does not treat a longer bundled id as a substring match', () => {
      expect(evaluateResolveExistsConstraint({
        expression: 'resolve().exists()',
        context: { reference: 'Patient/1' },
        rootResource: { resourceType: 'Observation' },
        bundle: new Map([
          ['Patient/12', { resourceType: 'Patient', id: '12' }],
        ]),
      })).toBe(false);
    });

    it('returns null for unsupported expression shapes', () => {
      expect(evaluateResolveExistsConstraint({
        expression: 'subject.exists()',
        context: {},
        rootResource: { resourceType: 'Observation' },
      })).toBeNull();
    });
  });
});

describe("sd-fhirpath-executor-memberof-context", () => {
  const valueSetUrl = 'https://example.test/fhir/ValueSet/marital-status';
  const valueSetCache = new ValueSetCache();
  valueSetCache.setValueSetFile(`${valueSetUrl}|R4`, {
    resourceType: 'ValueSet',
    url: valueSetUrl,
    status: 'active',
    compose: {
      include: [{
        system: 'https://example.test/fhir/CodeSystem/marital',
        concept: [{ code: 'M' }],
      }],
    },
  });
  const sdFHIRPathExecutor = new SDFHIRPathExecutor(valueSetCache);

  const profile: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: 'https://example.test/fhir/StructureDefinition/MemberOfPatient',
    name: 'MemberOfPatient',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    snapshot: {
      element: [
        { id: 'Patient', path: 'Patient' },
        {
          id: 'Patient.maritalStatus',
          path: 'Patient.maritalStatus',
          type: [{ code: 'CodeableConcept' }],
          constraint: [{
            key: 'marital-memberof',
            severity: 'error',
            human: 'Marital status must use the configured value set',
            expression: `where(coding.memberOf('${valueSetUrl}')).exists()`,
          }],
        },
      ],
    },
  };

  describe('SDFHIRPath element memberOf context', () => {
    it('evaluates relative memberOf paths against the matched element', async () => {
      const issues = await sdFHIRPathExecutor.execute({
        resource: {
          resourceType: 'Patient',
          maritalStatus: {
            coding: [{
              system: 'https://example.test/fhir/CodeSystem/marital',
              code: 'M',
            }],
          },
        },
        resourceType: 'Patient',
        structureDef: profile,
      });

      expect(issues.find(issue => issue.ruleId === 'marital-memberof')).toBeUndefined();
    });

    it('reports a violation when the matched element is outside the value set', async () => {
      const issues = await sdFHIRPathExecutor.execute({
        resource: {
          resourceType: 'Patient',
          maritalStatus: {
            coding: [{
              system: 'https://example.test/fhir/CodeSystem/marital',
              code: 'X',
            }],
          },
        },
        resourceType: 'Patient',
        structureDef: profile,
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'constraint-violation-marital-memberof',
        path: 'Patient.maritalStatus',
        ruleId: 'marital-memberof',
      }));
    });

    it('returns no issues for a missing runtime structure definition', async () => {
      await expect(sdFHIRPathExecutor.execute({
        resource: { resourceType: 'Patient' },
        resourceType: 'Patient',
        structureDef: undefined as never,
      })).resolves.toEqual([]);
    });
  });
});

describe("sd-fhirpath-issue-factory", () => {
  const constraint = {
    key: 'demo-1',
    severity: 'error' as const,
    human: 'Demo constraint',
    expression: 'name.exists()',
  };

  describe('SDFHIRPath issue policy', () => {
    it('only classifies explicit async-function limitations as skippable', () => {
      expect(isUnsupportedAsyncFHIRPathError(
        new Error('asynchronous function memberOf is not allowed'),
      )).toBe(true);
      expect(isUnsupportedAsyncFHIRPathError(
        new Error('This operator is not allowed in the current context'),
      )).toBe(false);
    });

    it('surfaces evaluation failures as informational unchecked diagnostics', () => {
      expect(createConstraintEvaluationError(
        constraint,
        'Patient.name',
        'Patient',
        new Error('compile failed'),
        'https://example.test/StructureDefinition/Patient',
      )).toEqual(expect.objectContaining({
        code: 'profile-constraint-evaluation-error',
        severity: 'information',
        ruleId: 'demo-1',
        details: expect.objectContaining({
          constraintKey: 'demo-1',
          evaluationError: 'compile failed',
        }),
      }));
    });

    it('handles hostile throw values without losing the diagnostic', () => {
      const hostile = {
        toString() {
          throw new Error('must not escape');
        },
      };
      const first = createConstraintEvaluationError(
        constraint,
        'Patient.name',
        'Patient',
        hostile,
      );
      const second = createConstraintEvaluationError(
        constraint,
        'Patient.name',
        'Patient',
        hostile,
      );

      expect(first).toMatchObject({
        code: 'profile-constraint-evaluation-error',
        severity: 'information',
        message: expect.stringContaining('Unknown error'),
        details: expect.objectContaining({
          evaluationError: 'Unknown error',
        }),
      });
      expect(first.id).toBe(second.id);
      expect(isUnsupportedAsyncFHIRPathError(hostile)).toBe(false);
    });
  });
});

describe("sd-fhirpath-optional-memberof-resolver", () => {
  const canonical = 'https://example.test/ValueSet/optional-resolver';
  const system = 'https://example.test/CodeSystem/optional-resolver';
  type Outcome = 'valid' | 'invalid' | 'unverified';
  type Coding = { system: string; code: string; version?: string };

  function seed(cache: ValueSetCache, url: string, code: string, version?: string, codingVersion?: string) {
    cache.setExpandedCodes(url, new Set([`${system}|${code}`, code]));
    cache.setValueSetFile(url.includes('|') ? url : `${url}|R4`, {
      resourceType: 'ValueSet', url: url.split('|')[0], status: 'active', version,
      expansion: { total: 1, contains: [{ system, code, version: codingVersion }] },
    });
  }

  function scopedResolver(outcome: Outcome, requested: string): FHIRPathTerminologyResolver {
    return { resolveCodeMembership: vi.fn().mockImplementation(async (code, codingSystem, url) =>
      code === 'accepted' && codingSystem === system && url === requested ? outcome : 'invalid'),
    resolveSubsumption: vi.fn().mockResolvedValue('unknown') };
  }

  async function execute(cache: ValueSetCache, codings: Coding[], requested: string,
    resolver?: FHIRPathTerminologyResolver, path = 'code', property = 'code') {
    const expression = `${path}.empty() or (${path}.memberOf('${requested}'))`;
    const definition: StructureDefinition = {
      resourceType: 'StructureDefinition', url: 'https://example.test/Profile/optional-resolver',
      name: 'OptionalResolver', status: 'active', kind: 'resource', abstract: false, type: 'Observation',
      snapshot: { element: [{ id: 'Observation', path: 'Observation', constraint: [{
        key: 'optional-resolver', severity: 'error', human: 'Membership required', expression,
      }] }] },
    };
    return new SDFHIRPathExecutor(cache).execute({
      resource: { resourceType: 'Observation', [property]: { coding: codings } },
      resourceType: 'Observation', structureDef: definition, terminologyResolver: resolver,
    });
  }

  function expectedIssues(outcome: Outcome) {
    if (outcome === 'valid') return [];
    return [expect.objectContaining(outcome === 'invalid'
      ? { severity: 'error', ruleId: 'optional-resolver' }
      : { severity: 'information', ruleId: 'optional-resolver', details: expect.objectContaining({ validationComplete: false }) })];
  }

  describe('SD optional membership preserves configured resolver ownership', () => {
    it.each(['valid', 'invalid', 'unverified'] as const)('decides all Codings with resolver result %s in either order', async outcome => {
      for (const codes of [['outside', 'accepted'], ['accepted', 'outside']]) {
        const cache = new ValueSetCache();
        seed(cache, canonical, 'accepted');
        const resolver = scopedResolver(outcome, canonical);
        await expect(execute(cache, codes.map(code => ({ system, code })), canonical, resolver)).resolves.toEqual(expectedIssues(outcome));
        expect(resolver.resolveCodeMembership).toHaveBeenCalledWith('accepted', system, canonical, 'R4');
        if (codes[0] === 'outside' || outcome !== 'valid') {
          expect(resolver.resolveCodeMembership).toHaveBeenCalledWith('outside', system, canonical, 'R4');
        }
      }
    });

    it('rejects a collection with no accepted Coding through the resolver', async () => {
      const cache = new ValueSetCache();
      seed(cache, canonical, 'accepted');
      const resolver = scopedResolver('valid', canonical);
      await expect(execute(cache, [{ system, code: 'outside' }, { system, code: 'other' }], canonical, resolver))
        .resolves.toEqual(expectedIssues('invalid'));
      expect(resolver.resolveCodeMembership).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['accepted', 'requested-only', 'invalid'],
      ['old-only', 'accepted', 'valid'],
      ['accepted', 'accepted', 'unverified'],
    ] as const)('keeps requested ValueSet version with base=%s and requested=%s', async (baseCode, requestedCode, outcome) => {
      const requested = `${canonical}|2.0.0`;
      const cache = new ValueSetCache();
      seed(cache, canonical, baseCode, '1.0.0');
      seed(cache, requested, requestedCode, '2.0.0');
      const resolver = scopedResolver(outcome, requested);
      await expect(execute(cache, [{ system, code: 'accepted' }], requested, resolver)).resolves.toEqual(expectedIssues(outcome));
      expect(resolver.resolveCodeMembership).toHaveBeenCalledWith('accepted', system, requested, 'R4');
    });

    it.each(['valid', 'invalid', 'unverified'] as const)('defers input Coding version to resolver result %s', async outcome => {
      const cache = new ValueSetCache();
      seed(cache, canonical, 'accepted', undefined, '1.0.0');
      const resolver = scopedResolver(outcome, canonical);
      await expect(execute(cache, [{ system, version: '2.0.0', code: 'accepted' }], canonical, resolver))
        .resolves.toEqual(expectedIssues(outcome));
      // The existing resolver API does not carry Coding.version; local evidence cannot suppress its outcome.
      expect(resolver.resolveCodeMembership).toHaveBeenCalledWith('accepted', system, canonical, 'R4');
    });

    it.each([false, true])('evaluates resource-type-prefixed paths with warm cache=%s', async warm => {
      for (const outcome of ['valid', 'invalid', 'unverified'] as const) {
        const cache = new ValueSetCache();
        if (warm) seed(cache, canonical, 'accepted');
        else cache.setValueSetFile(`${canonical}|R4`, null);
        const resolver = scopedResolver(outcome, canonical);
        await expect(execute(cache, [{ system, code: 'accepted' }], canonical, resolver, 'Observation.code'))
          .resolves.toEqual(expectedIssues(outcome));
        expect(resolver.resolveCodeMembership).toHaveBeenCalledWith('accepted', system, canonical, 'R4');
      }
    });

    it.each([false, true])('evaluates model choice paths with warm cache=%s', async warm => {
      for (const outcome of ['valid', 'invalid', 'unverified'] as const) {
        const cache = new ValueSetCache();
        if (warm) seed(cache, canonical, 'accepted');
        else cache.setValueSetFile(`${canonical}|R4`, null);
        const resolver = scopedResolver(outcome, canonical);
        await expect(execute(cache, [{ system, code: 'accepted' }], canonical, resolver, 'value', 'valueCodeableConcept'))
          .resolves.toEqual(expectedIssues(outcome));
        expect(resolver.resolveCodeMembership).toHaveBeenCalledWith('accepted', system, canonical, 'R4');
      }
    });

    it.each([['Observation.code', 'code'], ['value', 'valueCodeableConcept']] as const)(
      'uses model path %s without a resolver', async (path, property) => {
        for (const [warm, code, outcome] of [[true, 'accepted', 'valid'], [true, 'outside', 'invalid'],
          [false, 'outside', 'unverified']] as const) {
          const cache = new ValueSetCache();
          if (warm) seed(cache, canonical, 'accepted');
          else cache.setValueSetFile(`${canonical}|R4`, null);
          await expect(execute(cache, [{ system, code }], canonical, undefined, path, property)).resolves.toEqual(expectedIssues(outcome));
        }
      });
  });
});
