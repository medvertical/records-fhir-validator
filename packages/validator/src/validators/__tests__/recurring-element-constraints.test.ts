import { describe, expect, it } from 'vitest';
import type { ElementDefinition } from '../../core/structure-definition-types.js';
import { ConstraintValidator } from '../constraint-validator.js';
import { ConstraintExpressionCache } from '../constraint-expression-cache.js';
import { SDFHIRPathExpressionCache } from '../sd-fhirpath-expression-cache.js';

// Keep the published expression literal here so a change to production cannot change the test input.
const expression = "defineVariable('sc', code).property.all((code = 'alternateCode') implies defineVariable('ac', value).%resource.repeat(concept).where(code = %ac).exists(property.where(code = 'alternateCode').value = %sc))";
const codeSystem: ElementDefinition[] = [
  { path: 'CodeSystem.concept', type: [{ code: 'BackboneElement' }], constraint: [{
    key: 'csd-6', severity: 'error', human: 'Alternate codes must be reciprocal', expression,
  }] },
  { path: 'CodeSystem.concept.concept', contentReference: '#CodeSystem.concept' },
];
const url = 'http://hl7.org/fhir/StructureDefinition/CodeSystem';
const alt = (to: string) => ({ code: 'alternateCode', valueCode: to });

describe('R6 csd-6 compilation', () => {
  for (const cache of [new ConstraintExpressionCache(), new SDFHIRPathExpressionCache()]) {
    it('resolves value[x] and searches only the owning CodeSystem in ' + cache.constructor.name, () => {
      const compiled = cache.getOrCompile(expression, 'R6')!;
      const a = { code: 'A', property: [alt('B')] };
      const b = { code: 'B', property: [alt('A')] };
      const resource = { resourceType: 'CodeSystem', concept: [a, { code: 'parent', concept: [b] }] };
      const env = { resource, rootResource: { resourceType: 'Bundle', entry: [{ resource }] } };
      expect(compiled(a, env)).toEqual([true]);
      expect(compiled(b, env)).toEqual([true]);
      expect(compiled({ code: 'C', property: [{ code: 'unrelated', valueCode: 'B' }] }, env)).toEqual([true]);
      // implies with an absent code: as published, a missing reciprocal still fails.
      expect(compiled({ code: 'C', property: [{ valueCode: 'B' }] }, env)).toEqual([false]);
      // A code with only an extension compares as empty, which implies also checks.
      const absent = { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }] };
      expect(compiled({ code: 'C', property: [{ _code: absent, valueCode: 'B' }] }, env)).toEqual([false]);
      b.property[0].valueCode = 'a';
      expect(compiled(a, env)).toEqual([false]);
      expect(compiled(b, env)).toEqual([false]);
      expect(compiled(a, { ...env, resource: { resourceType: 'CodeSystem', concept: [a] } })).toEqual([false]);
    });
  }
});

describe('constraints on a recurring element', () => {
  it('reports csd-6 at the nested concept with an unreciprocated alternate code', async () => {
    const validator = new ConstraintValidator();
    const resource = { resourceType: 'CodeSystem', concept: [
      { code: 'parent', concept: [{ code: 'middle', concept: [{ code: 'a', property: [alt('b')] }] }] },
      { code: 'b' },
    ] };
    const issues = await validator.validate(resource, codeSystem, url, { fhirVersion: 'R6' });
    expect(issues.map(x => [x.ruleId, x.path])).toEqual([['csd-6', 'CodeSystem.concept[0].concept[0].concept[0]']]);
    Object.assign(resource.concept[1], { property: [alt('a')] });
    expect(await validator.validate(resource, codeSystem, url, { fhirVersion: 'R6' })).toEqual([]);
  });

  it('evaluates a profile constraint that uses the same key with another expression', async () => {
    const changed = [{ ...codeSystem[0], constraint: [{ ...codeSystem[0].constraint![0], expression: 'false' }] }];
    const issues = await new ConstraintValidator().validate(
      { resourceType: 'CodeSystem', concept: [{ code: 'A' }] }, changed, url, { fhirVersion: 'R6' });
    expect(issues.map(x => x.ruleId)).toEqual(['csd-6']);
  });

  it('reports vsd-6 at a nested expansion entry', async () => {
    const valueSet: ElementDefinition[] = [
      { path: 'ValueSet.expansion.contains', type: [{ code: 'BackboneElement' }], constraint: [{
        key: 'vsd-6', severity: 'error', human: 'SHALL have a code or a display',
        expression: 'code.exists() or display.exists()',
      }] },
      { path: 'ValueSet.expansion.contains.contains', contentReference: '#ValueSet.expansion.contains' },
    ];
    const resource = { resourceType: 'ValueSet', expansion: { contains: [
      { system: 'http://x', code: 'a', contains: [{ system: 'http://x' }] },
    ] } };
    const issues = await new ConstraintValidator().validate(
      resource, valueSet, 'http://hl7.org/fhir/StructureDefinition/ValueSet', { fhirVersion: 'R4' });
    expect(issues.map(x => [x.ruleId, x.path])).toEqual([['vsd-6', 'ValueSet.expansion.contains[0].contains[0]']]);
  });

  it('keeps a reference to another branch unchanged', async () => {
    const elements: ElementDefinition[] = [
      { path: 'Observation.referenceRange', type: [{ code: 'BackboneElement' }], constraint: [{
        key: 'test-1', severity: 'error', human: 'never', expression: 'false',
      }] },
      { path: 'Observation.component.referenceRange', contentReference: '#Observation.referenceRange' },
    ];
    const issues = await new ConstraintValidator().validate(
      { resourceType: 'Observation', component: [{ referenceRange: [{ text: 'x' }] }] },
      elements, 'http://hl7.org/fhir/StructureDefinition/Observation', { fhirVersion: 'R4' });
    expect(issues).toEqual([]);
  });

  it('leaves an absolute reference, which names another definition, as stock', async () => {
    const elements: ElementDefinition[] = [
      { path: 'Questionnaire.item', type: [{ code: 'BackboneElement' }], constraint: [{
        key: 'prof-1', severity: 'error', human: 'profile only', expression: 'false',
      }] },
      { path: 'Questionnaire.item.item', contentReference: 'http://hl7.org/fhir/StructureDefinition/Questionnaire#Questionnaire.item' },
    ];
    const issues = await new ConstraintValidator().validate(
      { resourceType: 'Questionnaire', item: [{ linkId: 'a', item: [{ linkId: 'b' }] }] },
      elements, 'http://example.org/StructureDefinition/q', { fhirVersion: 'R4' });
    expect(issues.map(x => x.path)).toEqual(['Questionnaire.item[0]']);
  });

  it('keeps a reference to another branch as stock when the snapshot also recurs', async () => {
    const elements: ElementDefinition[] = [
      { path: 'ValueSet.compose.include', type: [{ code: 'BackboneElement' }] },
      { path: 'ValueSet.compose.include.concept', type: [{ code: 'BackboneElement' }], constraint: [{
        key: 'test-2', severity: 'error', human: 'never', expression: 'false',
      }] },
      { path: 'ValueSet.compose.exclude', contentReference: '#ValueSet.compose.include' },
      { path: 'ValueSet.expansion.contains', type: [{ code: 'BackboneElement' }] },
      { path: 'ValueSet.expansion.contains.contains', contentReference: '#ValueSet.expansion.contains' },
    ];
    const issues = await new ConstraintValidator().validate(
      { resourceType: 'ValueSet', compose: { exclude: [{ system: 'http://x', concept: [{ code: 'a' }] }] } },
      elements, 'http://hl7.org/fhir/StructureDefinition/ValueSet', { fhirVersion: 'R4' });
    expect(issues).toEqual([]);
  });

  const contains = (rule?: { key: string; expression: string }): ElementDefinition[] => [
    { path: 'ValueSet.expansion.contains', type: [{ code: 'BackboneElement' }],
      constraint: rule ? [{ severity: 'error', human: rule.key, ...rule }] : [] },
    { path: 'ValueSet.expansion.contains.contains', contentReference: '#ValueSet.expansion.contains' },
  ];
  const valueSetUrl = 'http://hl7.org/fhir/StructureDefinition/ValueSet';

  it('follows a definition changed in place between validations', async () => {
    const validator = new ConstraintValidator();
    const elements = contains();
    const resource = { resourceType: 'ValueSet', expansion: { contains: [{ display: 'a', contains: [{ code: 'b' }] }] } };
    expect(await validator.validate(resource, elements, valueSetUrl, { fhirVersion: 'R4' })).toEqual([]);
    elements[0].constraint = [{ key: 'p-1', severity: 'error', human: 'display', expression: 'display.exists()' }];
    const issues = await validator.validate(resource, elements, valueSetUrl, { fhirVersion: 'R4' });
    expect(issues.map(x => [x.ruleId, x.path])).toEqual([['p-1', 'ValueSet.expansion.contains[0].contains[0]']]);
    elements[0].constraint = [];
    expect(await validator.validate(resource, elements, valueSetUrl, { fhirVersion: 'R4' })).toEqual([]);
  });

  it('evaluates a nested copy with the referenced element type', async () => {
    const resource = { resourceType: 'ValueSet', expansion: { contains: [
      { code: 'a', contains: [{ code: 'b', contains: [{ code: 'c' }] }] },
    ] } };
    const issues = await new ConstraintValidator().validate(resource,
      contains({ key: 'p-2', expression: "%context.type().name = 'BackboneElement'" }), valueSetUrl, { fhirVersion: 'R4' });
    expect(issues).toEqual([]);
  });

  it('finishes on input that contains itself', async () => {
    const concept: Record<string, unknown> = { code: 'a' };
    concept.concept = [concept];
    const issues = await new ConstraintValidator().validate(
      { resourceType: 'CodeSystem', concept: [concept] }, codeSystem, url, { fhirVersion: 'R6' });
    expect(issues).toEqual([]);
  });

  it('gives a nested copy the referenced type when only the copy has rules', async () => {
    const elements: ElementDefinition[] = [
      { path: 'ValueSet.expansion.contains', type: [{ code: 'BackboneElement' }] },
      { path: 'ValueSet.expansion.contains.contains', contentReference: '#ValueSet.expansion.contains', constraint: [{
        key: 'p-4', severity: 'error', human: 'type', expression: "%context.type().name = 'BackboneElement'",
      }] },
    ];
    const resource = { resourceType: 'ValueSet', expansion: { contains: [
      { code: 'a', contains: [{ code: 'b', contains: [{ code: 'c' }] }] },
    ] } };
    expect(await new ConstraintValidator().validate(resource, elements, valueSetUrl, { fhirVersion: 'R4' })).toEqual([]);
  });

  it('still checks the usable rules beside a malformed rule', async () => {
    const elements = contains({ key: 'p-5', expression: 'false' });
    elements[0].constraint = [null as never, ...elements[0].constraint!];
    const resource = { resourceType: 'ValueSet', expansion: { contains: [{ code: 'a', contains: [{ code: 'b' }] }] } };
    const issues = await new ConstraintValidator().validate(resource, elements, valueSetUrl, { fhirVersion: 'R4' });
    expect(issues.map(x => [x.ruleId, x.path])).toEqual([
      ['p-5', 'ValueSet.expansion.contains[0]'], ['p-5', 'ValueSet.expansion.contains[0].contains[0]']]);
  });

  it('still checks the usable definitions beside a malformed entry', async () => {
    const elements = [null, ...contains({ key: 'p-3', expression: 'false' })] as unknown as ElementDefinition[];
    const issues = await new ConstraintValidator().validate(
      { resourceType: 'ValueSet', expansion: { contains: [{ code: 'a' }] } }, elements, valueSetUrl, { fhirVersion: 'R4' });
    expect(issues.map(x => [x.ruleId, x.path])).toEqual([['p-3', 'ValueSet.expansion.contains[0]']]);
  });
});
