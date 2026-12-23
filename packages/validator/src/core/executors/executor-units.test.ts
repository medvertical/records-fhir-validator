import { afterEach, describe, expect, it, vi } from 'vitest';
import { getValidationTargets } from '../../business-rules';
import { CustomRuleExecutor } from './custom-rule-executor';
import { validatePrimitiveValuePresence } from './structural-snapshot-validation';
import { buildSnapshotIndex, detectUnknownProperties, makeWalkerDeps } from './unknown-property-walker';
import { resolveFhirSegmentValue } from '../fhir-primitive-sidecar';
import type { StructureDefinitionLoader } from '../structure-definition-loader';
import type { ElementDefinition } from '../structure-definition-types';
import { setCustomRulesSource } from '../../persistence';

describe("custom-rule-executor", () => {
  const context = {
    resource: { resourceType: 'Patient', id: 'p1' },
    structureDef: {} as never,
    organizationId: 7,
  };

  describe('custom rule source consistency', () => {
    afterEach(() => {
      vi.useRealTimers();
      setCustomRulesSource({ async getRulesByResourceType() { return []; } });
    });

    it('delegates cache ownership to the host and reloads on every execution', async () => {
      const getRulesByResourceType = vi.fn().mockResolvedValue([]);
      setCustomRulesSource({ getRulesByResourceType });
      const executor = new CustomRuleExecutor();

      await executor.validate(context);
      await executor.validate(context);

      expect(getRulesByResourceType).toHaveBeenCalledTimes(2);
    });
    it('executes only matching profiles and FHIR versions, preserving the authored path', async () => {
      setCustomRulesSource({ async getRulesByResourceType() { return [{ ruleId: 'scoped', name: 'Scoped', expression: 'false', severity: 'error',
        profilesAny: ['https://example.test/Patient|2026'], fhirVersions: ['R5'], path: 'Patient.identifier' }]; } });
      const executor = new CustomRuleExecutor();
      expect(await executor.validate({ ...context, fhirVersion: 'R4', selectedRelease: 'R4', resource: { ...context.resource, meta: { profile: ['https://example.test/Patient|2026'] } } })).toEqual([]);
      expect(await executor.validate({ ...context, fhirVersion: 'R5', selectedRelease: 'R5', structureDef: { type: 'Patient', url: 'https://example.test/Patient', version: '2025' } as never, resource: { ...context.resource, meta: { profile: ['https://example.test/Patient|2025'] } } })).toEqual([]);
      expect(await executor.validate({ ...context, fhirVersion: 'R5', selectedRelease: 'R5', structureDef: { type: 'Patient', url: 'https://example.test/Patient', version: '2026' } as never, resource: { ...context.resource, meta: { profile: ['https://example.test/Patient|2026'] } } })).toEqual([expect.objectContaining({ code: 'custom-rule-violation', path: 'Patient.identifier' })]);
    });
    it('accepts an explicitly resolved profile and canonical scopes across versions', async () => {
      setCustomRulesSource({ async getRulesByResourceType() { return [{ ruleId: 'scoped', name: 'Scoped', expression: 'false', severity: 'warning', profilesAny: ['https://example.test/Patient'] }]; } });
      const issues = await new CustomRuleExecutor().validate({ ...context, selectedRelease: 'R4', structureDef: { type: 'Patient', url: 'https://example.test/Patient', version: '2026' } as never });
      expect(issues).toEqual([expect.objectContaining({ code: 'custom-rule-violation' })]);
      expect(await new CustomRuleExecutor().validate(context)).toEqual([expect.objectContaining({
        code: 'custom-rule-applicability-unknown', details: expect.objectContaining({ validationComplete: false }),
      })]);
    });

    it('marks validation incomplete when the rule source fails', async () => {
      setCustomRulesSource({
        async getRulesByResourceType() { throw new Error('database unavailable'); },
      });

      const issues = await new CustomRuleExecutor().validate(context);

      expect(issues).toEqual([expect.objectContaining({
        aspect: 'custom_rule',
        severity: 'warning',
        code: 'custom-rule-source-unavailable',
        details: expect.objectContaining({ selectedRelease: null, checkOutcome: 'execution-failure', validationComplete: false }),
      })]);
    });

    it('marks validation incomplete when tenant scope is missing', async () => {
      const getRulesByResourceType = vi.fn().mockResolvedValue([]);
      setCustomRulesSource({ getRulesByResourceType });

      const issues = await new CustomRuleExecutor().validate({
        resource: context.resource,
        structureDef: context.structureDef,
      });

      expect(getRulesByResourceType).not.toHaveBeenCalled();
      expect(issues).toEqual([expect.objectContaining({
        code: 'custom-rule-source-unavailable',
        severity: 'warning',
        aspect: 'custom_rule',
      })]);
    });

    it('allows a cold rule load to finish inside the two-second budget', async () => {
      vi.useFakeTimers();
      setCustomRulesSource({
        getRulesByResourceType: () => new Promise((resolve) => {
          setTimeout(() => resolve([]), 500);
        }),
      });
      const validation = new CustomRuleExecutor().validate(context);

      await vi.advanceTimersByTimeAsync(500);

      await expect(validation).resolves.toEqual([]);
    });

    it('marks validation incomplete when rule loading exceeds its bound', async () => {
      vi.useFakeTimers();
      setCustomRulesSource({
        getRulesByResourceType: () => new Promise(() => undefined),
      });
      const validation = new CustomRuleExecutor().validate(context);

      await vi.advanceTimersByTimeAsync(2000);

      await expect(validation).resolves.toEqual([expect.objectContaining({
        code: 'custom-rule-source-unavailable',
        severity: 'warning',
      })]);
    });
  });
});

describe("primitive-value-presence-rules", () => {
  const MUST_HAVE_VALUE =
    'http://hl7.org/fhir/5.0/StructureDefinition/extension-ElementDefinition.mustHaveValue';
  const VALUE_ALTERNATIVES =
    'http://hl7.org/fhir/5.0/StructureDefinition/extension-ElementDefinition.valueAlternatives';
  const ABSENT_REASON = 'http://hl7.org/fhir/StructureDefinition/data-absent-reason';

  describe('primitive value presence rules', () => {
    it('enforces native and backported mustHaveValue on sidecar-only primitives', () => {
      const sidecar = resolvedSidecar(ABSENT_REASON);
      const native = element({ mustHaveValue: true });
      const backported = element({
        extension: [{ url: MUST_HAVE_VALUE, valueBoolean: true }],
      });

      for (const definition of [native, backported]) {
        expect(validatePrimitiveValuePresence(sidecar, definition, 'Patient.active', 'profile'))
          .toContainEqual(expect.objectContaining({
            code: 'profile-primitive-value-required',
            path: 'Patient.active',
          }));
      }
      expect(validatePrimitiveValuePresence(true, native, 'Patient.active', 'profile')).toEqual([]);
    });

    it('accepts only configured native and backported value alternatives', () => {
      const native = element({ valueAlternatives: [ABSENT_REASON] });
      const backported = element({
        extension: [{ url: VALUE_ALTERNATIVES, valueCanonical: ABSENT_REASON }],
      });

      for (const definition of [native, backported]) {
        expect(validatePrimitiveValuePresence(
          resolvedSidecar(ABSENT_REASON), definition, 'Patient.active', 'profile',
        )).toEqual([]);
        expect(validatePrimitiveValuePresence(
          resolvedSidecar('http://hl7.org/fhir/StructureDefinition/iso21090-nullFlavor'),
          definition,
          'Patient.active',
          'profile',
        )).toContainEqual(expect.objectContaining({
          code: 'profile-primitive-value-alternative-required',
          path: 'Patient.active',
        }));
      }
    });

    it('accepts configured value alternatives when mustHaveValue is also set', () => {
      const native = element({
        mustHaveValue: true,
        valueAlternatives: [ABSENT_REASON],
      });
      const backported = element({
        extension: [
          { url: MUST_HAVE_VALUE, valueBoolean: true },
          { url: VALUE_ALTERNATIVES, valueCanonical: ABSENT_REASON },
        ],
      });

      for (const definition of [native, backported]) {
        expect(validatePrimitiveValuePresence(
          resolvedSidecar(ABSENT_REASON), definition, 'Patient.active', 'profile',
        )).toEqual([]);
        expect(validatePrimitiveValuePresence(
          resolvedSidecar('http://hl7.org/fhir/StructureDefinition/iso21090-nullFlavor'),
          definition,
          'Patient.active',
          'profile',
        )).toContainEqual(expect.objectContaining({
          code: 'profile-primitive-value-required',
        }));
      }
    });

    it('enforces mustHaveValue for a sidecar-only repeating primitive entry', () => {
      const resource = {
        resourceType: 'Patient',
        name: [{
          given: [null],
          _given: [{ extension: [{ url: ABSENT_REASON, valueCode: 'unknown' }] }],
        }],
      };
      const [target] = getValidationTargets(resource, 'Patient.name.given');

      expect(validatePrimitiveValuePresence(
        target.value,
        { path: 'Patient.name.given', type: [{ code: 'string' }], mustHaveValue: true },
        target.fullPath,
        'profile',
      )).toContainEqual(expect.objectContaining({
        code: 'profile-primitive-value-required',
        path: 'Patient.name[0].given[0]',
      }));
    });
  });

  function element(properties: Partial<ElementDefinition>): ElementDefinition {
    return { path: 'Patient.active', type: [{ code: 'boolean' }], ...properties };
  }

  function resolvedSidecar(url: string): unknown {
    return resolveFhirSegmentValue({
      _active: { extension: [{ url, valueCode: 'unknown' }] },
    }, 'active');
  }
});

describe("unknown-property-base-definition", () => {
  /** A profile that lists only `Patient.name`, so `gender` falls through to the base check. */
  const profileIndex = buildSnapshotIndex({
    resourceType: 'StructureDefinition',
    url: 'http://example.org/StructureDefinition/Slim',
    name: 'Slim', status: 'active', kind: 'resource', abstract: false, type: 'Patient',
    snapshot: { element: [{ path: 'Patient' }, { path: 'Patient.name' }] },
  });

  const resource = { resourceType: 'Patient', name: [{ family: 'Doe' }], gender: 'other' };

  function depsWith(loadProfile: () => Promise<unknown>) {
    return makeWalkerDeps({ loadProfile } as unknown as StructureDefinitionLoader, 'R4');
  }

  const baseWithGender = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/Patient',
    snapshot: { element: [{ path: 'Patient' }, { path: 'Patient.name' }, { path: 'Patient.gender' }] },
  };

  describe('unknown-element reporting when the base definition cannot be loaded', () => {
    it('does not invent an unknown-element error on a loader failure', async () => {
      const issues = await detectUnknownProperties(
        resource, profileIndex, 'Patient', 'http://example.org/StructureDefinition/Slim',
        depsWith(() => Promise.reject(new Error('store unreadable'))),
      );

      expect(issues.map(issue => issue.code)).not.toContain('structural-unknown-element');
    });

    it('says instead that the check could not be completed', async () => {
      const issues = await detectUnknownProperties(
        resource, profileIndex, 'Patient', 'http://example.org/StructureDefinition/Slim',
        depsWith(() => Promise.reject(new Error('boom'))),
      );

      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'profile-unreadable',
        severity: 'warning',
        details: { validationStatus: 'incomplete', reason: 'base-definition' },
      });
    });

    it('still accepts a property the base definition does list', async () => {
      const issues = await detectUnknownProperties(
        resource, profileIndex, 'Patient', 'http://example.org/StructureDefinition/Slim',
        depsWith(() => Promise.resolve(baseWithGender)),
      );

      expect(issues).toEqual([]);
    });

    it('still reports a property that is in neither the profile nor the base', async () => {
      const issues = await detectUnknownProperties(
        { ...resource, notAThing: 1 }, profileIndex, 'Patient',
        'http://example.org/StructureDefinition/Slim',
        depsWith(() => Promise.resolve(baseWithGender)),
      );

      expect(issues.map(issue => issue.code)).toEqual(['structural-unknown-element']);
      expect(issues[0].severity).toBe('error');
    });

    // Three unlisted root keys against one listed key trips the existing sparse
    // snapshot guard, which bails before the walk; two keeps the walk running.
    it('reports the incomplete base check once, not once per property', async () => {
      const issues = await detectUnknownProperties(
        { ...resource, birthDate: '2000-01-01' },
        profileIndex, 'Patient', 'http://example.org/StructureDefinition/Slim',
        depsWith(() => Promise.reject(new Error('boom'))),
      );

      expect(issues.filter(issue => issue.code === 'profile-unreadable')).toHaveLength(1);
      expect(issues.map(issue => issue.code)).not.toContain('structural-unknown-element');
    });
  });
});
