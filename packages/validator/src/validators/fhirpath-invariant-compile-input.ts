import { rewriteCollectionTypeOperators } from './fhirpath-as-operator-rewrite.js';
import { rewritePrimitiveComparisons } from './fhirpath-primitive-comparison.js';

/** R6 csd-6 as published; the only core invariant that writes `.%resource`. */
export const R6_CSD_6 = "defineVariable('sc', code).property.all((code = 'alternateCode') implies "
  + "defineVariable('ac', value).%resource.repeat(concept).where(code = %ac)"
  + ".exists(property.where(code = 'alternateCode').value = %sc))";

/**
 * csd-6 as fhirpath.js can run it. It cannot parse `.%resource`, and evaluates
 * both sides of `implies`, which would search the whole CodeSystem for every
 * property. Filtering first keeps the result: `implies` evaluates its right
 * side when the left is true or empty, and `allTrue()` keeps exactly those.
 */
const CSD_6_COMPILED = "defineVariable('sc', code).property.where((code = 'alternateCode').allTrue())"
  + ".all(defineVariable('ac', value).select(%resource).repeat(concept).where(code = %ac)"
  + ".exists(property.where(code = 'alternateCode').value = %sc))";

/**
 * R5/R6 sdf-24 and sdf-25 as published, and as fhirpath.js can run them
 * quickly. It evaluates both sides of `and`, so each element would rebuild the
 * list of CodeableReference paths. Splitting `where(A and B)` into
 * `where(A).where(B)` selects the same elements and builds it only for those
 * that pass A.
 */
const SPLIT_WHERE = new Map([
  ["element.where(type.where(code='Reference').exists() and path.endsWith('.reference') and type.targetProfile.exists()"
    + " and (path.substring(0,$this.path.length()-10) in %context.element.where(type.where(code='CodeableReference').exists()).path))"
    + ".exists().not()",
  "element.where(type.where(code='Reference').exists() and path.endsWith('.reference') and type.targetProfile.exists())"
    + ".where(path.substring(0,$this.path.length()-10) in %context.element.where(type.where(code='CodeableReference').exists()).path)"
    + ".exists().not()"],
  ["element.where(type.where(code='CodeableConcept').exists() and path.endsWith('.concept') and binding.exists()"
    + " and (path.substring(0,$this.path.length()-8) in %context.element.where(type.where(code='CodeableReference').exists()).path))"
    + ".exists().not()",
  "element.where(type.where(code='CodeableConcept').exists() and path.endsWith('.concept') and binding.exists())"
    + ".where(path.substring(0,$this.path.length()-8) in %context.element.where(type.where(code='CodeableReference').exists()).path)"
    + ".exists().not()"],
]);

/**
 * The input both invariant caches give fhirpath.compile. csd-6 also resolves
 * `property.value[x]` only when fhirpath.js knows the element type.
 */
export function invariantCompileInput(expression: string, fhirVersion: string) {
  const csd6 = fhirVersion === 'R6' && expression === R6_CSD_6;
  const parseable = csd6 ? CSD_6_COMPILED : SPLIT_WHERE.get(expression) ?? expression;
  const rewritten = rewritePrimitiveComparisons(rewriteCollectionTypeOperators(parseable));
  return csd6 ? { base: 'CodeSystem.concept', expression: rewritten } : rewritten;
}
