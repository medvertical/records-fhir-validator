import fhirpath from 'fhirpath';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Constraint, StructureDefinition } from '../core/structure-definition-types';
import { ConstraintEvaluationPrecheckPipeline, handleConstraintEvaluationFailure, prepareConstraintEvaluation } from './constraint-evaluation-engine';
import { ConstraintValidator } from './constraint-validator';
import { buildConstraintViolationIssue, type ConstraintValidationState, type FhirResource } from './constraint-violation-issue';
import { interpretConstraintResult } from './fhirpath-expression-fixer';
import { ConstraintExpressionCache, evaluateSimpleMemberOfExists } from './fhirpath-memberof-precheck';
import { createConstraintEvaluationError, createConstraintViolation } from './sd-fhirpath-choice-utils';
import { handleSDFHIRPathEvaluationFailure, SDFHIRPathExecutor } from './sd-fhirpath-executor';
import { ValueSetCache } from './valueset-cache';

describe("constraint-case-completeness", () => {
  const known = 'https://example.test/ValueSet/known';
  const unavailable = 'https://example.test/ValueSet/unavailable';
  function profile(valueSet: string): StructureDefinition {
    return { resourceType: 'StructureDefinition', url: `https://example.test/Profile/${valueSet === known ? 'known' : 'unknown'}`,
      name: 'MembershipPatient', status: 'active', kind: 'resource', abstract: false, type: 'Patient',
      snapshot: { element: [{ id: 'Patient', path: 'Patient' }, { id: 'Patient.maritalStatus', path: 'Patient.maritalStatus',
        type: [{ code: 'CodeableConcept' }], constraint: [{ key: 'membership-1', severity: 'error', human: 'Membership is required',
          expression: `where(coding.memberOf('${valueSet}')).exists()` }] }] } };
  }

  function cache() {
    const values = new ValueSetCache();
    values.setValueSetFile(`${known}|R4`, { resourceType: 'ValueSet', url: known, status: 'active',
      compose: { include: [{ system: 'https://example.test/CodeSystem/marital', concept: [{ code: 'M' }] }] } });
    values.setValueSetFile(`${unavailable}|R4`, null);
    return values;
  }
  const resource = (code: string) => ({ resourceType: 'Patient', maritalStatus: {
    coding: [{ system: 'https://example.test/CodeSystem/marital', code }],
  } });

  describe('constraint completeness is bound to each validation', () => {
    it.each(['general', 'StructureDefinition'] as const)('separates concurrent valid, invalid and unknown %s results', async implementation => {
      const values = cache();
      const general = new ConstraintValidator(undefined, undefined, values);
      const sd = new SDFHIRPathExecutor(values);
      const run = (code: string, definition: StructureDefinition) => implementation === 'general'
        ? general.validate(resource(code), definition.snapshot!.element, definition.url!)
        : sd.execute({ resource: resource(code), resourceType: 'Patient', structureDef: definition });
      const [valid, invalid, unknown] = await Promise.all([run('M', profile(known)), run('X', profile(known)), run('X', profile(unavailable))]);
      expect(valid).toEqual([]);
      expect(invalid).toHaveLength(1);
      expect(invalid[0]).toMatchObject({ severity: 'error', ruleId: 'membership-1' });
      expect(invalid[0].details?.validationComplete).not.toBe(false);
      expect(unknown).toEqual([expect.objectContaining({ severity: 'information', code: 'profile-constraint-evaluation-error',
        ruleId: 'membership-1', path: 'Patient.maritalStatus', details: expect.objectContaining({ validationComplete: false }) })]);
    });
  });
});

describe("constraint-evaluation-precheck-pipeline", () => {
  const profileUrl = 'http://example.org/StructureDefinition/patient';
  const state = {
    strictnessMode: 'standard',
    fhirVersion: 'R4',
    userInvocationTable: {},
  } as unknown as ConstraintValidationState;

  function createPipeline(): ConstraintEvaluationPrecheckPipeline {
    return new ConstraintEvaluationPrecheckPipeline(
      new ValueSetCache(),
      new ConstraintExpressionCache(),
    );
  }

  function constraint(expression: string): Constraint {
    return {
      key: 'precheck-test',
      severity: 'error',
      human: 'The precheck must pass',
      expression,
    };
  }

  describe('constraint evaluation precheck pipeline', () => {
    it('passes unsupported shapes to the general evaluator with resolved context', async () => {
      const resource = { resourceType: 'Patient', active: true } as FhirResource;
      const expression = 'active.exists()';

      const result = await createPipeline().evaluate({
        resource,
        elementPath: 'Patient',
        constraint: constraint(expression),
        profileUrl,
        expression,
        state,
        terminologyResolverConfigured: false,
      });

      expect(result).toEqual({
        handled: false,
        context: resource,
        expression,
      });
    });

    it('owns determinate trailing memberOf failures', async () => {
      const resource = {
        resourceType: 'Patient',
        address: [{ country: 'XX' }],
      } as FhirResource;
      const expression = "address.country.memberOf('http://hl7.org/fhir/ValueSet/iso3166-1-2')";

      const result = await createPipeline().evaluate({
        resource,
        elementPath: 'Patient',
        constraint: constraint(expression),
        profileUrl,
        expression,
        state,
        terminologyResolverConfigured: false,
      });

      expect(result).toMatchObject({
        handled: true,
        issues: [{ ruleId: 'precheck-test', code: 'profile-constraint-violation' }],
      });
    });

    it('owns determinate resolve outcomes from bundle context', async () => {
      const resource = {
        resourceType: 'Observation',
        subject: { reference: 'urn:uuid:patient-1' },
      } as FhirResource;
      const expression = 'subject.resolve().where(active = true).exists()';
      const bundleState = {
        ...state,
        bundle: {
          resourceType: 'Bundle',
          entry: [{
            fullUrl: 'urn:uuid:patient-1',
            resource: { resourceType: 'Patient', id: 'patient-1', active: true },
          }],
        },
      };

      const result = await createPipeline().evaluate({
        resource,
        elementPath: 'Observation',
        constraint: constraint(expression),
        profileUrl,
        expression,
        state: bundleState,
        terminologyResolverConfigured: false,
      });

      expect(result).toEqual({ handled: true, issues: [] });
    });

    it('rewrites cold-cache legacy terminology expressions for async fallback', async () => {
      const resource = {
        resourceType: 'Condition',
        category: [{ coding: [{ code: 'problem-list-item' }] }],
      } as FhirResource;
      const valueSetUrl = 'http://example.org/ValueSet/condition-category';
      const expression = `where(category in '${valueSetUrl}').exists()`;

      const result = await createPipeline().evaluate({
        resource,
        elementPath: 'Condition',
        constraint: constraint(expression),
        profileUrl,
        expression,
        state,
        terminologyResolverConfigured: true,
      });

      expect(result).toMatchObject({
        handled: false,
        context: resource,
        expression: `where(category.memberOf('${valueSetUrl}')).exists()`,
      });
    });
  });
});

describe("constraint-evaluation-preparation", () => {
  const profileUrl = 'http://example.org/StructureDefinition/test';
  const state = {
    strictnessMode: 'standard',
    fhirVersion: 'R4',
    userInvocationTable: {},
  } as unknown as ConstraintValidationState;

  function prepare(
    resource: FhirResource,
    constraint: Constraint,
    elementPath = resource.resourceType,
    elementType: string | null = null,
  ) {
    return prepareConstraintEvaluation({
      resource,
      elementPath,
      constraint,
      profileUrl,
      elementType,
      state,
    });
  }

  describe('constraint evaluation preparation', () => {
    it('handles constraints without expressions without invoking the runtime', () => {
      expect(prepare(
        { resourceType: 'Patient' },
        { key: 'no-expression', severity: 'error' },
      )).toEqual({ handled: true, issues: [] });
    });

    it('owns the dom-3 deterministic validation outcome', () => {
      const result = prepare(
        {
          resourceType: 'Patient',
          contained: [{ resourceType: 'Organization', id: 'unreferenced' }],
        },
        {
          key: 'dom-3',
          severity: 'error',
          expression: 'true',
        },
      );

      expect(result).toMatchObject({
        handled: true,
        issues: [{ ruleId: 'dom-3' }],
      });
    });

    it('owns specialised root outcomes', () => {
      const result = prepare(
        {
          resourceType: 'CodeSystem',
          concept: [{ code: 'duplicate' }, { code: 'duplicate' }],
        },
        {
          key: 'csd-1',
          severity: 'error',
          expression: 'concept.code.combine(concept.descendants().concept.code).isDistinct()',
        },
      );

      expect(result).toMatchObject({
        handled: true,
        issues: [{ ruleId: 'csd-1', code: 'profile-constraint-violation' }],
      });
    });

    it('preprocesses type literals before handing an expression to the runtime', () => {
      expect(prepare(
        { resourceType: 'Patient', managingOrganization: { reference: 'Organization/1' } },
        {
          key: 'reference-type',
          severity: 'error',
          expression: "%context.type().name = 'Reference'",
        },
        'Patient.managingOrganization',
        'Reference',
      )).toEqual({ handled: false, expression: 'true' });
    });
  });
});

describe("constraint-semantic-ownership", () => {
  const constraint = { key: 'parity-ownership-1', expression: 'true', human: 'Known rule', severity: 'error' as const };
  const profile = 'https://example.test/StructureDefinition/ownership';

  describe('constraint evidence semantic ownership', () => {
    it('preserves an inherited invariant owner separately from the applied profile', () => {
      const source = 'http://hl7.org/fhir/StructureDefinition/DomainResource';
      const inherited = { ...constraint, key: 'dom-6', source };
      for (const issue of [
        createConstraintViolation(inherited, 'Patient', 'Patient', profile),
        buildConstraintViolationIssue({ resourceType: 'Patient' }, 'Patient', inherited, profile, 'standard'),
        createConstraintEvaluationError(inherited, 'Patient', 'Patient', new Error('unavailable'), profile),
      ]) expect(issue).toMatchObject({ profile, definitionProfile: source, details: { source } });
    });

    it('owns dynamically named invariant violations in the profile aspect', () => {
      expect(createConstraintViolation(constraint, 'Patient', 'Patient', profile)).toMatchObject({
        aspect: 'profile', code: 'constraint-violation-parity-ownership-1', ruleId: constraint.key,
      });
    });

    it('owns unchecked evaluations in the profile aspect', () => {
      expect(createConstraintEvaluationError(constraint, 'Patient', 'Patient', new Error('unavailable'), profile))
        .toMatchObject({ aspect: 'profile', ruleId: constraint.key, details: { validationComplete: false } });
    });

    it('marks a non-Boolean constraint result unchecked with its defining rule', () => {
      const result = interpretConstraintResult(['not a Boolean'], {
        constraint, elementPath: 'Patient', resourceType: 'Patient', profileUrl: profile,
      });
      expect(result).toMatchObject({ passed: null, issue: {
        aspect: 'profile', ruleId: constraint.key,
        details: { validationComplete: false, validationStatus: 'incomplete' },
      } });
    });
  });
});

describe("constraint-unchecked-completeness", () => {
  const profileUrl = 'https://example.test/Profile|1.0';
  const constraint = { key: 'parity-1', severity: 'error' as const, human: 'A checked constraint', expression: 'code.memberOf(\'https://example.test/ValueSet\')' };

  describe('case-bound unchecked constraint evidence', () => {
    it('preserves unsupported general evaluator checks on the affected instance', () => {
      const record = vi.fn();
      const issues = handleConstraintEvaluationFailure({ constraint, diagnosticTracker: { record }, elementPath: 'Observation.component[2].code',
        error: new Error('asynchronous function memberOf is not allowed'), profileUrl, resourceType: 'Observation' });
      expect(issues).toEqual([expect.objectContaining({ severity: 'information', code: 'profile-constraint-evaluation-error',
        path: 'Observation.component[2].code', profile: profileUrl, ruleId: 'parity-1',
        details: expect.objectContaining({ validationComplete: false, validationStatus: 'incomplete', constraintKey: 'parity-1' }) })]);
      expect(record).toHaveBeenCalledTimes(1);
    });

    it('preserves unsupported StructureDefinition checks on the affected instance', () => {
      const issues = handleSDFHIRPathEvaluationFailure({ constraint, path: 'Observation.component[3].code',
        error: new Error('asynchronous function memberOf is not allowed'), profileUrl, resourceType: 'Observation', phase: 'matched' });
      expect(issues).toEqual([expect.objectContaining({ severity: 'information', code: 'profile-constraint-evaluation-error',
        path: 'Observation.component[3].code', profile: profileUrl, ruleId: 'parity-1',
        details: expect.objectContaining({ validationComplete: false }) })]);
    });

    it('marks every failed constraint evaluation explicitly incomplete', () => {
      expect(createConstraintEvaluationError(constraint, 'Observation.code', 'Observation', new Error('compile failed'), profileUrl))
        .toMatchObject({ details: { validationComplete: false, validationStatus: 'incomplete' } });
    });
  });

  describe('memberOf exists with local evidence', () => {
    const expression = "where(code.memberOf('https://example.test/ValueSet')).exists()";
    it('accepts a known member and rejects a known non-member', async () => {
      const loader = { hasIncompleteExpansion: vi.fn().mockResolvedValue(false), loadValueSet: vi.fn().mockResolvedValue(['known']) };
      expect(await evaluateSimpleMemberOfExists(expression, { code: 'known' }, 'Observation', loader)).toBe(true);
      expect(await evaluateSimpleMemberOfExists(expression, { code: 'other' }, 'Observation', loader)).toBe(false);
    });

    it.each([null, []])('does not turn unavailable or unproven expansion %j into a pass', async codes => {
      const loader = { hasIncompleteExpansion: vi.fn().mockResolvedValue(false), loadValueSet: vi.fn().mockResolvedValue(codes) };
      await expect(evaluateSimpleMemberOfExists(expression, { code: 'other' }, 'Observation', loader))
        .rejects.toMatchObject({ name: 'FHIRPathTerminologyUnverifiedError' });
    });

    it('defers unknown membership to the configured authoritative resolver', async () => {
      const loader = { hasIncompleteExpansion: vi.fn().mockResolvedValue(false), loadValueSet: vi.fn().mockResolvedValue(null) };
      expect(await evaluateSimpleMemberOfExists(expression, { code: 'other' }, 'Observation', loader, 'R4', true)).toBeNull();
    });

    it('decides an empty selection without claiming terminology was checked', async () => {
      const loader = { hasIncompleteExpansion: vi.fn().mockResolvedValue(false), loadValueSet: vi.fn().mockResolvedValue(null) };
      expect(await evaluateSimpleMemberOfExists(expression, {}, 'Observation', loader)).toBe(false);
      expect(loader.loadValueSet).not.toHaveBeenCalled();
    });
  });
});

describe("constraint-validator", () => {
  const valueSetCache = new ValueSetCache();

  describe('ConstraintValidator', () => {
    beforeEach(() => {
      vi.restoreAllMocks();
      valueSetCache.clear();
    });

    it('skips reference constraints when element is absent', async () => {
      const validator = new ConstraintValidator();
      const evaluateSpy = vi.spyOn(fhirpath, 'evaluate');

      const resource = {
        resourceType: 'Patient',
        id: 'patient-1'
      };

      const elements = [
        {
          path: 'Patient.link.other',
          min: 1,
          constraint: [
            {
              key: 'ref-1',
              severity: 'error' as const,
              human: "SHALL have a contained resource if a local reference is provided",
              expression: "reference.startsWith('#').not() or (reference.substring(1).trace('url') in %rootResource.contained.id.trace('ids'))"
            }
          ]
        }
      ];

      const issues = await validator.validate(resource, elements as any, 'http://hl7.org/fhir/StructureDefinition/Patient');

      expect(issues).toEqual([]);
      expect(evaluateSpy).not.toHaveBeenCalled();
    });

    it('does not evaluate an optional child that is absent on one repeated parent', async () => {
      const validator = new ConstraintValidator();

      const issues = await validator.validate(
        {
          resourceType: 'Medication',
          ingredient: [
            {
              itemCodeableConcept: { text: 'Ingredient with strength' },
              strength: {
                numerator: { value: 5, unit: 'mg' },
                denominator: { value: 1, unit: 'tablet' },
              },
            },
            { itemCodeableConcept: { text: 'Ingredient without optional strength' } },
          ],
        },
        [{
          path: 'Medication.ingredient.strength',
          min: 0,
          max: '1',
          constraint: [{
            key: 'rat-1',
            severity: 'error' as const,
            human: 'Numerator and denominator SHALL both be present, or both are absent with an extension',
            expression: '(numerator.empty() xor denominator.exists()) and (numerator.exists() or extension.exists())',
          }],
        }] as any,
        'http://hl7.org/fhir/StructureDefinition/Medication',
      );

      expect(issues.find(issue => issue.ruleId === 'rat-1')).toBeUndefined();
    });

    it('skips con-3 because CodeableConcept semantics are handled by the resource-specific validator', async () => {
      const validator = new ConstraintValidator();

      const issues = await validator.validate(
        {
          resourceType: 'Condition',
          id: 'encounter-diagnosis',
          category: [{
            coding: [{
              system: 'http://terminology.hl7.org/CodeSystem/condition-category',
              code: 'encounter-diagnosis',
            }],
          }],
        },
        [{
          path: 'Condition',
          constraint: [{
            key: 'con-3',
            severity: 'warning' as const,
            human: 'Condition.clinicalStatus SHALL be present if verificationStatus is not entered-in-error and category is problem-list-item',
            expression: "clinicalStatus.exists() or verificationStatus.coding.where(system='http://terminology.hl7.org/CodeSystem/condition-ver-status' and code = 'entered-in-error').exists() or category.select($this='problem-list-item').empty()",
          }],
        }] as any,
        'http://hl7.org/fhir/StructureDefinition/Condition',
      );

      expect(issues.find(issue => issue.ruleId === 'con-3')).toBeUndefined();
    });

    it('does not fail sdf-19 when ElementDefinition.type has only a primitive sidecar', async () => {
      const validator = new ConstraintValidator();

      const resource = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/base64Binary',
        type: 'base64Binary',
        differential: {
          element: [{
            id: 'base64Binary.value',
            path: 'base64Binary.value',
            type: [{
              _code: {
                extension: [{
                  url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-json-type',
                  valueString: 'string',
                }],
              },
            }],
          }],
        },
        snapshot: {
          element: [
            { id: 'base64Binary.id', path: 'base64Binary.id', type: [{ code: 'string' }] },
            {
              id: 'base64Binary.value',
              path: 'base64Binary.value',
              type: [{
                _code: {
                  extension: [{
                    url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-json-type',
                    valueString: 'string',
                  }],
                },
              }],
            },
          ],
        },
      };

      const issues = await validator.validate(
        resource,
        [{
          path: 'StructureDefinition',
          constraint: [{
            key: 'sdf-19',
            severity: 'error' as const,
            human: 'FHIR Specification models only use FHIR defined types',
            expression:
              "url.startsWith('http://hl7.org/fhir/StructureDefinition') implies " +
              "(differential.element.type.code.all(matches('^[a-zA-Z0-9]+$') or matches('^http:\\\\/\\\\/hl7\\\\.org\\\\/fhirpath\\\\/System\\\\.[A-Z][A-Za-z]+$')) " +
              "and snapshot.element.type.code.all(matches('^[a-zA-Z0-9\\\\.]+$') or matches('^http:\\\\/\\\\/hl7\\\\.org\\\\/fhirpath\\\\/System\\\\.[A-Z][A-Za-z]+$')))",
          }],
        }] as any,
        'http://hl7.org/fhir/StructureDefinition/StructureDefinition',
      );

      expect(issues.find(issue => issue.ruleId === 'sdf-19')).toBeUndefined();
    });

    it('evaluates htmlChecks constraints through the narrative XHTML validator', async () => {
      const validator = new ConstraintValidator();

      const issues = await validator.validate(
        {
          resourceType: 'Patient',
          text: {
            status: 'generated',
            div: '<div xmlns="http://www.w3.org/1999/xhtml">ok</div>',
          },
        },
        [{
          path: 'Patient.text.div',
          constraint: [{
            key: 'txt-1',
            severity: 'error' as const,
            human: 'Narrative html checks',
            expression: 'htmlChecks()',
          }],
        }] as any,
        'http://hl7.org/fhir/StructureDefinition/Patient',
      );

      expect(issues.find(issue => issue.code === 'profile-constraint-evaluation-error')).toBeUndefined();
      expect(issues.find(issue => issue.ruleId === 'txt-1')).toBeUndefined();
      expect(validator.getDiagnostics().skippedConstraints.total).toBe(0);
    });

    it('reports htmlChecks failures as narrative XHTML issues', async () => {
      const validator = new ConstraintValidator();

      const issues = await validator.validate(
        {
          resourceType: 'Patient',
          text: {
            status: 'generated',
            div: '<div xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></div>',
          },
        },
        [{
          path: 'Patient.text.div',
          constraint: [{
            key: 'txt-1',
            severity: 'error' as const,
            human: 'Narrative html checks',
            expression: 'htmlChecks()',
          }],
        }] as any,
        'http://hl7.org/fhir/StructureDefinition/Patient',
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'narrative-forbidden-content',
        path: 'Patient.text.div',
        profile: 'http://hl7.org/fhir/StructureDefinition/Patient',
      }));
      expect(validator.getDiagnostics().skippedConstraints.total).toBe(0);
    });

    it('returns defensive copies of FHIRPath skip diagnostics and can clear them', async () => {
      const validator = new ConstraintValidator();

      const evaluateSpy = vi.spyOn(validator as any, 'evaluateFHIRPath').mockImplementation(() => {
        throw new Error('asynchronous function memberOf is not allowed');
      });

      await validator.validate(
        {
          resourceType: 'Patient',
          active: true,
        },
        [{
          path: 'Patient.active',
          constraint: [{
            key: 'async-only',
            severity: 'error' as const,
            human: 'Async-only function',
            expression: 'active.exists()',
          }],
        }] as any,
        'http://hl7.org/fhir/StructureDefinition/Patient',
      );
      evaluateSpy.mockRestore();

      const diagnostics = validator.getDiagnostics();
      diagnostics.skippedConstraints.total = 0;
      diagnostics.skippedConstraints.samples.length = 0;

      expect(validator.getDiagnostics().skippedConstraints.total).toBe(1);
      expect(validator.getDiagnostics().skippedConstraints.samples).toHaveLength(1);

      validator.clearDiagnostics();

      expect(validator.getDiagnostics().skippedConstraints).toMatchObject({
        total: 0,
        byConstraintKey: {},
        byProfile: {},
        samples: [],
      });
    });

    it('treats simple ValueSet in-exists constraints as CodeableConcept membership checks', async () => {
      const validator = new ConstraintValidator(undefined, undefined, valueSetCache);
      const valueSetUrl = 'http://hl7.org/fhir/us/core/ValueSet/us-core-condition-category';
      valueSetCache.setValueSetFile(`${valueSetUrl}|R4`, {
        resourceType: 'ValueSet',
        url: valueSetUrl,
        compose: {
          include: [{
            system: 'http://terminology.hl7.org/CodeSystem/condition-category',
            concept: [
              { code: 'problem-list-item' },
              { code: 'encounter-diagnosis' },
            ],
          }],
        },
      } as any);

      const elements = [{
        path: 'Condition',
        constraint: [{
          key: 'us-core-1',
          severity: 'warning' as const,
          human: 'A code in Condition.category SHOULD be from US Core Condition Category Codes value set.',
          expression: `where(category in '${valueSetUrl}').exists()`,
        }],
      }];

      const validIssues = await validator.validate(
        {
          resourceType: 'Condition',
          id: 'encounter-diagnosis',
          category: [{
            coding: [{
              system: 'http://terminology.hl7.org/CodeSystem/condition-category',
              code: 'encounter-diagnosis',
            }],
          }],
        },
        elements as any,
        'http://hl7.org/fhir/us/core/StructureDefinition/us-core-condition',
      );

      expect(validIssues.find(issue => issue.ruleId === 'us-core-1')).toBeUndefined();

      const invalidIssues = await validator.validate(
        {
          resourceType: 'Condition',
          id: 'unsupported-category',
          category: [{
            coding: [{
              system: 'http://terminology.hl7.org/CodeSystem/condition-category',
              code: 'unsupported-category',
            }],
          }],
        },
        elements as any,
        'http://hl7.org/fhir/us/core/StructureDefinition/us-core-condition',
      );

      expect(invalidIssues).toContainEqual(expect.objectContaining({
        ruleId: 'us-core-1',
        code: 'profile-constraint-warning',
      }));
    });

    it('resolves fullUrl references from bundle context for resolve() constraints', async () => {
      const validator = new ConstraintValidator();
      const elements = [{
        path: 'Observation',
        constraint: [{
          key: 'obs-subject-active',
          severity: 'error' as const,
          human: 'Observation subject must resolve to an active Patient',
          expression: 'subject.resolve().where(active = true).exists()',
        }],
      }];
      const bundle = {
        resourceType: 'Bundle',
        entry: [{
          fullUrl: 'urn:uuid:patient-1',
          resource: { resourceType: 'Patient', id: 'p1', active: true },
        }],
      };

      const issues = await validator.validate(
        {
          resourceType: 'Observation',
          id: 'obs-1',
          subject: { reference: 'urn:uuid:patient-1' },
        },
        elements as any,
        'http://example.org/StructureDefinition/observation-subject-active',
        { bundle },
      );

      expect(issues.find(issue => issue.ruleId === 'obs-subject-active')).toBeUndefined();
    });

    it('reports resolve() constraints when the bundle target fails them', async () => {
      const validator = new ConstraintValidator();
      const elements = [{
        path: 'Observation',
        constraint: [{
          key: 'obs-subject-active',
          severity: 'error' as const,
          human: 'Observation subject must resolve to an active Patient',
          expression: 'subject.resolve().where(active = true).exists()',
        }],
      }];
      const bundle = {
        resourceType: 'Bundle',
        entry: [{
          fullUrl: 'urn:uuid:patient-1',
          resource: { resourceType: 'Patient', id: 'p1', active: false },
        }],
      };

      const issues = await validator.validate(
        {
          resourceType: 'Observation',
          id: 'obs-1',
          subject: { reference: 'urn:uuid:patient-1' },
        },
        elements as any,
        'http://example.org/StructureDefinition/observation-subject-active',
        { bundle },
      );

      expect(issues).toContainEqual(expect.objectContaining({
        ruleId: 'obs-subject-active',
        code: 'profile-constraint-violation',
      }));
    });

    it('does not leak bundle context across parallel validations on the same instance', async () => {
      const validator = new ConstraintValidator();
      const elements = [{
        path: 'Observation',
        constraint: [{
          key: 'obs-subject-active',
          severity: 'error' as const,
          human: 'Observation subject must resolve to an active Patient',
          expression: 'subject.resolve().where(active = true).exists()',
        }],
      }];
      const observation = {
        resourceType: 'Observation',
        id: 'obs-1',
        subject: { reference: 'urn:uuid:patient-1' },
      };
      const activeBundle = {
        resourceType: 'Bundle',
        entry: [{
          fullUrl: 'urn:uuid:patient-1',
          resource: { resourceType: 'Patient', id: 'p1', active: true },
        }],
      };
      const inactiveBundle = {
        resourceType: 'Bundle',
        entry: [{
          fullUrl: 'urn:uuid:patient-1',
          resource: { resourceType: 'Patient', id: 'p1', active: false },
        }],
      };

      const [activeIssues, inactiveIssues] = await Promise.all([
        validator.validate(
          observation,
          elements as any,
          'http://example.org/StructureDefinition/observation-subject-active',
          { bundle: activeBundle },
        ),
        validator.validate(
          observation,
          elements as any,
          'http://example.org/StructureDefinition/observation-subject-active',
          { bundle: inactiveBundle },
        ),
      ]);

      expect(activeIssues.find(issue => issue.ruleId === 'obs-subject-active')).toBeUndefined();
      expect(inactiveIssues).toContainEqual(expect.objectContaining({
        ruleId: 'obs-subject-active',
        code: 'profile-constraint-violation',
      }));
    });

    it.each([
      ['object collection', 'name', ['object']],
      ['numeric collection', 'name.count()', ['number']],
      ['string collection', "'truthy'", ['string']],
    ])('reports a non-Boolean %s result as not evaluable', async (_label, expression, resultTypes) => {
      const validator = new ConstraintValidator();
      const issues = await validator.validate(
        {
          resourceType: 'Patient',
          name: [{ family: 'Example' }],
        },
        [{
          path: 'Patient',
          constraint: [{
            key: 'must-be-boolean',
            severity: 'error' as const,
            human: 'Constraint must return a Boolean',
            expression,
          }],
        }] as any,
        'http://example.org/StructureDefinition/non-boolean-constraint',
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'profile-constraint-evaluation-error',
        severity: 'information',
        details: expect.objectContaining({ resultTypes }),
      }));
      expect(issues.find(issue => issue.code === 'profile-constraint-violation')).toBeUndefined();
    });

    it('isolates hostile evaluation failures to their constraint', async () => {
      const validator = new ConstraintValidator();
      const hostile = {
        toString() {
          throw new Error('must not escape');
        },
      };
      vi.spyOn(
        validator as unknown as { evaluateFHIRPath: () => unknown },
        'evaluateFHIRPath',
      ).mockImplementation(() => {
        throw hostile;
      });

      const issues = await validator.validate(
        {
          resourceType: 'Patient',
          name: [{ family: 'Example' }],
        },
        [{
          path: 'Patient',
          constraint: [{
            key: 'hostile-evaluation',
            severity: 'error' as const,
            human: 'Must evaluate',
            expression: 'name.exists()',
          }],
        }] as any,
        'http://example.org/StructureDefinition/hostile-evaluation',
      );

      expect(issues).toEqual([
        expect.objectContaining({
          code: 'profile-constraint-evaluation-error',
          severity: 'information',
          ruleId: 'hostile-evaluation',
          details: expect.objectContaining({
            evaluationError: 'Unknown error',
          }),
        }),
      ]);
    });

    it('fails a dateTime-cast invariant on a Period value, as the reference validator does', async () => {
      const validator = new ConstraintValidator();

      const issues = await validator.validate(
        {
          resourceType: 'Observation',
          id: 'period-effective',
          effectivePeriod: {
            start: '2022-01-25T00:00:00-05:00',
            end: '2022-01-26T00:00:00-05:00',
          },
        },
        [{
          path: 'Observation.effective[x]',
          type: [{ code: 'dateTime' }, { code: 'Period' }],
          constraint: [{
            key: 'us-core-1',
            severity: 'error' as const,
            human: 'Datetime must be at least to day.',
            expression: '($this as dateTime).toString().length() >= 8',
          }],
        }] as any,
        'http://hl7.org/fhir/us/core/StructureDefinition/us-core-observation-lab',
      );

      // `$this as dateTime` is empty for a Period, so the comparison is empty
      // too, and an invariant that is not true has failed.
      expect(issues.find(issue => issue.ruleId === 'us-core-1')).toMatchObject({ severity: 'error' });
    });

    it('casts a concrete dateTime choice value with its FHIR type', async () => {
      const validator = new ConstraintValidator();
      const vitalSignsEffective = [{
        path: 'Observation.effective[x]',
        type: [{ code: 'dateTime' }, { code: 'Period' }],
        constraint: [{
          key: 'vs-1',
          severity: 'error' as const,
          human: 'if Observation.effective[x] is dateTime and has a value then that value shall be precise to the day',
          expression: '($this as dateTime).toString().length() >= 8',
        }],
      }] as any;
      const validate = (effectiveDateTime: string) => validator.validate(
        { resourceType: 'Observation', id: 'temperature', effectiveDateTime },
        vitalSignsEffective,
        'http://hl7.org/fhir/StructureDefinition/bodytemp',
      );

      expect((await validate('2024-10-01T09:30:00Z')).find(issue => issue.ruleId === 'vs-1')).toBeUndefined();
      expect((await validate('2024')).find(issue => issue.ruleId === 'vs-1')).toMatchObject({ severity: 'error' });
    });

    describe('PAT-1 constraint with empty backbone elements', () => {
      it('should evaluate constraints on empty contact backbone elements', async () => {
        const validator = new ConstraintValidator();

        // Patient with empty contact - PAT-1 should fail
        const resource = {
          resourceType: 'Patient',
          id: 'patient-empty-contact',
          name: [{ family: 'Test', given: ['Jane'] }],
          contact: [{}]  // Empty contact - PAT-1 violation!
        };

        // PAT-1: Contact SHALL have a name, telecom or organization
        const elements = [
          {
            path: 'Patient.contact',
            min: 0,
            type: [{ code: 'BackboneElement' }],
            constraint: [
              {
                key: 'pat-1',
                severity: 'error' as const,
                human: 'SHALL have a name, telecom or organization',
                expression: "name.exists() or telecom.exists() or organization.exists()"
              }
            ]
          }
        ];

        const issues = await validator.validate(
          resource,
          elements as any,
          'http://hl7.org/fhir/StructureDefinition/Patient'
        );

        // Should detect PAT-1 violation for the empty contact
        expect(issues.length).toBeGreaterThan(0);
        const pat1Issues = issues.filter(i => i.message?.includes('pat-1'));
        expect(pat1Issues.length).toBeGreaterThanOrEqual(1);
      });

      it('should not flag PAT-1 for valid contact with name', async () => {
        const validator = new ConstraintValidator();

        const resource = {
          resourceType: 'Patient',
          id: 'patient-valid-contact',
          name: [{ family: 'Test', given: ['Jane'] }],
          contact: [{ name: { family: 'Emergency Contact' } }]  // Valid contact with name
        };

        const elements = [
          {
            path: 'Patient.contact',
            min: 0,
            type: [{ code: 'BackboneElement' }],
            constraint: [
              {
                key: 'pat-1',
                severity: 'error' as const,
                human: 'SHALL have a name, telecom or organization',
                expression: "name.exists() or telecom.exists() or organization.exists()"
              }
            ]
          }
        ];

        const issues = await validator.validate(
          resource,
          elements as any,
          'http://hl7.org/fhir/StructureDefinition/Patient'
        );

        // Should NOT have PAT-1 violations
        const pat1Issues = issues.filter(i => i.message?.includes('pat-1'));
        expect(pat1Issues).toHaveLength(0);
      });

      it('should not flag PAT-1 when contact element is absent', async () => {
        const validator = new ConstraintValidator();

        const resource = {
          resourceType: 'Patient',
          id: 'patient-no-contact',
          name: [{ family: 'Test', given: ['Jane'] }]
          // No contact at all - should NOT trigger PAT-1
        };

        const elements = [
          {
            path: 'Patient.contact',
            min: 0,
            type: [{ code: 'BackboneElement' }],
            constraint: [
              {
                key: 'pat-1',
                severity: 'error' as const,
                human: 'SHALL have a name, telecom or organization',
                expression: "name.exists() or telecom.exists() or organization.exists()"
              }
            ]
          }
        ];

        const issues = await validator.validate(
          resource,
          elements as any,
          'http://hl7.org/fhir/StructureDefinition/Patient'
        );

        // Should NOT have any issues - contact is optional and absent
        expect(issues).toHaveLength(0);
      });

      it('resolves choice values inside repeating backbone elements', async () => {
        const validator = new ConstraintValidator();

        const resource = {
          resourceType: 'Observation',
          id: 'bp-panel',
          category: [{
            coding: [{
              system: 'http://terminology.hl7.org/CodeSystem/observation-category',
              code: 'vital-signs',
            }],
          }],
          component: [
            {
              code: { coding: [{ system: 'http://loinc.org', code: '8462-4' }] },
              valueQuantity: { value: 79, system: 'http://unitsofmeasure.org', code: 'mm[Hg]' },
            },
            {
              code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] },
              valueQuantity: { value: 93, system: 'http://unitsofmeasure.org', code: 'mm[Hg]' },
            },
          ],
        };

        const elements = [
          {
            path: 'Observation.component',
            min: 0,
            type: [{ code: 'BackboneElement' }],
            constraint: [
              {
                key: 'vs-3',
                severity: 'error' as const,
                human: 'If there is no a value a data absent reason must be present',
                expression: 'value.exists() or dataAbsentReason.exists()',
              },
            ],
          },
        ];

        const issues = await validator.validate(
          resource,
          elements as any,
          'http://hl7.org/fhir/StructureDefinition/vitalsigns',
        );

        expect(issues).toHaveLength(0);
      });

      it('fails root constraints whose FHIRPath result is a boolean collection containing false', async () => {
        const validator = new ConstraintValidator();

        const resource = {
          resourceType: 'Patient',
          id: 'mixed-names',
          name: [
            { given: ['Ada'] },
            { family: 'Lovelace' },
          ],
        };

        const elements = [
          {
            path: 'Patient',
            constraint: [
              {
                key: 'pat-name-given',
                severity: 'error' as const,
                human: 'Every name must have a given value',
                expression: 'name.select(given.exists())',
              },
            ],
          },
        ];

        const issues = await validator.validate(
          resource,
          elements as any,
          'http://example.org/StructureDefinition/patient-name-given',
        );

        expect(issues).toContainEqual(expect.objectContaining({
          ruleId: 'pat-name-given',
          severity: 'error',
        }));
      });
    });

    it('escalates warnings to errors in strict mode', async () => {
      const validator = new ConstraintValidator();

      const resource = {
        resourceType: 'Patient',
        id: 'patient-1',
        address: [{ country: 'INVALID_COUNTRY' }]
      };

      // Mock a root-level constraint with severity 'warning' (like dom-2)
      // Root-level constraints (path = resourceType) are always evaluated
      const elements = [
        {
          path: 'Patient',
          min: 0,
          constraint: [
            {
              key: 'test-warning-constraint',
              severity: 'warning' as const,
              human: 'Test warning constraint that always fails',
              expression: 'false'
            }
          ]
        }
      ];

      // Test WITHOUT strict mode - should be warning
      const issuesNormal = await validator.validate(
        resource,
        elements as any,
        'http://example.org/Profile',
        { strictMode: false }
      );

      expect(issuesNormal.length).toBe(1);
      expect(issuesNormal[0].code).toBe('profile-constraint-warning');

      // Test WITH strict mode - should be escalated to error
      const issuesStrict = await validator.validate(
        resource,
        elements as any,
        'http://example.org/Profile',
        { strictMode: true }
      );

      expect(issuesStrict.length).toBe(1);
      expect(issuesStrict[0].code).toBe('profile-constraint-violation');
      expect(issuesStrict[0].message).toContain('[escalated from warning in strict mode]');
    });
  });

  describe('profile constraint severity', () => {
    it('reports a warning-severity profile constraint as a warning', async () => {
      // The profile's declared severity is the answer. Demoting these to
      // information diverged from the reference validator on every fixture that
      // carries one.
      const { buildConstraintViolationIssue } = await import('./constraint-violation-issue');
      const issue = buildConstraintViolationIssue(
        { resourceType: 'Patient' } as never,
        'Patient.identifier',
        { key: 'min-digits-sor', severity: 'warning', human: 'at least 15 digits', expression: 'x' } as never,
        'http://example.org/p',
        'normal' as never,
      );
      expect(issue.severity).not.toBe('info');
      expect(issue.code).toBe('profile-constraint-warning');
    });

    it('reports dom-6 as a warning, as the reference validator does', async () => {
      const { buildConstraintViolationIssue } = await import('./constraint-violation-issue');
      const issue = buildConstraintViolationIssue(
        { resourceType: 'Patient' } as never,
        'Patient.',
        { key: 'dom-6', severity: 'warning', human: 'narrative', expression: 'x' } as never,
        'http://example.org/p',
        'normal' as never,
      );
      expect(issue.severity).toBe('warning');
      expect(issue.code).toBe('dom-6');
    });
  });
});
