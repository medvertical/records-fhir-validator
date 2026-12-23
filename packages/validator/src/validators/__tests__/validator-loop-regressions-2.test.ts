import { describe, expect, it } from 'vitest';
import { visitCompositionSections } from '../../core/bundle-document-context.js';
import { validateOrphanPrimitiveSidecars } from '../../core/executors/structural-primitive-sanity-rules.js';
import { codingMatchesPattern, getValueAtRelativePath } from '../../core/executors/terminology-binding-selection.js';
import { isKnownCodeSystemConcept, knownDisplaysForCode } from '../../core/executors/terminology-code-system-result-issues.js';
import { additionalBindingsForElement } from '../../core/executors/terminology-element-validator.js';
import { visitJsonNumberTokens } from '../../core/json-source-map.js';
import { collectParametersEmbeddedResources } from '../../core/parameters-resource-validation.js';
import { cloneSnapshotElements } from '../../core/profile-reference-package-inventory.js';
import type { ElementDefinition } from '../../core/structure-definition-types.js';
import { resolveIssueSourceLocation } from '../../input/issue-source-location.js';
import { CircuitBreaker } from '../../terminology/circuit-breaker-core.js';
import { BestPracticeValidator } from '../best-practice-validator.js';
import { validateBundleCrossEntryReferences } from '../bundle-cross-entry-references.js';
import { CanonicalResourceInvariantValidator, validateCanonicalResourceMetadata } from '../canonical-resource-invariant-validator.js';
import { buildRequiredBindingDetails, describePatternMismatch, valuesMatch } from '../deep-profile-constraint-utils.js';
import { validateElementValueBounds } from '../element-rule-value-bounds.js';
import { InvariantRegistry } from '../invariant-registry.js';
import { validateIdPrimitiveFormat, validateOidPrimitiveIssues, validatePrimitiveStringFormat } from '../primitive-string-format-validator.js';
import { isQuestionnaireItemEnabled } from '../questionnaire-enable-when.js';
import { validateRequiredQuestionnaireItems } from '../questionnaire-response-structure-validator.js';
import { SecurityValidator } from '../security-validator.js';
import { validateSliceRootConstraints } from '../slicing-match-policy.js';
import type { QuestionnaireItem, QuestionnaireResponseAnswer } from '../terminology-api-client.js';
import { validateUriFormat } from '../uri-format-validator.js';
import { extractCodeInfo, extractCodeInfos } from '../valueset-binding-validator.js';
import { collectCodesFromValueSet, extractCodesFromCodeSystem, findConceptInCodeSystem } from '../valueset-package-expansion.js';
import { getKnownValueSetExpansion } from '../valueset-package-resource-access.js';
import type { CodeSystem, CodeSystemConcept, ValueSet } from '../valueset-types.js';
import { resolveEhdsDomainIconResourceType, resolveEhdsPackagePin } from '../../../../../shared/ehds/ehds-package-pins.js';
import { resolveValidationProfileUrls } from '../../../../../shared/validation-profile-context.js';

describe("loop13-validator-regressions", () => {
  describe('Loop 13 validator regressions', () => {
    it('13B-1: ignores null/non-object entries in CodeableConcept.coding without throwing', () => {
      const malformed = { coding: [null, 42, [], { system: 'http://sys', code: 'ok' }] };
      expect(extractCodeInfos(malformed)).toEqual([
        { code: 'ok', system: 'http://sys', version: undefined, display: undefined, codingIndex: 3 },
      ]);
      expect(extractCodeInfo({ coding: [null] })).toBeNull();
    });

    it('13B-2: resists Object.prototype keys in metadata, known ValueSets, canonical invariants & XML source maps', () => {
      expect(validateCanonicalResourceMetadata({
        resourceType: 'ValueSet',
        status: 'active',
        extension: [{
          url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-standards-status',
          valueCode: 'toString',
        }],
      })).toEqual([]);

      expect(getKnownValueSetExpansion('toString', 'R4')).toBeUndefined();
      expect(getKnownValueSetExpansion('constructor', 'R4')).toBeUndefined();

      const invariantValidator = new CanonicalResourceInvariantValidator();
      expect(invariantValidator.validate({ resourceType: 'toString', name: 'bad-name' })).toEqual([]);

      expect(resolveIssueSourceLocation('toString', 'constructor', {})).toBeUndefined();
    });

    it('13B-4: does not report required descendants inside an enableWhen-disabled group', () => {
      const qItems = [
        { linkId: 'q1', type: 'boolean' },
        {
          linkId: 'g1',
          type: 'group',
          required: true,
          enableWhen: [{ question: 'q1', operator: '=', answerBoolean: true }],
          item: [{ linkId: 'q2', type: 'string', required: true }],
        },
      ];
      const questionMap = new Map<string, QuestionnaireItem>();
      const answerMap = new Map<string, QuestionnaireResponseAnswer[]>([
        ['q1', [{ valueBoolean: false }]],
      ]);
      const issues = validateRequiredQuestionnaireItems(
        [{ linkId: 'q1', answer: [{ valueBoolean: false }] }],
        questionMap,
        answerMap,
        qItems,
      );
      expect(issues).toEqual([]);
    });

    it('13B-5: supports date/dateTime/time ordering operators and enforces Coding.system in enableWhen', () => {
      const dateItem: QuestionnaireItem = {
        linkId: 'followup',
        type: 'string',
        enableWhen: [{ question: 'visitDate', operator: '>=', answerDate: '2025-01-01' }],
      };
      expect(isQuestionnaireItemEnabled(dateItem, new Map([['visitDate', [{ valueDate: '2025-06-15' }]]]))).toBe(true);
      expect(isQuestionnaireItemEnabled(dateItem, new Map([['visitDate', [{ valueDate: '2024-12-31' }]]]))).toBe(false);

      const timeItem: QuestionnaireItem = {
        linkId: 'afternoon',
        type: 'string',
        enableWhen: [{ question: 'visitTime', operator: '>', answerTime: '12:00:00' }],
      };
      expect(isQuestionnaireItemEnabled(timeItem, new Map([['visitTime', [{ valueTime: '14:30:00' }]]]))).toBe(true);
      expect(isQuestionnaireItemEnabled(timeItem, new Map([['visitTime', [{ valueTime: '09:15:00' }]]]))).toBe(false);

      const codingItem: QuestionnaireItem = {
        linkId: 'followCode',
        type: 'string',
        enableWhen: [{ question: 'qCode', operator: '=', answerCoding: { system: 'http://sys-a', code: '1' } }],
      };
      expect(isQuestionnaireItemEnabled(codingItem, new Map([['qCode', [{ valueCoding: { system: 'http://sys-a', code: '1' } }]]]))).toBe(true);
      expect(isQuestionnaireItemEnabled(codingItem, new Map([['qCode', [{ valueCoding: { system: 'http://sys-b', code: '1' } }]]]))).toBe(false);
      expect(isQuestionnaireItemEnabled(codingItem, new Map([['qCode', [{ valueString: '1' }]]]))).toBe(false);
    });

    it('13B-8: emits bundle-cross-entry-fullurl-mismatch for open-bundle absolute URL references', () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          {
            fullUrl: 'https://a.example/fhir/Observation/o1',
            resource: {
              resourceType: 'Observation',
              id: 'o1',
              subject: { reference: 'https://b.example/fhir/Patient/p1' },
            },
          },
          {
            fullUrl: 'https://a.example/fhir/Patient/p1',
            resource: { resourceType: 'Patient', id: 'p1' },
          },
        ],
      };
      const issues = validateBundleCrossEntryReferences(bundle, 'collection');
      expect(issues.some(i => i.code === 'bundle-cross-entry-fullurl-mismatch')).toBe(true);
    });

    it('13B-9: ValueSet compose.exclude preserves bare code when still included by another CodeSystem', async () => {
      const vs: ValueSet = {
        resourceType: 'ValueSet',
        url: 'https://example.org/ValueSet/multi-sys',
        compose: {
          include: [
            { system: 'http://sys-a', concept: [{ code: 'X' }] },
            { system: 'http://sys-b', concept: [{ code: 'X' }] },
          ],
          exclude: [
            { system: 'http://sys-a', concept: [{ code: 'X' }] },
          ],
        },
      };
      const codes = await collectCodesFromValueSet(
        vs,
        {
          loadValueSetResource: async () => null,
          loadCodeSystem: async () => null,
        },
        new Set(),
        0,
      );
      expect(codes).not.toContain('http://sys-a|X');
      expect(codes).toContain('http://sys-b|X');
      expect(codes).toContain('X');
    });

    it('13B-10: accepts valid versioned and fragmented urn:oid canonicals', () => {
      expect(validateUriFormat('urn:oid:2.16.840.1.113883.4.642.3.1|4.0.1', 'Patient.meta.profile', 'Patient', undefined, 'canonical')).toBeNull();
      expect(validateUriFormat('urn:oid:2.16.840.1.113883.4.642.3.1#frag', 'ValueSet.url', 'ValueSet', undefined, 'uri')).toBeNull();
      expect(validateUriFormat('urn:oid:2.16', 'ValueSet.url', 'ValueSet', undefined, 'uri')).not.toBeNull();
    });

    it('13A-8: CircuitBreaker.releaseHalfOpenProbe frees HALF_OPEN slot without altering health counts', async () => {
      const breaker = new CircuitBreaker('tx-test', { failureThreshold: 1, resetTimeout: 1, successThreshold: 2 });
      breaker.recordFailure();
      expect(breaker.isOpen()).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(await breaker.allowRequest()).toBe(true);
      expect(await breaker.allowRequest()).toBe(false);
      breaker.releaseHalfOpenProbe();
      expect(await breaker.allowRequest()).toBe(true);
      expect(breaker.getState()).toBe('HALF_OPEN');
    });
  });
});

describe("loop19-validator-regressions", () => {
  describe('Loop 19 validator & shared regressions', () => {
    it('guards Object.prototype keys in terminology-display-rules', () => {
      expect(knownDisplaysForCode('http://loinc.org', 'toString')).toBeUndefined();
      expect(knownDisplaysForCode('http://loinc.org', 'constructor', 'de-DE')).toBeUndefined();
      expect(knownDisplaysForCode('constructor', 'toString')).toBeUndefined();
      expect(knownDisplaysForCode('http://snomed.info/sct', 'valueOf')).toBeUndefined();
      expect(isKnownCodeSystemConcept('http://loinc.org', 'toString')).toBe(false);
      expect(isKnownCodeSystemConcept('__proto__', 'toString')).toBe(false);
    });

    it('rejects ReDoS custom patterns in SecurityValidator without hanging', () => {
      const validator = new SecurityValidator({
        detectPHI: false,
        detectSensitiveIdentifiers: false,
        requireSecurityLabels: false,
        validateAuditTrail: false,
        customPatterns: [
          { name: 'evil-redos', pattern: '(a+)+$', severity: 'warning', message: 'Evil regex' },
          { name: 'safe-token', pattern: 'SECRET_MARKER_123', severity: 'warning', message: 'Matched token' },
        ],
      });
      const resource = {
        resourceType: 'Patient',
        id: 'p1',
        name: [{ text: `${'a'.repeat(40)}! SECRET_MARKER_123` }],
      };
      const start = Date.now();
      const issues = validator.validate(resource);
      expect(Date.now() - start).toBeLessThan(500);
      expect(issues.some(i => i.code === 'security-custom-safe-token')).toBe(true);
      expect(issues.some(i => i.code === 'security-custom-pattern-invalid' && i.details?.patternName === 'evil-redos')).toBe(true);
    });

    it('does not leak raw clinical/PHI values in slice root constraint issues', () => {
      const issues = validateSliceRootConstraints(
        { system: 'http://example.org', value: 'PATIENT-SECRET-SSN-999-88-7777' },
        {
          sliceName: 'mrn',
          path: 'Patient.identifier',
          min: 0,
          fixed: { system: 'http://expected.org', value: 'EXPECTED' },
        },
        'Patient.identifier[0]',
      );
      expect(issues.length).toBeGreaterThan(0);
      const serialized = JSON.stringify(issues);
      expect(serialized).not.toContain('PATIENT-SECRET-SSN-999-88-7777');
      expect(issues[0].details?.actualValue).toBeUndefined();
      expect(issues[0].details?.actualValueType).toBe('string');
    });

    it('does not leak raw PHI text or actualValue in deep-profile-constraint-utils', () => {
      const bindingDetails = buildRequiredBindingDetails(
        { text: 'Private clinical note: John Doe 1980-01-01' },
        { strength: 'required', valueSet: 'http://example.org/vs' },
      );
      expect(JSON.stringify(bindingDetails)).not.toContain('John Doe');
      expect(bindingDetails.hasText).toBe(true);
      expect(bindingDetails.textValue).toBeUndefined();

      const patternResult = describePatternMismatch(
        'Observation.valueString',
        'Sensitive diagnosis text',
        { coding: [{ code: '123' }] },
      );
      expect(JSON.stringify(patternResult)).not.toContain('Sensitive diagnosis text');
      expect(patternResult.details.actualValue).toBeUndefined();
      expect(patternResult.details.actualValueType).toBe('string');
    });

    it('guards Object.prototype lookups in BestPracticeValidator, InvariantRegistry, and resolveValidationProfileUrls', () => {
      const bp = new BestPracticeValidator();
      expect(() => bp.validate({ resource: { resourceType: 'toString' }, resourceType: 'toString' })).not.toThrow();
      expect(bp.validate({ resource: { resourceType: 'constructor' }, resourceType: 'constructor' })).toEqual([]);

      expect(InvariantRegistry.isSpecialised('toString')).toBe(false);
      expect(InvariantRegistry.getHandlerFile('constructor')).toBeUndefined();

      const urls = resolveValidationProfileUrls(
        {
          schemaVersion: 1,
          strategy: 'custom',
          applicationMode: 'replace-declared',
          profilesByResourceType: { Patient: ['http://example.org/Patient'] },
        },
        'toString',
        [],
      );
      expect(urls).toBeUndefined();
    });

    it('guards Object.prototype mass unit lookup in validateElementValueBounds', () => {
      const issues = validateElementValueBounds(
        { value: 50, code: 'toString', system: 'http://unitsofmeasure.org' },
        { minValueQuantity: { value: 10, code: 'toString', system: 'http://unitsofmeasure.org' } },
        'Observation.valueQuantity',
      );
      expect(issues).toEqual([]);
    });

    it('handles deep and cyclic CodeSystem concept hierarchies iteratively without stack overflow', () => {
      let leaf: CodeSystemConcept = { code: 'deep-target' };
      for (let i = 0; i < 6000; i++) {
        leaf = { code: `level-${i}`, concept: [leaf] };
      }
      const cyclic: CodeSystemConcept = { code: 'cycle-root' };
      cyclic.concept = [cyclic];
      const codeSystem: CodeSystem = {
        resourceType: 'CodeSystem',
        url: 'http://example.org/cs',
        concept: [leaf, cyclic],
      };

      expect(findConceptInCodeSystem(codeSystem.concept, 'deep-target')?.code).toBe('deep-target');
      const codes = extractCodesFromCodeSystem(codeSystem);
      expect(codes).toContain('deep-target');
      expect(codes).toContain('cycle-root');
    });

    it('does not treat inherited prototype keys as matching in valuesMatch', () => {
      expect(valuesMatch({ toString: Object.prototype.toString }, { other: 1 })).toBe(false);
      expect(valuesMatch({ toString: 'custom' }, {})).toBe(false);
    });
  });
});

describe("loop20-validator-regressions", () => {
  describe('Loop 20 validator & shared regressions', () => {
    it('never leaks raw Patient.birthDate in format issue messages or details and bounds long code/id/oid messages', () => {
      const birthIssue = validatePrimitiveStringFormat('1985/04/12', 'date', 'Patient.birthDate');
      expect(birthIssue).not.toBeNull();
      expect(birthIssue?.message).not.toContain('1985/04/12');
      expect(JSON.stringify(birthIssue?.details ?? {})).not.toContain('1985/04/12');

      const huge = ` ${'X'.repeat(500)}`;
      const codeIssue = validatePrimitiveStringFormat(huge, 'code', 'Patient.gender');
      expect((codeIssue?.message.length ?? 0)).toBeLessThan(260);

      const idIssue = validateIdPrimitiveFormat(`bad ${'Y'.repeat(500)}`, 'Patient.contact[0].id');
      expect((idIssue?.message.length ?? 0)).toBeLessThan(260);

      const oidIssues = validateOidPrimitiveIssues(`urn:oid:bad.${'9'.repeat(500)}`, 'NamingSystem.uniqueId[0].value', 'NamingSystem');
      expect(oidIssues.every(i => i.message.length < 260)).toBe(true);
    });

    it('guards Object.prototype lookups in additionalBindingsForElement', () => {
      const el: ElementDefinition = {
        id: 'Observation.code',
        path: 'Observation.code',
        binding: {
          strength: 'extensible',
          additional: [
            { purpose: 'toString' as never, valueSet: 'http://example.org/vs' },
            { purpose: 'constructor' as never, valueSet: 'http://example.org/vs2' },
            { purpose: 'required', valueSet: 'http://example.org/vs-valid' },
          ],
        },
      };
      const bindings = additionalBindingsForElement(el);
      expect(bindings).toEqual([{ strength: 'required', valueSet: 'http://example.org/vs-valid' }]);
    });

    it('ignores __proto__ keys and survives cyclic ElementDefinition objects in cloneSnapshotElements', () => {
      const parsedElement = JSON.parse('{"id":"Patient.name","path":"Patient.name","__proto__":{"polluted":true}}') as ElementDefinition;
      const cyclic = { id: 'Patient.id', path: 'Patient.id' } as Record<string, unknown>;
      cyclic.self = cyclic;

      const cloned = cloneSnapshotElements([parsedElement, cyclic as unknown as ElementDefinition]);
      expect(Object.getPrototypeOf(cloned[0])).toBe(Object.prototype);
      expect((cloned[0] as Record<string, unknown>).polluted).toBeUndefined();
      expect(cloned).toHaveLength(2);
    });

    it('survives cyclic and deeply nested Composition sections and Parameters parts without stack overflow', () => {
      const cyclicSection: Record<string, unknown> = { entry: [{ reference: 'Observation/1' }] };
      cyclicSection.section = [cyclicSection];
      const visitedEntries: string[] = [];
      expect(() => visitCompositionSections([cyclicSection], 'Composition.section', (_s, _e, path) => {
        visitedEntries.push(path);
      })).not.toThrow();
      expect(visitedEntries).toEqual(['Composition.section[0].entry[0]']);

      const cyclicPart: Record<string, unknown> = { name: 'nested', resource: { resourceType: 'Patient', id: 'p1' } };
      cyclicPart.part = [cyclicPart];
      const extracted = collectParametersEmbeddedResources({ resourceType: 'Parameters', parameter: [cyclicPart] });
      expect(extracted).toHaveLength(1);
    });

    it('enforces recursion depth cap in visitJsonNumberTokens instead of throwing RangeError', () => {
      const depth = 300;
      const deepJson = `${'{"a":'.repeat(depth)}1${'}'.repeat(depth)}`;
      const parsed = JSON.parse(deepJson);
      expect(() => visitJsonNumberTokens(deepJson, parsed, () => {})).toThrow(/depth limit/i);
    });

    it('detects orphan sidecars whose bare key collides with Object.prototype and guards EHDS & pattern lookups', () => {
      const issues = validateOrphanPrimitiveSidecars({ resourceType: 'Patient', _toString: {} }, 'Patient');
      expect(issues.some(i => i.code === 'structural-orphan-primitive-extension')).toBe(true);

      expect(resolveEhdsPackagePin('toString', { 'hl7.fhir.eu.base': '1.0.0' })).toBeNull();
      expect(resolveEhdsPackagePin('constructor', Object.create(null) as Record<string, string>)).toBeNull();
      expect(resolveEhdsDomainIconResourceType('constructor')).toBe('Bundle');

      expect(codingMatchesPattern({}, { toString: Object.prototype.toString })).toBe(false);
      expect(getValueAtRelativePath({}, 'toString')).toBeUndefined();
    });
  });
});
