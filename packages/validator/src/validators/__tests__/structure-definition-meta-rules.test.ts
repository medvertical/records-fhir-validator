import { describe, expect, it } from 'vitest';
import type { StructureDefinitionLoader } from '../../core/structure-definition-loader.js';
import type { StructureDefinition } from '../../core/structure-definition-types.js';
import { validateSdElementProperties } from '../structure-definition-element-property-rules.js';
import { validateSdChildElementTypes } from '../structure-definition-child-type-rules.js';
import { validateSdConstraints } from '../structure-definition-constraint-rules.js';
import { validateSdSlicingDiscriminators } from '../structure-definition-type-rules.js';
import {
  resolveNormalizedContainedProfile,
  validateSdTargetProfileNarrowing,
} from '../structure-definition-target-profile-rules.js';
import { isProfiledCanonical, prepareTargetProfileTypes } from '../reference-target-type-resolution.js';
import { mapToHl7IssueType } from '../../core/operation-outcome-issue-mapping.js';

function makeLoader(defs: Record<string, StructureDefinition>): StructureDefinitionLoader {
  const byUrl = new Map<string, StructureDefinition>(Object.entries(defs));
  return {
    loadProfile: async (url: string) => byUrl.get(url) ?? byUrl.get(url.split('|')[0] ?? url) ?? null,
    loadReferencedProfile: async (url: string) => byUrl.get(url) ?? byUrl.get(url.split('|')[0] ?? url) ?? null,
  } as unknown as StructureDefinitionLoader;
}

describe('StructureDefinition meta-validation rules', () => {
  const coreBase: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/Base',
    name: 'Base',
    status: 'active',
    kind: 'complex-type',
    abstract: true,
    type: 'Base',
    snapshot: { element: [{ id: 'Base', path: 'Base' }] },
  };
  const coreElement: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/Element',
    name: 'Element',
    status: 'active',
    kind: 'complex-type',
    abstract: true,
    type: 'Element',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Base',
    snapshot: {
      element: [
        {
          id: 'Element',
          path: 'Element',
          constraint: [{ key: 'ele-1', severity: 'error', human: 'ele-1', expression: 'hasValue() or (children().count() > id.count())' }],
        },
        { id: 'Element.id', path: 'Element.id', type: [{ code: 'string' }] },
        { id: 'Element.extension', path: 'Element.extension', type: [{ code: 'Extension' }] },
      ],
    },
  };
  const codeableConcept: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/CodeableConcept',
    name: 'CodeableConcept',
    status: 'active',
    kind: 'complex-type',
    abstract: false,
    type: 'CodeableConcept',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Element',
    snapshot: { element: [{ id: 'CodeableConcept', path: 'CodeableConcept', isModifier: false }] },
  };
  const codingSd: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/Coding',
    name: 'Coding',
    status: 'active',
    kind: 'complex-type',
    abstract: false,
    type: 'Coding',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Element',
    snapshot: {
      element: [
        { id: 'Coding', path: 'Coding' },
        { id: 'Coding.system', path: 'Coding.system', type: [{ code: 'uri' }] },
        { id: 'Coding.code', path: 'Coding.code', type: [{ code: 'code' }] },
      ],
    },
  };
  const quantitySd: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/Quantity',
    name: 'Quantity',
    status: 'active',
    kind: 'complex-type',
    abstract: false,
    type: 'Quantity',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Element',
    snapshot: {
      element: [
        { id: 'Quantity', path: 'Quantity' },
        { id: 'Quantity.unit', path: 'Quantity.unit', type: [{ code: 'string' }] },
      ],
    },
  };
  const stringSd: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/string',
    name: 'string',
    status: 'active',
    kind: 'primitive-type',
    abstract: false,
    type: 'string',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Element',
    snapshot: {
      element: [
        { id: 'string', path: 'string' },
        { id: 'string.value', path: 'string.value' },
      ],
    },
  };
  const backboneSd: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/BackboneElement',
    name: 'BackboneElement',
    status: 'active',
    kind: 'complex-type',
    abstract: true,
    type: 'BackboneElement',
  };
  const identifierSd: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/Identifier',
    version: '5.0.0',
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
          constraint: [{ key: 'ident-1', severity: 'warning', human: 'ident-1', expression: 'value.exists()' }],
        },
      ],
    },
  };
  const patientSd: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/Patient',
    version: '5.0.0',
    name: 'Patient',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    snapshot: {
      element: [
        {
          id: 'Patient',
          path: 'Patient',
          constraint: [
            { key: 'dom-2', severity: 'error', human: 'dom-2', expression: 'contained.contained.empty()' },
            { key: 'dom-3', severity: 'error', human: 'dom-3', expression: 'contained.exists()' },
          ],
        },
        { id: 'Patient.identifier', path: 'Patient.identifier', type: [{ code: 'Identifier' }] },
        { id: 'Patient.name', path: 'Patient.name', type: [{ code: 'HumanName' }] },
        { id: 'Patient.telecom', path: 'Patient.telecom', type: [{ code: 'ContactPoint' }] },
        { id: 'Patient.address', path: 'Patient.address', type: [{ code: 'Address' }] },
      ],
    },
  };

  it('rejects forbidden profile/root properties while allowing valid logical-model root properties (Fix #84)', async () => {
    const loader = makeLoader({ 'http://hl7.org/fhir/StructureDefinition/CodeableConcept': codeableConcept });

    const rootProfileIssues = await validateSdElementProperties({
      resourceType: 'StructureDefinition',
      url: 'http://example.org/sd-root-profile',
      name: 'SdRootProfile',
      status: 'draft',
      kind: 'complex-type',
      abstract: false,
      type: 'CodeableConcept',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/CodeableConcept',
      derivation: 'constraint',
      differential: {
        element: [{
          path: 'CodeableConcept',
          contentReference: '#CodeableConcept',
          meaningWhenMissing: 'means nothing',
          orderMeaning: 'ordered',
          condition: ['ele-1'],
          isModifier: true,
          isModifierReason: 'because',
          isSummary: true,
        }],
      },
      snapshot: {
        element: [{ path: 'Patient.active', meaningWhenMissing: 'inherited snapshot property should be ignored' }],
      },
    }, 'R5', loader);

    expect(rootProfileIssues.map(i => i.code)).toEqual([
      'sd-profile-meaning-when-missing',
      'sd-root-property-content-reference',
      'sd-root-property-condition',
      'sd-root-property-order-meaning',
      'sd-root-property-is-modifier',
      'sd-root-property-is-modifier-reason',
      'sd-root-property-is-summary',
    ]);
    expect(mapToHl7IssueType('sd-profile-meaning-when-missing')).toBe('not-found');
    expect(mapToHl7IssueType('sd-root-property-order-meaning')).toBe('invalid');

    const rootLogicalIssues = await validateSdElementProperties({
      resourceType: 'StructureDefinition',
      url: 'http://example.org/sd-root-logical',
      name: 'SdRootLogical',
      status: 'draft',
      kind: 'logical',
      abstract: false,
      type: 'RootTestLogical',
      derivation: 'specialization',
      differential: {
        element: [{
          path: 'RootTestLogical',
          contentReference: '#RootTestLogical',
          meaningWhenMissing: 'allowed in logical',
          orderMeaning: 'allowed in logical',
          condition: ['ele-1'],
          isModifier: true,
          isModifierReason: 'allowed in logical',
          isSummary: true,
        }],
      },
    }, 'R5', loader);
    expect(rootLogicalIssues.map(i => i.code)).toEqual([
      'sd-root-property-content-reference',
      'sd-root-property-condition',
    ]);

    const extensionBase: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/StructureDefinition/Extension',
      name: 'Extension',
      status: 'active',
      kind: 'complex-type',
      abstract: false,
      type: 'Extension',
      snapshot: { element: [{ id: 'Extension', path: 'Extension', isModifier: false }] },
    };
    const extLoader = makeLoader({
      'http://hl7.org/fhir/StructureDefinition/Extension': extensionBase,
    });
    const modifierExtensionIssues = await validateSdElementProperties({
      resourceType: 'StructureDefinition',
      url: 'http://example.org/sd-root-extension',
      name: 'SdRootExtension',
      status: 'draft',
      kind: 'complex-type',
      abstract: false,
      type: 'Extension',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Extension',
      derivation: 'constraint',
      differential: {
        element: [{
          path: 'Extension',
          meaningWhenMissing: 'the default applies',
          isModifier: true,
          isModifierReason: 'because the root says so',
        }],
      },
    }, 'R5', extLoader);
    expect(modifierExtensionIssues).toEqual([]);
  });

  it('checks concrete vs abstract parent element types in logical models and specializations (Fix #85)', async () => {
    const childTypeTarget: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/ChildTypeTarget',
      name: 'ChildTypeTarget',
      status: 'draft',
      kind: 'logical',
      abstract: false,
      type: 'http://example.org/ChildTypeTarget',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Base',
      derivation: 'specialization',
      differential: {
        element: [
          { path: 'ChildTypeTarget' },
          { path: 'ChildTypeTarget.name', type: [{ code: 'string' }] },
        ],
      },
    };
    const loader = makeLoader({
      'http://hl7.org/fhir/StructureDefinition/Base': coreBase,
      'http://hl7.org/fhir/StructureDefinition/Element': coreElement,
      'http://hl7.org/fhir/StructureDefinition/Coding': codingSd,
      'http://hl7.org/fhir/StructureDefinition/Quantity': quantitySd,
      'http://hl7.org/fhir/StructureDefinition/string': stringSd,
      'http://hl7.org/fhir/StructureDefinition/BackboneElement': backboneSd,
      'http://example.org/ChildTypeTarget': childTypeTarget,
    });

    const issues = await validateSdChildElementTypes({
      resourceType: 'StructureDefinition',
      url: 'http://example.org/ChildType',
      name: 'ChildType',
      status: 'draft',
      kind: 'logical',
      abstract: false,
      type: 'http://example.org/ChildType',
      derivation: 'specialization',
      differential: {
        element: [
          { path: 'ChildType' },
          { path: 'ChildType.group', type: [{ code: 'BackboneElement' }] },
          { path: 'ChildType.group.anything', type: [{ code: 'string' }] },
          { path: 'ChildType.code', type: [{ code: 'Coding' }] },
          { path: 'ChildType.code.system' },
          { path: 'ChildType.code.priority', type: [{ code: 'integer' }] },
          { path: 'ChildType.value[x]', type: [{ code: 'Quantity' }, { code: 'string' }] },
          { path: 'ChildType.value[x].extension' },
          { path: 'ChildType.value[x].unit' },
          { path: 'ChildType.other', type: [{ code: 'http://example.org/ChildTypeTarget' }] },
          { path: 'ChildType.other.name' },
          { path: 'ChildType.other.bogus', type: [{ code: 'string' }] },
        ],
      },
    }, 'R5', loader);

    expect(issues.map(i => [i.path, i.code])).toEqual([
      ['StructureDefinition.differential.element[5]', 'sd-concrete-parent-unknown-child'],
      ['StructureDefinition.differential.element[8]', 'sd-concrete-parent-unknown-child'],
      ['StructureDefinition.differential.element[11]', 'sd-concrete-parent-unknown-child'],
    ]);
    expect(issues[0].message).toContain('ChildType.code.priority');
    expect(issues[1].message).toContain('type string of its parent element ChildType.value[x]');
    expect(issues[2].message).toContain('ChildTypeTarget');
    expect(mapToHl7IssueType('sd-concrete-parent-unknown-child')).toBe('invalid');
  });

  it('detects constraint key expression conflicts and validates imposed constraint sources (Fix #86)', async () => {
    const imposeTarget: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/impose-target',
      name: 'ImposeTarget',
      status: 'draft',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      differential: {
        element: [
          {
            path: 'Patient.identifier',
            constraint: [{ key: 'imp-1', severity: 'error', human: 'sys', expression: 'system.exists()', source: 'http://example.org/impose-target' }],
          },
          {
            path: 'Patient.address',
            constraint: [{ key: 'imp-3', severity: 'error', human: 'country', expression: 'country.exists()', source: 'http://example.org/impose-target' }],
          },
        ],
      },
    };
    const loader = makeLoader({
      'http://hl7.org/fhir/StructureDefinition/Patient': patientSd,
      'http://hl7.org/fhir/StructureDefinition/Identifier': identifierSd,
      'http://hl7.org/fhir/StructureDefinition/Element': coreElement,
      'http://example.org/impose-target': imposeTarget,
    });

    const dupIssues = await validateSdConstraints({
      resourceType: 'StructureDefinition',
      url: 'http://example.org/profile-multiple-inv',
      name: 'ProfileMultipleInv',
      status: 'draft',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
      derivation: 'constraint',
      differential: {
        element: [
          {
            path: 'Patient',
            constraint: [
              { key: 'dom-2', severity: 'error', human: 'copied', expression: 'contained.contained.empty()' },
              { key: 'dom-3', severity: 'error', human: 'changed', expression: 'contained.something()' },
            ],
          },
          {
            path: 'Patient.identifier',
            constraint: [
              {
                key: 'ele-1',
                severity: 'error',
                human: 'copied',
                expression: 'hasValue() or (children().count() > id.count())',
                source: 'http://example.org/profile-multiple-inv',
              },
              {
                key: 'ident-1',
                severity: 'warning',
                human: 'changed',
                expression: 'value.exists() and value.hasValue()',
                source: 'http://example.org/profile-multiple-inv',
              },
            ],
          },
          {
            path: 'Patient.name',
            constraint: [{ key: 'e-1', severity: 'warning', human: 'first', expression: 'family.exists()' }],
          },
          {
            path: 'Patient.address',
            constraint: [{ key: 'e-1', severity: 'warning', human: 'second', expression: 'country.exists()' }],
          },
        ],
      },
    }, 'R5', loader);

    expect(dupIssues.map(i => [i.path, i.code])).toEqual([
      ['StructureDefinition.differential.element[0].constraint[1]', 'sd-constraint-key-conflict'],
      ['StructureDefinition.differential.element[1].constraint[1]', 'sd-constraint-key-conflict'],
      ['StructureDefinition.differential.element[3].constraint[0]', 'sd-constraint-key-conflict'],
    ]);

    const imposeIssues = await validateSdConstraints({
      resourceType: 'StructureDefinition',
      url: 'http://example.org/impose-source',
      name: 'ImposeSource',
      status: 'draft',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
      derivation: 'constraint',
      extension: [
        { url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-imposeProfile', valueCanonical: 'http://example.org/impose-target' },
        { url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-imposeProfile', valueCanonical: 'http://example.org/impose-missing' },
      ],
      differential: {
        element: [
          { path: 'Patient.identifier', constraint: [{ key: 'imp-1', severity: 'error', human: 'sys', expression: 'system.exists()', source: 'http://example.org/impose-target' }] },
          { path: 'Patient.name', constraint: [{ key: 'imp-2', severity: 'error', human: 'text', expression: 'text.exists()', source: 'http://example.org/impose-other' }] },
          { path: 'Patient.telecom', constraint: [{ key: 'imp-4', severity: 'error', human: 'sys', expression: 'system.exists()', source: 'http://example.org/impose-missing' }] },
          { path: 'Patient.address', constraint: [{ key: 'imp-3', severity: 'error', human: 'country', expression: 'city.exists()', source: 'http://example.org/impose-target' }] },
        ],
      },
    }, 'R5', loader);

    expect(imposeIssues.map(i => [i.path, i.code, i.severity])).toEqual([
      ['StructureDefinition.differential.element[1].constraint[0]', 'sd-constraint-source-invalid', 'error'],
      ['StructureDefinition.differential.element[2].constraint[0]', 'sd-constraint-impose-source-not-found', 'warning'],
      ['StructureDefinition.differential.element[3].constraint[0]', 'sd-constraint-impose-source-mismatch', 'error'],
    ]);
    expect(mapToHl7IssueType('sd-constraint-key-conflict')).toBe('invalid');
    expect(mapToHl7IssueType('sd-constraint-source-invalid')).toBe('invalid');
    expect(mapToHl7IssueType('sd-constraint-impose-source-not-found')).toBe('not-found');
    expect(mapToHl7IssueType('sd-constraint-impose-source-mismatch')).toBe('invalid');
  });

  it('emits R5+ pattern discriminator deprecation warnings without affecting R4 (Fix #87)', () => {
    const sd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/pattern-slice',
      name: 'PatternSlice',
      status: 'draft',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      differential: {
        element: [
          { path: 'Patient' },
          { path: 'Patient.identifier', slicing: { discriminator: [{ type: 'pattern', path: 'type' }], rules: 'open' } },
        ],
      },
    };
    const r5Issues = validateSdSlicingDiscriminators(sd, 'R5');
    expect(r5Issues.map(i => [i.severity, i.path, mapToHl7IssueType(i.code)])).toEqual([
      ['warning', 'StructureDefinition.differential.element[1].slicing.discriminator[0].type', 'business-rule'],
      ['warning', 'StructureDefinition.differential.element[1].slicing.discriminator[0]', 'business-rule'],
    ]);
    expect(validateSdSlicingDiscriminators(sd, 'R4')).toEqual([]);
  });

  it('validates targetProfile narrowing against base profile derivation, imposition, and compliance (Fix #88)', async () => {
    const miDefnBase: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/test/StructureDefinition/mi-defn-base',
      name: 'BaseDefn',
      status: 'draft',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
      derivation: 'constraint',
    };
    const miDefnDerived: StructureDefinition = {
      ...miDefnBase,
      url: 'http://hl7.org/fhir/test/StructureDefinition/mi-defn-derived',
      name: 'DerivedDefn',
      baseDefinition: miDefnBase.url,
    };
    const miDefnImposed: StructureDefinition = {
      ...miDefnBase,
      url: 'http://hl7.org/fhir/test/StructureDefinition/mi-defn-imposed',
      name: 'ImposedDefn',
      extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-imposeProfile', valueCanonical: miDefnBase.url }],
    };
    const miDefnComplies: StructureDefinition = {
      ...miDefnBase,
      url: 'http://hl7.org/fhir/test/StructureDefinition/mi-defn-complies',
      name: 'CompliesDefn',
      extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-compliesWithProfile', valueCanonical: miDefnBase.url }],
    };
    const miDefnDistinct: StructureDefinition = {
      ...miDefnBase,
      url: 'http://hl7.org/fhir/test/StructureDefinition/mi-defn-distinct',
      name: 'DistinctDefn',
    };
    const miUseBase: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/test/StructureDefinition/mi-use-base',
      name: 'UseBase',
      status: 'draft',
      kind: 'resource',
      abstract: false,
      type: 'Observation',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Observation',
      derivation: 'constraint',
      differential: {
        element: [{ path: 'Observation.subject', type: [{ code: 'Reference', targetProfile: [miDefnBase.url] }] }],
      },
    };
    const loader = makeLoader({
      'http://hl7.org/fhir/StructureDefinition/Patient': patientSd,
      [miDefnBase.url]: miDefnBase,
      [miDefnDerived.url]: miDefnDerived,
      [miDefnImposed.url]: miDefnImposed,
      [miDefnComplies.url]: miDefnComplies,
      [miDefnDistinct.url]: miDefnDistinct,
      [miUseBase.url]: miUseBase,
    });

    const makeUseProfile = (targetUrl: string): StructureDefinition => ({
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/test/StructureDefinition/mi-use-test',
      name: 'UseTest',
      status: 'draft',
      kind: 'resource',
      abstract: false,
      type: 'Observation',
      baseDefinition: miUseBase.url,
      derivation: 'constraint',
      differential: {
        element: [{ path: 'Observation.subject', type: [{ code: 'Reference', targetProfile: [targetUrl] }] }],
      },
    });

    const distinctIssues = await validateSdTargetProfileNarrowing(makeUseProfile(miDefnDistinct.url), 'R5', loader);
    expect(distinctIssues.map(i => [i.code, i.severity, mapToHl7IssueType(i.code)])).toEqual([
      ['sd-snapshot-error-incompatible-target-profile', 'error', 'exception'],
    ]);
    expect(await validateSdTargetProfileNarrowing(makeUseProfile(miDefnDerived.url), 'R5', loader)).toEqual([]);
    expect(await validateSdTargetProfileNarrowing(makeUseProfile(miDefnImposed.url), 'R5', loader)).toEqual([]);
    expect(await validateSdTargetProfileNarrowing(makeUseProfile(miDefnComplies.url), 'R5', loader)).toEqual([]);
    expect(await validateSdTargetProfileNarrowing(makeUseProfile('http://example.org/unresolved'), 'R5', loader)).toEqual([]);
  });

  it('resolves contained #id StructureDefinition targetProfiles (Fix #89)', async () => {
    const parentProfile: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/patient-contained-org-profile',
      name: 'PatientContainedOrgProfile',
      status: 'draft',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      contained: [{
        resourceType: 'StructureDefinition',
        id: 'gp',
        url: 'http://example.org/org-gp',
        name: 'OrgGp',
        status: 'draft',
        kind: 'resource',
        abstract: false,
        type: 'Organization',
      }] as never,
      snapshot: {
        element: [{
          id: 'Patient.generalPractitioner',
          path: 'Patient.generalPractitioner',
          type: [{ code: 'Reference', targetProfile: ['#gp'] }],
        }],
      },
    };
    expect(isProfiledCanonical('#gp')).toBe(true);
    const resolved = resolveNormalizedContainedProfile('#gp', parentProfile, parentProfile);
    expect(resolved?.type).toBe('Organization');
    const resolver = await prepareTargetProfileTypes(parentProfile, 'R5', async () => null);
    const refType = parentProfile.snapshot!.element![0].type![0];
    expect(resolver('#gp', refType)).toBe('Organization');
  });
});
