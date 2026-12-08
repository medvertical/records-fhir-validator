/**
 * Unit Tests for Profile Executor
 * 
 * Task 18.6: Add missing tests to reach coverage gates
 * 
 * Tests profile validation:
 * - StructureDefinition conformance
 * - Extension validation
 * - Slicing validation
 * - Profile constraint validation
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ProfileExecutor, type ProfileValidationContext } from '../profile-executor';
import type { StructureDefinition, ElementDefinition } from '../../structure-definition-types';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { getValueAtPath as resolveValidationPath } from '../../validation-utils';

// Mock dependencies
vi.mock('../../../../validators/extension-validator', () => ({
  ExtensionValidator: vi.fn().mockImplementation(() => ({
    validateExtensions: vi.fn().mockResolvedValue([])
  }))
}));

vi.mock('../../../../validators/slicing-validator', () => ({
  SlicingValidator: vi.fn().mockImplementation(() => ({
    validateSlicing: vi.fn().mockResolvedValue([])
  }))
}));

vi.mock('../../../../validators/constraint-validator', () => ({
  ConstraintValidator: vi.fn().mockImplementation(() => ({
    validate: vi.fn().mockResolvedValue([])
  }))
}));

vi.mock('../../../logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

describe('ProfileExecutor', () => {
  let executor: ProfileExecutor;
  let mockContext: ProfileValidationContext;
  let mockStructureDef: StructureDefinition;
  let mockExtensionValidator: any;
  let mockSlicingValidator: any;
  let mockConstraintValidator: any;

  beforeEach(async () => {
    const { ExtensionValidator } = await import('../../../validators/extension-validator');
    const { SlicingValidator } = await import('../../../validators/slicing-validator');
    const { ConstraintValidator } = await import('../../../validators/constraint-validator');

    mockExtensionValidator = new ExtensionValidator();
    mockSlicingValidator = new SlicingValidator();
    mockConstraintValidator = new ConstraintValidator();

    executor = new ProfileExecutor(mockExtensionValidator, mockSlicingValidator, mockConstraintValidator);
    
    mockStructureDef = {
      id: 'test-structure',
      url: 'http://test.org/StructureDefinition/Test',
      type: 'Patient',
      snapshot: {
        element: [
          {
            path: 'Patient',
            min: 1,
            max: '1'
          } as ElementDefinition,
          {
            path: 'Patient.identifier',
            min: 0,
            max: '*',
            slicing: {
              discriminator: [{
                type: 'value',
                path: 'system'
              }],
              rules: 'open'
            }
          } as ElementDefinition
        ]
      }
    };

    mockContext = {
      resource: {
        resourceType: 'Patient',
        id: 'test-001',
        identifier: [
          {
            system: 'http://example.org/ssn',
            value: '123-45-6789'
          }
        ]
      },
      resourceType: 'Patient',
      profileUrl: 'http://test.org/StructureDefinition/Test',
      fhirVersion: 'R4',
      structureDef: mockStructureDef,
      strictMode: false,
      getValueAtPath: (resource: any, path: string) => {
        const parts = path.split('.');
        let value = resource;
        for (const part of parts.slice(1)) {
          value = value?.[part];
        }
        return value;
      }
    };
  });

  describe('validate', () => {
    it('should return empty array for valid profile conformance', async () => {
      const issues = await executor.validate(mockContext);
      expect(issues).toEqual([]);
    });

    it('should validate extensions', async () => {
      const extensionIssues: ValidationIssue[] = [{
        id: 'extension-error-1',
        aspect: 'profile',
        severity: 'error',
        code: 'extension-invalid',
        message: 'Invalid extension',
        path: 'Patient.extension[0]',
        timestamp: new Date()
      }];

      mockExtensionValidator.validateExtensions = vi.fn().mockResolvedValue(extensionIssues);

      const issues = await executor.validate(mockContext);
      expect(issues).toEqual(extensionIssues);
    });

    it('should pass correct parameters to extension validator', async () => {
      const validateExtensionsSpy = vi.fn().mockResolvedValue([]);
      mockExtensionValidator.validateExtensions = validateExtensionsSpy;

      await executor.validate(mockContext);
      
      expect(validateExtensionsSpy).toHaveBeenCalledWith(
        mockContext.resource,
        mockStructureDef,
        {
          resource: mockContext.resource,
          profileSD: mockStructureDef,
          strictMode: mockContext.strictMode,
          fhirVersion: mockContext.fhirVersion,
          profileUrl: mockContext.profileUrl,
          getValueAtPath: mockContext.getValueAtPath
        }
      );
    });

    it('should validate slicing for elements with slicing definition', async () => {
      const slicingIssues: ValidationIssue[] = [{
        id: 'slicing-error-1',
        aspect: 'profile',
        severity: 'error',
        code: 'slicing-violation',
        message: 'Slicing constraint violated',
        path: 'Patient.identifier',
        timestamp: new Date()
      }];

      mockSlicingValidator.validateSlicing = vi.fn().mockResolvedValue(slicingIssues);

      const issues = await executor.validate(mockContext);
      expect(issues).toEqual(slicingIssues);
    });

    it('should normalize non-array values to array for slicing validation', async () => {
      mockContext.resource.identifier = 'not-an-array' as any;

      const validateSlicingSpy = vi.fn().mockResolvedValue([]);
      mockSlicingValidator.validateSlicing = validateSlicingSpy;

      await executor.validate(mockContext);

      // getValueAtPath flattens single-element arrays to a scalar;
      // the executor normalizes back to an array for the slicing validator
      expect(validateSlicingSpy).toHaveBeenCalledWith(
        ['not-an-array'],
        'Patient.identifier',
        expect.anything(),
        undefined,
        undefined,
        'R4', expect.anything()
      );
    });

    it('should skip elements without slicing definition', async () => {
      mockStructureDef.snapshot!.element = [
        {
          path: 'Patient.id',
          min: 0,
          max: '1'
        } as ElementDefinition
      ];

      const validateSlicingSpy = vi.fn().mockResolvedValue([]);
      mockSlicingValidator.validateSlicing = validateSlicingSpy;

      await executor.validate(mockContext);
      
      expect(validateSlicingSpy).not.toHaveBeenCalled();
    });

    it('should skip nested sliced elements when their parent is absent', async () => {
      mockContext.resource = {
        resourceType: 'Encounter',
        id: 'test-encounter',
      };
      mockContext.resourceType = 'Encounter';
      mockContext.structureDef.type = 'Encounter';
      mockStructureDef.snapshot!.element = [
        {
          path: 'Encounter.diagnosis.use.coding',
          slicing: {
            discriminator: [{ type: 'value', path: 'code' }],
            rules: 'open'
          }
        } as ElementDefinition
      ];

      const validateSlicingSpy = vi.fn().mockResolvedValue([]);
      mockSlicingValidator.validateSlicing = validateSlicingSpy;

      await executor.validate(mockContext);

      expect(validateSlicingSpy).not.toHaveBeenCalled();
    });

    it('should skip sliced declarations nested under an already matched slice', async () => {
      mockContext.resource = {
        resourceType: 'Observation',
        component: [
          {
            code: {
              coding: [{ system: 'http://loinc.org', code: '8480-6' }],
            },
          },
        ],
      };
      mockContext.resourceType = 'Observation';
      mockContext.structureDef.type = 'Observation';
      mockStructureDef.type = 'Observation';
      mockStructureDef.snapshot!.element = [
        {
          id: 'Observation.component',
          path: 'Observation.component',
          min: 1,
          max: '*',
          slicing: {
            discriminator: [{ type: 'pattern', path: 'code' }],
            rules: 'open',
          },
        } as ElementDefinition,
        {
          id: 'Observation.component:SystolicBP.code.coding',
          path: 'Observation.component.code.coding',
          min: 1,
          max: '*',
          slicing: {
            discriminator: [{ type: 'pattern', path: '$this' }],
            rules: 'open',
          },
        } as ElementDefinition,
      ];

      const validateSlicingSpy = vi.fn().mockResolvedValue([]);
      mockSlicingValidator.validateSlicing = validateSlicingSpy;

      await executor.validate(mockContext);

      expect(validateSlicingSpy).toHaveBeenCalledTimes(1);
      expect(validateSlicingSpy).toHaveBeenCalledWith(
        mockContext.resource.component,
        'Observation.component',
        expect.anything(),
        undefined,
        'Observation.component',
        'R4', expect.anything()
      );
    });

    it('should scope sub-extension slicing to the matching parent extension slice', async () => {
      const qualificationExtension = {
        url: 'http://hl7.org/fhir/us/davinci-pdex-plan-net/StructureDefinition/qualification',
        extension: [
          { url: 'identifier', valueIdentifier: { value: 'qualification-1' } },
          { url: 'code', valueCodeableConcept: { text: 'Mental Health Counselor' } },
        ],
      };
      const newPatientsExtension = {
        url: 'http://hl7.org/fhir/us/davinci-pdex-plan-net/StructureDefinition/newpatients',
        extension: [
          { url: 'acceptingPatients', valueCodeableConcept: { text: 'new patients' } },
        ],
      };

      mockContext.resource = {
        resourceType: 'PractitionerRole',
        extension: [
          newPatientsExtension,
          {
            url: 'http://hl7.org/fhir/us/davinci-pdex-plan-net/StructureDefinition/network-reference',
            valueReference: { reference: 'Organization/network' },
          },
          qualificationExtension,
        ],
      };
      mockContext.resourceType = 'PractitionerRole';
      mockContext.structureDef.type = 'PractitionerRole';
      mockStructureDef.type = 'PractitionerRole';
      mockStructureDef.snapshot!.element = [
        {
          id: 'PractitionerRole.extension',
          path: 'PractitionerRole.extension',
          min: 0,
          max: '*',
          slicing: {
            discriminator: [{ type: 'value', path: 'url' }],
            rules: 'open',
          },
        } as ElementDefinition,
        {
          id: 'PractitionerRole.extension:qualification',
          path: 'PractitionerRole.extension',
          sliceName: 'qualification',
          min: 0,
          max: '*',
        } as ElementDefinition,
        {
          id: 'PractitionerRole.extension:qualification.url',
          path: 'PractitionerRole.extension.url',
          fixedUri: 'http://hl7.org/fhir/us/davinci-pdex-plan-net/StructureDefinition/qualification',
        } as ElementDefinition,
        {
          id: 'PractitionerRole.extension:qualification.extension',
          path: 'PractitionerRole.extension.extension',
          min: 0,
          max: '*',
          slicing: {
            discriminator: [{ type: 'value', path: 'url' }],
            rules: 'open',
          },
        } as ElementDefinition,
      ];

      const validateSlicingSpy = vi.fn().mockResolvedValue([]);
      mockSlicingValidator.validateSlicing = validateSlicingSpy;

      await executor.validate(mockContext);

      expect(validateSlicingSpy).toHaveBeenCalledTimes(2);
      expect(validateSlicingSpy).toHaveBeenNthCalledWith(
        1,
        mockContext.resource.extension,
        'PractitionerRole.extension',
        expect.anything(),
        undefined,
        'PractitionerRole.extension',
        'R4', expect.anything(),
      );
      expect(validateSlicingSpy).toHaveBeenNthCalledWith(
        2,
        qualificationExtension.extension,
        'PractitionerRole.extension.extension',
        expect.anything(),
        undefined,
        'PractitionerRole.extension:qualification.extension',
        'R4', expect.anything(), 'PractitionerRole.extension[2].extension',
      );
    });

    it('should not apply nested sliced extension rules to a different single parent extension', async () => {
      const newPatientsExtension = {
        url: 'http://hl7.org/fhir/us/davinci-pdex-plan-net/StructureDefinition/newpatients',
        extension: [
          { url: 'acceptingPatients', valueCodeableConcept: { text: 'new patients' } },
          { url: 'fromNetwork', valueReference: { reference: 'Organization/network' } },
          { url: 'characteristics', valueString: 'John Doe' },
        ],
      };

      mockContext.resource = {
        resourceType: 'PractitionerRole',
        extension: [newPatientsExtension],
      };
      mockContext.resourceType = 'PractitionerRole';
      mockContext.structureDef.type = 'PractitionerRole';
      mockStructureDef.type = 'PractitionerRole';
      mockStructureDef.snapshot!.element = [
        {
          id: 'PractitionerRole.extension',
          path: 'PractitionerRole.extension',
          min: 0,
          max: '*',
          slicing: {
            discriminator: [{ type: 'value', path: 'url' }],
            rules: 'open',
          },
        } as ElementDefinition,
        {
          id: 'PractitionerRole.extension:qualification',
          path: 'PractitionerRole.extension',
          sliceName: 'qualification',
          min: 0,
          max: '*',
        } as ElementDefinition,
        {
          id: 'PractitionerRole.extension:qualification.url',
          path: 'PractitionerRole.extension.url',
          fixedUri: 'http://hl7.org/fhir/us/davinci-pdex-plan-net/StructureDefinition/qualification',
        } as ElementDefinition,
        {
          id: 'PractitionerRole.extension:qualification.extension',
          path: 'PractitionerRole.extension.extension',
          min: 0,
          max: '*',
          slicing: {
            discriminator: [{ type: 'value', path: 'url' }],
            rules: 'open',
          },
        } as ElementDefinition,
      ];

      const validateSlicingSpy = vi.fn().mockResolvedValue([]);
      mockSlicingValidator.validateSlicing = validateSlicingSpy;

      await executor.validate(mockContext);

      expect(validateSlicingSpy).toHaveBeenCalledTimes(1);
      expect(validateSlicingSpy).toHaveBeenCalledWith(
        mockContext.resource.extension,
        'PractitionerRole.extension',
        expect.anything(),
        undefined,
        'PractitionerRole.extension',
        'R4', expect.anything(),
      );
    });

    it('should scope nested extension value slicing by parent Extension type.profile', async () => {
      const assertedDateExtension = {
        url: 'http://hl7.org/fhir/StructureDefinition/condition-assertedDate',
        valueDateTime: '2022-09-29',
      };
      const dueToExtension = {
        url: 'http://hl7.org/fhir/StructureDefinition/condition-dueTo',
        valueCodeableConcept: {
          coding: [{ system: 'http://snomed.info/sct', code: '123456' }],
        },
      };

      mockContext.resource = {
        resourceType: 'Condition',
        extension: [dueToExtension, assertedDateExtension],
      };
      mockContext.resourceType = 'Condition';
      mockContext.structureDef.type = 'Condition';
      mockStructureDef.type = 'Condition';
      mockContext.getValueAtPath = resolveValidationPath;
      mockStructureDef.snapshot!.element = [
        {
          id: 'Condition.extension',
          path: 'Condition.extension',
          min: 1,
          max: '7',
          slicing: {
            discriminator: [{ type: 'value', path: 'url' }],
            rules: 'closed',
          },
        } as ElementDefinition,
        {
          id: 'Condition.extension:Festgestellt_am',
          path: 'Condition.extension',
          sliceName: 'Festgestellt_am',
          min: 1,
          type: [{
            code: 'Extension',
            profile: ['http://hl7.org/fhir/StructureDefinition/condition-assertedDate'],
          }],
        } as ElementDefinition,
        {
          id: 'Condition.extension:Festgestellt_am.value[x]',
          path: 'Condition.extension.value[x]',
          slicing: {
            discriminator: [{ type: 'type', path: '$this' }],
            rules: 'closed',
          },
        } as ElementDefinition,
        {
          id: 'Condition.extension:Festgestellt_am.value[x]:valueDateTime',
          path: 'Condition.extension.value[x]',
          sliceName: 'valueDateTime',
          min: 1,
          type: [{ code: 'dateTime' }],
        } as ElementDefinition,
        {
          id: 'Condition.extension:Ursache',
          path: 'Condition.extension',
          sliceName: 'Ursache',
          type: [{
            code: 'Extension',
            profile: ['http://hl7.org/fhir/StructureDefinition/condition-dueTo'],
          }],
        } as ElementDefinition,
        {
          id: 'Condition.extension:Ursache.value[x]',
          path: 'Condition.extension.value[x]',
          slicing: {
            discriminator: [{ type: 'type', path: '$this' }],
            rules: 'closed',
          },
        } as ElementDefinition,
        {
          id: 'Condition.extension:Ursache.value[x]:valueCodeableConcept',
          path: 'Condition.extension.value[x]',
          sliceName: 'valueCodeableConcept',
          min: 1,
          type: [{ code: 'CodeableConcept' }],
        } as ElementDefinition,
      ];

      const validateSlicingSpy = vi.fn().mockResolvedValue([]);
      mockSlicingValidator.validateSlicing = validateSlicingSpy;

      await executor.validate(mockContext);

      expect(validateSlicingSpy).toHaveBeenCalledWith(
        [dueToExtension, assertedDateExtension],
        'Condition.extension',
        expect.anything(),
        undefined,
        'Condition.extension',
        'R4', expect.anything(),
      );
      expect(validateSlicingSpy).toHaveBeenCalledWith(
        ['2022-09-29'],
        'Condition.extension.value[x]',
        expect.anything(),
        undefined,
        'Condition.extension:Festgestellt_am.value[x]',
        'R4', expect.anything(), 'Condition.extension[1].value[x]',
      );
      expect(validateSlicingSpy).toHaveBeenCalledWith(
        [dueToExtension.valueCodeableConcept],
        'Condition.extension.value[x]',
        expect.anything(),
        undefined,
        'Condition.extension:Ursache.value[x]',
        'R4', expect.anything(), 'Condition.extension[0].value[x]',
      );
    });

    it('should resolve primitive sidecar extensions for nested primitive extension slicing', async () => {
      const ownNameExtension = {
        url: 'http://hl7.org/fhir/StructureDefinition/humanname-own-name',
        valueString: 'Topp-Gluecklich',
      };

      mockContext.resource = {
        resourceType: 'Practitioner',
        name: [{
          use: 'official',
          family: 'Topp-Gluecklich',
          _family: { extension: [ownNameExtension] },
        }],
      };
      mockContext.resourceType = 'Practitioner';
      mockContext.structureDef.type = 'Practitioner';
      mockStructureDef.type = 'Practitioner';
      mockContext.getValueAtPath = resolveValidationPath;
      mockStructureDef.snapshot!.element = [
        {
          id: 'Practitioner.name',
          path: 'Practitioner.name',
          min: 1,
          max: '*',
          slicing: {
            discriminator: [{ type: 'value', path: 'use' }],
            rules: 'open',
          },
        } as ElementDefinition,
        {
          id: 'Practitioner.name:name',
          path: 'Practitioner.name',
          sliceName: 'name',
          min: 1,
          max: '*',
        } as ElementDefinition,
        {
          id: 'Practitioner.name:name.use',
          path: 'Practitioner.name.use',
          fixedCode: 'official',
        } as ElementDefinition,
        {
          id: 'Practitioner.name:name.family.extension',
          path: 'Practitioner.name.family.extension',
          min: 1,
          max: '3',
          slicing: {
            discriminator: [{ type: 'value', path: 'url' }],
            rules: 'closed',
          },
        } as ElementDefinition,
      ];

      const validateSlicingSpy = vi.fn().mockResolvedValue([]);
      mockSlicingValidator.validateSlicing = validateSlicingSpy;

      await executor.validate(mockContext);

    expect(validateSlicingSpy).toHaveBeenCalledWith(
      [ownNameExtension],
      'Practitioner.name.family.extension',
      expect.anything(),
      undefined,
      'Practitioner.name:name.family.extension',
      'R4', expect.anything(), 'Practitioner.name.family.extension',
    );
  });

  it('should resolve repeating primitive sidecar extensions for nested primitive extension slicing', async () => {
    const prefixQualifierExtension = {
      url: 'http://hl7.org/fhir/StructureDefinition/iso21090-EN-qualifier',
      valueCode: 'AC',
    };

    mockContext.resource = {
      resourceType: 'Practitioner',
      name: [{
        use: 'official',
        prefix: ['Dr. med.'],
        _prefix: [{ extension: [prefixQualifierExtension] }],
      }],
    };
    mockContext.resourceType = 'Practitioner';
    mockContext.structureDef.type = 'Practitioner';
    mockStructureDef.type = 'Practitioner';
    mockContext.getValueAtPath = resolveValidationPath;
    mockStructureDef.snapshot!.element = [
      {
        id: 'Practitioner.name',
        path: 'Practitioner.name',
        min: 1,
        max: '*',
        slicing: {
          discriminator: [{ type: 'value', path: 'use' }],
          rules: 'open',
        },
      } as ElementDefinition,
      {
        id: 'Practitioner.name:name',
        path: 'Practitioner.name',
        sliceName: 'name',
        min: 1,
        max: '*',
      } as ElementDefinition,
      {
        id: 'Practitioner.name:name.use',
        path: 'Practitioner.name.use',
        fixedCode: 'official',
      } as ElementDefinition,
      {
        id: 'Practitioner.name:name.prefix.extension',
        path: 'Practitioner.name.prefix.extension',
        min: 1,
        max: '1',
        slicing: {
          discriminator: [{ type: 'value', path: 'url' }],
          rules: 'closed',
        },
      } as ElementDefinition,
    ];

    const validateSlicingSpy = vi.fn().mockResolvedValue([]);
    mockSlicingValidator.validateSlicing = validateSlicingSpy;

    await executor.validate(mockContext);

    expect(validateSlicingSpy).toHaveBeenCalledWith(
      [prefixQualifierExtension],
      'Practitioner.name.prefix.extension',
      expect.anything(),
      undefined,
      'Practitioner.name:name.prefix.extension',
      'R4', expect.anything(), 'Practitioner.name.prefix.extension',
    );
  });

  it('should scope nested child slicing to pattern-matched parent slice items', async () => {
    const systolic = {
      code: {
          coding: [
            { system: 'http://loinc.org', code: '8480-6' },
            { system: 'http://snomed.info/sct', code: '271649006' },
          ],
        },
      };
      const mean = {
        code: {
          coding: [
            { system: 'http://loinc.org', code: '8478-0' },
            { system: 'http://snomed.info/sct', code: '6797001' },
          ],
        },
      };
      const diastolic = {
        code: {
          coding: [
            { system: 'http://loinc.org', code: '8462-4' },
            { system: 'http://snomed.info/sct', code: '271650006' },
          ],
        },
      };

      mockContext.resource = {
        resourceType: 'Observation',
        component: [systolic, mean, diastolic],
      };
      mockContext.resourceType = 'Observation';
      mockContext.structureDef.type = 'Observation';
      mockStructureDef.type = 'Observation';
      mockContext.getValueAtPath = (resource: any, path: string) => {
        const parts = path.split('.').slice(1);
        let current = resource;
        for (const part of parts) {
          if (Array.isArray(current)) {
            current = current.flatMap((item: any) => item?.[part]).filter((item: any) => item !== undefined);
          } else {
            current = current?.[part];
          }
        }
        return current;
      };
      mockStructureDef.snapshot!.element = [
        {
          id: 'Observation.component',
          path: 'Observation.component',
          min: 2,
          max: '3',
          slicing: {
            discriminator: [{ type: 'pattern', path: 'code' }],
            rules: 'open',
          },
        } as ElementDefinition,
        {
          id: 'Observation.component:SystolicBP',
          path: 'Observation.component',
          sliceName: 'SystolicBP',
          min: 1,
          max: '1',
        } as ElementDefinition,
        {
          id: 'Observation.component:SystolicBP.code',
          path: 'Observation.component.code',
          patternCodeableConcept: {
            coding: [{ system: 'http://loinc.org', code: '8480-6' }],
          },
        } as ElementDefinition,
        {
          id: 'Observation.component:SystolicBP.code.coding',
          path: 'Observation.component.code.coding',
          min: 2,
          max: '*',
          slicing: {
            discriminator: [{ type: 'pattern', path: '$this' }],
            rules: 'open',
          },
        } as ElementDefinition,
        {
          id: 'Observation.component:SystolicBP.code.coding:loinc',
          path: 'Observation.component.code.coding',
          sliceName: 'loinc',
          min: 1,
          max: '1',
          patternCoding: { system: 'http://loinc.org', code: '8480-6' },
        } as ElementDefinition,
        {
          id: 'Observation.component:DiastolicBP',
          path: 'Observation.component',
          sliceName: 'DiastolicBP',
          min: 1,
          max: '1',
        } as ElementDefinition,
        {
          id: 'Observation.component:DiastolicBP.code',
          path: 'Observation.component.code',
          patternCodeableConcept: {
            coding: [{ system: 'http://loinc.org', code: '8462-4' }],
          },
        } as ElementDefinition,
        {
          id: 'Observation.component:DiastolicBP.code.coding',
          path: 'Observation.component.code.coding',
          min: 2,
          max: '*',
          slicing: {
            discriminator: [{ type: 'pattern', path: '$this' }],
            rules: 'open',
          },
        } as ElementDefinition,
        {
          id: 'Observation.component:DiastolicBP.code.coding:loinc',
          path: 'Observation.component.code.coding',
          sliceName: 'loinc',
          min: 1,
          max: '1',
          patternCoding: { system: 'http://loinc.org', code: '8462-4' },
        } as ElementDefinition,
        {
          id: 'Observation.component:meanBP',
          path: 'Observation.component',
          sliceName: 'meanBP',
          min: 0,
          max: '1',
        } as ElementDefinition,
        {
          id: 'Observation.component:meanBP.code',
          path: 'Observation.component.code',
          patternCodeableConcept: {
            coding: [{ system: 'http://loinc.org', code: '8478-0' }],
          },
        } as ElementDefinition,
        {
          id: 'Observation.component:meanBP.code.coding',
          path: 'Observation.component.code.coding',
          min: 2,
          max: '*',
          slicing: {
            discriminator: [{ type: 'pattern', path: '$this' }],
            rules: 'open',
          },
        } as ElementDefinition,
        {
          id: 'Observation.component:meanBP.code.coding:loinc',
          path: 'Observation.component.code.coding',
          sliceName: 'loinc',
          min: 1,
          max: '1',
          patternCoding: { system: 'http://loinc.org', code: '8478-0' },
        } as ElementDefinition,
      ];

      const validateSlicingSpy = vi.fn().mockResolvedValue([]);
      mockSlicingValidator.validateSlicing = validateSlicingSpy;

      await executor.validate(mockContext);

      const nestedCalls = validateSlicingSpy.mock.calls.filter(
        call => call[1] === 'Observation.component.code.coding',
      );
      expect(nestedCalls).toHaveLength(3);
      expect(nestedCalls.map(call => [call[4], call[0][0].code])).toEqual([
        ['Observation.component:SystolicBP.code.coding', '8480-6'],
        ['Observation.component:DiastolicBP.code.coding', '8462-4'],
        ['Observation.component:meanBP.code.coding', '8478-0'],
      ]);
    });

    it('should scope nested child slicing by child patterns when parent slice patterns are inherited', async () => {
      const systolic = {
        code: {
          coding: [
            { system: 'http://loinc.org', code: '8480-6' },
            { system: 'urn:iso:std:iso:11073:10101', code: '150065' },
          ],
        },
      };
      const diastolic = {
        code: {
          coding: [
            { system: 'http://loinc.org', code: '8462-4' },
            { system: 'urn:iso:std:iso:11073:10101', code: '150066' },
          ],
        },
      };

      mockContext.resource = {
        resourceType: 'Observation',
        component: [systolic, diastolic],
      };
      mockContext.resourceType = 'Observation';
      mockContext.structureDef.type = 'Observation';
      mockStructureDef.type = 'Observation';
      mockContext.getValueAtPath = (resource: any, path: string) => {
        const parts = path.split('.').slice(1);
        let current = resource;
        for (const part of parts) {
          if (Array.isArray(current)) {
            current = current.flatMap((item: any) => item?.[part]).filter((item: any) => item !== undefined);
          } else {
            current = current?.[part];
          }
        }
        return current;
      };
      mockStructureDef.snapshot!.element = [
        {
          id: 'Observation.component',
          path: 'Observation.component',
          min: 2,
          max: '*',
          slicing: {
            discriminator: [{ type: 'pattern', path: 'code' }],
            rules: 'open',
          },
        } as ElementDefinition,
        {
          id: 'Observation.component:SystolicBP',
          path: 'Observation.component',
          sliceName: 'SystolicBP',
          min: 1,
          max: '1',
        } as ElementDefinition,
        {
          id: 'Observation.component:SystolicBP.code.coding',
          path: 'Observation.component.code.coding',
          min: 2,
          max: '*',
          slicing: {
            discriminator: [{ type: 'pattern', path: '$this' }],
            rules: 'open',
          },
        } as ElementDefinition,
        {
          id: 'Observation.component:SystolicBP.code.coding:IEEE-11073',
          path: 'Observation.component.code.coding',
          sliceName: 'IEEE-11073',
          min: 1,
          max: '1',
          patternCoding: { system: 'urn:iso:std:iso:11073:10101', code: '150065' },
        } as ElementDefinition,
      ];

      const validateSlicingSpy = vi.fn().mockResolvedValue([]);
      mockSlicingValidator.validateSlicing = validateSlicingSpy;

      await executor.validate(mockContext);

      const nestedCalls = validateSlicingSpy.mock.calls.filter(
        call => call[1] === 'Observation.component.code.coding',
      );
      expect(nestedCalls).toHaveLength(1);
      expect(nestedCalls[0][4]).toBe('Observation.component:SystolicBP.code.coding');
      expect(nestedCalls[0][0][0].code).toBe('8480-6');
    });

    it('should validate child slicing per parent when max is numeric and repeating', async () => {
      mockContext.resource = {
        resourceType: 'Observation',
        component: [
          { valueQuantity: { value: 120 } },
          { valueQuantity: { value: 80 } },
        ],
      };
      mockContext.resourceType = 'Observation';
      mockContext.structureDef.type = 'Observation';
      mockStructureDef.type = 'Observation';
      mockStructureDef.snapshot!.element = [
        {
          id: 'Observation.component',
          path: 'Observation.component',
          min: 1,
          max: '3',
        } as ElementDefinition,
        {
          id: 'Observation.component.value[x]',
          path: 'Observation.component.value[x]',
          min: 0,
          max: '1',
          slicing: {
            discriminator: [{ type: 'type', path: '$this' }],
            rules: 'open',
          },
        } as ElementDefinition,
      ];

      const validateSlicingSpy = vi.fn().mockResolvedValue([]);
      mockSlicingValidator.validateSlicing = validateSlicingSpy;

      await executor.validate(mockContext);

      expect(validateSlicingSpy).toHaveBeenCalledTimes(2);
      expect(validateSlicingSpy).toHaveBeenNthCalledWith(
        1,
        [{ value: 120 }],
        'Observation.component.value[x]',
        expect.anything(),
        undefined,
        'Observation.component.value[x]',
        'R4', expect.anything(), 'Observation.component[0].value[x]'
      );
      expect(validateSlicingSpy).toHaveBeenNthCalledWith(
        2,
        [{ value: 80 }],
        'Observation.component.value[x]',
        expect.anything(),
        undefined,
        'Observation.component.value[x]',
        'R4', expect.anything(), 'Observation.component[1].value[x]'
      );
    });

    it('should validate choice child slicing per parent item', async () => {
      mockContext.resource = {
        resourceType: 'Medication',
        ingredient: [
          {
            itemCodeableConcept: {
              coding: [{ system: 'http://fhir.de/CodeSystem/ifa/pzn', code: '00266040' }],
            },
          },
          {
            itemCodeableConcept: {
              coding: [{ system: 'http://fhir.de/CodeSystem/ifa/pzn', code: '01126111' }],
            },
          },
        ],
      };
      mockContext.resourceType = 'Medication';
      mockContext.structureDef.type = 'Medication';
      mockStructureDef.type = 'Medication';
      mockStructureDef.snapshot!.element = [
        {
          id: 'Medication.ingredient',
          path: 'Medication.ingredient',
          min: 0,
          max: '*',
        } as ElementDefinition,
        {
          id: 'Medication.ingredient.item[x].coding',
          path: 'Medication.ingredient.item[x].coding',
          min: 0,
          max: '*',
          slicing: {
            discriminator: [{ type: 'pattern', path: '$this' }],
            rules: 'open',
          },
        } as ElementDefinition,
      ];

      const validateSlicingSpy = vi.fn().mockResolvedValue([]);
      mockSlicingValidator.validateSlicing = validateSlicingSpy;

      await executor.validate(mockContext);

      expect(validateSlicingSpy).toHaveBeenCalledTimes(2);
      expect(validateSlicingSpy).toHaveBeenNthCalledWith(
        1,
        [{ system: 'http://fhir.de/CodeSystem/ifa/pzn', code: '00266040' }],
        'Medication.ingredient.item[x].coding',
        expect.anything(),
        undefined,
        'Medication.ingredient.item[x].coding',
        'R4', expect.anything(), 'Medication.ingredient[0].itemCodeableConcept.coding'
      );
      expect(validateSlicingSpy).toHaveBeenNthCalledWith(
        2,
        [{ system: 'http://fhir.de/CodeSystem/ifa/pzn', code: '01126111' }],
        'Medication.ingredient.item[x].coding',
        expect.anything(),
        undefined,
        'Medication.ingredient.item[x].coding',
        'R4', expect.anything(), 'Medication.ingredient[1].itemCodeableConcept.coding'
      );
    });

    it('should still validate missing optional top-level sliced elements', async () => {
      mockContext.resource = {
        resourceType: 'Encounter',
        id: 'test-encounter',
      };
      mockContext.resourceType = 'Encounter';
      mockContext.structureDef.type = 'Encounter';
      mockStructureDef.snapshot!.element = [
        {
          path: 'Encounter.type',
          min: 0,
          slicing: {
            discriminator: [{ type: 'value', path: 'coding.code' }],
            rules: 'open'
          }
        } as ElementDefinition
      ];

      const validateSlicingSpy = vi.fn().mockResolvedValue([]);
      mockSlicingValidator.validateSlicing = validateSlicingSpy;

      await executor.validate(mockContext);

      expect(validateSlicingSpy).toHaveBeenCalledWith(
        [],
        'Encounter.type',
        expect.anything(),
        undefined,
        undefined,
        'R4', expect.anything()
      );
    });

    it('still invokes slicing validation when a required top-level sliced element is absent so required slices are checked', async () => {
      mockContext.resource = { resourceType: 'Encounter', id: 'test-encounter' };
      mockContext.resourceType = 'Encounter';
      mockContext.structureDef.type = 'Encounter';
      mockStructureDef.snapshot!.element = [{
        path: 'Encounter.type',
        min: 1,
        slicing: { discriminator: [{ type: 'value', path: 'coding.code' }], rules: 'open' },
      } as ElementDefinition];
      const validateSlicingSpy = vi.fn().mockResolvedValue([]);
      mockSlicingValidator.validateSlicing = validateSlicingSpy;
      await executor.validate(mockContext);
      expect(validateSlicingSpy).toHaveBeenCalledWith(
        [], 'Encounter.type', expect.anything(), undefined, undefined, 'R4', expect.anything(),
      );
    });

    it('should handle missing snapshot elements', async () => {
      mockContext.structureDef.snapshot = undefined;
      const validateExtensionsSpy = vi.fn().mockResolvedValue([]);
      mockExtensionValidator.validateExtensions = validateExtensionsSpy;
      
      const issues = await executor.validate(mockContext);
      
      // Should still validate extensions
      expect(validateExtensionsSpy).toHaveBeenCalled();
      expect(Array.isArray(issues)).toBe(true);
    });

    it('should aggregate issues from extensions and slicing', async () => {
      const extensionIssues: ValidationIssue[] = [{
        id: 'extension-error',
        aspect: 'profile',
        severity: 'error',
        code: 'extension-invalid',
        message: 'Extension error',
        path: 'Patient.extension[0]',
        timestamp: new Date()
      }];

      const slicingIssues: ValidationIssue[] = [{
        id: 'slicing-error',
        aspect: 'profile',
        severity: 'warning',
        code: 'slicing-violation',
        message: 'Slicing error',
        path: 'Patient.identifier',
        timestamp: new Date()
      }];

      mockExtensionValidator.validateExtensions = vi.fn().mockResolvedValue(extensionIssues);
      mockSlicingValidator.validateSlicing = vi.fn().mockResolvedValue(slicingIssues);

      const issues = await executor.validate(mockContext);
      
      expect(issues).toHaveLength(2);
      expect(issues).toEqual([...extensionIssues, ...slicingIssues]);
    });

    it('should suppress duplicate extension slice minimum when extension cardinality already reports it', async () => {
      mockContext.resource.extension = [];
      mockStructureDef.snapshot!.element = [
        {
          path: 'Patient.extension',
          min: 0,
          max: '*',
          slicing: {
            discriminator: [{ type: 'value', path: 'url' }],
            rules: 'open'
          }
        } as ElementDefinition
      ];

      const extensionIssues: ValidationIssue[] = [{
        id: 'extension-min',
        aspect: 'profile',
        severity: 'error',
        code: 'profile-extension-min-cardinality',
        message: 'Extension requires at least 1 instance(s), found 0',
        path: 'Patient.extension',
        timestamp: new Date()
      }];

      const slicingIssues: ValidationIssue[] = [{
        id: 'slice-min',
        aspect: 'profile',
        severity: 'error',
        code: 'profile-slice-min-cardinality',
        message: 'Slice minimum cardinality not met',
        path: 'Patient.extension',
        timestamp: new Date()
      }];

      mockExtensionValidator.validateExtensions = vi.fn().mockResolvedValue(extensionIssues);
      mockSlicingValidator.validateSlicing = vi.fn().mockResolvedValue(slicingIssues);

      const issues = await executor.validate(mockContext);

      expect(issues).toEqual(extensionIssues);
    });

    it('should handle validation errors gracefully', async () => {
      mockContext.getValueAtPath = () => {
        throw new Error('Test error');
      };
      const issues = await executor.validate(mockContext);
      expect(issues).toHaveLength(1);
      expect(issues[0].aspect).toBe('profile');
      expect(issues[0].severity).toBe('error');
      expect(issues[0].code).toBe('validation-error');
      expect(issues[0].message)
        .toBe('Profile validation could not be completed because the validator encountered an operational error.');
      expect(issues[0].message).not.toContain('Test error');
    });

    it('should handle non-Error exceptions', async () => {
      mockContext.getValueAtPath = () => {
        throw 'String error';
      };
      const issues = await executor.validate(mockContext);
      expect(issues).toHaveLength(1);
      expect(issues[0].message)
        .toBe('Profile validation could not be completed because the validator encountered an operational error.');
      expect(issues[0].message).not.toContain('String error');
    });

    it('should handle different strictMode settings', async () => {
      const strictModes = [true, false];
      
      for (const strictMode of strictModes) {
        mockContext.strictMode = strictMode;
        const validateExtensionsSpy = vi.fn().mockResolvedValue([]);
        mockExtensionValidator.validateExtensions = validateExtensionsSpy;
        
        await executor.validate(mockContext);
        
        expect(validateExtensionsSpy).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          expect.objectContaining({ strictMode })
        );
      }
    });

    it('should handle different FHIR versions', async () => {
      const versions: Array<'R4' | 'R5' | 'R6'> = ['R4', 'R5', 'R6'];
      
      for (const version of versions) {
        mockContext.fhirVersion = version;
        const validateExtensionsSpy = vi.fn().mockResolvedValue([]);
        mockExtensionValidator.validateExtensions = validateExtensionsSpy;
        
        await executor.validate(mockContext);
        
        expect(validateExtensionsSpy).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          expect.objectContaining({ fhirVersion: version })
        );
      }
    });

    it('should handle multiple sliced elements', async () => {
      mockStructureDef.snapshot!.element = [
        {
          path: 'Patient.identifier',
          slicing: {
            discriminator: [{ type: 'value', path: 'system' }],
            rules: 'open'
          }
        } as ElementDefinition,
        {
          path: 'Patient.contact',
          slicing: {
            discriminator: [{ type: 'value', path: 'relationship' }],
            rules: 'closed'
          }
        } as ElementDefinition
      ];

      mockContext.resource.contact = [
        {
          relationship: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-RoleCode', code: 'C' }] }]
        }
      ];

      const validateSlicingSpy = vi.fn().mockResolvedValue([]);
      mockSlicingValidator.validateSlicing = validateSlicingSpy;

      await executor.validate(mockContext);
      
      // Should validate both sliced elements
      expect(validateSlicingSpy).toHaveBeenCalledTimes(2);
    });

    it('should handle empty arrays for sliced elements', async () => {
      mockContext.resource.identifier = [];

      const issues = await executor.validate(mockContext);
      expect(Array.isArray(issues)).toBe(true);
    });

    it('should handle different resource types', async () => {
      const resourceTypes = ['Patient', 'Observation', 'Condition'];
      
      for (const resourceType of resourceTypes) {
        mockContext.resource = {
          resourceType,
          id: 'test-001'
        };
        mockContext.resourceType = resourceType;
        mockContext.structureDef.type = resourceType;

        const issues = await executor.validate(mockContext);
        expect(Array.isArray(issues)).toBe(true);
      }
    });
  });
});
