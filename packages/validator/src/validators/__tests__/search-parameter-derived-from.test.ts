import { describe, expect, it } from 'vitest';
import type { StructureDefinitionLoader } from '../../core/structure-definition-loader';
import { validateSearchParameter } from '../search-parameter-validator';

const stubLoader = {
  loadProfile: async () => ({
    resourceType: 'StructureDefinition',
    snapshot: {
      element: [
        { id: 'Organization', path: 'Organization' },
        { id: 'Organization.name', path: 'Organization.name' },
      ],
    },
  }),
} as unknown as StructureDefinitionLoader;

describe('validateSearchParameter derivedFrom checks', () => {
  it('flags mismatched base resource type and incompatible expression against derivedFrom SearchParameter', async () => {
    const issues = await validateSearchParameter(
      {
        resourceType: 'SearchParameter',
        derivedFrom: 'http://hl7.org/fhir/SearchParameter/Location-address-country',
        base: ['Organization'],
        expression: 'Organization.address.country',
      },
      'R5',
      stubLoader,
      async canonical => canonical === 'http://hl7.org/fhir/SearchParameter/Location-address-country'
        ? {
            resourceType: 'SearchParameter',
            url: canonical,
            base: ['Location'],
            expression: 'Location.address.country',
          }
        : null,
    );

    expect(issues).toContainEqual(expect.objectContaining({
      code: 'business-rule-searchparam-derived-base-mismatch',
      severity: 'error',
      path: 'SearchParameter',
    }));
    expect(issues).toContainEqual(expect.objectContaining({
      code: 'business-rule-searchparam-derived-expression-incompatible',
      severity: 'warning',
      path: 'SearchParameter',
    }));
  });

  it('passes when base is included in derivedFrom and expression shares the same root', async () => {
    const issues = await validateSearchParameter(
      {
        resourceType: 'SearchParameter',
        derivedFrom: 'http://hl7.org/fhir/SearchParameter/Organization-name',
        base: ['Organization'],
        expression: 'Organization.name',
      },
      'R5',
      stubLoader,
      async () => ({
        resourceType: 'SearchParameter',
        url: 'http://hl7.org/fhir/SearchParameter/Organization-name',
        base: ['Organization'],
        expression: 'Organization.name',
      }),
    );

    expect(issues.filter(i => i.code?.startsWith('business-rule-searchparam-derived-'))).toEqual([]);
  });

  it('allows any concrete base when derivedFrom targets Resource or DomainResource', async () => {
    const issues = await validateSearchParameter(
      {
        resourceType: 'SearchParameter',
        derivedFrom: 'http://hl7.org/fhir/SearchParameter/Resource-id',
        base: ['Organization'],
        expression: 'Organization.id',
      },
      'R5',
      stubLoader,
      async () => ({
        resourceType: 'SearchParameter',
        url: 'http://hl7.org/fhir/SearchParameter/Resource-id',
        base: ['Resource'],
        expression: 'Resource.id',
      }),
    );

    expect(issues.filter(i => i.code === 'business-rule-searchparam-derived-base-mismatch')).toEqual([]);
  });

  it('flags mismatched type against derivedFrom SearchParameter (sp-diff-type)', async () => {
    const issues = await validateSearchParameter(
      {
        resourceType: 'SearchParameter',
        derivedFrom: 'http://hl7.org/fhir/SearchParameter/Organization-name',
        base: ['Organization'],
        type: 'token',
        expression: 'Organization.name | Organization.alias',
      },
      'R4',
      stubLoader,
      async () => ({
        resourceType: 'SearchParameter',
        url: 'http://hl7.org/fhir/SearchParameter/Organization-name',
        base: ['Organization'],
        type: 'string',
        expression: 'Organization.name | Organization.alias',
      }),
    );

    expect(issues).toContainEqual(expect.objectContaining({
      code: 'business-rule-searchparam-derived-type-mismatch',
      severity: 'error',
      path: 'SearchParameter',
    }));
  });

  it('flags dropped union branch in derived expression (sp-diff-expression)', async () => {
    const issues = await validateSearchParameter(
      {
        resourceType: 'SearchParameter',
        derivedFrom: 'http://hl7.org/fhir/SearchParameter/Organization-name',
        base: ['Organization'],
        type: 'string',
        expression: 'Organization.name',
      },
      'R4',
      stubLoader,
      async () => ({
        resourceType: 'SearchParameter',
        url: 'http://hl7.org/fhir/SearchParameter/Organization-name',
        base: ['Organization'],
        type: 'string',
        expression: 'Organization.name | Organization.alias',
      }),
    );

    expect(issues).toContainEqual(expect.objectContaining({
      code: 'business-rule-searchparam-derived-expression-incompatible',
      severity: 'warning',
      path: 'SearchParameter',
    }));
  });

  it('flags invalid root resource type in expression alongside derived base mismatch (sp-diff-base)', async () => {
    const patientLoader = {
      loadProfile: async () => ({
        resourceType: 'StructureDefinition',
        snapshot: {
          element: [
            { id: 'Patient', path: 'Patient' },
            { id: 'Patient.name', path: 'Patient.name' },
          ],
        },
      }),
    } as unknown as StructureDefinitionLoader;

    const issues = await validateSearchParameter(
      {
        resourceType: 'SearchParameter',
        derivedFrom: 'http://hl7.org/fhir/SearchParameter/Organization-name',
        base: ['Patient'],
        type: 'string',
        expression: 'Organization.name | Organization.alias',
      },
      'R4',
      patientLoader,
      async () => ({
        resourceType: 'SearchParameter',
        url: 'http://hl7.org/fhir/SearchParameter/Organization-name',
        base: ['Organization'],
        type: 'string',
        expression: 'Organization.name | Organization.alias',
      }),
    );

    expect(issues).toContainEqual(expect.objectContaining({
      code: 'searchparam-expression-invalid',
      severity: 'error',
      path: 'SearchParameter.expression',
    }));
    expect(issues).toContainEqual(expect.objectContaining({
      code: 'business-rule-searchparam-derived-base-mismatch',
      severity: 'error',
      path: 'SearchParameter',
    }));
    expect(issues.filter(i => i.code === 'business-rule-searchparam-derived-expression-incompatible')).toEqual([]);
  });

  it('allows narrowing a multi-base derivedFrom expression to the selected base and refining with where()', async () => {
    const issues = await validateSearchParameter(
      {
        resourceType: 'SearchParameter',
        derivedFrom: 'http://hl7.org/fhir/SearchParameter/shared-name',
        base: ['Organization'],
        type: 'string',
        expression: "Organization.name.where(use = 'official')",
      },
      'R4',
      stubLoader,
      async () => ({
        resourceType: 'SearchParameter',
        url: 'http://hl7.org/fhir/SearchParameter/shared-name',
        base: ['Patient', 'Organization'],
        type: 'string',
        expression: 'Patient.name | Organization.name',
      }),
    );

    expect(issues.filter(i => i.code?.startsWith('business-rule-searchparam-derived-'))).toEqual([]);
  });
});
