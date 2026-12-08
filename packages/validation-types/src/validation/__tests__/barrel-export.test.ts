/**
 * Barrel Export Test
 *
 * Ensures that the package barrel exports the pure validation-engine types
 * and constants without leaking Records platform-only DTOs.
 */

import { describe, it, expect } from 'vitest';

import type {
  EngineValidationAspect,
  EngineValidationSettings,
  ValidationAspect,
  ValidationSeverity,
  ValidationStrictness,
  ValidationIssue,
  ValidationAspectConfig,
} from '../index.js';

describe('Barrel Export (@records-fhir/validation-types)', () => {
  it('should export ValidationAspect and EngineValidationAspect types', () => {
    const aspect: ValidationAspect = 'structural';
    const engineAspect: EngineValidationAspect = 'structural';
    expect(aspect).toBe('structural');
    expect(engineAspect).toBe('structural');
  });

  it('should export ValidationSeverity type', () => {
    const severity: ValidationSeverity = 'error';
    expect(severity).toBe('error');
  });

  it('should export ValidationStrictness type', () => {
    const strictness: ValidationStrictness = 'standard';
    expect(strictness).toBe('standard');
  });

  it('should export ValidationIssue interface', () => {
    const issue: ValidationIssue = {
      aspect: 'structural',
      severity: 'error',
      message: 'Test issue',
      path: 'test.path',
    };
    expect(issue.aspect).toBe('structural');
  });

  it('should export EngineValidationSettings interface', () => {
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
      performance: {
        maxConcurrent: 5,
        batchSize: 50,
      },
      resourceTypes: {
        enabled: false,
        includedTypes: [],
        excludedTypes: [],
      },
    };
    expect(settings.aspects.structural.enabled).toBe(true);
  });

  it('should export ValidationAspectConfig interface', () => {
    const config: ValidationAspectConfig = {
      enabled: true,
      severity: 'error',
    };
    expect(config.enabled).toBe(true);
  });

  it('should export engine constants without deprecated settings aliases', async () => {
    const mod = await import('../index.js');
    expect(mod.DEFAULT_VALIDATION_STRICTNESS).toBe('standard');
    expect(mod.VALIDATION_ASPECTS).toHaveLength(8);
    expect(mod.ENGINE_VALIDATION_ASPECTS).toHaveLength(7);
    expect('ValidationSettingsSchema' in mod).toBe(false);
    expect('DEFAULT_VALIDATION_SETTINGS_R4' in mod).toBe(false);
    expect('MII_2026_PACKAGE_SET' in mod).toBe(false);
    expect('FindingSource' in mod).toBe(false);
  });
});
