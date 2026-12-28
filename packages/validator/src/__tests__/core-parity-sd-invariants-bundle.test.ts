import { describe, expect, it } from 'vitest';
import { mapToHl7IssueType } from '../core/operation-outcome-issue-mapping.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { validateBundleCrossEntryReferences } from '../validators/bundle-cross-entry-references.js';
import { DatatypeInvariantEvaluator, InvariantRegistry } from '../validators/invariant-registry.js';
import { validateNarrativeDiv, validateXhtmlFragment } from '../validators/narrative-xhtml-rules.js';
import { ReferenceFormatValidator } from '../validators/reference-format-validator.js';
import { validateObservationConstraints } from '../validators/resource-specific-observation-constraints.js';
import { SDFHIRPathExecutor } from '../validators/sd-fhirpath-executor.js';
import { StringSecurityValidator } from '../validators/string-security-validator.js';
import { validateStructureDefinitionElementNames } from '../validators/structure-definition-element-path-rules.js';
import { StructureDefinitionValidator } from '../validators/structure-definition-validator.js';

describe('CORE-3: StructureDefinition conformance parity', () => {
  it('validates empty ".." segments and "[x]" choice segments against eld-19 and eld-20', () => {
    const emptySegmentSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org.au/fhir/tools/StructureDefinition/-unit-profile',
      name: 'ObsUnitProfile',
      status: 'draft',
      kind: 'resource',
      abstract: false,
      type: 'Observation',
      derivation: 'constraint',
      differential: {
        element: [{ id: 'Observation...unit', path: 'Observation...unit' }],
      },
    };
    const emptySegmentIssues = validateStructureDefinitionElementNames(emptySegmentSd);
    expect(emptySegmentIssues.map(i => [i.code, i.severity])).toEqual([
      ['sd-eld-19-element-name', 'error'],
      ['sd-eld-20-element-name', 'warning'],
    ]);

    const choiceSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/choice-paths',
      name: 'ChoicePaths',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Observation',
      derivation: 'constraint',
      differential: {
        element: [
          { path: 'Observation.value[x]' },
          { path: 'Observation.[x]' },
          { path: 'Observation.bad$choice[x]' },
          { path: 'Observation.snake_choice[x]' },
          { path: 'Observation.UpperChoice[x]' },
        ],
      },
    };
    const choiceIssues = validateStructureDefinitionElementNames(choiceSd);
    expect(choiceIssues.map(i => [i.path, i.code, i.severity])).toEqual([
      ['StructureDefinition.differential.element[1]', 'sd-eld-19-element-name', 'error'],
      ['StructureDefinition.differential.element[1]', 'sd-eld-20-element-name', 'warning'],
      ['StructureDefinition.differential.element[2]', 'sd-eld-19-element-name', 'error'],
      ['StructureDefinition.differential.element[2]', 'sd-eld-20-element-name', 'warning'],
      ['StructureDefinition.differential.element[3]', 'sd-eld-20-element-name', 'warning'],
      ['StructureDefinition.differential.element[4]', 'sd-eld-20-element-name', 'warning'],
    ]);
  });

  it('emits both business-rule at StructureDefinition and value at Extension.url when derived Extension fixedUri conflicts with baseDefinition', () => {
    const validator = new StructureDefinitionValidator();
    const issues = validator.validate({
      resourceType: 'StructureDefinition',
      id: 'ext-derived',
      url: 'http://hl7.org/fhir/test/StructureDefinition/ext-derived',
      name: 'DerivedExtension',
      status: 'draft',
      kind: 'complex-type',
      abstract: false,
      type: 'Extension',
      baseDefinition: 'http://hl7.org/fhir/test/StructureDefinition/ext-base',
      derivation: 'constraint',
      differential: {
        element: [
          {
            id: 'Extension.url',
            path: 'Extension.url',
            fixedUri: 'http://hl7.org/fhir/test/StructureDefinition/ext-derived',
          },
        ],
      },
    });

    const businessRule = issues.find(i => i.code === 'business-rule-sd-extension-fixed-url-inconsistent');
    const fixedOverride = issues.find(i => i.code === 'sd-extension-fixed-url-override');
    expect(businessRule).toMatchObject({
      severity: 'error',
      path: 'StructureDefinition',
    });
    expect(mapToHl7IssueType(businessRule?.code)).toBe('business-rule');
    expect(fixedOverride).toMatchObject({
      severity: 'error',
      path: 'Extension.url',
    });
    expect(mapToHl7IssueType(fixedOverride?.code)).toBe('value');
  });

  it('emits sd-snapshot-error-root-slicing (exception) on root slicing without double-firing sdf-20 in SDFHIRPathExecutor', async () => {
    const sdResource = {
      resourceType: 'StructureDefinition',
      id: 'ext-ccuk',
      url: 'https://fhir.hl7.org.uk/STU3/StructureDefinition/Extension-CareConnect-EncounterTransport-1',
      name: 'ExtensionCareConnectEncounterTransport1',
      status: 'draft',
      kind: 'complex-type',
      abstract: false,
      type: 'Extension',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Extension',
      derivation: 'constraint',
      differential: {
        element: [
          {
            id: 'Extension',
            path: 'Extension',
            slicing: {
              discriminator: [{ type: 'value', path: 'url' }],
              rules: 'open',
            },
          },
        ],
      },
    };

    const validatorIssues = new StructureDefinitionValidator().validate(sdResource);
    expect(validatorIssues.map(i => [i.code, i.severity, i.path, mapToHl7IssueType(i.code)])).toEqual([
      ['sd-sdf-20-root-slicing', 'error', 'StructureDefinition.differential', 'invariant'],
      ['sd-snapshot-error-root-slicing', 'error', 'StructureDefinition', 'exception'],
      ['sd-root-slicing-invalid', 'error', 'StructureDefinition.differential.element[0]', 'invalid'],
    ]);

    const sdBaseProfile: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/StructureDefinition/StructureDefinition',
      name: 'StructureDefinition',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'StructureDefinition',
      snapshot: {
        element: [
          { id: 'StructureDefinition', path: 'StructureDefinition' },
          {
            id: 'StructureDefinition.differential',
            path: 'StructureDefinition.differential',
            constraint: [{
              key: 'sdf-20',
              severity: 'error',
              human: 'No slicing on the root element',
              expression: 'element.first().slicing.empty()',
            }],
          },
        ],
      },
    };
    const executorIssues = await new SDFHIRPathExecutor().execute({
      resource: sdResource,
      resourceType: 'StructureDefinition',
      structureDef: sdBaseProfile,
      fhirVersion: 'R4',
    });
    expect(executorIssues).toHaveLength(0);
  });
});

describe('CORE-4: Datatype warning invariants, R5 fhirVersion threading, sdf-20 guard, and component obs-3', () => {
  it('registers sdf-20 in InvariantRegistry', () => {
    expect(InvariantRegistry.isSpecialised('sdf-20')).toBe(true);
    expect(InvariantRegistry.getHandlerFile('sdf-20')).toBe('structure-definition-validator.ts');
  });

  it('evaluates warning-severity datatype constraints such as R5 ident-1 as profile-constraint-warning', () => {
    const r5IdentifierSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/StructureDefinition/Identifier',
      name: 'Identifier',
      status: 'active',
      kind: 'complex-type',
      abstract: false,
      type: 'Identifier',
      snapshot: {
        element: [
          {
            id: 'Identifier',
            path: 'Identifier',
            constraint: [{
              key: 'ident-1',
              severity: 'warning',
              human: 'Identifier with no value has limited utility.',
              expression: 'value.exists()',
            }],
          },
          { id: 'Identifier.system', path: 'Identifier.system', min: 0, max: '1', type: [{ code: 'uri' }] },
          { id: 'Identifier.value', path: 'Identifier.value', min: 0, max: '1', type: [{ code: 'string' }] },
        ],
      },
    };

    const evaluator = new DatatypeInvariantEvaluator();
    const missingValueIssues = evaluator.evaluate({
      value: { system: 'http://example.org/mrn' },
      structureDef: r5IdentifierSd,
      basePath: 'Patient.identifier[0]',
      profileUrl: 'http://hl7.org/fhir/StructureDefinition/Patient',
      fhirVersion: 'R5',
    });
    expect(missingValueIssues).toHaveLength(1);
    expect(missingValueIssues[0]).toMatchObject({
      code: 'profile-constraint-warning',
      severity: 'warning',
      path: 'Patient.identifier[0]',
      ruleId: 'ident-1',
    });

    const withValueIssues = evaluator.evaluate({
      value: { system: 'http://example.org/mrn', value: '12345' },
      structureDef: r5IdentifierSd,
      basePath: 'Patient.identifier[0]',
      profileUrl: 'http://hl7.org/fhir/StructureDefinition/Patient',
      fhirVersion: 'R5',
    });
    expect(withValueIssues).toHaveLength(0);

    const withDataAbsentExtension = evaluator.evaluate({
      value: {
        system: 'http://example.org/mrn',
        _value: {
          extension: [{
            url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason',
            valueCode: 'masked',
          }],
        },
      },
      structureDef: r5IdentifierSd,
      basePath: 'Patient.identifier[0]',
      profileUrl: 'http://hl7.org/fhir/StructureDefinition/Patient',
      fhirVersion: 'R5',
    });
    expect(withDataAbsentExtension).toHaveLength(0);
  });

  it('threads fhirVersion into DatatypeInvariantEvaluator System-primitive as-cast preprocessing', () => {
    const addressSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/AddressWithStreetCheck',
      name: 'AddressWithStreetCheck',
      status: 'active',
      kind: 'complex-type',
      abstract: false,
      type: 'Address',
      snapshot: {
        element: [
          {
            id: 'Address',
            path: 'Address',
            constraint: [{
              key: 'addr-cast-1',
              severity: 'error',
              human: 'city as String must equal Berlin',
              expression: "(city as String) = 'Berlin'",
            }],
          },
          { id: 'Address.city', path: 'Address.city', min: 0, max: '1', type: [{ code: 'string' }] },
        ],
      },
    };

    const evaluator = new DatatypeInvariantEvaluator();
    const r4Issues = evaluator.evaluate({
      value: { city: 'Berlin' },
      structureDef: addressSd,
      basePath: 'Patient.address[0]',
      profileUrl: '',
      fhirVersion: 'R4',
    });
    expect(r4Issues).toHaveLength(0);

    const r5Issues = evaluator.evaluate({
      value: { city: 'Berlin' },
      structureDef: addressSd,
      basePath: 'Patient.address[0]',
      profileUrl: '',
      fhirVersion: 'R5',
    });
    expect(r5Issues).toHaveLength(1);
    expect(r5Issues[0]).toMatchObject({
      code: 'profile-constraint-violation',
      ruleId: 'addr-cast-1',
    });
  });

  it('enforces obs-3 on Observation.component[i].referenceRange[j] as well as top-level referenceRange', () => {
    const issues = validateObservationConstraints({
      resourceType: 'Observation',
      status: 'final',
      code: { text: 'panel' },
      referenceRange: [
        {},
        { low: { value: 1 } },
      ],
      component: [
        {
          code: { text: 'sub-1' },
          valueQuantity: { value: 5 },
          referenceRange: [
            {},
            { text: 'normal' },
            { _text: { extension: [{ url: 'http://example.org/ext', valueString: 'x' }] } },
          ],
        },
      ],
    });

    expect(issues.filter(i => i.code === 'obs-3-violation').map(i => i.path)).toEqual([
      'Observation.referenceRange[0]',
      'Observation.component[0].referenceRange[0]',
    ]);
  });
});

describe('CORE-5: Narrative <script> duplicate suppression and securityChecks-scoped String HTML severity', () => {
  it('suppresses redundant narrative-forbidden-content when narrative-invalid-element fires for <script>', () => {
    const divIssues = validateNarrativeDiv(
      '<div xmlns="http://www.w3.org/1999/xhtml">some text <script>somescript</script></div>',
      'Patient.text',
      'Patient',
    );
    expect(divIssues.map(i => [i.code, i.severity])).toEqual([
      ['narrative-invalid-element', 'error'],
      ['narrative-txt1-violation', 'error'],
    ]);

    const divWithActiveHref = validateNarrativeDiv(
      '<div xmlns="http://www.w3.org/1999/xhtml"><script>x()</script><a href="javascript:alert(1)">bad</a></div>',
      'Patient.text',
      'Patient',
    );
    expect(divWithActiveHref.some(i => i.code === 'narrative-forbidden-content')).toBe(true);

    const fragmentIssues = validateXhtmlFragment('<script>alert(1)</script>', 'Extension.valueString', 'Patient');
    expect(fragmentIssues.some(i => i.code === 'narrative-forbidden-content')).toBe(true);
  });

  it('emits error when securityChecks is true in StringSecurityValidator while keeping warning default', () => {
    const validator = new StringSecurityValidator();
    const patient = {
      resourceType: 'Patient',
      name: [{ text: 'Standard <script>somescript</script>' }],
    };

    const defaultIssues = validator.validate(patient);
    expect(defaultIssues).toHaveLength(1);
    expect(defaultIssues[0]).toMatchObject({
      code: 'string-security-html',
      severity: 'warning',
      path: 'Patient.name[0].text',
    });

    const strictIssues = validator.validate(patient, { securityChecks: true });
    expect(strictIssues).toHaveLength(1);
    expect(strictIssues[0]).toMatchObject({
      code: 'string-security-html',
      severity: 'error',
      path: 'Patient.name[0].text',
    });
  });
});

describe('CORE-6: Bundle ambiguous multi-match reference error and conditional reference query syntax', () => {
  it('emits error|forbidden alongside closed-bundle multi-match error when an unversioned reference matches multiple entries', () => {
    const documentBundle = {
      resourceType: 'Bundle',
      type: 'document',
      entry: [
        {
          fullUrl: 'http://example.org/Composition/CompositionExample1',
          resource: {
            resourceType: 'Composition',
            id: 'CompositionExample1',
            section: [{
              entry: [{ reference: 'Observation/ObservationExample' }],
            }],
          },
        },
        {
          fullUrl: 'http://example.org/Observation/ObservationExample',
          resource: {
            resourceType: 'Observation',
            id: 'ObservationExample',
            meta: { versionId: '1' },
          },
        },
        {
          fullUrl: 'http://example.org/Observation/ObservationExample',
          resource: {
            resourceType: 'Observation',
            id: 'ObservationExample',
            meta: { versionId: '2' },
          },
        },
      ],
    };

    const docIssues = validateBundleCrossEntryReferences(documentBundle, 'document');
    expect(docIssues.map(i => [mapToHl7IssueType(i.code), i.severity, i.path, i.message])).toEqual([
      [
        'forbidden',
        'error',
        'Bundle.entry[0].resource.section[0].entry[0]',
        'Multiple matches in bundle for reference Observation/ObservationExample',
      ],
      [
        'invalid',
        'error',
        'Bundle.entry[0].resource.section[0].entry[0]',
        "Found 2 matches for 'Observation/ObservationExample' in the bundle",
      ],
    ]);

    const openIssues = validateBundleCrossEntryReferences(
      { ...documentBundle, type: 'collection' },
      'collection',
    );
    expect(openIssues.map(i => [mapToHl7IssueType(i.code), i.severity, i.path])).toEqual([
      ['forbidden', 'error', 'Bundle.entry[0].resource.section[0].entry[0]'],
    ]);
  });

  it('validates name=value query parameter syntax on conditional references', () => {
    const validator = new ReferenceFormatValidator();

    for (const valid of [
      'Device?identifier=1234',
      'Device?identifier=1234&what=',
      'Practitioner?identifier:exact=123&_id=p1',
    ]) {
      expect(validator.validateReferenceString(valid, 'Bundle.entry[0].resource.device', 'Bundle')).toEqual([]);
    }

    for (const invalid of [
      'Device?identifier=1234&?==',
      'Device?=1234',
      'Device?identifier',
      'Device?identifier=1234&',
    ]) {
      const issues = validator.validateReferenceString(invalid, 'Bundle.entry[0].resource.device', 'Bundle');
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'reference-conditional-query-invalid',
        severity: 'error',
        path: 'Bundle.entry[0].resource.device.reference',
      });
      expect(mapToHl7IssueType(issues[0].code)).toBe('invalid');
    }
  });
});
