import fixture from '../__fixtures__/slicing-mii-hard-fixtures-metadata.json';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { describe, expect, it, vi } from 'vitest';
import type { ElementDefinition, StructureDefinition } from '../../core/structure-definition-types';
import { getValueAtPath } from '../../core/validation-utils';
import { applyPublicationEscalation } from '../../strictness/publication-escalation';
import { deepProfileValidator } from '../deep-profile-validator';
import { ExtensionValidator } from '../extension-validator';
import { validateMeasureDefinition, validateMeasureReportDefinition } from '../measure-definition-rules';
import { extractSlicingInfo } from '../slice-info-extractor';
import type { ValueSetLoaderLike } from '../slice-preparation-scope';
import { SlicingValidator } from '../slicing-validator';
import { TerminologyOperationCache } from '../terminology-operation-cache';
import { validateUriFormat } from '../uri-format-validator';
import { ValueSetCache } from '../valueset-cache';

describe("deep-profile-validator", () => {
  describe('DeepProfileValidator', () => {
    it('does not treat an omitted optional Coding.system as an absent required code', () => {
      const structureDef: StructureDefinition = { resourceType: 'StructureDefinition', url: 'https://example.test/encounter',
        name: 'Encounter', status: 'active', kind: 'resource', abstract: false, type: 'Encounter',
        snapshot: { element: [{ path: 'Encounter.class', binding: { strength: 'required', valueSet: 'https://example.test/classes' } }] } };
      const run = (value: unknown) => deepProfileValidator.validate({ resource: { resourceType: 'Encounter', class: value },
        resourceType: 'Encounter', structureDef });
      expect(run({ code: 'IMP' })).toEqual([]);
      expect(run({ system: 'https://example.test/classes', code: 'IMP' })).toEqual([]);
      expect(run({ display: 'Uncoded' })).toContainEqual(expect.objectContaining({ code: 'profile-required-binding-violation' }));
    });
    it('matches CodeableConcept patterns against any repeated element item', () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/condition-category-pattern',
        name: 'ConditionCategoryPattern',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Condition',
        snapshot: {
          element: [
            { id: 'Condition', path: 'Condition' },
            {
              id: 'Condition.category',
              path: 'Condition.category',
              patternCodeableConcept: {
                coding: [{
                  system: 'http://terminology.hl7.org/CodeSystem/condition-category',
                  code: 'problem-list-item',
                }],
              },
            },
          ],
        },
      };

      const issues = deepProfileValidator.validate({
        resource: {
          resourceType: 'Condition',
          category: [{
            coding: [{
              system: 'http://terminology.hl7.org/CodeSystem/condition-category',
              code: 'problem-list-item',
              display: 'Problem List Item',
            }],
          }],
        },
        resourceType: 'Condition',
        structureDef: profile,
      });

      expect(issues.filter(issue => issue.code === 'profile-pattern-mismatch')).toHaveLength(0);
    });

    it('adds remediation details for text-only CodeableConcept required binding violations', () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/condition-status',
        name: 'ConditionStatus',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Condition',
        snapshot: {
          element: [
            { id: 'Condition', path: 'Condition' },
            {
              id: 'Condition.clinicalStatus',
              path: 'Condition.clinicalStatus',
              binding: {
                strength: 'required',
                valueSet: 'http://hl7.org/fhir/ValueSet/condition-clinical',
              },
            },
          ],
        },
      };

      const issues = deepProfileValidator.validate({
        resource: {
          resourceType: 'Condition',
          clinicalStatus: { text: 'active' },
        },
        resourceType: 'Condition',
        structureDef: profile,
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'profile-required-binding-violation',
        path: 'Condition.clinicalStatus',
        details: expect.objectContaining({
          valueSet: 'http://hl7.org/fhir/ValueSet/condition-clinical',
          hasText: true,
          fixHint: expect.stringContaining('text-only CodeableConcept'),
        }),
      }));
    });

    it('reports actual and expected values for pattern mismatches', () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/patient-profile',
        name: 'PatientProfile',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        snapshot: {
          element: [
            { id: 'Patient', path: 'Patient' },
            {
              id: 'Patient.meta.profile',
              path: 'Patient.meta.profile',
              patternCanonical: 'http://example.org/StructureDefinition/expected',
            },
          ],
        },
      };

      const issues = deepProfileValidator.validate({
        resource: {
          resourceType: 'Patient',
          meta: {
            profile: ['http://example.org/StructureDefinition/actual'],
          },
        },
        resourceType: 'Patient',
        structureDef: profile,
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'profile-pattern-mismatch',
        path: 'Patient.meta.profile[0]',
        message: expect.stringContaining('expected http://example.org/StructureDefinition/expected'),
        details: expect.objectContaining({
          expectedPattern: 'http://example.org/StructureDefinition/expected',
          actualValueType: 'string',
        }),
      }));
    });

    it('accepts fixed primitive values when a repeated element contains the fixed value', () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/patient-profile',
        name: 'PatientProfile',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        snapshot: {
          element: [
            { id: 'Patient', path: 'Patient' },
            {
              id: 'Patient.meta.profile',
              path: 'Patient.meta.profile',
              fixedCanonical: 'http://example.org/StructureDefinition/patient-profile',
            },
          ],
        },
      };

      const issues = deepProfileValidator.validate({
        resource: {
          resourceType: 'Patient',
          meta: {
            profile: ['http://example.org/StructureDefinition/patient-profile'],
          },
        },
        resourceType: 'Patient',
        structureDef: profile,
      });

      expect(issues.filter(issue => issue.code === 'profile-fixed-value-mismatch')).toHaveLength(0);
    });

    it('does not apply an incompatible complex pattern to a primitive element', () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'https://gematik.de/fhir/isik/StructureDefinition/ISiKStandort',
        name: 'ISiKStandort',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Location',
        snapshot: {
          element: [
            { id: 'Location', path: 'Location' },
            {
              id: 'Location.mode',
              path: 'Location.mode',
              type: [{ code: 'code' }],
              patternCodeableConcept: {
                coding: [{ system: 'http://hl7.org/fhir/location-mode', code: 'instance' }],
              },
            },
          ],
        },
      };

      const issues = deepProfileValidator.validate({
        resource: { resourceType: 'Location', mode: 'instance' },
        resourceType: 'Location',
        structureDef: profile,
      });

      expect(issues.filter(issue => issue.code === 'profile-pattern-mismatch')).toHaveLength(0);
    });

    it('validates every repeated parent and reports the concrete choice path', () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/observation-profile',
        name: 'ObservationProfile',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Observation',
        snapshot: {
          element: [
            { id: 'Observation', path: 'Observation' },
            {
              id: 'Observation.component.value[x]',
              path: 'Observation.component.value[x]',
              type: [{ code: 'integer' }],
              maxValueInteger: 5,
            },
          ],
        },
      };

      const issues = deepProfileValidator.validate({
        resource: {
          resourceType: 'Observation',
          component: [
            { valueInteger: 2 },
            { valueInteger: 10 },
          ],
        },
        resourceType: 'Observation',
        structureDef: profile,
      });

      expect(issues.filter(issue => issue.code === 'profile-max-value-violation')).toEqual([
        expect.objectContaining({
          path: 'Observation.component[1].valueInteger',
        }),
      ]);
    });

    it('checks required bindings for every repeated CodeableConcept', () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/condition-profile',
        name: 'ConditionProfile',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Condition',
        snapshot: {
          element: [
            { id: 'Condition', path: 'Condition' },
            {
              id: 'Condition.category',
              path: 'Condition.category',
              binding: {
                strength: 'required',
                valueSet: 'http://example.org/ValueSet/category',
              },
            },
          ],
        },
      };

      const issues = deepProfileValidator.validate({
        resource: {
          resourceType: 'Condition',
          category: [
            { coding: [{ system: 'http://example.org/CodeSystem/category', code: 'valid' }] },
            { coding: [null] },
            { text: 'uncoded' },
          ],
        },
        resourceType: 'Condition',
        structureDef: profile,
      });

      expect(issues.filter(issue => issue.code === 'profile-required-binding-violation')).toEqual([
        expect.objectContaining({ path: 'Condition.category[1]' }),
        expect.objectContaining({ path: 'Condition.category[2]' }),
      ]);
    });

    it('compares fixed objects independent of property insertion order', () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/observation-method',
        name: 'ObservationMethod',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Observation',
        snapshot: {
          element: [
            { id: 'Observation', path: 'Observation' },
            {
              id: 'Observation.method',
              path: 'Observation.method',
              fixedCodeableConcept: {
                coding: [{ system: 'http://example.org/system', code: 'method' }],
                text: 'Method',
              },
            },
          ],
        },
      };

      const issues = deepProfileValidator.validate({
        resource: {
          resourceType: 'Observation',
          method: {
            text: 'Method',
            coding: [{ code: 'method', system: 'http://example.org/system' }],
          },
        },
        resourceType: 'Observation',
        structureDef: profile,
      });

      expect(issues.filter(issue => issue.code === 'profile-fixed-value-mismatch')).toHaveLength(0);
    });

    it('skips malformed snapshot entries and safely formats cyclic mismatches', () => {
      const cyclicValue: Record<string, unknown> = { code: 'actual' };
      cyclicValue.self = cyclicValue;
      const profile = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/malformed-profile',
        name: 'MalformedProfile',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Observation',
        snapshot: {
          element: [
            null,
            {},
            { path: 42 },
            {
              id: 'Observation.method',
              path: 'Observation.method',
              patternCodeableConcept: { code: 'expected' },
            },
          ],
        },
      } as unknown as StructureDefinition;

      expect(() => deepProfileValidator.validate({
        resource: {
          resourceType: 'Observation',
          method: cyclicValue,
        },
        resourceType: 'Observation',
        structureDef: profile,
      })).not.toThrow();

      const issues = deepProfileValidator.validate({
        resource: {
          resourceType: 'Observation',
          method: cyclicValue,
        },
        resourceType: 'Observation',
        structureDef: profile,
      });
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'profile-pattern-mismatch',
        details: expect.objectContaining({
          actualValueType: 'object',
        }),
      }));
      const patternIssue = issues.find(i => i.code === 'profile-pattern-mismatch');
      expect(patternIssue?.details?.actualValue).toBeUndefined();
    });

    it('reports per-field profile-fixed-value-mismatch errors for complex fixed Quantity objects', () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/cholesterol-fixed-high',
        name: 'CholesterolFixedHigh',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Observation',
        snapshot: {
          element: [
            {
              id: 'Observation.referenceRange.high',
              path: 'Observation.referenceRange.high',
              fixedQuantity: {
                value: 4.5,
                unit: 'mmol/L',
                system: 'http://unitsofmeasure.org',
                code: 'mmol/L',
              },
            },
          ],
        },
      };

      const issues = deepProfileValidator.validate({
        resource: {
          resourceType: 'Observation',
          referenceRange: [
            {
              high: {
                value: 5.0,
                unit: 'mg/dL',
                system: 'http://example.org/units',
                code: 'mg/dL',
              },
            },
          ],
        },
        resourceType: 'Observation',
        structureDef: profile,
      });

      const fixedIssues = issues.filter(issue => issue.code === 'profile-fixed-value-mismatch');
      expect(fixedIssues.map(issue => issue.path)).toEqual([
        'Observation.referenceRange[0].high.value',
        'Observation.referenceRange[0].high.unit',
        'Observation.referenceRange[0].high.system',
        'Observation.referenceRange[0].high.code',
      ]);
    });
  });
});

describe("measure-definition-rules", () => {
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
});

describe("mii-hard-slicing-parity", () => {
  interface MiiHardFixture {
    consent: StructureDefinition;
    domainReference: StructureDefinition;
    pathoComposition: StructureDefinition;
    fallKontakt: StructureDefinition;
    entlassungsgrund: StructureDefinition;
    medikationsliste: StructureDefinition;
  }

  const miiFixture = fixture as unknown as MiiHardFixture;

  function createMockValueSetLoader(valueSets: Record<string, string[]>): ValueSetLoaderLike {
    return {
      loadValueSet: async (url: string) => valueSets[url] ?? null,
    };
  }

  function createExtensionValidator(definitions: Record<string, StructureDefinition>): ExtensionValidator {
    const loader = {
      loadProfile: vi.fn(async (url: string) => definitions[url] ?? null),
      pinProfileReference: vi.fn(async (url: string) => url),
    };
    return new ExtensionValidator(
      loader as never,
      { validate: vi.fn().mockResolvedValue([]) } as never,
      { validate: vi.fn().mockResolvedValue([]), validateBinding: vi.fn().mockResolvedValue([]) } as never,
      { validate: vi.fn().mockReturnValue([]) } as never,
    );
  }

  function stripSnapshotToDifferential(sd: StructureDefinition): StructureDefinition {
    const elements = (sd.snapshot?.element ?? []).map(element => ({ ...element }));
    return {
      ...sd,
      snapshot: undefined,
      differential: { element: elements },
    };
  }

  function codesOf(issues: ValidationIssue[]): string[] {
    return issues.map(issue => issue.code ?? '');
  }

  describe('MII R01 Consent and Patho published slicing parity', () => {
    it('matches HAPI oracle behavior on Consent.category (consent-nominal vs counterexample)', async () => {
      const validator = new SlicingValidator({ valueSetLoader: null });
      const consentNominal = {
        resourceType: 'Consent',
        category: [
          { coding: [{ system: 'http://loinc.org', code: '57016-8' }] },
          {
            coding: [{
              system: 'https://www.medizininformatik-initiative.de/fhir/modul-consent/CodeSystem/mii-cs-consent-version-modules',
              code: '2.16.840.1.113883.3.1937.777.24.2.184',
            }],
          },
        ],
      };
      const consentCounterexample = {
        resourceType: 'Consent',
        category: [
          { coding: [{ system: 'https://example.test/other-category', code: '57016-8' }] },
          {
            coding: [{
              system: 'https://example.test/other-category',
              code: '2.16.840.1.113883.3.1937.777.24.2.184',
            }],
          },
        ],
      };

      const nominalIssues = await validator.validateSlicing(
        consentNominal.category,
        'Consent.category',
        miiFixture.consent,
        undefined,
        undefined,
        'R4',
        consentNominal,
        'Consent.category',
      );
      const sliceEvalErrors = nominalIssues.filter(i => i.code === 'profile-slice-validation-error');
      expect(sliceEvalErrors).toHaveLength(4);
      expect(codesOf(nominalIssues)).not.toContain('profile-slice-min-cardinality');

      const unresolvedLoaderValidator = new SlicingValidator({
        valueSetLoader: createMockValueSetLoader({}),
      });
      const unresolvedIssues = await unresolvedLoaderValidator.validateSlicing(
        consentNominal.category,
        'Consent.category',
        miiFixture.consent,
        undefined,
        undefined,
        'R4',
        consentNominal,
        'Consent.category',
      );
      expect(codesOf(unresolvedIssues)).toContain('profile-slice-validation-incomplete');

      const counterIssues = await validator.validateSlicing(
        consentCounterexample.category,
        'Consent.category',
        miiFixture.consent,
        undefined,
        undefined,
        'R4',
        consentCounterexample,
        'Consent.category',
      );
      expect(counterIssues.filter(i => i.code === 'profile-slice-min-cardinality')).toHaveLength(2);
      expect(counterIssues.filter(i => i.code === 'profile-slice-open-unmatched')).toHaveLength(2);
    });

    it('verifies required Consent.category:resultType binding when ValueSet is resolved', async () => {
      const validator = new SlicingValidator({
        valueSetLoader: createMockValueSetLoader({
          'http://fhir.de/ConsentManagement/ValueSet/ResultType': ['http://fhir.de/ConsentManagement/CodeSystem/ResultType|opt-in'],
        }),
      });
      const info = await extractSlicingInfo('Consent.category', miiFixture.consent, async () => null, createMockValueSetLoader({
        'http://fhir.de/ConsentManagement/ValueSet/ResultType': ['http://fhir.de/ConsentManagement/CodeSystem/ResultType|opt-in'],
      }));
      const resultTypeSlice = info.slices.find(slice => slice.sliceName === 'resultType');
      expect(resultTypeSlice?.undiscriminated).not.toBe(true);
      expect(resultTypeSlice?.bindingCodes?.size).toBe(1);

      const issues = await validator.validateSlicing(
        [{ coding: [{ system: 'http://fhir.de/ConsentManagement/CodeSystem/ResultType', code: 'opt-in' }] }],
        'Consent.category',
        miiFixture.consent,
      );
      expect(codesOf(issues)).not.toContain('profile-slice-validation-incomplete');
    });

    it('matches HAPI oracle behavior on Patho Composition.category.coding (nominal vs counterexample)', async () => {
      const validator = new SlicingValidator({ valueSetLoader: null });
      const nominalCoding = [{ system: 'http://ihe-d.de/CodeSystems/IHEXDSclassCode', code: 'BEF' }];
      const counterCoding = [{ system: 'https://example.test/other-category', code: 'BEF' }];

      const nominalIssues = await validator.validateSlicing(
        nominalCoding,
        'Composition.category.coding',
        miiFixture.pathoComposition,
      );
      expect(nominalIssues.filter(i => i.code === 'profile-slice-validation-error')).toHaveLength(1);
      expect(codesOf(nominalIssues)).not.toContain('profile-slice-open-unmatched');

      const counterIssues = await validator.validateSlicing(
        counterCoding,
        'Composition.category.coding',
        miiFixture.pathoComposition,
      );
      expect(counterIssues.filter(i => i.code === 'profile-slice-validation-error')).toHaveLength(1);
      expect(counterIssues.filter(i => i.code === 'profile-slice-open-unmatched')).toHaveLength(1);
    });

    it('avoids false undiscriminated errors when only differential metadata is supplied', async () => {
      const differentialConsent = stripSnapshotToDifferential(miiFixture.consent);
      const differentialInfo = await extractSlicingInfo('Consent.category', differentialConsent, async () => null, null);
      expect(differentialInfo.slices.some(slice => slice.undiscriminated)).toBe(false);
    });
  });

  describe('MII-5 hard slicing and nested extension parity', () => {
    it('validates Fall-Kontakt Encounter.identifier and Encounter.type slices', async () => {
      const validator = new SlicingValidator({
        valueSetLoader: createMockValueSetLoader({
          'http://fhir.de/ValueSet/kontaktebene-de': ['http://fhir.de/CodeSystem/Kontaktebene|einrichtungskontakt'],
          'http://fhir.de/ValueSet/kontaktart-de': ['http://fhir.de/CodeSystem/kontaktart-de|normalstationaer'],
        }),
      });

      const validEncounter = {
        resourceType: 'Encounter',
        identifier: [{
          type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: 'VN' }] },
          system: 'https://www.charite.de/fhir/sid/aufnahmenummer',
          value: 'E0',
        }],
        type: [
          { coding: [{ system: 'http://fhir.de/CodeSystem/Kontaktebene', code: 'einrichtungskontakt' }] },
          { coding: [{ system: 'http://fhir.de/CodeSystem/kontaktart-de', code: 'normalstationaer' }] },
        ],
      };

      const identifierIssues = await validator.validateSlicing(
        validEncounter.identifier,
        'Encounter.identifier',
        miiFixture.fallKontakt,
      );
      expect(identifierIssues).toEqual([]);

      const wrongIdentifierIssues = await validator.validateSlicing(
        [{
          type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: 'MR' }] },
          system: 'https://www.charite.de/fhir/sid/aufnahmenummer',
          value: 'E0',
        }],
        'Encounter.identifier',
        miiFixture.fallKontakt,
      );
      expect(codesOf(wrongIdentifierIssues)).toContain('profile-slice-open-unmatched');

      const validTypeIssues = await validator.validateSlicing(
        validEncounter.type,
        'Encounter.type',
        miiFixture.fallKontakt,
      );
      expect(validTypeIssues).toEqual([]);

      const duplicateKontaktebeneIssues = await validator.validateSlicing(
        [validEncounter.type[0], validEncounter.type[0]],
        'Encounter.type',
        miiFixture.fallKontakt,
      );
      expect(codesOf(duplicateKontaktebeneIssues)).toContain('profile-slice-max-cardinality');
    });

    it('validates Fall-Kontakt Entlassungsgrund and Consent DomainReference nested sub-extensions', async () => {
      const entlassungUrl = 'http://fhir.de/StructureDefinition/Entlassungsgrund';
      const domainRefUrl = 'http://fhir.de/ConsentManagement/StructureDefinition/DomainReference';
      const hostEncounterProfile: StructureDefinition = {
        ...miiFixture.fallKontakt,
        snapshot: {
          element: [
            ...(miiFixture.fallKontakt.snapshot?.element ?? []),
            {
              id: 'Encounter.hospitalization.dischargeDisposition.extension:Entlassungsgrund',
              path: 'Encounter.hospitalization.dischargeDisposition.extension',
              sliceName: 'Entlassungsgrund',
              min: 0,
              max: '1',
              type: [{ code: 'Extension', profile: [entlassungUrl] }],
            } as ElementDefinition,
          ],
        },
      };
      const hostConsentProfile: StructureDefinition = {
        ...miiFixture.consent,
        snapshot: {
          element: [
            ...(miiFixture.consent.snapshot?.element ?? []),
          ],
        },
      };

      const extensionValidator = createExtensionValidator({
        [entlassungUrl]: miiFixture.entlassungsgrund,
        [domainRefUrl]: miiFixture.domainReference,
      });

      const validEncounter = {
        resourceType: 'Encounter',
        hospitalization: {
          dischargeDisposition: {
            extension: [{
              url: entlassungUrl,
              extension: [
                { url: 'ErsteUndZweiteStelle', valueCoding: { system: 'http://fhir.de/CodeSystem/dkgev/EntlassungsgrundErsteUndZweiteStelle', code: '01' } },
                { url: 'DritteStelle', valueCoding: { system: 'http://fhir.de/CodeSystem/dkgev/EntlassungsgrundDritteStelle', code: '1' } },
              ],
            }],
          },
        },
      };
      const validExtIssues = await extensionValidator.validateExtensions(validEncounter, hostEncounterProfile, {
        resource: validEncounter,
        profileSD: hostEncounterProfile,
        strictMode: false,
        fhirVersion: 'R4',
        profileUrl: hostEncounterProfile.url,
        getValueAtPath: (value, path) => getValueAtPath(value, path),
      });
      expect(validExtIssues.filter(i => i.severity === 'error')).toEqual([]);

      const invalidSubExtEncounter = {
        resourceType: 'Encounter',
        hospitalization: {
          dischargeDisposition: {
            extension: [{
              url: entlassungUrl,
              extension: [{ url: 'invalidSub', valueString: 'bad' }],
            }],
          },
        },
      };
      const invalidExtIssues = await extensionValidator.validateExtensions(invalidSubExtEncounter, hostEncounterProfile, {
        resource: invalidSubExtEncounter,
        profileSD: hostEncounterProfile,
        strictMode: false,
        fhirVersion: 'R4',
        profileUrl: hostEncounterProfile.url,
        getValueAtPath: (value, path) => getValueAtPath(value, path),
      });
      expect(codesOf(invalidExtIssues)).toContain('profile-extension-subextension-invalid');

      const invalidDomainRefConsent = {
        resourceType: 'Consent',
        extension: [{
          url: domainRefUrl,
          extension: [{ url: 'invalidDomSub', valueString: 'bad' }],
        }],
      };
      const domainIssues = await extensionValidator.validateExtensions(invalidDomainRefConsent, hostConsentProfile, {
        resource: invalidDomainRefConsent,
        profileSD: hostConsentProfile,
        strictMode: false,
        fhirVersion: 'R4',
        profileUrl: hostConsentProfile.url,
        getValueAtPath: (value, path) => getValueAtPath(value, path),
      });
      expect(codesOf(domainIssues)).toContain('profile-extension-subextension-invalid');
      expect(codesOf(domainIssues)).toContain('profile-extension-min-cardinality');
    });

    it('validates Medikationsliste List.code.coding required medCode and contextCode slices', async () => {
      const validator = new SlicingValidator({
        valueSetLoader: createMockValueSetLoader({
          'https://www.medizininformatik-initiative.de/fhir/core/modul-medikation/ValueSet/fallkontext': [
            'http://ihe-d.de/CodeSystems/FallkontextBeiDokumentenerstellung|E200',
          ],
        }),
      });

      const validCodings = [
        { system: 'http://terminology.hl7.org/CodeSystem/list-example-use-codes', code: 'medications' },
        { system: 'http://ihe-d.de/CodeSystems/FallkontextBeiDokumentenerstellung', code: 'E200' },
      ];
      const validIssues = await validator.validateSlicing(validCodings, 'List.code.coding', miiFixture.medikationsliste);
      expect(validIssues).toEqual([]);

      const invalidIssues = await validator.validateSlicing(
        [{ system: 'https://example.test/other', code: 'other' }],
        'List.code.coding',
        miiFixture.medikationsliste,
      );
      expect(invalidIssues.filter(i => i.code === 'profile-slice-min-cardinality')).toHaveLength(2);
      expect(codesOf(invalidIssues)).toContain('profile-slice-open-unmatched');
    });
  });
});

describe("uri-format-validator", () => {
  describe('validateUriFormat', () => {
    it('suggests urn:oid for bare OID values', () => {
      const issue = validateUriFormat(
        '2.16.840.1.113883.6.88',
        'Observation.identifier[0].system',
        'Observation',
      );

      expect(issue).toEqual(expect.objectContaining({
        code: 'structural-invalid-uri',
        details: expect.objectContaining({
          value: '2.16.840.1.113883.6.88',
          suggestedUri: 'urn:oid:2.16.840.1.113883.6.88',
          fixHint: expect.stringContaining('urn:oid:2.16.840.1.113883.6.88'),
        }),
      }));
    });

    // 1.1 and 1.2 are syntactically well-formed but, like the reference
    // validator, treated as registration-authority roots rather than namespaces.
    it.each(['urn:oid:1', 'urn:oid:1.40.3', 'urn:oid:2.03.4', 'urn:oid:1.1', 'urn:oid:1.2'])(
      'rejects syntactically invalid OID URIs: %s',
      (value) => {
        expect(validateUriFormat(
          value,
          'DocumentReference.contained[1].identifier[0].system',
          'DocumentReference',
        )).toEqual(expect.objectContaining({
          code: 'structural-invalid-uri',
          severity: 'error',
          details: expect.objectContaining({
            value,
            expectedUriType: 'OID URN',
          }),
        }));
      },
    );

    it('accepts valid OID URIs', () => {
      expect(validateUriFormat(
        'urn:oid:1.2.840.10008.2.16.4',
        'DocumentReference.identifier[0].system',
        'DocumentReference',
      )).toBeNull();

      expect(validateUriFormat(
        'urn:oid:2.999.3',
        'DocumentReference.identifier[0].system',
        'DocumentReference',
      )).toBeNull();

      expect(validateUriFormat(
        'urn:oid:1.3.6',
        'DocumentReference.contained[1].identifier[0].system',
        'DocumentReference',
      )).toBeNull();
    });

    it.each([
      ['urn:uuid:questionnaire', 'Bundle.entry[0].fullUrl'],
      ['urn:uuid:questionnaire', 'Bundle.entry[2].resource.questionnaire'],
      ['urn:uuid:C757873D-EC9A-4326-A141-556F43239520', 'Observation.code.coding[0].system'],
    ])('rejects the urn:uuid %s at %s', (value, path) => {
      expect(validateUriFormat(value, path, 'Bundle')).toEqual(expect.objectContaining({
        code: 'structural-invalid-uri',
        severity: 'error',
        details: expect.objectContaining({ value, expectedUriType: 'UUID URN' }),
      }));
    });

    it.each([
      'urn:uuid:c757873d-ec9a-4326-a141-556f43239520',
      'urn:uuid:c757873d-ec9a-4326-a141-556f43239520#contained',
      'urn:uuid:c757873d-ec9a-4326-a141-556f43239520|1.0',
    ])('accepts the urn:uuid %s', (value) => {
      expect(validateUriFormat(value, 'QuestionnaireResponse.questionnaire', 'QuestionnaireResponse')).toBeNull();
    });

    it('does not hide invalid OIDs in Coding.system relative-URI paths', () => {
      expect(validateUriFormat(
        'urn:oid:1',
        'Observation.code.coding[0].system',
        'Observation',
      )).toEqual(expect.objectContaining({
        code: 'structural-invalid-uri',
        severity: 'error',
      }));
    });

    it('suggests an https URI for www-prefixed values without a scheme', () => {
      const issue = validateUriFormat(
        'www.uwearme.com/measures',
        'Observation.identifier[0].system',
        'Observation',
      );

      expect(issue).toEqual(expect.objectContaining({
        code: 'structural-invalid-uri',
        details: expect.objectContaining({
          value: 'www.uwearme.com/measures',
          suggestedUri: 'https://www.uwearme.com/measures',
          fixHint: expect.stringContaining('https://www.uwearme.com/measures'),
        }),
      }));
    });

    it('keeps generic absolute URI guidance when there is no safe direct rewrite', () => {
      const issue = validateUriFormat(
        'any_data_to_fhir/tags',
        'Observation.identifier[0].system',
        'Observation',
      );

      expect(issue).toEqual(expect.objectContaining({
        code: 'structural-invalid-uri',
        details: expect.objectContaining({
          value: 'any_data_to_fhir/tags',
          fixHint: expect.stringContaining('absolute URI'),
        }),
      }));
      expect(issue?.details).not.toHaveProperty('suggestedUri');
    });

    it('does not report structural invalid-uri for Coding.system values', () => {
      expect(validateUriFormat(
        'GPI',
        'Medication.code.coding[1].system',
        'Medication',
      )).toBeNull();

      expect(validateUriFormat(
        '357',
        'MedicationDispense.medication.concept.coding[0].system',
        'MedicationDispense',
      )).toBeNull();

      expect(validateUriFormat(
        'Custom',
        'Questionnaire.item[0].code[0].system',
        'Questionnaire',
      )).toBeNull();

      expect(validateUriFormat(
        'Custom',
        'Questionnaire.item[0].answerOption[0].valueCoding.system',
        'Questionnaire',
      )).toBeNull();

      expect(validateUriFormat(
        'docattr_documentsubtype',
        'DocumentReference.meta.tag[2].system',
        'DocumentReference',
      )).toBeNull();

      expect(validateUriFormat(
        'local-security-labels',
        'Patient.meta.security[0].system',
        'Patient',
      )).toBeNull();
    });

    it('allows relative type names and element paths in StructureDefinition.type', () => {
      expect(validateUriFormat(
        'Patient',
        'StructureDefinition.type',
        'StructureDefinition',
      )).toBeNull();

      expect(validateUriFormat(
        'Address.city',
        'StructureDefinition.type',
        'StructureDefinition',
      )).toBeNull();
    });

    it('allows relative uri values in ValueSet expansion parameters', () => {
      expect(validateUriFormat(
        'false',
        'ValueSet.expansion.parameter[0].value[x]',
        'ValueSet',
      )).toBeNull();
    });

    it('allows FHIR type names in operationdefinition-allowed-type extensions', () => {
      expect(validateUriFormat(
        'Questionnaire',
        'OperationDefinition.parameter[1].extension[0].value[x]',
        'OperationDefinition',
      )).toBeNull();

      expect(validateUriFormat(
        'Reference',
        'OperationDefinition.parameter[3].part[1].extension[0].value[x]',
        'OperationDefinition',
      )).toBeNull();
    });

    it('allows relative Expression.reference URI values', () => {
      expect(validateUriFormat(
        'cql/QuestionnaireLogicLibrary|1.0',
        'PlanDefinition.action[0].condition[0].expression.reference',
        'PlanDefinition',
      )).toBeNull();
    });

    it('allows known relative FHIR resource names in Reference.type fields', () => {
      expect(validateUriFormat(
        'Patient',
        'DocumentReference.context.related[0].type',
        'DocumentReference',
      )).toBeNull();
    });

    it('classifies unknown relative Reference.type values as reference warnings', () => {
      const issue = validateUriFormat(
        'vendor-defined',
        'DocumentReference.context.related[1].type',
        'DocumentReference',
      );

      expect(issue).toEqual(expect.objectContaining({
        code: 'reference-type-unknown',
        aspect: 'reference',
        severity: 'warning',
        path: 'DocumentReference.context.related[1].type',
        details: expect.objectContaining({
          value: 'vendor-defined',
          referencedResourceType: 'vendor-defined',
        }),
      }));
    });

    it('does not treat DataRequirement.type values as Reference.type', () => {
      expect(validateUriFormat(
        'Coding',
        'EvidenceVariable.characteristic[0].definitionDataRequirement.type',
        'EvidenceVariable',
      )).toBeNull();

      expect(validateUriFormat(
        'Observation',
        'Library.dataRequirement[0].type',
        'Library',
      )).toBeNull();
    });

    it('allows relative FHIR type codes in action and trigger data requirements', () => {
      expect(validateUriFormat(
        'Patient',
        'PlanDefinition.action[0].input[0].type',
        'PlanDefinition',
      )).toBeNull();

      expect(validateUriFormat(
        'Coding',
        'TriggerDefinition.data[0].type',
        'SubscriptionTopic',
      )).toBeNull();
    });

    it('still rejects relative canonical values', () => {
      const issue = validateUriFormat(
        'Questionnaire/patient-create',
        'QuestionnaireResponse.questionnaire',
        'QuestionnaireResponse',
      );

      expect(issue).toEqual(expect.objectContaining({
        code: 'structural-invalid-uri',
        severity: 'error',
        details: expect.objectContaining({
          expectedUriType: 'canonical URL',
          targetResourceType: 'Questionnaire',
          fixHint: expect.stringContaining('Questionnaire.url canonical'),
        }),
      }));
    });

    it('rejects canonical URLs that contain raw whitespace', () => {
      const issue = validateUriFormat(
        'http://h17.org.au/fhir/StructureDefinition/au-diagnostic request',
        'Task.meta.profile[0]',
        'Task',
      );

      expect(issue).toEqual(expect.objectContaining({
        code: 'structural-invalid-uri',
        severity: 'error',
        message: expect.stringContaining('contains whitespace'),
        details: expect.objectContaining({
          value: 'http://h17.org.au/fhir/StructureDefinition/au-diagnostic request',
          fixHint: expect.stringContaining('without spaces'),
        }),
      }));
    });

    it('explains relative Library references in canonical library fields', () => {
      const issue = validateUriFormat(
        'Library/example',
        'PlanDefinition.library[0]',
        'PlanDefinition',
      );

      expect(issue).toEqual(expect.objectContaining({
        code: 'structural-invalid-uri',
        severity: 'error',
        details: expect.objectContaining({
          value: 'Library/example',
          expectedUriType: 'canonical URL',
          targetResourceType: 'Library',
          fixHint: 'Use the target Library.url canonical, not the relative FHIR REST reference \'Library/example\'.',
        }),
      }));
    });

    it('explains relative definitional resources in RelatedArtifact.resource fields', () => {
      const issue = validateUriFormat(
        'ActivityDefinition/referralPrimaryCareMentalHealth',
        'PlanDefinition.relatedArtifact[1].resource',
        'PlanDefinition',
      );

      expect(issue).toEqual(expect.objectContaining({
        code: 'structural-invalid-uri',
        severity: 'error',
        details: expect.objectContaining({
          expectedUriType: 'canonical URL',
          targetResourceType: 'ActivityDefinition',
          fixHint: expect.stringContaining('ActivityDefinition.url canonical'),
        }),
      }));
    });

    it('allows relative MessageDefinition eventUri references', () => {
      expect(validateUriFormat(
        '/EventDefinition/496974',
        'MessageDefinition.eventUri',
        'MessageDefinition',
      )).toBeNull();
    });

    it('rejects relative MessageDefinition canonical references', () => {
      const focusProfileIssue = validateUriFormat(
        'StructureDefinition/example',
        'MessageDefinition.focus[0].profile',
        'MessageDefinition',
      );

      expect(focusProfileIssue).toEqual(expect.objectContaining({
        code: 'structural-invalid-uri',
        severity: 'error',
      }));

      const allowedResponseIssue = validateUriFormat(
        'MessageDefinition/external-admission-response',
        'MessageDefinition.allowedResponse[0].message',
        'MessageDefinition',
      );

      expect(allowedResponseIssue).toEqual(expect.objectContaining({
        code: 'structural-invalid-uri',
        severity: 'error',
      }));
    });

    it('allows relative ValueSet expansion metadata URI values', () => {
      expect(validateUriFormat(
        'false',
        'ValueSet.expansion.parameter[0].valueUri',
        'ValueSet',
      )).toBeNull();

      expect(validateUriFormat(
        '1VIjyWcSttwwslSbQ1M09huH',
        'ValueSet.expansion.identifier',
        'ValueSet',
      )).toBeNull();

      expect(validateUriFormat(
        'codesystems/SNOMEDCT-CH/2022-06-07',
        'ValueSet.expansion.contains[0].system',
        'ValueSet',
      )).toBeNull();
    });

    it('allows FHIR resource names in TestScript operation resource fields', () => {
      expect(validateUriFormat(
        'Patient',
        'TestScript.setup.action[0].operation.resource',
        'TestScript',
      )).toBeNull();

      expect(validateUriFormat(
        'Observation',
        'TestScript.test[0].action[0].operation.resource',
        'TestScript',
      )).toBeNull();

      expect(validateUriFormat(
        'Encounter',
        'TestScript.teardown.action[0].operation.resource',
        'TestScript',
      )).toBeNull();
    });

    it('allows FHIR resource names in TestScript assert resource fields', () => {
      expect(validateUriFormat(
        'Patient',
        'TestScript.setup.action[0].assert.resource',
        'TestScript',
      )).toBeNull();

      expect(validateUriFormat(
        'Bundle',
        'TestScript.test[0].action[2].assert.resource',
        'TestScript',
      )).toBeNull();
    });

    it('allows relative TestReport detail and participant URI values observed in Java baselines', () => {
      expect(validateUriFormat(
        'Parameters/10918768-c4ed-4798-b8c4-3dbe557fcf15/_history/1',
        'TestReport.setup.action[0].operation.detail',
        'TestReport',
      )).toBeNull();

      expect(validateUriFormat(
        'Bundle/bfeccc8a-94df-4037-84f9-e73137059d40/_history/1',
        'TestReport.test[0].action[0].assert.detail',
        'TestReport',
      )).toBeNull();

      expect(validateUriFormat(
        'pandoraUrl',
        'TestReport.participant[0].uri',
        'TestReport',
      )).toBeNull();
    });

    it('allows relative URIs in extension valueUri values (Java parity)', () => {
      // PDex mTLS endpoint examples carry scheme-less IG references.
      expect(validateUriFormat(
        'hl7.org/fhir/us/davinci-pdex',
        "Endpoint.extension[url='http://hl7.org/fhir/us/davinci-pdex/StructureDefinition/base-ext-endpoint-usecase'].extension[url='standard'].valueUri",
        'Endpoint',
      )).toBeNull();

      expect(validateUriFormat(
        'hl7.org/fhir/us/davinci-pdex',
        'Endpoint.extension[0].extension[1].valueUri',
        'Endpoint',
      )).toBeNull();
    });

    it('allows relative ElementDefinition ids in Questionnaire item definitions', () => {
      expect(validateUriFormat(
        'Patient.birthDate',
        'Questionnaire.item[1].definition',
        'Questionnaire',
      )).toBeNull();

      expect(validateUriFormat(
        'a9e99fcf535a4c08a249c77754d5b07d',
        'Questionnaire.item[0].item[1].definition',
        'Questionnaire',
      )).toBeNull();
    });

    it('allows relative element-path tokens in ArtifactAssessment content paths', () => {
      expect(validateUriFormat(
        'overallSummary',
        'ArtifactAssessment.content[0].path[0]',
        'ArtifactAssessment',
      )).toBeNull();

      // content.component recurses content, so nested comment paths end in component.path
      expect(validateUriFormat(
        'identifier',
        'ArtifactAssessment.content[4].component[3].path[0]',
        'ArtifactAssessment',
      )).toBeNull();
    });

    it('allows relative policy identifiers in AuditEvent.agent.policy', () => {
      expect(validateUriFormat(
        '_5a6b51b7-cd3e-4629-aac8-9846cbc3cf84',
        'AuditEvent.agent[0].policy[0]',
        'AuditEvent',
      )).toBeNull();
    });

    it('keeps the absolute-URI requirement outside extension values', () => {
      expect(validateUriFormat(
        'hl7.org/fhir/us/davinci-pdex',
        'Questionnaire.url',
        'Questionnaire',
      )).toEqual(expect.objectContaining({
        code: 'structural-invalid-uri',
        severity: 'error',
      }));

      // valueCanonical stays a canonical slot even inside extensions.
      expect(validateUriFormat(
        'ValueSet/some-local-id',
        'Endpoint.extension[0].valueCanonical',
        'Endpoint',
      )).toEqual(expect.objectContaining({
        code: 'structural-invalid-uri',
        severity: 'error',
      }));
    });

    // smart-r4 ClinicalImpression/3689267: a plain uri may be relative.
    it.each([
      ['QuestionnaireResponse/3689263', 'ClinicalImpression.protocol[0]'],
      ['contracts/terms', 'Contract.url'],
    ])('accepts the relative uri %s at %s', (value, path) => {
      expect(validateUriFormat(value, path, path.split('.')[0])).toBeNull();
    });

    it.each([
      ['ValueSet/local', 'Questionnaire.item[0].answerValueSet', 'canonical'],
      ['length', 'Questionnaire.contained[0].url', 'uri'],
      ['ValueSet/local', 'Bundle.entry[1].resource.url', 'uri'],
    ] as const)('requires an absolute %s at %s', (value, path, primitiveType) => {
      expect(validateUriFormat(value, path, path.split('.')[0], undefined, primitiveType)).toEqual(expect.objectContaining({
        code: 'structural-invalid-uri',
        severity: 'error',
      }));
    });
  });
});

describe("validate-code-cache", () => {
  describe('validate-code cache', () => {
    it('is empty after clear', () => {
      const operationCache = new TerminologyOperationCache();
      operationCache.storeValidateCode('test', true);
      operationCache.clearValidateCode();
      expect(operationCache.getStats().validateCodeResultCount).toBe(0);
    });

    it('tracks entries as the real validateCode flow writes them', async () => {
      // Exercise the cache indirectly via validateCode. We mock axios so the
      // "HTTP call" returns a deterministic Parameters result; each unique
      // (system, code, valueSet) tuple adds one entry.
      vi.resetModules();
      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(),
            get: vi.fn().mockResolvedValue({
              data: {
                resourceType: 'Parameters',
                parameter: [{ name: 'result', valueBoolean: true }],
              },
            }),
           };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { TerminologyApiClient } =
        await import('../terminology-api-client');

      const operationCache = new TerminologyOperationCache();
      const client = new TerminologyApiClient({
        serverUrl: 'https://tx.example.com/r4',
        strategy: 'server-first',
      }, new ValueSetCache(), operationCache);
      const size = () => operationCache.getStats().validateCodeResultCount;

      const a = await client.validateCode('A', 'http://x.sys', 'http://vs/1');
      expect(a).toBe(true);
      expect(size()).toBe(1);

      // Same tuple — hits the cache, no new entry.
      const a2 = await client.validateCode('A', 'http://x.sys', 'http://vs/1');
      expect(a2).toBe(true);
      expect(size()).toBe(1);

      // Different code — new entry.
      await client.validateCode('B', 'http://x.sys', 'http://vs/1');
      expect(size()).toBe(2);

      // Different valueSet — new entry.
      await client.validateCode('A', 'http://x.sys', 'http://vs/2');
      expect(size()).toBe(3);

      // Clear drops everything.
      operationCache.clearValidateCode();
      expect(size()).toBe(0);

      vi.doUnmock('../terminology-http-transport');
    });

    it('distinguishes an authoritative negative response from an unavailable check', async () => {
      vi.resetModules();
      const get = vi.fn()
        .mockResolvedValueOnce({
          data: {
            resourceType: 'Parameters',
            parameter: [{ name: 'result', valueBoolean: false }],
          },
        })
        .mockRejectedValueOnce(new Error('terminology server unavailable'));

      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(), get  };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { TerminologyApiClient } = await import('../terminology-api-client');
      const client = new TerminologyApiClient({
        serverUrl: 'https://tx.example.com/r4',
        strategy: 'server-first',
      });

      await expect(client.validateCodeOutcome(
        'outside-required-set',
        'http://x.sys',
        'http://vs/required',
        'required',
      )).resolves.toBe('invalid');
      await expect(client.validateCodeOutcome(
        'not-checked',
        'http://x.sys',
        'http://vs/unavailable',
        'required',
      )).resolves.toBe('unverified');

      vi.doUnmock('../terminology-http-transport');
    });

    it('coalesces concurrent validate-code requests for the same tuple', async () => {
      vi.resetModules();
      let resolveGet: ((value: unknown) => void) | undefined;
      const get = vi.fn().mockImplementation(() => new Promise(resolve => {
        resolveGet = resolve;
      }));

      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(),
            get,
           };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { TerminologyApiClient } =
        await import('../terminology-api-client');

      const client = new TerminologyApiClient({
        serverUrl: 'https://tx.example.com/r4',
        strategy: 'server-first',
      });

      const first = client.validateCode('A', 'http://x.sys', 'http://vs/1');
      const second = client.validateCode('A', 'http://x.sys', 'http://vs/1');
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(1));

      resolveGet?.({
        data: {
          resourceType: 'Parameters',
          parameter: [{ name: 'result', valueBoolean: true }],
        },
      });

      await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
      expect(get).toHaveBeenCalledTimes(1);

      vi.doUnmock('../terminology-http-transport');
    });

    it('scopes unresolvable ValueSet results to the requested system version', async () => {
      vi.resetModules();
      const notResolvable = {
        isAxiosError: true,
        response: {
          status: 404,
          data: {
            resourceType: 'OperationOutcome',
            issue: [{
              severity: 'error',
              code: 'not-found',
              details: { text: 'ValueSet could not be resolved' },
            }],
          },
        },
      };
      const get = vi.fn()
        .mockRejectedValueOnce(notResolvable)
        .mockResolvedValue({
          data: {
            resourceType: 'Parameters',
            parameter: [{ name: 'result', valueBoolean: true }],
          },
        });

      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(),
            get,
           };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { TerminologyApiClient } =
        await import('../terminology-api-client');

      const client = new TerminologyApiClient({
        serverUrl: 'https://tx.example.com/r4',
        strategy: 'server-first',
      });

      const valueSetUrl = 'http://vs/not-resolvable';
      const system = 'http://x.sys';
      expect(await client.validateCode(
        'A', system, valueSetUrl, 'required', undefined, 'edition-1',
      )).toBe(true);
      expect(await client.validateCode(
        'B', system, valueSetUrl, 'required', undefined, 'edition-1',
      )).toBe(true);
      expect(client.isValueSetNotResolvable(
        valueSetUrl, undefined, system, 'edition-1',
      )).toBe(true);

      expect(await client.validateCode(
        'C', system, valueSetUrl, 'required', undefined, 'edition-2',
      )).toBe(true);
      expect(await client.validateCode(
        'D', system, valueSetUrl, 'required',
      )).toBe(true);
      expect(await client.validateCode(
        'E', 'http://y.sys', valueSetUrl, 'required', undefined, 'edition-1',
      )).toBe(true);

      expect(client.isValueSetNotResolvable(
        valueSetUrl, undefined, system, 'edition-2',
      )).toBe(false);
      expect(get).toHaveBeenCalledTimes(4);

      vi.doUnmock('../terminology-http-transport');
    });

    it('isolates required and fail-open binding results in the validate-code cache', async () => {
      vi.resetModules();
      const get = vi.fn().mockRejectedValue({
        isAxiosError: true,
        response: {
          status: 422,
          data: {
            resourceType: 'OperationOutcome',
            issue: [{
              severity: 'error',
              code: 'code-invalid',
              details: { text: 'Unknown code' },
            }],
          },
        },
      });

      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(),
            get,
           };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { TerminologyApiClient } =
        await import('../terminology-api-client');
      const operationCache = new TerminologyOperationCache();
      const client = new TerminologyApiClient({
        serverUrl: 'https://tx.example.com/r4',
        strategy: 'server-first',
      }, new ValueSetCache(), operationCache);

      expect(await client.validateCode(
        'A',
        'http://x.sys',
        'http://vs/strength-order-a',
        'extensible',
      )).toBe(true);
      expect(await client.validateCode(
        'A',
        'http://x.sys',
        'http://vs/strength-order-a',
        'required',
      )).toBe(false);

      operationCache.clearValidateCode();

      expect(await client.validateCode(
        'B',
        'http://x.sys',
        'http://vs/strength-order-b',
        'required',
      )).toBe(false);
      expect(await client.validateCode(
        'B',
        'http://x.sys',
        'http://vs/strength-order-b',
        'preferred',
      )).toBe(true);

      expect(get).toHaveBeenCalledTimes(4);

      vi.doUnmock('../terminology-http-transport');
    });

    it('passes mTLS credentials through the terminology request agent', async () => {
      vi.resetModules();
      const get = vi.fn().mockResolvedValue({
        data: {
          resourceType: 'Parameters',
          parameter: [{ name: 'result', valueBoolean: true }],
        },
      });

      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(),
            get,
           };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { TerminologyApiClient } = await import('../terminology-api-client');
      const client = new TerminologyApiClient({
        serverUrl: 'https://ontoserver.example/fhir',
        strategy: 'server-first',
        auth: {
          type: 'mtls',
          clientCert: '-----BEGIN CERTIFICATE-----\ncert\n-----END CERTIFICATE-----',
          clientKey: 'test-client-key-material',
          caCert: '-----BEGIN CERTIFICATE-----\nca\n-----END CERTIFICATE-----',
          rejectUnauthorized: false,
        },
      });

      await client.validateCode('A', 'http://loinc.org', 'http://vs/1');

      const requestConfig = get.mock.calls[0]?.[1] as {
        headers: Record<string, string>;
        httpsAgent: { options: Record<string, unknown> };
      };
      expect(requestConfig.headers.Authorization).toBeUndefined();
      expect(requestConfig.headers.Accept).toBe('application/fhir+json');
      expect(requestConfig.httpsAgent.options.cert).toContain('cert');
      expect(requestConfig.httpsAgent.options.key).toContain('key');
      expect(requestConfig.httpsAgent.options.ca).toContain('ca');
      expect(requestConfig.httpsAgent.options.rejectUnauthorized).toBe(false);

      vi.doUnmock('../terminology-http-transport');
    });

    it('opens the ValueSet validate-code circuit after transient failures', async () => {
      vi.resetModules();
      const get = vi.fn().mockRejectedValue(new Error('timeout of 5000ms exceeded'));

      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(),
            get,
           };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { TerminologyApiClient } = await import('../terminology-api-client');
      const client = new TerminologyApiClient({
        serverUrl: 'https://tx.example.com/r4',
        strategy: 'server-first',
      });

      expect(await client.validateCode('A', 'http://x.sys', 'http://vs/1')).toBe(false);
      expect(await client.validateCode('B', 'http://x.sys', 'http://vs/1')).toBe(false);
      expect(get).toHaveBeenCalledTimes(2);

      expect(await client.validateCode('C', 'http://x.sys', 'http://vs/1')).toBe(false);
      expect(get).toHaveBeenCalledTimes(2);

      vi.doUnmock('../terminology-http-transport');
    });

    it('keeps the ValueSet validate-code circuit closed after slow HTTP 200 responses', async () => {
      vi.resetModules();
      vi.useFakeTimers();
      const get = vi.fn().mockImplementation(async () => {
        await vi.advanceTimersByTimeAsync(5);
        return {
          data: {
            resourceType: 'Parameters',
            parameter: [{ name: 'result', valueBoolean: true }],
          },
        };
      });

      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(),
            get,
           };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      try {
        const { TerminologyApiClient } = await import('../terminology-api-client');
        const client = new TerminologyApiClient({
          serverUrl: 'https://slow-tx.example.com/r4',
          strategy: 'server-first',
          serverDelegation: {
            expandValueSets: true,
            validateCodes: true,
            cacheResults: true,
            cacheTTLSeconds: 3600,
            slowResponseThresholdMs: 1,
          },
        });

        expect(await client.validateCode('A', 'http://x.sys', 'http://vs/1')).toBe(true);
        expect(await client.validateCode('B', 'http://x.sys', 'http://vs/1')).toBe(true);
        expect(await client.validateCode('C', 'http://x.sys', 'http://vs/1')).toBe(true);
        expect(get).toHaveBeenCalledTimes(3);

        expect(await client.validateCode('D', 'http://x.sys', 'http://vs/1')).toBe(true);
        expect(get).toHaveBeenCalledTimes(4);
      } finally {
        vi.useRealTimers();
        vi.doUnmock('../terminology-http-transport');
      }
    });

    it('leaves direct CodeSystem validation unverified when no terminology server is configured', async () => {
      vi.resetModules();
      const get = vi.fn();

      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(),
            get,
           };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { TerminologyApiClient } = await import('../terminology-api-client');
      const { isVerifiedCodeSystemResult } = await import('../code-system-validation-evidence');
      const { buildCodeSystemResultIssues } = await import('../../core/executors/terminology-code-system-result-issues');
      const client = new TerminologyApiClient({
        strategy: 'local-first',
      });

      const result = await client.validateCodeInCodeSystem(
        '77606-2',
        'http://loinc.org',
        'Weight-for-length Per age and sex',
        undefined,
        '2.0.0',
      );

      expect(result).toMatchObject({ valid: true, reason: 'no-server', message: expect.stringContaining('no terminology server') });
      expect(isVerifiedCodeSystemResult(result)).toBe(false);
      expect(buildCodeSystemResultIssues(
        { code: '77606-2', system: 'http://loinc.org', version: '2.0.0' },
        result, 'Observation.code.coding', 0, true,
      )).toEqual([expect.objectContaining({
        code: 'terminology-codesystem-unverified', severity: 'information',
        path: 'Observation.code.coding[0].code',
        details: expect.objectContaining({
          reason: 'no-server', validationComplete: false, validationStatus: 'incomplete',
          codeSystemVersion: '2.0.0',
        }),
      })]);
      expect(get).not.toHaveBeenCalled();

      vi.doUnmock('../terminology-http-transport');
    });

    it('sends Coding.version and keeps SNOMED editions in separate cache entries', async () => {
      vi.resetModules();
      const get = vi.fn().mockResolvedValue({
        data: {
          resourceType: 'Parameters',
          parameter: [{ name: 'result', valueBoolean: true }],
        },
      });
      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(), get  };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { TerminologyApiClient } = await import('../terminology-api-client');
      const client = new TerminologyApiClient({
        strategy: 'server-first',
        serverUrl: 'https://snomed.example/fhir',
      });
      const system = 'http://snomed.info/sct';
      const international = 'http://snomed.info/sct/900000000000207008/version/20250701';
      const national = 'http://snomed.info/sct/999000041000000102/version/20250701';

      await client.validateCodeInCodeSystem('123456', system, undefined, undefined, international);
      await client.validateCodeInCodeSystem('123456', system, undefined, undefined, international);
      await client.validateCodeInCodeSystem('123456', system, undefined, undefined, national);

      expect(get).toHaveBeenCalledTimes(2);
      expect(get.mock.calls[0]?.[1]).toMatchObject({ params: { version: international } });
      expect(get.mock.calls[1]?.[1]).toMatchObject({ params: { version: national } });
      vi.doUnmock('../terminology-http-transport');
    });

    it('isolates direct CodeSystem circuit breakers by terminology server', async () => {
      vi.resetModules();
      const brokenServer = 'https://broken-tx.example.com/r4';
      const healthyServer = 'https://healthy-tx.example.com/r4';
      const get = vi.fn().mockImplementation(async (url: string) => {
        if (url.startsWith(brokenServer)) {
          throw new Error('connect ECONNREFUSED');
        }
        return {
          data: {
            resourceType: 'Parameters',
            parameter: [{ name: 'result', valueBoolean: true }],
          },
        };
      });

      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(),
            get,
           };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { TerminologyApiClient } = await import('../terminology-api-client');
      const client = new TerminologyApiClient({
        strategy: 'server-first',
      });

      for (const code of ['A', 'B', 'C']) {
        await client.validateCodeInCodeSystem(
          code,
          'http://loinc.org',
          undefined,
          { url: brokenServer },
        );
      }

      const healthyResult = await client.validateCodeInCodeSystem(
        'D',
        'http://loinc.org',
        undefined,
        { url: healthyServer },
      );

      expect(healthyResult).toMatchObject({ valid: true });
      expect(get).toHaveBeenCalledTimes(3);
      expect(get.mock.calls[2]?.[0]).toBe(
        `${healthyServer}/CodeSystem/$validate-code`,
      );

      vi.doUnmock('../terminology-http-transport');
    });

    it('does not reuse OAuth tokens across scoped terminology servers', async () => {
      vi.resetModules();
      const post = vi.fn()
        .mockResolvedValueOnce({
          data: { access_token: 'token-a', expires_in: 3600 },
        })
        .mockResolvedValueOnce({
          data: { access_token: 'token-b', expires_in: 3600 },
        });
      const get = vi.fn().mockImplementation(async (
        _url: string,
        requestConfig: { headers: { Authorization?: string } },
      ) => ({
        data: {
          resourceType: 'Parameters',
          parameter: [{
            name: 'result',
            valueBoolean: requestConfig.headers.Authorization === 'Bearer token-a',
          }],
        },
      }));

      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(),
            get,
            post,
           };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { TerminologyApiClient } = await import('../terminology-api-client');
      const client = new TerminologyApiClient({
        strategy: 'server-first',
      });
      const sharedServerUrl = 'https://tx.example.com/r4';
      const firstServer = {
        url: sharedServerUrl,
        auth: {
          type: 'oauth2' as const,
          clientId: 'client-a',
          clientSecret: 'secret-a',
          tokenUrl: 'https://auth-a.example.com/token',
        },
      };
      const secondServer = {
        url: sharedServerUrl,
        auth: {
          type: 'oauth2' as const,
          clientId: 'client-b',
          clientSecret: 'secret-b',
          tokenUrl: 'https://auth-b.example.com/token',
        },
      };

      const firstResult = await client.validateCode(
        'A',
        'http://loinc.org',
        'http://example.test/ValueSet/shared',
        'required',
        firstServer,
      );
      const secondResult = await client.validateCode(
        'A',
        'http://loinc.org',
        'http://example.test/ValueSet/shared',
        'required',
        secondServer,
      );

      expect(firstResult).toBe(true);
      expect(secondResult).toBe(false);
      expect(post).toHaveBeenCalledTimes(2);
      expect(get).toHaveBeenCalledTimes(2);
      expect(get.mock.calls[0]?.[1]?.headers.Authorization).toBe('Bearer token-a');
      expect(get.mock.calls[1]?.[1]?.headers.Authorization).toBe('Bearer token-b');

      vi.doUnmock('../terminology-http-transport');
    });

    it('isolates direct CodeSystem results by auth scope on a shared server URL', async () => {
      vi.resetModules();
      const get = vi.fn().mockImplementation(async (
        _url: string,
        requestConfig: { headers: { Authorization?: string } },
      ) => ({
        data: {
          resourceType: 'Parameters',
          parameter: [{
            name: 'result',
            valueBoolean: requestConfig.headers.Authorization === 'Bearer tenant-a',
          }],
        },
      }));

      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(),
            get,
           };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { TerminologyApiClient } = await import('../terminology-api-client');
      const client = new TerminologyApiClient({ strategy: 'server-first' });
      const serverUrl = 'https://shared-tx.example.com/r4';
      const firstResult = await client.validateCodeInCodeSystem(
        'A',
        'http://loinc.org',
        undefined,
        {
          url: serverUrl,
          auth: { type: 'bearer', token: 'tenant-a' },
        },
      );
      const secondResult = await client.validateCodeInCodeSystem(
        'A',
        'http://loinc.org',
        undefined,
        {
          url: serverUrl,
          auth: { type: 'bearer', token: 'tenant-b' },
        },
      );

      expect(firstResult.valid).toBe(true);
      expect(secondResult.valid).toBe(false);
      expect(get).toHaveBeenCalledTimes(2);

      vi.doUnmock('../terminology-http-transport');
    });

    it('fails open after the remote CodeSystem validation budget is exhausted', async () => {
      vi.resetModules();
      const get = vi.fn().mockResolvedValue({
        data: {
          resourceType: 'Parameters',
          parameter: [{ name: 'result', valueBoolean: true }],
        },
      });

      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(),
            get,
           };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { TerminologyApiClient } = await import('../terminology-api-client');
      const client = new TerminologyApiClient({
        serverUrl: 'https://tx.example.com/r4',
        strategy: 'server-first',
        serverDelegation: {
          expandValueSets: true,
          validateCodes: true,
          cacheResults: true,
          cacheTTLSeconds: 3600,
          maxRemoteCodeSystemValidations: 2,
        },
      });

      await client.validateCodeInCodeSystem('A', 'http://loinc.org');
      await client.validateCodeInCodeSystem('B', 'http://loinc.org');
      client.setConfig({
        serverUrl: 'https://tx.example.com/r4',
        strategy: 'server-first',
        serverDelegation: {
          expandValueSets: true,
          validateCodes: true,
          cacheResults: true,
          cacheTTLSeconds: 3600,
          maxRemoteCodeSystemValidations: 2,
        },
      });
      const exhaustedResult = await client.validateCodeInCodeSystem('C', 'http://loinc.org');

      expect(exhaustedResult).toMatchObject({
        valid: true,
        reason: 'remote-budget-exhausted',
      });
      expect(exhaustedResult.message).not.toContain('tx.example.com');
      expect(get).toHaveBeenCalledTimes(2);

      vi.doUnmock('../terminology-http-transport');
    });

    it('coalesces concurrent direct CodeSystem validations before reserving remote budget', async () => {
      vi.resetModules();
      let resolveGet: ((value: unknown) => void) | undefined;
      const get = vi.fn().mockImplementation(() => new Promise(resolve => {
        resolveGet = resolve;
      }));

      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(),
            get,
           };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { TerminologyApiClient } = await import('../terminology-api-client');
      const client = new TerminologyApiClient({
        serverUrl: 'https://tx.example.com/r4',
        strategy: 'server-first',
        serverDelegation: {
          expandValueSets: true,
          validateCodes: true,
          cacheResults: true,
          cacheTTLSeconds: 3600,
          maxRemoteCodeSystemValidations: 1,
        },
      });

      const first = client.validateCodeInCodeSystem('A', 'http://loinc.org');
      const second = client.validateCodeInCodeSystem('A', 'http://loinc.org');
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(1));

      resolveGet?.({
        data: {
          resourceType: 'Parameters',
          parameter: [{ name: 'result', valueBoolean: true }],
        },
      });

      const results = await Promise.all([first, second]);
      expect(results).toHaveLength(2);
      expect(results[0]).toMatchObject({ valid: true });
      expect(results[1]).toMatchObject({ valid: true });
      expect(get).toHaveBeenCalledTimes(1);

      const exhaustedResult = await client.validateCodeInCodeSystem('B', 'http://loinc.org');
      expect(exhaustedResult).toMatchObject({
        valid: true,
        reason: 'remote-budget-exhausted',
      });

      vi.doUnmock('../terminology-http-transport');
    });

    it('keeps validator-owned operation caches isolated and clears only its owner', async () => {
      vi.resetModules();
      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(),
            get: vi.fn().mockResolvedValue({
              data: {
                resourceType: 'Parameters',
                parameter: [{ name: 'result', valueBoolean: true }],
              },
            }),
           };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { TerminologyApiClient } =
        await import('../terminology-api-client');
      const { ValueSetValidator } = await import('../valueset-validator');
      const { ValueSetCache } = await import('../valueset-cache');
      const { TerminologyOperationCache } = await import('../terminology-operation-cache');
      const apiOperationCache = new TerminologyOperationCache();
      const client = new TerminologyApiClient({
        serverUrl: 'https://tx.example.com/r4',
        strategy: 'server-first',
      }, new ValueSetCache(), apiOperationCache);
      const size = () => apiOperationCache.getStats().validateCodeResultCount;

      await client.validateCode('A', 'http://x.sys', 'http://vs/1');
      expect(size()).toBe(1);

      const ownedOperationCache = new TerminologyOperationCache();
      ownedOperationCache.storeValidateCode('owned-result', true);
      const validator = new ValueSetValidator(
        new ValueSetCache(),
        ownedOperationCache,
      );
      expect(validator.getCacheStats().validateCodeResultCount).toBe(1);

      validator.clearCache();

      expect(size()).toBe(1);
      expect(validator.getCacheStats().validateCodeResultCount).toBe(0);

      apiOperationCache.clearValidateCode();
      expect(size()).toBe(0);

      vi.doUnmock('../terminology-http-transport');
    });
  });
});
