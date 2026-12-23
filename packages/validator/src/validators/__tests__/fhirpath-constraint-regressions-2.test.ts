import fhirpath from 'fhirpath';
import r4 from 'fhirpath/fhir-context/r4/index.js';
import { describe, expect, it, vi } from 'vitest';
import { getPrimitiveSidecar } from '../../core/fhir-primitive-sidecar.js';
import { getFhirPathModel } from '../../core/fhirpath-context';
import type { ElementDefinition, StructureDefinition } from '../../core/structure-definition-types.js';
import { recordNumberSource } from '../../input/fhir-xml-node-converter';
import { evaluateConstraintFHIRPath } from '../constraint-evaluation-engine';
import { ConstraintValidator } from '../constraint-validator.js';
import { createConformsToFunction, FhirPathDecimalInput, precomputeProfileConformance, type ProfileConformanceCheck, type ProfileConformanceLookup } from '../fhirpath-as-operator-rewrite';
import { buildUserInvocationTable } from '../fhirpath-custom-functions';
import { makeTypedResourceNode, unwrapFhirPathNavigable, unwrapFhirPathValue } from '../fhirpath-document-functions';
import { fixKnownInvariantExpression, focusResourceOf } from '../fhirpath-expression-fixer';
import { conformsToFunction, createFHIRPathContext } from '../fhirpath-functions';
import { ConstraintExpressionCache, evaluateOptionalMemberOfUnion, evaluateSimpleMemberOfExists, evaluateTrailingMemberOf, getEvaluationContext, preprocessTypeLiterals, resolveTypeLiteralContext } from '../fhirpath-memberof-precheck';
import { createSDFHIRPathInvocationTable, normalizePrimitiveConstraintExpression, SDFHIRPathExpressionCache, toFHIRPathInvocationTable } from '../sd-element-matcher.js';
import { choiceElementsAt, constraintPassed, deriveChoiceTypeFromConcretePath, prepareElementContext, resolveChoiceTypeCast, typeChoiceContext } from '../sd-fhirpath-choice-utils';
import { evaluateSpecialisedRootConstraint, SDFHIRPathExecutor } from '../sd-fhirpath-executor.js';
import type { ReferenceResolver } from '../slice-preparation-scope.js';
import { ValueSetCache } from '../valueset-cache';

describe("fhirpath-conformance-boundary", () => {
  const target = 'https://example.test/StructureDefinition/PatientWithIdentifier';
  const valid = { resourceType: 'Patient', identifier: [{ value: 'synthetic' }] };
  const invalid = { resourceType: 'Patient', meta: { profile: [target] } };
  const bundle = (resources: object[]) => ({ resourceType: 'Bundle', entry: resources.map(resource => ({ resource })) });

  describe.each(['R4', 'R5', 'R6'])('%s conformsTo evidence and singleton contract', fhirVersion => {
    it.each([
      ['valid', valid, `conformsTo('${target}')`, true, true],
      ['invalid-declared', invalid, `conformsTo('${target}')`, false, true],
      ['unknown-declared', invalid, `conformsTo('${target}')`, undefined, false],
      ['unknown-undeclared', valid, `conformsTo('${target}')`, undefined, false],
      ['multiple-valid-first', bundle([valid, invalid]), `entry.resource.conformsTo('${target}')`, true, false],
      ['multiple-invalid-first', bundle([invalid, valid]), `entry.resource.conformsTo('${target}')`, false, false],
      ['deep-invalid', bundle([bundle([bundle([invalid])])]),
        `entry.resource.entry.resource.entry.resource.conformsTo('${target}')`, false, true],
    ] as const)('%s', async (name, resource, expression, verdict, complete) => {
      const elements: ElementDefinition[] = [{ id: resource.resourceType, path: resource.resourceType,
        constraint: [{ key: name, severity: 'error', human: 'Synthetic conformance control', expression }] }];
      const lookup = await precomputeProfileConformance(elements, resource, async node =>
        node.resourceType === 'Patient' ? verdict : 'not-applicable');
      const evaluate = () => fhirpath.evaluate(resource, expression, {}, getFhirPathModel(fhirVersion), {
        userInvocationTable: buildUserInvocationTable(resource, undefined, undefined, undefined, lookup),
      });
      const issues = await new SDFHIRPathExecutor().execute({ resource, resourceType: resource.resourceType,
        fhirVersion, profileConformance: lookup,
        structureDef: { resourceType: 'StructureDefinition', url: `https://example.test/${fhirVersion}/${name}`,
          kind: 'resource', type: resource.resourceType, snapshot: { element: elements } } });
      if (complete) {
        expect(evaluate()).toEqual([verdict]);
        if (verdict) expect(issues).toEqual([]);
        else expect(issues).toContainEqual(expect.objectContaining({ code: `constraint-violation-${name}` }));
      } else {
        expect(evaluate).toThrow();
        expect(issues).toContainEqual(expect.objectContaining({ code: 'profile-constraint-evaluation-error',
          details: expect.objectContaining({ validationComplete: false }) }));
        expect(issues.some(issue => issue.code === `constraint-violation-${name}`)).toBe(false);
      }
    });
  });

  it('shares empty, singleton and unavailable semantics with the direct helper', () => {
    const context = { ...createFHIRPathContext(valid), profileConformance: () => true };
    expect(conformsToFunction([], target, context)).toEqual([]);
    expect(conformsToFunction([valid], target, context)).toEqual([true]);
    expect(() => conformsToFunction([valid, invalid], target, context)).toThrow('single input');
    expect(() => conformsToFunction([valid], target)).toThrow('could not be established');
    expect(() => conformsToFunction([valid], '', context)).toThrow();
  });
});

describe("fhirpath-conformance-projection", () => {
  const target='http://example.org/StructureDefinition/target';
  const definition:StructureDefinition={resourceType:'StructureDefinition',url:'http://example.org/profile',name:'Organization',status:'active',kind:'resource',abstract:false,type:'Organization',snapshot:{element:[{id:'Organization',path:'Organization',constraint:[{key:'actual-conformance',severity:'error',human:'Actual profile conformance',expression:`conformsTo('${target}')`}]}]}};
  const runners={
   snapshot:(r:Record<string,unknown>,lookup:ProfileConformanceLookup)=>new SDFHIRPathExecutor().execute({resource:r,resourceType:'Organization',structureDef:definition,profileConformance:lookup}),
   constraint:(r:Record<string,unknown>,lookup:ProfileConformanceLookup)=>new ConstraintValidator().validate(r,definition.snapshot!.element,definition.url,{profileConformance:lookup}),
  };
  describe.each(Object.entries(runners))('%s projected conformance identity',(_name,run)=>{
   it('retains an established positive verdict for the original node',async()=>{
    const resource={resourceType:'Organization',active:true};const verdicts=new WeakMap<object,boolean>([[resource,true]]);
    expect(await run(resource,node=>verdicts.get(node))).toEqual([]);
   });
   it('retains an established rejection even when meta.profile declares the target',async()=>{
    const resource={resourceType:'Organization',meta:{profile:[target]}};const verdicts=new WeakMap<object,boolean>([[resource,false]]);
    expect(await run(resource,node=>verdicts.get(node))).toContainEqual(expect.objectContaining({severity:'error',ruleId:'actual-conformance'}));
   });
   it('reports unavailable conformance as incomplete rather than a data defect',async()=>{
    const resource={resourceType:'Organization',meta:{profile:[target]}};
    const issues=await run(resource,()=>undefined);
    expect(issues).toContainEqual(expect.objectContaining({code:'profile-constraint-evaluation-error',
     severity:'information',details:expect.objectContaining({validationComplete:false,validationStatus:'incomplete'})}));
    expect(issues.some(issue=>issue.code==='constraint-violation-actual-conformance')).toBe(false);
   });
  });
  it('keeps a requested but unavailable datatype verdict distinct from an undeclared profile',async()=>{
   const resource={resourceType:'Identifier'};
   const lookup=await precomputeProfileConformance(definition.snapshot!.element,resource,async()=>undefined);
   expect(()=>createConformsToFunction(lookup).fn([resource],target)).toThrow('could not be established');
  });
});

describe("fhirpath-decimal-input-cow", () => {
  describe('FhirPathDecimalInput copy-on-write projection', () => {
    it('reuses unchanged subtrees by identity while cloning only decimal and __path__ branches', () => {
      const unchangedCoding = { system: 'http://loinc.org', code: '8302-2', display: 'Body height' };
      const unchangedSubject = { reference: 'Patient/1' };
      const resource = {
        resourceType: 'Observation',
        id: 'obs-1',
        status: 'final',
        code: { coding: [unchangedCoding] },
        subject: unchangedSubject,
        valueQuantity: { value: 185.0, unit: 'cm' },
      };
      recordNumberSource(resource.valueQuantity, 'value', '185.0', 185.0);

      const decimalInput = new FhirPathDecimalInput('R4', 'Observation');
      const projected = decimalInput.project(resource) as Record<string, unknown>;

      expect(projected).not.toBe(resource);
      expect(projected.code).toBe(resource.code);
      expect((projected.code as { coding: unknown[] }).coding).toBe(resource.code.coding);
      expect((projected.code as { coding: unknown[] }).coding[0]).toBe(unchangedCoding);
      expect(projected.subject).toBe(unchangedSubject);
      expect(projected.valueQuantity).not.toBe(resource.valueQuantity);

      const lookup = decimalInput.conformance((node, url) => node === resource && url === 'p');
      expect(lookup?.(projected, 'p')).toBe(true);
      expect(lookup?.(unchangedSubject, 'p')).toBe(false);

      // Pure string/boolean resources undergo zero object cloning.
      const purePatient = {
        resourceType: 'Patient',
        id: 'pat-1',
        active: true,
        name: [{ family: 'Mustermann', given: ['Erika'] }],
      };
      const projectedPatient = new FhirPathDecimalInput('R4', 'Patient').project(purePatient);
      expect(projectedPatient).toBe(purePatient);
    });

    it('strips __path__ lazily and handles cyclic inputs cleanly', () => {
      const node = { resourceType: 'Patient', id: 'p', __path__: 'Bundle.entry[0].resource', meta: { tag: [{ code: 'a' }] } };
      const projected = new FhirPathDecimalInput('R4', 'Patient').project(node) as Record<string, unknown>;
      expect(projected).not.toBe(node);
      expect('__path__' in projected).toBe(false);
      expect(projected.meta).toBe(node.meta);

      const cyclic: Record<string, unknown> = { resourceType: 'Basic', nested: { n: 1 } };
      cyclic.self = cyclic;
      const projectedCyclic = new FhirPathDecimalInput('R4', 'Basic').project(cyclic) as Record<string, unknown>;
      expect(projectedCyclic.self).toBe(projectedCyclic);
    });
  });
});

describe("fhirpath-expression-cache", () => {
  const invalidExpression = 'Patient.name.';

  describe('FHIRPath expression caches', () => {
    it('reuses a compiled synchronous evaluator', () => {
      const expressionCache = new ConstraintExpressionCache();

      const first = expressionCache.getOrCompile('Patient.active', 'R4');
      const second = expressionCache.getOrCompile('Patient.active', 'R4');

      expect(second).toBe(first);
      expect(first({ resourceType: 'Patient', active: true })).toEqual([true]);
      expect(expressionCache.getStats()).toEqual(expect.objectContaining({
        hits: 1,
        misses: 1,
        compileErrors: 0,
        size: 1,
      }));
    });

    it('negative-caches ConstraintValidator compile failures', () => {
      const expressionCache = new ConstraintExpressionCache();

      expect(() => expressionCache.getOrCompile(invalidExpression, 'R4')).toThrow();
      expect(expressionCache.getStats()).toEqual(expect.objectContaining({
        hits: 0,
        misses: 1,
        compileErrors: 1,
        size: 1,
      }));

      expect(() => expressionCache.getOrCompile(invalidExpression, 'R4')).toThrow();
      expect(expressionCache.getStats()).toEqual(expect.objectContaining({
        hits: 1,
        misses: 1,
        compileErrors: 1,
        size: 1,
      }));
    });

    it('negative-caches SD executor compile failures', () => {
      const expressionCache = new SDFHIRPathExpressionCache();

      expect(expressionCache.getOrCompile(invalidExpression, 'R4')).toBeNull();
      expect(expressionCache.getStats()).toEqual(expect.objectContaining({
        hits: 0,
        misses: 1,
        compileErrors: 1,
        size: 1,
      }));

      expect(expressionCache.getOrCompile(invalidExpression, 'R4')).toBeNull();
      expect(expressionCache.getStats()).toEqual(expect.objectContaining({
        hits: 1,
        misses: 1,
        compileErrors: 1,
        size: 1,
      }));
    });

    it('reuses a compiled synchronous SD evaluator', () => {
      const expressionCache = new SDFHIRPathExpressionCache();

      const first = expressionCache.getOrCompile('Patient.active', 'R4');
      const second = expressionCache.getOrCompile('Patient.active', 'R4');

      expect(first).not.toBeNull();
      expect(second).toBe(first);
      expect(first?.({ resourceType: 'Patient', active: true })).toEqual([true]);
      expect(expressionCache.getStats()).toEqual(expect.objectContaining({
        hits: 1,
        misses: 1,
        compileErrors: 0,
        size: 1,
      }));
    });
  });
});

describe("fhirpath-host-reference-resolver", () => {
  const resource = { resourceType: 'CareTeam', participant: [{
    member: { reference: 'Practitioner/1' }, onBehalfOf: { reference: 'Organization/2' },
  }] };
  const profile = (expression: string): StructureDefinition => ({
    resourceType: 'StructureDefinition', url: 'https://example.test/CareTeam',
    name: 'CareTeamReferenceTest', type: 'CareTeam', kind: 'resource',
    snapshot: { element: [{ path: 'CareTeam' }, { path: 'CareTeam.participant',
      type: [{ code: 'BackboneElement' }], constraint: [{ key: 'host-reference', severity: 'error',
        human: 'Member must resolve to a Practitioner', expression }] }] },
  });

  describe.each(['constraint', 'snapshot'] as const)('%s FHIRPath host references', engine => {
    function evaluator(expression = 'onBehalfOf.exists() implies (member.resolve() is Practitioner)') {
      const definition = profile(expression);
      const constraint = new ConstraintValidator();
      const snapshot = new SDFHIRPathExecutor();
      return (referenceResolver: ReferenceResolver, bundle?: { entry: unknown[] }) => engine === 'constraint'
        ? constraint.validate(resource, definition.snapshot!.element, definition.url,
          { fhirVersion: 'R5', referenceResolver, bundle })
        : snapshot.execute({ resource, resourceType: 'CareTeam', structureDef: definition,
          fhirVersion: 'R5', referenceResolver, bundle });
    }

    it('uses actual targets and observes changed resolvers with a warm expression cache', async () => {
      const run = evaluator();
      expect(await run(() => ({ resourceType: 'Practitioner', id: '1' }))).toEqual([]);
      expect(await run(() => ({ resourceType: 'Patient', id: '1' })))
        .toContainEqual(expect.objectContaining({ ruleId: 'host-reference', severity: 'error' }));
      expect(await run(() => null)).toContainEqual(expect.objectContaining({ ruleId: 'host-reference' }));
      expect(await run(() => ({ resourceType: 'Practitioner', id: '1' }))).toEqual([]);
    });

    it('resolves Bundle targets before consulting the host', async () => {
      const resolver = vi.fn(() => ({ resourceType: 'Patient', id: '1' }));
      expect(await evaluator()(resolver, { entry: [{ resource: { resourceType: 'Practitioner', id: '1' } }] }))
        .toEqual([]);
      expect(resolver).not.toHaveBeenCalled();
    });

    it('uses the same resolver for the resolve().exists() precheck', async () => {
      const run = evaluator('member.resolve().exists()');
      expect(await run(() => ({ resourceType: 'Practitioner', id: '1' }))).toEqual([]);
      expect(await run(() => null)).toContainEqual(expect.objectContaining({ ruleId: 'host-reference' }));
    });

    it('reports unsupported asynchronous results as incomplete evaluation', async () => {
      const issues = await evaluator()(() => Promise.resolve({ resourceType: 'Practitioner', id: '1' }));
      expect(issues.some(issue => issue.code?.includes('evaluation-error'))).toBe(true);
      expect(issues.some(issue => issue.code?.endsWith('host-reference'))).toBe(false);
    });

    it('resolves contained #id targets inside Bundle entries for Bundle-level constraints (Fix #115)', async () => {
      const bundleDef: StructureDefinition = {
        resourceType: 'StructureDefinition', url: 'https://example.test/BundleResolve',
        name: 'BundleResolveTest', type: 'Bundle', kind: 'resource',
        snapshot: { element: [{ path: 'Bundle', constraint: [{
          key: 'bundle-device-exists', severity: 'error', human: 'Device must resolve',
          expression: 'entry.resource.ofType(Observation).all(device.resolve().exists())',
        }] }] },
      };
      const makeBundle = (deviceRef: string) => ({
        resourceType: 'Bundle',
        entry: [{ resource: {
          resourceType: 'Observation',
          contained: [{ resourceType: 'Device', id: 'dev1' }],
          device: { reference: deviceRef },
        } }],
      });
      const constraint = new ConstraintValidator();
      const snapshot = new SDFHIRPathExecutor();
      const runBundle = (bundleRes: Record<string, unknown>) => engine === 'constraint'
        ? constraint.validate(bundleRes, bundleDef.snapshot!.element, bundleDef.url, { fhirVersion: 'R4' })
        : snapshot.execute({ resource: bundleRes, resourceType: 'Bundle', structureDef: bundleDef, fhirVersion: 'R4' });

      expect(await runBundle(makeBundle('#dev1'))).toEqual([]);
      expect(await runBundle(makeBundle('#missing')))
        .toContainEqual(expect.objectContaining({ ruleId: 'bundle-device-exists', severity: 'error' }));
    });
  });
});

describe("fhirpath-invocation-table", () => {
  describe('constraint-engine invocation table', () => {
    // A single unknown arity parameter name used to invalidate the WHOLE table,
    // silently dropping every custom function from element-constraint FHIRPath.
    it('is accepted by the runtime table validator', () => {
      const table = buildUserInvocationTable({ resourceType: 'Patient' });
      expect(toFHIRPathInvocationTable(table)).toBe(table);
    });

    it('navigates extension(url).value on raw choice-typed extensions', async () => {
      const resource = {
        resourceType: 'Observation',
        status: 'final',
        effectivePeriod: {
          extension: [{
            url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason',
            valueCode: 'masked',
          }],
        },
      } as const;
      const table = buildUserInvocationTable(resource);

      const result = await evaluateConstraintFHIRPath(
        resource.effectivePeriod,
        "extension('http://hl7.org/fhir/StructureDefinition/data-absent-reason').value.exists()",
        resource,
        'R4',
        table,
      );
      expect(result).toEqual([true]);
    });

    it('reads primitive sidecar extensions through navigated ResourceNodes', async () => {
      // mii-pat-1 shape: extensions of a primitive live in the `_gender`
      // sidecar, which fhirpath.js carries in the node's `_data`.
      const resource = {
        resourceType: 'Patient',
        gender: 'other',
        _gender: {
          extension: [{
            url: 'http://fhir.de/StructureDefinition/gender-amtlich-de',
            valueCoding: { system: 'http://fhir.de/CodeSystem/gender-amtlich-de', code: 'D' },
          }],
        },
      };
      const table = buildUserInvocationTable(resource);

      const result = await evaluateConstraintFHIRPath(
        resource,
        "gender.extension('http://fhir.de/StructureDefinition/gender-amtlich-de').exists()",
        resource,
        'R4',
        table,
      );
      expect(result).toEqual([true]);
    });
  });
});

describe("fhirpath-memberof-precheck", () => {
  describe('evaluateTrailingMemberOf edge cases', () => {
    it('returns null for non-memberOf expressions', () => {
      expect(evaluateTrailingMemberOf("name.exists()", { resourceType: 'Patient' })).toBeNull();
    });
    it('returns true when no values selected (vacuous)', () => {
      const r = { resourceType: 'Patient', address: [] };
      expect(evaluateTrailingMemberOf("address.where(country = 'XX').country.memberOf('http://hl7.org/fhir/ValueSet/iso3166-1-2')", r)).toBe(true);
    });
    it('returns null (undeterminable) for unknown ValueSet not in ISO/cache', () => {
      const r = { resourceType: 'Patient', address: [{ country: 'XX' }] };
      expect(evaluateTrailingMemberOf("address.country.memberOf('http://example.org/ValueSet/unknown')", r)).toBeNull();
    });
    it('uses only the cache supplied by the owning validator', () => {
      const url = 'http://example.org/ValueSet/isolated';
      const firstCache = new ValueSetCache();
      const secondCache = new ValueSetCache();
      firstCache.setExpandedCodes(url, new Set(['X']));
      const resource = { resourceType: 'Patient', address: [{ country: 'X' }] };
      const expression = `address.country.memberOf('${url}')`;

      expect(evaluateTrailingMemberOf(expression, resource, 'R4', firstCache)).toBe(true);
      expect(evaluateTrailingMemberOf(expression, resource, 'R4', secondCache)).toBeNull();
    });
    it('returns false for invalid ISO code, true for valid', () => {
      const bad = { resourceType: 'Patient', address: [{ country: 'XX' }] };
      const good = { resourceType: 'Patient', address: [{ country: 'DE' }] };
      expect(evaluateTrailingMemberOf("address.country.memberOf('http://hl7.org/fhir/ValueSet/iso3166-1-2')", bad)).toBe(false);
      expect(evaluateTrailingMemberOf("address.country.memberOf('http://hl7.org/fhir/ValueSet/iso3166-1-2')", good)).toBe(true);
    });
    it('returns null when prefix uses an unsupported sync function (graceful fallback)', () => {
      const r = { resourceType: 'Patient', address: [{ country: 'XX' }] };
      // resolve() is async-only — prefix eval throws → null
      expect(evaluateTrailingMemberOf("address.resolve().country.memberOf('http://hl7.org/fhir/ValueSet/iso3166-1-2')", r)).toBeNull();
    });

    it('treats malformed scalar resources as an empty selection', () => {
      expect(evaluateTrailingMemberOf(
        "address.country.memberOf('http://hl7.org/fhir/ValueSet/iso3166-1-2')",
        42,
      )).toBe(true);
    });
  });

  describe('other memberOf prechecks', () => {
    it('continues through cyclic arrays and finds a later accepted code', async () => {
      const cyclicCodings: unknown[] = [];
      cyclicCodings.push(cyclicCodings, { code: 'DE' });
      const loader = {
        loadValueSet: vi.fn().mockResolvedValue(['DE']),
        hasIncompleteExpansion: vi.fn().mockResolvedValue(false),
      };

      await expect(evaluateSimpleMemberOfExists(
        "where(codeable.coding.code.memberOf('http://example.org/ValueSet/countries')).exists()",
        { codeable: { coding: cyclicCodings } },
        'Observation',
        loader,
      )).resolves.toBe(true);
    });

    it('handles malformed optional-union contexts without throwing', () => {
      const expression =
        "country.empty() or (country.memberOf('http://hl7.org/fhir/ValueSet/iso3166-1-2'))";

      expect(evaluateOptionalMemberOfUnion(expression, null)).toBe(true);
      expect(evaluateOptionalMemberOfUnion(expression, { country: 42 })).toBeNull();
    });
  });
});

describe("fhirpath-node-unwrap", () => {
  class FakeResourceNode {
    static madeWith: unknown[] | null = null;

    static makeResNode(...args: unknown[]): unknown {
      FakeResourceNode.madeWith = args;
      return { typed: args[1] };
    }

    constructor(
      public data: unknown,
      public _data: unknown = undefined,
      public fhirNodeDataType: string | null = null,
    ) {}
  }

  describe('fhirpath-node-unwrap', () => {
    it('unwraps node data and passes raw values through', () => {
      const node = new FakeResourceNode({ reference: 'Patient/1' }, undefined, 'Reference');
      expect(unwrapFhirPathValue(node)).toEqual({ reference: 'Patient/1' });
      expect(unwrapFhirPathValue({ reference: 'Patient/1' })).toEqual({ reference: 'Patient/1' });
      expect(unwrapFhirPathValue('plain')).toBe('plain');
    });

    it('merges the primitive sidecar into the navigable object', () => {
      const sidecar = { extension: [{ url: 'http://example.org/ext', valueString: 'x' }] };
      const node = new FakeResourceNode('primitive-value', sidecar, 'string');
      expect(unwrapFhirPathNavigable(node)).toEqual(sidecar);

      const complexNode = new FakeResourceNode({ id: 'a' }, { extension: [] }, 'Reference');
      expect(unwrapFhirPathNavigable(complexNode)).toEqual({ id: 'a', extension: [] });
    });

    it('wraps resolved resources through the template node class factory', () => {
      const template = new FakeResourceNode({ reference: 'Practitioner/p1' }, undefined, 'Reference');
      const evaluationContext = { model: 'r4' };
      const practitioner = { resourceType: 'Practitioner', id: 'p1' };

      const wrapped = makeTypedResourceNode(template, evaluationContext, practitioner);

      expect(wrapped).toEqual({ typed: practitioner });
      expect(FakeResourceNode.madeWith?.[0]).toBe(evaluationContext);
    });

    it('falls back to the raw resource without a factory or evaluation context', () => {
      const practitioner = { resourceType: 'Practitioner', id: 'p1' };
      const template = new FakeResourceNode({ reference: 'Practitioner/p1' }, undefined, 'Reference');

      expect(makeTypedResourceNode({ reference: 'x' }, { model: 'r4' }, practitioner)).toBe(practitioner);
      expect(makeTypedResourceNode(template, undefined, practitioner)).toBe(practitioner);
    });
  });
});

describe("fhirpath-primitive-expression", () => {
  const raw = { extension: [{ url: 'https://records.test/extension', valueCode: 'masked' }] };
  const marked = getPrimitiveSidecar({ _value: raw }, 'value');

  describe('primitive constraint expression normalization', () => {
    it('changes only the leading implicit string receiver and preserves the remainder', () => {
      expect(normalizePrimitiveConstraintExpression(" \t\n matches ('^A$') or extension('x').exists()", marked))
        .toBe(" \t\n $this.getValue().matches ('^A$') or extension('x').exists()");
    });
    it.each(["$this.matches('A')", "extension('x').valueString.matches('A')", "all(matches('A'))",
      "'matches(A)' = 'matches(A)'", "/* matches('A') */ matches('A')", "matchesFull('A')"])(
      'retains expression %s', expression => {
        expect(normalizePrimitiveConstraintExpression(expression, marked)).toBe(expression);
      });
    it.each([raw, [marked], 'A', undefined, null])('does not change an unmarked or collection context %j', context => {
      const expression = "matches('A')";
      expect(normalizePrimitiveConstraintExpression(expression, context)).toBe(expression);
    });
  });
});

describe("fhirpath-regex-compatibility", () => {
  const expression = String.raw`toString().matches('^\\S*[\/:?*\\\"<>|]\\S*$').not()`;
  function profile(rule = expression): StructureDefinition {
    return { resourceType: 'StructureDefinition', url: 'http://example.org/invoice-number', name: 'InvoiceNumber',
      type: 'Composition', kind: 'resource', abstract: false, status: 'active', snapshot: { element: [{
        id: 'Composition.identifier.value', path: 'Composition.identifier.value', type: [{ code: 'string' }],
        constraint: [{ key: 'char-1', expression: rule, severity: 'error', human: 'Invoice number contains prohibited characters' }],
      }] } };
  }
  const runners = {
    snapshot: (resource: Record<string, unknown>, sd: StructureDefinition) => new SDFHIRPathExecutor().execute({ resource, resourceType: 'Composition', structureDef: sd }),
    constraint: (resource: Record<string, unknown>, sd: StructureDefinition) => new ConstraintValidator().validate(resource, sd.snapshot!.element, sd.url),
  };
  describe.each(Object.entries(runners))('%s published invoice number regex', (_name, run) => {
    it.each(['INV-2026.123', 'Ärztin-2026', '漢字123', 'INV 2026', 'INV /2026', 'INV\\2026'])('evaluates an accepted value without skipping the constraint: %s', async value => {
      const resource = { resourceType: 'Composition', identifier: { value } }, sd = profile();
      const before = JSON.stringify({ resource, sd });
      expect(await run(resource, sd)).toEqual([]);
      expect(JSON.stringify({ resource, sd })).toBe(before);
    });
    it.each(['/', ':', '?', '*', '"', '<', '>', '|'])('retains the intended rejection of %s', async character => {
      const issues = await run({ resourceType: 'Composition', identifier: { value: 'INV'+character+'2026' } }, profile());
      expect(issues).toContainEqual(expect.objectContaining({ severity: 'error', ruleId: 'char-1' }));
      expect(issues.some(issue => issue.code === 'profile-constraint-evaluation-error')).toBe(false);
    });
    it('keeps other malformed patterns explicitly incomplete', async () => {
      const issues = await run({ resourceType: 'Composition', identifier: { value: 'INV' } }, profile("toString().matches('[unterminated')"));
      expect(issues).toContainEqual(expect.objectContaining({ code: 'profile-constraint-evaluation-error' }));
    });
  });
  it('does not rewrite another constraint merely because its key is char-1', () => {
    const other = "toString().matches('A[B]')";
    expect(fixKnownInvariantExpression(other, 'char-1', 'R4')).toBe(other);
  });
});

describe("fhirpath-type-preprocessor-this-is", () => {
  const ctx = (elementType: string | null) => ({
    elementType,
    resourceType: 'Observation',
    rootResourceType: 'Observation',
  });

  // au-core-obs-02 shape: a falsely-false `$this is dateTime` flips the xor
  // into a spurious violation, so the known element type must decide the test.
  describe('preprocessTypeLiterals $this-is substitution', () => {
    it('substitutes true when the element type matches', () => {
      expect(preprocessTypeLiterals('$this is dateTime implies $this.toString().length() >= 10', ctx('dateTime')))
        .toBe('true implies $this.toString().length() >= 10');
    });

    it('substitutes false for a known unrelated element type', () => {
      expect(preprocessTypeLiterals('$this is dateTime', ctx('Period'))).toBe('false');
    });

    it('honours FHIR primitive specialization chains', () => {
      expect(preprocessTypeLiterals('$this is string', ctx('code'))).toBe('true');
      expect(preprocessTypeLiterals('$this is Quantity', ctx('Age'))).toBe('true');
      expect(preprocessTypeLiterals('$this is uri', ctx('canonical'))).toBe('true');
    });

    it('leaves the expression alone without a known element type', () => {
      expect(preprocessTypeLiterals('$this is dateTime', ctx(null))).toBe('$this is dateTime');
    });

    it('leaves types outside the decidable tables alone', () => {
      expect(preprocessTypeLiterals('$this is Patient', ctx('Period'))).toBe('$this is Patient');
    });

    it('does not substitute when an iterator function rebinds $this', () => {
      const expression = "coding.where($this is Coding).exists() and $this is dateTime";
      expect(preprocessTypeLiterals(expression, ctx('dateTime'))).toBe(expression);
    });

    it('treats zero-argument exists() as non-rebinding', () => {
      // On a primitive `value` is the element's own value, which is `$this`.
      expect(preprocessTypeLiterals('value.exists() and $this is dateTime', ctx('dateTime')))
        .toBe('$this.exists() and true');
    });

    // Da Vinci RA's ra-3 constrains a valueString by `value.startsWith(…)`.
    it('reads value on a primitive element as the element itself', () => {
      expect(preprocessTypeLiterals("value.startsWith('MeasureReport.group') and code.value = 'value'", ctx('string')))
        .toBe("$this.startsWith('MeasureReport.group') and code.value = 'value'");
      expect(preprocessTypeLiterals('value.exists()', ctx('Identifier'))).toBe('value.exists()');
    });
  });
});

describe("sd-fhirpath-choice-context", () => {
  // SDC 3.0.0 carries sdc-uc-1 on Questionnaire.useContext; the SDC example
  // questionnaire-sdc-profile-example-ussg-fht declares species as CodeableConcept.
  const useContext = {
    code: { system: 'http://terminology.hl7.org/CodeSystem/usage-context-type', code: 'species' },
    valueCodeableConcept: { coding: [{ system: 'http://snomed.info/sct', code: '337915000' }] },
  };

  describe('typeChoiceContext', () => {
    it('names a raw datatype so a type test on its choice is typed', () => {
      const context = typeChoiceContext(useContext, 'value is CodeableConcept', 'Questionnaire.useContext[0]', 'R4');

      expect(context).toMatchObject({ resourceType: 'UsageContext' });
      expect(fhirpath.evaluate(context as object, 'value is CodeableConcept and (value is Range).not()', {}, r4)).toEqual([true]);
    });

    it('leaves contexts alone that test no choice type or whose datatype is unknown', () => {
      expect(typeChoiceContext(useContext, 'value.exists()', 'Questionnaire.useContext[0]', 'R4')).toBe(useContext);
      expect(typeChoiceContext(useContext, 'value is CodeableConcept', 'Questionnaire.item[0]', 'R4')).toBe(useContext);
    });

    it('reads the datatype of an element inside a Bundle entry from its resource', () => {
      const path = 'Bundle.entry[0].resource/*Questionnaire/q*/.useContext[0]';

      expect(typeChoiceContext(useContext, 'value is CodeableConcept', path, 'R4')).toMatchObject({ resourceType: 'UsageContext' });
    });
  });

  // tst-5 on the core example testscript-example-history: the assert carries
  // only responseCode, which is an element of its own and not response[x].
  describe('choiceElementsAt', () => {
    const tst5 = 'extension.exists() or (contentType.count() + expression.count() + headerField.count() + minimumId.count()'
      + ' + navigationLinks.count() + path.count() + requestMethod.count() + resource.count() + responseCode.count()'
      + ' + response.count() + validateProfileId.count() <=1)';
    const assert = { direction: 'response', responseCode: '201', warningOnly: false };

    it('does not read an element named like a typed choice as that choice', () => {
      const isChoice = choiceElementsAt('TestScript.setup.action[3].assert', 'R4');
      const context = prepareElementContext(assert, tst5, isChoice);

      expect(isChoice('response')).toBe(false);
      expect(context).toBe(assert);
      expect(fhirpath.evaluate(context as object, tst5, {}, r4)).toEqual([true]);
    });

    it('keeps reading declared choices and unknown elements leniently', () => {
      const component = { code: { text: 'systolic' }, valueQuantity: { value: 120 } };

      expect(choiceElementsAt('Observation.component[0]', 'R4')('value')).toBe(true);
      expect(prepareElementContext(component, 'value.exists()', choiceElementsAt('Observation.component[0]', 'R4')))
        .toMatchObject({ value: { value: 120 } });
      expect(choiceElementsAt('Observation.component:systolic', 'R4')('value')).toBeUndefined();
    });
  });
});

describe("sd-fhirpath-choice-utils", () => {
  describe('SD FHIRPath choice utilities', () => {
    it('derives primitive and complex choice types from concrete paths', () => {
      expect(deriveChoiceTypeFromConcretePath({
        resourcePath: 'Observation.valueDateTime',
        element: { path: 'Observation.value[x]' },
      })).toBe('dateTime');
      expect(deriveChoiceTypeFromConcretePath({
        resourcePath: 'Observation.valueQuantity',
        element: { path: 'Observation.value[x]' },
      })).toBe('Quantity');
    });

    it('ignores malformed matcher shapes', () => {
      expect(deriveChoiceTypeFromConcretePath({ resourcePath: 42, element: null })).toBeNull();
      expect(resolveChoiceTypeCast('($this as dateTime).exists()', null)).toEqual({
        skip: false,
        expression: '($this as dateTime).exists()',
      });
    });

    it('strips a verified matching cast and skips a mismatching cast', () => {
      const matched = {
        resourcePath: 'Observation.valueDateTime',
        element: { path: 'Observation.value[x]' },
        data: '2026-07-26',
      };

      expect(resolveChoiceTypeCast('($this as dateTime).exists()', matched)).toEqual({
        skip: false,
        expression: '($this).exists()',
      });
      expect(resolveChoiceTypeCast('($this as Quantity).exists()', matched).skip).toBe(true);
    });

    it('normalizes choice aliases inside cyclic arrays without recursing forever', () => {
      const source: unknown[] = [{ valueString: 'first' }];
      source.push(source, { valueString: 'last' });

      const normalized = prepareElementContext(source, 'value.exists()');

      expect(Array.isArray(normalized)).toBe(true);
      const normalizedArray = normalized as unknown[];
      expect(normalizedArray[0]).toEqual({ valueString: 'first', value: 'first' });
      expect(normalizedArray[1]).toBe(normalizedArray);
      expect(normalizedArray[2]).toEqual({ valueString: 'last', value: 'last' });
    });

    it('keeps a choice value that exists through its sidecar alone', () => {
      const absent = { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }] };

      expect(prepareElementContext({ name: 'a', _valueBoolean: absent }, 'value.exists()'))
        .toEqual({ name: 'a', _valueBoolean: absent, _value: absent });
    });

    it('does not add aliases that the expression never references', () => {
      const context = { valueString: 'kept concrete' };

      expect(prepareElementContext(context, 'status.exists()')).toBe(context);
    });

    // CH ELM's TestScripts assert on responseCode; TestScript.test.action.assert
    // is defined by content reference to TestScript.setup.action.assert, where
    // `response` is a code of its own, not a choice.
    it('follows content references before taking a property for a choice value', () => {
      const assert = { direction: 'response', responseCode: '200' };
      expect(prepareElementContext(assert, 'response.count()', choiceElementsAt('TestScript.test[0].action[1].assert', 'R4')))
        .toEqual(assert);
    });

    it('types BackboneElement choice contexts by model definition path for is/as checks', () => {
      const prediction = { probabilityDecimal: 101.0 };
      expect(typeChoiceContext(
        prediction,
        '(probability.exists() and (probability is decimal)) implies ((probability as decimal) <= 100)',
        'RiskAssessment.prediction[0]',
        'R4',
      )).toEqual({
        resourceType: 'RiskAssessment.prediction',
        probabilityDecimal: 101.0,
      });
    });
  });
});

describe("sd-fhirpath-conformance-applicability", () => {
  const url = 'https://synthetic.records.test/StructureDefinition/Patient';
  const elements: ElementDefinition[] = [{ path: 'Bundle', constraint: [{ key: 'synthetic-conforms',
    severity: 'error', human: 'Synthetic conformance check', expression: `entry.resource.conformsTo('${url}')` }] }];
  const patient = { resourceType: 'Patient', id: 'synthetic-patient' };
  const bundle = { resourceType: 'Bundle', entry: [{ resource: patient }, ...Array.from({ length: 24 }, (_, index) => ({
    resource: { resourceType: 'Observation', id: `synthetic-observation-${index}` },
  }))] };

  describe('FHIRPath conformance applicability preparation', () => {
    it('only avoids recursive checks whose resource type is definitively inapplicable', async () => {
      const recursive = vi.fn(async () => true);
      const applicable = vi.fn(async (type: string) => type === 'Patient');
      const check: ProfileConformanceCheck = Object.assign(recursive, { isApplicableTo: applicable });
      const lookup = await precomputeProfileConformance(elements, bundle, check);
      expect(recursive).toHaveBeenCalledTimes(1);
      expect(recursive).toHaveBeenCalledWith(patient, url);
      expect(applicable.mock.calls.map(([type]) => type)).toEqual(['Bundle', 'Patient', 'Observation']);
      expect(lookup?.(patient, url)).toBe(true);
      expect(lookup?.(bundle.entry[1].resource, url)).toBe(false);
    });

    it('retains every recursive check when applicability is unknown', async () => {
      const recursive = vi.fn(async () => undefined);
      const check: ProfileConformanceCheck = Object.assign(recursive, { isApplicableTo: vi.fn(async () => undefined) });
      const lookup = await precomputeProfileConformance(elements, bundle, check);
      expect(recursive).toHaveBeenCalledTimes(26);
      expect(lookup?.(patient, url)).toBeUndefined();
    });

    it('never reuses type or conformance decisions across invocations', async () => {
      const recursive = vi.fn(async () => false);
      const applicable = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      const check: ProfileConformanceCheck = Object.assign(recursive, { isApplicableTo: applicable });
      expect((await precomputeProfileConformance(elements, patient, check))?.(patient, url)).toBe(false);
      expect((await precomputeProfileConformance(elements, patient, check))?.(patient, url)).toBe(false);
      expect(recursive).toHaveBeenCalledTimes(1);
      expect(applicable).toHaveBeenCalledTimes(2);
    });

    it('still observes distinct held resources and true/false outcomes for the same type', async () => {
      const second = { ...patient, id: 'synthetic-patient-2' };
      const recursive = vi.fn(async (resource: Record<string, unknown>) => resource.id === patient.id);
      const check: ProfileConformanceCheck = Object.assign(recursive, { isApplicableTo: vi.fn(async () => true) });
      const lookup = await precomputeProfileConformance(elements, { resourceType: 'Bundle', entry: [
        { resource: patient }, { resource: second },
      ] }, check);
      expect(lookup?.(patient, url)).toBe(true);
      expect(lookup?.(second, url)).toBe(false);
      expect(recursive).toHaveBeenCalledTimes(3);
    });
  });
});

describe("sd-fhirpath-focus-resource", () => {
  // KBV's Impfpass bundles a Patient whose gender carries de.basisprofil's
  // gender-amtlich-de; its invariant reads %resource.gender, which is the
  // Patient's, not the Bundle's.
  const patient = {
    resourceType: 'Patient',
    gender: 'other',
    _gender: { extension: [{ url: 'http://fhir.de/StructureDefinition/gender-amtlich-de', valueCoding: { code: 'X' } }] },
  };
  const bundle = { resourceType: 'Bundle', type: 'document', entry: [{ resource: { resourceType: 'Composition' } }, { resource: patient }] };
  const genderAmtlich = {
    resourceType: 'StructureDefinition',
    url: 'http://fhir.de/StructureDefinition/gender-amtlich-de',
    type: 'Extension',
    snapshot: {
      element: [
        { id: 'Extension', path: 'Extension' },
        {
          id: 'Extension.value[x]',
          path: 'Extension.value[x]',
          type: [{ code: 'Coding' }],
          constraint: [{
            key: 'gender-amtlich-1',
            severity: 'error',
            human: "Die amtliche Differenzierung der Geschlechtsangabe 'other' darf nur gefüllt sein, wenn das Geschlecht 'other' angegeben ist",
            expression: "%resource.where(gender='other').exists()",
          }],
        },
      ],
    },
  } as unknown as StructureDefinition;

  describe('%resource in profile invariants', () => {
    it('finds the resource that contains a node inside a Bundle', () => {
      expect(focusResourceOf(bundle, 'Bundle.entry[1].resource.gender')).toBe(patient);
      expect(focusResourceOf(bundle, 'Bundle.type')).toBe(bundle);
      expect(focusResourceOf(bundle, 'Bundle.entry[1].resource')).toBe(bundle);
      expect(focusResourceOf(bundle, 'Bundle.entry[1].resource', true)).toBe(patient);
    });

    it('shares one per-validation lookup between siblings and nested resources', () => {
      const inner = { resourceType: 'Patient', contact: [{ name: { text: 'a' } }, { name: { text: 'b' } }] };
      const outer = { resourceType: 'Questionnaire', contained: [inner], item: [{ linkId: 'x', item: [{ linkId: 'y' }] }] };
      const contexts = new Map<string, unknown>();
      const read = (path: string) => {
        if (!contexts.has(path)) contexts.set(path, getEvaluationContext(outer, path));
        return contexts.get(path);
      };
      expect(focusResourceOf(outer, 'Questionnaire.contained[0].contact[0].name', false, read)).toBe(inner);
      expect(focusResourceOf(outer, 'Questionnaire.contained[0].contact[1].name', false, read)).toBe(inner);
      expect(focusResourceOf(outer, 'Questionnaire.item[0].item[0].linkId', false, read)).toBe(outer);
      expect(focusResourceOf(outer, 'Questionnaire.contained[0]', false, read)).toBe(outer);
      expect(focusResourceOf(outer, 'Questionnaire.contained[0]', true, read)).toBe(inner);
      expect(resolveTypeLiteralContext(outer, 'Questionnaire.contained[0].contact[1]', null, 'R4', read).resourceType).toBe('Patient');
      expect(resolveTypeLiteralContext(outer, 'Questionnaire.item[0].item[0]', null, 'R4', read).resourceType).toBe('Questionnaire');
    });

    it('evaluates an extension invariant against the resource carrying the extension', async () => {
      const executor = new SDFHIRPathExecutor();
      const extension = { resourceType: 'Extension', ...patient._gender.extension[0] };
      const context = { resource: extension, rootResource: bundle, resourceType: 'Extension', structureDef: genderAmtlich };

      await expect(executor.execute({ ...context, focusResource: patient })).resolves.toEqual([]);
      await expect(executor.execute(context)).resolves.toHaveLength(1);
    });
  });
});

describe("sd-fhirpath-profile-conformance", () => {
  // CH EPR's DocumentReference must conform to IHE MHD's, which the instances
  // inside a ProvideBundle do not declare.
  const MHD_DOCUMENT_REFERENCE = 'https://profiles.ihe.net/ITI/MHD/StructureDefinition/IHE.MHD.Comprehensive.DocumentReference';
  const chMhd = [{
    id: 'DocumentReference',
    path: 'DocumentReference',
    constraint: [{ key: 'ch-mhd', severity: 'error', human: 'conform to MHD', expression: `conformsTo('${MHD_DOCUMENT_REFERENCE}')` }],
  }] as ElementDefinition[];

  describe('conformance established before invariants are evaluated', () => {
    it('checks the resource and the resources it holds against the profiles conformsTo() names', async () => {
      const documentReference = { resourceType: 'DocumentReference', status: 'current' };
      const bundle = { resourceType: 'Bundle', entry: [{ resource: documentReference }, { resource: { resourceType: 'Binary' } }] };
      const check = vi.fn(async (resource: Record<string, unknown>) =>
        (resource.resourceType === 'DocumentReference' ? true : undefined));

      const established = await precomputeProfileConformance(chMhd, bundle, check);

      expect(check).toHaveBeenCalledTimes(3);
      expect(established?.(documentReference, MHD_DOCUMENT_REFERENCE)).toBe(true);
      expect(established?.(bundle, MHD_DOCUMENT_REFERENCE)).toBeUndefined();
    });

    it('checks nothing for invariants that do not call conformsTo()', async () => {
      const check = vi.fn();
      const elements = [{ id: 'Patient', path: 'Patient', constraint: [{ key: 'x', severity: 'error', human: 'x', expression: 'name.exists()' }] }];

      await expect(precomputeProfileConformance(elements as ElementDefinition[], { resourceType: 'Patient' }, check)).resolves.toBeUndefined();
      expect(check).not.toHaveBeenCalled();
    });

    it('requires an established verdict regardless of declared profiles', () => {
      const documentReference = { resourceType: 'DocumentReference', meta: { profile: ['http://fhir.ch/ig/ch-epr-fhir/StructureDefinition/ch-mhd-documentreference-comprehensive'] } };
      const conformsTo = (established?: (resource: object) => boolean | undefined) =>
        createConformsToFunction(established).fn([documentReference], MHD_DOCUMENT_REFERENCE);

      expect(conformsTo(() => true)).toEqual([true]);
      expect(conformsTo(() => false)).toEqual([false]);
      expect(() => conformsTo(() => undefined)).toThrow('could not be established');
      expect(() => conformsTo()).toThrow('could not be established');
    });

    it('visits deeply nested resources once and tolerates shared nodes and cycles', async () => {
      const patient = { resourceType: 'Patient' };
      const wrap = (resource: object) => ({ resourceType: 'Bundle', entry: [{ resource }] });
      const root = { ...wrap(wrap(wrap(patient))), contained: [patient], cycle: {} };
      root.cycle = root;
      const check = vi.fn(async (node: Record<string, unknown>) => node !== patient);
      const lookup = await precomputeProfileConformance(chMhd, root, check);
      expect(check).toHaveBeenCalledTimes(4);
      expect(lookup?.(patient, MHD_DOCUMENT_REFERENCE)).toBe(false);
    });

    it('makes a capture limit explicit for an unvisited node', async () => {
      const patient = { resourceType: 'Patient', meta: { profile: [MHD_DOCUMENT_REFERENCE] } };
      const root = { resourceType: 'Bundle', padding: Array.from({ length: 10_001 }, () => ({})),
        entry: [{ resource: patient }] };
      const lookup = await precomputeProfileConformance(chMhd, root, async () => true);
      expect(() => lookup?.(patient, MHD_DOCUMENT_REFERENCE)).toThrow('capture limit');
      expect(lookup?.(root, MHD_DOCUMENT_REFERENCE)).toBe(true);
    });
  });
});

describe("sd-fhirpath-result-utils", () => {
  describe('constraintPassed', () => {
    it('only accepts a non-empty Boolean true result', () => {
      expect(constraintPassed(true)).toBe(true);
      expect(constraintPassed([true])).toBe(true);
      expect(constraintPassed([true, true])).toBe(true);
    });

    it('rejects false, empty, missing, and non-Boolean results', () => {
      expect(constraintPassed(false)).toBe(false);
      expect(constraintPassed([true, false])).toBe(false);
      expect(constraintPassed([])).toBe(false);
      expect(constraintPassed(undefined)).toBe(false);
      expect(constraintPassed(null)).toBe(false);
      expect(constraintPassed(['true'])).toBe(false);
      expect(constraintPassed({ value: true })).toBe(false);
    });
  });
});

describe("sd-fhirpath-runtime", () => {
  describe('FHIRPath invocation-table boundary', () => {
    it('accepts the validator-owned invocation table', () => {
      const table = createSDFHIRPathInvocationTable({
        rootResource: { resourceType: 'Patient', id: 'p1' },
      });

      expect(toFHIRPathInvocationTable(table)).toBe(table);
    });

    it.each([
      null,
      [],
      { resolve: { fn: 'not-a-function', arity: { 0: [] } } },
      { resolve: { fn: () => [], arity: { one: [] } } },
      { resolve: { fn: () => [], arity: { 1: ['Unsupported'] } } },
    ])('rejects malformed invocation table %j', value => {
      expect(toFHIRPathInvocationTable(value)).toBeUndefined();
    });
  });
});

describe("sd-fhirpath-specialised-root-constraints", () => {
  describe('specialised SD root constraints', () => {
    it('ignores unrelated constraint keys', () => {
      expect(evaluateSpecialisedRootConstraint('other', null)).toBeNull();
    });

    it('handles malformed resources without throwing', () => {
      expect(evaluateSpecialisedRootConstraint('sdf-19', null)).toBe(true);
      expect(evaluateSpecialisedRootConstraint('sdf-19', { url: 42 })).toBe(true);
      expect(evaluateSpecialisedRootConstraint('sdf-19', {
        url: 'http://hl7.org/fhir/StructureDefinition/example',
        differential: { element: [null, { type: [null, { code: 42 }] }] },
        snapshot: 'malformed',
      })).toBe(true);
    });

    it('rejects invalid type codes while skipping malformed siblings', () => {
      expect(evaluateSpecialisedRootConstraint('sdf-19', {
        url: 'http://hl7.org/fhir/StructureDefinition/example',
        differential: {
          element: [
            null,
            { type: [{ code: 'validType' }, { code: 'invalid-type' }] },
          ],
        },
        snapshot: {
          element: [{ type: [{ code: 'BackboneElement.valid' }] }],
        },
      })).toBe(false);
    });

    it('evaluates CodeSystem code uniqueness across nested concepts', () => {
      expect(evaluateSpecialisedRootConstraint('csd-1', {
        resourceType: 'CodeSystem',
        concept: [
          { code: 'parent', concept: [{ code: 'child' }] },
          { code: 'sibling' },
        ],
      })).toBe(true);

      expect(evaluateSpecialisedRootConstraint('csd-1', {
        resourceType: 'CodeSystem',
        concept: [
          { code: 'duplicate' },
          { code: 'parent', concept: [{ code: 'duplicate' }] },
        ],
      })).toBe(false);
    });

    it('checks large flat CodeSystems without generic descendant expansion', () => {
      const concept = Array.from({ length: 50_000 }, (_, index) => ({
        code: `code-${index}`,
      }));

      expect(evaluateSpecialisedRootConstraint('csd-1', {
        resourceType: 'CodeSystem',
        concept,
      })).toBe(true);
    });
  });
});
