/**
 * Type Integrity Tests
 *
 * Ensures that pure engine validation types serialize cleanly and maintain
 * strict runtime validation across boundaries.
 */

import { describe, it, expect } from 'vitest';
import type {
  ValidationIssue,
  EngineValidationSettings,
  EngineValidationSettingsUpdate,
  ValidationAspectConfig,
  ValidationAspect,
  ValidationSeverity,
} from '../index.js';
import {
  createDefaultEngineValidationSettings,
  normalizeValidationAspect,
  normalizeValidationSettings,
} from '../index.js';
import {
  normalizeProfileSourcesConfig,
  safeParseEngineSettings,
  safeParseEngineSettingsUpdate,
} from '../settings-schema.js';

describe('Type Integrity - Engine Serialization', () => {
  describe('ValidationIssue', () => {
    it('should serialize and deserialize ValidationIssue correctly', () => {
      const issue: ValidationIssue = {
        id: 'issue-001',
        aspect: 'structural',
        severity: 'error',
        code: 'required-field-missing',
        message: 'Required field is missing',
        path: 'Patient.name',
        timestamp: new Date('2024-01-01T00:00:00Z'),
      };

      const json = JSON.stringify(issue);
      expect(json).toBeTruthy();

      const deserialized = JSON.parse(json) as ValidationIssue;
      expect(deserialized.id).toBe('issue-001');
      expect(deserialized.aspect).toBe('structural');
      expect(deserialized.severity).toBe('error');
      expect(deserialized.code).toBe('required-field-missing');
      expect(deserialized.message).toBe('Required field is missing');
      expect(deserialized.path).toBe('Patient.name');
      expect(new Date(deserialized.timestamp!).toISOString()).toBe('2024-01-01T00:00:00.000Z');
    });

    it('should handle optional fields in ValidationIssue', () => {
      const minimalIssue: ValidationIssue = {
        aspect: 'profile',
        severity: 'warning',
        message: 'Profile validation warning',
        path: '',
      };

      const deserialized = JSON.parse(JSON.stringify(minimalIssue)) as ValidationIssue;
      expect(deserialized.aspect).toBe('profile');
      expect(deserialized.severity).toBe('warning');
      expect(deserialized.message).toBe('Profile validation warning');
    });
  });

  describe('EngineValidationSettings', () => {
    it('should serialize and deserialize EngineValidationSettings correctly', () => {
      const settings: EngineValidationSettings = {
        aspects: {
          structural: { enabled: true, severity: 'error' },
          profile: { enabled: true, severity: 'warning' },
          terminology: { enabled: true, severity: 'warning' },
          reference: { enabled: true, severity: 'error' },
          invariant: { enabled: true, severity: 'error' },
          custom_rule: { enabled: true, severity: 'error' },
          metadata: { enabled: true, severity: 'error' },
        },
        performance: { maxConcurrent: 10, batchSize: 50 },
        resourceTypes: { enabled: false, includedTypes: [], excludedTypes: [] },
      };

      const deserialized = JSON.parse(JSON.stringify(settings)) as EngineValidationSettings;
      expect(deserialized.aspects.structural.enabled).toBe(true);
      expect(deserialized.aspects.structural.severity).toBe('error');
      expect(deserialized.performance.maxConcurrent).toBe(10);
      expect(deserialized.performance.batchSize).toBe(50);
      expect(deserialized.resourceTypes.enabled).toBe(false);
    });

    it('should handle EngineValidationSettings with resource type filtering', () => {
      const settings: EngineValidationSettings = {
        aspects: {
          structural: { enabled: true, severity: 'inherit' },
          profile: { enabled: true, severity: 'inherit' },
          terminology: { enabled: true, severity: 'inherit' },
          reference: { enabled: true, severity: 'inherit' },
          invariant: { enabled: true, severity: 'inherit' },
          custom_rule: { enabled: true, severity: 'inherit' },
          metadata: { enabled: true, severity: 'inherit' },
        },
        performance: { maxConcurrent: 5, batchSize: 25 },
        resourceTypes: {
          enabled: true,
          includedTypes: ['Patient', 'Observation', 'Condition'],
          excludedTypes: ['Binary'],
        },
      };

      const deserialized = JSON.parse(JSON.stringify(settings)) as EngineValidationSettings;
      expect(deserialized.resourceTypes.enabled).toBe(true);
      expect(deserialized.resourceTypes.includedTypes).toEqual(['Patient', 'Observation', 'Condition']);
      expect(deserialized.resourceTypes.excludedTypes).toEqual(['Binary']);
    });

    it('normalizes profile sources without preserving removed FHIR server source flags', () => {
      const sources = normalizeProfileSourcesConfig({
        simplifier: false,
        packageRegistry: true,
        fhirServer: true,
      });

      expect(sources).toEqual({ simplifier: false, packageRegistry: true });
      expect(sources).not.toHaveProperty('fhirServer');
    });
  });

  describe('EngineValidationSettingsUpdate', () => {
    it('migrates the legacy nested FHIR version to the canonical top-level field', () => {
      const result = safeParseEngineSettingsUpdate({
        resourceTypes: { fhirVersion: 'R5' },
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.fhirVersion).toBe('R5');
        expect(result.data.resourceTypes?.fhirVersion).toBe('R5');
      }
    });

    it('lets the canonical top-level FHIR version repair a conflicting legacy value', () => {
      const normalized = normalizeValidationSettings({
        fhirVersion: 'R6',
        resourceTypes: { fhirVersion: 'R4' },
      }) as { fhirVersion: string; resourceTypes: { fhirVersion: string } };

      expect(normalized).toMatchObject({
        fhirVersion: 'R6',
        resourceTypes: { fhirVersion: 'R6' },
      });
    });

    it('should serialize and deserialize EngineValidationSettingsUpdate correctly', () => {
      const update: EngineValidationSettingsUpdate = {
        aspects: { structural: { enabled: false } },
        performance: { maxConcurrent: 20 },
      };

      const deserialized = JSON.parse(JSON.stringify(update)) as EngineValidationSettingsUpdate;
      expect(deserialized.aspects?.structural?.enabled).toBe(false);
      expect(deserialized.performance?.maxConcurrent).toBe(20);
    });

    it('leaves unknown aspect aliases untouched instead of accepting legacy customRule updates', () => {
      const legacyUpdate = {
        aspects: { customRule: { enabled: false, severity: 'warning' } },
      };

      const normalized = normalizeValidationSettings(legacyUpdate) as { aspects: Record<string, unknown> };
      expect(normalized.aspects.custom_rule).toBeUndefined();
      expect(normalized.aspects.customRule).toEqual({ enabled: false, severity: 'warning' });
    });

    it('rejects legacy customRule settings update payloads in the Zod parser', () => {
      const result = safeParseEngineSettingsUpdate({
        aspects: { customRule: { enabled: false } },
      });
      expect(result.success).toBe(false);
    });

    it('accepts imposed profile policy settings updates', () => {
      const result = safeParseEngineSettingsUpdate({
        imposedProfiles: {
          enabled: true,
          policies: [{
            id: 'mii-patient',
            resourceType: 'Patient',
            profileUrl: 'https://www.medizininformatik-initiative.de/fhir/core/StructureDefinition/Patient|2025.0.1',
            packageId: 'de.medizininformatikinitiative.kerndatensatz.person',
            packageVersion: '2025.0.1',
          }],
        },
      });
      expect(result.success).toBe(true);
    });

    it('accepts every supported settings field from the canonical schema', () => {
      const result = safeParseEngineSettingsUpdate({
        resourceTypes: { fhirVersion: 'R5' },
        excludedPaths: ['Patient.identifier[*].use'],
        forPublication: true,
        advisorRules: [{
          id: 'identifier-message',
          action: 'suppress',
          match: {
            messageRegex: ['Identifier.*missing'],
            pathRegex: '^Patient\\.identifier\\[\\d+\\]$',
          },
        }],
      });
      expect(result.success).toBe(true);
    });

    it('rejects unknown top-level update fields instead of silently dropping them', () => {
      const result = safeParseEngineSettingsUpdate({ unexpectedSetting: true });
      expect(result.success).toBe(false);
    });

    it('enforces cross-field settings rules in the canonical schema', () => {
      const settings = createDefaultEngineValidationSettings('R4');
      settings.resourceTypes.includedTypes = ['Patient'];
      settings.resourceTypes.excludedTypes = ['Patient'];

      const result = safeParseEngineSettings(settings);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.some(issue => issue.message.includes('both included and excluded'))).toBe(true);
      }
    });

    it('does not normalize business rule aliases to custom_rule', () => {
      expect(normalizeValidationAspect('businessRule')).toBe('businessRule');
      expect(normalizeValidationAspect('business-rules')).toBe('business-rules');
      expect(normalizeValidationAspect('custom_rule')).toBe('custom_rule');
    });
  });

  describe('Type Safety - Enum Values', () => {
    it('should enforce ValidationAspect enum values', () => {
      const validAspects: ValidationAspect[] = [
        'structural', 'profile', 'terminology', 'reference',
        'invariant', 'custom_rule', 'metadata', 'anomaly',
      ];

      validAspects.forEach(aspect => {
        const issue: ValidationIssue = { aspect, severity: 'error', message: 'Test', path: '' };
        expect(issue.aspect).toBe(aspect);
      });
    });

    it('should enforce ValidationSeverity enum values', () => {
      const validSeverities: ValidationSeverity[] = ['inherit', 'error', 'warning', 'info'];
      validSeverities.forEach(severity => {
        const config: ValidationAspectConfig = { enabled: true, severity };
        expect(config.severity).toBe(severity);
      });
    });
  });
});
