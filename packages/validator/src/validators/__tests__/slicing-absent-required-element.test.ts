import { describe, expect, it } from 'vitest';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { ProfileSlicingValidation } from '../../core/executors/profile-slicing-validation.js';
import type { StructureDefinition } from '../../core/structure-definition-types.js';
import { dedupeIssues, getValueAtPath } from '../../core/validation-utils.js';
import { SlicingValidator } from '../slicing-validator.js';

function bpProfileWithRequiredSlices(): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/bp',
    version: '4.0.1',
    name: 'observation-bp',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Observation',
    snapshot: {
      element: [
        { id: 'Observation', path: 'Observation', min: 0, max: '*' },
        {
          id: 'Observation.category',
          path: 'Observation.category',
          min: 1,
          max: '*',
          slicing: {
            discriminator: [{ type: 'value', path: 'coding.code' }],
            ordered: false,
            rules: 'open',
          },
        },
        {
          id: 'Observation.category:VSCat',
          path: 'Observation.category',
          sliceName: 'VSCat',
          min: 1,
          max: '1',
        },
        {
          id: 'Observation.category:VSCat.coding.code',
          path: 'Observation.category.coding.code',
          min: 1,
          max: '1',
          fixedCode: 'vital-signs',
        },
        {
          id: 'Observation.component',
          path: 'Observation.component',
          min: 2,
          max: '*',
          slicing: {
            discriminator: [{ type: 'value', path: 'code.coding.code' }],
            ordered: false,
            rules: 'open',
          },
        },
        {
          id: 'Observation.component:SystolicBP',
          path: 'Observation.component',
          sliceName: 'SystolicBP',
          min: 1,
          max: '1',
        },
        {
          id: 'Observation.component:SystolicBP.code.coding.code',
          path: 'Observation.component.code.coding.code',
          min: 1,
          max: '1',
          fixedCode: '8480-6',
        },
        {
          id: 'Observation.component:DiastolicBP',
          path: 'Observation.component',
          sliceName: 'DiastolicBP',
          min: 1,
          max: '1',
        },
        {
          id: 'Observation.component:DiastolicBP.code.coding.code',
          path: 'Observation.component.code.coding.code',
          min: 1,
          max: '1',
          fixedCode: '8462-4',
        },
      ],
    },
  };
}

describe('absent required sliced elements', () => {
  it('emits profile-slice-min-cardinality for required slices even when the parent element has min > 0 and is absent', async () => {
    const profile = bpProfileWithRequiredSlices();
    const observation = { resourceType: 'Observation', status: 'final' };
    const issues = await new ProfileSlicingValidation(new SlicingValidator({ valueSetLoader: null })).validate({
      extensionIssues: [],
      resource: observation,
      structureDef: profile,
      getValueAtPath,
      fhirVersion: 'R4',
    });

    const missingSlices = issues
      .filter(issue => issue.code === 'profile-slice-min-cardinality')
      .map(issue => ({ path: issue.path, sliceName: (issue.details as { sliceName?: string } | undefined)?.sliceName }));
    expect(missingSlices).toEqual([
      { path: 'Observation.category', sliceName: 'VSCat' },
      { path: 'Observation.component', sliceName: 'SystolicBP' },
      { path: 'Observation.component', sliceName: 'DiastolicBP' },
    ]);
  });

  it('keeps structural-cardinality-min beside multiple missing required slices or min > 1, while deduping single-slice min=1', () => {
    const multiMinAndSlices: ValidationIssue[] = [
      {
        aspect: 'structural',
        severity: 'error',
        code: 'structural-cardinality-min',
        path: 'Observation.component',
        message: 'Element Observation.component has too few values: expected at least 2, found 0',
      },
      {
        aspect: 'profile',
        severity: 'error',
        code: 'profile-slice-min-cardinality',
        path: 'Observation.component',
        message: "Slice 'SystolicBP' minimum cardinality not met: expected at least 1, found 0",
        details: { sliceName: 'SystolicBP' },
      },
      {
        aspect: 'profile',
        severity: 'error',
        code: 'profile-slice-min-cardinality',
        path: 'Observation.component',
        message: "Slice 'DiastolicBP' minimum cardinality not met: expected at least 1, found 0",
        details: { sliceName: 'DiastolicBP' },
      },
    ];
    expect(dedupeIssues(multiMinAndSlices).map(issue => issue.code)).toEqual([
      'structural-cardinality-min',
      'profile-slice-min-cardinality',
      'profile-slice-min-cardinality',
    ]);

    const singleSliceMinOne: ValidationIssue[] = [
      {
        aspect: 'structural',
        severity: 'error',
        code: 'structural-cardinality-min',
        path: 'Observation.category',
        message: 'Element Observation.category has too few values: expected at least 1, found 0',
      },
      {
        aspect: 'profile',
        severity: 'error',
        code: 'profile-slice-min-cardinality',
        path: 'Observation.category',
        message: "Slice 'VSCat' minimum cardinality not met: expected at least 1, found 0",
        details: { sliceName: 'VSCat' },
      },
    ];
    expect(dedupeIssues(singleSliceMinOne).map(issue => issue.code)).toEqual([
      'profile-slice-min-cardinality',
    ]);
  });
});
