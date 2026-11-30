import { describe, expect, it } from 'vitest';
import { ConstraintExpressionCache } from '../constraint-expression-cache.js';
import { SDFHIRPathExpressionCache } from '../sd-fhirpath-expression-cache.js';

// R5/R6 sdf-24 and sdf-25 as published; kept literal so production cannot change the test input.
const sdf24 = "element.where(type.where(code='Reference').exists() and path.endsWith('.reference') and type.targetProfile.exists() and (path.substring(0,$this.path.length()-10) in %context.element.where(type.where(code='CodeableReference').exists()).path)).exists().not()";
const sdf25 = "element.where(type.where(code='CodeableConcept').exists() and path.endsWith('.concept') and binding.exists() and (path.substring(0,$this.path.length()-8) in %context.element.where(type.where(code='CodeableReference').exists()).path)).exists().not()";
const element = (path: string, type: object, extra: object = {}) => ({ id: path, path, type: [type], ...extra });
const snapshot = (...element: object[]) => ({ element: [element[0] ?? {}, ...element.slice(1)] });
const root = element('X', { code: 'Resource' });
const codeableReference = element('X.a', { code: 'CodeableReference' });

describe('sdf-24 and sdf-25', () => {
  for (const cache of [new ConstraintExpressionCache(), new SDFHIRPathExpressionCache()]) {
    it('flags only constraints placed inside a CodeableReference in ' + cache.constructor.name, () => {
      const check = (expression: string, context: object) => cache.getOrCompile(expression, 'R6')!(context, { resource: {} });
      const target = element('X.a.reference', { code: 'Reference', targetProfile: ['http://x'] });
      const binding = element('X.a.concept', { code: 'CodeableConcept' }, { binding: { strength: 'required' } });
      expect(check(sdf24, snapshot(root, codeableReference, target))).toEqual([false]);
      expect(check(sdf25, snapshot(root, codeableReference, binding))).toEqual([false]);
      const plain = element('X.a', { code: 'Reference' });
      expect(check(sdf24, snapshot(root, plain, target))).toEqual([true]);
      expect(check(sdf25, snapshot(root, plain, binding))).toEqual([true]);
      expect(check(sdf24, snapshot(root, codeableReference, element('X.a.reference', { code: 'Reference' })))).toEqual([true]);
    });
  }
});
