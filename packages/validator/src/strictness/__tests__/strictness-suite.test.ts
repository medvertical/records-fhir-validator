import { applyPublicationEscalation, isForPublication } from '../publication-escalation';
import { resolveStrictnessConfig } from '../strictness-filter.js';
import { createDefaultEngineValidationSettings as createDefaultValidationSettings, type ValidationIssue, type ValidationSeverity } from '@records-fhir/validation-types';
import { describe, expect, it } from 'vitest';

describe("publication-escalation", () => {
  function issue(severity: ValidationSeverity, code: string): ValidationIssue {
    return {
      id: `${code}-${severity}`,
      aspect: 'profile',
      severity,
      code,
      message: `${code} message`,
      path: 'Resource.field',
      timestamp: new Date(),
    } as ValidationIssue;
  }

  describe('isForPublication', () => {
    it('is false when unset or off', () => {
      expect(isForPublication(undefined)).toBe(false);
      expect(isForPublication({} as never)).toBe(false);
      expect(isForPublication({ forPublication: false } as never)).toBe(false);
    });

    it('is true when the flag is set', () => {
      expect(isForPublication({ forPublication: true } as never)).toBe(true);
    });
  });

  describe('applyPublicationEscalation', () => {
    it('is a no-op when forPublication is false', () => {
      const issues = [issue('warning', 'x'), issue('information', 'best-practice-y')];
      expect(applyPublicationEscalation(issues, false)).toBe(issues);
    });

    it('escalates warning to error', () => {
      const [out] = applyPublicationEscalation([issue('warning', 'profile-card')], true);
      expect(out.severity).toBe('error');
      expect((out.details as { originalSeverity?: string }).originalSeverity).toBe('warning');
      expect((out.details as { publicationEscalated?: boolean }).publicationEscalated).toBe(true);
    });

    it('escalates best-practice info to warning', () => {
      const [out] = applyPublicationEscalation([issue('information', 'best-practice-missing-effective')], true);
      expect(out.severity).toBe('warning');
    });

    it('leaves non-best-practice info untouched', () => {
      const input = issue('information', 'r6-reference-limited');
      const [out] = applyPublicationEscalation([input], true);
      expect(out.severity).toBe('information');
      expect(out).toBe(input);
    });

    it('never downgrades error or fatal', () => {
      const out = applyPublicationEscalation([issue('error', 'e'), issue('fatal', 'f')], true);
      expect(out.map(i => i.severity)).toEqual(['error', 'fatal']);
    });

    it('preserves the earliest originalSeverity when an earlier layer already recorded one', () => {
      const downgraded: ValidationIssue = {
        ...issue('warning', 'profile-card'),
        details: { originalSeverity: 'error' as ValidationSeverity },
      } as ValidationIssue;
      const [out] = applyPublicationEscalation([downgraded], true);
      expect(out.severity).toBe('error');
      expect((out.details as { originalSeverity?: string }).originalSeverity).toBe('error');
    });

    it('preserves warning severity for publicationAdvisory issues', () => {
      const advisory: ValidationIssue = {
        ...issue('warning', 'measure-shareable-missing-version'),
        details: { publicationAdvisory: true },
      } as ValidationIssue;
      const [out] = applyPublicationEscalation([advisory], true);
      expect(out.severity).toBe('warning');
      expect(out).toBe(advisory);
    });

    it('escalates unresolved profile and targetProfile info findings to error in publication mode', () => {
      const unresolvedProfile = issue('info', 'profile-not-found');
      const unresolvedTargetProfile: ValidationIssue = {
        ...issue('information', 'profile-conformance-incomplete'),
        details: { validationComplete: false, causes: ['profile-not-found'] },
      } as ValidationIssue;
      const unresolvedByDetail: ValidationIssue = {
        ...issue('information', 'custom-profile-check'),
        details: { profileResolutionStatus: 'unresolved' },
      } as ValidationIssue;

      const out = applyPublicationEscalation(
        [unresolvedProfile, unresolvedTargetProfile, unresolvedByDetail],
        true,
      );
      expect(out.map(item => item.severity)).toEqual(['error', 'error', 'error']);
      expect(out.every(item => (item.details as { publicationEscalated?: boolean }).publicationEscalated === true)).toBe(true);
    });
  });
});

describe("strictness-config", () => {
  describe('resolveStrictnessConfig', () => {
    it('reads canonical settings without accepting arbitrary aspect names', () => {
      const settings = createDefaultValidationSettings('R4');
      settings.validationStrictness = 'strict';
      settings.aspects.terminology.severity = 'error';

      const config = resolveStrictnessConfig(settings);

      expect(config.strictness).toBe('strict');
      expect(config.aspectSeverityFor('terminology')).toBe('error');
      expect(config.aspectSeverityFor('prototype')).toBeUndefined();
    });

    it('uses standard strictness when settings are unavailable', () => {
      const config = resolveStrictnessConfig(undefined);

      expect(config.strictness).toBe('standard');
      expect(config.aspectSeverityFor('structural')).toBeUndefined();
    });
  });
});
