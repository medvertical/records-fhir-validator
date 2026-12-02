import { describe, expect, it } from 'vitest';
import { TerminologyResourceValidator } from '../terminology-resource-validator';
import { ValueSetCache } from '../valueset-cache';
import { ValueSetValidator } from '../valueset-validator';
import { collectCodesFromValueSet } from '../valueset-package-expansion';

describe('M3 Local Terminology Semantics', () => {
  it('excludes inactive and retired concepts when ValueSet.compose.inactive is false', async () => {
    const cs = {
      resourceType: 'CodeSystem',
      url: 'http://hl7.org/fhir/validation-test/CodeSystem/inactive',
      content: 'complete',
      concept: [
        { code: 'codeActive', display: 'Display Active' },
        { code: 'codeInactive', display: 'Display inactive', property: [{ code: 'inactive', valueBoolean: true }] },
        { code: 'codeRetired', display: 'Display Retired', property: [{ code: 'status', valueCode: 'retired' }] },
      ],
    } as const;
    const activeOnlyVs = {
      resourceType: 'ValueSet',
      url: 'http://hl7.org/fhir/validation-test/ValueSet/inactive-all-active',
      status: 'active',
      compose: {
        inactive: false,
        include: [{ system: cs.url }],
      },
    } as const;

    const expanded = await collectCodesFromValueSet(
      activeOnlyVs as never,
      {
        loadValueSetResource: async () => null,
        loadCodeSystem: async () => cs as never,
      },
      new Set(),
      0,
    );
    expect(expanded).toContain(`${cs.url}|codeActive`);
    expect(expanded).not.toContain(`${cs.url}|codeInactive`);
    expect(expanded).not.toContain(`${cs.url}|codeRetired`);

    const validator = new ValueSetValidator();
    validator.setResolutionConfig({ strategy: 'local-only' });
    validator.registerExternalTerminologyResource(cs as never, 'R5');
    validator.registerExternalTerminologyResource(activeOnlyVs as never, 'R5');

    const issues = await validator.validateBinding(
      { system: cs.url, code: 'codeInactive' },
      { strength: 'required', valueSet: activeOnlyVs.url },
      'Parameters.parameter[0].value.ofType(Coding)',
      { fhirVersion: 'R5' },
    );
    expect(issues).toContainEqual(expect.objectContaining({
      severity: 'error',
      code: 'terminology-code-inactive',
      path: 'Parameters.parameter[0].value.ofType(Coding).code',
      message: "The concept 'codeInactive' is valid but is not active",
    }));
    expect(issues).toContainEqual(expect.objectContaining({
      severity: 'error',
      code: 'terminology-binding-required',
      path: 'Parameters.parameter[0].value.ofType(Coding)',
    }));
  });

  it('validates ConceptMap source/target codes against sourceCanonical and sourceScopeCanonical ValueSets', () => {
    const cache = new ValueSetCache();
    const csUrl = 'http://fhir.ch/ig/ch-ig/CodeSystem/ch-ig-example';
    const vsUrl = 'http://fhir.ch/ig/ch-ig/ValueSet/ch-ig-example';
    cache.setCodeSystem(csUrl, {
      resourceType: 'CodeSystem',
      url: csUrl,
      content: 'complete',
      concept: [{ code: 'med' }, { code: 'vac' }, { code: 'pharm' }],
    });
    cache.setValueSetFile(vsUrl, {
      resourceType: 'ValueSet',
      url: vsUrl,
      version: '0.1.0',
      compose: { include: [{ system: csUrl, concept: [{ code: 'pharm' }, { code: 'vac' }] }] },
    });

    const validator = new TerminologyResourceValidator(cache);
    const r4Issues = validator.validate({
      resourceType: 'ConceptMap',
      sourceCanonical: vsUrl,
      group: [{
        source: csUrl,
        target: 'http://snomed.info/sct',
        element: [
          { code: 'med', target: [{ code: '264358009', equivalence: 'equivalent' }] },
          { code: 'vac', target: [{ code: '46224007', equivalence: 'equivalent' }] },
        ],
      }],
    }, 'R4');
    expect(r4Issues).toContainEqual(expect.objectContaining({
      code: 'tx-conceptmap-source-code-invalid',
      severity: 'error',
      path: 'ConceptMap.group[0].element[0].code',
      message: `The source code 'med' is not valid in the value set ${vsUrl}|0.1.0`,
    }));

    const r5Issues = validator.validate({
      resourceType: 'ConceptMap',
      sourceScopeCanonical: vsUrl,
      group: [{
        source: csUrl,
        target: 'http://snomed.info/sct',
        element: [{ code: 'med', target: [{ code: '264358009', relationship: 'equivalent' }] }],
      }],
    }, 'R5');
    expect(r5Issues).toContainEqual(expect.objectContaining({
      code: 'tx-conceptmap-source-code-invalid',
      severity: 'error',
      path: 'ConceptMap.group[0].element[0].code',
    }));
  });

  it('detects CodeSystem property/designation issues (cs-bad-props) and ValueSet compose filter issues (vs-bad-props)', () => {
    const cache = new ValueSetCache();
    cache.setCodeSystem('http://terminology.hl7.org/CodeSystem/ex-tooth', {
      resourceType: 'CodeSystem',
      url: 'http://terminology.hl7.org/CodeSystem/ex-tooth',
      status: 'active',
      content: 'complete',
      concept: [{ code: '0' }, { code: '1' }],
    });
    const validator = new TerminologyResourceValidator(cache);

    const csIssues = validator.validate({
      resourceType: 'CodeSystem',
      language: 'en-US',
      url: 'http://hl7.org/fhir/test/cs-bad-props',
      status: 'active',
      content: 'complete',
      caseSensitive: false,
      property: [
        { uri: 'http://hl7.org/fhir/concept-properties#notSelectable', code: 'notSelectable', type: 'dateTime' },
        { code: 'notSelectable', type: 'boolean' },
        { uri: 'http://hl7.org/fhir/concept-properties#notSelectable', code: 'not-selectable', type: 'boolean' },
        { code: 'synonym', type: 'decimal' },
        { uri: 'http://hl7.org/fhir/concept-properties#deprecationDate', code: 'inactive', type: 'code' },
      ],
      concept: [{
        code: 'code1',
        display: 'Test Code',
        designation: [
          { value: 'Really a test code' },
          { language: 'en-US', value: 'Really a test code (US)' },
          { language: 'en-AU', value: 'Really a test code (AU)' },
        ],
        property: [
          { code: 'not-a-code', valueBoolean: false },
          { code: 'notSelectable', valueBoolean: false },
          { code: 'synonym', valueInteger: 12 },
        ],
      }],
    }, 'R4');

    expect(csIssues.map(i => i.code)).toEqual(expect.arrayContaining([
      'business-rule-cs-property-type',
      'business-rule-cs-property-duplicate-code',
      'business-rule-cs-property-standard-uri',
      'business-rule-cs-property-duplicate-uri',
      'business-rule-cs-property-uri-code',
      'tx-codesystem-concept-no-definition',
      'business-rule-cs-designation-use',
      'business-rule-cs-concept-property-definition',
      'business-rule-cs-concept-property-type',
      'business-rule-cs-synonym-code',
    ]));
    expect(csIssues.filter(i => i.code === 'business-rule-cs-designation-use')).toHaveLength(2);

    const vsIssues = validator.validate({
      resourceType: 'ValueSet',
      url: 'http://hl7.org/fhir/test/ValueSet/vs-bad-props',
      status: 'draft',
      compose: {
        include: [
          {
            system: 'http://snomed.info/sct',
            filter: [
              { property: 'concept', op: 'is-a', value: 'something' },
              { property: '2342342123', op: 'not-in', value: '734137005' },
              { property: '1142143009', op: 'not-in', value: '734137005' },
            ],
          },
          {
            system: 'http://terminology.hl7.org/CodeSystem/ex-tooth',
            filter: [
              { property: 'notSelectable', op: '=', value: '1' },
              { property: 'non-selectable', op: '=', value: 'true' },
              { property: 'parent', op: '=', value: 'something' },
            ],
          },
        ],
      },
    }, 'R4');

    expect(vsIssues).toHaveLength(6);
    expect(vsIssues.map(i => [i.severity, i.path])).toEqual([
      ['error', 'ValueSet.compose.include[0].filter[0]'],
      ['warning', 'ValueSet.compose.include[0].filter[1]'],
      ['error', 'ValueSet.compose.include[0].filter[2]'],
      ['error', 'ValueSet.compose.include[1].filter[0]'],
      ['warning', 'ValueSet.compose.include[1].filter[1]'],
      ['warning', 'ValueSet.compose.include[1].filter[2]'],
    ]);
  });

  it('handles versioned ConceptMap group systems, TX-only targets, and duplicate sibling designations', () => {
    const cache = new ValueSetCache();
    const csUrl = 'http://example.org/CodeSystem/versioned';
    const vsUrl = 'http://example.org/ValueSet/versioned';
    const snomedVsUrl = 'http://example.org/ValueSet/snomed-target';
    cache.setCodeSystem(`${csUrl}|1.0.0`, {
      resourceType: 'CodeSystem',
      url: csUrl,
      version: '1.0.0',
      content: 'complete',
      concept: [{ code: 'ok' }],
    });
    cache.setValueSetFile(vsUrl, {
      resourceType: 'ValueSet',
      url: vsUrl,
      version: '1.0.0',
      compose: { include: [{ system: csUrl, concept: [{ code: 'ok' }] }] },
    });
    cache.setValueSetFile(snomedVsUrl, {
      resourceType: 'ValueSet',
      url: snomedVsUrl,
      compose: { include: [{ system: 'http://snomed.info/sct', concept: [{ code: '264372000' }] }] },
    });

    const validator = new TerminologyResourceValidator(cache);
    const cmIssues = validator.validate({
      resourceType: 'ConceptMap',
      sourceCanonical: vsUrl,
      targetCanonical: snomedVsUrl,
      group: [{
        source: `${csUrl}|1.0.0`,
        target: 'http://snomed.info/sct|http://snomed.info/sct/2011000195101',
        element: [{ code: 'ok', target: [{ code: '264358009', equivalence: 'equivalent' }] }],
      }],
    }, 'R4');
    expect(cmIssues.filter(i => i.severity === 'error')).toEqual([]);

    const siblingDesIssues = validator.validate({
      resourceType: 'CodeSystem',
      url: 'http://example.org/CodeSystem/dup-des',
      status: 'active',
      content: 'complete',
      concept: [{
        code: 'a',
        display: 'Alpha',
        designation: [
          { language: 'de', value: 'Erste' },
          { language: 'de', value: 'Zweite' },
        ],
      }],
    }, 'R4');
    expect(siblingDesIssues.filter(i => i.code === 'business-rule-cs-designation-use')).toHaveLength(1);
  });

  it('enforces compose.inactive === false for versioned Codings and custom status property URIs', async () => {
    const csUrl = 'http://example.org/CodeSystem/custom-status';
    const vsUrl = 'http://example.org/ValueSet/custom-status-active';
    const validator = new ValueSetValidator();
    validator.setResolutionConfig({ strategy: 'local-only' });
    validator.registerExternalTerminologyResource({
      resourceType: 'CodeSystem',
      url: csUrl,
      version: '1.0.0',
      content: 'complete',
      property: [{ code: 'lifecycle', uri: 'http://hl7.org/fhir/concept-properties#status', type: 'code' }],
      concept: [{ code: 'old', display: 'Old', property: [{ code: 'lifecycle', valueCode: 'retired' }] }],
    } as never, 'R5');
    validator.registerExternalTerminologyResource({
      resourceType: 'ValueSet',
      url: vsUrl,
      status: 'active',
      compose: { inactive: false, include: [{ system: csUrl, version: '1.0.0' }] },
    } as never, 'R5');

    const issues = await validator.validateBinding(
      { system: csUrl, version: '1.0.0', code: 'old' },
      { strength: 'required', valueSet: vsUrl },
      'Observation.code',
      { fhirVersion: 'R5' },
    );
    expect(issues.some(i => i.severity === 'error' && i.code === 'terminology-binding-required')).toBe(true);
  });
});
