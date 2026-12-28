import type { ValidationIssue } from '@records-fhir/validation-types';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RecordsValidator } from '../core/validator-engine.js';
import { validatePrimitiveValuePresence } from '../core/executors/structural-snapshot-validation.js';
import { TerminologySlicePlanCache } from '../core/executors/terminology-binding-selection.js';
import { CodeSystemReferenceLookupCache } from '../core/executors/terminology-code-system-reference-rules.js';
import {
  additionalBindingsForElement,
  resolveAdditionalBindingsForElement,
  validateTerminologyElement,
} from '../core/executors/terminology-element-validator.js';
import type { TerminologyValidationPort } from '../core/executors/terminology-translation-rules.js';
import { createTerminologyGlobalRules } from '../core/executors/terminology-validation-pipeline.js';
import { getPrimitiveSidecar } from '../core/fhir-primitive-sidecar.js';
import { issueToOperationOutcomeIssue, toOperationOutcome } from '../core/operation-outcome-converter.js';
import { mapToHl7IssueType } from '../core/operation-outcome-issue-mapping.js';
import type { Binding, ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { getValueAtPath } from '../core/validation-utils.js';
import { createTerminologyIssue } from '../terminology/terminology-provider.js';
import { getDefaultUcumCodeValidator } from '../validators/ucum-validator.js';
import { ValueSetCache } from '../validators/valueset-cache.js';
import { ValueSetPackageLoader } from '../validators/valueset-package-loader.js';
import { ValueSetPackageResourceAccess } from '../validators/valueset-package-resource-access.js';
import type { TerminologyResolutionConfig, TerminologyUsageContext } from '../validators/valueset-types.js';

function createMockTerminologyPort(options: {
  cache?: ValueSetCache;
  allowedCodesByValueSet?: Record<string, ReadonlySet<string>>;
  displayWarningCode?: string;
  unverifiedDisplayCode?: string;
  resolutionConfig?: TerminologyResolutionConfig;
}): TerminologyValidationPort {
  const cache = options.cache ?? new ValueSetCache();
  const packageLoader = new ValueSetPackageLoader(cache, new ValueSetPackageResourceAccess([]));
  const allowed = options.allowedCodesByValueSet ?? {};
  const resolutionConfig: TerminologyResolutionConfig = options.resolutionConfig ?? {
    strategy: 'local-only',
    reportUnverifiedBindings: true,
  };

  const extractCodings = (value: unknown): Array<{ system?: string; code: string; display?: string }> => {
    if (typeof value === 'string') return [{ code: value }];
    if (!value || typeof value !== 'object') return [];
    const rec = value as Record<string, unknown>;
    if (typeof rec.code === 'string' && !Array.isArray(rec.coding)) {
      return [{
        ...(typeof rec.system === 'string' ? { system: rec.system } : {}),
        code: rec.code,
        ...(typeof rec.display === 'string' ? { display: rec.display } : {}),
      }];
    }
    if (Array.isArray(rec.coding)) {
      return rec.coding
        .filter((c): c is Record<string, unknown> => Boolean(c) && typeof c === 'object' && typeof (c as Record<string, unknown>).code === 'string')
        .map(c => ({
          ...(typeof c.system === 'string' ? { system: c.system } : {}),
          code: c.code as string,
          ...(typeof c.display === 'string' ? { display: c.display } : {}),
        }));
    }
    return [];
  };

  return {
    setResolutionConfig: () => {},
    getResolutionConfig: () => resolutionConfig,
    getDefinitionLookup: () => ({ cache, packageLoader }),
    clearCache: () => {},
    resolveCodeMembership: async () => 'unverified',
    resolveSubsumption: async () => 'not-subsumed',
    validateCodeInCodeSystem: async () => ({ valid: true }),
    validateCodeInLocalCodeSystemOnly: async () => ({ valid: true }),
    validateBinding: async (
      value: unknown,
      binding: Binding | undefined,
      path: string,
    ): Promise<ValidationIssue[]> => {
      if (!binding?.valueSet || binding.strength === 'example') return [];
      const codings = extractCodings(value);
      if (codings.length === 0) return [];
      const vsSet = allowed[binding.valueSet];
      const out: ValidationIssue[] = [];
      for (const coding of codings) {
        if (options.displayWarningCode && coding.code === options.displayWarningCode) {
          out.push(createTerminologyIssue({
            severity: 'warning',
            code: 'terminology-display-mismatch',
            message: `Wrong display for '${coding.code}'`,
            path,
            details: { code: coding.code, ...(coding.system ? { system: coding.system } : {}) },
          }));
        }
        if (options.unverifiedDisplayCode && coding.code === options.unverifiedDisplayCode) {
          out.push(createTerminologyIssue({
            severity: 'warning',
            code: 'terminology-display-unverified',
            message: `Display for '${coding.code}' could not be verified locally`,
            path,
            details: {
              code: coding.code,
              ...(coding.system ? { system: coding.system } : {}),
              localDisplayAuthority: false,
              validationComplete: false,
            },
          }));
        }
      }
      if (!vsSet) return out;
      const anyAllowed = codings.some(c => vsSet.has(c.code));
      if (!anyAllowed) {
        const first = codings[0];
        const severity: ValidationIssue['severity'] =
          binding.strength === 'required'
            ? 'error'
            : binding.strength === 'extensible'
              ? 'warning'
              : 'information';
        const issueCode =
          binding.strength === 'required'
            ? 'terminology-binding-required'
            : binding.strength === 'extensible'
              ? 'terminology-binding-extensible'
              : 'terminology-binding-preferred';
        out.push(createTerminologyIssue({
          severity,
          code: issueCode,
          message: `Code '${first.code}' is not in value set '${binding.valueSet}' (binding strength: ${binding.strength})`,
          path,
          details: {
            code: first.code,
            ...(first.system ? { system: first.system } : {}),
            valueSet: binding.valueSet,
            bindingStrength: binding.strength,
          },
        }));
      }
      return out;
    },
  };
}

describe('FG-5 R5 additionalBindings & HL7 conformance parity', () => {
  describe('resolveAdditionalBindingsForElement & purpose / usageContext semantics', () => {
    it('maps executable R5 additional binding purposes (maximum, required, extensible, current, preferred) and skips non-instance purposes', () => {
      const elementDef: ElementDefinition = {
        path: 'Observation.code',
        binding: {
          strength: 'example',
          valueSet: 'http://example.org/ValueSet/base',
          additional: [
            { purpose: 'maximum', valueSet: 'http://example.org/ValueSet/max' },
            { purpose: 'required', valueSet: 'http://example.org/ValueSet/req' },
            { purpose: 'extensible', valueSet: 'http://example.org/ValueSet/ext' },
            { purpose: 'current', valueSet: 'http://example.org/ValueSet/cur', any: true },
            { purpose: 'preferred', valueSet: 'http://example.org/ValueSet/pref' },
            { purpose: 'minimum', valueSet: 'http://example.org/ValueSet/min' },
            { purpose: 'candidate', valueSet: 'http://example.org/ValueSet/cand' },
            { purpose: 'ui', valueSet: 'http://example.org/ValueSet/ui' },
            { purpose: 'starter', valueSet: 'http://example.org/ValueSet/starter' },
            { purpose: 'component', valueSet: 'http://example.org/ValueSet/comp' },
          ],
        },
      };

      const resolved = resolveAdditionalBindingsForElement(elementDef);
      expect(resolved).toEqual([
        { purpose: 'maximum', strength: 'required', valueSet: 'http://example.org/ValueSet/max', any: false },
        { purpose: 'required', strength: 'required', valueSet: 'http://example.org/ValueSet/req', any: false },
        { purpose: 'extensible', strength: 'extensible', valueSet: 'http://example.org/ValueSet/ext', any: false },
        { purpose: 'current', strength: 'extensible', valueSet: 'http://example.org/ValueSet/cur', any: true },
        { purpose: 'preferred', strength: 'preferred', valueSet: 'http://example.org/ValueSet/pref', any: false },
      ]);

      expect(additionalBindingsForElement(elementDef)).toEqual([
        { strength: 'required', valueSet: 'http://example.org/ValueSet/max' },
        { strength: 'required', valueSet: 'http://example.org/ValueSet/req' },
        { strength: 'extensible', valueSet: 'http://example.org/ValueSet/ext' },
        { strength: 'extensible', valueSet: 'http://example.org/ValueSet/cur' },
        { strength: 'preferred', valueSet: 'http://example.org/ValueSet/pref' },
      ]);
    });

    it('resolves R4 tools/additional-binding (with any) and elementdefinition-maxValueSet extensions', () => {
      const elementDef: ElementDefinition = {
        path: 'Observation.category',
        binding: {
          strength: 'preferred',
          valueSet: 'http://hl7.org/fhir/ValueSet/observation-category',
          extension: [
            {
              url: 'http://hl7.org/fhir/StructureDefinition/elementdefinition-maxValueSet',
              valueCanonical: 'http://example.org/ValueSet/r4-max-canonical',
            },
            {
              url: 'http://hl7.org/fhir/tools/StructureDefinition/additional-binding',
              extension: [
                { url: 'purpose', valueCode: 'required' },
                { url: 'valueSet', valueCanonical: 'http://example.org/ValueSet/r4-any-req' },
                { url: 'any', valueBoolean: true },
              ],
            },
          ],
        },
      };

      expect(resolveAdditionalBindingsForElement(elementDef)).toEqual([
        {
          purpose: 'maximum',
          strength: 'required',
          valueSet: 'http://example.org/ValueSet/r4-max-canonical',
          any: false,
        },
        {
          purpose: 'required',
          strength: 'required',
          valueSet: 'http://example.org/ValueSet/r4-any-req',
          any: true,
        },
      ]);
    });

    it('evaluates usageContext with OR within the same context code and AND across distinct context codes, including Quantity, Range, Reference, and polymorphic [x] paths', () => {
      const usageSystem = 'http://terminology.hl7.org/CodeSystem/usage-context-type';
      const elementDef: ElementDefinition = {
        path: 'Observation.code',
        binding: {
          strength: 'example',
          valueSet: 'http://example.org/ValueSet/base',
          additional: [
            {
              purpose: 'required',
              valueSet: 'http://example.org/ValueSet/us-or-ca-adult',
              usage: [
                {
                  code: { system: usageSystem, code: 'jurisdiction' },
                  valueCodeableConcept: { coding: [{ system: 'urn:iso:std:iso:3166', code: 'US' }] },
                },
                {
                  code: { system: usageSystem, code: 'jurisdiction' },
                  valueCodeableConcept: { coding: [{ system: 'urn:iso:std:iso:3166', code: 'CA' }] },
                },
                {
                  code: { system: usageSystem, code: 'age' },
                  valueRange: {
                    low: { value: 18, code: 'a' },
                    high: { value: 65, code: 'a' },
                  },
                },
              ],
            },
            {
              purpose: 'extensible',
              valueSet: 'http://example.org/ValueSet/high-glucose-poly',
              usage: [
                {
                  code: { code: 'Observation.value[x]' },
                  valueRange: { low: { value: 100, code: 'mg/dL' } },
                },
                {
                  code: { code: 'Observation.subject' },
                  valueReference: { reference: 'Patient/p1' },
                },
              ],
            },
          ],
        },
      };

      const caAdultContexts: TerminologyUsageContext[] = [
        {
          code: { system: usageSystem, code: 'jurisdiction' },
          valueCodeableConcept: { coding: [{ system: 'urn:iso:std:iso:3166', code: 'CA' }] },
        },
        {
          code: { system: usageSystem, code: 'age' },
          valueQuantity: { value: 34, code: 'a' },
        },
      ];
      expect(resolveAdditionalBindingsForElement(elementDef, caAdultContexts).map(b => b.valueSet)).toEqual([
        'http://example.org/ValueSet/us-or-ca-adult',
      ]);

      const caChildContexts: TerminologyUsageContext[] = [
        caAdultContexts[0],
        {
          code: { system: usageSystem, code: 'age' },
          valueQuantity: { value: 12, code: 'a' },
        },
      ];
      expect(resolveAdditionalBindingsForElement(elementDef, caChildContexts)).toEqual([]);

      const matchingResource = {
        resourceType: 'Observation',
        status: 'final',
        subject: { reference: 'Patient/p1' },
        valueQuantity: { value: 140, code: 'mg/dL' },
      };
      expect(resolveAdditionalBindingsForElement(elementDef, undefined, matchingResource).map(b => b.valueSet)).toEqual([
        'http://example.org/ValueSet/high-glucose-poly',
      ]);

      const lowValueResource = {
        ...matchingResource,
        valueQuantity: { value: 85, code: 'mg/dL' },
      };
      expect(resolveAdditionalBindingsForElement(elementDef, undefined, lowValueResource)).toEqual([]);
    });
  });

  describe('validateTerminologyElement additionalBindings execution', () => {
    const baseObservationCategoryElement: ElementDefinition = {
      id: 'Observation.category',
      path: 'Observation.category',
      min: 0,
      max: '*',
      type: [{ code: 'CodeableConcept' }],
      binding: {
        strength: 'preferred',
        valueSet: 'http://example.org/ValueSet/obs-cat-pref',
        additional: [
          {
            purpose: 'required',
            valueSet: 'http://example.org/ValueSet/vital-signs-cat',
            any: true,
          },
        ],
      },
    };

    const obsStructureDef: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/TestObs',
      name: 'TestObs',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Observation',
      snapshot: { element: [baseObservationCategoryElement] },
    };

    it('satisfies any: true when at least one repeating element matches while preserving non-membership display diagnostics, and emits one error when zero repeats match', async () => {
      const port = createMockTerminologyPort({
        allowedCodesByValueSet: {
          'http://example.org/ValueSet/obs-cat-pref': new Set(['vital-signs', 'laboratory', 'survey']),
          'http://example.org/ValueSet/vital-signs-cat': new Set(['vital-signs']),
        },
        displayWarningCode: 'laboratory',
      });

      const deps = {
        valueSetCache: new ValueSetCache(),
        valueSetValidator: port,
        slicePlanCache: new TerminologySlicePlanCache(),
        codeSystemReferenceLookupCache: new CodeSystemReferenceLookupCache(),
        ucumValidator: getDefaultUcumCodeValidator(),
      };

      const satisfiedObs = {
        resourceType: 'Observation',
        category: [
          { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory', display: 'Bad' }] },
          { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'vital-signs' }] },
        ],
      };

      const satisfiedIssues = await validateTerminologyElement(
        {
          resource: satisfiedObs,
          elementDef: baseObservationCategoryElement,
          structureDef: obsStructureDef,
          getValueAtPath,
          profileUrl: obsStructureDef.url,
          fhirVersion: 'R5',
        },
        deps,
      );
      expect(satisfiedIssues.filter(i => i.code === 'terminology-binding-required')).toHaveLength(0);
      expect(satisfiedIssues.some(i => i.code === 'terminology-display-mismatch')).toBe(true);

      const unsatisfiedObs = {
        resourceType: 'Observation',
        category: [
          { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' }] },
          { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'survey' }] },
        ],
      };

      const unsatisfiedIssues = await validateTerminologyElement(
        {
          resource: unsatisfiedObs,
          elementDef: baseObservationCategoryElement,
          structureDef: obsStructureDef,
          getValueAtPath,
          profileUrl: obsStructureDef.url,
          fhirVersion: 'R5',
        },
        deps,
      );
      const reqErrors = unsatisfiedIssues.filter(i => i.code === 'terminology-binding-required');
      expect(reqErrors).toHaveLength(1);
      expect(reqErrors[0]?.path).toBe('Observation.category[0]');
    });

    it('rejects text-only CodeableConcept on maximum additional bindings, evaluates implicit ?fhir_vs all-codes ValueSets offline, and supersedes weaker primary extensible warnings when maximum fails', async () => {
      const codeElement: ElementDefinition = {
        id: 'Observation.code',
        path: 'Observation.code',
        min: 1,
        max: '1',
        type: [{ code: 'CodeableConcept' }],
        binding: {
          strength: 'extensible',
          valueSet: 'http://example.org/ValueSet/primary-extensible',
          additional: [
            {
              purpose: 'maximum',
              valueSet: 'http://loinc.org?fhir_vs',
            },
          ],
        },
      };
      const sd: StructureDefinition = {
        ...obsStructureDef,
        snapshot: { element: [codeElement] },
      };
      const port = createMockTerminologyPort({
        allowedCodesByValueSet: {
          'http://example.org/ValueSet/primary-extensible': new Set(['85354-9']),
        },
      });
      const deps = {
        valueSetCache: new ValueSetCache(),
        valueSetValidator: port,
        slicePlanCache: new TerminologySlicePlanCache(),
        codeSystemReferenceLookupCache: new CodeSystemReferenceLookupCache(),
        ucumValidator: getDefaultUcumCodeValidator(),
      };

      // 1. Text-only CodeableConcept fails maximum binding with required error
      const textOnlyIssues = await validateTerminologyElement(
        {
          resource: { resourceType: 'Observation', code: { text: 'Systolic BP only' } },
          elementDef: codeElement,
          structureDef: sd,
          getValueAtPath,
          profileUrl: sd.url,
          fhirVersion: 'R5',
        },
        deps,
      );
      expect(textOnlyIssues.some(i => i.code === 'terminology-binding-required' && i.severity === 'error')).toBe(true);

      // 2. Wrong system fails implicit http://loinc.org?fhir_vs maximum binding AND supersedes weaker primary extensible warning
      const wrongSystemIssues = await validateTerminologyElement(
        {
          resource: {
            resourceType: 'Observation',
            code: { coding: [{ system: 'http://snomed.info/sct', code: '271649006' }] },
          },
          elementDef: codeElement,
          structureDef: sd,
          getValueAtPath,
          profileUrl: sd.url,
          fhirVersion: 'R5',
        },
        deps,
      );
      expect(wrongSystemIssues.filter(i => i.code === 'terminology-binding-required')).toHaveLength(1);
      expect(wrongSystemIssues.filter(i => i.code === 'terminology-binding-extensible')).toHaveLength(0);

      // 3. Matching system passes implicit http://loinc.org?fhir_vs maximum binding
      const validLoincIssues = await validateTerminologyElement(
        {
          resource: {
            resourceType: 'Observation',
            code: { coding: [{ system: 'http://loinc.org', code: '85354-9' }] },
          },
          elementDef: codeElement,
          structureDef: sd,
          getValueAtPath,
          profileUrl: sd.url,
          fhirVersion: 'R5',
        },
        deps,
      );
      expect(validLoincIssues.filter(i => i.code === 'terminology-binding-required')).toHaveLength(0);

      // 4. Text-only CodeableConcept on a preferred primary binding with maxValueSet (e.g. R4 Patient.communication.language) is allowed
      const preferredWithMaxElement: ElementDefinition = {
        ...codeElement,
        binding: {
          strength: 'preferred',
          valueSet: 'http://hl7.org/fhir/ValueSet/languages',
          extension: [
            {
              url: 'http://hl7.org/fhir/StructureDefinition/elementdefinition-maxValueSet',
              valueCanonical: 'http://hl7.org/fhir/ValueSet/all-languages',
            },
          ],
        },
      };
      const preferredTextOnlyIssues = await validateTerminologyElement(
        {
          resource: { resourceType: 'Observation', code: { text: 'en-NZ' } },
          elementDef: preferredWithMaxElement,
          structureDef: { ...obsStructureDef, snapshot: { element: [preferredWithMaxElement] } },
          getValueAtPath,
          profileUrl: sd.url,
          fhirVersion: 'R4',
        },
        deps,
      );
      expect(preferredTextOnlyIssues.filter(i => i.code === 'terminology-binding-required')).toHaveLength(0);
    });

    it('enforces any: false on every non-conforming repeat while accepting multi-coding CodeableConcept where one coding satisfies the additional ValueSet', async () => {
      const strictCategoryElement: ElementDefinition = {
        ...baseObservationCategoryElement,
        binding: {
          strength: 'preferred',
          valueSet: 'http://example.org/ValueSet/obs-cat-pref',
          additional: [
            {
              purpose: 'required',
              valueSet: 'http://example.org/ValueSet/vital-signs-cat',
              any: false,
            },
          ],
        },
      };
      const sd: StructureDefinition = {
        ...obsStructureDef,
        snapshot: { element: [strictCategoryElement] },
      };
      const port = createMockTerminologyPort({
        allowedCodesByValueSet: {
          'http://example.org/ValueSet/obs-cat-pref': new Set(['vital-signs', 'laboratory', 'survey']),
          'http://example.org/ValueSet/vital-signs-cat': new Set(['vital-signs']),
        },
      });
      const deps = {
        valueSetCache: new ValueSetCache(),
        valueSetValidator: port,
        slicePlanCache: new TerminologySlicePlanCache(),
        codeSystemReferenceLookupCache: new CodeSystemReferenceLookupCache(),
        ucumValidator: getDefaultUcumCodeValidator(),
      };

      const twoFailingRepeatsIssues = await validateTerminologyElement(
        {
          resource: {
            resourceType: 'Observation',
            category: [
              { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' }] },
              { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'survey' }] },
            ],
          },
          elementDef: strictCategoryElement,
          structureDef: sd,
          getValueAtPath,
          fhirVersion: 'R5',
        },
        deps,
      );
      expect(twoFailingRepeatsIssues.filter(i => i.code === 'terminology-binding-required')).toHaveLength(2);

      const multiCodingSatisfiedIssues = await validateTerminologyElement(
        {
          resource: {
            resourceType: 'Observation',
            category: [
              {
                coding: [
                  { system: 'http://example.org/local-cat', code: 'local-bp' },
                  { system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'vital-signs' },
                ],
              },
            ],
          },
          elementDef: strictCategoryElement,
          structureDef: sd,
          getValueAtPath,
          fhirVersion: 'R5',
        },
        deps,
      );
      expect(multiCodingSatisfiedIssues.filter(i => i.code === 'terminology-binding-required')).toHaveLength(0);
    });
  });

  describe('System-only Coding missing code vs unknown CodeSystem precedence', () => {
    it('emits terminology-codesystem-unresolvable for unknown CodeSystem URLs and preserves terminology-coding-missing-code for known CodeSystems', async () => {
      const cache = new ValueSetCache();
      cache.setCodeSystemFile('http://terminology.hl7.org/CodeSystem/observation-category', {
        resourceType: 'CodeSystem',
        url: 'http://terminology.hl7.org/CodeSystem/observation-category',
        status: 'active',
        content: 'complete',
        concept: [{ code: 'vital-signs', display: 'Vital Signs' }],
      });
      const port = createMockTerminologyPort({ cache });

      const unknownSystemResource = {
        resourceType: 'Observation',
        status: 'final',
        code: {
          coding: [{ system: 'http://mimic.mit.edu/fhir/mimic/CodeSystem/nonexistent-cs' }],
        },
      };
      const ucumValidator = getDefaultUcumCodeValidator();
      const unknownRules = createTerminologyGlobalRules({
        resource: unknownSystemResource,
        fhirVersion: 'R4',
        existingIssues: [],
        valueSetValidator: port,
        valueSetCache: cache,
        ucumValidator,
      });
      const unknownIssues = (await Promise.all(unknownRules.map(rule => rule()))).flat();
      expect(unknownIssues.some(i => i.code === 'terminology-codesystem-unresolvable' && i.path === 'Observation.code.coding[0].system')).toBe(true);
      expect(unknownIssues.some(i => i.code === 'terminology-coding-missing-code')).toBe(false);

      const knownSystemResource = {
        resourceType: 'Observation',
        status: 'final',
        code: {
          coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category' }],
        },
      };
      const knownRules = createTerminologyGlobalRules({
        resource: knownSystemResource,
        fhirVersion: 'R4',
        existingIssues: [],
        valueSetValidator: port,
        valueSetCache: cache,
        ucumValidator,
      });
      const knownIssues = (await Promise.all(knownRules.map(rule => rule()))).flat();
      expect(knownIssues.some(i => i.code === 'terminology-coding-missing-code' && i.path === 'Observation.code.coding[0]')).toBe(true);
    });
  });

  describe('HL7 OperationOutcome.issue.code mappings & structural snapshot parity', () => {
    it('maps terminology, structural, attachment, narrative, canonical, and dom-3 issue codes to exact HL7 OperationOutcome codes', () => {
      expect(mapToHl7IssueType('terminology-coding-missing-code')).toBe('invalid');
      expect(mapToHl7IssueType('terminology-coding-missing-system')).toBe('invalid');
      expect(mapToHl7IssueType('terminology-versionless-include-mismatch')).toBe('invalid');
      expect(mapToHl7IssueType('terminology-code-system-oid-not-canonical')).toBe('not-found');
      expect(mapToHl7IssueType('terminology-binding-xver-alternative-code')).toBe('code-invalid');
      expect(mapToHl7IssueType('structural-invalid-decimal-format')).toBe('invalid');
      expect(mapToHl7IssueType('attachment-no-content')).toBe('structure');
      expect(mapToHl7IssueType('contained-unresolved-reference')).toBe('structure');
      expect(mapToHl7IssueType('narrative-invalid-nesting')).toBe('invalid');
      expect(mapToHl7IssueType('canonical-resource-constraint-key-reused')).toBe('business-rule');
      expect(mapToHl7IssueType('constraint-violation-dom-3')).toBe('invalid');

      const dom3Issue: ValidationIssue = {
        id: 'dom3-test',
        aspect: 'profile',
        severity: 'error',
        code: 'profile-constraint-violation',
        ruleId: 'dom-3',
        message: 'If the resource is contained in another resource, it SHALL be referred to from elsewhere in the resource',
        path: 'Patient',
        timestamp: '2026-12-27T00:00:00.000Z',
      };
      expect(issueToOperationOutcomeIssue(dom3Issue).code).toBe('invalid');
      expect(toOperationOutcome([dom3Issue]).issue[0]?.code).toBe('invalid');
    });

    it('emits terminology-binding-xver-alternative-code warning when a required code element supplies only a cross-version extension valueCode on _field', () => {
      const rawResource = {
        resourceType: 'NamingSystem',
        _kind: {
          extension: [
            {
              url: 'http://hl7.org/fhir/5.0/StructureDefinition/extension-NamingSystem.kind',
              valueCode: 'codesystem',
            },
          ],
        },
      };
      const sidecarValue = getPrimitiveSidecar(rawResource, 'kind');
      const kindElement: ElementDefinition = {
        id: 'NamingSystem.kind',
        path: 'NamingSystem.kind',
        min: 1,
        max: '1',
        type: [{ code: 'code' }],
        binding: {
          strength: 'required',
          valueSet: 'http://hl7.org/fhir/ValueSet/namingsystem-type|4.0.1',
        },
      };

      const issues = validatePrimitiveValuePresence(
        sidecarValue,
        kindElement,
        'NamingSystem.kind',
        'http://hl7.org/fhir/StructureDefinition/NamingSystem',
      );
      expect(issues).toHaveLength(1);
      expect(issues[0]?.code).toBe('terminology-binding-xver-alternative-code');
      expect(issues[0]?.severity).toBe('warning');
      expect(mapToHl7IssueType(issues[0]!.code)).toBe('code-invalid');
    });

    it('suppresses duplicate structural-bundle-fullurl-invalid on empty Bundle.entry.fullUrl end-to-end', async () => {
      const bundledDir = process.env.FHIR_BUNDLED_PROFILES_PATH;
      const runtime = new RecordsValidator({
        packageCachePath: '/tmp/records-fg5-empty-cache',
        bundledProfilesPath: bundledDir,
        preloadPackageInventory: false,
        prewarmProfileSource: false,
        terminologyPackageDirectories: [],
        autoDownload: false,
      });
      if (!bundledDir || !existsSync(join(bundledDir, 'hl7.fhir.r5.core#5.0.0', 'package', 'StructureDefinition-Bundle.json'))) {
        runtime.getSdLoader().registerExternalProfile({
          resourceType: 'StructureDefinition',
          url: 'http://hl7.org/fhir/StructureDefinition/Bundle',
          version: '5.0.0',
          name: 'Bundle',
          status: 'active',
          fhirVersion: '5.0.0',
          kind: 'resource',
          abstract: false,
          type: 'Bundle',
          snapshot: {
            element: [
              { id: 'Bundle', path: 'Bundle', min: 0, max: '*' },
              { id: 'Bundle.type', path: 'Bundle.type', min: 1, max: '1', type: [{ code: 'code' }] },
              { id: 'Bundle.entry', path: 'Bundle.entry', min: 0, max: '*', type: [{ code: 'BackboneElement' }] },
              { id: 'Bundle.entry.fullUrl', path: 'Bundle.entry.fullUrl', min: 0, max: '1', type: [{ code: 'uri' }] },
              { id: 'Bundle.entry.resource', path: 'Bundle.entry.resource', min: 0, max: '1', type: [{ code: 'Resource' }] },
            ],
          },
        }, 'R5');
      }

      const bundleIssues = await runtime.validate(
        {
          resourceType: 'Bundle',
          type: 'collection',
          entry: [
            {
              fullUrl: '',
              resource: {
                resourceType: 'Patient',
                id: 'pat-1',
              },
            },
          ],
        },
        undefined,
        'R5',
      );

      const fullUrlIssues = bundleIssues.filter(i => i.path === 'Bundle.entry[0].fullUrl');
      expect(fullUrlIssues.some(i => i.code === 'structural-empty-value')).toBe(true);
      expect(fullUrlIssues.some(i => i.code === 'structural-bundle-fullurl-invalid')).toBe(false);
    }, 30_000);
  });
});
