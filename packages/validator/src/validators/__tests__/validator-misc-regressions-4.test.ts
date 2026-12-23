import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateLocalCodeSystemCoding } from '../../core/executors/terminology-code-system-reference-rules';
import { buildCodeSystemResultIssues } from '../../core/executors/terminology-code-system-result-issues.js';
import type { FhirResource } from '../../core/profile-loader-utils';
import { createValidationCanonicalAliasContext, withValidationCanonicalAliases, type Constraint, type ElementDefinition, type StructureDefinition } from '../../core/structure-definition-types.js';
import { recordsValidator } from '../../index';
import { resolveNumberSourceAtPath } from '../../input/fhir-xml-node-converter.js';
import { parseFhirJson } from '../../input/issue-source-location.js';
import { getProfileSource, setProfileSource } from '../../persistence/profile-source.js';
import { AnomalyDetector } from '../anomaly-cohort-detectors';
import { BestPracticeValidator } from '../best-practice-validator';
import { validateCanonicalResourceMetadata } from '../canonical-resource-invariant-validator.js';
import { codeSystemIdentitiesEquivalent, isVerifiedCodeSystemResult, normalizeKnownCodeSystemCanonical } from '../code-system-validation-evidence.js';
import { TerminologyResourceValidator } from '../codesystem-resource-validator';
import { checkUriIdentifierValue } from '../complex-type-validator';
import { ConstraintValidator } from '../constraint-validator';
import { unresolvedInternalSystemIssues } from '../contained-resource-validator';
import { compareExactDecimalLexemes, validateElementValueBounds } from '../element-rule-value-bounds.js';
import { createSubsumesFunction } from '../fhirpath-custom-functions';
import { ConstraintExpressionCache } from '../fhirpath-memberof-precheck.js';
import { clearPackageDefinedUrlCachesForTesting, DEFINED_URLS_INDEX_FILENAME, isPackageDefinedUrl } from '../package-defined-urls';
import { findIllegalXmlCharacters, formatIllegalXmlCharacterMessage, isWhitespaceOnlyString } from '../primitive-string-format-validator';
import { validateObservationConstraints } from '../resource-specific-observation-constraints.js';
import { createSDFHIRPathInvocationTable, SDElementMatcher, SDFHIRPathExpressionCache, toFHIRPathInvocationTable } from '../sd-element-matcher.js';
import { SDFHIRPathExecutor } from '../sd-fhirpath-executor.js';
import { SDConstraintCollector } from '../sd-meta-rules';
import { findInlinedResourceConstraints } from '../slicing-content-rules';
import { StringSecurityValidator } from '../string-security-validator';
import { assessLocalDisplay, makeSubsumesCacheKey, makeSubsumesCacheSuffix } from '../terminology-api-cache';
import { resolveCodeSystemVersion, snapshotTerminologyConfig } from '../terminology-api-client-runtime.js';
import { TerminologyOperationCache } from '../terminology-operation-cache';
import { isLexemeOutsideSupportedDecimalRange, validateDecimalIssues, validateDecimalRange } from '../terminology-server-capabilities-probe.js';
import { assessStoredExpansion, expandFiniteValueSet } from '../terminology-two-phase-expansion.js';
import { ValueSetCache } from '../valueset-cache.js';
import { resolveVersionedLocalBinding } from '../valueset-code-binding-subresolvers.js';
import { qualifiedExpansionMembership, resolveUnversionedLocalFilteredBinding } from '../valueset-code-system-operations.js';
import { specialV2Concept } from '../valueset-package-expansion';
import { ValueSetPackageResourceAccess } from '../valueset-package-resource-access.js';
import type { CodeSystem, CodeSystemConcept, ValueSet, ValueSetComposeInclude } from '../valueset-types.js';
import { ValueSetValidator } from '../valueset-validator.js';
import { VersionCompatibilityValidator } from '../version-compatibility-validator';

describe("anomaly-detector", () => {
  function makeTemperatureObservation(value: number, code: string, unit: string) {
    return {
      resourceType: 'Observation',
      id: `temp-${value}-${code}`,
      status: 'final',
      code: {
        coding: [{ system: 'http://loinc.org', code: '8310-5', display: 'Body temperature' }],
      },
      subject: { reference: 'Patient/p1' },
      effectiveDateTime: '2024-06-15T10:00:00Z',
      valueQuantity: { value, system: 'http://unitsofmeasure.org', code, unit },
    };
  }

  describe('AnomalyDetector value range outliers', () => {
    it('does not apply Celsius temperature ranges to Fahrenheit values', () => {
      const detector = new AnomalyDetector({ minBatchSize: 1 });

      const findings = detector.detect([
        makeTemperatureObservation(101.2, '[degF]', '°F'),
      ]);

      expect(findings.filter(finding => finding.type === 'value-distribution-outlier')).toHaveLength(0);
    });

    it('still flags implausible Fahrenheit temperatures against Fahrenheit ranges', () => {
      const detector = new AnomalyDetector({ minBatchSize: 1 });

      const findings = detector.detect([
        makeTemperatureObservation(130, '[degF]', '°F'),
      ]);

      const rangeFindings = findings.filter(finding => finding.type === 'value-distribution-outlier');
      expect(rangeFindings).toHaveLength(1);
      expect(rangeFindings[0].suggestion).toContain('Expected range 77–113 [degF]');
    });
  });

  describe('AnomalyDetector temporal gaps', () => {
    function makeDatedObservation(id: string, effectiveDateTime: string) {
      return {
        ...makeTemperatureObservation(37, 'Cel', 'Cel'),
        id,
        effectiveDateTime,
      };
    }

    it('does not flag routine annual intervals as care gaps by default', () => {
      const detector = new AnomalyDetector({ minBatchSize: 1 });

      const findings = detector.detect([
        makeDatedObservation('annual-1', '2021-01-01T10:00:00Z'),
        makeDatedObservation('annual-2', '2022-01-07T10:00:00Z'),
        makeDatedObservation('annual-3', '2023-01-13T10:00:00Z'),
      ]);

      expect(findings.filter(finding => finding.type === 'temporal-gap')).toHaveLength(0);
    });

    it('still flags multi-year gaps by default', () => {
      const detector = new AnomalyDetector({ minBatchSize: 1 });

      const findings = detector.detect([
        makeDatedObservation('visit-1', '2021-01-01T10:00:00Z'),
        makeDatedObservation('visit-2', '2021-02-01T10:00:00Z'),
        makeDatedObservation('visit-3', '2024-03-01T10:00:00Z'),
      ]);

      expect(findings.filter(finding => finding.type === 'temporal-gap')).toHaveLength(1);
    });

    it('does not compare unrelated clinical codes as one care timeline', () => {
      const detector = new AnomalyDetector({ minBatchSize: 1 });

      const findings = detector.detect([
        {
          ...makeDatedObservation('systolic-old', '2021-01-01T10:00:00Z'),
          code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] },
        },
        {
          ...makeDatedObservation('height-mid', '2022-01-01T10:00:00Z'),
          code: { coding: [{ system: 'http://loinc.org', code: '8302-2' }] },
        },
        {
          ...makeDatedObservation('temperature-new', '2024-03-01T10:00:00Z'),
          code: { coding: [{ system: 'http://loinc.org', code: '8310-5' }] },
        },
      ]);

      expect(findings.filter(finding => finding.type === 'temporal-gap')).toHaveLength(0);
    });
  });
});

describe("best-practice-validator-safety", () => {
  describe('BestPracticeValidator safety', () => {
    it('returns no issues for malformed roots', () => {
      const validator = new BestPracticeValidator();

      expect(validator.validate({
        resource: null,
        resourceType: 'Observation',
      })).toEqual([]);
      expect(validator.validate({
        resource: [],
        resourceType: 'Patient',
      })).toEqual([]);
    });

    it('creates stable issue identities with canonical informational severity', () => {
      const validator = new BestPracticeValidator();
      const context = {
        resource: { resourceType: 'Observation' },
        resourceType: 'Observation',
        profileUrl: 'https://example.test/StructureDefinition/Observation',
      };

      const first = validator.validate(context);
      const second = validator.validate(context);

      expect(first.map(issue => issue.id)).toEqual(second.map(issue => issue.id));
      expect(first.every(issue => issue.severity === 'information')).toBe(true);
      expect(first.every(issue => issue.profile === context.profileUrl)).toBe(true);
      expect(first.every(issue => issue.tags?.includes('best-practice'))).toBe(true);
    });

    it('uses the actual resource type instead of stale caller metadata', () => {
      const issues = new BestPracticeValidator().validate({
        resource: {
          resourceType: 'Patient',
          identifier: [{ value: '1' }],
          name: [{ family: 'Example' }],
          text: { div: '<div>Patient</div>' },
        },
        resourceType: 'Observation',
      });

      expect(issues).toEqual([]);
    });

    it('handles malformed Condition codings and still emits display advice', () => {
      const issues = new BestPracticeValidator().validate({
        resource: {
          resourceType: 'Condition',
          code: {
            coding: [null, 42, { display: '' }],
          },
          clinicalStatus: { coding: [{ code: 'active' }] },
        },
        resourceType: 'Condition',
      });

      expect(issues).toEqual([
        expect.objectContaining({
          code: 'best-practice-condition-code-display',
          path: 'Condition.code',
        }),
      ]);
    });

    it('finds entered-in-error in any verificationStatus coding', () => {
      const issues = new BestPracticeValidator().validate({
        resource: {
          resourceType: 'Condition',
          verificationStatus: {
            coding: [
              { code: 'provisional' },
              null,
              { code: 'entered-in-error' },
            ],
          },
        },
        resourceType: 'Condition',
      });

      expect(issues.some(
        issue => issue.code === 'best-practice-condition-clinical-status',
      )).toBe(false);
    });

    it('uses precise effective and period paths', () => {
      const validator = new BestPracticeValidator();
      const diagnosticIssues = validator.validate({
        resource: { resourceType: 'DiagnosticReport' },
        resourceType: 'DiagnosticReport',
      });
      const encounterIssues = validator.validate({
        resource: { resourceType: 'Encounter', period: {} },
        resourceType: 'Encounter',
      });

      expect(diagnosticIssues).toContainEqual(expect.objectContaining({
        code: 'best-practice-diagreport-effective',
        path: 'DiagnosticReport.effective[x]',
      }));
      expect(encounterIssues).toContainEqual(expect.objectContaining({
        code: 'best-practice-encounter-period',
        path: 'Encounter.period.start',
      }));
    });
  });
});

describe("codeable-reference-invariants", () => {
  // R5/R6 sdf-24 and sdf-25 as published; kept literal so production cannot change the test input.
  const sdf24 = "element.where(type.where(code='Reference').exists() and path.endsWith('.reference') and type.targetProfile.exists() and (path.substring(0,$this.path.length()-10) in %context.element.where(type.where(code='CodeableReference').exists()).path)).exists().not()";
  const sdf25 = "element.where(type.where(code='CodeableConcept').exists() and path.endsWith('.concept') and binding.exists() and (path.substring(0,$this.path.length()-8) in %context.element.where(type.where(code='CodeableReference').exists()).path)).exists().not()";
  const element = (path: string, type: object, extra: object = {}) => ({ id: path, path, type: [type], ...extra });
  const snapshot = (...element: object[]) => ({ element: [element[0] ?? {}, ...element.slice(1)] });
  const root = element('X', { code: 'Resource' });
  const codeableReference = element('X.a', { code: 'CodeableReference' });

  describe('sdf-24 and sdf-25', () => {
    for (const cache of [new ConstraintExpressionCache(), new SDFHIRPathExpressionCache()]) {
      it('flags only constraints placed inside a CodeableReference in ' + cache.constructor.name, () => {
        const check = (expression: string, context: object) => cache.getOrCompile(expression, 'R6')!(context, { resource: {} });
        const target = element('X.a.reference', { code: 'Reference', targetProfile: ['http://x'] });
        const binding = element('X.a.concept', { code: 'CodeableConcept' }, { binding: { strength: 'required' } });
        expect(check(sdf24, snapshot(root, codeableReference, target))).toEqual([false]);
        expect(check(sdf25, snapshot(root, codeableReference, binding))).toEqual([false]);
        const plain = element('X.a', { code: 'Reference' });
        expect(check(sdf24, snapshot(root, plain, target))).toEqual([true]);
        expect(check(sdf25, snapshot(root, plain, binding))).toEqual([true]);
        expect(check(sdf24, snapshot(root, codeableReference, element('X.a.reference', { code: 'Reference' })))).toEqual([true]);
      });
    }
  });
});

describe("compositional-expansion-authority", () => {
  const system = 'https://example.test/compositional-codes';
  const version = '2026';
  const codeSystem: CodeSystem = { resourceType: 'CodeSystem', url: system, version, compositional: true,
    content: 'complete', caseSensitive: true, count: 2, property: [{ code: 'kind', type: 'string' }],
    concept: [{ code: 'named', property: [{ code: 'kind', valueString: 'selected' }] }, { code: 'unclassified' }] };
  function fixture(entry: ValueSetComposeInclude = { system, version }) {
    const definition: ValueSet = { resourceType: 'ValueSet', url: 'https://example.test/compositional-set', status: 'active',
      compose: { include: [entry] }, expansion: { total: 1, contains: [{ system, version, code: 'named' }] } };
    const resolver = { codeSystem: vi.fn(async () => codeSystem as CodeSystem | null),
      valueSet: vi.fn(async () => definition as ValueSet | null) };
    return { definition, resolver };
  }

  describe('expansion authority from the selected CodeSystem grammar', () => {
    it.each<ValueSetComposeInclude>([
      { system, version },
      { system: `${system}|${version}` },
      { system, version, filter: [{ property: 'kind', op: '=', value: 'selected' }] },
    ])('does not mistake named expansion totals for semantic closure %#', async entry => {
      const { definition, resolver } = fixture(entry);
      expect(assessStoredExpansion(definition, undefined, [codeSystem]))
        .toMatchObject({ coverage: 'partial', reasons: ['codesystem-grammar-not-enumerable'] });
      expect(await expandFiniteValueSet(definition, resolver))
        .toMatchObject({ coverage: 'partial', reasons: ['codesystem-grammar-not-enumerable'] });
      expect(resolver.codeSystem).toHaveBeenCalledWith(system, version);
      expect(qualifiedExpansionMembership(definition, codeSystem, 'named+unclassified', version)).toBeNull();
    });

    it('preserves explicit finite lists and exact edition requirements', async () => {
      const { definition, resolver } = fixture({ system, version, concept: [{ code: 'named' }] });
      expect(await expandFiniteValueSet(definition, resolver)).toMatchObject({ coverage: 'complete' });
      expect(qualifiedExpansionMembership(definition, codeSystem, 'named', version)).toBe(true);
      expect(qualifiedExpansionMembership(definition, codeSystem, 'unclassified', version)).toBe(false);
      expect(qualifiedExpansionMembership(definition, codeSystem, 'named', '2025')).toBeNull();
    });

    it('does not borrow compositional metadata from a different system or edition', async () => {
      const { definition, resolver } = fixture();
      for (const unrelated of [{ ...codeSystem, version: '2025' }, { ...codeSystem, url: 'https://example.test/other' }]) {
        resolver.codeSystem.mockResolvedValue(unrelated);
        expect(assessStoredExpansion(definition, undefined, [unrelated])?.coverage).toBe('complete');
        expect((await expandFiniteValueSet(definition, resolver)).coverage).toBe('complete');
      }
    });

    it.each([true, false])('uses the expansion edition instead of a different default, compositional=%s', async compositional => {
      const { definition, resolver } = fixture({ system });
      resolver.codeSystem.mockImplementation(async (_system?: string, edition?: string) => ({ ...codeSystem,
        compositional: edition === version ? compositional : !compositional, version: edition ?? '2027' }));
      expect((await expandFiniteValueSet(definition, resolver)).coverage).toBe(compositional ? 'partial' : 'complete');
      expect(resolver.codeSystem).toHaveBeenCalledWith(system, version);
      expect(resolver.codeSystem).not.toHaveBeenCalledWith(system, undefined);
    });

    it('uses the declared edition even when a named expansion is empty', async () => {
      const { definition, resolver } = fixture({ system });
      definition.expansion = { total: 0, contains: [], parameter: [{ name: 'system-version', valueUri: `${system}|${version}` }] };
      resolver.codeSystem.mockImplementation(async (_system?: string, edition?: string) => ({ ...codeSystem,
        compositional: edition === version, version: edition ?? '2027' }));
      expect(await expandFiniteValueSet(definition, resolver))
        .toMatchObject({ coverage: 'partial', reasons: ['codesystem-grammar-not-enumerable'] });
      expect(resolver.codeSystem).toHaveBeenCalledWith(system, version);
    });

    it('retains expansion editions through unpinned nested definitions', async () => {
      const { definition, resolver } = fixture({ system });
      const outer: ValueSet = { ...definition, url: 'https://example.test/outer',
        compose: { include: [{ valueSet: [definition.url] }] } };
      resolver.codeSystem.mockImplementation(async (_system?: string, edition?: string) => ({ ...codeSystem,
        compositional: edition === version, version: edition ?? '2027' }));
      expect((await expandFiniteValueSet(outer, resolver)).coverage).toBe('partial');
      expect(resolver.codeSystem).toHaveBeenCalledWith(system, version);
    });

    it.each(['include', 'exclude'] as const)('follows nested %s definitions before trusting an outer stored expansion', async side => {
      const { definition, resolver } = fixture();
      const outer: ValueSet = { ...definition, url: 'https://example.test/outer',
        compose: { include: [{ system, version, concept: [{ code: 'named' }] }], [side]: [{ valueSet: [definition.url] }] } };
      expect(await expandFiniteValueSet(outer, resolver))
        .toMatchObject({ coverage: 'partial', reasons: ['codesystem-grammar-not-enumerable'] });
      expect(qualifiedExpansionMembership(outer, codeSystem, 'named+unclassified', version)).toBeNull();
    });

    it('does not restore an invalid verdict through an outer expansion after a nested filter is unknown', async () => {
      const { definition } = fixture({ system, filter: [{ property: 'kind', op: '=', value: 'selected' }] });
      const outer: ValueSet = { ...definition, url: 'https://example.test/outer',
        compose: { include: [{ valueSet: [definition.url] }] } };
      const loader = { loadCodeSystem: vi.fn(async () => codeSystem),
        loadValueSetResource: vi.fn(async (url: string) => url === outer.url ? outer : definition) };
      expect(await resolveVersionedLocalBinding(loader, 'unclassified', system, version, outer.url, 'R4')).toBe('unverified');
      expect(await resolveVersionedLocalBinding(loader, 'named', system, version, outer.url, 'R4')).toBe('valid');
    });

    it('bounds a stored expansion whose composition cycles', async () => {
      const { definition, resolver } = fixture();
      definition.compose = { include: [{ valueSet: [definition.url] }] };
      expect(await expandFiniteValueSet(definition, resolver))
        .toMatchObject({ coverage: 'partial', reasons: ['composition-cycle-or-depth'] });
    });

    it.each([version, undefined])('keeps unresolved filters unknown while retaining positive facts, edition %s', async edition => {
      const { definition } = fixture({ system, filter: [{ property: 'kind', op: '=', value: 'selected' }] });
      const loader = { loadValueSetResource: vi.fn(async () => definition), loadCodeSystem: vi.fn(async () => codeSystem),
        loadCodeSystemForValueSet: vi.fn(async () => codeSystem) };
      const resolve = async (code: string) => edition
        ? resolveVersionedLocalBinding(loader, code, system, edition, definition.url, 'R4')
        : resolveUnversionedLocalFilteredBinding(loader, code, system, definition.url, 'R4');
      const known = await resolve('named');
      expect(typeof known === 'string' ? known : known.kind === 'evaluated' && known.outcome).toBe('valid');
      const unknown = await resolve('unclassified');
      expect(typeof unknown === 'string' ? unknown : unknown.kind === 'evaluated' && unknown.outcome).toBe('unverified');
    });
  });
});

describe("decimal-range-lexeme", () => {
  describe('raw lexeme decimal range validation (HL7 obs-decimal parity)', () => {
    it('checks mantissa digit count (>18) and exponent digit count (>4) on raw lexemes', () => {
      expect(isLexemeOutsideSupportedDecimalRange('1.0')).toBe(false);
      expect(isLexemeOutsideSupportedDecimalRange('1.00')).toBe(false);
      expect(isLexemeOutsideSupportedDecimalRange('1E-22')).toBe(false);
      expect(isLexemeOutsideSupportedDecimalRange('1e+300')).toBe(false);
      expect(isLexemeOutsideSupportedDecimalRange('100000000000000000')).toBe(false); // 18 digits
      expect(isLexemeOutsideSupportedDecimalRange('1000000000000000000')).toBe(true); // 19 digits
      expect(isLexemeOutsideSupportedDecimalRange('1.000000000000000000E-24')).toBe(true); // 19 mantissa digits
      expect(isLexemeOutsideSupportedDecimalRange('-1.000000000000000000E+245')).toBe(true); // 19 mantissa digits
      expect(isLexemeOutsideSupportedDecimalRange('1E+30000')).toBe(true); // 5 exponent digits
    });

    it('resolves raw lexemes through nested FHIR paths and warns on 19-digit exponent forms', () => {
      const json = `{
        "resourceType": "Observation",
        "component": [
          { "valueQuantity": { "value": 1E-22, "unit": "g" } },
          { "valueQuantity": { "value": 1000000000000000000, "unit": "g" } },
          { "valueQuantity": { "value": 1.000000000000000000E-24, "unit": "g" } },
          { "valueQuantity": { "value": -1.000000000000000000E+245, "unit": "g" } }
        ]
      }`;
      const resource = parseFhirJson(json).resources[0];

      const c0 = resolveNumberSourceAtPath(resource, 'Observation.component[0].valueQuantity.value', 1e-22);
      expect(c0).toBe('1E-22');
      expect(validateDecimalRange(1e-22, 'Observation.component[0].valueQuantity.value', undefined, c0)).toBeNull();

      const c1 = resolveNumberSourceAtPath(resource, 'Observation.component[1].valueQuantity.value', 1e18);
      expect(c1).toBe('1000000000000000000');
      expect(validateDecimalRange(1e18, 'Observation.component[1].valueQuantity.value', undefined, c1)).toMatchObject({
        code: 'decimal-value-out-of-range',
        severity: 'warning',
      });

      const c2 = resolveNumberSourceAtPath(resource, 'Observation.component[2].valueQuantity.value', 1e-24);
      expect(c2).toBe('1.000000000000000000E-24');
      expect(validateDecimalRange(1e-24, 'Observation.component[2].valueQuantity.value', undefined, c2)).toMatchObject({
        code: 'decimal-value-out-of-range',
        severity: 'warning',
        message: expect.stringContaining('1.000000000000000000E-24'),
      });

      const c3 = resolveNumberSourceAtPath(resource, 'Observation.component[3].valueQuantity.value', -1e245);
      expect(c3).toBe('-1.000000000000000000E+245');
      expect(validateDecimalRange(-1e245, 'Observation.component[3].valueQuantity.value', undefined, c3)).toMatchObject({
        code: 'decimal-value-out-of-range',
        severity: 'warning',
        message: expect.stringContaining('-1.000000000000000000E+245'),
      });

      // R5 also emits the official decimal regex error on >18-digit lexemes
      const r5Issues = validateDecimalIssues(1e-24, 'Observation.component[2].valueQuantity.value', undefined, c2, 'R5');
      expect(r5Issues.map(i => i.severity)).toEqual(['warning', 'error']);
      expect(r5Issues[1].code).toBe('structural-invalid-decimal-format');
    });

    it('compares high-precision decimals exactly in element value bounds beyond IEEE-754 float64 precision', () => {
      expect(compareExactDecimalLexemes('100000000000000000.1', '100000000000000000.0')).toBe(1);
      expect(compareExactDecimalLexemes('100000000000000000.00', '100000000000000000')).toBe(0);
      expect(compareExactDecimalLexemes('-1.000000000000000001e+18', '-1e+18')).toBe(-1);

      const parsed = parseFhirJson(
        '{"resourceType":"Observation","valueQuantity":{"value":100000000000000001,"unit":"mg","system":"http://unitsofmeasure.org","code":"mg"}}',
      ).resources[0];
      const bound = parseFhirJson(
        '{"resourceType":"Observation","valueQuantity":{"value":100000000000000000,"unit":"mg","system":"http://unitsofmeasure.org","code":"mg"}}',
      ).resources[0];
      const issues = validateElementValueBounds(
        parsed.valueQuantity,
        { maxValueQuantity: bound.valueQuantity },
        'Observation.valueQuantity',
      );
      expect(issues).toHaveLength(1);
      expect(issues[0].code).toBe('profile-max-value-violation');
    });
  });
});

describe("embedded-resource-constraint-context", () => {
  const profileUrl = 'https://example.test/StructureDefinition/invoice-bundle';
  const expression = 'lineItem.sequence.first() = 1 and lineItem.sequence.last() = lineItem.sequence.count() and lineItem.sequence.isDistinct() and lineItem.sequence.all($this <= %resource.lineItem.sequence.count())';
  const invoiceProfileUrl = 'https://example.test/StructureDefinition/invoice';
  const invoiceProfile: StructureDefinition = {
    resourceType: 'StructureDefinition', url: invoiceProfileUrl, name: 'Invoice', status: 'active',
    type: 'Invoice', kind: 'resource', abstract: false, snapshot: { element: [{
      id: 'Invoice', path: 'Invoice', constraint: [{
        key: 'line-item-seq', severity: 'error', human: 'Number line items consecutively from one', expression,
      }],
    }] },
  };
  const elements: ElementDefinition[] = [
    { id: 'Bundle', path: 'Bundle' },
    {
      id: 'Bundle.entry.resource', path: 'Bundle.entry.resource', type: [{ code: 'Resource', profile: [invoiceProfileUrl] }],
      constraint: [{ key: 'line-item-seq', severity: 'error', human: 'Number line items consecutively from one', expression }],
    },
  ];
  const profile: StructureDefinition = {
    resourceType: 'StructureDefinition', url: profileUrl, name: 'InvoiceBundle', status: 'active',
    type: 'Bundle', kind: 'resource', abstract: false, snapshot: { element: elements },
  };
  const engines = [
    {
      name: 'ConstraintValidator',
      validate: async (resource: FhirResource, rootResource?: FhirResource) =>
        new ConstraintValidator().validate(resource, elements, profileUrl, {
          ...(rootResource ? { rootResource, focusResource: resource } : {}),
          inlinedResourceConstraints: await findInlinedResourceConstraints(resource, profile, async () => invoiceProfile),
        }),
    },
    {
      name: 'SDFHIRPathExecutor',
      validate: async (resource: FhirResource, rootResource?: FhirResource) => new SDFHIRPathExecutor().execute({
        inlinedResourceConstraints: await findInlinedResourceConstraints(resource, profile, async () => invoiceProfile),
        resource, resourceType: resource.resourceType, structureDef: profile, fhirVersion: 'R4',
        ...(rootResource ? { rootResource, focusResource: resource } : {}),
      }),
    },
  ];

  for (const engine of engines) {
    describe(`${engine.name} embedded-resource %resource`, () => {
      it('uses the Invoice for a root constraint verified against its referenced type profile', async () => {
        const resource = {
          resourceType: 'Bundle', type: 'collection',
          entry: [{ resource: { resourceType: 'Invoice', status: 'issued', lineItem: [{ sequence: 1 }] } }],
        };

        expect(await engine.validate(resource)).toEqual([]);
      });

      it('descends into the Invoice when a type-profile check already binds the inner Bundle as %resource', async () => {
        const resource = {
          resourceType: 'Bundle', type: 'collection',
          entry: [{ resource: { resourceType: 'Invoice', lineItem: [{ sequence: 1 }] } }],
        };
        const outer = { resourceType: 'Bundle', type: 'collection', entry: [{ resource }] };

        expect(await engine.validate(resource, outer)).toEqual([]);
      });

      it.each([{ sequence: [2] }, { sequence: [1, 1] }, { sequence: [1, 3] }])('rejects broken sequencing $sequence even when another entry is valid', async ({ sequence }) => {
        const resource = {
          resourceType: 'Bundle', type: 'collection',
          entry: [
            { resource: { resourceType: 'Invoice', lineItem: [{ sequence: 1 }] } },
            { resource: { resourceType: 'Invoice', lineItem: sequence.map(sequence => ({ sequence })) } },
          ],
        };

        expect(await engine.validate(resource)).toEqual([expect.objectContaining({
          ruleId: 'line-item-seq', severity: 'error', path: 'Bundle.entry[1].resource',
        })]);
      });
    });
  }
});

describe("external-terminology-registration", () => {
  describe('external terminology registration', () => {
    it('shares registered CodeSystems with synchronous terminology resource rules', () => {
      const cache = new ValueSetCache();
      const valueSetValidator = new ValueSetValidator(cache);
      const terminologyResourceValidator = new TerminologyResourceValidator(cache);

      expect(valueSetValidator.registerExternalTerminologyResource({
        resourceType: 'CodeSystem',
        url: 'http://example.test/CodeSystem/filter-target',
        status: 'active',
        content: 'complete',
        property: [{ code: 'related', type: 'Coding' }],
      }, 'R4')).toBe(true);

      const issues = terminologyResourceValidator.validate({
        resourceType: 'ValueSet',
        url: 'http://example.test/ValueSet/filter-test',
        status: 'active',
        compose: {
          include: [{
            system: 'http://example.test/CodeSystem/filter-target',
            filter: [{ property: 'related', op: '=', value: 'not-a-system-code' }],
          }],
        },
      }, 'R4');

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'tx-valueset-filter-value-format',
        path: 'ValueSet.compose.include[0].filter[0]',
      }));
    });
  });
});

describe("hpo-system-identities", () => {
  const preferred = 'http://human-phenotype-ontology.org';
  const alias = 'http://purl.obolibrary.org/obo/hp.owl';
  const version = '2026-09-01';
  const url = 'https://example.test/ValueSet/hpo';
  const source = getProfileSource();
  const catalog: CodeSystem = { resourceType: 'CodeSystem', url: preferred, version, content: 'complete',
    count: 2, caseSensitive: true, concept: [{ code: 'HP:0001250' }, { code: 'HP:0001251' }] };
  const valueSet: ValueSet = { resourceType: 'ValueSet', url, status: 'active', compose: {
    include: [{ system: alias, version }], exclude: [{ system: preferred, version, concept: [{ code: 'HP:0001251' }] }],
  } };
  afterEach(() => setProfileSource(source));

  describe('registered HPO system identities', () => {
    it('shares configured editions without overriding an explicit version or accepting contradictory alias pins', () => {
      for (const configuredSystem of [alias, preferred]) {
        const config = snapshotTerminologyConfig({ defaultCodeSystemVersions: { [configuredSystem]: version } });
        expect(resolveCodeSystemVersion(config, alias)).toBe(version);
        expect(resolveCodeSystemVersion(config, preferred)).toBe(version);
        expect(resolveCodeSystemVersion(config, alias, '1900')).toBe('1900');
        expect(resolveCodeSystemVersion(config, `${alias}|1900`)).toBe('1900');
      }
      expect(snapshotTerminologyConfig({ defaultCodeSystemVersions: { [alias]: version, [preferred]: version } }).defaultCodeSystemVersions)
        .toEqual({ [preferred]: version });
      expect(() => snapshotTerminologyConfig({ defaultCodeSystemVersions: { [alias]: version, [preferred]: '1900' } }))
        .toThrow('conflicting default versions');
    });
    it('does not treat similar URLs or a canonical replacement as the same registered identity', () => {
      expect(codeSystemIdentitiesEquivalent(alias, preferred)).toBe(true);
      for (const other of [alias + '/extra', alias.replace('http:', 'https:'), alias.replace('hp.owl', 'HP.owl'),
        'http://purl.obolibrary.org/obo/mondo.owl']) expect(codeSystemIdentitiesEquivalent(other, preferred)).toBe(false);
      const predecessor = 'https://example.test/CodeSystem/predecessor';
      const replacement = 'https://example.test/CodeSystem/replacement';
      const configured = createValidationCanonicalAliasContext({ codeSystems: { [predecessor]: replacement } });
      withValidationCanonicalAliases(configured, () => {
        expect(normalizeKnownCodeSystemCanonical(predecessor)).toBe(replacement);
        expect(codeSystemIdentitiesEquivalent(predecessor, replacement)).toBe(false);
      });
    });

    it('shares exact local authority across both names without borrowing another edition or namespace', async () => {
      setProfileSource({ packageDirectories: [], findCanonicalResource: async (canonical, type, requestedVersion) =>
        type === 'CodeSystem' && canonical === preferred && (!requestedVersion || requestedVersion === version) ? catalog
          : type === 'ValueSet' && canonical === url ? valueSet : null });
      const validator = new ValueSetValidator(undefined, undefined, []);
      validator.setResolutionConfig({ strategy: 'local-only', servers: [], serverDelegation: { validateCodes: false, expandValueSets: false } });
      await validator.withSourceContext({ organizationId: 1, serverId: 1, fhirVersion: 'R4' }, async () => {
        for (const system of [alias, preferred]) {
          const positive = await validator.validateCodeInCodeSystem('HP:0001250', system, undefined, 'R4', version);
          expect(positive).toMatchObject({ valid: true });
          expect(await validator.validateCodeInLocalCodeSystemOnly('HP:0001250', system, undefined, 'R4', version))
            .toMatchObject({ valid: true });
          expect(await validator.validateCodeInCodeSystem('HP:9999999', system, undefined, 'R4', version)).toMatchObject({ valid: false });
          expect(await validator.resolveCodeBindingForBinding('HP:0001250', system, url, 'required', 'R4', undefined, version)).toBe('valid');
          expect(await validator.resolveCodeBindingForBinding('HP:0001251', system, url, 'required', 'R4', undefined, version)).toBe('invalid');
          expect(await validator.resolveCodeBindingForBinding('HP:9999999', system, url, 'required', 'R4', undefined, '1900')).toBe('unverified');
        }
        expect(await validator.validateCodeInLocalCodeSystemOnly('HP:0001250', alias, undefined, 'R4', '1900')).toBeNull();
        expect(isVerifiedCodeSystemResult(await validator.validateCodeInCodeSystem('HP:0001250', alias, undefined, 'R4', '1900'))).toBe(false);
        for (const configuredSystem of [alias, preferred]) {
          validator.setResolutionConfig({ strategy: 'local-only', servers: [], defaultCodeSystemVersions: { [configuredSystem]: '1900' } });
          expect(await validator.validateCodeInLocalCodeSystemOnly('HP:0001250', alias, undefined, 'R4')).toBeNull();
          expect(await validator.validateCodeInLocalCodeSystemOnly('HP:0001250', preferred, undefined, 'R4')).toBeNull();
          expect(await validator.validateCodeInLocalCodeSystemOnly('HP:0001250', alias, undefined, 'R4', version))
            .toMatchObject({ valid: true });
        }
      });
    });

    it('subtracts exclusions written under the other registered identifier in finite expansions', async () => {
      const result = await expandFiniteValueSet(valueSet, { valueSet: async () => null, codeSystem: async () => catalog });
      expect(result).toMatchObject({ coverage: 'complete', concepts: [{ system: preferred, version, code: 'HP:0001250' }] });
      const wrongEdition = await expandFiniteValueSet(valueSet, {
        valueSet: async () => null, codeSystem: async () => ({ ...catalog, version: '1900' }),
      });
      expect(wrongEdition.coverage).toBe('partial');
      const wrongSystem = await expandFiniteValueSet(valueSet, {
        valueSet: async () => null, codeSystem: async () => ({ ...catalog, url: alias.replace('hp.owl', 'mondo.owl') }),
      });
      expect(wrongSystem.coverage).toBe('partial');
    });

    it('deduplicates a compose union of the same codes under both registered identifiers', async () => {
      const result = await expandFiniteValueSet({ ...valueSet, compose: { include: [
        { system: preferred, concept: [{ code: 'HP:0001250' }] }, { system: alias, concept: [{ code: 'HP:0001250' }] },
      ] } }, { valueSet: async () => null, codeSystem: async () => catalog });
      expect(result.coverage).toBe('complete');
      expect(result.concepts).toHaveLength(1);
    });
  });
});

describe("identifier-uri-value-rule", () => {
  describe('checkUriIdentifierValue', () => {
    it.each(['2.16.840.1.113883.19.5', 'c757873d-ec9a-4326-a141-556f43239520', 'file:x'])(
      'rejects %s as the value of a urn:ietf:rfc:3986 identifier',
      (value) => {
        expect(checkUriIdentifierValue({ system: 'urn:ietf:rfc:3986', value }, 'Organization.identifier[0]'))
          .toMatchObject({ code: 'identifier-uri-value-not-absolute', severity: 'error', path: 'Organization.identifier[0].value' });
      },
    );

    it.each(['urn:oid:2.16.840.1.113883.19.5', 'urn:uuid:c757873d-ec9a-4326-a141-556f43239520', 'https://example.org/id/1', 'file:///tmp/x'])(
      'accepts %s',
      (value) => {
        expect(checkUriIdentifierValue({ system: 'urn:ietf:rfc:3986', value }, 'Organization.identifier[0]')).toBeNull();
      },
    );

    it('leaves identifiers of other systems alone', () => {
      expect(checkUriIdentifierValue({ system: 'http://example.org/mrn', value: '12345' }, 'Patient.identifier[0]')).toBeNull();
    });
  });
});

describe("imported-snomed-case-significance", () => {
  const system = 'http://snomed.info/sct';
  const version = `${system}/900000000000207008/version/20250201`;
  const prefix = 'https://records-fhir.dev/StructureDefinition/imported-terminology-';
  const valueSet = 'https://example.test/ValueSet/case-significance';
  const sensitive = '900000000000017005';
  const initial = '900000000000020002';
  const insensitive = '900000000000448009';
  const scalar = (url: string, value: unknown, type = 'valueString') => ({ url, [type]: value });
  type Label = { value: string; significance?: unknown; active?: boolean; duplicate?: boolean; wrongType?: boolean };

  // Synthetic descriptions test interpretation of the source contract, not a terminology edition's contents.
  function projection(labels: Label[]): CodeSystem {
    const descriptions = labels.map((label, index) => ({ url: prefix + 'description', extension: [
      scalar('id', String(index)), scalar('language', 'en', 'valueCode'),
      scalar('kind', '900000000000013009', 'valueCode'), scalar('value', label.value),
      scalar('active', label.active !== false, 'valueBoolean'),
      ...(label.significance === undefined ? [] : [scalar('caseSignificance', label.significance, label.wrongType ? 'valueString' : 'valueCode')]),
      ...(label.duplicate ? [scalar('caseSignificance', insensitive, 'valueCode')] : []),
    ] }));
    return { resourceType: 'CodeSystem', url: system, version, content: 'fragment', caseSensitive: true,
      extension: [{ url: prefix + 'source', extension: [
        scalar('contract', 'records.fhirsmith.terminology-projection.v1', 'valueCode'),
        scalar('format', 'snomed', 'valueCode'), scalar('sha256', '0'.repeat(64)),
        scalar('businessVersion', version), scalar('displayLanguageMatch', 'base-language', 'valueCode'),
      ] }], concept: [{ code: '123456', designation: labels.flatMap((label, index) => label.active === false ? [] : [{
        language: 'en', value: label.value, extension: [descriptions[index]],
      }]), extension: [{ url: prefix + 'label-coverage', extension: [
        scalar('completeSourceDescriptions', true, 'valueBoolean'), scalar('sourceDescriptionCount', labels.length, 'valueInteger'),
      ] }, ...descriptions.filter((_entry, index) => labels[index].active === false)] }],
    } as unknown as CodeSystem;
  }

  afterEach(() => vi.restoreAllMocks());
  function validator(labels: Label[]) {
    vi.spyOn(ValueSetPackageResourceAccess.prototype, 'getPackageDirectories').mockReturnValue([]);
    const values = new ValueSetValidator(new ValueSetCache(), undefined, []);
    values.setResolutionConfig({ strategy: 'local-only', servers: [], reportUnverifiedBindings: true,
      serverDelegation: { validateCodes: false, expandValueSets: false } });
    expect(values.registerExternalTerminologyResource(projection(labels), 'R4')).toBe(true);
    expect(values.registerExternalTerminologyResource({ resourceType: 'ValueSet', url: valueSet,
      compose: { include: [{ system, version }] } }, 'R4')).toBe(true);
    return values;
  }

  const cases: Array<{ name: string; labels: Label[]; display: string; expected: 'accepted' | 'mismatch' | 'unverified'; inactive?: boolean }> = [
    { name: 'case-sensitive exact label', labels: [{ value: 'DNA variant', significance: sensitive }], display: 'DNA variant', expected: 'accepted' },
    { name: 'case-sensitive acronym mutation', labels: [{ value: 'DNA variant', significance: sensitive }], display: 'dna variant', expected: 'mismatch' },
    { name: 'case-sensitive initial mutation', labels: [{ value: 'DNA variant', significance: sensitive }], display: 'dNA variant', expected: 'mismatch' },
    { name: 'initial-only first character', labels: [{ value: 'DNA variant', significance: initial }], display: 'dNA variant', expected: 'accepted' },
    { name: 'initial-only Unicode character', labels: [{ value: '𐐀 variant', significance: initial }], display: '𐐨 variant', expected: 'accepted' },
    { name: 'initial-only internal acronym', labels: [{ value: 'DNA variant', significance: initial }], display: 'Dna variant', expected: 'mismatch' },
    { name: 'initial-only later word', labels: [{ value: 'DNA variant', significance: initial }], display: 'DNA Variant', expected: 'mismatch' },
    { name: 'fully insensitive', labels: [{ value: 'Measurement procedure', significance: insensitive }], display: 'MEASUREMENT PROCEDURE', expected: 'accepted' },
    { name: 'no whitespace permission', labels: [{ value: 'Measurement procedure', significance: insensitive }], display: 'Measurement  procedure', expected: 'mismatch' },
    { name: 'legacy exact label', labels: [{ value: 'DNA variant' }], display: 'DNA variant', expected: 'accepted' },
    { name: 'legacy case mutation', labels: [{ value: 'DNA variant' }], display: 'dna variant', expected: 'unverified' },
    { name: 'unknown significance', labels: [{ value: 'DNA variant', significance: 'unknown' }], display: 'dna variant', expected: 'unverified' },
    { name: 'unknown significance unrelated spelling', labels: [{ value: 'DNA variant' }], display: 'RNA variant', expected: 'mismatch' },
    { name: 'malformed significance datatype', labels: [{ value: 'DNA variant', significance: sensitive, wrongType: true }], display: 'dna variant', expected: 'unverified' },
    { name: 'non-string significance', labels: [{ value: 'DNA variant', significance: 42 }], display: 'dna variant', expected: 'unverified' },
    { name: 'duplicate significance', labels: [{ value: 'DNA variant', significance: sensitive, duplicate: true }], display: 'dna variant', expected: 'unverified' },
    { name: 'another accepted active description', labels: [{ value: 'DNA variant', significance: sensitive }, { value: 'dna variant', significance: sensitive }], display: 'dna variant', expected: 'accepted' },
    { name: 'inactive insensitive alias', labels: [{ value: 'New label', significance: insensitive }, { value: 'Old label', significance: insensitive, active: false }], display: 'OLD LABEL', expected: 'mismatch', inactive: true },
    { name: 'inactive sensitive mutation is not an inactive match', labels: [{ value: 'New label', significance: insensitive }, { value: 'DNA variant', significance: sensitive, active: false }], display: 'dna variant', expected: 'mismatch', inactive: false },
    { name: 'unknown active case prevents inactive rejection', labels: [{ value: 'DNA variant' }, { value: 'dna variant', significance: insensitive, active: false }], display: 'dna variant', expected: 'unverified' },
  ];

  for (const route of ['coding', 'binding'] as const) {
    describe(`${route} honors imported SNOMED description case significance`, () => {
      it.each(cases)('$name', async ({ labels, display, expected, inactive }) => {
        const values = validator(labels), coding = { system, version, code: '123456', display };
        for (let round = 0; round < 2; round++) {
          const issues = route === 'binding'
            ? await values.validateBinding(coding, { strength: 'required', valueSet }, 'Observation.code', { fhirVersion: 'R4' })
            : buildCodeSystemResultIssues(coding,
              await values.validateCodeInCodeSystem(coding.code, system, display, 'R4', version), 'Observation.code', 0, false);
          const mismatches = issues.filter(issue => issue.code === 'terminology-display-mismatch');
          expect(mismatches).toHaveLength(expected === 'mismatch' ? 1 : 0);
          expect(issues.some(issue => issue.details?.validationComplete === false)).toBe(expected === 'unverified');
          if (inactive !== undefined) expect(mismatches[0]?.message.startsWith('Inactive Display Name')).toBe(inactive);
        }
      });
    });
  }
});

describe("inlined-resource-constraints", () => {
  const rule = { key: 'root-context', severity: 'error' as const, human: 'Owner context', expression: "%resource.type().name = 'Invoice'" };
  const profile: StructureDefinition = {
    resourceType: 'StructureDefinition', url: 'https://example.test/parent', name: 'Parent',
    status: 'active', kind: 'resource', abstract: false, type: 'Bundle',
    snapshot: { element: [{ id: 'Bundle.entry.resource', path: 'Bundle.entry.resource',
      type: [{ code: 'Resource', profile: ['https://example.test/invoice|1.0'] }], constraint: [rule] }] },
  };
  const invoice: StructureDefinition = { ...profile, type: 'Invoice', snapshot: {
    element: [{ path: 'Invoice', constraint: [{ ...rule, source: 'https://example.test/unreliable-source' }] }],
  } };
  const resource = { resourceType: 'Bundle', entry: [{ resource: { resourceType: 'Invoice' } }] };

  describe('inlined resource root constraints', () => {
    it('requires matching root-rule content from the declared type profile', async () => {
      const requested: string[] = [];
      expect(await findInlinedResourceConstraints(resource, profile, async url => {
        requested.push(url); return invoice;
      })).toEqual(new Set([rule]));
      expect(requested).toEqual(['https://example.test/invoice|1.0']);
    });

    it('keeps explicitly declared parent rules in their parent context', async () => {
      const declared = { ...profile, differential: profile.snapshot };
      expect(await findInlinedResourceConstraints(resource, declared, async () => invoice)).toEqual(new Set());
    });

    it('does not infer a root owner from a missing profile or an unrelated rule', async () => {
      expect(await findInlinedResourceConstraints(resource, profile)).toEqual(new Set());
      expect(await findInlinedResourceConstraints(resource, profile, async () => null)).toEqual(new Set());
      expect(await findInlinedResourceConstraints(resource, profile, async () => ({
        ...invoice, snapshot: { element: [{ path: 'Invoice', constraint: [{ ...rule, expression: 'true' }] }] },
      }))).toEqual(new Set());
    });
  });
});

describe("internal-system-target-rule", () => {
  describe('unresolvedInternalSystemIssues', () => {
    it('warns about a system pointing at no element or narrative anchor of the resource', () => {
      const issues = unresolvedInternalSystemIssues({
        resourceType: 'Practitioner',
        id: 'p1',
        meta: { tag: [{ system: '#migrated-from', code: 'legacy' }] },
      });

      expect(issues).toEqual([expect.objectContaining({
        code: 'structural-internal-uri-unresolved',
        severity: 'warning',
        path: 'Practitioner.meta.tag[0].system',
        message: "The URL value '#migrated-from' might be wrong because it appears to point to an internal target, but there is no matching target",
      })]);
    });

    it('accepts a target among element ids, contained resources and narrative anchors', () => {
      expect(unresolvedInternalSystemIssues({
        resourceType: 'Observation',
        text: { status: 'generated', div: '<div xmlns="http://www.w3.org/1999/xhtml"><a name="codes"> </a></div>' },
        contained: [{ resourceType: 'CodeSystem', id: 'local' }],
        code: {
          id: 'panel',
          coding: [{ system: '#local', code: 'a' }, { system: '#codes', code: 'b' }, { system: '#panel', code: 'c' }],
        },
      })).toEqual([]);
    });

    it('rejects an unresolved system in a value set include, which has to resolve', () => {
      expect(unresolvedInternalSystemIssues({
        resourceType: 'ValueSet',
        compose: { include: [{ system: '#missing' }] },
      })).toEqual([expect.objectContaining({
        severity: 'error',
        path: 'ValueSet.compose.include[0].system',
        message: "The URL value '#missing' is invalid because there is no matching target",
      })]);
    });

    it('terminates on a cyclic object graph', () => {
      const coding: Record<string, unknown> = { system: '#nowhere', code: 'x' };
      coding.self = coding;

      expect(unresolvedInternalSystemIssues({ resourceType: 'Observation', code: { coding: [coding] } }))
        .toHaveLength(1);
    });
  });
});

describe("nested-cardinality-guard", () => {
  const VALIDATOR_INITIALIZATION_TIMEOUT_MS = 120000;

  const validateR4 = (resource: unknown, profileUrl?: string) =>
    recordsValidator.validateRequest({ resource, profileUrl, fhirVersion: 'R4' });

  const PATIENT_WITH_PRACTITIONER_NO_QUALIFICATION = {
    resourceType: 'Patient',
    id: 'pat-1',
    contained: [
      {
        resourceType: 'Practitioner',
        id: 'p1',
        name: [{ text: 'Dr Malaprop' }],
        // no `qualification` — qualification.code must NOT be flagged as missing
      },
    ],
    generalPractitioner: [{ reference: '#p1' }],
  };

  describe('Nested cardinality guard', () => {
    beforeAll(async () => {
      await validateR4({ resourceType: 'Patient' }).catch(() => {});
    }, VALIDATOR_INITIALIZATION_TIMEOUT_MS);

    it('does not flag qualification.code as missing when qualification is absent', async () => {
      const issues = await validateR4(
        PATIENT_WITH_PRACTITIONER_NO_QUALIFICATION,
        undefined,
      );

      const falsePositive = issues.find(
        i =>
          (i.code === 'required-element-missing' || i.code === 'structural-required-element-missing') &&
          typeof i.path === 'string' &&
          i.path.toLowerCase().includes('qualification.code'),
      );
      expect(falsePositive).toBeUndefined();
    }, VALIDATOR_INITIALIZATION_TIMEOUT_MS);
  });
});

describe("package-defined-urls-cache", () => {
  const roots: string[] = [];

  async function makeStore(packages: Array<{ dir: string; entries: unknown[]; files?: Record<string, unknown> }>): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'records-pkg-urls-'));
    roots.push(root);
    for (const pkg of packages) {
      const folder = path.join(root, pkg.dir, 'package');
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(path.join(folder, '.index.json'), JSON.stringify({ files: pkg.entries }));
      for (const [name, body] of Object.entries(pkg.files ?? {})) {
        await fs.writeFile(path.join(folder, name), JSON.stringify(body));
      }
    }
    return root;
  }

  describe('package-defined-urls multi-store LRU caching', () => {
    afterEach(async () => {
      vi.restoreAllMocks();
      clearPackageDefinedUrlCachesForTesting();
      await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
    });

    it('retains both overlapping and alternating directory scopes without re-reading NamingSystem or index files', async () => {
      const namingUrl = 'https://naming.test/NamingSystem/system-a';
      const namingId = 'https://naming.test/sid/local-a';
      const storeA = await makeStore([
        {
          dir: 'example.alpha#1.0.0',
          entries: [
            { resourceType: 'NamingSystem', filename: 'NamingSystem-a.json' },
            { resourceType: 'CodeSystem', url: 'https://alpha.test/CodeSystem/cs', version: '1.0.0', filename: 'CS.json' },
          ],
          files: {
            'NamingSystem-a.json': {
              resourceType: 'NamingSystem',
              extension: [{ url: 'http://hl7.org/fhir/5.0/StructureDefinition/extension-NamingSystem.url', valueUri: namingUrl }],
              uniqueId: [{ type: 'uri', value: namingId }],
            },
          },
        },
      ]);
      const storeB = await makeStore([
        {
          dir: 'example.beta#1.0.0',
          entries: [{ resourceType: 'StructureDefinition', url: 'https://beta.test/StructureDefinition/B', filename: 'SD-b.json' }],
        },
      ]);

      const readSpy = vi.spyOn(fs, 'readFile');
      expect(await isPackageDefinedUrl(namingId, undefined, [storeA])).toBe(true);
      expect(await isPackageDefinedUrl('https://naming.test/absent', undefined, [storeA, storeB])).toBe(false);
      const readsAfterCold = readSpy.mock.calls.length;

      // Alternating repeatedly between [storeA] and [storeA, storeB] must stay cached (0 additional file reads).
      for (let i = 0; i < 6; i++) {
        expect(await isPackageDefinedUrl(namingUrl, undefined, i % 2 === 0 ? [storeA] : [storeA, storeB])).toBe(true);
        expect(await isPackageDefinedUrl('https://naming.test/missing', undefined, i % 2 === 0 ? [storeA, storeB] : [storeA])).toBe(false);
      }
      expect(readSpy.mock.calls.length).toBe(readsAfterCold);
    });

    it('persists defined URLs and NamingSystems on disk and invalidates when package contents change', async () => {
      const namingUrl = 'https://naming.test/NamingSystem/persisted-a';
      const unindexedUrl = 'https://unindexed.test/CodeSystem/local';
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'records-pkg-urls-persist-'));
      roots.push(root);

      // Build 20 package directories (>= MIN_PERSISTED_DEFINED_URL_FOLDERS) with mixed indexed/unindexed/NamingSystem packages.
      for (let i = 0; i < 18; i++) {
        const folder = path.join(root, `example.idx${i}#1.0.0`, 'package');
        await fs.mkdir(folder, { recursive: true });
        await fs.writeFile(path.join(folder, '.index.json'), JSON.stringify({
          files: [{ resourceType: 'StructureDefinition', url: `https://example.test/StructureDefinition/P${i}`, filename: `SD-${i}.json` }],
        }));
      }
      const namingFolder = path.join(root, 'example.naming#1.0.0', 'package');
      await fs.mkdir(namingFolder, { recursive: true });
      await fs.writeFile(path.join(namingFolder, '.index.json'), JSON.stringify({
        files: [{ resourceType: 'NamingSystem', filename: 'NamingSystem-persisted.json' }],
      }));
      await fs.writeFile(path.join(namingFolder, 'NamingSystem-persisted.json'), JSON.stringify({
        resourceType: 'NamingSystem',
        uniqueId: [{ type: 'uri', value: namingUrl }],
      }));
      const unindexedFolder = path.join(root, 'example.unindexed#1.0.0', 'package');
      await fs.mkdir(unindexedFolder, { recursive: true });
      await fs.writeFile(path.join(unindexedFolder, 'CodeSystem-local.json'), JSON.stringify({
        resourceType: 'CodeSystem',
        url: unindexedUrl,
        version: '1.0.0',
      }));

      expect(await isPackageDefinedUrl(unindexedUrl, undefined, [root])).toBe(true);
      expect(await isPackageDefinedUrl(namingUrl, undefined, [root])).toBe(true);
      await expect(fs.stat(path.join(root, DEFINED_URLS_INDEX_FILENAME))).resolves.toBeDefined();

      // Simulate a cold start by clearing in-memory caches and spying on reads.
      clearPackageDefinedUrlCachesForTesting();
      const readSpy = vi.spyOn(fs, 'readFile');
      expect(await isPackageDefinedUrl(unindexedUrl, undefined, [root])).toBe(true);
      expect(await isPackageDefinedUrl(namingUrl, undefined, [root])).toBe(true);
      expect(await isPackageDefinedUrl('https://naming.test/absent-url', undefined, [root])).toBe(false);

      const readTargets = readSpy.mock.calls.map(call => String(call[0]));
      expect(readTargets.every(target => path.basename(target) === DEFINED_URLS_INDEX_FILENAME)).toBe(true);

      // Modifying an unindexed folder invalidates its folder stamp and surfaces newly added URLs.
      const addedUrl = 'https://unindexed.test/CodeSystem/added-after';
      await fs.writeFile(path.join(unindexedFolder, 'CodeSystem-added.json'), JSON.stringify({
        resourceType: 'CodeSystem',
        url: addedUrl,
        version: '1.0.0',
      }));
      clearPackageDefinedUrlCachesForTesting();
      expect(await isPackageDefinedUrl(addedUrl, undefined, [root])).toBe(true);
    });
  });
});

describe("partial-original-display-labels", () => {
  const coverageUrl = 'https://records-fhir.dev/StructureDefinition/imported-terminology-label-coverage';
  const system: CodeSystem = { resourceType: 'CodeSystem', url: 'http://fhir.de/CodeSystem/bfarm/icd-10-gm',
    version: '2015', language: 'de', content: 'fragment', caseSensitive: true };
  function concept(complete: unknown = false, count: unknown = 1) {
    return { code: 'A00.0', display: 'Originaltitel', extension: [{ url: coverageUrl, extension: [
      { url: 'completeSourceDescriptions', valueBoolean: complete },
      { url: 'sourceDescriptionCount', valueInteger: count },
    ] }] };
  }

  describe('explicitly partial original labels', () => {
    it.each([undefined, 'de', 'de-DE'])('accepts a supplied original title in %s', language => {
      expect(assessLocalDisplay(system, concept(), 'Originaltitel', language).outcome).toBe('accepted');
    });
    it.each([undefined, 'de', 'de-DE'])('does not reject another label against an incomplete label list in %s', language => {
      expect(assessLocalDisplay(system, concept(), 'Weitere Bezeichnung', language).outcome).toBe('unverified');
    });
    it.each(['en', 'fr', 'not_a_language'])('does not establish a requested language %s', language => {
      expect(assessLocalDisplay(system, concept(), 'Originaltitel', language).outcome).toBe('unverified');
    });
    it.each([[false, 0], [false, 2], [false, '1'], ['false', 1], [undefined, 1], [true, 1]])(
      'fails closed for unsupported coverage %s / %s', (complete, count) => {
        const selected = concept(false, count);
        selected.extension[0].extension[0].valueBoolean = complete;
        expect(assessLocalDisplay(system, selected, 'Originaltitel').outcome).toBe('unverified');
      },
    );
    it('keeps ordinary complete label behavior when the explicit partial contract is absent', () => {
      const ordinary = { code: 'A00.0', display: 'Originaltitel' };
      expect(assessLocalDisplay(system, ordinary, 'Andere Bezeichnung').outcome).toBe('mismatch');
    });
    it('rejects duplicate coverage declarations', () => {
      const selected = concept(); selected.extension.push(selected.extension[0]);
      expect(assessLocalDisplay(system, selected, 'Originaltitel').outcome).toBe('unverified');
    });
    it('fails closed for malformed extension storage', () => {
      const selected = { code: 'A00.0', display: 'Originaltitel', extension: {} };
      expect(assessLocalDisplay(system, selected, 'Originaltitel').outcome).toBe('unverified');
    });
    it('honors designations without claiming that they exhaust accepted labels', () => {
      const selected: CodeSystemConcept & ReturnType<typeof concept> = {
        ...concept(false, 2), designation: [{ value: 'Originalübersetzung', language: 'en' }],
      };
      expect(assessLocalDisplay(system, selected, 'Originalübersetzung', 'en').outcome).toBe('accepted');
      expect(assessLocalDisplay(system, selected, 'Another translation', 'en').outcome).toBe('unverified');
    });
  });

  afterEach(() => vi.restoreAllMocks());
  for (const route of ['coding', 'binding'] as const) {
    describe(`${route} partial original labels through public registration`, () => {
      it.each([
        ['Originaltitel', undefined, '2015', false],
        ['Originaltitel', 'de-DE', '2015', false],
        ['Andere Bezeichnung', undefined, '2015', true],
        ['Andere Bezeichnung', 'de-DE', '2015', true],
        ['Originaltitel', 'en', '2015', true],
        ['Originaltitel', undefined, '1900', true],
      ] as const)('label=%s language=%s edition=%s stays incomplete=%s', async (display, language, version, incomplete) => {
        vi.spyOn(ValueSetPackageResourceAccess.prototype, 'getPackageDirectories').mockReturnValue([]);
        const values = new ValueSetValidator(new ValueSetCache(), undefined, []);
        values.setResolutionConfig({ strategy: 'local-only', servers: [], reportUnverifiedBindings: true,
          serverDelegation: { validateCodes: false, expandValueSets: false } });
        const original = { ...system, count: 1, concept: [concept()] };
        const before = structuredClone(original);
        const valueSetUrl = 'http://example.org/partial-original-labels';
        expect(values.registerExternalTerminologyResource(original, 'R4')).toBe(true);
        expect(values.registerExternalTerminologyResource({ resourceType: 'ValueSet', url: valueSetUrl,
          compose: { include: [{ system: system.url }] } }, 'R4')).toBe(true);
        const coding = { system: system.url, code: 'A00.0', version, display };
        for (let round = 0; round < 2; round++) {
          const issues = route === 'binding'
            ? await values.validateBinding(coding, { strength: 'required', valueSet: valueSetUrl },
              'Observation.code', { fhirVersion: 'R4', displayLanguage: language })
            : await validateLocalCodeSystemCoding(coding, 'Observation.code', values, 'R4', undefined,
              { rootOwned: true, displayLanguage: language });
          expect(issues.filter(issue => issue.code === 'terminology-display-mismatch')).toHaveLength(0);
          expect(issues.some(issue => issue.details?.validationComplete === false)).toBe(incomplete);
        }
        expect(original).toEqual(before);
      });
    });
  }
});

describe("prepared-fhirpath", () => {
  const invariant = (key: string, expression: string) => ({ key, expression, severity: 'error', human: key }) as Constraint;

  it('evaluates root, repeating, and choice constraints and sees edits between requests', async () => {
    const sd = { resourceType: 'StructureDefinition', name: 'Trial', kind: 'resource', type: 'Observation',
      url: 'http://example.org/Observation', status: 'active', abstract: false, snapshot: { element: [
        { path: 'Observation', constraint: [invariant('test-root', 'false')] },
        { path: 'Observation.component.code', constraint: [invariant('test-code', 'false')] },
        { path: 'Observation.value[x]', type: [{ code: 'string' }], constraint: [invariant('test-choice', 'false')] },
      ] } } satisfies StructureDefinition;
    const validator = new SDFHIRPathExecutor();
    const resource = { resourceType: 'Observation', valueString: 'a', component: [{ code: {} }, { code: {} }] };
    const validate = () => validator.execute({ resource, resourceType: 'Observation', fhirVersion: 'R4', structureDef: sd });
    const first = await validate();
    expect(first.map(i => i.path)).toEqual(expect.arrayContaining(['Observation', 'Observation.component[0].code', 'Observation.component[1].code', 'Observation.valueString']));
    sd.snapshot.element[1].constraint = [invariant('test-code', 'true')];
    const after = await validate();
    expect(after.some(i => i.path?.includes('.component'))).toBe(false);
    expect(after.some(i => i.path === 'Observation.valueString')).toBe(true);
  });

  it('builds the FHIRPath lookup on demand and returns the same target on repeated resolution', () => {
    const patient = { resourceType: 'Patient', id: 'p' };
    const build = vi.fn(() => ({ rootResource: {}, bundleResources: new Map([['Patient/p', patient]]) }));
    const table = toFHIRPathInvocationTable(createSDFHIRPathInvocationTable(build))!;
    expect(build).not.toHaveBeenCalled();
    const resolve = table.resolve!.fn as (refs: string[]) => unknown[];
    expect(resolve(['Patient/p'])).toEqual([patient]);
    expect(resolve(['Patient/p'])).toEqual([patient]);
    expect(build).toHaveBeenCalledTimes(1);
  });
});

describe("publication-workgroup-context", () => {
  const WG = 'http://hl7.org/fhir/StructureDefinition/structuredefinition-wg';
  const base = { resourceType: 'ValueSet', url: 'http://hl7.org/fhir/ValueSet/PublicationControl', status: 'draft' };
  const options = { forPublication: true };
  const codes = (resource: Record<string, unknown>, publication = false) =>
    validateCanonicalResourceMetadata(resource, { forPublication: publication }).map(issue => [issue.code, issue.severity]);
  const nominated = (valueCode: string) => ({ ...base, extension: [{ url: WG, valueCode }],
    publisher: 'HL7 International / FHIR Infrastructure',
    contact: [{ telecom: [{ system: 'url', value: 'http://www.hl7.org/Special/committees/fiwg' }] }] });

  describe('explicit publication workgroup policy', () => {
    it.each([undefined, false, true])('requires own WG only for publication=%s', publication => {
      expect(validateCanonicalResourceMetadata(base, { forPublication: publication }).map(issue => [issue.code, issue.severity]))
        .toEqual(publication === true ? [['business-rule-wg-missing', 'error']] : []);
    });
    it('defaults to normal validation', () => expect(validateCanonicalResourceMetadata(base)).toEqual([]));
    it.each(['http://hl7.org/fhir/sid', 'http://hl7.org/fhir/sid/icd-10-cm'])('exempts the reference SID namespace %s', url => {
      expect(codes({ ...base, url }, true)).toEqual([]);
    });
    it.each(['https://hl7.org/fhir/ValueSet/X', 'http://hl7.org/fhir.evil/ValueSet/X',
      'http://terminology.hl7.org/ValueSet/X', 'https://vendor.test/ValueSet/X'])('does not extend the HL7 canonical prefix to %s', url => {
      expect(codes({ ...base, url }, true)).toEqual([]);
    });
    it.each(['Patient', 'Bundle'])('does not treat %s as canonical', resourceType => {
      expect(codes({ ...base, resourceType }, true)).toEqual([]);
    });
    it('accepts a known own WG with its publisher and committee page', () => expect(codes(nominated('fhir'), true)).toEqual([]));
    it.each(['unknown-wg', 'constructor', '__proto__', 'toString'])('rejects the external WG code %s without a runtime exception', wg => {
      expect(codes(nominated(wg), false)).toEqual([['business-rule-wg-unknown', 'error']]);
      expect(codes(nominated(wg), true)).toEqual([['business-rule-wg-unknown', 'error']]);
    });
    it('keeps multiple nominations independently invalid', () => {
      expect(codes({ ...nominated('fhir'), extension: [{ url: WG, valueCode: 'fhir' }, { url: WG, valueCode: 'oo' }] }, true))
        .toEqual([['business-rule-wg-multiple', 'error']]);
    });
    it.each([{ url: WG }, { url: WG, valueString: 'fhir' }, { url: WG, valueCode: 3 }])('does not derive a valid WG from a malformed nomination %j', extension => {
      expect(codes({ ...base, extension: [extension] }, true)).toEqual([['business-rule-wg-missing', 'error']]);
    });
    it('keeps existing publisher/contact rules in normal validation', () => {
      expect(codes({ ...nominated('fhir'), publisher: 'Vendor', contact: [] })).toEqual([
        ['business-rule-wg-publisher', 'warning'], ['business-rule-wg-contact', 'warning']]);
    });
    it('does not infer example mode from a URL, resource type or experimental flag', () => {
      expect(codes({ ...base, resourceType: 'ExampleScenario', url: 'http://hl7.org/fhir/ExampleScenario/example', experimental: true }, true))
        .toEqual([['business-rule-wg-missing', 'error']]);
    });
    it('does not make status and version consistency publication-only', () => {
      const body = { resourceType: 'ValueSet', version: '1#fragment', status: 'draft',
        extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-standards-status', valueCode: 'normative' }] };
      expect(validateCanonicalResourceMetadata(body, options).map(issue => [issue.code, issue.severity])).toEqual([
        ['business-rule-sd-status-consistency', 'warning'], ['business-rule-version-hash', 'warning']]);
      expect(codes(body)).toEqual(codes(body, true));
    });
  });
});

describe("qualified-expansion-binding", () => {
  const system = 'https://example.test/CodeSystem/property-closure';
  const url = 'https://example.test/ValueSet/property-closure';
  function fixture() {
    const codeSystem: CodeSystem = { resourceType: 'CodeSystem', url: system, version: '2026', content: 'complete',
      caseSensitive: true, property: [{ code: 'primary', type: 'string' }], concept: [
        { code: 'member', property: [{ code: 'primary', valueString: 'selected' }] },
        { code: 'outside', property: [{ code: 'primary', valueString: 'other' }] },
        { code: 'missing-property' },
      ] };
    const valueSet: ValueSet = { resourceType: 'ValueSet', url, version: '1', status: 'active',
      compose: { include: [{ system, filter: [{ property: 'primary', op: '=', value: 'selected' }] }] },
      expansion: { total: 1, offset: 0, parameter: [{ name: 'system-version', valueUri: `${system}|2026` }],
        contains: [{ system, version: '2026', code: 'member' }] } };
    const loader = { loadValueSetResource: vi.fn(async () => valueSet),
      loadCodeSystem: vi.fn(async () => codeSystem as CodeSystem | null),
      loadCodeSystemForValueSet: vi.fn(async () => codeSystem as CodeSystem | null) };
    const resolve = async (code = 'outside', edition?: string) => edition
      ? resolveVersionedLocalBinding(loader, code, system, edition, url, 'R4')
      : (await resolveUnversionedLocalFilteredBinding(loader, code, system, url, 'R4'));
    return { valueSet, codeSystem, loader, resolve };
  }

  describe('complete expansion authority for property-filtered bindings', () => {
    it.each(['2026', undefined])('proves members and nonmembers with edition %s', async edition => {
      const check = fixture();
      for (const [code, outcome] of [['member', 'valid'], ['outside', 'invalid'], ['missing-property', 'invalid']]) {
        const result = await check.resolve(code, edition);
        expect(typeof result === 'string' ? result : result.kind === 'evaluated' && result.outcome).toBe(outcome);
      }
    });
    it('does not infer complete properties from the ordinary CodeSystem', async () => {
      const check = fixture(); delete check.valueSet.expansion;
      expect(await check.resolve()).toMatchObject({ outcome: 'unverified' });
      expect(await check.resolve('missing-property', '2026')).toBe('unverified');
    });
    it.each(['2026', undefined])('keeps partial or restricted expansions unverified with edition %s', async edition => {
      const alterations: Array<(vs: ValueSet) => void> = [
        vs => { vs.expansion!.total = 2; },
        vs => { vs.expansion!.offset = 1; },
        vs => { delete vs.expansion!.total; },
        vs => { delete vs.expansion!.contains![0].version; },
        vs => { vs.expansion!.parameter = [{ name: 'activeOnly', valueBoolean: true }]; },
        vs => { vs.expansion!.parameter = [{ name: 'filter', valueString: 'member' }]; },
        vs => { vs.expansion!.parameter = [{ name: 'force-system-version', valueUri: `${system}|2026` }]; },
        vs => { vs.expansion!.parameter = [{ name: 'system-version', valueUri: `${system}|2025` }]; },
        vs => { vs.expansion!.parameter = [{ name: 'system-version' }]; },
        vs => { vs.meta = { tag: [{ code: 'SUBSETTED' }] }; },
        vs => { vs.extension = [{ url: 'http://hl7.org/fhir/StructureDefinition/valueset-unclosed', valueBoolean: true }]; },
      ];
      for (const change of alterations) {
        const check = fixture(); change(check.valueSet);
        const actual = await check.resolve('outside', edition);
        expect(typeof actual === 'string' ? actual : actual.kind === 'evaluated' && actual.outcome).toBe('unverified');
      }
    });
    it('uses only independently available facts for another edition', async () => {
      const check = fixture(); check.codeSystem.version = '2025';
      expect(await check.resolve('member', '2025')).toBe('valid');
      expect(await check.resolve('outside', '2025')).toBe('unverified');
      check.loader.loadCodeSystem.mockResolvedValue(null);
      expect(await check.resolve('outside', '1900')).toBe('unverified');
    });
    it.each(['2026', undefined])('does not override a proven compose exclusion with edition %s', async edition => {
      const check = fixture();
      check.valueSet.compose!.exclude = [{ system, concept: [{ code: 'member' }] }];
      const result = await check.resolve('member', edition);
      expect(typeof result === 'string' ? result : result.kind === 'evaluated' && result.outcome).toBe('invalid');
    });
    it('requires exact edition metadata even for an empty complete expansion', async () => {
      const check = fixture(); check.valueSet.expansion!.total = 0; check.valueSet.expansion!.contains = [];
      expect(await check.resolve('outside', '2026')).toBe('invalid');
      delete check.valueSet.expansion!.parameter;
      expect(await check.resolve('outside', '2026')).toBe('unverified');
    });
    it('retains the exact selected CodeSystem case policy', async () => {
      const check = fixture(); check.codeSystem.caseSensitive = false;
      check.codeSystem.concept![0].property = [];
      expect(await check.resolve('MEMBER', '2026')).toBe('valid');
      check.codeSystem.caseSensitive = undefined;
      expect(await check.resolve('outside', '2026')).toBe('unverified');
    });
  });
});

describe("resource-specific-observation-constraints", () => {
  describe('validateObservationConstraints', () => {
      it('reports incompatible values and absent reasons', () => {
          const issues = validateObservationConstraints({
              resourceType: 'Observation',
              valueString: 'present',
              dataAbsentReason: { coding: [{ code: 'unknown' }] },
          });

          expect(issues.map(issue => issue.code)).toContain('obs-6-violation');
      });

      it('reports incomplete vital-sign components', () => {
          const issues = validateObservationConstraints({
              resourceType: 'Observation',
              category: [{
                  coding: [{
                      system: 'http://terminology.hl7.org/CodeSystem/observation-category',
                      code: 'vital-signs',
                  }],
              }],
              component: [{}],
          });

          expect(issues.map(issue => issue.code)).toContain('invariant-vs-3-violation');
      });

      it('safely ignores malformed non-object inputs', () => {
          expect(validateObservationConstraints(null)).toEqual([]);
          expect(validateObservationConstraints(['Observation'])).toEqual([]);
      });
  });
});

describe("sd-constraint-collector", () => {
  const constraint = (key: string) => ({
    key,
    severity: 'error' as const,
    human: key,
    expression: 'exists()',
  });

  describe('SDConstraintCollector', () => {
    it('does not stop nested path checks at the first array', () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/Patient',
        name: 'Patient',
        status: 'draft',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        snapshot: {
          element: [
            { path: 'Patient', constraint: [constraint('root')] },
            { path: 'Patient.contact.name.given', constraint: [constraint('given')] },
          ],
        },
      };
      const collector = new SDConstraintCollector();

      const mandatory = collector.getMandatoryConstraints(profile, {
        resourceType: 'Patient',
        contact: [{ name: [{}] }],
      });

      expect(mandatory.map(item => item.constraint.key)).toEqual(['root']);
    });

    it('distinguishes choice values from prefix-sharing properties', () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/ElementDefinition',
        name: 'ElementDefinition',
        status: 'draft',
        kind: 'complex-type',
        abstract: false,
        type: 'ElementDefinition',
        snapshot: {
          element: [
            { path: 'ElementDefinition' },
            { path: 'ElementDefinition.value[x]', constraint: [constraint('choice')] },
          ],
        },
      };
      const collector = new SDConstraintCollector();

      expect(collector.getMandatoryConstraints(profile, {
        resourceType: 'ElementDefinition',
        valueSet: 'http://example.org/ValueSet/example',
      })).toEqual([]);
      expect(collector.getMandatoryConstraints(profile, {
        resourceType: 'ElementDefinition',
        valueString: 'present',
      })).toHaveLength(1);
    });

    it('resolves datatype paths without an instance resourceType', () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/Extension',
        name: 'Extension',
        status: 'draft',
        kind: 'complex-type',
        abstract: false,
        type: 'Extension',
        snapshot: {
          element: [
            { path: 'Extension' },
            { path: 'Extension.url', constraint: [constraint('url')] },
          ],
        },
      };

      expect(new SDConstraintCollector().getMandatoryConstraints(
        profile,
        { url: 'http://example.org/extension' },
      )).toHaveLength(1);
    });
  });
});

describe("sd-primitive-array-constraints", () => {
  const dar = { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'masked' }] };
  function profile(type = 'string', choice = false): StructureDefinition {
    const path = choice ? 'Patient.value[x]' : 'Patient.given';
    return { resourceType: 'StructureDefinition', url: 'https://records.test/Profile/array',
      name: 'PrimitiveArray', status: 'active', kind: 'resource', abstract: false, type: 'Patient',
      snapshot: { element: [{ id: 'Patient', path: 'Patient' }, { id: path, path, type: [{ code: type }],
        constraint: [{ key: 'primitive-rule', severity: 'warning', human: 'String required', expression: "matches('^A$')" }] }] } };
  }
  async function run(resource: Record<string, unknown>, structureDef = profile()) {
    return new SDFHIRPathExecutor().execute({ resource: { resourceType: 'Patient', ...resource }, resourceType: 'Patient', structureDef });
  }
  const warning = (index: number) => expect.objectContaining({ severity: 'warning', ruleId: 'primitive-rule', path: `Patient.given[${index}]` });

  describe('SD primitive array constraint targets', () => {
    it('retains a metadata-only array index without inventing a null target', async () => {
      const resource = { _given: [null, dar] };
      const before = JSON.stringify(resource);
      expect(await run(resource)).toEqual([warning(1)]);
      expect(JSON.stringify(resource)).toBe(before);
    });
    it('retains real values and missing-value metadata at their aligned indices', async () => {
      expect(await run({ given: ['A', null, 'bad'], _given: [dar, dar, null] }))
        .toEqual([warning(1), warning(2)]);
    });
    it('visits a trailing metadata-only item without shifting its position', async () => {
      expect(await run({ given: ['A'], _given: [null, dar] })).toEqual([warning(1)]);
    });
    it('ignores empty primitive metadata', async () => {
      expect(await run({ _given: [{}, null] })).toEqual([]);
    });
    it('preserves definite false and true primitive values', () => {
      const result = new SDElementMatcher().match({ resourceType: 'Patient', given: [false, true], _given: [dar, dar] }, profile('boolean'));
      expect(result.constraintElements.map(match => match.data)).toEqual([false, true]);
    });
    it.each([false, 0, '', 'A', 'bad', { invalid: true }])(
      'preserves a real scalar or object %j even with malformed array metadata', value => {
        const result = new SDElementMatcher().match({ resourceType: 'Patient', given: value, _given: [dar] }, profile());
        expect(result.constraintElements).toHaveLength(1);
        expect(result.constraintElements[0].data).toBe(value);
        expect(result.constraintElements[0].resourcePath).toBe('Patient.given');
      });
    it('preserves targets independently of value/sidecar key ordering', async () => {
      expect(await run({ _given: [dar], given: ['bad'] })).toEqual([warning(0)]);
      expect(await run({ given: ['bad'], _given: [dar] })).toEqual([warning(0)]);
    });
    it('recognizes a declared primitive choice sidecar', async () => {
      expect(await run({ _valueString: dar }, profile('string', true))).toEqual([expect.objectContaining({
        severity: 'warning', path: 'Patient.valueString', ruleId: 'primitive-rule' })]);
    });
    it('does not reinterpret unknown or complex underscore properties as primitive targets', () => {
      for (const resource of [{ _given: dar }, { _valueQuantity: dar }]) {
        const result = new SDElementMatcher().match({ resourceType: 'Patient', ...resource }, profile('Quantity', true));
        expect(result.constraintElements).toEqual([]);
        expect(result.unmatchedPaths).toContain(`Patient.${Object.keys(resource)[0]}`);
      }
    });
  });
});

describe("string-character-rules", () => {
  describe('isWhitespaceOnlyString', () => {
    it('treats U+0085 NEL as whitespace alongside JS \\s', () => {
      expect(isWhitespaceOnlyString('\t\n\u000b\u000c\r \u0085\u00a0\u1680\u2000\u3000')).toBe(true);
    });

    it('rejects the empty string and strings with content', () => {
      expect(isWhitespaceOnlyString('')).toBe(false);
      expect(isWhitespaceOnlyString(' a ')).toBe(false);
    });
  });

  describe('findIllegalXmlCharacters', () => {
    it('reports each distinct XML-illegal control character once, as hex', () => {
      expect(findIllegalXmlCharacters('a\u000bb\u000cc\u000b')).toEqual(['b', 'c']);
      expect(findIllegalXmlCharacters('bad:\u0013')).toEqual(['13']);
    });

    it('permits tab, LF, CR and everything from U+0020 upward', () => {
      expect(findIllegalXmlCharacters('line1\nline2\tend\r \u0085\u00a0')).toEqual([]);
    });
  });

  describe('formatIllegalXmlCharacterMessage', () => {
    it('uses the singular reference-validator wording for one character', () => {
      expect(formatIllegalXmlCharacterMessage(['13'])).toContain('the character [13] (hex value)');
    });

    it('uses the plural reference-validator wording for several characters', () => {
      expect(formatIllegalXmlCharacterMessage(['b', 'c'])).toContain('the characters [b, c] (hex values)');
    });
  });
});

describe("string-security-validator", () => {
  describe('StringSecurityValidator', () => {
    it('flags real HTML tags in non-narrative strings', () => {
      const validator = new StringSecurityValidator();

      const issues = validator.validate({
        resourceType: 'Procedure',
        code: {
          text: 'unsafe <script>alert(1)</script>',
        },
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'string-security-html',
        path: 'Procedure.code.text',
      }));
    });

    it('does not flag angle-bracket template placeholders as HTML', () => {
      const validator = new StringSecurityValidator();

      const issues = validator.validate({
        resourceType: 'Procedure',
        category: {
          coding: [{
            system: 'MediConnect',
            code: 'PR16<AdmissionYear>',
            display: 'PR16<AdmissionYear>',
          }],
        },
      });

      expect(issues).toHaveLength(0);
    });

    it('does not flag formal StructureDefinition documentation that mentions XHTML tags', () => {
      const validator = new StringSecurityValidator();

      const issues = validator.validate({
        resourceType: 'StructureDefinition',
        snapshot: {
          element: [{
            id: 'Narrative.div',
            path: 'Narrative.div',
            comment: 'The XHTML content may include <a> elements, images, and internally contained styles.',
            constraint: [{
              key: 'txt-1',
              human: 'The narrative SHALL contain basic formatting elements and <a> elements.',
              expression: 'htmlChecks()',
              xpath: 'not(descendant-or-self::h:script)',
            }],
            mapping: [{
              identity: 'rim',
              map: '<rendered-html-fragment>',
            }],
          }],
        },
      });

      expect(issues).toHaveLength(0);
    });

    it('still flags HTML-looking content in regular StructureDefinition strings', () => {
      const validator = new StringSecurityValidator();

      const issues = validator.validate({
        resourceType: 'StructureDefinition',
        title: 'unsafe <script>alert(1)</script>',
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'string-security-html',
        path: 'StructureDefinition.title',
      }));
    });

    it('allows XHTML in the rendering-xhtml extension value', () => {
      const validator = new StringSecurityValidator();
      const issues = validator.validate({
        resourceType: 'Questionnaire',
        item: [{
          linkId: 'display',
          type: 'display',
          _text: {
            extension: [{
              url: 'http://hl7.org/fhir/StructureDefinition/rendering-xhtml',
              valueString: '<p>Rendered prompt</p>',
            }],
          },
        }],
      });

      expect(issues).toHaveLength(0);
    });

    it('terminates safely for cyclic object graphs', () => {
      const validator = new StringSecurityValidator();
      const resource: Record<string, unknown> = { resourceType: 'Patient' };
      resource.self = resource;

      expect(validator.validate(resource)).toEqual([]);
    });
  });
});

describe("subsumes-cache-fhirpath", () => {
  const SNOMED = 'http://snomed.info/sct';

  describe('FHIRPath subsumes cache integration', () => {
    it('keeps code pairs containing delimiters distinct in both direct and FHIRPath lookups', () => {
      const cache = new TerminologyOperationCache();
      const first = makeSubsumesCacheKey('https://tx.example', SNOMED, 'a|b', 'c');
      const second = makeSubsumesCacheKey('https://tx.example', SNOMED, 'a', 'b|c');
      cache.storeSubsumes(first, 'subsumes');
      cache.storeSubsumes(second, 'not-subsumed');
      expect(cache.getSubsumes(first)).toBe('subsumes');
      expect(cache.getSubsumes(second)).toBe('not-subsumed');
      const fn = createSubsumesFunction(cache).fn;
      expect(fn([{ system: SNOMED, code: 'a|b' }], [{ system: SNOMED, code: 'c' }])).toEqual([true]);
      expect(fn([{ system: SNOMED, code: 'a' }], [{ system: SNOMED, code: 'b|c' }])).toEqual([false]);
    });

    beforeEach(() => {
      vi.resetModules();
      vi.doUnmock('../terminology-http-transport');
    });

    it('returns undetermined when no $subsumes result has been warmed', () => {
      const result = createSubsumesFunction().fn(
        [{ system: SNOMED, code: '404684003' }],
        [{ system: SNOMED, code: '22298006' }],
      );

      expect(result).toEqual([]);
    });

    it('uses cached $subsumes outcomes warmed by the terminology client', async () => {
      const get = vi.fn().mockResolvedValue({
        data: {
          resourceType: 'Parameters',
          parameter: [{ name: 'outcome', valueCode: 'subsumes' }],
        },
      });

      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(), get  };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { TerminologyApiClient } =
        await import('../terminology-api-client');

      const operationCache = new TerminologyOperationCache();
      const warmedSubsumesFunction = createSubsumesFunction(operationCache);
      const client = new TerminologyApiClient({
        serverUrl: 'https://tx.example/fhir',
        strategy: 'server-first',
      }, new ValueSetCache(), operationCache);

      await expect(client.subsumes(SNOMED, '404684003', '22298006')).resolves.toBe('subsumes');
      expect(operationCache.getStats().subsumesResultCount).toBe(1);

      const result = warmedSubsumesFunction.fn(
        [{ system: SNOMED, code: '404684003' }],
        [{ system: SNOMED, code: '22298006' }],
      );

      expect(result).toEqual([true]);
    });

    it('exposes non-subsumed outcomes without failing open', async () => {
      const get = vi.fn().mockResolvedValue({
        data: {
          resourceType: 'Parameters',
          parameter: [{ name: 'outcome', valueCode: 'not-subsumed' }],
        },
      });

      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(), get  };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { TerminologyApiClient } =
        await import('../terminology-api-client');

      const operationCache = new TerminologyOperationCache();
      const warmedSubsumesFunction = createSubsumesFunction(operationCache);
      const client = new TerminologyApiClient({
        serverUrl: 'https://tx.example/fhir',
        strategy: 'server-first',
      }, new ValueSetCache(), operationCache);

      await client.subsumes(SNOMED, '404684003', '22298006');

      expect(operationCache.findSubsumesBySuffix(
        makeSubsumesCacheSuffix(SNOMED, '404684003', '22298006'),
      )).toBe('not-subsumed');
      expect(warmedSubsumesFunction.fn(
        [{ system: SNOMED, code: '404684003' }],
        [{ system: SNOMED, code: '22298006' }],
      )).toEqual([false]);
      expect(operationCache.getStats().subsumesResultCount).toBe(1);
    });
  });
});

describe("v2-special-concepts", () => {
  const V2_0203 = 'http://terminology.hl7.org/CodeSystem/v2-0203';

  // Finland types its personal identity codes NNFIN: v2-0203's national
  // identifier concept for the country, which the table itself does not list.
  describe('v2-0203 national identifier codes', () => {
    it('accepts NN followed by an ISO 3166 country code', () => {
      expect(specialV2Concept(V2_0203, 'NNFIN')).toEqual({ code: 'NNFIN' });
      expect(specialV2Concept(V2_0203, 'NNCH')).toEqual({ code: 'NNCH' });
    });

    it('rejects other codes and other code systems', () => {
      expect(specialV2Concept(V2_0203, 'NNXYZ')).toBeUndefined();
      expect(specialV2Concept(V2_0203, 'NN')).toBeUndefined();
      expect(specialV2Concept('http://terminology.hl7.org/CodeSystem/v2-0131', 'NNFIN')).toBeUndefined();
    });
  });
});

describe("version-compatibility-validator", () => {
  describe('VersionCompatibilityValidator', () => {
    it('ignores malformed resource inputs safely', () => {
      const validator = new VersionCompatibilityValidator();

      expect(validator.validate(null)).toEqual([]);
      expect(validator.validate([])).toEqual([]);
      expect(validator.validate({ resourceType: 42 })).toEqual([]);
      expect(validator.detectVersion({ meta: { profile: 'not-an-array' } })).toEqual({
        detected: 'R4',
        confidence: 'low',
        hints: [],
      });
    });

    it('detects an R6 profile from a well-formed meta.profile array', () => {
      const validator = new VersionCompatibilityValidator();

      expect(validator.detectVersion({
        resourceType: 'Patient',
        meta: { profile: ['https://hl7.org/fhir/6.0/StructureDefinition/Patient'] },
      })).toEqual({
        detected: 'R6',
        confidence: 'high',
        hints: ['Profile URL indicates R6'],
      });
    });

    it('keeps the highest detected version regardless of profile order', () => {
      const validator = new VersionCompatibilityValidator();

      expect(validator.detectVersion({
        resourceType: 'Patient',
        meta: {
          profile: [
            'https://hl7.org/fhir/6.0/StructureDefinition/Patient',
            'https://hl7.org/fhir/5.0/StructureDefinition/Patient',
          ],
        },
      })).toMatchObject({ detected: 'R6', confidence: 'high' });
    });

    it('detects R5 CodeableReference medication structure', () => {
      const validator = new VersionCompatibilityValidator();

      expect(validator.detectVersion({
        resourceType: 'MedicationRequest',
        medication: { concept: { text: 'Aspirin' } },
      })).toEqual({
        detected: 'R5',
        confidence: 'medium',
        hints: ['MedicationRequest.medication uses CodeableReference (R5+)'],
      });
    });
  });
});
