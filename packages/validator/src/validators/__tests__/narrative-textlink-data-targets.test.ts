import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { NarrativeValidator } from '../narrative-validator.js';

interface TargetControl {
  id: string;
  resource: Record<string, unknown>;
  select?: 'root' | 'contained' | 'entry';
  boundBundle?: boolean;
  cloneSelected?: boolean;
  expectedCodes: string[];
  expectedComplete: boolean;
}
const controls = JSON.parse(readFileSync(new URL('./fixtures/narrative-textlink-data-targets.json', import.meta.url), 'utf8')) as TargetControl[];

function selectedResource(control: TargetControl): Record<string, unknown> {
  let selected: unknown = control.resource;
  if (control.select === 'contained' && Array.isArray(control.resource.contained)) selected = control.resource.contained[0];
  if (control.select === 'entry' && Array.isArray(control.resource.entry)) selected = control.resource.entry[0].resource;
  if (typeof selected !== 'object' || selected === null || Array.isArray(selected)) throw new Error('Malformed controlled fixture');
  return control.cloneSelected ? structuredClone(selected) as Record<string, unknown> : selected as Record<string, unknown>;
}

describe('Narrative textLink target identity and unavailable context', () => {
  for (const control of controls) {
    it(control.id, () => {
      const resource = selectedResource(control);
      const issues = new NarrativeValidator().validateNarrative(resource, String(resource.resourceType),
        control.boundBundle ? control.resource : undefined).filter(issue => issue.code?.startsWith('narrative-textlink-'));
      expect(issues.map(issue => issue.code)).toEqual(control.expectedCodes);
      expect(issues.some(issue => typeof issue.details === 'object' && issue.details !== null && issue.details.validationComplete === false)).toBe(!control.expectedComplete);
      expect(issues.some(issue => issue.code === 'narrative-textlink-uri-no-target')).toBe(false);
      for (const issue of issues) {
        expect(issue.severity).toBe(issue.code === 'narrative-textlink-target-unverified' ? 'information' : 'error');
      }
    });
  }

  it('reports duplicate textLink targets across Bundle.entry.id and resource elements, plus invalid selector root types', () => {
    const composition = {
      resourceType: 'Composition',
      id: 'comp-1',
      text: {
        status: 'generated',
        div: '<div xmlns="http://www.w3.org/1999/xhtml"><span id="AAA">James</span><span id="AAAX">Judge</span></div>',
        extension: [
          {
            url: 'http://hl7.org/fhir/StructureDefinition/textLink',
            extension: [
              { url: 'htmlid', valueString: 'AAA' },
              { url: 'data', valueUri: 'Patient/AAA#AAA' },
            ],
          },
          {
            url: 'http://hl7.org/fhir/StructureDefinition/textLink',
            extension: [
              { url: 'htmlid', valueString: 'AAAX' },
              { url: 'data', valueUri: 'https://example.org/fhir/Patient/AAA' },
              { url: 'selector', valueString: 'Practitioner.name.given' },
            ],
          },
        ],
      },
    };
    const bundle = {
      resourceType: 'Bundle',
      type: 'document',
      entry: [
        { fullUrl: 'https://example.org/fhir/Composition/comp-1', resource: composition },
        {
          id: 'AAA',
          fullUrl: 'https://example.org/fhir/Patient/AAA',
          resource: { resourceType: 'Patient', id: 'AAA' },
        },
      ],
    };

    const issues = new NarrativeValidator()
      .validateNarrative(composition, 'Composition', bundle)
      .filter(issue => issue.code?.startsWith('narrative-textlink-'));

    expect(issues.map(issue => ({ code: issue.code, severity: issue.severity }))).toEqual([
      { code: 'narrative-textlink-target-multiple', severity: 'error' },
      { code: 'narrative-textlink-selector-invalid', severity: 'error' },
    ]);
  });

  it('also emits structural-internal-uri-unresolved at the child valueUri path when a #fragment target is missing', () => {
    const composition = {
      resourceType: 'Composition',
      id: 'comp-missing-fragment',
      text: {
        status: 'generated',
        div: '<div xmlns="http://www.w3.org/1999/xhtml"><span id="h1">Text</span></div>',
        extension: [
          {
            url: 'http://hl7.org/fhir/StructureDefinition/textLink',
            extension: [
              { url: 'htmlid', valueString: 'h1' },
              { url: 'data', valueUri: '#AAA1234XJ' },
            ],
          },
        ],
      },
    };

    const issues = new NarrativeValidator().validateNarrative(composition, 'Composition');
    expect(issues).toContainEqual(expect.objectContaining({
      code: 'narrative-textlink-target-not-found',
      severity: 'error',
      path: 'Composition.text',
    }));
    expect(issues).toContainEqual(expect.objectContaining({
      code: 'structural-internal-uri-unresolved',
      severity: 'error',
      path: 'Composition.text.extension[0].extension[1].valueUri',
    }));
  });
});
