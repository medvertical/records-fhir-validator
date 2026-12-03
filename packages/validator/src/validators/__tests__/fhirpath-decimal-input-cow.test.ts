import { describe, expect, it } from 'vitest';
import { recordNumberSource } from '../../input/number-source';
import { FhirPathDecimalInput } from '../fhirpath-decimal-input';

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
