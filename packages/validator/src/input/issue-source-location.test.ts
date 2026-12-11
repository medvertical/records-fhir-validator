import { describe, expect, it } from 'vitest';
import { buildJsonSourceMap } from '../core/json-source-map.js';
import { parseFhirJson } from './fhir-json-input.js';
import { parseFhirXml } from './fhir-xml-input.js';
import {
  attachSourceLocationsToIssues,
  fhirPathToJsonPointer,
  resolveIssueSourceLocation,
} from './issue-source-location.js';

describe('issue source location resolution', () => {
  it('converts FHIR paths with array indices and slice names into JSON pointers', () => {
    expect(fhirPathToJsonPointer('Patient', 'Patient')).toBe('');
    expect(fhirPathToJsonPointer('Patient.name[0].given[1]', 'Patient')).toBe('name/0/given/1');
    expect(fhirPathToJsonPointer('Observation.component:systolic[0].valueQuantity', 'Observation'))
      .toBe('component/0/valueQuantity');
    expect(fhirPathToJsonPointer('Bundle.entry[2].resource.birthDate', 'Bundle'))
      .toBe('entry/2/resource/birthDate');
  });

  it('resolves 1-based JSON source spans from JsonSourceMap with ancestor fallback', () => {
    const json = [
      '{',
      '  "resourceType": "Patient",',
      '  "name": [',
      '    {',
      '      "family": "Mustermann",',
      '      "given": ["Max", "Erika"]',
      '    }',
      '  ],',
      '  "birthDate": "not-a-date"',
      '}',
    ].join('\n');
    const sourceMap = buildJsonSourceMap(json);

    expect(resolveIssueSourceLocation('Patient.birthDate', 'Patient', sourceMap)).toEqual({
      line: 9,
      column: 16,
      endLine: 9,
      endColumn: 28,
    });
    expect(resolveIssueSourceLocation('Patient.name[0].given[1]', 'Patient', sourceMap)).toEqual({
      line: 6,
      column: 24,
      endLine: 6,
      endColumn: 31,
    });
    // Synthetic sub-path falls back to closest ancestor
    expect(resolveIssueSourceLocation('Patient.name[0].nonExistent', 'Patient', sourceMap)?.line).toBe(4);
  });

  it('populates real sourceMap entries in parseFhirJson', () => {
    const json = '{\n  "resourceType": "Patient",\n  "birthDate": "1990-01-01"\n}';
    const parsed = parseFhirJson(json);
    expect(parsed.sourceMap['resources[0]']).toEqual({ line: 1, column: 1 });
    expect(parsed.sourceMap['Patient.birthDate']).toEqual({ line: 3, column: 16 });
  });

  it('resolves 1-based XML source locations from parseFhirXml sourceMap', () => {
    const xml = [
      '<Patient xmlns="http://hl7.org/fhir">',
      '  <birthDate value="invalid"/>',
      '</Patient>',
    ].join('\n');
    const parsed = parseFhirXml(xml);
    const attached = attachSourceLocationsToIssues<{ path: string; severity: string; message: string; sourceLocation?: { line: number; column: number } }>(
      [{ path: 'Patient.birthDate', severity: 'error', message: 'Invalid date' }],
      'Patient',
      parsed.sourceMap,
    );
    expect(attached[0].sourceLocation).toEqual({ line: 2, column: expect.any(Number) });
  });
});
