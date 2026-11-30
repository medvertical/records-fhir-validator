import { describe, expect, it, vi } from 'vitest';
import {
  LOINC_PROPERTY_SPECS,
  isLoincPanel,
  validateLoincObservationInstance,
} from '../loinc-clinical-rules';
import {
  areUcumUnitsCompatible,
  checkExampleUcumCompatibility,
} from '../loinc-property-specs';
import {
  LOINC_SYSTEM,
  UCUM_SYSTEM,
  type LoincConceptInfo,
  type TxKnowledgeLookupClient,
} from '../tx-knowledge-lookup';

function createStubLookup(loinc: Record<string, LoincConceptInfo>): TxKnowledgeLookupClient {
  return {
    clear: vi.fn(),
    lookupLoinc: vi.fn(async (code: string) => loinc[code] ?? null),
    lookupSnomed: vi.fn(async () => null),
    isSnomedLateralizable: vi.fn(async () => null),
  } as unknown as TxKnowledgeLookupClient;
}

const bpComponents = [
  {
    code: { coding: [{ system: LOINC_SYSTEM, code: '8480-6', display: 'Systolic blood pressure' }] },
    valueQuantity: { value: 120, system: UCUM_SYSTEM, code: 'mm[Hg]' },
  },
  {
    code: { coding: [{ system: LOINC_SYSTEM, code: '8462-4', display: 'Diastolic blood pressure' }] },
    valueQuantity: { value: 80, system: UCUM_SYSTEM, code: 'mm[Hg]' },
  },
];

const bpComponentLookups: Record<string, LoincConceptInfo> = {
  '8480-6': {
    code: '8480-6',
    display: 'Systolic blood pressure',
    property: 'LP6847-0',
    scale: 'LP7753-9',
    unitsRequired: true,
    exampleUcumUnits: 'mm[Hg]',
  },
  '8462-4': {
    code: '8462-4',
    display: 'Diastolic blood pressure',
    property: 'LP6847-0',
    scale: 'LP7753-9',
    unitsRequired: true,
    exampleUcumUnits: 'mm[Hg]',
  },
};

describe('FP-2: LOINC panel detection across Termbox and tx.fhir.org shapes', () => {
  it('accepts 85354-9 BP panel with component[] under Health Samurai Termbox $lookup shape', async () => {
    const lookup = createStubLookup({
      ...bpComponentLookups,
      '85354-9': {
        code: '85354-9',
        display: 'Blood pressure panel with all children optional',
        property: 'LP6769-6',
        scale: 'LP7753-9',
        orderObs: 'Order',
        loincClass: 'LP31904-3',
        loincClasses: ['LP31904-3', 'LP7787-7'],
        unitsRequired: false,
      },
    });

    const issues = await validateLoincObservationInstance({
      resourceType: 'Observation',
      code: { coding: [{ system: LOINC_SYSTEM, code: '85354-9' }] },
      component: bpComponents,
    }, lookup, undefined, 'R4');

    expect(issues).toEqual([]);
  });

  it('accepts 85354-9 BP panel when Termbox returns CLIN before PANEL.VITALS in CLASS', async () => {
    const info: LoincConceptInfo = {
      code: '85354-9',
      display: 'Blood pressure panel with all children optional',
      property: 'LP6769-6',
      scale: 'LP7753-9',
      orderObs: 'Order',
      loincClass: 'LP7787-7',
      loincClasses: ['LP7787-7', 'LP31904-3'],
      unitsRequired: false,
    };
    expect(isLoincPanel(info)).toBe(true);
  });

  it('accepts 85354-9 BP panel under tx.fhir.org $lookup shape (PanelType=Panel, CLASS=PANEL.VITALS)', async () => {
    const lookup = createStubLookup({
      ...bpComponentLookups,
      '85354-9': {
        code: '85354-9',
        display: 'Blood pressure panel with all children optional',
        property: 'LP6769-6',
        scale: 'LP7753-9',
        orderObs: 'Order',
        panelType: 'Panel',
        loincClass: 'PANEL.VITALS',
        loincClasses: ['PANEL.VITALS'],
        unitsRequired: false,
      },
    });

    const issues = await validateLoincObservationInstance({
      resourceType: 'Observation',
      code: { coding: [{ system: LOINC_SYSTEM, code: '85354-9' }] },
      component: bpComponents,
    }, lookup, undefined, 'R4');

    expect(issues).toEqual([]);
  });

  it('still flags 88262-1 blood culture panel carrying direct valueCodeableConcept with no component[] (Termbox & tx.fhir.org)', async () => {
    const shapes: LoincConceptInfo[] = [
      {
        code: '88262-1',
        display: 'Gram positive blood culture panel by Probe in Positive blood culture',
        property: 'LP6769-6',
        scale: 'LP7747-1',
        orderObs: 'Order',
        loincClass: 'LP7835-4',
        loincClasses: ['LP7835-4'],
        unitsRequired: false,
      },
      {
        code: '88262-1',
        display: 'Gram positive blood culture panel by Probe in Positive blood culture',
        property: 'LP6769-6',
        scale: 'LP7747-1',
        orderObs: 'Order',
        panelType: 'Panel',
        loincClass: 'PANEL.MICRO',
        unitsRequired: false,
      },
    ];

    for (const info of shapes) {
      const lookup = createStubLookup({ '88262-1': info });
      const issues = await validateLoincObservationInstance({
        resourceType: 'Observation',
        code: { coding: [{ system: LOINC_SYSTEM, code: '88262-1' }] },
        valueCodeableConcept: { text: 'Positive' },
      }, lookup, undefined, 'R4');

      expect(issues.map(i => [i.severity, i.code])).toEqual([
        ['warning', 'tx-knowledge-loinc-panel-value'],
      ]);
    }
  });

  it('flags empty panel without component[] or hasMember[] and non-panel order-only code', async () => {
    const lookup = createStubLookup({
      '85354-9': {
        code: '85354-9',
        display: 'Blood pressure panel with all children optional',
        property: 'LP6769-6',
        scale: 'LP7753-9',
        orderObs: 'Order',
        loincClass: 'LP31904-3',
        unitsRequired: false,
      },
      '99999-9': {
        code: '99999-9',
        display: 'Synthetic order-only test',
        property: 'LP6827-2',
        scale: 'LP7753-9',
        orderObs: 'Order',
        loincClass: 'CHEM',
        unitsRequired: false,
      },
    });

    const emptyPanel = await validateLoincObservationInstance({
      resourceType: 'Observation',
      code: { coding: [{ system: LOINC_SYSTEM, code: '85354-9' }] },
    }, lookup, undefined, 'R4');
    expect(emptyPanel.map(i => i.code)).toEqual(['tx-knowledge-loinc-panel-empty']);

    const orderOnly = await validateLoincObservationInstance({
      resourceType: 'Observation',
      code: { coding: [{ system: LOINC_SYSTEM, code: '99999-9' }] },
      valueQuantity: { value: 5, system: UCUM_SYSTEM, code: 'mg/dL' },
    }, lookup, undefined, 'R4');
    expect(orderOnly.map(i => i.code)).toEqual(['tx-knowledge-loinc-order-only']);
  });
});

describe('FP-3: Verified LOINC_PROPERTY_SPECS LP Part codes', () => {
  it('accepts 3173-2 aPTT in seconds (LP6879-3 = Time) and rejects velocity units', async () => {
    const lookup = createStubLookup({
      '3173-2': {
        code: '3173-2',
        display: 'aPTT in Blood by Coagulation assay',
        property: 'LP6879-3',
        scale: 'LP7753-9',
        orderObs: 'Both',
        unitsRequired: true,
        exampleUcumUnits: 's',
      },
    });

    const ok = await validateLoincObservationInstance({
      resourceType: 'Observation',
      code: { coding: [{ system: LOINC_SYSTEM, code: '3173-2' }] },
      valueQuantity: { value: 25.6, system: UCUM_SYSTEM, code: 's' },
    }, lookup, undefined, 'R4');
    expect(ok).toEqual([]);

    const bad = await validateLoincObservationInstance({
      resourceType: 'Observation',
      code: { coding: [{ system: LOINC_SYSTEM, code: '3173-2' }] },
      valueQuantity: { value: 25.6, system: UCUM_SYSTEM, code: 'm/s' },
    }, lookup, undefined, 'R4');
    expect(bad.map(i => [i.severity, i.code])).toEqual([
      ['warning', 'tx-knowledge-loinc-unit-incompatible'],
    ]);
  });

  it('maps repaired authoritative LOINC Property LP codes and omits ambiguous Ratio LP6852-0', () => {
    expect(LOINC_PROPERTY_SPECS['LP6879-3']).toMatchObject({ abbrev: 'Time', canonicalUnit: 's' });
    expect(LOINC_PROPERTY_SPECS['LP6888-4']).toMatchObject({ abbrev: 'Vel', canonicalUnit: 'm/s' });
    expect(LOINC_PROPERTY_SPECS['LP6893-4']).toMatchObject({ abbrev: 'Vol', canonicalUnit: 'L' });
    expect(LOINC_PROPERTY_SPECS['LP6880-1']).toMatchObject({ abbrev: 'TimeDif', canonicalUnit: 's' });
    expect(LOINC_PROPERTY_SPECS['LP6872-8']).toMatchObject({ abbrev: 'Temp', canonicalUnit: 'Cel' });
    expect(LOINC_PROPERTY_SPECS['LP6847-0']).toMatchObject({ abbrev: 'Pres', canonicalUnit: 'mm[Hg]' });
    expect(LOINC_PROPERTY_SPECS['LP6845-4']).toMatchObject({ abbrev: 'PPres', canonicalUnit: 'mm[Hg]' });
    expect(LOINC_PROPERTY_SPECS['LP6866-0']).toMatchObject({ abbrev: 'SFr', canonicalUnit: '1' });
    expect(LOINC_PROPERTY_SPECS['LP6891-8']).toMatchObject({ abbrev: 'VFr', canonicalUnit: '1' });
    expect(LOINC_PROPERTY_SPECS['LP6834-8']).toMatchObject({ abbrev: 'MRto', canonicalUnit: '1' });
    expect(LOINC_PROPERTY_SPECS['LP6868-6']).toMatchObject({ abbrev: 'SRto', canonicalUnit: '1' });
    expect(LOINC_PROPERTY_SPECS['LP6833-0']).toMatchObject({ abbrev: 'MRat', canonicalUnit: 'g/s' });
    expect(LOINC_PROPERTY_SPECS['LP6867-8']).toMatchObject({ abbrev: 'SRat', canonicalUnit: 'mol/s' });
    expect(LOINC_PROPERTY_SPECS['LP6895-9']).toMatchObject({ abbrev: 'VRat', canonicalUnit: 'L/s' });
    expect(LOINC_PROPERTY_SPECS['LP70220-6']).toMatchObject({ abbrev: 'LsCnc', canonicalUnit: '[pH]' });
    expect(LOINC_PROPERTY_SPECS['LP6782-9']).toMatchObject({ abbrev: 'Area', canonicalUnit: 'm2' });
    expect(LOINC_PROPERTY_SPECS['LP6810-8']).toMatchObject({ abbrev: 'EntVol', canonicalUnit: 'L' });

    // Corrupted / non-property LP codes removed
    expect(LOINC_PROPERTY_SPECS['LP6873-6']).toBeUndefined();
    expect(LOINC_PROPERTY_SPECS['LP6871-0']).toBeUndefined();
    expect(LOINC_PROPERTY_SPECS['LP6842-1']).toBeUndefined();
    expect(LOINC_PROPERTY_SPECS['LP6832-2']).toBeUndefined();
    expect(LOINC_PROPERTY_SPECS['LP6862-9']).toBeUndefined();
    expect(LOINC_PROPERTY_SPECS['LP6863-7']).toBeUndefined();
    expect(LOINC_PROPERTY_SPECS['LP6882-7']).toBeUndefined();
    // Ambiguous Ratio omitted so BMI kg/m2 passes cleanly
    expect(LOINC_PROPERTY_SPECS['LP6852-0']).toBeUndefined();
  });
});

describe('FN-1: Urine pH (5803-2, LP70220-6 LsCnc) picoHenry "pH" vs "[pH]"', () => {
  const lookup = createStubLookup({
    '5803-2': {
      code: '5803-2',
      display: 'pH of Urine by Test strip',
      property: 'LP70220-6',
      scale: 'LP436123-6',
      orderObs: 'Both',
      unitsRequired: true,
      exampleUcumUnits: '[pH]',
    },
  });

  it('flags UCUM "pH" (picoHenry inductance) on valueQuantity without cascading identical unit onto referenceRange, and still flags referenceRange when valueQuantity is absent', async () => {
    const withValue = await validateLoincObservationInstance({
      resourceType: 'Observation',
      code: { coding: [{ system: LOINC_SYSTEM, code: '5803-2' }] },
      valueQuantity: { value: 6.0, unit: '[pH]', system: UCUM_SYSTEM, code: 'pH' },
      referenceRange: [{
        low: { value: 4.5, unit: '[pH]', system: UCUM_SYSTEM, code: 'pH' },
        high: { value: 8.0, unit: '[pH]', system: UCUM_SYSTEM, code: 'pH' },
      }],
    }, lookup, undefined, 'R4');

    expect(withValue.map(i => [i.severity, i.code, i.path])).toEqual([
      ['warning', 'tx-knowledge-loinc-unit-incompatible', 'Observation.value.ofType(Quantity)'],
    ]);

    const refRangeOnly = await validateLoincObservationInstance({
      resourceType: 'Observation',
      code: { coding: [{ system: LOINC_SYSTEM, code: '5803-2' }] },
      referenceRange: [{
        low: { value: 4.5, unit: '[pH]', system: UCUM_SYSTEM, code: 'pH' },
        high: { value: 8.0, unit: '[pH]', system: UCUM_SYSTEM, code: 'pH' },
      }],
    }, lookup, undefined, 'R4');

    expect(refRangeOnly.map(i => [i.severity, i.code, i.path])).toEqual([
      ['warning', 'tx-knowledge-loinc-unit-incompatible', 'Observation.referenceRange[0].low'],
      ['warning', 'tx-knowledge-loinc-unit-incompatible', 'Observation.referenceRange[0].high'],
    ]);
  });

  it('accepts UCUM "[pH]" cleanly', async () => {
    const issues = await validateLoincObservationInstance({
      resourceType: 'Observation',
      code: { coding: [{ system: LOINC_SYSTEM, code: '5803-2' }] },
      valueQuantity: { value: 6.0, unit: '[pH]', system: UCUM_SYSTEM, code: '[pH]' },
      referenceRange: [{
        low: { value: 4.5, unit: '[pH]', system: UCUM_SYSTEM, code: '[pH]' },
        high: { value: 8.0, unit: '[pH]', system: UCUM_SYSTEM, code: '[pH]' },
      }],
    }, lookup, undefined, 'R4');

    expect(issues).toEqual([]);
  });
});

describe('FN-2: RDW DistWidth (788-0 % vs fL, 115742-9 fL, 21000-5 fL) & EXAMPLE_UCUM_UNITS fallback', () => {
  const lookup = createStubLookup({
    '788-0': {
      code: '788-0',
      display: 'Erythrocyte [DistWidth] in Blood by Automated count',
      property: 'LP443406-6',
      scale: 'LP7753-9',
      orderObs: 'Observation',
      unitsRequired: true,
      exampleUcumUnits: '%',
    },
    '115742-9': {
      code: '115742-9',
      display: 'Erythrocytes [DistWidth] in Red Blood Cells by Automated count',
      property: 'LP443406-6',
      scale: 'LP7753-9',
      orderObs: 'Both',
      unitsRequired: true,
      exampleUcumUnits: 'fL',
    },
    '21000-5': {
      code: '21000-5',
      display: 'Erythrocyte distribution width [Entitic volume] by Automated count',
      property: 'LP6810-8',
      scale: 'LP7753-9',
      orderObs: 'Observation',
      unitsRequired: true,
      exampleUcumUnits: 'fL',
    },
    '39156-5': {
      code: '39156-5',
      display: 'Body mass index (BMI) [Ratio]',
      property: 'LP6852-0',
      scale: 'LP7753-9',
      unitsRequired: true,
      exampleUcumUnits: 'kg/m2',
    },
  });

  it('flags 788-0 RDW emitted in fL and accepts %', async () => {
    const wrong = await validateLoincObservationInstance({
      resourceType: 'Observation',
      code: { coding: [{ system: LOINC_SYSTEM, code: '788-0' }] },
      valueQuantity: { value: 13.5, system: UCUM_SYSTEM, code: 'fL' },
    }, lookup, undefined, 'R4');
    expect(wrong.map(i => [i.severity, i.code])).toEqual([
      ['warning', 'tx-knowledge-loinc-unit-incompatible'],
    ]);

    const ok = await validateLoincObservationInstance({
      resourceType: 'Observation',
      code: { coding: [{ system: LOINC_SYSTEM, code: '788-0' }] },
      valueQuantity: { value: 13.5, system: UCUM_SYSTEM, code: '%' },
    }, lookup, undefined, 'R4');
    expect(ok).toEqual([]);
  });

  it('accepts fL on 115742-9 (DistWidth fL) and 21000-5 (EntVol fL), and kg/m2 on BMI 39156-5', async () => {
    for (const [code, unit] of [['115742-9', 'fL'], ['21000-5', 'fL'], ['39156-5', 'kg/m2']] as const) {
      const ok = await validateLoincObservationInstance({
        resourceType: 'Observation',
        code: { coding: [{ system: LOINC_SYSTEM, code }] },
        valueQuantity: { value: 42, system: UCUM_SYSTEM, code: unit },
      }, lookup, undefined, 'R4');
      expect(ok).toEqual([]);
    }
  });

  it('skips EXAMPLE_UCUM_UNITS fallback for annotated examples and arbitrary UCUM units', () => {
    // eGFR with {1.73_m2} annotation must not false-positive on mL/min/1.73.m2
    expect(checkExampleUcumCompatibility('mL/min/1.73.m2', 'mL/min/{1.73_m2}')).toBeNull();
    // Arbitrary IU units must not false-positive against m[IU]/L
    expect(checkExampleUcumCompatibility('[IU]/L', 'm[IU]/L')).toBeNull();
    // Cornea density /{area} annotation must not false-positive on /mm2
    expect(checkExampleUcumCompatibility('/mm2', '/{area}')).toBeNull();
  });
});

describe('FN-3: Observation.valueQuantity vs referenceRange.low/high unit mismatch', () => {
  const lookup = createStubLookup({
    '5821-4': {
      code: '5821-4',
      display: 'Leukocytes [#/area] in Urine sediment by Microscopy high power field',
      property: 'LP6835-5',
      scale: 'LP7753-9',
      orderObs: 'Observation',
      unitsRequired: true,
      exampleUcumUnits: '/[HPF]',
    },
    '2345-7': {
      code: '2345-7',
      display: 'Glucose [Mass/volume] in Serum or Plasma',
      property: 'LP6827-2',
      scale: 'LP7753-9',
      orderObs: 'Both',
      unitsRequired: true,
      exampleUcumUnits: 'mg/dL',
    },
  });

  it('flags /[HPF] valueQuantity vs {#/area} and {#/HPF} referenceRange bounds without duplicating warnings', async () => {
    const issues = await validateLoincObservationInstance({
      resourceType: 'Observation',
      code: { coding: [{ system: LOINC_SYSTEM, code: '5821-4' }] },
      valueQuantity: { value: 2, system: UCUM_SYSTEM, code: '/[HPF]' },
      referenceRange: [{
        low: { value: 0, system: UCUM_SYSTEM, code: '{#/area}' },
        high: { value: 5, system: UCUM_SYSTEM, code: '{#/HPF}' },
      }],
    }, lookup, undefined, 'R4');

    expect(issues.map(i => [i.severity, i.code, i.path])).toEqual([
      ['warning', 'tx-knowledge-loinc-refrange-unit-mismatch', 'Observation.referenceRange[0].low'],
      ['warning', 'tx-knowledge-loinc-refrange-unit-mismatch', 'Observation.referenceRange[0].high'],
    ]);
  });

  it('flags /[HPF] vs /[LPF] and mg/dL vs mmol/L referenceRange mismatches', async () => {
    expect(areUcumUnitsCompatible('/[HPF]', '/[LPF]')).toBe(false);
    expect(areUcumUnitsCompatible('/[HPF]', '{[#/area]}')).toBe(false);
    expect(areUcumUnitsCompatible('/[HPF]', '1/[HPF]')).toBe(true);
    expect(areUcumUnitsCompatible('{cells}/[HPF]', '/[HPF]')).toBe(true);

    const issues = await validateLoincObservationInstance({
      resourceType: 'Observation',
      code: { coding: [{ system: LOINC_SYSTEM, code: '2345-7' }] },
      valueQuantity: { value: 95, system: UCUM_SYSTEM, code: 'mg/dL' },
      referenceRange: [{
        low: { value: 3.9, system: UCUM_SYSTEM, code: 'mmol/L' },
        high: { value: 5.5, system: UCUM_SYSTEM, code: 'mmol/L' },
      }],
    }, lookup, undefined, 'R4');

    expect(issues.map(i => [i.severity, i.code, i.path])).toEqual([
      ['warning', 'tx-knowledge-loinc-refrange-unit-mismatch', 'Observation.referenceRange[0].low'],
      ['warning', 'tx-knowledge-loinc-refrange-unit-mismatch', 'Observation.referenceRange[0].high'],
    ]);
  });

  it('accepts matching and dimensionally convertible referenceRange units (/[HPF], mg/dL vs g/L, arbitrary IU)', async () => {
    const hpfOk = await validateLoincObservationInstance({
      resourceType: 'Observation',
      code: { coding: [{ system: LOINC_SYSTEM, code: '5821-4' }] },
      valueQuantity: { value: 2, system: UCUM_SYSTEM, code: '/[HPF]' },
      referenceRange: [{
        low: { value: 0, system: UCUM_SYSTEM, code: '/[HPF]' },
        high: { value: 5, system: UCUM_SYSTEM, code: '/[HPF]' },
      }],
    }, lookup, undefined, 'R4');
    expect(hpfOk).toEqual([]);

    const convertibleOk = await validateLoincObservationInstance({
      resourceType: 'Observation',
      code: { coding: [{ system: LOINC_SYSTEM, code: '2345-7' }] },
      valueQuantity: { value: 95, system: UCUM_SYSTEM, code: 'mg/dL' },
      referenceRange: [{
        low: { value: 0.7, system: UCUM_SYSTEM, code: 'g/L' },
        high: { value: 1.0, system: UCUM_SYSTEM, code: 'g/L' },
      }],
    }, lookup, undefined, 'R4');
    expect(convertibleOk).toEqual([]);

    const arbitraryOk = await validateLoincObservationInstance({
      resourceType: 'Observation',
      code: { coding: [{ system: LOINC_SYSTEM, code: '3016-3' }] },
      valueQuantity: { value: 2.1, system: UCUM_SYSTEM, code: 'm[IU]/L' },
      referenceRange: [{
        low: { value: 0.0004, system: UCUM_SYSTEM, code: '[IU]/L' },
        high: { value: 0.004, system: UCUM_SYSTEM, code: '[IU]/L' },
      }],
    }, lookup, undefined, 'R4');
    expect(arbitraryOk).toEqual([]);
  });

  it('does not cascade the same LOINC unit mismatch onto referenceRange bounds matching valueQuantity, but still checks referenceRange when valueQuantity is absent', async () => {
    const withValue = await validateLoincObservationInstance({
      resourceType: 'Observation',
      code: { coding: [{ system: LOINC_SYSTEM, code: '2345-7' }] },
      valueQuantity: { value: 5.2, system: UCUM_SYSTEM, code: 'mmol/L' },
      referenceRange: [{
        low: { value: 3.9, system: UCUM_SYSTEM, code: 'mmol/L' },
        high: { value: 5.5, system: UCUM_SYSTEM, code: 'mmol/L' },
      }],
    }, lookup, undefined, 'R4');

    expect(withValue.map(i => [i.severity, i.code, i.path])).toEqual([
      ['warning', 'tx-knowledge-loinc-unit-incompatible', 'Observation.value.ofType(Quantity)'],
    ]);

    const withoutValue = await validateLoincObservationInstance({
      resourceType: 'Observation',
      code: { coding: [{ system: LOINC_SYSTEM, code: '2345-7' }] },
      referenceRange: [{
        low: { value: 3.9, system: UCUM_SYSTEM, code: 'mmol/L' },
        high: { value: 5.5, system: UCUM_SYSTEM, code: 'mmol/L' },
      }],
    }, lookup, undefined, 'R4');

    expect(withoutValue.map(i => [i.severity, i.code, i.path])).toEqual([
      ['warning', 'tx-knowledge-loinc-unit-incompatible', 'Observation.referenceRange[0].low'],
      ['warning', 'tx-knowledge-loinc-unit-incompatible', 'Observation.referenceRange[0].high'],
    ]);
  });
});
