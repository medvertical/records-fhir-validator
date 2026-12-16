import { describe, expect, it } from 'vitest';
import fhirpath from 'fhirpath';
import fhirpathR4 from 'fhirpath/fhir-context/r4/index.js';
import fhirpathR5 from 'fhirpath/fhir-context/r5/index.js';
import { preprocessTypeLiterals } from '../fhirpath-type-preprocessor';
import { SDFHIRPathCollectedEvaluationPlanBuilder } from '../sd-fhirpath-collected-evaluation-plan-builder';
import type { SDFHIRPathEvaluationScope } from '../sd-fhirpath-evaluation-scope';

const ctx = (
  elementType: string | null,
  resourceType = 'AppointmentResponse',
  fhirVersion?: 'R4' | 'R5' | 'R6',
) => ({ elementType, resourceType, rootResourceType: resourceType, ...(fhirVersion ? { fhirVersion } : {}) });

// NO Basis' inv-1 reads a Reference's uri type as `actor.type.value`; the
// reference validator takes that as the uri itself, fhirpath.js as nothing.
describe('`value` read from a primitive the context reaches by path', () => {
  it('becomes the primitive itself outside function arguments', () => {
    expect(preprocessTypeLiterals(
      "extension.where(url = 'http://hl7.no/fhir/StructureDefinition/no-basis-shortnotice').value.exists() and actor.type.value = 'Patient'",
      ctx('AppointmentResponse'),
    )).toBe("extension.where(url = 'http://hl7.no/fhir/StructureDefinition/no-basis-shortnotice').value.exists() and actor.type = 'Patient'");
    expect(preprocessTypeLiterals('birthDate.value < today()', ctx('Patient', 'Patient'))).toBe('birthDate < today()');
  });

  it('keeps the value of complex types, choices, literals and iteration items', () => {
    for (const [expression, type] of [
      ['valueQuantity.value > 5', 'Observation'],
      ['identifier.value.exists()', 'Patient'],
      ["code.text = 'type.value'", 'Observation'],
      ['participant.where(actor.type.value = 1).exists()', 'Appointment'],
    ] as const) {
      expect(preprocessTypeLiterals(expression, ctx(type, type))).toBe(expression);
    }
  });
});

describe('System primitive `as` casts', () => {
  it('rewrites System primitive `as` operators and `.as(...)` calls outside literals while preserving `as Date`', () => {
    expect(preprocessTypeLiterals(
      "(address.line[0].extension('http://hl7.org/fhir/StructureDefinition/iso21090-ADXP-streetName').value as String) = 'Musterstr.'",
      ctx('Patient', 'Patient'),
    )).toBe("(address.line[0].extension('http://hl7.org/fhir/StructureDefinition/iso21090-ADXP-streetName').value.ofType(String)) = 'Musterstr.'");

    expect(preprocessTypeLiterals('x as System.String and y.as(Integer) and z as Boolean and dt as DateTime', ctx('Patient', 'Patient')))
      .toBe('x.ofType(String) and y.ofType(Integer) and z.ofType(Boolean) and dt.ofType(DateTime)');

    expect(preprocessTypeLiterals("text = 'value as String' and d as Date", ctx('Observation', 'Observation')))
      .toBe("text = 'value as String' and d as Date");
  });

  it('evaluates rewritten System primitive casts against FHIR extensions and literals', () => {
    const patient = {
      resourceType: 'Patient',
      address: [{
        line: ['Musterstr. 1'],
        _line: [{
          extension: [
            { url: 'http://hl7.org/fhir/StructureDefinition/iso21090-ADXP-streetName', valueString: 'Musterstr.' },
            { url: 'http://example.org/flag', valueBoolean: true },
          ],
        }],
      }],
    };
    const kbvExpr = preprocessTypeLiterals(
      "(address.line[0].extension('http://hl7.org/fhir/StructureDefinition/iso21090-ADXP-streetName').value as String) = 'Musterstr.'",
      ctx('Patient', 'Patient'),
    );
    expect(fhirpath.evaluate(patient, kbvExpr, undefined, fhirpathR4)).toEqual([true]);

    const literalExpr = preprocessTypeLiterals("'hello' as String", ctx('Patient', 'Patient'));
    expect(fhirpath.evaluate(patient, literalExpr, undefined, fhirpathR4)).toEqual(['hello']);

    const mismatchExpr = preprocessTypeLiterals(
      "address.line[0].extension('http://example.org/flag').value as String",
      ctx('Patient', 'Patient'),
    );
    expect(fhirpath.evaluate(patient, mismatchExpr, undefined, fhirpathR4)).toEqual([]);

    const r5Raw = "(address.line[0].extension('http://hl7.org/fhir/StructureDefinition/iso21090-ADXP-streetName').value as String) = 'Musterstr.'";
    const r5Unrewritten = preprocessTypeLiterals(r5Raw, ctx('Patient', 'Patient', 'R5'));
    expect(r5Unrewritten).toBe(r5Raw);
    expect(fhirpath.evaluate(patient, r5Unrewritten, undefined, fhirpathR5)).toEqual([]);

    const r5Lowercase = preprocessTypeLiterals(
      "(address.line[0].extension('http://hl7.org/fhir/StructureDefinition/iso21090-ADXP-streetName').value as string) = 'Musterstr.'",
      ctx('Patient', 'Patient', 'R5'),
    );
    expect(fhirpath.evaluate(patient, r5Lowercase, undefined, fhirpathR5)).toEqual([true]);
  });

  it('propagates scope.fhirVersion when building collected root constraint evaluation plans', () => {
    const builder = new SDFHIRPathCollectedEvaluationPlanBuilder();
    const collected = {
      elementPath: 'Patient',
      constraint: {
        key: 'pat-de-kbv-1',
        severity: 'error' as const,
        human: 'street name check',
        expression: "(address.line[0].extension('http://hl7.org/fhir/StructureDefinition/iso21090-ADXP-streetName').value as String) = 'Musterstr.'",
      },
      isRootConstraint: true,
      minCardinality: 0,
      elementTypes: [],
    };
    const makeScope = (fhirVersion: 'R4' | 'R5'): SDFHIRPathEvaluationScope => ({
      resource: { resourceType: 'Patient' },
      rootResource: { resourceType: 'Patient' },
      resourceType: 'Patient',
      userInvocationTable: {},
      fhirVersion,
    });

    const r4Target = builder.build(collected, makeScope('R4')).resolveTargets()[0];
    expect(r4Target?.expression).toContain('.value.ofType(String)');

    const r5Target = builder.build(collected, makeScope('R5')).resolveTargets()[0];
    expect(r5Target?.expression).toBe(collected.constraint.expression);
  });
});
