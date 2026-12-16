import { describe, expect, it, vi } from 'vitest';
import { ReferenceTargetValidator } from '../reference-target-validator.js';
import type { StructureDefinitionLoader } from '../../core/structure-definition-loader.js';
import type { StructureDefinition } from '../../core/structure-definition-types.js';
import { SnapshotElementMerger } from '../../core/snapshot-element-merger.js';
import { createStructuralValidatorComponents } from '../../core/executors/structural-validator-components.js';
import { StructuralValidationPipeline } from '../../core/executors/structural-validation-pipeline.js';
import { mapToHl7IssueType } from '../../core/operation-outcome-issue-mapping.js';

function makeEncounterProfile(aggregation?: string[]): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url: 'http://example.org/StructureDefinition/test-encounter',
    name: 'TestEncounter',
    status: 'draft',
    kind: 'resource',
    abstract: false,
    type: 'Encounter',
    snapshot: {
      element: [
        { id: 'Encounter', path: 'Encounter' },
        {
          id: 'Encounter.subject',
          path: 'Encounter.subject',
          type: [{
            code: 'Reference',
            targetProfile: ['http://hl7.org/fhir/StructureDefinition/Patient'],
            ...(aggregation ? { aggregation } : {}),
          }],
        },
      ],
    },
  };
}

describe('Reference aggregation mode enforcement', () => {
  const validator = new ReferenceTargetValidator();

  it('rejects external, contained, and missing-entry references when aggregation is bundled', () => {
    const profile = makeEncounterProfile(['bundled']);
    const standalone = {
      resourceType: 'Encounter',
      status: 'planned',
      subject: { reference: 'Patient/p1' },
    };
    const standaloneIssues = validator.validate(standalone, profile);
    expect(standaloneIssues).toHaveLength(1);
    expect(standaloneIssues[0]).toMatchObject({
      code: 'reference-aggregation-invalid',
      severity: 'error',
      path: 'Encounter.subject',
    });
    expect(mapToHl7IssueType(standaloneIssues[0].code)).toBe('structure');

    const bundleWithoutTarget = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [{ fullUrl: 'http://example.org/Encounter/1', resource: standalone }],
    };
    expect(validator.validate(standalone, profile, undefined, undefined, bundleWithoutTarget)).toHaveLength(1);

    const containedEncounter = {
      resourceType: 'Encounter',
      status: 'planned',
      subject: { reference: '#p1' },
    };
    const containedIssues = validator.validate(containedEncounter, profile);
    expect(containedIssues).toHaveLength(1);
    expect(containedIssues[0].code).toBe('reference-aggregation-invalid');
  });

  it('accepts bundled relative and urn:uuid references when target entry exists in enclosingBundle', () => {
    const profile = makeEncounterProfile(['bundled']);
    const encounterRel = { resourceType: 'Encounter', status: 'planned', subject: { reference: 'Patient/p1' } };
    const bundleRel = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [
        { fullUrl: 'http://example.org/Encounter/1', resource: encounterRel },
        { fullUrl: 'http://example.org/Patient/p1', resource: { resourceType: 'Patient', id: 'p1' } },
      ],
    };
    expect(validator.validate(encounterRel, profile, undefined, undefined, bundleRel)).toHaveLength(0);

    const encounterUuid = { resourceType: 'Encounter', status: 'planned', subject: { reference: 'urn:uuid:11111111-1111-1111-1111-111111111111' } };
    const bundleUuid = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [
        { fullUrl: 'http://example.org/Encounter/1', resource: encounterUuid },
        { fullUrl: 'urn:uuid:11111111-1111-1111-1111-111111111111', resource: { resourceType: 'Patient', id: 'p1' } },
      ],
    };
    expect(validator.validate(encounterUuid, profile, undefined, undefined, bundleUuid)).toHaveLength(0);
  });

  it('enforces contained-only aggregation', () => {
    const profile = makeEncounterProfile(['contained']);
    const validContained = {
      resourceType: 'Encounter',
      status: 'planned',
      contained: [{ resourceType: 'Patient', id: 'p1' }],
      subject: { reference: '#p1' },
    };
    expect(validator.validate(validContained, profile)).toHaveLength(0);

    const external = { resourceType: 'Encounter', status: 'planned', subject: { reference: 'Patient/p1' } };
    expect(validator.validate(external, profile).map(i => i.code)).toContain('reference-aggregation-invalid');

    const bundled = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [
        { fullUrl: 'http://example.org/Encounter/1', resource: external },
        { fullUrl: 'http://example.org/Patient/p1', resource: { resourceType: 'Patient', id: 'p1' } },
      ],
    };
    expect(validator.validate(external, profile, undefined, undefined, bundled).map(i => i.code)).toContain('reference-aggregation-invalid');
  });

  it('allows both external and bundled references for referenced mode, while rejecting contained', () => {
    const profile = makeEncounterProfile(['referenced']);
    const external = { resourceType: 'Encounter', status: 'planned', subject: { reference: 'Patient/p1' } };
    const bundled = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [
        { fullUrl: 'http://example.org/Encounter/1', resource: external },
        { fullUrl: 'http://example.org/Patient/p1', resource: { resourceType: 'Patient', id: 'p1' } },
      ],
    };
    expect(validator.validate(external, profile)).toHaveLength(0);
    expect(validator.validate(external, profile, undefined, undefined, bundled)).toHaveLength(0);

    const contained = {
      resourceType: 'Encounter',
      status: 'planned',
      contained: [{ resourceType: 'Patient', id: 'p1' }],
      subject: { reference: '#p1' },
    };
    expect(validator.validate(contained, profile).map(i => i.code)).toContain('reference-aggregation-invalid');
  });

  it('allows multiple aggregation modes and ignores unrestricted or identifier-only references', () => {
    const multiProfile = makeEncounterProfile(['contained', 'bundled']);
    const contained = {
      resourceType: 'Encounter',
      status: 'planned',
      contained: [{ resourceType: 'Patient', id: 'p1' }],
      subject: { reference: '#p1' },
    };
    const external = { resourceType: 'Encounter', status: 'planned', subject: { reference: 'Patient/p1' } };
    const bundled = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [
        { fullUrl: 'http://example.org/Encounter/1', resource: external },
        { fullUrl: 'http://example.org/Patient/p1', resource: { resourceType: 'Patient', id: 'p1' } },
      ],
    };
    expect(validator.validate(contained, multiProfile)).toHaveLength(0);
    expect(validator.validate(external, multiProfile, undefined, undefined, bundled)).toHaveLength(0);
    expect(validator.validate(external, multiProfile).map(i => i.code)).toContain('reference-aggregation-invalid');

    const logicalOnly = { resourceType: 'Encounter', status: 'planned', subject: { identifier: { system: 'urn:oid:1.2.3', value: '42' } } };
    expect(validator.validate(logicalOnly, multiProfile)).toHaveLength(0);
    expect(validator.validate(external, makeEncounterProfile(undefined))).toHaveLength(0);
  });

  it('preserves diffType.aggregation when SnapshotElementMerger merges constrained Reference types', () => {
    const merger = new SnapshotElementMerger();
    const baseElements = [
      { id: 'Encounter', path: 'Encounter' },
      {
        id: 'Encounter.subject',
        path: 'Encounter.subject',
        type: [{ code: 'Reference', targetProfile: ['http://hl7.org/fhir/StructureDefinition/Patient'] }],
      },
    ];
    const diffElements = [{
      id: 'Encounter.subject',
      path: 'Encounter.subject',
      type: [{
        code: 'Reference',
        targetProfile: ['http://hl7.org/fhir/StructureDefinition/Patient'],
        aggregation: ['bundled'],
      }],
    }];
    const merged = merger.merge(baseElements, diffElements);
    const subject = merged.find(el => el.path === 'Encounter.subject');
    expect(subject?.type?.[0]?.aggregation).toEqual(['bundled']);
  });

  it('respects enforceAggregationOutsideBundles = false for standalone bundled references while still enforcing inside a Bundle', () => {
    const profile = makeEncounterProfile(['bundled']);
    const encounter = { resourceType: 'Encounter', status: 'planned', subject: { reference: 'Patient/p1' } };
    expect(validator.validate(encounter, profile, undefined, undefined, undefined, false)).toEqual([]);

    const bundleWithoutTarget = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [{ fullUrl: 'http://example.org/Encounter/1', resource: encounter }],
    };
    expect(validator.validate(encounter, profile, undefined, undefined, bundleWithoutTarget, false).map(i => i.code))
      .toContain('reference-aggregation-invalid');
  });

  it('enforces bundled outside bundles by default in R4, relaxes in R5, and respects explicit overrides', async () => {
    const profile = makeEncounterProfile(['bundled']);
    profile.snapshot!.element.push({ id: 'Encounter.status', path: 'Encounter.status', type: [{ code: 'code' }] });
    const encounter = { resourceType: 'Encounter', status: 'planned', subject: { reference: 'Patient/aggregated' } };
    const sdLoader = {
      loadProfile: vi.fn(async () => profile),
      getBaseResourceType: vi.fn(() => undefined),
    } as unknown as StructureDefinitionLoader;
    const pipeline = new StructuralValidationPipeline(sdLoader, createStructuralValidatorComponents(sdLoader, {}));

    const r4Default = await pipeline.validate({ resource: encounter, resourceType: 'Encounter', profileUrl: profile.url, fhirVersion: 'R4' });
    expect(r4Default.map(i => i.code)).toContain('reference-aggregation-invalid');

    const r5Default = await pipeline.validate({ resource: encounter, resourceType: 'Encounter', profileUrl: profile.url, fhirVersion: 'R5' });
    expect(r5Default.map(i => i.code)).not.toContain('reference-aggregation-invalid');

    const r5Strict = await pipeline.validate({
      resource: encounter,
      resourceType: 'Encounter',
      profileUrl: profile.url,
      fhirVersion: 'R5',
      settings: { enforceAggregationOutsideBundles: true },
    });
    expect(r5Strict.map(i => i.code)).toContain('reference-aggregation-invalid');

    const r4Relaxed = await pipeline.validate({
      resource: encounter,
      resourceType: 'Encounter',
      profileUrl: profile.url,
      fhirVersion: 'R4',
      settings: { enforceAggregationOutsideBundles: false },
    });
    expect(r4Relaxed.map(i => i.code)).not.toContain('reference-aggregation-invalid');
  });
});
