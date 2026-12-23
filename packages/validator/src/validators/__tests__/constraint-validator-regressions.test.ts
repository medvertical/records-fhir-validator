import { describe, expect, it, vi } from 'vitest';
import type { Constraint, ElementDefinition } from '../../core/structure-definition-types.js';
import { hasUnresolvableChoiceTypes, resolveConstraintContext } from '../constraint-context-resolver';
import { validateDom3Constraint } from '../constraint-evaluation-engine';
import { createSliceDefinitionMatcher, targetMatchesSliceDefinition } from '../constraint-slice-targets';
import { ConstraintValidator } from '../constraint-validator.js';
import { buildConstraintViolationIssue, type ConstraintValidationState } from '../constraint-violation-issue.js';
import { elementExistsInResource, getEvaluationContext, hasEmptyBackboneElement } from '../fhirpath-memberof-precheck';

describe("constraint-choice-context", () => {
  describe('constraint choice context', () => {
    it('detects dynamically derived choice bases', () => {
      expect(hasUnresolvableChoiceTypes(
        { subjectReference: { reference: 'Patient/example' } },
        'subject.exists()',
      )).toBe(true);
    });

    it('does not mistake ordinary prefix-sharing properties for choices', () => {
      expect(hasUnresolvableChoiceTypes(
        { valueSet: 'http://example.org/ValueSet/example' },
        'value.exists()',
      )).toBe(false);
    });

    it('detects choice bases present only through underscore sidecars', () => {
      expect(hasUnresolvableChoiceTypes(
        {
          name: 'Is pregnancy confirmed',
          _valueBoolean: {
            extension: [{
              url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason',
              valueCode: 'unknown',
            }],
          },
        },
        '(part.exists() and value.empty() and resource.empty()) or (part.empty() and (value.exists() xor resource.exists()))',
      )).toBe(true);
    });

    it('ignores underscore sidecars of non-choice properties', () => {
      expect(hasUnresolvableChoiceTypes(
        { _id: { extension: [{ url: 'http://example.org/ext', valueCode: 'x' }] } },
        'id.exists()',
      )).toBe(false);
    });
  });
});

describe("constraint-context-resolver", () => {
  describe('constraint context resolver', () => {
    it('rewrites a repeated backbone choice expression from the resource root', () => {
      const observation = {
        resourceType: 'Observation',
        component: [
          { valueString: 'text' },
          { valueQuantity: { value: 4, unit: 'mg' } },
        ],
      };

      expect(resolveConstraintContext(
        observation,
        'Observation.component[1]',
        'value.exists()',
      )).toEqual({
        context: observation,
        expression: 'component[1].all(value.exists())',
      });
    });

    it('rewrites from the root when the choice value exists only as an underscore sidecar', () => {
      const inv1 = '(part.exists() and value.empty() and resource.empty()) or (part.empty() and (value.exists() xor resource.exists()))';
      const parameters = {
        resourceType: 'Parameters',
        parameter: [{
          name: 'Is pregnancy confirmed',
          _valueBoolean: {
            extension: [{
              url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason',
              valueCode: 'unknown',
            }],
          },
        }],
      };

      expect(resolveConstraintContext(
        parameters,
        'Parameters.parameter[0]',
        inv1,
      )).toEqual({
        context: parameters,
        expression: `parameter[0].all(${inv1})`,
      });
    });

    it('navigates a concrete choice element so its value keeps its FHIR type', () => {
      const observation = {
        resourceType: 'Observation',
        effectiveDateTime: '2024-10-01T09:30:00Z',
        component: [{ valueQuantity: { value: 4, unit: 'mg' } }],
      };

      expect(resolveConstraintContext(
        observation,
        'Observation.effectiveDateTime',
        '($this as dateTime).toString().length() >= 8',
      )).toEqual({
        context: observation,
        expression: 'effective.all(($this as dateTime).toString().length() >= 8)',
      });
      expect(resolveConstraintContext(
        observation,
        'Observation.component[0].valueQuantity',
        'value.exists()',
      )).toEqual({
        context: observation,
        expression: 'component[0].value.all(value.exists())',
      });
    });

    it('navigates a concrete choice element from the resource that contains it', () => {
      const observation = { resourceType: 'Observation', effectiveDateTime: '2024-10-01' };
      const bundle = { resourceType: 'Bundle', entry: [{ resource: observation }] };

      expect(resolveConstraintContext(
        bundle,
        'Bundle.entry[0].resource.effectiveDateTime',
        '$this.exists()',
      )).toEqual({
        context: observation,
        expression: 'effective.all($this.exists())',
      });
    });

    it('does not treat an ordinary element with a type-like suffix as a choice', () => {
      const patient = { resourceType: 'Patient', birthDate: '1970-01-01' };

      expect(resolveConstraintContext(
        patient,
        'Patient.birthDate',
        '$this.exists()',
      )).toEqual({
        context: '1970-01-01',
        expression: '$this.exists()',
      });
    });

    it('returns all repeated scalar contexts instead of silently using the root', () => {
      const patient = {
        resourceType: 'Patient',
        name: [
          { family: 'Curie' },
          { family: 'Meitner' },
        ],
      };

      expect(resolveConstraintContext(
        patient,
        'Patient.name.family',
        '$this.exists()',
      )).toEqual({
        context: ['Curie', 'Meitner'],
        expression: '$this.exists()',
      });
    });
  });
});

describe("constraint-dom-rules", () => {
  const DOM_3 = {
    key: 'dom-3',
    severity: 'error' as const,
    human: 'Contained resources must be referenced',
  };

  describe('validateDom3Constraint', () => {
    it('reports an unreferenced contained resource', () => {
      expect(validateDom3Constraint({
        resourceType: 'Patient',
        contained: [{ resourceType: 'Organization', id: 'organization' }],
      }, 'Patient', DOM_3, 'Patient')).toContainEqual(expect.objectContaining({
        ruleId: 'dom-3',
        details: expect.objectContaining({ containedId: 'organization' }),
      }));
    });

    it('accepts a contained resource that references its container', () => {
      expect(validateDom3Constraint({
        resourceType: 'Patient',
        contained: [{
          resourceType: 'Organization',
          id: 'organization',
          partOf: { reference: '#' },
        }],
      }, 'Patient', DOM_3, 'Patient')).toEqual([]);
    });

    it('terminates safely for cyclic object graphs', () => {
      const contained: Record<string, unknown> = {
        resourceType: 'Organization',
        id: 'organization',
      };
      contained.self = contained;

      expect(() => validateDom3Constraint({
        resourceType: 'Patient',
        contained: [contained],
      }, 'Patient', DOM_3, 'Patient')).not.toThrow();
    });

    it('accepts narrative <img src="#id"/> as contained-resource usage while rejecting commented-out img tags', () => {
      expect(validateDom3Constraint({
        resourceType: 'Composition',
        contained: [{ resourceType: 'Binary', id: 'imageResource' }],
        section: [{ text: { status: 'additional', div: '<div xmlns="http://www.w3.org/1999/xhtml"><img src="#imageResource" alt="an image"/></div>' } }],
      }, 'Composition', DOM_3, 'Composition')).toEqual([]);

      expect(validateDom3Constraint({
        resourceType: 'Composition',
        contained: [{ resourceType: 'Binary', id: 'imageResource' }],
        section: [{ text: { status: 'additional', div: '<div xmlns="http://www.w3.org/1999/xhtml"><!-- <img src="#imageResource"/> --></div>' } }],
      }, 'Composition', DOM_3, 'Composition')).toContainEqual(expect.objectContaining({
        ruleId: 'dom-3',
        details: expect.objectContaining({ containedId: 'imageResource' }),
      }));
    });
  });
});

describe("constraint-dom6-producer-contract", () => {
  const profileUrl = 'https://records.test/StructureDefinition/active-patient';
  const resource = { resourceType: 'Patient', id: 'producer-control', active: false, text: { status: 'generated' } };
  const controls: Array<{
    original: Constraint['severity']; mode: ConstraintValidationState['strictnessMode'];
    expected: 'error' | 'warning'; escalated: boolean;
  }> = [
    { original: 'warning', mode: 'standard', expected: 'warning', escalated: false },
    { original: 'warning', mode: 'strict', expected: 'error', escalated: true },
    { original: 'error', mode: 'standard', expected: 'error', escalated: false },
    { original: 'error', mode: 'strict', expected: 'error', escalated: false },
  ];

  function constraint(severity: Constraint['severity'], key = 'dom-6'): Constraint {
    return { key, severity, human: 'Controlled Patient must be active', expression: 'active = true', source: profileUrl };
  }

  describe('real dom-6 producer severity independent of publication policy', () => {
    it.each(controls)('keeps $original in $mode with escalation=$escalated', row => {
      const input = constraint(row.original);
      const before = JSON.stringify(input);
      const issue = buildConstraintViolationIssue(resource, 'Patient', input, profileUrl, row.mode);
      console.info('DOM6_PRODUCER_SEVERITY_OBSERVATION', JSON.stringify({ row, resource, input, issue }));
      expect(issue.severity).toBe(row.expected);
      expect(issue).toMatchObject({
        code: 'dom-6', ruleId: 'dom-6', path: 'Patient.text', profile: profileUrl,
        details: { expression: input.expression, constraintKey: input.key,
          originalSeverity: row.original, escalated: row.escalated },
      });
      expect(issue.message).toBe(input.human + (row.escalated ? ' [escalated from warning in strict mode]' : ''));
      expect(JSON.stringify(input)).toBe(before);
      expect(typeof issue.id).toBe('string');
      expect(issue.id?.length).toBeGreaterThan(0);
    });
  });

  describe('real dom-6 producer preserves the structural semantic projection contract', () => {
    it.each(controls)('attributes $original in $mode to the structural bucket', row => {
      const issue = buildConstraintViolationIssue(resource, 'Patient', constraint(row.original), profileUrl, row.mode);
      expect(issue.aspect).toBe('structural');
      expect(issue.validationMethod).toBe('structural-validation');
      expect(issue.details).toMatchObject({ validationType: 'structural-validation' });
    });
  });

  describe('non-dom producer controls remain independent', () => {
    it.each(controls)('preserves non-dom code for $original in $mode', row => {
      const issue = buildConstraintViolationIssue(resource, 'Patient', constraint(row.original, 'active-1'), profileUrl, row.mode);
      const advisory = row.original === 'warning' && row.mode === 'standard';
      expect(issue.code).toBe(advisory ? 'profile-constraint-warning' : 'profile-constraint-violation');
      expect(issue.aspect).toBe(advisory ? 'structural' : 'profile');
      expect(issue.severity).toBe(row.expected);
      expect(issue.path).toBe('Patient');
      expect(issue.ruleId).toBe('active-1');
    });
  });
});

describe("constraint-path-cache-isolation", () => {
  const elements: ElementDefinition[] = [{
    path: 'Observation.component.valueQuantity.value',
    type: [{ code: 'decimal' }],
    constraint: [
      { key: 'minimum', severity: 'error', human: 'Minimum', expression: '$this >= 2' },
      { key: 'maximum', severity: 'error', human: 'Maximum', expression: '$this <= 5' },
    ],
  }];
  const profile = 'http://example.test/StructureDefinition/path-cache';
  const observation = (value: number) => ({ resourceType: 'Observation', component: [{ valueQuantity: { value } }] });

  describe('constraint path cache lifetime', () => {
    it('reads current values when the same resource is validated again', async () => {
      const validator = new ConstraintValidator();
      const resource = observation(1);
      const input = structuredClone(resource);
      const first = await validator.validate(resource, elements, profile);
      expect(first).toHaveLength(1);
      expect(first[0]).toMatchObject({ ruleId: 'minimum', path: 'Observation.component[0].valueQuantity.value' });
      expect(resource).toEqual(input);
      resource.component[0].valueQuantity.value = 7;
      const second = await validator.validate(resource, elements, profile);
      expect(second).toHaveLength(1);
      expect(second[0]).toMatchObject({ ruleId: 'maximum', path: 'Observation.component[0].valueQuantity.value' });
      resource.component[0].valueQuantity.value = 4;
      expect(await validator.validate(resource, elements, profile)).toEqual([]);
    });

    it('keeps overlapping validations of the same paths isolated', async () => {
      const validator = new ConstraintValidator();
      const [lower, upper, valid] = await Promise.all([1, 7, 4].map(value =>
        validator.validate(observation(value), elements, profile)));
      expect(lower.map(issue => issue.ruleId)).toEqual(['minimum']);
      expect(upper.map(issue => issue.ruleId)).toEqual(['maximum']);
      expect(valid).toEqual([]);
    });

    it('does not retain an absent optional path when a subsequent validation supplies it', async () => {
      const validator = new ConstraintValidator();
      const resource: { resourceType: string; component: Array<{ valueQuantity?: { value: number } }> } = {
        resourceType: 'Observation', component: [{}],
      };
      expect(await validator.validate(resource, elements, profile)).toEqual([]);
      resource.component[0].valueQuantity = { value: 7 };
      expect((await validator.validate(resource, elements, profile)).map(issue => issue.ruleId)).toEqual(['maximum']);
    });
  });
});

describe("constraint-path-utils", () => {
  describe('constraint path utilities', () => {
    const patient = {
      resourceType: 'Patient',
      identifier: [
        { value: 'plain' },
        {
          _value: {
            extension: [{
              url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason',
              valueCode: 'masked',
            }],
          },
        },
      ],
    };

    it('resolves the resource root path to the resource', () => {
      expect(elementExistsInResource(patient, 'Patient')).toBe(true);
      expect(getEvaluationContext(patient, 'Patient')).toBe(patient);
    });

    it('treats primitive sidecar-only values as existing elements', () => {
      expect(elementExistsInResource(patient, 'Patient.identifier[1].value')).toBe(true);
    });

    it('returns the primitive sidecar as the evaluation context instead of the root resource', () => {
      expect(getEvaluationContext(patient, 'Patient.identifier[1].value')).toEqual({
        extension: [{
          url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason',
          valueCode: 'masked',
        }],
      });
    });

    it('does not fall back to the root resource for truly missing primitive paths', () => {
      expect(getEvaluationContext(patient, 'Patient.identifier[0].assigner')).toBeUndefined();
    });

    it('collects every context below an unindexed repeated parent', () => {
      expect(getEvaluationContext(patient, 'Patient.identifier.value')).toEqual([
        'plain',
        {
          extension: [{
            url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason',
            valueCode: 'masked',
          }],
        },
      ]);
    });

    it('resolves concrete choice values through a choice path', () => {
      const observation = {
        resourceType: 'Observation',
        valueQuantity: {
          value: 4,
          unit: 'mg',
        },
      };

      expect(getEvaluationContext(observation, 'Observation.value[x]')).toEqual({
        value: 4,
        unit: 'mg',
      });
      expect(elementExistsInResource(observation, 'Observation.value[x]')).toBe(true);
    });

    it('detects empty backbone instances without treating an empty collection as an instance', () => {
      expect(hasEmptyBackboneElement(
        { resourceType: 'Patient', contact: [{}] },
        'Patient.contact',
      )).toBe(true);
      expect(hasEmptyBackboneElement(
        { resourceType: 'Patient', contact: [{ name: {} }] },
        'Patient.contact',
      )).toBe(true);
      expect(hasEmptyBackboneElement(
        { resourceType: 'Patient', contact: [] },
        'Patient.contact',
      )).toBe(false);
      expect(hasEmptyBackboneElement(
        { resourceType: 'Patient', contact: [{ name: { family: 'Curie' } }] },
        'Patient.contact',
      )).toBe(false);
    });

    it('returns absence for malformed resources and paths without throwing', () => {
      expect(getEvaluationContext(null, 'Patient.name')).toBeUndefined();
      expect(getEvaluationContext(42, 'Patient.name')).toBeUndefined();
      expect(elementExistsInResource({ resourceType: 'Patient' }, '')).toBe(false);
      expect(hasEmptyBackboneElement({ resourceType: 'Patient' }, '')).toBe(false);
    });
  });
});

describe("constraint-resolve-own-bundle", () => {
  // Da Vinci PCT's AEOB packet requires every reference in it to resolve to an
  // entry: `Bundle.entry.descendants().reference.distinct().all(resolve().exists())`.
  const packetElements = [{
    path: 'Bundle',
    constraint: [{
      key: 'pct-aeob-packet-1',
      severity: 'error' as const,
      human: 'All references resources SHALL be contained within the Bundle',
      expression: 'Bundle.entry.descendants().reference.distinct().all(resolve().exists())',
    }],
  }];

  const packet = (reference: string) => ({
    resourceType: 'Bundle',
    type: 'document',
    entry: [
      { fullUrl: 'http://example.org/fhir/Composition/c1', resource: { resourceType: 'Composition', id: 'c1', subject: { reference } } },
      { fullUrl: 'http://example.org/fhir/Patient/p1', resource: { resourceType: 'Patient', id: 'p1' } },
    ],
  });

  describe('resolve() in the invariants of a Bundle validated on its own', () => {
    it('finds the Bundle\'s own entries', async () => {
      const issues = await new ConstraintValidator().validate(packet('Patient/p1'), packetElements as any, 'http://example.org/packet');

      expect(issues.filter(issue => issue.ruleId === 'pct-aeob-packet-1')).toEqual([]);
    });

    it('still fails a reference no entry answers', async () => {
      const issues = await new ConstraintValidator().validate(packet('Patient/p2'), packetElements as any, 'http://example.org/packet');

      expect(issues.filter(issue => issue.ruleId === 'pct-aeob-packet-1')).toHaveLength(1);
    });
  });
});

describe("constraint-resolve-type-operators", () => {
  // US Core / Da Vinci provenance-1: `resolve() is <Type>` over an agent
  // reference. Stateless validation cannot dereference external references, so
  // resolve() yields empty and the constraint must stay vacuously satisfied
  // (the HL7 validator behaves the same). When the target IS locally
  // resolvable (bundle / contained), the type test must actually decide.

  const profileUrl = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-provenance';

  const provenanceAgentElements = [{
    path: 'Provenance.agent',
    constraint: [{
      key: 'provenance-1',
      severity: 'error' as const,
      human: 'onBehalfOf SHALL be present when Provenance.agent.who is a Practitioner or Device',
      expression: 'who.exists((resolve() is Practitioner) or (resolve() is Device)) implies onBehalfOf.exists()',
    }],
  }];

  const provenance = (agent: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    resourceType: 'Provenance',
    id: 'prov-1',
    target: [{ reference: 'Patient/p1' }],
    recorded: '2023-02-28T15:26:23.217+00:00',
    agent: [agent],
    ...extra,
  });

  const provenance1Issue = expect.objectContaining({
    ruleId: 'provenance-1',
    code: 'profile-constraint-violation',
  });

  describe('resolve() with type operators (provenance-1)', () => {
    it('passes vacuously when the reference cannot be resolved locally', async () => {
      const validator = new ConstraintValidator();

      const issues = await validator.validate(
        provenance({ who: { reference: 'Patient/external-not-here' } }),
        provenanceAgentElements as any,
        profileUrl,
      );

      expect(issues.find(issue => issue.ruleId === 'provenance-1')).toBeUndefined();
      expect(issues.some(issue => issue.code === 'profile-constraint-evaluation-error')).toBe(false);
    });

    it('fails when who resolves in-bundle to a Practitioner and onBehalfOf is missing', async () => {
      const validator = new ConstraintValidator();
      const bundle = {
        resourceType: 'Bundle',
        entry: [{
          fullUrl: 'https://example.org/fhir/Practitioner/pr1',
          resource: { resourceType: 'Practitioner', id: 'pr1' },
        }],
      };

      const issues = await validator.validate(
        provenance({ who: { reference: 'Practitioner/pr1' } }),
        provenanceAgentElements as any,
        profileUrl,
        { bundle },
      );

      expect(issues).toContainEqual(provenance1Issue);
    });

    it('passes when who resolves to a Practitioner and onBehalfOf is present', async () => {
      const validator = new ConstraintValidator();
      const bundle = {
        resourceType: 'Bundle',
        entry: [{
          fullUrl: 'https://example.org/fhir/Practitioner/pr1',
          resource: { resourceType: 'Practitioner', id: 'pr1' },
        }],
      };

      const issues = await validator.validate(
        provenance({
          who: { reference: 'Practitioner/pr1' },
          onBehalfOf: { reference: 'Organization/org1' },
        }),
        provenanceAgentElements as any,
        profileUrl,
        { bundle },
      );

      expect(issues.find(issue => issue.ruleId === 'provenance-1')).toBeUndefined();
    });

    it('passes when who resolves in-bundle to an Organization', async () => {
      const validator = new ConstraintValidator();
      const bundle = {
        resourceType: 'Bundle',
        entry: [{
          fullUrl: 'https://example.org/fhir/Organization/org1',
          resource: { resourceType: 'Organization', id: 'org1' },
        }],
      };

      const issues = await validator.validate(
        provenance({ who: { reference: 'Organization/org1' } }),
        provenanceAgentElements as any,
        profileUrl,
        { bundle },
      );

      expect(issues.find(issue => issue.ruleId === 'provenance-1')).toBeUndefined();
    });

    it('fails when who resolves to a contained Device and onBehalfOf is missing', async () => {
      const validator = new ConstraintValidator();

      const issues = await validator.validate(
        provenance(
          { who: { reference: '#dev1' } },
          { contained: [{ resourceType: 'Device', id: 'dev1' }] },
        ),
        provenanceAgentElements as any,
        profileUrl,
      );

      expect(issues).toContainEqual(provenance1Issue);
    });
  });

  describe('resolve() on absolute references outside the bundle', () => {
    // The reference validator fetches absolute references, so the target's type
    // decides the invariant; the URL names that type.
    it('types an absolute Practitioner reference from its URL', async () => {
      const validator = new ConstraintValidator();

      const issues = await validator.validate(
        provenance({ who: { reference: 'https://server.example.test/fhir/Practitioner/pr1' } }),
        provenanceAgentElements as any,
        profileUrl,
      );

      expect(issues).toContainEqual(provenance1Issue);
    });

    it('stays satisfied when the absolute reference names another type', async () => {
      const validator = new ConstraintValidator();

      const issues = await validator.validate(
        provenance({ who: { reference: 'https://server.example.test/fhir/Patient/p1' } }),
        provenanceAgentElements as any,
        profileUrl,
      );

      expect(issues.find(issue => issue.ruleId === 'provenance-1')).toBeUndefined();
    });
  });
});

describe("constraint-slice-targets", () => {
  describe.each([
    { name: 'direct', matches: targetMatchesSliceDefinition },
    { name: 'prepared', matches: ((value, element, elements, context) =>
      createSliceDefinitionMatcher(elements)(value, element, context)) as typeof targetMatchesSliceDefinition },
  ])('$name constraint slice target matching', ({ matches }) => {
    it('treats fixed complex values as exact rather than partial patterns', () => {
      const slice: ElementDefinition = {
        id: 'Patient.identifier:fixed',
        path: 'Patient.identifier',
        sliceName: 'fixed',
        fixedIdentifier: {
          system: 'http://example.org/system',
        },
      };

      expect(matches(
        {
          system: 'http://example.org/system',
          value: 'extra',
        },
        slice,
        [slice],
      )).toBe(false);
    });

    it('keeps pattern complex values partial', () => {
      const slice: ElementDefinition = {
        id: 'Patient.identifier:pattern',
        path: 'Patient.identifier',
        sliceName: 'pattern',
        patternIdentifier: {
          system: 'http://example.org/system',
        },
      };

      expect(matches(
        {
          system: 'http://example.org/system',
          value: 'allowed-extra',
        },
        slice,
        [slice],
      )).toBe(true);
    });

    it('uses child constraints and ignores malformed sibling definitions', () => {
      const slice: ElementDefinition = {
        id: 'Patient.identifier:insurance',
        path: 'Patient.identifier',
        sliceName: 'insurance',
      };
      const child: ElementDefinition = {
        id: 'Patient.identifier:insurance.type',
        path: 'Patient.identifier.type',
        patternCodeableConcept: {
          coding: [{ system: 'http://example.org/type', code: 'insurance' }],
        },
      };
      const elements = [
        null,
        { id: 42 },
        slice,
        child,
      ] as unknown as ElementDefinition[];

      expect(matches(
        {
          type: {
            coding: [
              { system: 'http://example.org/type', code: 'other' },
              { system: 'http://example.org/type', code: 'insurance' },
            ],
          },
        },
        slice,
        elements,
      )).toBe(true);
    });

    it('matches versioned actual canonicals against an unversioned fixed canonical', () => {
      const slice: ElementDefinition = {
        id: 'Patient.meta.profile:expected',
        path: 'Patient.meta.profile',
        sliceName: 'expected',
        fixedCanonical: 'http://example.org/StructureDefinition/patient',
      };

      expect(matches(
        'http://example.org/StructureDefinition/patient|1.0.0',
        slice,
        [slice],
      )).toBe(true);
    });
  });

  describe('prepared constraint slice matching', () => {
    it('keeps nested slice conditions separate and evaluates each resource context afresh', () => {
      const parent: ElementDefinition = { id: 'Patient.address:postal', path: 'Patient.address', sliceName: 'postal' };
      const nested: ElementDefinition = { id: 'Patient.address:postal.extension:district',
        path: 'Patient.address.extension', sliceName: 'district' };
      const elements: ElementDefinition[] = [parent, nested,
        { id: `${parent.id}.type`, path: 'Patient.address.type', fixedCode: 'postal' },
        { id: `${nested.id}.url`, path: 'Patient.address.extension.url', fixedUri: 'urn:district' },
      ];
      const matches = createSliceDefinitionMatcher(elements);
      const target = { fullPath: 'Patient.address[0].extension[0]' };
      const extension = { url: 'urn:district', valueString: 'Synthetic district' };
      const postal = { resourceType: 'Patient', address: [{ type: 'postal', extension: [extension] }] };
      const physical = { resourceType: 'Patient', address: [{ type: 'physical', extension: [extension] }] };
      expect(matches(extension, nested, { resource: postal, target })).toBe(true);
      expect(matches(extension, nested, { resource: physical, target })).toBe(false);
      expect(matches(extension, nested, { resource: postal, target })).toBe(true);
      expect(matches({ type: 'postal', extension: [{ url: 'urn:unrelated' }] }, parent)).toBe(true);
    });

    it('preserves duplicate ancestor definitions and their order', () => {
      const first: ElementDefinition = { id: 'Patient.identifier:insurance', path: 'Patient.identifier',
        sliceName: 'insurance', patternIdentifier: { system: 'urn:insurance' } };
      const second: ElementDefinition = { ...first, patternIdentifier: { value: 'required' } };
      const child: ElementDefinition = { id: `${first.id}.value`, path: 'Patient.identifier.value' };
      const matches = createSliceDefinitionMatcher([first, second, child]);
      for (const value of ['required', 'different']) {
        const resource = { resourceType: 'Patient', identifier: [{ system: 'urn:insurance', value }] };
        expect(matches(value, child, { resource, target: { fullPath: 'Patient.identifier[0].value' } }))
          .toBe(value === 'required');
      }
    });

    it('agrees with direct matching across a wide profile without retaining resource values', () => {
      const elements: ElementDefinition[] = Array.from({ length: 80 }, (_, index) => [
        { id: `Patient.identifier:kind${index}`, path: 'Patient.identifier', sliceName: `kind${index}` },
        { id: `Patient.identifier:kind${index}.system`, path: 'Patient.identifier.system', fixedUri: `urn:kind:${index}` },
      ]).flat();
      const matches = createSliceDefinitionMatcher(elements);
      for (let index = 0; index < elements.length; index += 2) {
        for (const system of [`urn:kind:${index / 2}`, 'urn:unrelated']) {
          const value = { system, value: 'synthetic' };
          expect(matches(value, elements[index])).toBe(targetMatchesSliceDefinition(value, elements[index], elements));
        }
      }
    });
  });
});

describe("constraint-validator-codesystem-invariant", () => {
  const codeSystemRoot: ElementDefinition[] = [{
    path: 'CodeSystem',
    constraint: [{
      key: 'csd-1',
      severity: 'error',
      human: 'All codes defined in a code system must be unique',
      expression: 'concept.code.combine($this.descendants().concept.code).isDistinct()',
    }],
  }];

  describe('ConstraintValidator CodeSystem invariants', () => {
    it('validates a large csd-1 concept tree without invoking the generic FHIRPath evaluator', async () => {
      const genericEvaluator = vi.fn(() => {
        throw new Error('the generic evaluator must not run for csd-1');
      });
      const validator = new ConstraintValidator(undefined, genericEvaluator as never);
      const concept = Array.from({ length: 50_000 }, (_, index) => ({ code: `code-${index}` }));

      const issues = await validator.validate(
        { resourceType: 'CodeSystem', id: 'large', concept },
        codeSystemRoot,
        'http://hl7.org/fhir/StructureDefinition/CodeSystem',
      );

      expect(issues).toEqual([]);
      expect(genericEvaluator).not.toHaveBeenCalled();
    });

    it('reports a nested duplicate while keeping the generic evaluator bypassed', async () => {
      const genericEvaluator = vi.fn(() => {
        throw new Error('the generic evaluator must not run for csd-1');
      });
      const validator = new ConstraintValidator(undefined, genericEvaluator as never);

      const issues = await validator.validate(
        {
          resourceType: 'CodeSystem',
          id: 'duplicate',
          concept: [
            { code: 'same' },
            { code: 'parent', concept: [{ code: 'same' }] },
          ],
        },
        codeSystemRoot,
        'http://hl7.org/fhir/StructureDefinition/CodeSystem',
      );

      expect(issues).toContainEqual(expect.objectContaining({ ruleId: 'csd-1' }));
      expect(genericEvaluator).not.toHaveBeenCalled();
    });
  });
});

describe("constraint-validator-collection-cast", () => {
  // Gap P-4: `as` on a non-singleton collection (e.g. `component.value` across
  // repeating components) threw "Expected singleton on left side of 'as'" in
  // fhirpath.js, landing in the catch block — the constraint was silently
  // skipped as an informational evaluation-error. The `as` → `ofType` rewrite
  // makes the narrowing collection-safe so the constraint actually evaluates.

  const profileUrl = 'http://example.org/StructureDefinition/obs-collection-cast';

  const observationWithComponents = (components: any[]) => ({
    resourceType: 'Observation',
    status: 'final',
    code: { coding: [{ system: 'http://loinc.org', code: '85354-9' }] },
    component: components,
  });

  const collectionCastElement = (expression: string) => ([
    {
      id: 'Observation',
      path: 'Observation',
      min: 0,
      constraint: [{
        key: 'obs-collection-cast',
        severity: 'error' as const,
        human: 'Every quantity component value must carry a code',
        expression,
      }],
    },
  ]);

  describe('ConstraintValidator collection-cast handling (P-4)', () => {
    it('evaluates an `as`-on-collection constraint instead of skipping it', async () => {
      const validator = new ConstraintValidator();

      const issues = await validator.validate(
        observationWithComponents([
          { valueQuantity: { value: 5, code: 'mg' } },
          { valueQuantity: { value: 7 } }, // missing code -> should fail
        ]),
        collectionCastElement('(component.value as Quantity).all(code.exists())'),
        profileUrl,
      );

      // The constraint now produces a real violation rather than an
      // informational evaluation-error (the old fail-open path).
      expect(issues.some(i => i.code === 'profile-constraint-evaluation-error')).toBe(false);
      expect(issues).toContainEqual(expect.objectContaining({
        ruleId: 'obs-collection-cast',
      }));
    });

    it('evaluates an `is`-on-collection constraint instead of skipping it', async () => {
      const validator = new ConstraintValidator();

      const issues = await validator.validate(
        observationWithComponents([
          { valueQuantity: { value: 5, code: 'mg' } },
          { valueString: 'x' }, // not a Quantity -> `every value is Quantity` fails
        ]),
        collectionCastElement('component.value is Quantity'),
        profileUrl,
      );

      expect(issues.some(i => i.code === 'profile-constraint-evaluation-error')).toBe(false);
      expect(issues).toContainEqual(expect.objectContaining({
        ruleId: 'obs-collection-cast',
      }));
    });

    it('passes when every collection item satisfies the narrowed constraint', async () => {
      const validator = new ConstraintValidator();

      const issues = await validator.validate(
        observationWithComponents([
          { valueQuantity: { value: 5, code: 'mg' } },
          { valueQuantity: { value: 7, code: 'mg' } },
        ]),
        collectionCastElement('(component.value as Quantity).all(code.exists())'),
        profileUrl,
      );

      expect(issues.filter(i => i.ruleId === 'obs-collection-cast')).toHaveLength(0);
      expect(issues.some(i => i.code === 'profile-constraint-evaluation-error')).toBe(false);
    });
  });
});

describe("constraint-validator-input-safety", () => {
  describe('ConstraintValidator input safety', () => {
    it('ignores values that are not FHIR resources', async () => {
      const validator = new ConstraintValidator();

      await expect(validator.validate(
        null,
        [],
        'http://example.org/StructureDefinition/Patient',
      )).resolves.toEqual([]);
      await expect(validator.validate(
        { resourceType: 42 },
        [],
        'http://example.org/StructureDefinition/Patient',
      )).resolves.toEqual([]);
    });

    it('skips malformed elements and constraints while evaluating valid siblings', async () => {
      const validator = new ConstraintValidator();
      const elements = [
        null,
        {},
        { path: 42, constraint: [] },
        {
          path: 'Patient',
          constraint: [
            null,
            {},
            {
              key: 'wrong-expression-shape',
              severity: 'error',
              human: 'Malformed expression',
              expression: { nested: true },
            },
            {
              key: 'patient-active',
              severity: 'error',
              human: 'Patient must be active',
              expression: 'active = true',
            },
          ],
        },
      ] as unknown as ElementDefinition[];

      const issues = await validator.validate(
        {
          resourceType: 'Patient',
          active: false,
        },
        elements,
        'http://example.org/StructureDefinition/Patient',
      );

      expect(issues).toEqual([
        expect.objectContaining({
          ruleId: 'patient-active',
          path: 'Patient',
        }),
      ]);
    });

    it('does not iterate a malformed element collection', async () => {
      const validator = new ConstraintValidator();

      await expect(validator.validate(
        { resourceType: 'Patient' },
        { path: 'Patient' } as unknown as ElementDefinition[],
        'http://example.org/StructureDefinition/Patient',
      )).resolves.toEqual([]);
    });
  });
});

describe("constraint-validator-memberof", () => {
  // fhirpath.js only exposes memberOf as an async function, which our synchronous
  // compiled-expression path rejects. ConstraintValidator handles boolean
  // `<prefix>.memberOf('<ValueSet>')` constraints via evaluateTrailingMemberOf:
  // it evaluates the prefix synchronously and applies the shared sync memberOf
  // logic (ISO-3166 hardcoded sets + expanded-ValueSet cache).
  describe('ConstraintValidator - memberOf (ISO specific)', () => {
      it.each(['Patient', 'Organization'])('checks nested country membership in the %s address context', async resourceType => {
          const validator = new ConstraintValidator();
          const elements: Parameters<ConstraintValidator['validate']>[1] = [{
              path: `${resourceType}.address`,
              constraint: [{
                  key: 'country-membership', severity: 'error', human: 'Country must be ISO',
                  expression: "country.memberOf('http://hl7.org/fhir/ValueSet/iso3166-1-2')",
              }],
          }];
          const invalid = await validator.validate({
              resourceType, country: 'DE', address: [{ country: 'DE' }, { country: 'XX' }],
          }, elements, 'http://example.org/Profile');
          expect(invalid).toEqual([expect.objectContaining({ code: 'profile-constraint-violation' })]);
          await expect(validator.validate({ resourceType, address: [{ country: 'DE' }] }, elements, 'http://example.org/Profile'))
              .resolves.toEqual([]);
      });

      it('should validate ISO-3166-1-2 country codes correctly', async () => {
          const validator = new ConstraintValidator();
          const resource = {
              resourceType: 'Patient',
              address: [
                  { country: 'DE' },
                  { country: 'US' },
                  { country: 'XX' } // Invalid
              ]
          };

          // Constraint Expression similar to MII
          // Note: iterating over address for simplicity in test setup, although actual constraint might be on Address type
          // We'll simulate a constraint on Patient that checks address.country

          // Test 1: Valid Code DE
          const elementsDE = [{
              path: 'Patient',
              constraint: [{
                  key: 'iso-check-de',
                  severity: 'warning' as const,
                  human: 'Country must be valid ISO',
                  expression: "address.where(country = 'DE').country.memberOf('http://hl7.org/fhir/ValueSet/iso3166-1-2')"
              }]
          }];

          const issuesDE = await validator.validate(resource, elementsDE as any, 'http://profile');
          expect(issuesDE).toHaveLength(0); // Should pass

          // Test 2: Valid Code US
          const elementsUS = [{
              path: 'Patient',
              constraint: [{
                  key: 'iso-check-us',
                  severity: 'warning' as const,
                  human: 'Country must be valid ISO',
                  expression: "address.where(country = 'US').country.memberOf('http://hl7.org/fhir/ValueSet/iso3166-1-2')"
              }]
          }];

          const issuesUS = await validator.validate(resource, elementsUS as any, 'http://profile');
          expect(issuesUS).toHaveLength(0); // Should pass

          // Test 3: Invalid Code XX
          const elementsXX = [{
              path: 'Patient',
              constraint: [{
                  key: 'iso-check-xx',
                  severity: 'warning' as const,
                  human: 'ountry must be valid ISO',
                  expression: "address.where(country = 'XX').country.memberOf('http://hl7.org/fhir/ValueSet/iso3166-1-2')"
              }]
          }];

          const issuesXX = await validator.validate(resource, elementsXX as any, 'http://profile');
          expect(issuesXX).toHaveLength(1);
          expect(issuesXX[0].code).toBe('profile-constraint-warning');
      });

      it('should validate ISO-3166-1-3 country codes correctly', async () => {
          const validator = new ConstraintValidator();
          const resource = {
              resourceType: 'Patient',
              address: [
                  { country: 'DEU' },
                  { country: 'USA' },
                  { country: 'XXX' }
              ]
          };

          // Test 1: Valid Code DEU
          const elementsDEU = [{
              path: 'Patient',
              constraint: [{
                  key: 'iso-check-deu',
                  severity: 'warning' as const,
                  human: 'Country must be valid ISO 3',
                  expression: "address.where(country = 'DEU').country.memberOf('http://hl7.org/fhir/ValueSet/iso3166-1-3')"
              }]
          }];

          const issuesDEU = await validator.validate(resource, elementsDEU as any, 'http://profile');
          expect(issuesDEU).toHaveLength(0);

          // Test 2: Invalid Code XXX
          const elementsXXX = [{
              path: 'Patient',
              constraint: [{
                  key: 'iso-check-xxx',
                  severity: 'warning' as const,
                  human: 'Country must be valid ISO 3',
                  expression: "address.where(country = 'XXX').country.memberOf('http://hl7.org/fhir/ValueSet/iso3166-1-3')"
              }]
          }];

          const issuesXXX = await validator.validate(resource, elementsXXX as any, 'http://profile');
          expect(issuesXXX).toHaveLength(1);
      });

      it('evaluates optional ISO country memberOf unions on the resolved element context', async () => {
          const validator = new ConstraintValidator();
          const elements = [{
              path: 'Patient.address',
              constraint: [{
                  key: 'pat-cnt-2or3-char',
                  severity: 'warning' as const,
                  human: 'Country must be valid ISO alpha-2 or alpha-3',
                  expression: "country.empty() or (country.memberOf('http://hl7.org/fhir/ValueSet/iso3166-1-2') or country.memberOf('http://hl7.org/fhir/ValueSet/iso3166-1-3'))",
              }],
          }];

          const issues = await validator.validate(
              {
                  resourceType: 'Patient',
                  address: [
                      { country: 'DE' },
                      { country: 'DEU' },
                      {},
                      { country: 'XX' },
                  ],
              },
              elements as any,
              'https://www.medizininformatik-initiative.de/fhir/core/modul-person/StructureDefinition/Patient',
          );

          expect(issues).toHaveLength(1);
          expect(issues[0]).toMatchObject({
              code: 'profile-constraint-warning',
              path: 'Patient.address[3]',
              ruleId: 'pat-cnt-2or3-char',
          });
          expect(validator.getDiagnostics().skippedConstraints.total).toBe(0);
      });
  });
});

describe("constraint-validator-root-context", () => {
  describe('ConstraintValidator resource-root expression handling', () => {
    it('keeps Bundle-owned resource-element constraints in the Bundle scope', async () => {
      const validator = new ConstraintValidator();

      const issues = await validator.validate(
        {
          resourceType: 'Bundle',
          type: 'collection',
          entry: [
            { resource: { resourceType: 'Patient', id: 'patient-1' } },
            { resource: { resourceType: 'Patient', id: 'patient-2' } },
          ],
        },
        [{
          path: 'Bundle.entry.resource',
          constraint: [{
            key: 'variables-test',
            severity: 'error' as const,
            human: 'Check context variables are set correctly',
            expression: "%context.type().name = 'Patient' and %resource.type().name = 'Bundle' and %rootResource.type().name = 'Bundle' and %resource.entry.count() = 2",
          }],
        }],
        'http://example.org/StructureDefinition/bundle-context',
      );

      expect(issues.find(issue => issue.ruleId === 'variables-test')).toBeUndefined();
    });

    it('binds resource to the nearest contained resource ancestor', async () => {
      const validator = new ConstraintValidator();

      const issues = await validator.validate(
        {
          resourceType: 'Patient',
          contained: [{
            resourceType: 'Practitioner',
            id: 'practitioner-1',
            name: [{ family: 'Curie' }],
          }],
        },
        [{
          path: 'Patient.contained',
          constraint: [{
            key: 'contained-element-context',
            severity: 'error' as const,
            human: 'Check the owner of the contained-resource element',
            expression: "%context.type().name = 'Practitioner' and %resource.type().name = 'Patient' and %rootResource.type().name = 'Patient' and %resource.contained.id = 'practitioner-1'",
          }],
        }, {
          path: 'Patient.contained.name',
          constraint: [{
            key: 'contained-context',
            severity: 'error' as const,
            human: 'Check contained-resource context variables',
            expression: "%context.type().name = 'HumanName' and %resource.type().name = 'Practitioner' and %rootResource.type().name = 'Patient'",
          }],
        }],
        'http://example.org/StructureDefinition/contained-context',
      );

      expect(issues).toHaveLength(0);
    });

    // FHIRPath reads a leading type name as a filter on the context: on
    // Patient.name, `Patient` selects nothing, as in the reference validator.
    it('evaluates a nested invariant that names the resource at each element', async () => {
      const validator = new ConstraintValidator();

      const issues = await validator.validate(
        {
          resourceType: 'Patient',
          active: true,
          name: [
            { family: 'Curie' },
            { family: 'Meitner' },
          ],
        },
        [
          {
            id: 'Patient.name',
            path: 'Patient.name',
            min: 0,
            constraint: [{
              key: 'root-active',
              severity: 'error' as const,
              human: 'Patient must be active',
              expression: '(Patient.active = true)',
            }],
          },
        ],
        'http://example.org/StructureDefinition/Patient',
      );

      expect(issues.map(issue => [issue.ruleId, issue.path])).toEqual([
        ['root-active', 'Patient.name[0]'],
        ['root-active', 'Patient.name[1]'],
      ]);
    });

    it('holds a nested element to what its resource-named paths select there', async () => {
      const validator = new ConstraintValidator();

      const issues = await validator.validate(
        {
          resourceType: 'Patient',
          name: [{ family: 'Curie' }],
        },
        [
          {
            id: 'Patient.name',
            path: 'Patient.name',
            min: 0,
            constraint: [{
              key: 'root-guard',
              severity: 'error' as const,
              human: 'Named patients must state whether they are active',
              expression: 'Patient.active.exists() or Patient.name.exists().not()',
            }],
          },
        ],
        'http://example.org/StructureDefinition/Patient',
      );

      expect(issues).toHaveLength(0);
    });
  });
});

describe("constraint-validator-slices", () => {
  describe('ConstraintValidator slice constraints', () => {
    it('rebuilds slice lookups when the same profile definitions change between validations', async () => {
      const validator = new ConstraintValidator();
      const resource = { resourceType: 'Patient', identifier: [{ system: 'urn:first', value: 'invalid' }] };
      const system: ElementDefinition = { id: 'Patient.identifier:scoped.system',
        path: 'Patient.identifier.system', fixedUri: 'urn:first' };
      const elements: ElementDefinition[] = [
        { id: 'Patient.identifier:scoped', path: 'Patient.identifier', sliceName: 'scoped',
          constraint: [{ key: 'scoped-value', severity: 'error', human: 'Value must be numeric',
            expression: "value.matches('^[0-9]+$')" }] }, system,
      ];
      expect((await validator.validate(resource, elements, 'urn:profile')).map(issue => issue.ruleId)).toEqual(['scoped-value']);
      system.fixedUri = 'urn:second';
      expect(await validator.validate(resource, elements, 'urn:profile')).toEqual([]);
      system.fixedUri = 'urn:first';
      expect((await validator.validate(resource, elements, 'urn:profile')).map(issue => issue.ruleId)).toEqual(['scoped-value']);
    });

    it('evaluates patternIdentifier slice constraints only for matching slice instances', async () => {
      const validator = new ConstraintValidator();
      const resource = {
        resourceType: 'Organization',
        identifier: [
          {
            system: 'https://www.test.com/fhir/resource/identifier/organization',
            value: 'Organization-Description-SpecialChar',
          },
          {
            system: 'http://hl7.org/fhir/sid/us-npi',
            value: 'Organization-NPI-00023',
          },
          {
            system: 'urn:oid:2.16.840.1.113883.4.7',
            value: 'Organization-CLIA-00023',
          },
        ],
      };

      const elements: ElementDefinition[] = [
        {
          id: 'Organization.identifier:NPI',
          path: 'Organization.identifier',
          sliceName: 'NPI',
          patternIdentifier: { system: 'http://hl7.org/fhir/sid/us-npi' },
          constraint: [{
            key: 'us-core-16',
            severity: 'error',
            human: 'NPI must be 10 digits',
            expression: "value.matches('^[0-9]{10}$')",
          }],
        },
        {
          id: 'Organization.identifier:CLIA',
          path: 'Organization.identifier',
          sliceName: 'CLIA',
          patternIdentifier: { system: 'urn:oid:2.16.840.1.113883.4.7' },
          constraint: [{
            key: 'us-core-18',
            severity: 'error',
            human: 'CLIA number must be 10 digits with a letter "D" in third position',
            expression: "value.matches('^[0-9]{2}D[0-9]{7}$')",
          }],
        },
        {
          id: 'Organization.identifier:NAIC',
          path: 'Organization.identifier',
          sliceName: 'NAIC',
          patternIdentifier: { system: 'urn:oid:2.16.840.1.113883.6.300' },
          constraint: [{
            key: 'us-core-19',
            severity: 'error',
            human: 'NAIC must be 5 digits',
            expression: "value.matches('^[0-9]{5}$')",
          }],
        },
      ];

      const issues = await validator.validate(resource, elements, 'test-profile');

      expect(issues.map(issue => issue.ruleId)).toEqual(['us-core-16', 'us-core-18']);
      expect(issues.map(issue => issue.path)).toEqual([
        'Organization.identifier[1]',
        'Organization.identifier[2]',
      ]);
    });

    it('uses child fixed values to identify matching sliced array instances', async () => {
      const validator = new ConstraintValidator();
      const resource = {
        resourceType: 'Organization',
        identifier: [
          {
            system: 'https://www.test.com/fhir/resource/identifier/organization',
            value: 'Organization-Description-SpecialChar',
          },
          {
            system: 'http://hl7.org/fhir/sid/us-npi',
            value: 'Organization-NPI-00023',
          },
          {
            system: 'urn:oid:2.16.840.1.113883.4.7',
            value: 'Organization-CLIA-00023',
          },
        ],
      };

      const elements: ElementDefinition[] = [
        {
          id: 'Organization.identifier:NPI',
          path: 'Organization.identifier',
          sliceName: 'NPI',
          constraint: [{
            key: 'us-core-16',
            severity: 'error',
            human: 'NPI must be 10 digits',
            expression: "value.matches('^[0-9]{10}$')",
          }],
        },
        {
          id: 'Organization.identifier:NPI.system',
          path: 'Organization.identifier.system',
          fixedUri: 'http://hl7.org/fhir/sid/us-npi',
        },
        {
          id: 'Organization.identifier:CLIA',
          path: 'Organization.identifier',
          sliceName: 'CLIA',
          constraint: [{
            key: 'us-core-18',
            severity: 'error',
            human: 'CLIA number must be 10 digits with a letter "D" in third position',
            expression: "value.matches('^[0-9]{2}D[0-9]{7}$')",
          }],
        },
        {
          id: 'Organization.identifier:CLIA.system',
          path: 'Organization.identifier.system',
          fixedUri: 'urn:oid:2.16.840.1.113883.4.7',
        },
      ];

      const issues = await validator.validate(resource, elements, 'test-profile');

      expect(issues.map(issue => issue.ruleId)).toEqual(['us-core-16', 'us-core-18']);
      expect(issues.map(issue => issue.path)).toEqual([
        'Organization.identifier[1]',
        'Organization.identifier[2]',
      ]);
    });

    it('does not apply child constraints from a non-matching parent identifier slice', async () => {
      const validator = new ConstraintValidator();
      const resource = {
        resourceType: 'Patient',
        identifier: [
          {
            type: {
              coding: [{
                system: 'http://fhir.de/CodeSystem/identifier-type-de-basis',
                code: 'GKV',
              }],
            },
            system: 'http://fhir.de/sid/gkv/kvid-10',
            value: 'X234567890',
          },
        ],
      };

      const elements: ElementDefinition[] = [
        {
          id: 'Patient.identifier:versichertennummer_kvk',
          path: 'Patient.identifier',
          sliceName: 'versichertennummer_kvk',
        },
        {
          id: 'Patient.identifier:versichertennummer_kvk.system',
          path: 'Patient.identifier.system',
          fixedUri: 'http://fhir.de/sid/gkv/kvk-versichertennummer',
        },
        {
          id: 'Patient.identifier:versichertennummer_kvk.value',
          path: 'Patient.identifier.value',
          constraint: [{
            key: 'kvk-1',
            severity: 'error',
            human: 'KVK must be numeric',
            expression: "matches('^[0-9]{6,12}$')",
          }],
        },
      ];

      const issues = await validator.validate(resource, elements, 'test-profile');

      expect(issues.map(issue => issue.ruleId)).not.toContain('kvk-1');
    });

    it('requires matching ancestor slices before applying nested slice constraints', async () => {
      const validator = new ConstraintValidator();
      const resource = {
        resourceType: 'Patient',
        address: [{
          type: 'both',
          extension: [{
            url: 'http://example.org/fhir/StructureDefinition/stadtteil',
            valueString: 'Charlottenburg',
          }],
        }],
      };

      const elements: ElementDefinition[] = [
        {
          id: 'Patient.address:Postfach',
          path: 'Patient.address',
          sliceName: 'Postfach',
        },
        {
          id: 'Patient.address:Postfach.type',
          path: 'Patient.address.type',
          patternCode: 'postal',
        },
        {
          id: 'Patient.address:Postfach.extension:Stadtteil',
          path: 'Patient.address.extension',
          sliceName: 'Stadtteil',
          constraint: [{
            key: 'postfach-stadtteil-closed',
            severity: 'error',
            human: 'District extension is not allowed on post box addresses',
            expression: 'url.empty()',
          }],
        },
        {
          id: 'Patient.address:Postfach.extension:Stadtteil.url',
          path: 'Patient.address.extension.url',
          fixedUri: 'http://example.org/fhir/StructureDefinition/stadtteil',
        },
      ];

      const issues = await validator.validate(resource, elements, 'test-profile');

      expect(issues.map(issue => issue.ruleId)).not.toContain('postfach-stadtteil-closed');
    });
  });
});
