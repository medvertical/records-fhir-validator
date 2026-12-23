import type { ElementDefinition, StructureDefinition, ValueSet } from '../../types.js';
import { normalizeValidationAspect, normalizeValidationAspects } from '@records-fhir/validation-types';
import { getAspectFallback, getFixSuggestion, resolvePatch } from '@records-fhir/validation-types/fix-suggestions';
import { AdvisorRuleSchema } from '@records-fhir/validation-types/validation/settings-schema';
import { zipSync } from 'fflate';
import fhirpath from 'fhirpath';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyAdvisorRules } from '../../advisor/advisor-rules.js';
import { matchesGlob, resolveCliExecutionContext, walkFhirInput } from '../../cli-args.js';
import { loadAdvisorRulesFromFile, loadCompiledPackArchive } from '../../cli-config-loaders.js';
import { runValidationFromContent } from '../../cli-runner.js';
import { renderOperationOutcomeOutput } from '../../cli-renderer.js';
import type { CliOptions } from '../../cli-worker-pool.js';
import { executeBatchValidation } from '../../core/batch-validator.js';
import { validateCodeSystemReference } from '../../core/executors/terminology-code-system-reference-rules.js';
import { validateCodeableConceptTranslations } from '../../core/executors/terminology-translation-rules.js';
import { TerminologyValidationPipeline } from '../../core/executors/terminology-validation-pipeline.js';
import { buildSnapshotIndex, detectUnknownProperties } from '../../core/executors/unknown-property-walker.js';
import { parseFhirXml } from '../../input/fhir-xml-node-converter.js';
import { parseFhirJson, parseFhirNdjson } from '../../input/issue-source-location.js';
import { applyFixPatch } from '../../issues/fix-applier.js';
import { buildBindingViolationDetails, normalizeResourceType } from '../../issues/issue-factory.js';
import { formatMessage, getHumanReadableMessage } from '../../issues/message-templates.js';
import { LastUpdatedValidator, SourceValidator, VersionIdValidator } from '../../metadata/metadata-validator-refactored.js';
import { isKnownSecurityLabelCode, ProfileValidator, SecurityValidator, TagValidator, validateUriFormat } from '../../metadata/profile-validators.js';
import { generateLockFile, lockFileHash } from '../../package-resolver/canonical-pinner.js';
import { BatchedReferenceChecker } from '../../reference/batched-reference-checker.js';
import { BundleReferenceResolver } from '../../reference/bundle-reference-resolver.js';
import { CircularReferenceDetector } from '../../reference/circular-reference-detector.js';
import { ReferenceCircuitBreaker } from '../../reference/reference-circuit-breaker.js';
import { buildReferenceProbeUrl, executeReferenceProbe, ReferenceCheckCache, resolveBatchCheckConfig, type ReferenceParseResult } from '../../reference/reference-type-extractor.js';
import { fhirPathToAllFhirPrimitives, fhirPathToFhirPrimitive, getTypeCategory } from '../../terminology/fhir-type-mapper.js';
import { createTerminologyProviderHost } from '../../terminology/terminology-provider.js';
import { isSafeRegexPattern, testSafeRegex } from '../../utils/safe-regex.js';
import { parseCompiledValidationPack } from '../../validation-pack/compiled-validation-pack-schema.js';
import { buildDependencyListPackagePins } from '../../validation-pack/minimal-zip-reader.js';
import { applyValidationPackIssuePolicies, resolveHapiMessageIdCodes } from '../../validation-pack/validation-pack-routing.js';
import { detectDuplicates, detectValueRangeOutliers } from '../anomaly-cohort-detectors.js';
import { detectTemporalGaps } from '../anomaly-longitudinal-detectors.js';
import { AttachmentValidator } from '../attachment-validator.js';
import { evaluateResolveExistsConstraint } from '../constraint-violation-issue.js';
import { validateElementValueBounds } from '../element-rule-value-bounds.js';
import { validateKnownHl7ExtensionValueType } from '../extension-structure-rules.js';
import { rewriteCollectionTypeOperators, rewritePrimitiveComparisons } from '../fhirpath-as-operator-rewrite.js';
import { evaluateCachedMemberOf, evaluateTrailingMemberOf } from '../fhirpath-memberof-precheck.js';
import { checkFhirpathSandbox, ProfileDatePolicyValidator } from '../fhirpath-sandbox.js';
import { NarrativeValidator } from '../narrative-validator.js';
import { validateNarrativeProfileControls } from '../narrative-xhtml-rules.js';
import { findActiveNarrativeLinks, findDisallowedNarrativeElements, findDisallowedNarrativeLinkSchemes, findForbiddenNarrativePatterns, findInvalidNarrativeAttributes, findInvalidNarrativeUrls, isNarrativeXhtmlWellformed } from '../narrative-xhtml-scanner.js';
import { validatePrimitiveStringFormat } from '../primitive-string-format-validator.js';
import { validateQuestionnaireAnswerTypes } from '../questionnaire-answer-validator.js';
import { validateQuestionnaireQuantityAnswer } from '../questionnaire-quantity-answer.js';
import { validateQuestionnaireSdcConstraints } from '../questionnaire-sdc-validator.js';
import { ResourceSpecificConstraintsValidator } from '../resource-specific-constraints-validator.js';
import { validateObservationConstraints } from '../resource-specific-observation-constraints.js';
import { makeCodeSystemValidateCodeCacheKey, validateContainedValueSetMembership } from '../terminology-api-cache.js';
import type { QuestionnaireItem } from '../terminology-api-client.js';
import { getTerminologyHttpTransport } from '../terminology-http-transport.js';
import { ValueSetCache } from '../valueset-cache.js';
import { collectCodesFromValueSet } from '../valueset-package-expansion.js';

describe("loop15-validator-regressions", () => {
  describe('Loop 15B validator regressions', () => {
    it('rewrites primitive comparisons without corrupting Quantity literals or quoted external constants', () => {
      for (const expr of [
        "value = 1 'kg'",
        'age != 18 years',
        "%'ucum' = system",
      ]) {
        const rewritten = rewritePrimitiveComparisons(expr);
        expect(() => fhirpath.parse(rewritten)).not.toThrow();
      }
      expect(rewritePrimitiveComparisons("value = 1 'kg'")).toContain("1 'kg'");
      expect(rewritePrimitiveComparisons('age != 18 years')).toContain('18 years');
      expect(rewritePrimitiveComparisons("%'ucum' = system")).toContain("(%'ucum').recordsComparisonValue()");
    });

    it('preserves namespaced FHIR.* and System.* type specifiers in rewriteCollectionTypeOperators', () => {
      expect(rewriteCollectionTypeOperators('value as FHIR.Quantity')).toBe('value as FHIR.Quantity');
      expect(rewriteCollectionTypeOperators('value as System.String')).toBe('value as System.String');
      expect(rewriteCollectionTypeOperators('true is System.Boolean')).toBe('true is System.Boolean');
      expect(rewriteCollectionTypeOperators('subject.resolve() is FHIR.Patient')).toBe('subject.resolve() is FHIR.Patient');
      // Unqualified types continue to rewrite for collection safety
      expect(rewriteCollectionTypeOperators('component.value as Quantity')).toBe('component.value.ofType(Quantity)');
    });

    it('defers compound resolve().where()...exists() expressions instead of emitting false-positive violations', () => {
      const obs = {
        resourceType: 'Observation',
        contained: [{ resourceType: 'Patient', id: 'p1', active: true, identifier: [{ value: '123' }] }],
        subject: { reference: '#p1' },
        performer: [{ reference: '#p1' }],
      };

      expect(evaluateResolveExistsConstraint({
        expression: 'subject.resolve().where(active = true).exists() or performer.resolve().exists()',
        context: obs,
        rootResource: obs,
      })).toBeNull();

      expect(evaluateResolveExistsConstraint({
        expression: 'subject.resolve().where(active = true).where(identifier.exists()).exists()',
        context: obs,
        rootResource: obs,
      })).toBeNull();

      // Simple single-where form still evaluates deterministically to true
      expect(evaluateResolveExistsConstraint({
        expression: 'subject.resolve().where(active = true).exists()',
        context: obs,
        rootResource: obs,
      })).toBe(true);
    });

    it('does not hijack compound boolean expressions ending in .memberOf()', async () => {
      const cache = new ValueSetCache();
      const loader = {
        loadValueSet: async () => null,
        hasIncompleteExpansion: async () => false,
      };
      const resource = { status: 'final', code: 'DE' };

      for (const expr of [
        "status = 'final' and code.memberOf('http://hl7.org/fhir/ValueSet/iso3166-1-2')",
        "code.exists() implies code.memberOf('http://hl7.org/fhir/ValueSet/iso3166-1-2')",
        "code.empty() or code.memberOf('http://hl7.org/fhir/ValueSet/iso3166-1-2')",
      ]) {
        expect(evaluateTrailingMemberOf(expr, resource, 'R4', cache)).toBeNull();
        await expect(evaluateCachedMemberOf(expr, resource, cache, loader, 'R4', false)).resolves.toBeNull();
      }
    });

    it('fixes known FHIR R4 Timing.repeat tim-9 expression when multiple when codes are present', async () => {
      const { fixKnownInvariantExpression } = await import('../fhirpath-expression-fixer.js');
      const rawTim9 = "offset.empty() or (when.exists() and ((when in ('C' | 'CM' | 'CD' | 'CV')).not()))";
      const fixed = fixKnownInvariantExpression(rawTim9, 'tim-9', 'R4');
      expect(fixed).not.toBe(rawTim9);
      const compiled = fhirpath.compile(fixed);
      expect(compiled({ offset: 10, when: ['C', 'MORN'] })).toEqual([false]);
      expect(compiled({ offset: 10, when: ['MORN', 'EVE'] })).toEqual([true]);
    });

    it('treats Observation valueBoolean: false and valueInteger: 0 as present for vs-3, obs-6, and obs-7', () => {
      const validVitalSigns = {
        resourceType: 'Observation',
        category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'vital-signs' }] }],
        code: { coding: [{ system: 'http://loinc.org', code: '85354-9' }] },
        component: [
          { code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] }, valueBoolean: false },
          { code: { coding: [{ system: 'http://loinc.org', code: '8462-4' }] }, valueInteger: 0 },
        ],
      };
      expect(validateObservationConstraints(validVitalSigns)).toHaveLength(0);

      const obs6Violation = {
        resourceType: 'Observation',
        code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] },
        valueBoolean: false,
        dataAbsentReason: { coding: [{ code: 'unknown' }] },
      };
      expect(validateObservationConstraints(obs6Violation).map(i => i.code)).toContain('obs-6-violation');
    });

    it('never leaks Patient.birthDate in future-birthDate issues and enforces Condition con-4 when clinicalStatus is absent', () => {
      const validator = new ResourceSpecificConstraintsValidator();
      const patientIssues = validator.validate({
        resourceType: 'Patient',
        birthDate: '2099-03-14',
      });
      const futureIssue = patientIssues.find(i => i.code === 'business-future-birth-date');
      expect(futureIssue).toBeDefined();
      expect(futureIssue?.message).not.toContain('2099-03-14');

      const conditionIssues = validator.validate({
        resourceType: 'Condition',
        abatementDateTime: '2024-05-01',
      });
      expect(conditionIssues.map(i => i.code)).toContain('con-4-violation');
    });

    it('detects disconnected reference cycles in Bundles with unreferenced roots and without fullUrl', () => {
      const detector = new CircularReferenceDetector();
      const bundleWithRoot = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          { fullUrl: 'urn:uuid:pat-1', resource: { resourceType: 'Patient', id: 'p1' } },
          { fullUrl: 'urn:uuid:obs-1', resource: { resourceType: 'Observation', id: 'o1', hasMember: [{ reference: 'urn:uuid:obs-2' }] } },
          { fullUrl: 'urn:uuid:obs-2', resource: { resourceType: 'Observation', id: 'o2', hasMember: [{ reference: 'urn:uuid:obs-1' }] } },
        ],
      };
      expect(detector.detectCircularReferences(bundleWithRoot).hasCircularReference).toBe(true);

      const bundleWithoutFullUrl = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          { resource: { resourceType: 'Observation', id: 'o1', hasMember: [{ reference: 'Observation/o2' }] } },
          { resource: { resourceType: 'Observation', id: 'o2', hasMember: [{ reference: 'Observation/o1' }] } },
        ],
      };
      expect(detector.detectCircularReferences(bundleWithoutFullUrl).hasCircularReference).toBe(true);
    });

    it('guards FixSuggestions and aspect fallback lookups against Object.prototype keys', () => {
      expect(getFixSuggestion('constructor')).toBeUndefined();
      expect(getFixSuggestion('toString')).toBeUndefined();
      expect(getFixSuggestion('structural-constructor')).toBeUndefined();
      expect(getAspectFallback('__proto__')).toBeUndefined();
      expect(getAspectFallback('toString')).toBeUndefined();
    });
  });
});

describe("loop16-validator-regressions", () => {
  describe('Loop 16B validator regressions', () => {
    it('blocks ReDoS sandbox bypass via \\uXXXX Unicode escapes in regex literals and backticked function names', () => {
      const unicodePattern = checkFhirpathSandbox("name.family.matches('\\u0028a+\\u0029+b')");
      expect(unicodePattern.ok).toBe(false);

      const unicodeFnName = checkFhirpathSandbox("name.family.`\\u006datches`('(a+)+b')");
      expect(unicodeFnName.ok).toBe(false);

      const malformedUnicode = checkFhirpathSandbox("name.family.matches('\\u00G1')");
      expect(malformedUnicode.ok).toBe(false);

      const safeExpr = checkFhirpathSandbox("name.family.matches('^[A-Za-z]+$')");
      expect(safeExpr.ok).toBe(true);
    });

    it('flags javascript: and invalid URLs on <area href> in FHIR narratives', () => {
      const xssDiv = '<div xmlns="http://www.w3.org/1999/xhtml"><map name="m"><area shape="rect" coords="0,0,10,10" href="javascript:alert(1)" alt="x"/></map></div>';
      expect(findDisallowedNarrativeLinkSchemes(xssDiv)).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'active-content', scheme: 'javascript' })]),
      );

      const badUrlDiv = '<div xmlns="http://www.w3.org/1999/xhtml"><map name="m"><area href="https://example.org/bad url" alt="x"/></map></div>';
      expect(findInvalidNarrativeUrls(badUrlDiv)).toHaveLength(1);
    });

    it('validates Composition.section[].text narratives even when top-level Composition.text is absent', () => {
      const validator = new NarrativeValidator();
      const issues = validator.validateNarrative(
        {
          resourceType: 'Composition',
          section: [
            {
              title: 'Allergies',
              text: {
                status: 'generated',
                div: '<div xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></div>',
              },
            },
          ],
        },
        'Composition',
      );
      expect(issues.length).toBeGreaterThan(0);
      expect(issues.some(i => i.path?.includes('Composition.section[0].text'))).toBe(true);
    });

    it('does not inject Object.prototype functions when XML contains prototype property element names', () => {
      const parsed = parseFhirXml('<Patient xmlns="http://hl7.org/fhir"><toString value="abc"/></Patient>');
      const resource = parsed.resources[0] as Record<string, unknown>;
      expect(resource.toString).toBe('abc');
      expect(Array.isArray(resource.toString)).toBe(false);
    });

    it('rejects abstract: true concepts in contained ValueSet expansion membership', () => {
      const valueSet = {
        resourceType: 'ValueSet' as const,
        status: 'active' as const,
        expansion: {
          timestamp: '2026-01-01T00:00:00Z',
          contains: [
            {
              system: 'http://example.org/cs',
              code: 'GROUP_ONLY',
              abstract: true,
              contains: [
                { system: 'http://example.org/cs', code: 'LEAF_VALID' },
              ],
            },
          ],
        },
      };
      expect(validateContainedValueSetMembership(valueSet, { system: 'http://example.org/cs', code: 'GROUP_ONLY' })).toBe('invalid');
      expect(validateContainedValueSetMembership(valueSet, { system: 'http://example.org/cs', code: 'LEAF_VALID' })).toBe('valid');
    });

    it('emits FHIR-conformant OperationOutcome with 1..* issue and HL7 issue-type codes', () => {
      const cleanOutcome = JSON.parse(renderOperationOutcomeOutput([{
        file: 'clean.json',
        resourceType: 'Patient',
        valid: true,
        issues: [],
        durationMs: 1,
      }])) as { resourceType: string; issue: Array<{ severity: string; code: string }> };
      expect(cleanOutcome.resourceType).toBe('OperationOutcome');
      expect(cleanOutcome.issue).toHaveLength(1);
      expect(cleanOutcome.issue[0]).toMatchObject({ severity: 'information', code: 'informational' });

      const errorOutcome = JSON.parse(renderOperationOutcomeOutput([{
        file: 'bad.json',
        resourceType: 'Patient',
        valid: false,
        issues: [{ severity: 'error', code: 'structural-cardinality-min', message: 'Missing required', path: 'Patient.name' }],
        durationMs: 1,
      }])) as { issue: Array<{ code: string; details?: { coding?: Array<{ code: string }> } }> };
      expect(errorOutcome.issue[0].code).not.toBe('structural-cardinality-min');
      expect(errorOutcome.issue[0].details?.coding?.[0]?.code).toBe('structural-cardinality-min');
    });
  });
});

describe("loop17-validator-regressions", () => {
  describe('Loop 17 validator regressions', () => {
    it('blocks nested alternation and optional-in-quantifier ReDoS patterns while keeping valid FHIR regexes', () => {
      expect(isSafeRegexPattern('((a|a))+')).toBe(false);
      expect(isSafeRegexPattern('(?:(a|aa))+')).toBe(false);
      expect(isSafeRegexPattern('(a?a?)+')).toBe(false);
      expect(isSafeRegexPattern('(a?a)+')).toBe(false);
      expect(isSafeRegexPattern('(a{0,1}a)+')).toBe(false);

      expect(isSafeRegexPattern('^[0-9]{4}(-[0-9]{2}(-[0-9]{2})?)?$')).toBe(true);
      expect(isSafeRegexPattern('^https?://example\\.org/fhir/[A-Za-z0-9-]+$')).toBe(true);
    });

    it('ignores Object.prototype keys in binding details, resource-type normalization, extensions, and security labels', () => {
      expect(buildBindingViolationDetails('toString', 'constructor')).toBeUndefined();
      expect(buildBindingViolationDetails('valueOf')).toBeUndefined();

      expect(normalizeResourceType('Unknown', 'constructor.id')).toBe('Unknown');
      expect(normalizeResourceType('Unknown', 'toString.value')).toBe('Unknown');
      expect(normalizeResourceType('Unknown', 'patient.id')).toBe('Patient');

      expect(validateKnownHl7ExtensionValueType(
        { url: 'toString', valueString: 'abc' },
        'Patient.extension[0]',
        'Patient',
      )).toEqual([]);

      expect(isKnownSecurityLabelCode('toString', 'R')).toBe(false);
      const securityIssues = new SecurityValidator().validate([
        { system: 'toString', code: 'R' },
        { system: 'http://terminology.hl7.org/CodeSystem/v3-Confidentiality', code: 'NOT_A_CODE' },
      ], 'Patient');
      expect(securityIssues.some(i => i.path === 'meta.security[0].code' && i.code === 'metadata-security-unknown-system')).toBe(true);
      expect(securityIssues.some(i => i.path === 'meta.security[1].code' && i.code === 'metadata-security-unknown-code')).toBe(true);
    });

    it('rejects duplicate XML attributes, flags active schemes across duplicate hrefs, and ignores prototype entities', () => {
      const dupHrefDiv = '<div xmlns="http://www.w3.org/1999/xhtml"><a href="javascript:alert(1)" href="https://example.org">x</a></div>';
      expect(isNarrativeXhtmlWellformed(dupHrefDiv)).toBe(false);
      expect(findActiveNarrativeLinks(dupHrefDiv)).toHaveLength(1);
      expect(findDisallowedNarrativeLinkSchemes(dupHrefDiv)).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'active-content', scheme: 'javascript' })]),
      );

      const protoEntityDiv = '<div xmlns="http://www.w3.org/1999/xhtml"><a href="https://example.org/?q=&toString;">ok</a></div>';
      const urlFindings = findInvalidNarrativeUrls(protoEntityDiv);
      expect(urlFindings[0]?.url).not.toContain('function toString');
    });

    it('fires onResourceValidated for every deduplicated duplicate in executeBatchValidation', async () => {
      const r1 = { resourceType: 'Patient', gender: 'male' };
      const r2 = { resourceType: 'Patient', gender: 'male' };
      const r3 = { resourceType: 'Patient', gender: 'male' };
      const notified: unknown[] = [];

      const sdLoader = {
        setProfileResolutionContext: vi.fn(),
        loadProfile: vi.fn(),
        loadProfilesBatch: vi.fn(async () => new Map()),
      } as never;
      const profileCache = {
        get: vi.fn(() => ({ resourceType: 'StructureDefinition', snapshot: { element: [] } })),
        set: vi.fn(),
      } as never;
      const snapshotGenerator = { ensureSnapshot: vi.fn() } as never;

      const results = await executeBatchValidation(
        [r1, r2, r3],
        {
          fhirVersion: 'R4',
          onResourceValidated: (resource) => { notified.push(resource); },
        },
        {
          sdLoader,
          profileCache,
          snapshotGenerator,
          validateResource: vi.fn(async () => []),
        },
      );

      expect(results.size).toBe(3);
      expect(notified).toEqual([r1, r2, r3]);
    });

    it('enforces SDC minValue/maxValue on valueQuantity and handles scientific-notation maxDecimalPlaces', () => {
      const questionMap = new Map<string, QuestionnaireItem>([
        ['weight', {
          linkId: 'weight',
          type: 'quantity',
          extension: [
            { url: 'http://hl7.org/fhir/StructureDefinition/minValue', valueQuantity: { value: 10, unit: 'kg' } },
            { url: 'http://hl7.org/fhir/StructureDefinition/maxValue', valueQuantity: { value: 200, unit: 'kg' } },
          ],
        }],
        ['dose', {
          linkId: 'dose',
          type: 'decimal',
          extension: [
            { url: 'http://hl7.org/fhir/StructureDefinition/maxDecimalPlaces', valueInteger: 2 },
          ],
        }],
      ]);

      const issues = validateQuestionnaireSdcConstraints(
        [
          { linkId: 'weight', answer: [{ valueQuantity: { value: 2, unit: 'kg' } }] },
          // Different unit (g vs kg) must not falsely compare raw numeric values
          { linkId: 'weight', answer: [{ valueQuantity: { value: 2000, unit: 'g' } }] },
          // 1e-7 has 7 decimal places (> 2) -> must fail
          { linkId: 'dose', answer: [{ valueDecimal: 0.0000001 }] },
          // 1.5e+21 is an integer with 0 fractional digits (<= 2) -> must pass
          { linkId: 'dose', answer: [{ valueDecimal: 1.5e+21 }] },
        ],
        questionMap,
        'QuestionnaireResponse.item',
      );

      expect(issues.map(i => i.code)).toEqual([
        'questionnaire-sdc-minvalue',
        'questionnaire-sdc-maxdecimalplaces',
      ]);
    });

    it('rejects prototype-key contexts and unsafe FHIRPath expressions in ProfileDatePolicyValidator', () => {
      const basePolicy = {
        id: 'test-policy',
        version: '1.0.0',
        sourceSha256: 'a'.repeat(64),
        fhirVersion: 'R4' as const,
        timeZone: 'UTC',
        selectedContext: 'ctx-1',
        contexts: {
          'ctx-1': { packages: ['pkg.a#1.0.0'] },
        },
        rules: [
          {
            profile: 'http://example.org/StructureDefinition/test|1.0.0',
            dateExpression: 'authoredOn',
            contexts: ['toString'],
          },
        ],
      };

      expect(() => new ProfileDatePolicyValidator(basePolicy, { 'pkg.a': '1.0.0' }))
        .toThrow('unknown context');

      expect(() => new ProfileDatePolicyValidator({
        ...basePolicy,
        rules: [
          {
            profile: 'http://example.org/StructureDefinition/test|1.0.0',
            dateExpression: "authoredOn.matches('(a+)+$')",
            contexts: ['ctx-1'],
          },
        ],
      }, { 'pkg.a': '1.0.0' })).toThrow('Unsafe profile-date expression');
    });
  });
});

describe("loop18-validator-regressions", () => {
  describe('Loop 18 validator & validation-types regressions', () => {
    it('does not call global setSourceContext when withSourceContext is available', async () => {
      const setSourceContext = vi.fn();
      const withSourceContext = vi.fn(<T>(_ctx: unknown, fn: () => Promise<T>) => fn());
      const pipeline = new TerminologyValidationPipeline(
        {
          withSourceContext,
          setSourceContext,
          validateBinding: vi.fn(async () => []),
        } as never,
        new ValueSetCache(),
      );

      await pipeline.validate({
        resource: { resourceType: 'Patient', id: 'p1' },
        structureDef: { resourceType: 'StructureDefinition', url: 'http://hl7.org/fhir/StructureDefinition/Patient', snapshot: { element: [] } } as never,
        getValueAtPath: () => undefined,
        sourceContext: { organizationId: 42, serverId: 7 },
      });

      expect(withSourceContext).toHaveBeenCalledOnce();
      expect(setSourceContext).not.toHaveBeenCalled();
    });

    it('prevents __proto__ pollution on parseFhirJson sourceMap and enforces depth/node limits in parseFhirNdjson', () => {
      const parsed = parseFhirJson('{"resourceType":"__proto__"}');
      expect(Object.getPrototypeOf(parsed.sourceMap)).toBeNull();
      expect(parsed.sourceMap['__proto__']).toEqual({ line: 1, column: 1 });

      let deep = '{"a":1}';
      for (let i = 0; i < 15; i++) deep = `{"nested":${deep}}`;
      const ndjson = `{"resourceType":"Patient","x":${deep}}`;
      expect(() => parseFhirNdjson(ndjson, { maxDepth: 10 })).toThrow('depth limit');
      expect(() => parseFhirNdjson('{"resourceType":"Patient","a":{"b":{"c":1}}}', { maxNodes: 2 })).toThrow('node limit');
    });

    it('defaults followRedirects to false, bounds ReferenceCheckCache, and clamps maxConcurrent <= 0', async () => {
      expect(resolveBatchCheckConfig().followRedirects).toBe(false);
      expect(resolveBatchCheckConfig({ maxConcurrent: 0 }).maxConcurrent).toBe(10);
      expect(resolveBatchCheckConfig({ maxConcurrent: -5 }).maxConcurrent).toBe(10);

      const cache = new ReferenceCheckCache(3);
      cache.set('Patient/1', true, 200);
      cache.set('Patient/2', true, 200);
      cache.set('Patient/3', true, 200);
      cache.set('Patient/4', true, 200);
      expect(cache.size).toBe(3);

      const checker = new BatchedReferenceChecker({ baseUrl: '' });
      const result = await checker.checkBatch(['#contained'], { maxConcurrent: 0 });
      expect(result.results).toHaveLength(1);
    });

    it('fails closed in codeInValueSet when validateBinding throws or reports incomplete validation', async () => {
      const cm = {
        resourceType: 'ConceptMap',
        url: 'http://example.org/ConceptMap/test',
        group: [{
          source: 'http://sys-a',
          target: 'http://sys-b',
          element: [{
            valueSet: 'http://example.org/ValueSet/src',
            target: [{
              valueSet: 'http://example.org/ValueSet/tgt',
              relationship: 'not-related-to',
            }],
          }],
        }],
      };
      const supporting = { getAll: () => [cm] } as never;

      const throwingValidator = {
        validateBinding: vi.fn(async () => { throw new Error('tx timeout'); }),
      } as never;
      const incompleteValidator = {
        validateBinding: vi.fn(async () => [{
          severity: 'warning',
          code: 'terminology-valueset-unresolvable',
          message: 'Could not resolve ValueSet',
          path: 'CodeableConcept.coding',
          details: { validationComplete: false },
        }]),
      } as never;

      const resource = {
        resourceType: 'Observation',
        code: {
          coding: [
            { system: 'http://sys-a', code: 'A1' },
            { system: 'http://sys-b', code: 'B1' },
          ],
        },
      };

      expect(await validateCodeableConceptTranslations(resource, [], throwingValidator, 'R4', supporting)).toEqual([]);
      expect(await validateCodeableConceptTranslations(resource, [], incompleteValidator, 'R4', supporting)).toEqual([]);
    });

    it('handles Object.prototype keys safely in validation-types, CodeSystem references, and FHIR type mapping', async () => {
      expect(resolveHapiMessageIdCodes('constructor')).toEqual(['constructor']);
      expect(resolveHapiMessageIdCodes('hasOwnProperty')).toEqual(['hasOwnProperty']);
      expect(normalizeValidationAspect('constructor')).toBe('constructor');
      expect(normalizeValidationAspect('__proto__')).toBe('__proto__');
      expect(normalizeValidationAspects({ constructor: { enabled: true }, structural: { enabled: true } }))
        .toEqual({ constructor: { enabled: true }, structural: { enabled: true } });

      expect(fhirPathToFhirPrimitive('toString')).toBeNull();
      expect(fhirPathToAllFhirPrimitives('constructor')).toEqual([]);
      expect(getTypeCategory('valueOf')).toBe('valueOf');

      const csIssues = await validateCodeSystemReference(
        { system: 'constructor', code: '123' },
        'Observation.code.coding',
        0,
        true,
        'not-found',
        'R4',
      );
      expect(csIssues.some(i => i.code === 'terminology-codesystem-unresolvable')).toBe(true);
    });

    it('ignores empty/version-only entries in ignoredCodeSystems and ignoredValueSets and blocks ReDoS in AdvisorRuleSchema', () => {
      const issues = [{
        severity: 'error' as const,
        code: 'terminology-invalid-code',
        aspect: 'terminology' as const,
        message: 'Code X is not valid in ValueSet Y',
        path: 'Observation.code',
      }];
      const res = applyValidationPackIssuePolicies(issues, {
        packId: 'test-pack',
        packVersion: '1.0.0',
        policy: {
          ignoredCodeSystems: ['', '  ', '|1.0'],
          ignoredValueSets: ['', '|2.0'],
        } as never,
      });
      expect(res.resultIssues).toHaveLength(1);
      expect(res.excludedCount).toBe(0);

      expect(AdvisorRuleSchema.safeParse({
        id: 'r1',
        action: 'suppress',
        match: { messageRegex: '((a)+)+' },
      }).success).toBe(false);
      expect(AdvisorRuleSchema.safeParse({
        id: 'r2',
        action: 'suppress',
        match: { messageRegex: '(a|aa)+' },
      }).success).toBe(false);
      expect(AdvisorRuleSchema.safeParse({
        id: 'r3',
        action: 'suppress',
        match: { messageRegex: '(a{1,50})+' },
      }).success).toBe(false);
      expect(AdvisorRuleSchema.safeParse({
        id: 'r4',
        action: 'suppress',
        match: { pathRegex: '^Patient\\.identifier\\[\\d+\\]\\.system$' },
      }).success).toBe(true);
    });
  });
});

describe("loop21-validator-regressions", () => {
  function makeParseResult(
    reference: string,
    referenceType: ReferenceParseResult['referenceType'],
  ): ReferenceParseResult {
    return {
      original: reference,
      referenceType,
      isValid: true,
      resourceType: 'Patient',
      resourceId: '123',
    };
  }

  describe('Loop 21 validator regressions', () => {
    it('omits raw clinical/PHI metadata values from validator details and non-string messageParams', () => {
      const secret = 'Erika-Mustermann-KVNR-99887766';
      const profileValidator = new ProfileValidator();
      const securityValidator = new SecurityValidator();
      const tagValidator = new TagValidator();
      const lastUpdatedValidator = new LastUpdatedValidator();
      const sourceValidator = new SourceValidator();
      const versionIdValidator = new VersionIdValidator();

      const cases = [
        profileValidator.validateUrls({ secret }, 'Patient'),
        profileValidator.validateUrls([{ secret }], 'Patient'),
        securityValidator.validate({ secret }, 'Patient'),
        tagValidator.validate({ secret }, 'Patient'),
        lastUpdatedValidator.validate({ secret }, 'Patient'),
        sourceValidator.validate({ secret }, 'Patient'),
        versionIdValidator.validateFormat({ secret }, 'Patient'),
      ].flat();

      expect(cases.length).toBeGreaterThanOrEqual(7);
      const serialized = JSON.stringify(cases);
      expect(serialized).not.toContain(secret);
      for (const issue of cases) {
        expect(issue.details).not.toHaveProperty('actualValue');
        expect(issue.details).toHaveProperty('actualType');
      }
    });

    it('rejects non-HTTP absolute schemes and path-traversal relative references in probe URLs', () => {
      const config = {
        baseUrl: 'https://fhir.example.org/fhir',
        allowExternalAbsoluteReferences: true,
        allowSameOriginAbsoluteReferences: true,
      };

      expect(buildReferenceProbeUrl('file:///etc/passwd', makeParseResult('file:///etc/passwd', 'absolute'), config)).toBeNull();
      expect(buildReferenceProbeUrl('javascript:alert(1)', makeParseResult('javascript:alert(1)', 'absolute'), config)).toBeNull();
      expect(buildReferenceProbeUrl('data:text/plain,hello', makeParseResult('data:text/plain,hello', 'absolute'), config)).toBeNull();
      expect(buildReferenceProbeUrl('../admin/secrets', makeParseResult('../admin/secrets', 'relative'), config)).toBeNull();
      expect(buildReferenceProbeUrl('Patient/%2e%2e/%2e%2e/admin', makeParseResult('Patient/%2e%2e/%2e%2e/admin', 'relative'), config)).toBeNull();
      expect(buildReferenceProbeUrl('Patient\\..\\admin', makeParseResult('Patient\\..\\admin', 'relative'), config)).toBeNull();
      expect(buildReferenceProbeUrl('Patient/123', makeParseResult('Patient/123', 'relative'), config))
        .toBe('https://fhir.example.org/fhir/Patient/123');
    });

    it('treats unfollowed 3xx redirects as non-existent instead of caching exists=true', async () => {
      const cache = new ReferenceCheckCache();
      const circuitBreaker = new ReferenceCircuitBreaker();
      const httpClient = {
        head: vi.fn().mockResolvedValue({ status: 302 }),
        get: vi.fn().mockResolvedValue({ status: 302 }),
      };

      const result = await executeReferenceProbe({
        reference: 'Patient/123',
        parseResult: makeParseResult('Patient/123', 'relative'),
        cache,
        circuitBreaker,
        config: {
          baseUrl: 'https://fhir.example.org/fhir',
          allowExternalAbsoluteReferences: false,
          allowSameOriginAbsoluteReferences: true,
          followRedirects: false,
          timeoutMs: 1000,
          maxConcurrent: 2,
          enableCache: true,
          cacheTtlMs: 60_000,
          enableCircuitBreaker: true,
        },
        httpClient,
      });

      expect(result.exists).toBe(false);
      expect(result.statusCode).toBe(302);
      expect(result.errorMessage).toContain('302');
      expect(cache.get('Patient/123')).toBeNull();
    });

    it('enforces cumulative NDJSON maxNodes instead of clamping remainingNodes to 1', () => {
      const ndjson = [
        JSON.stringify({ resourceType: 'Patient', id: '1', active: true }),
        JSON.stringify({ resourceType: 'Patient', id: '2', active: true }),
        JSON.stringify({ resourceType: 'Patient', id: '3', active: true }),
      ].join('\n');

      expect(() => parseFhirNdjson(ndjson, { maxNodes: 2 })).toThrow(/node limit/i);
    });

    it('uses null-prototype XML sourceMap and rejects prototype-polluting root element names', () => {
      const parsed = parseFhirXml('<Patient xmlns="http://hl7.org/fhir"><id value="p1"/></Patient>');
      expect(Object.getPrototypeOf(parsed.sourceMap)).toBeNull();
      expect(() => parseFhirXml('<__proto__ xmlns="http://hl7.org/fhir"><id value="x"/></__proto__>'))
        .toThrow(/Unsafe FHIR XML root element name/i);
      expect(() => parseFhirXml('<constructor xmlns="http://hl7.org/fhir"><id value="x"/></constructor>'))
        .toThrow(/Unsafe FHIR XML root element name/i);
    });

    it('guards template lookup against Object.prototype keys in formatMessage and getHumanReadableMessage', () => {
      expect(formatMessage('toString', {})).toBe('Validation issue: toString');
      expect(formatMessage('constructor', { message: 'custom' })).toBe('custom');
      expect(getHumanReadableMessage('valueOf', {})).toBe('Validation issue: valueOf');
    });

    it('validates urn:uuid: strictly as UUID instead of accepting malformed UUIDs as generic URNs', () => {
      const valid = validateUriFormat('urn:uuid:550e8400-e29b-41d4-a716-446655440000');
      expect(valid).toMatchObject({ isValid: true, type: 'uuid' });

      const malformed = validateUriFormat('urn:uuid:not-a-uuid');
      expect(malformed).toMatchObject({ isValid: false, type: 'uuid' });
    });

    it('splits system|code ValueSet expansion entries and terminates on cyclic expansion contains', async () => {
      const cyclicNode: Record<string, unknown> = {
        system: 'http://loinc.org',
        code: '1234-5',
        display: 'Example',
      };
      cyclicNode.contains = [cyclicNode];

      const cyclicHost = createTerminologyProviderHost({
        expandValueSet: async () => ({
          resourceType: 'ValueSet',
          expansion: {
            contains: [cyclicNode as unknown as { system: string; code: string; display?: string }],
          },
        }),
      });

      const expanded = await cyclicHost.execute({
        method: 'expandValueSet',
        args: ['http://example.org/vs/cyclic'],
        config: {},
      });
      expect(expanded?.has('http://loinc.org|1234-5')).toBe(true);

      const localHost = createTerminologyProviderHost({
        expandValueSet: async () => ['http://loinc.org|8867-4', '8867-4', 'active'],
      });
      const localExpanded = await localHost.execute({
        method: 'expandValueSetResource',
        args: ['http://example.org/vs/local'],
        config: {},
      });
      expect(localExpanded?.expansion?.contains).toEqual([
        { system: 'http://loinc.org', code: '8867-4' },
        { code: 'active' },
      ]);
    });
  });
});

describe("loop22-validator-regressions", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function baseCliOptions(overrides: Partial<CliOptions> = {}): CliOptions {
    return {
      paths: [],
      format: 'json',
      failOn: 'error',
      include: [],
      exclude: [],
      stdin: true,
      quiet: true,
      ...overrides,
    };
  }

  describe('Loop 22 validator & embedded CLI regressions', () => {
    it('rejects adjacent and chained unbounded quantifiers in isSafeRegexPattern without hanging', () => {
      const start = Date.now();
      expect(isSafeRegexPattern('a*a*a*a*a*a*a*a*a*a*a*a*b')).toBe(false);
      expect(isSafeRegexPattern('.*a.*a.*a.*a.*a.*b')).toBe(false);
      expect(isSafeRegexPattern('a+b?a+')).toBe(false);
      expect(testSafeRegex('a*a*a*a*a*a*a*a*a*a*a*a*b', 'a'.repeat(40) + 'c')).toBeNull();
      expect(Date.now() - start).toBeLessThan(100);

      // Legitimate FHIR patterns continue to pass.
      expect(isSafeRegexPattern('^[A-Za-z0-9\\-\\.]{1,64}$')).toBe(true);
      expect(isSafeRegexPattern('^https?://[^\\s]+$')).toBe(true);
    });

    it('never leaks raw clinical JSON or XML excerpts in parse errors', async () => {
      const phi = 'ErikaMustermannKVNR99887766';
      const jsonResult = await runValidationFromContent(
        `{"resourceType":"Patient","name":[{"family":${phi}}]}`,
        'patient.json',
        baseCliOptions(),
      );
      expect(jsonResult.summary.errors).toBe(1);
      expect(jsonResult.results[0]?.error).toContain('Invalid JSON syntax in FHIR input');
      expect(JSON.stringify(jsonResult)).not.toContain(phi);

      expect(() => parseFhirXml(`<Patient xmlns="http://hl7.org/fhir"><text value="${phi}"`)).toThrow(/Malformed FHIR XML input at line/i);
      try {
        parseFhirXml(`<Patient xmlns="http://hl7.org/fhir"><id value="${phi}" bad=attr/>`);
      } catch (err) {
        expect(err instanceof Error ? err.message : String(err)).not.toContain(phi);
      }
    });

    it('does not flatten compiled pack messageTransforms into global advisorRules', () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'loop22-pack-'));
      tempDirs.push(dir);
      const packPath = path.join(dir, 'pack.json');
      writeFileSync(packPath, JSON.stringify({
        schemaVersion: '1.0',
        id: 'loop22-pack',
        version: '1.0.0',
        sourceFormat: 'records-pack',
        sourceSha256: 'a'.repeat(64),
        fhirVersion: 'R4',
        packageRefs: [{
          id: 'de.example.pkg',
          version: '1.0.0',
          sha256: 'b'.repeat(64),
          source: 'registry',
        }],
        dependencyLists: [{
          id: 'dep-old',
          packages: ['de.example.pkg#1.0.0'],
          validFrom: '2022-01-01',
          validTill: '2022-12-31',
          messageTransforms: [{
            severityLevelFrom: 'error',
            severityLevelTo: 'ignore',
            locatorString: 'suppress-old',
          }],
        }],
        policy: {
          unknownProfilePolicy: 'unsupported',
          unknownExtensionPolicy: 'allow',
          messageTransforms: [],
        },
      }));

      const ctx = resolveCliExecutionContext(baseCliOptions({ pack: packPath }));
      expect(ctx?.compiledPack?.id).toBe('loop22-pack');
      expect(ctx?.advisorRules).toBeUndefined();
    });

    it('rejects undeclared package/*.tgz tarballs inside compiled pack ZIP archives', async () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'loop22-zip-'));
      tempDirs.push(dir);
      const zipPath = path.join(dir, 'rogue-pack.zip');
      const manifest = {
        schemaVersion: '1.0',
        id: 'rogue-test',
        version: '1.0.0',
        sourceFormat: 'records-pack',
        sourceSha256: 'a'.repeat(64),
        fhirVersion: 'R4',
        packageRefs: [{
          id: 'de.example.declared',
          version: '1.0.0',
          sha256: 'b'.repeat(64),
          source: 'registry',
        }],
        dependencyLists: [{ id: 'dep-1', packages: ['de.example.declared#1.0.0'] }],
        policy: { unknownProfilePolicy: 'unsupported', unknownExtensionPolicy: 'allow' },
      };
      const bytes = zipSync({
        'pack.json': new TextEncoder().encode(JSON.stringify(manifest)),
        'package/hl7.fhir.r4.core-4.0.1.tgz': new TextEncoder().encode('rogue-tarball'),
      });
      writeFileSync(zipPath, bytes);

      await expect(loadCompiledPackArchive(zipPath, path.join(dir, 'cas')))
        .rejects.toThrow(/undeclared package tarball/i);
    });

    it('terminates on symlink directory cycles and evaluates backtracking glob patterns in linear time', () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'loop22-walk-'));
      tempDirs.push(dir);
      const sub = path.join(dir, 'sub');
      mkdirSync(sub);
      writeFileSync(path.join(sub, 'patient.json'), '{"resourceType":"Patient"}');
      symlinkSync(dir, path.join(sub, 'loop'));

      const found = Array.from(walkFhirInput(dir));
      expect(found).toHaveLength(1);
      expect(found[0]).toContain('patient.json');

      const start = Date.now();
      expect(matchesGlob('a'.repeat(40) + 'c', 'a*a*a*a*a*a*a*a*a*a*a*a*b')).toBe(false);
      expect(matchesGlob('dir/sub/patient.json', '**/**/**/patient.json')).toBe(true);
      expect(Date.now() - start).toBeLessThan(100);
    });

    it('rejects advisor rules missing id in loadAdvisorRulesFromFile and guards missing ids in applyAdvisorRules', () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'loop22-adv-'));
      tempDirs.push(dir);
      const badPath = path.join(dir, 'bad-advisor.json');
      writeFileSync(badPath, JSON.stringify([
        { action: 'suppress', match: { code: 'x' } },
        { action: 'suppress', match: { code: 'y' } },
      ]));

      expect(() => loadAdvisorRulesFromFile(badPath)).toThrow(/AdvisorRule/i);

      const res = applyAdvisorRules(
        [],
        [{ id: undefined as unknown as string, action: 'suppress', match: { code: 'x' } }, { id: 'r2', action: 'suppress', match: { code: 'y' } }],
      );
      expect(res.resultIssues).toEqual([]);
    });

    it('rejects unsafe package identities in compiledValidationPackSchema and uses null-proto pins', () => {
      expect(() => parseCompiledValidationPack({
        schemaVersion: '1.0',
        id: 'bad-id-pack',
        version: '1.0.0',
        sourceFormat: 'records-pack',
        sourceSha256: 'a'.repeat(64),
        fhirVersion: 'R4',
        packageRefs: [{ id: '../../evil', version: '1.0.0', sha256: 'b'.repeat(64), source: 'registry' }],
        dependencyLists: [{ id: 'dep-1', packages: ['../../evil#1.0.0'] }],
        policy: { unknownProfilePolicy: 'unsupported', unknownExtensionPolicy: 'allow' },
      })).toThrow();

      const { packageVersionPins } = buildDependencyListPackagePins({
        id: 'dep-1',
        packages: ['de.example.pkg#1.0.0'],
        messageTransforms: [],
      });
      expect(Object.getPrototypeOf(packageVersionPins)).toBeNull();
    });
  });
});

describe("loop23-validator-regressions", () => {
  describe('Loop 23 validator regressions', () => {
    it('redacts PHI from base64Binary, date, time, uuid, and PHI-sensitive dateTime format errors', () => {
      const base64Secret = 'SGVsbG8tUEhJLVNlY3JldCEhIQ==@@@';
      const b64Issue = validatePrimitiveStringFormat(base64Secret, 'base64Binary', 'Binary.data');
      expect(b64Issue).not.toBeNull();
      expect(JSON.stringify(b64Issue)).not.toContain(base64Secret.slice(0, 10));

      const dobIssue = validatePrimitiveStringFormat('1984-13-45', 'date', 'Patient.birthDate');
      expect(dobIssue).not.toBeNull();
      expect(JSON.stringify(dobIssue)).not.toContain('1984-13-45');

      const deceasedIssue = validatePrimitiveStringFormat('2024-02-30T10:00:00Z', 'dateTime', 'Patient.deceasedDateTime');
      expect(deceasedIssue).not.toBeNull();
      expect(JSON.stringify(deceasedIssue)).not.toContain('2024-02-30');

      const uuidIssue = validatePrimitiveStringFormat('urn:uuid:12345678-dead-beef-cafe', 'uuid', 'Patient.identifier.value');
      expect(uuidIssue).not.toBeNull();
      expect(JSON.stringify(uuidIssue)).not.toContain('12345678');
    });

    it('redacts raw clinical values, patient IDs, and clinical dates from anomaly detectors', () => {
      const outlierObs = [
        ...Array.from({ length: 12 }, (_, idx) => ({
          resourceType: 'Observation',
          id: `obs-${idx}`,
          code: { coding: [{ system: 'http://loinc.org', code: '2339-0' }] },
          valueQuantity: { value: 90 + (idx % 3), unit: 'mg/dL' },
        })),
        {
          resourceType: 'Observation',
          id: 'obs-outlier',
          code: { coding: [{ system: 'http://loinc.org', code: '2339-0' }] },
          valueQuantity: { value: 9876.54, unit: 'mg/dL' },
        },
      ];
      const outlierFindings = detectValueRangeOutliers(outlierObs);
      expect(outlierFindings.length).toBeGreaterThan(0);
      expect(JSON.stringify(outlierFindings)).not.toContain('9876.54');

      const dupFindings = detectDuplicates([
        {
          resourceType: 'Observation',
          id: 'obs-a',
          subject: { reference: 'Patient/secret-patient-77' },
          code: { coding: [{ system: 'http://loinc.org', code: '2339-0' }] },
          effectiveDateTime: '2024-03-14T11:22:33Z',
        },
        {
          resourceType: 'Observation',
          id: 'obs-b',
          subject: { reference: 'Patient/secret-patient-77' },
          code: { coding: [{ system: 'http://loinc.org', code: '2339-0' }] },
          effectiveDateTime: '2024-03-14T11:22:33Z',
        },
      ]);
      expect(dupFindings.length).toBeGreaterThan(0);
      expect(JSON.stringify(dupFindings)).not.toContain('secret-patient-77');
      expect(JSON.stringify(dupFindings)).not.toContain('2024-03-14T11:22:33Z');

      const gapFindings = detectTemporalGaps([
        { resourceType: 'Observation', id: 'o-1', subject: { reference: 'Patient/secret-patient-42' }, code: { coding: [{ system: 'http://loinc.org', code: '2339-0' }] }, effectiveDateTime: '2020-01-01T00:00:00Z' },
        { resourceType: 'Observation', id: 'o-2', subject: { reference: 'Patient/secret-patient-42' }, code: { coding: [{ system: 'http://loinc.org', code: '2339-0' }] }, effectiveDateTime: '2024-06-15T00:00:00Z' },
      ], 365);
      expect(gapFindings.length).toBeGreaterThan(0);
      expect(JSON.stringify(gapFindings)).not.toContain('secret-patient-42');
      expect(JSON.stringify(gapFindings)).not.toContain('2020-01-01');
      expect(JSON.stringify(gapFindings)).not.toContain('2024-06-15');
    });

    it('compares Quantity bounds across UCUM units (1000 mg vs 1 g), rejects unitless/unit mismatch, and redacts raw values', () => {
      const element: ElementDefinition = {
        id: 'Observation.valueQuantity',
        path: 'Observation.valueQuantity',
        maxValueQuantity: { value: 1, code: 'g', system: 'http://unitsofmeasure.org' },
      };

      const equalIssues = validateElementValueBounds(
        { value: 1000, code: 'mg', system: 'http://unitsofmeasure.org' },
        element,
        'Observation.valueQuantity',
      );
      expect(equalIssues).toHaveLength(0);

      const exceedIssues = validateElementValueBounds(
        { value: 1500, code: 'mg', system: 'http://unitsofmeasure.org' },
        element,
        'Observation.valueQuantity',
      );
      expect(exceedIssues.length).toBeGreaterThan(0);
      expect(JSON.stringify(exceedIssues)).not.toContain('1500');

      const unitlessIssues = validateElementValueBounds(
        { value: 500 },
        element,
        'Observation.valueQuantity',
      );
      expect(unitlessIssues).toHaveLength(0);
    });

    it('rejects Object.prototype property names in Questionnaire UCUM conversion and redacts actual values', () => {
      const maxExt = [{
        url: 'http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaire-maxQuantity',
        valueQuantity: { value: 100, code: 'kg' },
      }];

      const protoIssues = validateQuestionnaireQuantityAnswer(
        { value: 42, code: 'toString' },
        maxExt,
        'QuestionnaireResponse.item[0].answer[0].valueQuantity',
      );
      expect(protoIssues.filter(i => i.code === 'questionnaire-quantity-max')).toHaveLength(0);

      const maxIssues = validateQuestionnaireQuantityAnswer(
        { value: 250.75, code: 'kg' },
        maxExt,
        'QuestionnaireResponse.item[0].answer[0].valueQuantity',
      );
      expect(maxIssues.length).toBeGreaterThan(0);
      expect(JSON.stringify(maxIssues)).not.toContain('250.75');
    });

    it('blocks polynomial ReDoS, exponential alternation chains, and default FHIRPath repeat()', () => {
      expect(isSafeRegexPattern('.*a.*b.*c')).toBe(false);
      expect(isSafeRegexPattern('(a|aa)(a|aa)(a|aa)(a|aa)(a|aa)(a|aa)(a|aa)')).toBe(false);
      expect(isSafeRegexPattern('^[A-Z]{2,4}-[0-9]+$')).toBe(true);

      const blocked = checkFhirpathSandbox('entry.repeat(resource.contained)');
      expect(blocked.ok).toBe(false);

      const allowedForCoreSd = checkFhirpathSandbox('entry.repeat(resource.contained)', { allowRepeat: true });
      expect(allowedForCoreSd.ok).toBe(true);
    });

    it('streams and enforces maxContentLength and manual redirects on terminology fetch transport', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        expect(init?.redirect).toBe('manual');
        const chunk = new Uint8Array(64).fill(65);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(chunk);
            controller.enqueue(chunk);
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
      });

      try {
        const transport = getTerminologyHttpTransport();
        await expect(transport.get('https://tx.example.org/fhir/metadata', {
          maxContentLength: 100,
        })).rejects.toThrow(/exceeded/i);
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('handles R5 integer64 string Attachment.size, skips Binary root, and avoids Binary false positives', () => {
      const validator = new AttachmentValidator();
      const binaryIssues = validator.validate({
        resourceType: 'Binary',
        id: 'bin-1',
        contentType: 'application/pdf',
        data: Buffer.from('hello').toString('base64'),
      });
      expect(binaryIssues).toHaveLength(0);

      const attachmentIssues = validator.validate({
        resourceType: 'DocumentReference',
        id: 'doc-1',
        content: [{
          attachment: {
            contentType: 'text/plain',
            data: Buffer.from('hello').toString('base64'),
            size: '5',
          },
        }],
      });
      expect(attachmentIssues.filter(i => i.code === 'attachment-size-mismatch')).toHaveLength(0);
    });

    it('memoizes diamond ValueSet compositions and safely hashes __proto__ package names in lock files', async () => {
      let resolveCalls = 0;
      const vsMap = new Map<string, ValueSet>();
      vsMap.set('http://example.org/vs/leaf', {
        resourceType: 'ValueSet',
        url: 'http://example.org/vs/leaf',
        compose: { include: [{ system: 'http://example.org/cs', concept: [{ code: 'C1' }] }] },
      });
      for (let level = 1; level <= 5; level++) {
        const prev = level === 1 ? 'http://example.org/vs/leaf' : `http://example.org/vs/lvl${level - 1}`;
        vsMap.set(`http://example.org/vs/lvl${level}`, {
          resourceType: 'ValueSet',
          url: `http://example.org/vs/lvl${level}`,
          compose: { include: [{ valueSet: [prev] }, { valueSet: [prev] }] },
        });
      }
      const codes = await collectCodesFromValueSet(
        vsMap.get('http://example.org/vs/lvl5')!,
        {
          loadValueSetResource: async (url: string) => {
            resolveCalls++;
            return vsMap.get(url) ?? null;
          },
          loadCodeSystemResource: async () => null,
        } as never,
        new Set<string>(),
        0,
      );
      expect(codes).toContain('C1');
      expect(resolveCalls).toBeLessThanOrEqual(10);

      const pinnedWithProto = new Map([
        ['__proto__', { package: 'evil.pkg@1.0.0', resourceType: 'StructureDefinition', version: '1.0.0', reason: 'test' }],
        ['http://hl7.org/fhir/StructureDefinition/Patient', { package: 'hl7.fhir.r4.core@4.0.1', resourceType: 'StructureDefinition', version: '4.0.1', reason: 'core' }],
      ]);
      const pinnedWithoutProto = new Map([
        ['http://hl7.org/fhir/StructureDefinition/Patient', { package: 'hl7.fhir.r4.core@4.0.1', resourceType: 'StructureDefinition', version: '4.0.1', reason: 'core' }],
      ]);
      const lockA = generateLockFile(pinnedWithProto, ['hl7.fhir.r4.core@4.0.1'], [], 2, '0.18.1');
      const lockB = generateLockFile(pinnedWithoutProto, ['hl7.fhir.r4.core@4.0.1'], [], 1, '0.18.1');
      expect(Object.getPrototypeOf(lockA.pinnedCanonicals)).toBeNull();
      expect(lockFileHash(lockA)).not.toBe(lockFileHash(lockB));
    });
  });
});

describe("loop24-validator-regressions", () => {
  describe('Loop 24 validator & validation-types regressions', () => {
    it('blocks bounded exponential ReDoS patterns in both safe-regex and AdvisorRuleSchema while keeping valid FHIR regexes', () => {
      const boundedBoom = `${'a{0,19}'.repeat(6)}b`;
      const optionalBoom = `${'a?'.repeat(35)}${'a'.repeat(35)}`;
      const validFhirDate = '^([0-9]([0-9]([0-9][1-9]|[1-9]0)|[1-9]00)|[1-9]000)(-(0[1-9]|1[0-2])(-(0[1-9]|[1-2][0-9]|3[0-1]))?)?$';

      expect(isSafeRegexPattern(boundedBoom)).toBe(false);
      expect(isSafeRegexPattern(optionalBoom)).toBe(false);
      expect(isSafeRegexPattern(validFhirDate)).toBe(true);

      expect(AdvisorRuleSchema.safeParse({
        id: 'rule-1',
        action: 'suppress',
        match: { messageRegex: boundedBoom },
      }).success).toBe(false);

      expect(AdvisorRuleSchema.safeParse({
        id: 'rule-2',
        action: 'suppress',
        match: { messageRegex: 'a+a+a+a+b' },
      }).success).toBe(false);

      expect(AdvisorRuleSchema.safeParse({
        id: 'rule-3',
        action: 'suppress',
        match: { messageRegex: '^[A-Z]{2,4}-[0-9]+$' },
      }).success).toBe(true);
    });

    it('redacts raw clinical narrative text in narrative-source-class-missing issues', () => {
      const sd: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/sd/strict-narrative',
        name: 'StrictNarrative',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        snapshot: {
          element: [{
            id: 'Patient.text',
            path: 'Patient.text',
            extension: [{
              url: 'http://hl7.org/fhir/StructureDefinition/narrative-source-control',
              valueCode: 'required',
            }],
          }],
        },
      };
      const issues = validateNarrativeProfileControls(
        {
          resourceType: 'Patient',
          text: {
            status: 'generated',
            div: '<div xmlns="http://www.w3.org/1999/xhtml"><p>Patient Jane Secret-PHI DOB 1981-02-03</p></div>',
          },
        },
        sd,
        'Patient',
      );
      expect(issues.length).toBeGreaterThan(0);
      expect(JSON.stringify(issues)).not.toContain('Secret-PHI');
      expect(JSON.stringify(issues)).not.toContain('1981-02-03');
      expect((issues[0].details as Record<string, unknown>)?.snippet).toBeUndefined();
      expect((issues[0].details as Record<string, unknown>)?.textLength).toBeGreaterThan(0);
    });

    it('redacts raw clinical values in QuestionnaireResponse answer and SDC validation issues', () => {
      const answerIssues = validateQuestionnaireAnswerTypes(
        [{ valueString: 'Sensitive Diagnosis Notes 998877' }],
        {
          linkId: 'q1',
          type: 'string',
          answerOption: [{ valueString: 'AllowedOption' }],
        },
        'QuestionnaireResponse.item[0].answer',
      );
      expect(answerIssues.length).toBeGreaterThan(0);
      expect(JSON.stringify(answerIssues)).not.toContain('Sensitive Diagnosis Notes 998877');

      const questionMap = new Map([[
        'q2',
        {
          linkId: 'q2',
          type: 'decimal',
          extension: [
            { url: 'http://hl7.org/fhir/StructureDefinition/maxDecimalPlaces', valueInteger: 2 },
            { url: 'http://hl7.org/fhir/StructureDefinition/maxValue', valueDecimal: 50 },
          ],
        },
      ]]);
      const sdcIssues = validateQuestionnaireSdcConstraints(
        [{
          linkId: 'q2',
          answer: [{ valueDecimal: 123.456789 }],
        }],
        questionMap,
        'QuestionnaireResponse.item',
      );
      expect(sdcIssues.length).toBe(2);
      expect(JSON.stringify(sdcIssues)).not.toContain('123.456789');
    });

    it('does not silently bypass unknown-property validation on resources with >=3 unknown top-level keys', async () => {
      const sd: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/Patient',
        name: 'Patient',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        snapshot: {
          element: [
            { id: 'Patient', path: 'Patient' },
            { id: 'Patient.id', path: 'Patient.id' },
            { id: 'Patient.active', path: 'Patient.active' },
            { id: 'Patient.gender', path: 'Patient.gender' },
            { id: 'Patient.birthDate', path: 'Patient.birthDate' },
            { id: 'Patient.name', path: 'Patient.name' },
          ],
        },
      };
      const index = buildSnapshotIndex(sd);
      const issues = await detectUnknownProperties(
        { resourceType: 'Patient', id: 'p-1', gender: 'male', bogusA: 1, bogusB: 2, bogusC: 3 },
        index,
        'Patient',
        sd.url,
      );
      expect(issues.filter(i => i.code === 'structural-unknown-element')).toHaveLength(3);
    });

    it('eliminates delimiter collisions in CodeSystem $validate-code cache keys', () => {
      const k1 = makeCodeSystemValidateCodeCacheKey('https://tx.example', 'http://cs', 'ABC', undefined, '1.0');
      const k2 = makeCodeSystemValidateCodeCacheKey('https://tx.example', 'http://cs', '1.0|ABC', undefined, undefined);
      expect(k1).not.toBe(k2);

      const k3 = makeCodeSystemValidateCodeCacheKey('https://tx.example', 'http://cs', '123', 'foo|bar');
      const k4 = makeCodeSystemValidateCodeCacheKey('https://tx.example', 'http://cs', '123|foo', 'bar');
      expect(k3).not.toBe(k4);
    });

    it('hardens applyFixPatch & resolvePatch against leading-zero stripping, prose placeholders, sparse arrays, and prototype lookups', () => {
      const leadZero = applyFixPatch(
        { resourceType: 'Patient', identifier: [{ value: 'old' }] },
        { action: 'replace', path: 'Patient.identifier[0].value', value: '00123' },
      );
      expect(leadZero.applied).toBe(true);
      expect((leadZero.resource as { identifier: Array<{ value: unknown }> }).identifier[0].value).toBe('00123');

      const prose = applyFixPatch(
        { resourceType: 'Patient', gender: 'invalid' },
        { action: 'replace', path: 'Patient.gender', value: '(use a code from http://hl7.org/fhir/ValueSet/administrative-gender)' },
      );
      expect(prose.applied).toBe(false);

      const sparse = applyFixPatch(
        { resourceType: 'Patient', name: [] },
        { action: 'add', path: 'Patient.name[99999999].family', value: 'Boom' },
      );
      expect(sparse.applied).toBe(false);

      const protoReplace = applyFixPatch(
        { resourceType: 'Patient' },
        { action: 'replace', path: 'Patient.toString', value: 'hijacked' },
      );
      expect(protoReplace.applied).toBe(false);

      const protoResolve = resolvePatch(
        { action: 'replace', path: 'Patient.gender', value: '{{toString}}' },
        {},
      );
      expect(protoResolve).toBeNull();
    });

    it('does not flag valid contained #id references as unresolved bundle references', () => {
      const resolver = new BundleReferenceResolver();
      const result = resolver.validateBundleReferences({
        resourceType: 'Bundle',
        type: 'collection',
        entry: [{
          fullUrl: 'urn:uuid:11111111-1111-1111-1111-111111111111',
          resource: {
            resourceType: 'MedicationRequest',
            id: 'mr-1',
            contained: [{ resourceType: 'Medication', id: 'med1' }],
            medicationReference: { reference: '#med1' },
          },
        }],
      });
      expect(result.issues.filter(i => i.code === 'unresolved-bundle-reference')).toHaveLength(0);
    });

    it('detects hyphenated disallowed tags, event handlers, self-closing <script/>, and namespaced <xhtml:script>', () => {
      const xhtml = '<div xmlns="http://www.w3.org/1999/xhtml"><x-script onload="alert(1)"></x-script><xhtml:script/><script/></div>';
      expect(findDisallowedNarrativeElements(xhtml)).toContain('x-script');
      expect(findInvalidNarrativeAttributes(xhtml)).toEqual(
        expect.arrayContaining([{ element: 'x-script', attribute: 'onload' }]),
      );
      expect(findForbiddenNarrativePatterns('<div xmlns="http://www.w3.org/1999/xhtml"><script/></div>').length).toBeGreaterThan(0);
      expect(findForbiddenNarrativePatterns('<div xmlns="http://www.w3.org/1999/xhtml"><xhtml:script>1</xhtml:script></div>').length).toBeGreaterThan(0);
    });
  });
});
