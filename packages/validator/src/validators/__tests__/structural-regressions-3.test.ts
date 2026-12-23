import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isResolvedPrimitiveSidecarValue } from '../../core/fhir-primitive-sidecar';
import { mapToHl7IssueType } from '../../core/operation-outcome-issue-mapping';
import type { StructureDefinitionLoader } from '../../core/structure-definition-loader.js';
import type { ElementDefinition, StructureDefinition } from '../../core/structure-definition-types.js';
import { withPinnedCanonicalSource } from '../../package/canonical-pin-context.js';
import { CanonicalResourceInvariantValidator, validateCanonicalResourceMetadata } from '../canonical-resource-invariant-validator';
import { extractChoiceSlots, validateChoiceTypeProperties } from '../choice-type-property-validator';
import { checkExtensionExt1, ComplexTypeValidator } from '../complex-type-validator';
import { ConstraintValidator } from '../constraint-validator.js';
import { isCalendarDate, profileBusinessDate, ProfileDatePolicyValidator, type ProfileDatePolicy } from '../fhirpath-sandbox.js';
import { InvariantRegistry } from '../invariant-registry';
import { MustSupportValidator } from '../must-support-validator';
import { validateDateYearPlausibility } from '../primitive-string-format-validator';
import { createProfileBindingSelector } from '../profile-binding-selection.js';
import { SDFHIRPathExecutor } from '../sd-fhirpath-executor.js';
import { ElementContextResolver } from '../sd-meta-rules';
import { narrowChoiceTypeForConcreteSegment } from '../slicing-validator';
import { validateSdDifferentialElementOrder } from '../structure-definition-element-path-rules';
import { validateSdSlicingRules } from '../structure-definition-slicing-rules';
import { StructureDefinitionValidator } from '../structure-definition-validator';
import { TypeValidator } from '../type-validator';
import { findResourceInPackages, fixedPackageFileLookup } from '../valueset-package-search.js';

describe("canonical-resource-invariant-validator", () => {
  describe('CanonicalResourceInvariantValidator', () => {
    const validator = new CanonicalResourceInvariantValidator();

    it('reports invalid canonical resource names', () => {
      expect(validator.validate({
        resourceType: 'ValueSet',
        name: 'invalid-name',
      })).toContainEqual(expect.objectContaining({
        code: 'canonical-resource-invariant-vsd-0',
        severity: 'warning',
      }));
    });

    it('does not require the optional name field', () => {
      expect(validator.validate({ resourceType: 'CodeSystem' })).toEqual([]);
      expect(validator.validate({ resourceType: 'ValueSet' })).toEqual([]);
    });

    it('enforces at least two components on composite SearchParameters', () => {
      expect(validator.validate({
        resourceType: 'SearchParameter',
        type: 'composite',
        component: [{}],
      })).toContainEqual(expect.objectContaining({
        code: 'business-rule-sp-composite',
        severity: 'error',
      }));
    });

    it('ignores malformed non-resource values safely', () => {
      expect(validator.validate(null)).toEqual([]);
      expect(validator.validate({ resourceType: 42, name: {} })).toEqual([]);
    });
  });

  describe('constraint key reuse', () => {
    it('reports a key redefined with a different expression', () => {
      const validator = new CanonicalResourceInvariantValidator();
      const issues = validator.validate({
        resourceType: 'StructureDefinition',
        name: 'Example',
        differential: {
          element: [
            { path: 'Patient.name', constraint: [{ key: 'e-1', expression: 'a.exists()' }] },
            { path: 'Patient.address', constraint: [{ key: 'e-1', expression: 'b.exists()' }] },
          ],
        },
      });
      const reuse = issues.filter((issue) => issue.code === 'canonical-resource-constraint-key-reused');
      expect(reuse).toHaveLength(1);
      expect(reuse[0].message).toContain("'e-1'");
    });

    it('allows a key restated with the same expression', () => {
      // Restating an inherited invariant verbatim is how a profile carries it
      // forward, and is not a redefinition.
      const validator = new CanonicalResourceInvariantValidator();
      const issues = validator.validate({
        resourceType: 'StructureDefinition',
        name: 'Example',
        differential: {
          element: [
            { path: 'Patient.name', constraint: [{ key: 'e-1', expression: 'a.exists()' }] },
            { path: 'Patient.address', constraint: [{ key: 'e-1', expression: 'a.exists()' }] },
          ],
        },
      });
      expect(issues.filter((i) => i.code === 'canonical-resource-constraint-key-reused')).toHaveLength(0);
    });
  });
});

describe("canonical-resource-metadata-rules", () => {
  const WG = 'http://hl7.org/fhir/StructureDefinition/structuredefinition-wg';
  const STANDARDS_STATUS = 'http://hl7.org/fhir/StructureDefinition/structuredefinition-standards-status';

  const findings = (resource: Record<string, unknown>) => validateCanonicalResourceMetadata(resource)
    .map(issue => [issue.code, issue.severity]);

  function hl7Resource(resourceType: string, wg: string | string[], fields: Record<string, unknown> = {}) {
    return {
      resourceType,
      url: `http://hl7.org/fhir/${resourceType}/example`,
      extension: [wg].flat().map(valueCode => ({ url: WG, valueCode })),
      contact: [{ telecom: [{ system: 'url', value: 'http://www.hl7.org/Special/committees/fiwg' }] }],
      ...fields,
    };
  }

  describe('canonical resource metadata rules', () => {
    it('accepts official HL7 publisher and committee URL variants for the nominated WG', () => {
      expect(findings({
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/Account',
        extension: [{ url: WG, valueCode: 'pa' }],
        publisher: 'Health Level Seven International (Patient Administration)',
        contact: [{ telecom: [{ system: 'url', value: 'http://www.hl7.org/Special/committees/pafm/index.cfm' }] }],
      })).toEqual([]);
    });

    it('checks publisher and contact against the nominated WG', () => {
      expect(findings({
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/Account',
        extension: [{ url: WG, valueCode: 'pa' }],
        publisher: 'Example Publisher',
        contact: [{ telecom: [{ system: 'url', value: 'http://example.org/wg' }] }],
      })).toEqual([['business-rule-wg-publisher', 'warning'], ['business-rule-wg-contact', 'warning']]);
    });

    // spark-r4 ValueSet/questionnaire-enable-operator: every canonical resource, not only profiles.
    it('checks a ValueSet published under http://hl7.org/fhir/', () => {
      expect(findings(hl7Resource('ValueSet', 'fhir', { publisher: 'HL7 (FHIR Project)' })))
        .toEqual([['business-rule-wg-publisher', 'warning']]);
    });

    it('leaves resources outside http://hl7.org/fhir/ alone', () => {
      expect(findings({
        resourceType: 'ValueSet',
        url: 'http://terminology.hl7.org/ValueSet/v2-0092',
        extension: [{ url: WG, valueCode: 'pa' }],
        publisher: 'HL7, Inc',
      })).toEqual([]);
    });

    it('knows each work group by the reference validator\'s names', () => {
      expect(findings(hl7Resource('CodeSystem', 'cgp', {
        publisher: 'HL7 International / Cross-Group Projects',
        contact: [{ telecom: [{ system: 'url', value: 'http://www.hl7.org/Special/committees/cgp' }] }],
      }))).toEqual([]);
      expect(findings(hl7Resource('CodeSystem', 'vocab', {
        publisher: 'HL7 International / Vocabulary',
        contact: [{ telecom: [{ system: 'url', value: 'http://www.hl7.org/Special/committees/Vocab' }] }],
      }))).toEqual([]);
    });

    it('fails a publisher that names the wrong HL7 group, an unknown group and several groups', () => {
      expect(findings(hl7Resource('ValueSet', 'fhir', { publisher: 'HL7 International / Patient Care' })))
        .toEqual([['business-rule-wg-publisher', 'error']]);
      expect(findings(hl7Resource('ValueSet', 'nope', { publisher: 'HL7' })))
        .toEqual([['business-rule-wg-unknown', 'error']]);
      expect(findings(hl7Resource('ValueSet', ['fhir', 'oo'], { publisher: 'HL7 International / FHIR Infrastructure' })))
        .toEqual([['business-rule-wg-multiple', 'error']]);
      expect(findings(hl7Resource('ValueSet', 'fhir')))
        .toEqual([['business-rule-wg-publisher-missing', 'warning']]);
    });

    it('holds the status to the standards status and the version free of #', () => {
      const withStatus = (standardsStatus: string, status: string) => findings({
        resourceType: 'SearchParameter',
        extension: [{ url: STANDARDS_STATUS, valueCode: standardsStatus }],
        status,
      });
      expect(withStatus('informative', 'retired')).toEqual([]);
      expect(withStatus('withdrawn', 'active')).toEqual([['business-rule-sd-status-consistency', 'warning']]);
      expect(withStatus('normative', 'draft')).toEqual([['business-rule-sd-status-consistency', 'warning']]);
      expect(findings({ resourceType: 'Library', version: '1.0#2' })).toEqual([['business-rule-version-hash', 'warning']]);
    });

    it('ignores resources that are not canonical', () => {
      expect(findings({ resourceType: 'Patient', url: 'http://hl7.org/fhir/Patient/x', extension: [{ url: WG, valueCode: 'x' }] }))
        .toEqual([]);
    });
  });
});

describe("choice-lookalike-context", () => {
  // R6 exs-14 as published. `instanceReference` looks like `instance[x]` typed Reference, but is an element of its own.
  const exs14: ElementDefinition[] = [{
    path: 'ExampleScenario.instance.containedInstance', type: [{ code: 'BackboneElement' }], constraint: [{
      key: 'exs-14', severity: 'error', human: 'InstanceReference must be a key of an instance defined in the ExampleScenario',
      expression: '%resource.instance.where(key=%context.instanceReference).exists()',
    }],
  }];
  const scenario = (instanceReference: string) => ({
    resourceType: 'ExampleScenario',
    instance: [
      { key: 'req1', structureType: { code: 'ServiceRequest' } },
      { key: 'bundle', structureType: { code: 'Bundle' }, containedInstance: [{ instanceReference }] },
    ],
  });

  describe('constraint context for a property that only looks like a choice', () => {
    it('evaluates exs-14 on the contained instance itself', async () => {
      const validator = new ConstraintValidator();
      const url = 'http://hl7.org/fhir/StructureDefinition/ExampleScenario';
      expect(await validator.validate(scenario('req1'), exs14, url, { fhirVersion: 'R6' })).toEqual([]);
      const issues = await validator.validate(scenario('missing'), exs14, url, { fhirVersion: 'R6' });
      expect(issues.map(x => [x.ruleId, x.path])).toEqual([['exs-14', 'ExampleScenario.instance[1].containedInstance[0]']]);
    });

    it('still resolves a real choice element from the resource', async () => {
      const elements: ElementDefinition[] = [{
        path: 'Observation.component', type: [{ code: 'BackboneElement' }], constraint: [{
          key: 'test-1', severity: 'error', human: 'value or absent reason', expression: 'value.exists() or dataAbsentReason.exists()',
        }],
      }];
      const observation = { resourceType: 'Observation', component: [{ code: {}, valueQuantity: { value: 1 } }] };
      expect(await new ConstraintValidator().validate(
        observation, elements, 'http://hl7.org/fhir/StructureDefinition/Observation', { fhirVersion: 'R6' })).toEqual([]);
    });
  });
});

describe("choice-type-property-validator", () => {
  const GROUP_SD = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/Group',
    type: 'Group',
    derivation: 'specialization',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/DomainResource',
    snapshot: {
      element: [
        {
          path: 'Group.characteristic.value[x]',
          min: 1,
          max: '1',
          type: [
            { code: 'CodeableConcept' },
            { code: 'boolean' },
            { code: 'Quantity' },
            { code: 'Range' },
            { code: 'Reference' },
          ],
        },
      ],
    },
  } as any;

  describe('extractChoiceSlots', () => {
    it('finds all `X[x]` elements and their allowed type suffixes', () => {
      const slots = extractChoiceSlots(GROUP_SD);
      expect(slots).toHaveLength(1);
      expect(slots[0].baseName).toBe('value');
      expect(slots[0].parentPath).toBe('Group.characteristic');
      expect(slots[0].allowedSuffixes).toEqual([
        'CodeableConcept', 'Boolean', 'Quantity', 'Range', 'Reference',
      ]);
      expect(slots[0].min).toBe(1);
    });

    it('ignores elements without `[x]` suffix', () => {
      const sd = {
        snapshot: { element: [{ path: 'Group.code', type: [{ code: 'CodeableConcept' }] }] },
      } as any;
      expect(extractChoiceSlots(sd)).toHaveLength(0);
    });

    it('ignores elements with empty type list', () => {
      const sd = {
        snapshot: { element: [{ path: 'Group.value[x]', type: [] }] },
      } as any;
      expect(extractChoiceSlots(sd)).toHaveLength(0);
    });
  });

  describe('validateChoiceTypeProperties', () => {
    it('flags unsuffixed "value" usage where SD declares "value[x]"', () => {
      const resource = {
        resourceType: 'Group',
        type: 'person',
        membership: 'definitional',
        characteristic: [
          { code: { text: 'test' }, value: true, exclude: false },
        ],
      };
      const issues = validateChoiceTypeProperties(resource, GROUP_SD);
      const unknown = issues.find(i => i.code === 'structural-unknown-element');
      expect(unknown).toBeDefined();
      expect(unknown?.path).toBe('Group.characteristic[0].value');
      expect(issues.filter(i => i.code === 'structural-cardinality-min')).toHaveLength(0);
    });

    it('flags wrong-suffix cases (valueInteger) on base SD and emits min=1 when required', () => {
      const resource = {
        resourceType: 'Group',
        type: 'person',
        membership: 'definitional',
        characteristic: [
          { code: { text: 'test' }, valueInteger: 1, exclude: false },
        ],
      };
      const issues = validateChoiceTypeProperties(resource, GROUP_SD);
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'structural-unknown-element',
        severity: 'error',
        path: 'Group.characteristic[0].valueInteger',
      }));
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'structural-cardinality-min',
        severity: 'error',
        path: 'Group.characteristic[0].value[x]',
      }));
    });

    it('does NOT emit structural-unknown-element for wrong-suffix on a derived profile', () => {
      const derivedSd = { ...GROUP_SD, derivation: 'constraint', baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Group' };
      const resource = {
        resourceType: 'Group',
        type: 'person',
        membership: 'definitional',
        characteristic: [
          { code: { text: 'test' }, valueInteger: 1, exclude: false },
        ],
      };
      const issues = validateChoiceTypeProperties(resource, derivedSd);
      expect(issues.filter(i => i.code === 'structural-unknown-element')).toHaveLength(0);
    });

    it('accepts any valid-suffix form (valueBoolean / valueQuantity)', () => {
      const ok = {
        resourceType: 'Group',
        type: 'person',
        membership: 'definitional',
        characteristic: [
          { code: { text: 'test' }, valueBoolean: true, exclude: false },
        ],
      };
      const issues = validateChoiceTypeProperties(ok, GROUP_SD);
      expect(
        issues.filter(i => i.code === 'structural-unknown-element'),
      ).toHaveLength(0);
    });

    it('rejects multiple concrete variants of the same choice element', () => {
      const resource = {
        resourceType: 'Group',
        characteristic: [{
          valueBoolean: true,
          valueQuantity: { value: 1, unit: 'kg' },
        }],
      };

      expect(validateChoiceTypeProperties(resource, GROUP_SD)).toContainEqual(
        expect.objectContaining({
          code: 'structural-choice-type-multiple',
          path: 'Group.characteristic[0].value[x]',
          severity: 'error',
        }),
      );
    });

    it('counts a primitive value and its underscore sidecar as one choice variant', () => {
      const resource = {
        resourceType: 'Group',
        characteristic: [{
          valueBoolean: true,
          _valueBoolean: { extension: [{ url: 'http://example.test/ext', valueString: 'x' }] },
        }],
      };

      expect(validateChoiceTypeProperties(resource, GROUP_SD).filter(issue =>
        issue.code === 'structural-choice-type-multiple'
      )).toHaveLength(0);
    });

    it('does not error on structurally valid resources without the slot at all', () => {
      const ok = {
        resourceType: 'Group',
        type: 'person',
        membership: 'definitional',
        characteristic: [{ code: { text: 'test' }, exclude: false }],
      };
      const issues = validateChoiceTypeProperties(ok, GROUP_SD);
      // No value[x] variant present — the cardinality-min check is not
      // this validator's job when the user didn't even try to set one;
      // that's left to the existing cardinality validator.
      expect(issues.filter(i => i.code === 'structural-unknown-element')).toHaveLength(0);
    });

    it('handles resources with no SD gracefully', () => {
      const r = { resourceType: 'Group', characteristic: [{ value: true }] };
      expect(validateChoiceTypeProperties(r, undefined)).toEqual([]);
    });
  });
});

describe("complex-type-attachment", () => {
  describe('ComplexTypeValidator Attachment content', () => {
    const sdLoader = {
      loadProfile: vi.fn().mockResolvedValue(null),
    } as any;

    // `document` also names BackboneElements elsewhere, so only the element's
    // type tells an Attachment apart here.
    it('warns for a content-less attachment under an element name the walker cannot trust', async () => {
      const validator = new ComplexTypeValidator(sdLoader);

      const issues = await validator.validateComplexTypeSubElements(
        {
          extension: [{
            url: 'http://hl7.org/fhir/StructureDefinition/cqf-strengthOfRecommendation',
            valueCodeableConcept: { text: 'Strong' },
          }],
        },
        {
          id: 'RelatedArtifact.document',
          path: 'RelatedArtifact.document',
          type: [{ code: 'Attachment' }],
        },
        'PlanDefinition.action[0].documentation[0].document',
        'http://hl7.org/fhir/StructureDefinition/PlanDefinition',
      );

      expect(issues).toEqual([
        expect.objectContaining({
          code: 'attachment-no-content',
          severity: 'warning',
          path: 'PlanDefinition.action[0].documentation[0].document',
        }),
      ]);
    });

    it('accepts an attachment that describes its content', async () => {
      const validator = new ComplexTypeValidator(sdLoader);

      const issues = await validator.validateComplexTypeSubElements(
        { contentType: 'application/pdf', title: 'Guideline' },
        {
          id: 'RelatedArtifact.document',
          path: 'RelatedArtifact.document',
          type: [{ code: 'Attachment' }],
        },
        'PlanDefinition.relatedArtifact[0].document',
        'http://hl7.org/fhir/StructureDefinition/PlanDefinition',
      );

      expect(issues.some(issue => issue.code === 'attachment-no-content')).toBe(false);
    });
  });
});

describe("complex-type-choice-narrowing", () => {
  /**
   * A concrete choice property (`valueQuantity`) already names its datatype.
   * Before narrowing, the deep walk key-matched the value against every
   * value[x] candidate; genomics-reporting Parameters with `{value: 2}` were
   * walked with the uuid primitive's `value` element (System.String + regex),
   * producing structural-primitive-type-mismatch on a valid decimal.
   */

  const quantitySd = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/Quantity',
    name: 'Quantity',
    status: 'active',
    kind: 'complex-type',
    abstract: false,
    type: 'Quantity',
    snapshot: {
      element: [
        { path: 'Quantity' },
        { path: 'Quantity.value', min: 0, max: '1', type: [{ code: 'decimal' }] },
        { path: 'Quantity.unit', min: 0, max: '1', type: [{ code: 'string' }] },
        { path: 'Quantity.system', min: 0, max: '1', type: [{ code: 'uri' }] },
        { path: 'Quantity.code', min: 0, max: '1', type: [{ code: 'code' }] },
      ],
    },
  };

  const uuidSd = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/uuid',
    name: 'uuid',
    status: 'active',
    kind: 'primitive-type',
    abstract: false,
    type: 'uuid',
    snapshot: {
      element: [
        { path: 'uuid' },
        {
          path: 'uuid.value',
          min: 0,
          max: '1',
          type: [{
            extension: [{
              url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-fhir-type',
              valueUrl: 'string',
            }],
            code: 'http://hl7.org/fhirpath/System.String',
          }],
        },
      ],
    },
  };

  function createValidator(): ComplexTypeValidator {
    const sdLoader = {
      loadProfile: vi.fn().mockImplementation(async (url: string) => {
        if (url.endsWith('/Quantity')) return quantitySd;
        if (url.endsWith('/uuid')) return uuidSd;
        return null;
      }),
    } as never;
    return new ComplexTypeValidator(sdLoader, new TypeValidator());
  }

  const parametersValueElementDef = {
    id: 'Parameters.parameter.value[x]',
    path: 'Parameters.parameter.value[x]',
    type: [{ code: 'uuid' }, { code: 'Quantity' }],
  };

  describe('choice-type narrowing for concrete value[x] properties', () => {
    it('accepts an integer-valued Quantity.value under a concrete valueQuantity path', async () => {
      const issues = await createValidator().validateComplexTypeSubElements(
        { value: 2 },
        parametersValueElementDef,
        'Parameters.parameter[0].part[1].valueQuantity',
        '',
        undefined,
        'R4',
      );

      expect(issues).toEqual([]);
    });

    it('narrows a multi-type choice to the type named by the concrete segment', () => {
      const narrowed = narrowChoiceTypeForConcreteSegment(
        parametersValueElementDef,
        'value[x]',
        'valueQuantity',
      );

      expect(narrowed.type).toEqual([{ code: 'Quantity' }]);
    });

    it('keeps the full type list when the concrete segment matches no candidate', () => {
      const narrowed = narrowChoiceTypeForConcreteSegment(
        parametersValueElementDef,
        'value[x]',
        'valueCodeableConcept',
      );

      expect(narrowed.type).toEqual(parametersValueElementDef.type);
    });
  });
});

describe("complex-type-invariants", () => {
  describe('complex type invariants', () => {
    it('counts primitive sidecar-only extension values for ext-1', () => {
      const issue = checkExtensionExt1(
        {
          url: 'http://hl7.org/fhir/StructureDefinition/codesystem-concept-comments',
          _valueString: {
            extension: [{
              url: 'http://hl7.org/fhir/StructureDefinition/translation',
              extension: [
                { url: 'lang', valueString: 'nl' },
                { url: 'content', valueString: 'Niet aanwezig' },
              ],
            }],
          },
        },
        'CodeSystem.concept[0].extension[0]',
      );

      expect(issue).toBeNull();
    });

    it('still reports extensions with neither nested extensions nor value[x]', () => {
      const issue = checkExtensionExt1(
        {
          url: 'http://example.org/fhir/StructureDefinition/empty-extension',
        },
        'Patient.extension[0]',
      );

      expect(issue).toEqual(expect.objectContaining({
        code: 'profile-constraint-violation',
        ruleId: undefined,
        path: 'Patient.extension[0]',
      }));
      expect(issue?.details).toEqual(expect.objectContaining({
        constraintKey: 'ext-1',
        hasNestedExtension: false,
        hasValueX: false,
      }));
    });
  });
});

describe("complex-type-repeating-component", () => {
  /**
   * Repeating inline components (0..* Element/BackboneElement inside a complex
   * datatype, e.g. Dosage.doseAndRate) blocked the descendant walk: the flat
   * path resolver bailed at the array, so primitives underneath were never
   * type-validated in any FHIR version. These tests pin the R5 Dosage shape
   * that exposed the gap (mutation testing, decimal_extreme class).
   */

  const dosageSd = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/Dosage',
    name: 'Dosage',
    status: 'active',
    kind: 'complex-type',
    abstract: false,
    type: 'Dosage',
    snapshot: {
      element: [
        { path: 'Dosage' },
        { path: 'Dosage.text', min: 0, max: '1', type: [{ code: 'string' }] },
        { path: 'Dosage.doseAndRate', min: 0, max: '*', type: [{ code: 'Element' }] },
        { path: 'Dosage.doseAndRate.type', min: 0, max: '1', type: [{ code: 'CodeableConcept' }] },
        { path: 'Dosage.doseAndRate.dose[x]', min: 0, max: '1', type: [{ code: 'Range' }, { code: 'Quantity' }] },
        { path: 'Dosage.doseAndRate.rate[x]', min: 0, max: '1', type: [{ code: 'Ratio' }, { code: 'Range' }, { code: 'Quantity' }] },
      ],
    },
  };

  const quantitySd = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/Quantity',
    name: 'Quantity',
    status: 'active',
    kind: 'complex-type',
    abstract: false,
    type: 'Quantity',
    snapshot: {
      element: [
        { path: 'Quantity' },
        { path: 'Quantity.value', min: 0, max: '1', type: [{ code: 'decimal' }] },
        { path: 'Quantity.unit', min: 0, max: '1', type: [{ code: 'string' }] },
        { path: 'Quantity.system', min: 0, max: '1', type: [{ code: 'uri' }] },
        { path: 'Quantity.code', min: 0, max: '1', type: [{ code: 'code' }] },
      ],
    },
  };

  function createValidator(): ComplexTypeValidator {
    const sdLoader = {
      loadProfile: vi.fn().mockImplementation(async (url: string) => {
        if (url.endsWith('/Dosage')) return dosageSd;
        if (url.endsWith('/Quantity')) return quantitySd;
        return null;
      }),
    } as never;
    return new ComplexTypeValidator(sdLoader, new TypeValidator());
  }

  const dosageElementDef = {
    id: 'MedicationRequest.dosageInstruction',
    path: 'MedicationRequest.dosageInstruction',
    type: [{ code: 'Dosage' }],
  };

  function buildDosage(doseQuantity: Record<string, unknown>): Record<string, unknown> {
    return {
      text: '1 tablet every 6 hours as needed',
      doseAndRate: [{ doseQuantity }],
    };
  }

  describe('complex-type walk through repeating inline components (R5 Dosage)', () => {
    it('reaches doseQuantity.value and flags an out-of-range decimal', async () => {
      const issues = await createValidator().validateComplexTypeSubElements(
        buildDosage({ value: 1e300, unit: 'tablet', code: 'TAB' }),
        dosageElementDef,
        'MedicationRequest.dosageInstruction[0]',
        '',
        undefined,
        'R5',
      );

      const rangeIssue = issues.find(issue => issue.code === 'decimal-value-out-of-range');
      expect(rangeIssue).toBeDefined();
      expect(rangeIssue?.severity).toBe('warning');
      expect(rangeIssue?.path).toBe(
        'MedicationRequest.dosageInstruction[0].doseAndRate[0].doseQuantity.value',
      );
    });

    it('still type-validates the doseQuantity code path', async () => {
      const issues = await createValidator().validateComplexTypeSubElements(
        buildDosage({ value: 1, unit: 'tablet', code: 42 }),
        dosageElementDef,
        'MedicationRequest.dosageInstruction[0]',
        '',
        undefined,
        'R5',
      );

      const codeIssue = issues.find(issue =>
        issue.path === 'MedicationRequest.dosageInstruction[0].doseAndRate[0].doseQuantity.code');
      expect(codeIssue).toBeDefined();
      expect(codeIssue?.code).toBe('structural-primitive-type-mismatch');
    });

    it('reports no issues for a clean doseAndRate', async () => {
      const issues = await createValidator().validateComplexTypeSubElements(
        buildDosage({
          value: 1,
          unit: 'tablet',
          system: 'http://terminology.hl7.org/CodeSystem/v3-orderableDrugForm',
          code: 'TAB',
        }),
        dosageElementDef,
        'MedicationRequest.dosageInstruction[0]',
        '',
        undefined,
        'R5',
      );

      expect(issues).toEqual([]);
    });
  });
});

describe("date-year-plausibility", () => {
  const MAX_PLAUSIBLE_YEAR = 2106;

  describe('validateDateYearPlausibility', () => {
    afterEach(() => vi.useRealTimers());
    it('warns for a dateTime far in the future (year 2140, seen in lforms R5 data)', () => {
      const issue = validateDateYearPlausibility(
        '2140-03-26T13:57:27.779Z',
        'dateTime',
        'Observation.effectiveDateTime',
      );

      expect(issue).toEqual(expect.objectContaining({
        code: 'date-year-implausible',
        severity: 'warning',
        message:
          'The year 2140 is outside the range of reasonable years '
          + '(1800-2106) - check for data entry error',
      }));
      // The finding must not carry the date itself: message and details are
      // persisted, and a full date (a birthDate above all) is identifying.
      expect(issue?.message).not.toContain('2140-03-26');
      expect(JSON.stringify(issue?.details ?? {})).not.toContain('2140-03-26');
    });

    it('accepts a contemporary date (2020-01-01)', () => {
      expect(validateDateYearPlausibility('2020-01-01', 'date', 'Patient.birthDate')).toBeNull();
    });

    it('accepts 1800, the inclusive minimum plausible year (boundary)', () => {
      expect(validateDateYearPlausibility('1800-01-01', 'date', 'Patient.birthDate')).toBeNull();
    });

    it('warns for 1799, one year below the 1800 minimum (boundary)', () => {
      expect(validateDateYearPlausibility('1799-12-31', 'date', 'Patient.birthDate'))
        .toEqual(expect.objectContaining({ code: 'date-year-implausible', severity: 'warning' }));
    });

    it('accepts 2106, the inclusive maximum plausible year', () => {
      expect(validateDateYearPlausibility(String(MAX_PLAUSIBLE_YEAR), 'dateTime', 'Observation.effectiveDateTime'))
        .toBeNull();
    });

    it('warns for 2107, one year above the maximum', () => {
      expect(validateDateYearPlausibility(String(MAX_PLAUSIBLE_YEAR + 1), 'instant', 'Observation.issued'))
        .toEqual(expect.objectContaining({ code: 'date-year-implausible', severity: 'warning' }));
    });

    it('preserves the recorded ruleset bounds across calendar years', () => {
      vi.useFakeTimers();
      for (const year of [2026, 2027, 2030]) {
        vi.setSystemTime(new Date(`${year}-01-01T00:00:00Z`));
        expect(validateDateYearPlausibility('2107', 'date', 'Patient.birthDate'))
          .toMatchObject({ code: 'date-year-implausible', details: { maxPlausibleYear: 2106 } });
      }
    });

    it('ignores non-date primitive types', () => {
      expect(validateDateYearPlausibility('2140', 'string', 'Patient.name[0].text')).toBeNull();
    });
  });

  describe('TypeValidator date year plausibility integration', () => {
    it('emits only the plausibility warning for a well-formed but implausible dateTime', async () => {
      const validator = new TypeValidator();

      const issues = await validator.validate(
        '2140-03-26T13:57:27.779Z',
        [{ code: 'dateTime' }],
        'Observation.effectiveDateTime',
      );

      expect(issues).toHaveLength(1);
      expect(issues[0]).toEqual(expect.objectContaining({
        code: 'date-year-implausible',
        severity: 'warning',
        path: 'Observation.effectiveDateTime',
      }));
    });

    it('emits no issues for a plausible dateTime', async () => {
      const validator = new TypeValidator();

      const issues = await validator.validate(
        '2020-01-01T12:00:00Z',
        [{ code: 'dateTime' }],
        'Observation.effectiveDateTime',
      );

      expect(issues).toHaveLength(0);
    });

    it('emits an implausible-year warning for instants too', async () => {
      const validator = new TypeValidator();

      const issues = await validator.validate(
        '2140-03-26T13:57:27.779Z',
        [{ code: 'instant' }],
        'Observation.issued',
      );

      expect(issues.map(issue => issue.code)).toEqual(['date-year-implausible']);
    });

    it('keeps format errors exclusive: a malformed implausible date gets no plausibility warning', async () => {
      const validator = new TypeValidator();

      const issues = await validator.validate(
        '2140-02-31',
        [{ code: 'date' }],
        'Patient.birthDate',
      );

      expect(issues.map(issue => issue.code)).toEqual(['structural-invalid-format']);
    });
  });
});

describe("element-context-resolver", () => {
  describe('ElementContextResolver', () => {
    const elementContextResolver = new ElementContextResolver();

    it('does not mistake valueSet for a concrete value[x] property', () => {
      const resource = {
        resourceType: 'Observation',
        valueSet: 'http://example.org/ValueSet/not-a-choice',
        valueString: 'actual choice',
      };

      expect(elementContextResolver.getValuesAtPath(
        resource,
        'Observation.value[x]',
        'Observation',
      )).toEqual(['actual choice']);
    });

    it('does not match lowercase suffixes as choice types', () => {
      const resource = {
        resourceType: 'Observation',
        valuefoo: 'not a FHIR choice',
      };

      expect(elementContextResolver.elementExists(
        resource,
        'Observation.value[x]',
        'Observation',
      )).toBe(false);
    });

    it('resolves meaningful primitive choice sidecars consistently', () => {
      const resource = {
        resourceType: 'Observation',
        _valueString: {
          extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason' }],
        },
      };

      const contexts = elementContextResolver.resolveContexts(
        resource,
        'Observation.value[x]',
        'Observation',
      );

      expect(contexts).toHaveLength(1);
      expect(contexts[0].fullPath).toBe('Observation.valueString');
      expect(isResolvedPrimitiveSidecarValue(contexts[0].value)).toBe(true);
    });

    it('returns no context for malformed scalar parents', () => {
      expect(elementContextResolver.resolveContexts(
        42,
        'Observation.value[x]',
        'Observation',
      )).toEqual([]);
    });
  });
});

describe("invariant-registry", () => {
  describe('InvariantRegistry', () => {
    it('marks AllergyIntolerance ait-1/ait-2 as specialised to avoid duplicate generic FHIRPath output', () => {
      expect(InvariantRegistry.isSpecialised('ait-1')).toBe(true);
      expect(InvariantRegistry.getHandlerFile('ait-1')).toBe('resource-specific-constraints-validator.ts');
      expect(InvariantRegistry.isSpecialised('ait-2')).toBe(true);
      expect(InvariantRegistry.getHandlerFile('ait-2')).toBe('resource-specific-constraints-validator.ts');
    });

    it('marks Composition cmp-1/cmp-2 as specialised to avoid duplicate generic FHIRPath output', () => {
      expect(InvariantRegistry.isSpecialised('cmp-1')).toBe(true);
      expect(InvariantRegistry.getHandlerFile('cmp-1')).toBe('resource-specific-constraints-validator.ts');
      expect(InvariantRegistry.isSpecialised('cmp-2')).toBe(true);
      expect(InvariantRegistry.getHandlerFile('cmp-2')).toBe('resource-specific-constraints-validator.ts');
    });

    it('routes CodeSystem and ValueSet name invariants through their presence-aware validator', () => {
      expect(InvariantRegistry.getHandlerFile('csd-0'))
        .toBe('canonical-resource-invariant-validator.ts');
      expect(InvariantRegistry.getHandlerFile('vsd-0'))
        .toBe('canonical-resource-invariant-validator.ts');
    });

    it('marks Questionnaire que-0 as specialised to avoid duplicate generic FHIRPath output', () => {
      expect(InvariantRegistry.isSpecialised('que-0')).toBe(true);
      expect(InvariantRegistry.getHandlerFile('que-0')).toBe('questionnaire-validator.ts');
    });
  });
});

describe("must-support-validator", () => {
  describe('MustSupportValidator', () => {
    const validator = new MustSupportValidator();

    it('skips deep mustSupport children when their optional parent is absent', () => {
      const resource = {
        resourceType: 'ValueSet',
        compose: {
          include: [{
            system: 'http://loinc.org',
            concept: [{ code: 'LA2-8', display: 'Male' }],
          }],
        },
      };

      const issues = validator.validateMustSupportElement(
        'ValueSet.compose.include.filter.op',
        'http://hl7.org/fhir/us/sdc/StructureDefinition/sdc-valueset',
        resource,
      );

      expect(issues).toHaveLength(0);
    });

    it('skips optional mustSupport on conformance resources', () => {
      const resource = {
        resourceType: 'ValueSet',
        compose: {
          include: [{ system: 'http://loinc.org' }],
        },
      };

      const issues = validator.validateMustSupportElement(
        'ValueSet.date',
        'http://hl7.org/fhir/us/sdc/StructureDefinition/sdc-valueset',
        resource,
      );

      expect(issues).toHaveLength(0);
    });

    it('still reports direct mustSupport elements on data resources when their parent exists', () => {
      const resource = {
        resourceType: 'Patient',
      };

      const issues = validator.validateMustSupportElement(
        'Patient.identifier',
        'http://example.org/StructureDefinition/patient',
        resource,
      );

      expect(issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'profile-mustsupport-missing', path: 'Patient.identifier' }),
      ]));
    });

    it('does not treat empty malformed arrays as encounter reason context', () => {
      const issues = validator.validateMustSupportElement(
        'Encounter.reasonCode',
        'http://example.org/StructureDefinition/encounter',
        {
          resourceType: 'Encounter',
          type: [null, {}],
          diagnosis: [],
        },
      );

      expect(issues).toEqual([
        expect.objectContaining({
          code: 'profile-mustsupport-missing',
          path: 'Encounter.reasonCode',
        }),
      ]);
    });

    it('handles malformed component entries without throwing', () => {
      const issues = validator.validateMustSupportElement(
        'Observation.component.value[x]',
        'http://example.org/StructureDefinition/observation',
        {
          resourceType: 'Observation',
          component: [null, 42, {}],
        },
      );

      expect(issues).toEqual([
        expect.objectContaining({
          code: 'profile-mustsupport-missing',
          path: 'Observation.component.value[x]',
        }),
      ]);
    });

    it('reports malformed resources without throwing', () => {
      const issues = validator.validateMustSupportElement(
        'Patient.identifier',
        'http://example.org/StructureDefinition/patient',
        null,
      );

      expect(issues).toEqual([
        expect.objectContaining({
          code: 'profile-mustsupport-missing',
          path: 'Patient.identifier',
        }),
      ]);
    });
  });
});

describe("primitive-sidecar-constraint-context", () => {
  const dar = 'http://hl7.org/fhir/StructureDefinition/data-absent-reason';
  const sidecar = { extension: [{ url: dar, valueCode: 'masked' }] };
  const matches = "matches('^[A-Z][0-9]{9}$')";

  async function run(implementation: 'general' | 'SD', identifiers: Record<string, unknown>[], expression = matches) {
    const profile: StructureDefinition = { resourceType: 'StructureDefinition',
      url: 'https://records.test/Profile/primitive-context', name: 'PrimitiveContext',
      status: 'active', kind: 'resource', abstract: false, type: 'Patient',
      snapshot: { element: [{ id: 'Patient', path: 'Patient' },
        { id: 'Patient.identifier', path: 'Patient.identifier', type: [{ code: 'Identifier' }] },
        { id: 'Patient.identifier.value', path: 'Patient.identifier.value', type: [{ code: 'string' }],
          constraint: [{ key: 'primitive-rule', severity: 'warning', human: 'KVID format', expression }] } ] } };
    const resource = { resourceType: 'Patient', identifier: identifiers };
    return implementation === 'general'
      ? new ConstraintValidator().validate(resource, profile.snapshot!.element, profile.url!)
      : new SDFHIRPathExecutor().execute({ resource, resourceType: 'Patient', structureDef: profile });
  }

  const failedAt = (index: number) => [expect.objectContaining({ severity: 'warning',
    ruleId: 'primitive-rule', path: `Patient.identifier[${index}].value` })];

  describe.each(['general', 'SD'] as const)('%s primitive sidecar context', implementation => {
    it('preserves positive and negative string verdicts', async () => {
      await expect(run(implementation, [{ value: 'A123456789' }])).resolves.toEqual([]);
      expect(await run(implementation, [{ value: 'incorrect' }])).toEqual(failedAt(0));
    });

    it('publishes a definite constraint warning for a DAR-only string', async () => {
      const issues = await run(implementation, [{ _value: sidecar }]);
      expect(issues).toEqual(failedAt(0));
      expect(issues[0].details?.validationComplete).not.toBe(false);
      expect(issues[0].code).not.toBe('profile-constraint-evaluation-error');
    });

    it('retains hasValue, extension access and context/resource variables', async () => {
      const expression = `hasValue().not() and extension('${dar}').valueCode = 'masked'`
        + ` and %context.extension[0].url = '${dar}'`
        + " and %resource.resourceType = 'Patient' and %rootResource.resourceType = 'Patient'";
      await expect(run(implementation, [{ _value: sidecar }], expression)).resolves.toEqual([]);
    });

    it('actually evaluates a false DAR extension condition', async () => {
      expect(await run(implementation, [{ _value: sidecar }], `extension('${dar}').valueCode = 'unknown'`))
        .toEqual(failedAt(0));
    });

    it('keeps a DAR extension accessible in an OR with missing-value matches', async () => {
      await expect(run(implementation, [{ _value: sidecar }], `${matches} or extension('${dar}').valueCode = 'masked'`))
        .resolves.toEqual([]);
    });

    it('keeps each repeating identifier at its concrete path', async () => {
      const issues = await run(implementation, [{ value: 'A123456789' }, { _value: sidecar }]);
      expect(issues).toEqual(failedAt(1));
      expect(issues[0].details?.validationComplete).not.toBe(false);
    });

    it('evaluates an explicitly null primitive through its sidecar', async () => {
      expect(await run(implementation, [{ value: null, _value: sidecar }])).toEqual(failedAt(0));
    });

    it('keeps an unmarked malformed primitive object as an evaluation failure', async () => {
      const issues = await run(implementation, [{ value: sidecar }]);
      expect(issues).toEqual([expect.objectContaining({ severity: 'information',
        details: expect.objectContaining({ validationComplete: false }) })]);
    });
  });
});

describe("profile-binding-choice-membership", () => {
  const absent = 'http://hl7.org/fhir/StructureDefinition/data-absent-reason';
  const binding = { strength: 'required' as const, valueSet: 'http://hl7.org/fhir/ValueSet/data-absent-reason' };
  const typeSlicing = { discriminator: [{ type: 'type' as const, path: '$this' }], rules: 'closed' as const };
  function profile(): StructureDefinition {
    const elements: ElementDefinition[] = [{ id: 'Medication', path: 'Medication' },
      { id: 'Medication.ingredient', path: 'Medication.ingredient', type: [{ code: 'BackboneElement' }] },
      { id: 'Medication.ingredient.item[x]', path: 'Medication.ingredient.item[x]', type: [{ code: 'CodeableConcept' }, { code: 'Reference' }], slicing: typeSlicing }];
    for (const type of ['CodeableConcept', 'Reference']) {
      const item = `Medication.ingredient.item[x]:item${type}`;
      elements.push({ id: item, path: 'Medication.ingredient.item[x]', sliceName: `item${type}`, type: [{ code: type }] },
        { id: `${item}.extension`, path: 'Medication.ingredient.item[x].extension', type: [{ code: 'Extension' }],
          slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'closed' } },
        { id: `${item}.extension:absent`, path: 'Medication.ingredient.item[x].extension', sliceName: 'absent', type: [{ code: 'Extension' }] },
        { id: `${item}.extension:absent.url`, path: 'Medication.ingredient.item[x].extension.url', fixedUri: absent },
        { id: `${item}.extension:absent.value[x]`, path: 'Medication.ingredient.item[x].extension.value[x]',
          type: [{ code: 'code' }, { code: 'string' }], slicing: typeSlicing, binding },
        ...['code', 'string'].map(valueType => ({ id: `${item}.extension:absent.value[x]:value${valueType}`,
          path: 'Medication.ingredient.item[x].extension.value[x]', sliceName: `value${valueType}`, type: [{ code: valueType }],
          binding: valueType === 'code' ? binding : { ...binding, valueSet: 'https://example.test/ValueSet/string' } })));
    }
    return { resourceType: 'StructureDefinition', url: 'https://example.test/StructureDefinition/choice-binding', name: 'ChoiceBinding',
      type: 'Medication', kind: 'resource', status: 'draft', abstract: false, fhirVersion: '4.0.1', snapshot: { element: elements } };
  }
  function select(selected = profile()) {
    const root = { resourceType: 'Medication', ingredient: [
      { itemCodeableConcept: { extension: [{ url: absent, valueCode: 'unknown' }] } },
      { itemReference: { extension: [{ url: absent, valueString: 'unknown' }] } },
    ] };
    const before = structuredClone(root);
    const loader = { loadReferencedProfile: vi.fn(async () => null) } as unknown as StructureDefinitionLoader;
    return { root, before, selected, selector: createProfileBindingSelector({ profile: selected,
      rootResource: root, basePath: 'Medication', value: root, fhirVersion: 'R4', loader }) };
  }

  describe('binding membership from actual concrete choice properties', () => {
    it('distinguishes extension-only complex values and equal-looking primitive values cold/warm', async () => {
      const { root, before, selector } = select();
      for (const index of [1, 0, 1, 0]) {
        const type = index === 0 ? 'CodeableConcept' : 'Reference';
        const value = index === 0 ? 'Code' : 'String';
        const result = await selector(undefined, `Medication.ingredient[${index}].item${type}.extension[0].value${value}`);
        expect(result.issues).toEqual([]);
        expect(result.binding?.valueSet).toBe(index === 0 ? binding.valueSet : 'https://example.test/ValueSet/string');
      }
      expect(root).toEqual(before);
    });
    it('retains genuinely competing same-type slices as ambiguous', async () => {
      const selected = profile(); const source = selected.snapshot!.element.find(e => e.id === 'Medication.ingredient.item[x]:itemCodeableConcept')!;
      selected.snapshot!.element.push({ ...source, id: 'Medication.ingredient.item[x]:other', sliceName: 'other' });
      const { selector } = select(selected);
      const result = await selector(undefined, 'Medication.ingredient[0].itemCodeableConcept.extension[0].valueCode');
      expect(result.binding).toBeUndefined();
      expect(result.issues).toContainEqual(expect.objectContaining({ code: 'terminology-binding-unverified' }));
    });
    it('does not infer a concrete choice from an occurrence that is absent', async () => {
      const { selector } = select();
      const result = await selector(undefined, 'Medication.ingredient[0].itemReference.extension[0].valueString');
      expect(result.binding).toBeUndefined();
      expect(result.issues).toContainEqual(expect.objectContaining({ code: 'terminology-binding-unverified' }));
    });
  });
});

describe("profile-date-policy", () => {
  const canonical = 'https://gematik.de/fhir/erp/StructureDefinition/GEM_ERP_PR_Bundle';
  const composition = 'https://gematik.de/fhir/erp/StructureDefinition/GEM_ERP_PR_Composition|1.6';
  const pins = { 'de.gematik.erezept-workflow.r4': '1.6.4' };

  function policy(selectedContext = 'july'): ProfileDatePolicy {
    return {
      id: 'gematik-erp', version: '2.22', sourceSha256: 'a'.repeat(64), fhirVersion: 'R4',
      timeZone: 'Europe/Berlin', selectedContext,
      contexts: {
        july: { packages: ['de.gematik.erezept-workflow.r4#1.6.4'], validFrom: '2026-07-01', validTill: '2026-09-30' },
        october: { packages: ['de.gematik.erezept-workflow.r4#1.6.4'], validFrom: '2026-10-01' },
      },
      rules: [{ profile: `${canonical}|1.6`,
        dateExpression: "Bundle.entry.resource.where(meta.profile.contains('GEM_ERP_PR_Composition')).date",
        contexts: ['july', 'october'] }],
    };
  }

  function resource(date?: string) {
    return { resourceType: 'Bundle', meta: { profile: [`${canonical}|1.6`] }, entry: [{ resource: {
      resourceType: 'Composition', meta: { profile: [composition] }, ...(date === undefined ? {} : { date }),
    } }] };
  }

  describe('explicit native profile date policy', () => {
    it.each(['2026-06-30', '2026-07-01', '2026-07-02', '2026-09-30', '2026-10-01', '2026-10-02'])(
      'checks the named boundary %s', date => {
        const validator = new ProfileDatePolicyValidator(policy(date >= '2026-10-01' ? 'october' : 'july'), pins);
        const input = resource(`${date}T11:40:00Z`);
        const before = JSON.stringify(input);
        const issues = validator.validate(input, `${canonical}|1.6`, 'R4');
        expect(issues).toHaveLength(date === '2026-06-30' ? 1 : 0);
        if (issues.length) expect(issues[0]).toMatchObject({ code: 'profile-date-outside-validity', severity: 'error' });
        expect(JSON.stringify(input)).toBe(before);
      },
    );

    it.each([
      ['2026-06-30T22:30:00Z', true],
      ['2026-07-01T00:30:00+03:00', false],
      ['2026-07-01', true],
    ])('uses Berlin calendar date for %s', (timestamp, valid) => {
      const issues = new ProfileDatePolicyValidator(policy(), pins).validate(resource(timestamp), canonical, 'R4');
      expect(issues).toHaveLength(valid ? 0 : 1);
    });

    it('does not validate against the wrong dependency set after a boundary', () => {
      const issues = new ProfileDatePolicyValidator(policy(), pins).validate(resource('2026-10-01T11:40:00Z'), canonical, 'R4');
      expect(issues[0]).toMatchObject({ code: 'profile-date-policy-incomplete', details: {
        reason: 'selected-context-not-applicable', validationComplete: false,
      } });
    });

    it('makes an absent or ambiguous business date incomplete, with no current-date fallback', () => {
      const validator = new ProfileDatePolicyValidator(policy(), pins);
      expect(validator.validate(resource(), canonical, 'R4')[0]).toMatchObject({
        code: 'profile-date-policy-incomplete', details: { reason: 'date-missing' },
      });
      const multiple = resource('2026-07-01'); multiple.entry.push(multiple.entry[0]);
      expect(validator.validate(multiple, canonical, 'R4')[0]).toMatchObject({
        code: 'profile-date-policy-incomplete', details: { reason: 'date-ambiguous' },
      });
    });

    it.each(['2026-02-29', '2026-07', '2026-07-01T00:00:00', '2026-07-01T25:00:00Z'])(
      'does not invent a full business date for %s', date => {
        expect(new ProfileDatePolicyValidator(policy(), pins).validate(resource(date), canonical, 'R4')[0])
          .toMatchObject({ code: 'profile-date-policy-incomplete', details: { reason: 'date-uninterpretable' } });
      },
    );

    it('does not infer profile version aliases or cross-release validity', () => {
      const validator = new ProfileDatePolicyValidator(policy(), pins);
      const input = resource('2026-06-30'); input.meta.profile = [`${canonical}|1.60`];
      expect(validator.validate(input, canonical, 'R4')).toEqual([]);
      expect(validator.validate(resource('2026-07-01'), canonical, 'R5')[0]).toMatchObject({
        code: 'profile-date-policy-incomplete', details: { reason: 'model-mismatch' },
      });
    });

    it('retains explicit context selection when valid dependency periods overlap', () => {
      const configured = policy(); configured.contexts.october.validFrom = '2026-09-01';
      expect(new ProfileDatePolicyValidator(configured, pins).validate(resource('2026-09-15'), canonical, 'R4')).toEqual([]);
    });

    it('evaluates an explicitly bundle-scoped selector in the enclosing bundle', () => {
      const configured = policy();
      configured.rules[0] = { ...configured.rules[0], profile: composition, dateScope: 'enclosing-bundle' };
      const bundle = resource('2026-07-01T11:40:00Z');
      const child = bundle.entry[0].resource;
      const validator = new ProfileDatePolicyValidator(configured, pins);
      expect(validator.validate(child, composition, 'R4', bundle)).toEqual([]);
      expect(validator.validate(child, composition, 'R4')[0]).toMatchObject({
        code: 'profile-date-policy-incomplete', details: { reason: 'context-resource-unavailable' },
      });
    });

    it('binds the immutable policy to the actual package pins', () => {
      expect(() => new ProfileDatePolicyValidator(policy(), {})).toThrow('pinned packages');
      const configured = policy();
      const validator = new ProfileDatePolicyValidator(configured, pins);
      configured.contexts.july.validFrom = '2025-01-01';
      expect(validator.validate(resource('2026-06-30'), canonical, 'R4')[0].code).toBe('profile-date-outside-validity');
    });

    it('checks a dependency profile in a parent package context with the same pinned closure', () => {
      const configured = policy('parent');
      configured.contexts.parent = { ...configured.contexts.july,
        packages: [...configured.contexts.july.packages, 'example.parent#1.0.0'] };
      expect(new ProfileDatePolicyValidator(configured, { ...pins, 'example.parent': '1.0.0' })
        .validate(resource('2026-07-01'), canonical, 'R4')).toEqual([]);
    });

    it('rejects inconsistent context configuration before evaluation', () => {
      const configured = policy(); configured.rules[0].contexts.push('unknown');
      expect(() => new ProfileDatePolicyValidator(configured, pins)).toThrow('unknown context');
      const duplicate = policy(); duplicate.rules.push(duplicate.rules[0]);
      expect(() => new ProfileDatePolicyValidator(duplicate, pins)).toThrow('Duplicate');
      const inverted = policy(); inverted.contexts.july.validTill = '2026-06-01';
      expect(() => new ProfileDatePolicyValidator(inverted, pins)).toThrow('inverted');
    });

    it('uses an explicit aggregate to choose the latest handover date', () => {
      const configured = policy(); configured.rules[0] = { ...configured.rules[0], profile: 'https://example.org/Parameters|1',
        dateExpression: 'parameter.part.resource.whenHandedOver.aggregate(iif($total > $this, $total, $this))' };
      const input = { resourceType: 'Parameters', meta: { profile: ['https://example.org/Parameters|1'] }, parameter: [
        { part: ['2026-06-30T12:00:00Z', '2026-07-01T12:00:00Z'].map(whenHandedOver => ({ resource: {
          resourceType: 'MedicationDispense', whenHandedOver,
        } })) },
      ] };
      expect(new ProfileDatePolicyValidator(configured, pins).validate(input, 'https://example.org/Parameters|1', 'R4')).toEqual([]);
    });
  });

  it('validates calendar days independently of JavaScript date normalization', () => {
    expect(isCalendarDate('2000-02-29')).toBe(true);
    expect(isCalendarDate('1900-02-29')).toBe(false);
    expect(isCalendarDate('2026-04-31')).toBe(false);
    expect(profileBusinessDate('2026-09-30T22:30:00Z', 'Europe/Berlin')).toBe('2026-10-01');
  });
});

describe("searchparameter-fixed-lookup", () => {
  it('retains canonical, version, pin, store and symlink selection', async () => {
    const temp = await fs.mkdtemp(join(tmpdir(), 'searchparameter-index-'));
    const roots = [join(temp, 'first'), join(temp, 'second')];
    const url = 'http://hl7.org/fhir/SearchParameter/Patient-demo';
    const file = 'SearchParameter-Patient-demo.json';
    async function publish(root: string, name: string, canonical: string, version: string, marker: string) {
      const directory = join(root, name, 'package');
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(join(directory, file), JSON.stringify({ url: canonical, version, marker }));
    }
    try {
      await publish(roots[0], 'a.wrong#1', url + '-other', '6.0', 'wrong');
      await publish(roots[0], 'hl7.fhir.r4.core#4', url, '4.0', 'r4');
      await publish(roots[0], 'hl7.fhir.r6.core#6', url, '6.0', 'r6');
      await publish(roots[1], 'alternate#6', url, '6.0', 'alt');
      await fs.symlink(join(roots[1], 'alternate#6'), join(roots[1], 'linked#6'));
      await fs.mkdir(join(roots[1], 'unrelated', 'package'), { recursive: true });
      const index = await fixedPackageFileLookup(roots, '6');
      const read = vi.spyOn(fs, 'readFile');
      for (const version of [undefined, '4.0', '6.0', '6.2', '7.0', '*']) {
        const live = await findResourceInPackages(roots, url, [file], '6', version);
        read.mockClear();
        expect(await index(url, file, version)).toEqual(live);
      }
      expect(await index(url, 'SearchParameter-missing.json')).toBeNull();
      await withPinnedCanonicalSource({ canonical: url, version: '6.0', packageDirName: 'linked#6' }, async () => {
        expect(await index(url, file, '6.0'))
          .toMatchObject({ marker: 'alt' });
      });
      await publish(roots[1], 'unrelated', url, '7.0', 'new');
      const next = await fixedPackageFileLookup(roots, '6');
      expect(await next(url, file, '7.0'))
        .toMatchObject({ marker: 'new' });
    } finally {
      vi.restoreAllMocks();
      await fs.rm(temp, { recursive: true, force: true });
    }
  });

  it('keeps authoritative copies, pins and fallback packages in their original precedence order', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'records-ranked-'));
    const roots = [join(root, 'first'), join(root, 'second')];
    const canonical = 'http://hl7.org/fhir/SearchParameter/sample';
    const filename = 'SearchParameter-sample.json';
    async function publish(store: string, name: string, url: string, version: string, tag: string) {
      const dir = join(store, name, 'package');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(join(dir, filename), JSON.stringify({ url, version, tag }));
    }
    try {
      await publish(roots[0], 'hl7.fhir.r4.core#4', canonical, '4', 'r4');
      await publish(roots[0], 'hl7.fhir.r6.core#6', canonical + '-other', '6', 'wrong-url');
      await publish(roots[0], 'a.guide#9', canonical, '6', 'pinned');
      await publish(roots[1], 'hl7.fhir.r4.core#4', canonical, '4', 'later-store');
      const lookup = await fixedPackageFileLookup<{ url: string; version: string; tag: string }>(roots, '6');
      const live = (version?: string) => findResourceInPackages(roots, canonical, [filename], '6', version);
      const expected = await live();
      const original = fs.readFile.bind(fs);
      const read = vi.spyOn(fs, 'readFile');
      expect(await lookup(canonical, filename)).toEqual(expected);
      expect(expected).toMatchObject({ tag: 'r4' });
      expect(read.mock.calls.some(([file]) => String(file).includes('a.guide'))).toBe(false);

      // A transient read error must not reopen the same authority copy during fallback.
      read.mockImplementation((...args: Parameters<typeof fs.readFile>) => {
        if (String(args[0]).includes('hl7.fhir.')) throw new Error('transient');
        return original(...args);
      });
      read.mockClear();
      expect(await lookup(canonical, filename)).toMatchObject({ tag: 'pinned' });
      const attempted = read.mock.calls.map(([file]) => String(file));
      expect(attempted.length).toBe(new Set(attempted).size);
      read.mockRestore();

      await withPinnedCanonicalSource({ canonical, version: '6', packageDirName: 'a.guide#9' }, async () => {
        expect(await lookup(canonical, filename, '6')).toEqual(await live('6'));
      });
      for (const version of [undefined, '4', '6', '8', '*']) {
        expect(await lookup(canonical, filename, version)).toEqual(await live(version));
      }

      await publish(roots[0], 'hl7.fhir.r6.core#6', canonical, '6', 'new-r6');
      const next = await fixedPackageFileLookup(roots, '6');
      expect(await next(canonical, filename)).toMatchObject({ tag: 'new-r6' });
    } finally {
      vi.restoreAllMocks();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('retries package lookup after a transient root listing failure', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'searchparameter-retry-'));
    const directory = join(root, 'local#1', 'package');
    const url = 'https://example.org/SearchParameter/sample';
    const filename = 'SearchParameter-sample.json';
    try {
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(join(directory, filename), JSON.stringify({ url, type: 'token' }));
      vi.spyOn(fs, 'readdir').mockRejectedValueOnce(Object.assign(new Error('interrupted'), { code: 'EIO' }));
      const lookup = await fixedPackageFileLookup([root], '4');
      await lookup(url + '-missing', 'SearchParameter-missing.json');
      expect(await lookup(url, filename)).toMatchObject({ type: 'token' });
    } finally {
      vi.restoreAllMocks();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("structure-definition-context", () => {
  describe('StructureDefinitionValidator context expressions', () => {
    const validator = new StructureDefinitionValidator();

    it('accepts HL7 core extension contexts on ElementDefinition.type children', () => {
      for (const expression of ['ElementDefinition.type.code', 'ElementDefinition.type.profile']) {
        const issues = validator.validate({
          resourceType: 'StructureDefinition',
          type: 'Extension',
          url: `http://hl7.org/fhir/StructureDefinition/test-${expression.split('.').pop()}`,
          context: [{ type: 'element', expression }],
        });

        expect(issues.filter(issue => issue.code === 'sd-context-invalid-element')).toHaveLength(0);
      }
    });

    it('still rejects unknown ElementDefinition context paths', () => {
      const issues = validator.validate({
        resourceType: 'StructureDefinition',
        type: 'Extension',
        url: 'http://example.org/StructureDefinition/bad-context',
        context: [{ type: 'element', expression: 'ElementDefinition.type.nope' }],
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'sd-context-invalid-element',
        path: 'StructureDefinition.context[0]',
      }));
    });

    it('ignores malformed context entries without throwing', () => {
      expect(() => validator.validate({
        resourceType: 'StructureDefinition',
        type: 'Extension',
        url: 'http://example.org/StructureDefinition/malformed-context',
        context: [
          null,
          { type: 'element', expression: 42 },
          'ElementDefinition.nope',
        ],
        differential: { element: {} },
      })).not.toThrow();
    });

    it('handles an Extension context warning when the canonical URL is missing', () => {
      expect(() => validator.validate({
        resourceType: 'StructureDefinition',
        type: 'Extension',
        context: [{ type: 'element', expression: 'Element' }],
      })).not.toThrow();
    });
  });
});

describe("structure-definition-fixed-url", () => {
  describe('StructureDefinitionValidator fixed extension URL rules', () => {
    const validator = new StructureDefinitionValidator();

    it('does not infer a fixed URL override from a non-StructureDefinition baseDefinition', () => {
      const issues = validator.validate({
        resourceType: 'StructureDefinition',
        type: 'Extension',
        url: 'http://uwearme.com',
        baseDefinition: 'http://hl7.org',
        differential: {
          element: [
            {
              id: 'Extension.url',
              path: 'Extension.url',
              fixedUri: 'http://uwearme.com',
            },
          ],
        },
      });

      expect(issues.some(issue => issue.code === 'sd-extension-fixed-url-override')).toBe(false);
    });

    it('still reports fixed URL overrides for derived StructureDefinition extensions', () => {
      const issues = validator.validate({
        resourceType: 'StructureDefinition',
        type: 'Extension',
        url: 'http://example.org/fhir/StructureDefinition/child-extension',
        baseDefinition: 'http://example.org/fhir/StructureDefinition/parent-extension',
        differential: {
          element: [
            {
              id: 'Extension.url',
              path: 'Extension.url',
              fixedUri: 'http://example.org/fhir/StructureDefinition/child-extension',
            },
          ],
        },
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'sd-extension-fixed-url-override',
        path: 'Extension.url',
      }));
    });
  });
});

describe("structure-definition-pattern-ident1", () => {
  describe('StructureDefinitionValidator — patternIdentifier ident-1', () => {
    const validator = new StructureDefinitionValidator();

    function sd(elements: any[]) {
      return {
        resourceType: 'StructureDefinition',
        type: 'Patient',
        url: 'http://example.org/sd',
        differential: { element: elements },
      };
    }

    it('flags patternIdentifier without value (no extension)', () => {
      const issues = validator.validate(sd([
        { id: 'Patient.identifier:mrn', path: 'Patient.identifier',
          sliceName: 'mrn', patternIdentifier: { system: 'http://x' } },
      ]));
      const ident1 = issues.filter(i => i.code === 'sd-pattern-ident-1');
      expect(ident1).toHaveLength(1);
      expect(ident1[0].severity).toBe('warning');
      expect(ident1[0].path).toBe('StructureDefinition.differential.element[0].patternIdentifier');
      expect(ident1[0].message).toContain('ident-1');
    });

    it('flags fixedIdentifier without value', () => {
      const issues = validator.validate(sd([
        { id: 'Patient.identifier', path: 'Patient.identifier',
          fixedIdentifier: { use: 'official' } },
      ]));
      expect(issues.some(i => i.code === 'sd-pattern-ident-1')).toBe(true);
    });

    it('does not flag patternIdentifier with a value', () => {
      const issues = validator.validate(sd([
        { id: 'Patient.identifier', path: 'Patient.identifier',
          patternIdentifier: { system: 'http://x', value: 'abc' } },
      ]));
      expect(issues.some(i => i.code === 'sd-pattern-ident-1')).toBe(false);
    });

    it('does not flag patternIdentifier when an extension is present (data-absent-reason)', () => {
      const issues = validator.validate(sd([
        { id: 'Patient.identifier', path: 'Patient.identifier',
          patternIdentifier: {
            system: 'http://x',
            extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'masked' }],
          } },
      ]));
      expect(issues.some(i => i.code === 'sd-pattern-ident-1')).toBe(false);
    });

    it('does not run on non-StructureDefinition resources', () => {
      const issues = validator.validate({
        resourceType: 'Patient',
        identifier: [{ system: 'http://x' }],
      });
      expect(issues.some(i => i.code === 'sd-pattern-ident-1')).toBe(false);
    });
  });
});

describe("structure-definition-slicing-rules", () => {
  const auditEventSd = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/AuditEvent',
    type: 'AuditEvent',
    snapshot: {
      element: [
        { id: 'AuditEvent', path: 'AuditEvent' },
        { id: 'AuditEvent.agent', path: 'AuditEvent.agent', type: [{ code: 'BackboneElement' }] },
        { id: 'AuditEvent.agent.extension', path: 'AuditEvent.agent.extension', type: [{ code: 'Extension' }] },
        { id: 'AuditEvent.agent.type', path: 'AuditEvent.agent.type', type: [{ code: 'CodeableConcept' }] },
        { id: 'AuditEvent.agent.who', path: 'AuditEvent.agent.who', type: [{ code: 'Reference' }] },
      ],
    },
  };

  const extensionSd = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/Extension',
    type: 'Extension',
    snapshot: {
      element: [
        { id: 'Extension', path: 'Extension' },
        { id: 'Extension.id', path: 'Extension.id', type: [{ code: 'string' }] },
        { id: 'Extension.extension', path: 'Extension.extension', type: [{ code: 'Extension' }] },
        { id: 'Extension.url', path: 'Extension.url', type: [{ code: 'uri' }] },
        { id: 'Extension.value[x]', path: 'Extension.value[x]', type: [{ code: 'Identifier' }] },
      ],
    },
  };

  const codeableConceptSd = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/CodeableConcept',
    type: 'CodeableConcept',
    snapshot: {
      element: [
        { id: 'CodeableConcept', path: 'CodeableConcept' },
        { id: 'CodeableConcept.coding', path: 'CodeableConcept.coding', type: [{ code: 'Coding' }] },
        { id: 'CodeableConcept.text', path: 'CodeableConcept.text', type: [{ code: 'string' }] },
      ],
    },
  };

  const sdMap = new Map<string, unknown>([
    [auditEventSd.url, auditEventSd],
    [extensionSd.url, extensionSd],
    [codeableConceptSd.url, codeableConceptSd],
  ]);

  const sdLoader = {
    loadProfile: vi.fn(async (url: string) => sdMap.get(url) ?? null),
  } as never;

  describe('validateSdSlicingRules', () => {
    it('flags redefined slicing on a slice and invalid discriminator paths on Extension slices', async () => {
      const sd = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/Slice23',
        type: 'AuditEvent',
        baseDefinition: auditEventSd.url,
        derivation: 'constraint',
        differential: {
          element: [
            {
              id: 'AuditEvent.agent',
              path: 'AuditEvent.agent',
              slicing: { discriminator: [{ type: 'pattern', path: 'type' }], rules: 'open' },
            },
            {
              id: 'AuditEvent.agent.extension',
              path: 'AuditEvent.agent.extension',
              slicing: { discriminator: [{ type: 'value', path: 'url' }], ordered: false, rules: 'open' },
            },
            {
              id: 'AuditEvent.agent.extension:extOtherId',
              path: 'AuditEvent.agent.extension',
              sliceName: 'extOtherId',
              slicing: { discriminator: [{ type: 'value', path: 'type' }], rules: 'open' },
              type: [{ code: 'Extension' }],
            },
            {
              id: 'AuditEvent.agent:userorg.extension:extOtherId',
              path: 'AuditEvent.agent.extension',
              sliceName: 'extOtherId',
              slicing: { discriminator: [{ type: 'value', path: 'type' }], rules: 'open' },
              type: [{ code: 'Extension' }],
            },
          ],
        },
      };

      const issues = await validateSdSlicingRules(sd as never, 'R4', sdLoader);

      expect(issues).toHaveLength(3);
      expect(issues[0]).toMatchObject({
        code: 'sd-slicing-redefined',
        severity: 'error',
        path: 'StructureDefinition',
      });
      expect(mapToHl7IssueType(issues[0].code)).toBe('business-rule');
      expect(issues[1]).toMatchObject({
        code: 'sd-slicing-discriminator-invalid-path',
        severity: 'error',
        path: 'StructureDefinition.differential.element[2].slicing.discriminator[0]',
      });
      expect(mapToHl7IssueType(issues[1].code)).toBe('invalid');
      expect(issues[2]).toMatchObject({
        code: 'sd-slicing-discriminator-invalid-path',
        severity: 'error',
        path: 'StructureDefinition.differential.element[3].slicing.discriminator[0]',
      });
    });

    it('accepts valid direct, nested, and $this discriminator paths', async () => {
      const sd = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/GoodSlices',
        type: 'AuditEvent',
        baseDefinition: auditEventSd.url,
        derivation: 'constraint',
        differential: {
          element: [
            {
              id: 'AuditEvent.agent',
              path: 'AuditEvent.agent',
              slicing: {
                discriminator: [
                  { type: 'value', path: '$this' },
                  { type: 'value', path: 'type.text' },
                ],
                rules: 'open',
              },
            },
            {
              id: 'AuditEvent.agent.extension',
              path: 'AuditEvent.agent.extension',
              slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
            },
          ],
        },
      };

      expect(await validateSdSlicingRules(sd as never, 'R4', sdLoader)).toEqual([]);
    });

    it('accepts sibling slices in differential element order checks', async () => {
      const sd = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/SliceOrder',
        type: 'AuditEvent',
        baseDefinition: auditEventSd.url,
        derivation: 'constraint',
        differential: {
          element: [
            { id: 'AuditEvent.agent', path: 'AuditEvent.agent' },
            { id: 'AuditEvent.agent.extension', path: 'AuditEvent.agent.extension' },
            { id: 'AuditEvent.agent:user', path: 'AuditEvent.agent', sliceName: 'user' },
            { id: 'AuditEvent.agent:user.type', path: 'AuditEvent.agent.type' },
            { id: 'AuditEvent.agent:user.who', path: 'AuditEvent.agent.who' },
            { id: 'AuditEvent.agent:userorg', path: 'AuditEvent.agent', sliceName: 'userorg' },
            { id: 'AuditEvent.agent:userorg.type', path: 'AuditEvent.agent.type' },
            { id: 'AuditEvent.agent:userorg.who', path: 'AuditEvent.agent.who' },
          ],
        },
      };

      expect(await validateSdDifferentialElementOrder(sd as never, 'R4', sdLoader)).toEqual([]);
    });
  });
});
