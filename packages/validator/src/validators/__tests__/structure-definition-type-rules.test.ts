import { describe, expect, it } from 'vitest';
import type { StructureDefinition } from '../../core/structure-definition-types.js';
import type { StructureDefinitionLoader } from '../../core/structure-definition-loader.js';
import { mapToHl7IssueType } from '../../core/operation-outcome-issue-mapping.js';
import { StructureDefinitionValidator } from '../structure-definition-validator.js';
import {
  validateSdSlicingDiscriminators,
  validateSdTargetProfileResolution,
  validateSdTypeProfileCompatibility,
} from '../structure-definition-type-rules.js';

function makeBaseSd(overrides: Partial<StructureDefinition> = {}): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url: 'http://example.org/StructureDefinition/test-sd',
    name: 'TestSd',
    status: 'draft',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
    derivation: 'constraint',
    ...overrides,
  };
}

function makeStubLoader(profiles: Record<string, Partial<StructureDefinition>>): StructureDefinitionLoader {
  return {
    loadProfile: async (url: string) => (profiles[url] as StructureDefinition | undefined) ?? null,
  } as unknown as StructureDefinitionLoader;
}

describe('StructureDefinition type, profile, and discriminator rules', () => {
  const validator = new StructureDefinitionValidator();

  it('flags eld-13 duplicate type codes on an element while allowing distinct codes', () => {
    const duplicate = makeBaseSd({
      type: 'HealthcareService',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/HealthcareService',
      differential: {
        element: [{
          id: 'HealthcareService.endpoint',
          path: 'HealthcareService.endpoint',
          type: [
            { code: 'Reference', targetProfile: ['http://example.org/StructureDefinition/a'] },
            { code: 'Reference', targetProfile: ['http://hl7.org/fhir/StructureDefinition/Endpoint'] },
          ],
        }],
      },
    });
    const issues = validator.validate(duplicate);
    const eld13 = issues.filter(i => i.code === 'sd-eld-13-duplicate-type-code');
    expect(eld13).toHaveLength(1);
    expect(eld13[0].severity).toBe('error');
    expect(eld13[0].path).toBe('StructureDefinition.differential.element[0]');
    expect(mapToHl7IssueType(eld13[0].code)).toBe('invariant');

    const distinct = makeBaseSd({
      type: 'Observation',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Observation',
      differential: {
        element: [{
          id: 'Observation.value[x]',
          path: 'Observation.value[x]',
          type: [{ code: 'Quantity' }, { code: 'CodeableConcept' }],
        }],
      },
    });
    expect(validator.validate(distinct).filter(i => i.code === 'sd-eld-13-duplicate-type-code')).toHaveLength(0);
  });

  it('checks type.profile type compatibility (Count vs SimpleQuantity vs Resource)', async () => {
    const loader = makeStubLoader({
      'http://hl7.org/fhir/StructureDefinition/Count': {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/Count',
        version: '4.0.1',
        name: 'Count',
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        type: 'Count',
      },
      'http://hl7.org/fhir/StructureDefinition/Quantity': {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/Quantity',
        version: '4.0.1',
        name: 'Quantity',
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        type: 'Quantity',
      },
      'http://hl7.org/fhir/StructureDefinition/SimpleQuantity': {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/SimpleQuantity',
        version: '4.0.1',
        name: 'SimpleQuantity',
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        type: 'Quantity',
      },
      'http://example.org/StructureDefinition/my-patient': {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/my-patient',
        version: '1.0.0',
        name: 'MyPatient',
        status: 'draft',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
      },
    });

    const badSd = makeBaseSd({
      type: 'Observation',
      differential: {
        element: [{
          id: 'Observation.valueQuantity',
          path: 'Observation.valueQuantity',
          type: [{ code: 'Quantity', profile: ['http://hl7.org/fhir/StructureDefinition/Count'] }],
        }],
      },
    });
    const badIssues = await validateSdTypeProfileCompatibility(badSd, 'R4', loader);
    expect(badIssues).toHaveLength(1);
    expect(badIssues[0]).toMatchObject({
      code: 'sd-type-profile-incompatible',
      severity: 'error',
      path: 'StructureDefinition.differential.element[0].type[0].profile[0]',
    });
    expect(mapToHl7IssueType(badIssues[0].code)).toBe('exception');

    const simpleQtySd = makeBaseSd({
      type: 'Observation',
      differential: {
        element: [{
          id: 'Observation.valueQuantity',
          path: 'Observation.valueQuantity',
          type: [{ code: 'Quantity', profile: ['http://hl7.org/fhir/StructureDefinition/SimpleQuantity'] }],
        }],
      },
    });
    expect(await validateSdTypeProfileCompatibility(simpleQtySd, 'R4', loader)).toHaveLength(0);

    const bundleResourceSd = makeBaseSd({
      type: 'Bundle',
      differential: {
        element: [{
          id: 'Bundle.entry.resource',
          path: 'Bundle.entry.resource',
          type: [{ code: 'Resource', profile: ['http://example.org/StructureDefinition/my-patient'] }],
        }],
      },
    });
    expect(await validateSdTypeProfileCompatibility(bundleResourceSd, 'R4', loader)).toHaveLength(0);
  });

  it('validates slicing.discriminator required path/type and version-specific DiscriminatorType', () => {
    const missingAndBadType = makeBaseSd({
      differential: {
        element: [{
          id: 'Patient.identifier',
          path: 'Patient.identifier',
          slicing: {
            discriminator: [
              { type: 'expression' as never, path: '' },
              { type: 'exists', path: '' },
              { type: 'position' as never, path: 'value' },
            ],
            rules: 'closed',
          },
        }],
      },
    });

    const r4Issues = validateSdSlicingDiscriminators(missingAndBadType, 'R4');
    expect(r4Issues.map(i => i.code)).toEqual([
      'sd-slicing-discriminator-missing-path',
      'sd-slicing-discriminator-invalid-type',
      'sd-snapshot-error-invalid-discriminator-type',
      'sd-slicing-discriminator-missing-path',
      'sd-slicing-discriminator-invalid-type',
      'sd-snapshot-error-invalid-discriminator-type',
    ]);
    expect(mapToHl7IssueType(r4Issues[0].code)).toBe('structure');
    expect(mapToHl7IssueType(r4Issues[1].code)).toBe('code-invalid');
    expect(mapToHl7IssueType(r4Issues[2].code)).toBe('exception');

    const withSnapshot = makeBaseSd({
      snapshot: {
        element: [{
          id: 'Patient.identifier',
          path: 'Patient.identifier',
          slicing: { discriminator: [{ type: 'expression' as never, path: 'value' }], rules: 'closed' },
        }],
      },
    });
    expect(validateSdSlicingDiscriminators(withSnapshot, 'R4').map(i => i.code)).toEqual([
      'sd-slicing-discriminator-invalid-type',
    ]);

    const positionOnly = makeBaseSd({
      differential: {
        element: [{
          id: 'Patient.identifier',
          path: 'Patient.identifier',
          slicing: {
            discriminator: [{ type: 'position' as never, path: 'value' }],
            rules: 'closed',
          },
        }],
      },
    });
    expect(validateSdSlicingDiscriminators(positionOnly, 'R4').map(i => i.code)).toEqual([
      'sd-slicing-discriminator-invalid-type',
      'sd-snapshot-error-invalid-discriminator-type',
    ]);
    expect(validateSdSlicingDiscriminators(positionOnly, 'R5')).toHaveLength(0);
  });

  it('warns when ElementDefinition.type.targetProfile is unresolved without a version-specific sidecar', async () => {
    const loader = makeStubLoader({
      'http://hl7.org/fhir/StructureDefinition/Endpoint': {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/Endpoint',
        type: 'Endpoint',
        status: 'active',
        kind: 'resource',
        abstract: false,
      },
    });
    const sd = makeBaseSd({
      type: 'HealthcareService',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/HealthcareService',
      differential: {
        element: [{
          id: 'HealthcareService.endpoint',
          path: 'HealthcareService.endpoint',
          type: [{
            code: 'Reference',
            targetProfile: [
              'http://example.org/StructureDefinition/missing-endpoint',
              'http://hl7.org/fhir/StructureDefinition/Endpoint',
            ],
          }],
        }],
      },
    });

    const issues = await validateSdTargetProfileResolution(sd, 'R4', loader);
    expect(issues.map(i => ({ code: i.code, severity: i.severity, path: i.path, hl7: mapToHl7IssueType(i.code) }))).toEqual([
      {
        code: 'sd-target-profile-unresolved',
        severity: 'warning',
        path: 'StructureDefinition.differential.element[0].type[0].targetProfile[0]',
        hl7: 'exception',
      },
      {
        code: 'sd-target-profile-base-check-skipped',
        severity: 'warning',
        path: 'StructureDefinition.differential.element[0]',
        hl7: 'business-rule',
      },
    ]);
  });
});
