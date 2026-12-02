import { describe, expect, it } from 'vitest';
import fhirpath from 'fhirpath';
import { getFhirPathModel } from '../core/fhirpath-context';
import {
  aggregateFunction,
  conformsToFunction,
  createBoundaryFunction,
  descendantsFunction,
  createMemberOfFunction,
  highBoundaryFunction,
  htmlChecksFunction,
  lowBoundaryFunction,
  resolveFunction,
  subsetOfFunction,
  supersetOfFunction,
} from './fhirpath-custom-functions';
import { DecimalSourceUnavailableError, FhirPathDecimalInput } from './fhirpath-decimal-input';
import { ValueSetCache } from './valueset-cache';
import { ProfileConformanceUnavailableError } from './fhirpath-conforms-to';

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
