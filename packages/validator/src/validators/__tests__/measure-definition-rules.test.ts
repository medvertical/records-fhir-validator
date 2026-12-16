import { describe, expect, it } from 'vitest';
import { applyPublicationEscalation } from '../../strictness/publication-escalation';
import { validateMeasureDefinition, validateMeasureReportDefinition } from '../measure-definition-rules';

const findings = (measure: Record<string, unknown>) => validateMeasureDefinition(measure)
  .map(issue => [issue.severity, issue.code, issue.path]);

describe('Measure definition rules', () => {
  it('asks for at least one group', () => {
    expect(findings({ resourceType: 'Measure' })).toEqual([['warning', 'measure-groups-missing', 'Measure']]);
  });

  it('asks for codes once there are several groups, populations or stratifiers', () => {
    expect(findings({
      resourceType: 'Measure',
      group: [
        { code: { text: 'a' }, population: [{ code: { text: 'initial-population' } }, {}] },
        { stratifier: [{ code: { text: 'age' } }, {}] },
      ],
    })).toEqual([
      ['warning', 'measure-population-code-missing', 'Measure.group[0].population[1]'],
      ['warning', 'measure-group-code-missing', 'Measure.group[1]'],
      ['warning', 'measure-group-population-missing', 'Measure.group[1]'],
      ['warning', 'measure-stratifier-code-missing', 'Measure.group[1].stratifier[1]'],
    ]);
  });

  it('leaves single groups, populations and stratifiers without a code alone', () => {
    expect(findings({ resourceType: 'Measure', group: [{ population: [{}], stratifier: [{}] }] })).toEqual([]);
  });

  it('does not infer a missing Library from the ambiguous R4 text/cql token', () => {
    const measure = (library?: string[]) => ({
      resourceType: 'Measure',
      ...(library ? { library } : {}),
      group: [{
        population: [{ criteria: { language: 'text/cql', expression: 'Initial Population' } }],
        stratifier: [{ criteria: { language: 'text/cql', expression: 'Age Group/Sex' } }],
      }],
    });

    expect(findings(measure())).toEqual([]);
    expect(findings(measure(['http://ohie.org/Library/hiv-indicators']))).toEqual([]);
  });

  it('says nothing about criteria in a language the reference validator cannot evaluate', () => {
    expect(findings({
      resourceType: 'Measure',
      group: [{ population: [{}], stratifier: [{ criteria: { language: 'text/fhirpath', expression: 'Patient.gender' } }] }],
    })).toEqual([]);
  });

  it('does not invent a Library prerequisite for independently valid inline CQL forms', () => {
    for (const language of ['text/cql', 'text/cql-expression']) {
      expect(findings({
        resourceType: 'Measure',
        group: [{ population: [{}], stratifier: [{ criteria: { language, expression: 'true' } }] }],
      })).toEqual([]);
    }
  });

  it('preserves the explicit CQL identifier declared-Library prerequisite', () => {
    const measure = (library?: string[]) => ({
      resourceType: 'Measure',
      ...(library ? { library } : {}),
      group: [{
        population: [{}],
        stratifier: [{ criteria: { language: 'text/cql.identifier', expression: 'RiskAssessmentScore' } }],
      }],
    });
    expect(findings(measure())).toEqual([
      ['error', 'measure-criteria-cql-library-missing', 'Measure.group[0].stratifier[0].criteria'],
    ]);
    // Declaring a Library satisfies this prerequisite without proving its availability or CQL evaluation.
    expect(findings(measure(['http://ohie.org/Library/hiv-indicators']))).toEqual([]);
  });

  it('preserves independent Measure findings beside the explicit identifier prerequisite', () => {
    expect(findings({
      resourceType: 'Measure',
      group: [
        { population: [{}], stratifier: [{ criteria: { language: 'text/cql', expression: 'true' } }] },
        { population: [{}], stratifier: [{ criteria: { language: 'text/cql.identifier', expression: 'RiskAssessmentScore' } }] },
      ],
    })).toEqual([
      ['warning', 'measure-group-code-missing', 'Measure.group[0]'],
      ['warning', 'measure-group-code-missing', 'Measure.group[1]'],
      ['error', 'measure-criteria-cql-library-missing', 'Measure.group[1].stratifier[0].criteria'],
    ]);
  });

  it('does not invent missing context when a genuine cqf-library extension declares it', () => {
    const measure = (extension: Record<string, unknown>) => ({
      resourceType: 'Measure', extension: [extension],
      group: [{ population: [{}], stratifier: [{
        criteria: { language: 'text/cql.identifier', expression: 'RiskAssessmentScore' },
      }] }],
    });
    expect(findings(measure({ url: 'http://hl7.org/fhir/StructureDefinition/cqf-library',
      valueCanonical: 'http://ohie.org/Library/hiv-indicators' }))).toEqual([]);
    for (const extension of [
      { url: 'http://example.org/StructureDefinition/unrelated', valueCanonical: 'http://ohie.org/Library/hiv-indicators' },
      { url: 'http://hl7.org/fhir/StructureDefinition/cqf-library', valueCanonical: '' },
      { url: 'http://hl7.org/fhir/StructureDefinition/cqf-library', valueUri: 'http://ohie.org/Library/hiv-indicators' },
    ]) {
      expect(findings(measure(extension))).toEqual([
        ['error', 'measure-criteria-cql-library-missing', 'Measure.group[0].stratifier[0].criteria'],
      ]);
    }
  });

  it('leaves the availability of an explicitly referenced expression outside this owner', () => {
    const measure = (reference?: string) => ({
      resourceType: 'Measure', group: [{ population: [{}], stratifier: [{ criteria: {
        language: 'text/cql.identifier', expression: 'RiskAssessmentScore', ...(reference === undefined ? {} : { reference }),
      } }] }],
    });
    expect(findings(measure('http://ohie.org/Library/hiv-indicators#RiskAssessmentScore'))).toEqual([]);
    expect(findings(measure(''))).toEqual([
      ['error', 'measure-criteria-cql-library-missing', 'Measure.group[0].stratifier[0].criteria'],
    ]);
  });

  it('keeps ShareableMeasure publication advisories at warning severity under publication escalation', () => {
    const raw = validateMeasureDefinition(
      { resourceType: 'Measure', status: 'draft', group: [{ population: [{ criteria: { language: 'text/cql', expression: 'IP' } }] }] },
      { forPublication: true, lookupSupporting: () => null },
    );
    const escalated = applyPublicationEscalation(raw, true);
    const errors = escalated.filter(i => i.severity === 'error');
    const warnings = escalated.filter(i => i.severity === 'warning');
    expect(errors.map(i => i.code)).toEqual(['measure-criteria-cql-library-missing']);
    expect(warnings.map(i => i.code)).toEqual([
      'measure-shareable-missing-version',
      'measure-shareable-missing-name',
      'measure-shareable-missing-title',
      'measure-shareable-missing-experimental',
      'measure-shareable-missing-description',
      'measure-shareable-missing-publisher',
    ]);
  });
});

describe('MeasureReport definition rules', () => {
  const cohortMeasure = {
    resourceType: 'Measure',
    url: 'http://example.org/Measure/cohort',
    scoring: { coding: [{ code: 'cohort' }] },
    group: [
      {
        linkId: 'group-1',
        code: { coding: [{ code: 'G1' }] },
      },
    ],
  };
  const lookup = (type: string, url: string) =>
    type === 'Measure' && url === cohortMeasure.url ? cohortMeasure : null;

  it('requires measureScore on cohort MeasureReport groups (except data-collection)', () => {
    const missing = validateMeasureReportDefinition({
      resourceType: 'MeasureReport',
      type: 'summary',
      measure: cohortMeasure.url,
      group: [{ code: { coding: [{ code: 'G1' }] } }],
    }, lookup);
    expect(missing).toContainEqual(expect.objectContaining({
      severity: 'error',
      code: 'measure-report-cohort-missing-score',
      path: 'MeasureReport.group[0]',
    }));

    const presentR4 = validateMeasureReportDefinition({
      resourceType: 'MeasureReport',
      type: 'summary',
      measure: cohortMeasure.url,
      group: [{ measureScore: { value: 7 } }],
    }, lookup);
    expect(presentR4).toEqual([]);

    const presentR5 = validateMeasureReportDefinition({
      resourceType: 'MeasureReport',
      type: 'summary',
      measure: cohortMeasure.url,
      group: [{ linkId: 'group-1', code: { coding: [{ code: 'G1' }] }, measureScoreQuantity: { value: 7 } }],
    }, lookup);
    expect(presentR5).toEqual([]);

    const dataCollection = validateMeasureReportDefinition({
      resourceType: 'MeasureReport',
      type: 'data-collection',
      measure: cohortMeasure.url,
      group: [{}],
    }, lookup);
    expect(dataCollection).toEqual([]);
  });

  it('flags unknown R5 group linkId and mismatched linkId/code pairs', () => {
    const unknownLinkId = validateMeasureReportDefinition({
      resourceType: 'MeasureReport',
      type: 'summary',
      measure: cohortMeasure.url,
      group: [{ linkId: 'does-not-exist', measureScoreQuantity: { value: 1 } }],
    }, lookup);
    expect(unknownLinkId).toContainEqual(expect.objectContaining({
      severity: 'error',
      code: 'business-rule-measure-report-linkid-unknown',
      path: 'MeasureReport.group[0]',
    }));

    const mismatchedCode = validateMeasureReportDefinition({
      resourceType: 'MeasureReport',
      type: 'summary',
      measure: cohortMeasure.url,
      group: [{ linkId: 'group-1', code: { coding: [{ code: 'WRONG' }] }, measureScoreQuantity: { value: 1 } }],
    }, lookup);
    expect(mismatchedCode).toContainEqual(expect.objectContaining({
      severity: 'error',
      code: 'business-rule-measure-report-linkid-code-mismatch',
      path: 'MeasureReport.group[0]',
    }));
  });

  it('enforces group id uniqueness, multi-group codes, population codes, and subject-list vs summary rules', () => {
    const simpleMeasure = {
      resourceType: 'Measure',
      url: 'http://hl7.org/fhir/test/Measure/simple',
      group: [
        {
          population: [
            { code: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/measure-population', code: 'initial-population' }] } },
          ],
        },
      ],
    };
    const simpleLookup = (type: string, url: string) =>
      type === 'Measure' && url === simpleMeasure.url ? simpleMeasure
        : type === 'List' && url === 'List/subjects'
          ? { resourceType: 'List', entry: [{ item: { reference: 'Patient/1' } }, { item: { reference: 'Patient/2' } }] }
          : null;

    const duplicateGroups = validateMeasureReportDefinition({
      resourceType: 'MeasureReport',
      type: 'summary',
      measure: simpleMeasure.url,
      group: [
        { id: 'G1', population: [{ code: { coding: [{ code: 'initial-population' }] }, count: 10 }] },
        { id: 'G1', population: [{ code: { coding: [{ code: 'initial-population' }] }, count: 10 }] },
      ],
    }, simpleLookup);
    expect(duplicateGroups).toContainEqual(expect.objectContaining({
      severity: 'error',
      code: 'business-rule-measure-report-duplicate-group-id',
      path: 'MeasureReport.group[1]',
    }));
    expect(duplicateGroups).toContainEqual(expect.objectContaining({
      severity: 'error',
      code: 'business-rule-measure-report-group-code-missing',
      path: 'MeasureReport.group[0]',
    }));
    expect(duplicateGroups).toContainEqual(expect.objectContaining({
      severity: 'error',
      code: 'business-rule-measure-report-group-missing',
      path: 'MeasureReport',
    }));

    const badPop = validateMeasureReportDefinition({
      resourceType: 'MeasureReport',
      type: 'summary',
      measure: simpleMeasure.url,
      group: [
        {
          population: [
            { code: { coding: [{ code: 'initial-population' }] }, count: 10 },
            { code: { coding: [{ code: 'numerator' }] }, subjectResults: { reference: 'List/subjects' } },
          ],
        },
      ],
    }, simpleLookup);
    expect(badPop).toContainEqual(expect.objectContaining({
      severity: 'error',
      code: 'business-rule-measure-report-population-code-unknown',
      path: 'MeasureReport.group[0].population[1]',
    }));
    expect(badPop).toContainEqual(expect.objectContaining({
      severity: 'error',
      code: 'business-rule-measure-report-subjects-not-allowed',
      path: 'MeasureReport.group[0].population[1]',
    }));
    expect(badPop).toContainEqual(expect.objectContaining({
      severity: 'warning',
      code: 'business-rule-measure-report-count-missing',
      path: 'MeasureReport.group[0].population[1]',
    }));

    const badSubjCount = validateMeasureReportDefinition({
      resourceType: 'MeasureReport',
      type: 'subject-list',
      measure: simpleMeasure.url,
      group: [
        {
          population: [
            { code: { coding: [{ code: 'initial-population' }] }, count: 500, subjectResults: { reference: 'List/subjects' } },
          ],
        },
      ],
    }, simpleLookup);
    expect(badSubjCount).toContainEqual(expect.objectContaining({
      severity: 'error',
      code: 'business-rule-measure-report-subject-count-mismatch',
      path: 'MeasureReport.group[0].population[0]',
    }));
  });
});

describe('Measure CQL namespace & compiled ELM definition checks (Fix #67)', () => {
  const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
  const elmXmlLib = {
    resourceType: 'Library',
    url: 'http://open.epic.com/Library/COVID19Screening',
    name: 'COVID19Screening',
    content: [
      { contentType: 'text/cql', data: b64('library example') },
      {
        contentType: 'application/elm+xml',
        data: b64(
          '<library><identifier id="example"/><statements>'
          + '<def name="Initial Population"/><def name="Denominator"/>'
          + '</statements></library>',
        ),
      },
    ],
  };

  it('flags unknown CQL namespaces and missing compiled ELM definitions across population, stratifier, and supplementalData', () => {
    const lookup = (_type: string, url: string) => (url === elmXmlLib.url ? elmXmlLib : null);
    const issues = validateMeasureDefinition({
      resourceType: 'Measure',
      status: 'active',
      library: [elmXmlLib.url],
      group: [{
        population: [{ criteria: { language: 'text/cql', expression: 'CMS146.InInitialPopulation' } }],
        stratifier: [{ criteria: { language: 'text/cql', expression: 'COVID19Screening.AgesUpToNine' } }],
      }],
      supplementalData: [{ criteria: { language: 'text/cql', expression: 'COVID19Screening."Initial Population"' } }],
    }, { lookupSupporting: lookup });

    expect(issues).toEqual([
      expect.objectContaining({
        severity: 'error',
        code: 'measure-criteria-cql-namespace-not-found',
        path: 'Measure.group[0].population[0].criteria',
      }),
      expect.objectContaining({
        severity: 'error',
        code: 'measure-criteria-cql-function-not-found',
        path: 'Measure.group[0].stratifier[0].criteria',
      }),
    ]);
  });

  it('accepts present definitions in compiled ELM XML and ELM JSON libraries', () => {
    const elmJsonLib = {
      resourceType: 'Library',
      url: 'http://example.org/Library/JsonLib',
      name: 'JsonLib',
      content: [{
        contentType: 'application/elm+json',
        data: b64(JSON.stringify({
          library: {
            identifier: { id: 'JsonLib' },
            statements: { def: [{ name: 'Numerator' }] },
          },
        })),
      }],
    };
    const lookup = (_type: string, url: string) => {
      if (url === elmXmlLib.url) return elmXmlLib;
      if (url === elmJsonLib.url) return elmJsonLib;
      return null;
    };

    const valid = validateMeasureDefinition({
      resourceType: 'Measure',
      status: 'active',
      library: [elmXmlLib.url, elmJsonLib.url],
      group: [{
        population: [{ criteria: { language: 'text/cql', expression: 'COVID19Screening."Initial Population"' } }],
        stratifier: [{ criteria: { language: 'text/cql', expression: 'COVID19Screening.Denominator' } }],
      }],
      supplementalData: [{ criteria: { language: 'text/cql', expression: 'JsonLib.Numerator' } }],
    }, { lookupSupporting: lookup });
    expect(valid).toEqual([]);

    const missingInJson = validateMeasureDefinition({
      resourceType: 'Measure',
      status: 'active',
      library: [elmJsonLib.url],
      group: [{
        population: [{ criteria: { language: 'text/cql.identifier', expression: 'MissingDef' } }],
      }],
    }, { lookupSupporting: lookup });
    expect(missingInJson).toEqual([
      expect.objectContaining({
        severity: 'error',
        code: 'measure-criteria-cql-function-not-found',
        path: 'Measure.group[0].population[0].criteria',
      }),
    ]);
  });
});
