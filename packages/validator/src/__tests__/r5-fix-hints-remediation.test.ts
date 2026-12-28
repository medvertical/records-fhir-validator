import { describe, expect, it } from 'vitest';
import type { ValidationIssue } from '@records-fhir/validation-types';
import {
  fhirPathToJsonPointer,
  generateRemediationHintForIssue,
  generateRemediationHints,
  type RemediationHint,
} from '../remediation/fix-hint-engine.js';

function makeIssue(overrides: Partial<ValidationIssue>): ValidationIssue {
  return {
    aspect: 'structural',
    severity: 'error',
    code: 'validation-error',
    message: 'Validation issue',
    ...overrides,
  };
}

describe('fhirPathToJsonPointer (RFC-6901)', () => {
  it('strips leading resourceType and converts dot/array paths deterministically', () => {
    expect(fhirPathToJsonPointer('Patient.name[0].given[1]')).toBe('/name/0/given/1');
    expect(fhirPathToJsonPointer('Observation.code.coding[0].system')).toBe('/code/coding/0/system');
    expect(fhirPathToJsonPointer('Bundle.entry[2].fullUrl')).toBe('/entry/2/fullUrl');
    expect(fhirPathToJsonPointer('Patient')).toBe('');
    expect(fhirPathToJsonPointer('')).toBe('');
    expect(fhirPathToJsonPointer('   ')).toBe('');
  });

  it('preserves lowercase relative paths and already-formed JSON pointers', () => {
    expect(fhirPathToJsonPointer('code.coding[0].display')).toBe('/code/coding/0/display');
    expect(fhirPathToJsonPointer('name[0].family')).toBe('/name/0/family');
    expect(fhirPathToJsonPointer('/code/coding/0/system')).toBe('/code/coding/0/system');
  });

  it('escapes ~ as ~0 and / as ~1 in strict RFC-6901 order', () => {
    expect(fhirPathToJsonPointer('Patient.a~b.c/d[0]')).toBe('/a~0b/c~1d/0');
    expect(fhirPathToJsonPointer('Patient.tilde~/slash')).toBe('/tilde~0~1slash');
  });

  it('handles FHIR slice qualifiers and ofType() type filters cleanly', () => {
    expect(fhirPathToJsonPointer('Patient.identifier:kvnr[0].value')).toBe('/identifier/0/value');
    expect(fhirPathToJsonPointer('Bundle.entry[0].resource.ofType(Patient).birthDate'))
      .toBe('/entry/0/resource/birthDate');
  });
});

describe('generateRemediationHintForIssue — deterministic patches', () => {
  it.each([
    ['http://loinc.org/', 'http://loinc.org'],
    ['https://loinc.org', 'http://loinc.org'],
    ['https://snomed.info/sct', 'http://snomed.info/sct'],
    ['http://snomed.info/srt', 'http://snomed.info/sct'],
    ['https://unitsofmeasure.org', 'http://unitsofmeasure.org'],
    ['http://unitsofmeasure.org/', 'http://unitsofmeasure.org'],
    ['https://fhir.de/CodeSystem/bfarm/icd-10-gm/', 'http://fhir.de/CodeSystem/bfarm/icd-10-gm'],
    ['http://fhir.kbv.de/CodeSystem/KBV_CS_Base_Stage_Life/', 'https://fhir.kbv.de/CodeSystem/KBV_CS_Base_Stage_Life'],
    ['http://gematik.de/fhir/isik/CodeSystem/Test/', 'https://gematik.de/fhir/isik/CodeSystem/Test'],
    ['http://terminology.hl7.org/CodeSystem/condition-verstatus', 'http://terminology.hl7.org/CodeSystem/condition-ver-status'],
  ])('normalizes canonical system URI %s -> %s deterministically', (brokenUri, expectedUri) => {
    const resource = {
      resourceType: 'Observation',
      code: { coding: [{ system: brokenUri, code: '8867-4' }] },
    };
    const issue = makeIssue({
      aspect: 'terminology',
      code: 'terminology-code-invalid',
      path: 'Observation.code.coding[0].system',
      message: `Coding.system '${brokenUri}' does not match canonical URI`,
      details: { system: brokenUri, code: '8867-4' },
    });

    const hint = generateRemediationHintForIssue(issue, resource);
    expect(hint).toMatchObject({
      issueCode: 'terminology-code-invalid',
      jsonPointer: '/code/coding/0/system',
      confidence: 'deterministic',
      action: 'fix-system-uri',
      suggestedPatch: {
        op: 'replace',
        path: '/code/coding/0/system',
        value: expectedUri,
      },
    });
  });

  it('keeps ValueSet URL in Coding.system and unsplit |version suffix guided unless version matches', () => {
    const vsHint = generateRemediationHintForIssue(makeIssue({
      aspect: 'terminology',
      code: 'terminology-coding-system-valueset',
      path: 'Observation.code.coding[0].system',
      message: "Coding.system 'http://hl7.org/fhir/ValueSet/observation-codes' is a ValueSet URL",
      details: { system: 'http://hl7.org/fhir/ValueSet/observation-codes', reason: 'system-is-valueset-url' },
    }));
    expect(vsHint?.confidence).toBe('guided');
    expect(vsHint?.action).toBe('fix-system-uri');
    expect(vsHint?.suggestedPatch).toBeUndefined();

    const unsplitHint = generateRemediationHintForIssue(makeIssue({
      aspect: 'terminology',
      code: 'terminology-code-invalid',
      path: 'Observation.code.coding[0].system',
      message: "Coding.system 'http://loinc.org|2.76' embeds a version suffix",
      details: {
        system: 'http://loinc.org|2.76',
        reason: 'system-contains-version',
        suggestedSystem: 'http://loinc.org',
        suggestedVersion: '2.76',
      },
    }), {
      resourceType: 'Observation',
      code: { coding: [{ system: 'http://loinc.org|2.76', code: '8867-4' }] },
    });
    expect(unsplitHint?.confidence).toBe('guided');
    expect(unsplitHint?.suggestedPatch).toBeUndefined();

    const matchingVersionHint = generateRemediationHintForIssue(makeIssue({
      aspect: 'terminology',
      code: 'terminology-code-invalid',
      path: 'Observation.code.coding[0].system',
      message: "Coding.system 'http://loinc.org|2.76' embeds a version suffix",
      details: {
        system: 'http://loinc.org|2.76',
        reason: 'system-contains-version',
        suggestedSystem: 'http://loinc.org',
        suggestedVersion: '2.76',
      },
    }), {
      resourceType: 'Observation',
      code: { coding: [{ system: 'http://loinc.org|2.76', version: '2.76', code: '8867-4' }] },
    });
    expect(matchingVersionHint?.confidence).toBe('deterministic');
    expect(matchingVersionHint?.suggestedPatch).toEqual({
      op: 'replace',
      path: '/code/coding/0/system',
      value: 'http://loinc.org',
    });

    const unrelatedStructural = generateRemediationHintForIssue(makeIssue({
      aspect: 'structural',
      code: 'structural-primitive-type-mismatch',
      path: 'Observation.code.coding[0].code',
      message: 'Expected string primitive',
    }), {
      resourceType: 'Observation',
      code: { coding: [{ system: 'http://loinc.org/', code: 8867 }] },
    });
    expect(unrelatedStructural?.confidence).toBe('guided');
    expect(unrelatedStructural?.action).toBe('review-profile');
    expect(unrelatedStructural?.suggestedPatch).toBeUndefined();
  });

  it('emits deterministic display replacement when expectedDisplay is known, and guided otherwise', () => {
    const det = generateRemediationHintForIssue(makeIssue({
      aspect: 'terminology',
      code: 'terminology-display-mismatch',
      path: 'Observation.code.coding[0].display',
      message: "Wrong Display Name 'HR' for http://loinc.org#8867-4. Valid display is 'Heart rate'",
      details: {
        system: 'http://loinc.org',
        code: '8867-4',
        display: 'HR',
        expectedDisplay: 'Heart rate',
      },
    }));
    expect(det).toMatchObject({
      confidence: 'deterministic',
      action: 'fix-display',
      jsonPointer: '/code/coding/0/display',
      suggestedPatch: { op: 'replace', path: '/code/coding/0/display', value: 'Heart rate' },
    });

    const ambiguous = generateRemediationHintForIssue(makeIssue({
      aspect: 'terminology',
      code: 'terminology-display-mismatch',
      path: 'Observation.code.coding[0].display',
      message: 'Display does not match CodeSystem concept',
    }));
    expect(ambiguous?.confidence).toBe('guided');
    expect(ambiguous?.action).toBe('fix-display');
    expect(ambiguous?.suggestedPatch).toBeUndefined();
  });

  it('emits deterministic replace or add patches for profile-declared fixed[x] values', () => {
    const replaceFixed = generateRemediationHintForIssue(makeIssue({
      aspect: 'profile',
      code: 'profile-fixed-value-mismatch',
      path: 'Observation.category[0].coding[0].system',
      message: 'Element must match fixed value',
      details: {
        expected: '"http://terminology.hl7.org/CodeSystem/observation-category"',
        actual: '"http://example.org/wrong"',
      },
    }), {
      resourceType: 'Observation',
      category: [{ coding: [{ system: 'http://example.org/wrong', code: 'vital-signs' }] }],
    });
    expect(replaceFixed).toMatchObject({
      confidence: 'deterministic',
      action: 'replace-value',
      suggestedPatch: {
        op: 'replace',
        path: '/category/0/coding/0/system',
        value: 'http://terminology.hl7.org/CodeSystem/observation-category',
      },
    });

    const addFixed = generateRemediationHintForIssue(makeIssue({
      aspect: 'profile',
      code: 'structural-required-element-missing',
      path: 'Observation.status',
      message: 'Required element status is missing',
      details: { fixedValue: 'final' },
    }), { resourceType: 'Observation' });
    expect(addFixed).toMatchObject({
      confidence: 'deterministic',
      action: 'add-fixed-value',
      suggestedPatch: { op: 'add', path: '/status', value: 'final' },
    });

    const removeFixedExtra = generateRemediationHintForIssue(makeIssue({
      aspect: 'profile',
      code: 'profile-fixed-value-mismatch',
      path: 'Observation.code.coding[0].userSelected',
      message: 'The element userSelected is present in the instance but not allowed in the applicable fixed value specified in profile',
      details: { relativePath: 'userSelected', expectedValue: undefined },
    }));
    expect(removeFixedExtra).toMatchObject({
      confidence: 'deterministic',
      action: 'remove-field',
      suggestedPatch: { op: 'remove', path: '/code/coding/0/userSelected' },
    });
  });

  it('emits deterministic remove patch for unknown and prohibited fields, never removing root or resourceType', () => {
    const unknown = generateRemediationHintForIssue(makeIssue({
      code: 'structural-unknown-element',
      path: 'Patient.nonExistentField',
      message: 'Unknown element nonExistentField',
    }));
    expect(unknown).toMatchObject({
      confidence: 'deterministic',
      action: 'remove-field',
      suggestedPatch: { op: 'remove', path: '/nonExistentField' },
    });

    const maxZero = generateRemediationHintForIssue(makeIssue({
      code: 'structural-cardinality-max',
      path: 'Patient.animal',
      message: 'Element animal allows at most 0 values',
      details: { max: 0, actual: 1 },
    }));
    expect(maxZero).toMatchObject({
      confidence: 'deterministic',
      action: 'remove-field',
      suggestedPatch: { op: 'remove', path: '/animal' },
    });

    const rootGuard = generateRemediationHintForIssue(makeIssue({
      code: 'structural-unknown-element',
      path: 'Patient.resourceType',
      message: 'Unexpected error',
    }));
    expect(rootGuard?.confidence).toBe('guided');
    expect(rootGuard?.suggestedPatch).toBeUndefined();

    const nonConcreteCases: Array<Partial<ValidationIssue>> = [
      {
        code: 'structural-cardinality-max',
        path: 'Patient.extension:prohibitedSlice',
        message: 'Slice prohibitedSlice allows at most 0 instances',
        details: { max: 0, actual: 1 },
      },
      {
        code: 'profile-prohibited-element',
        path: 'Patient.extension:prohibitedSlice',
        message: 'Prohibited extension slice',
      },
      {
        code: 'profile-slice-fixed-value-mismatch',
        path: 'Observation.category:vitalSigns.coding.code',
        message: 'Slice fixed value mismatch',
        details: { expectedValue: 'vital-signs' },
      },
      {
        code: 'structural-unknown-element',
        path: 'Observation.value[x]',
        message: 'Polymorphic choice path is not a concrete JSON property',
      },
      {
        code: 'profile-fixed-value-mismatch',
        path: "Patient.identifier.where(system='http://example.org').value",
        message: 'FHIRPath filter expression is not a concrete JSON pointer',
        details: { expectedValue: 'fixed' },
      },
    ];
    for (const nonConcrete of nonConcreteCases) {
      const hint = generateRemediationHintForIssue(makeIssue(nonConcrete));
      expect(hint?.confidence, `${nonConcrete.path} must degrade to guided`).toBe('guided');
      expect(hint?.suggestedPatch).toBeUndefined();
    }
  });

  it('fixes Bundle.entry[i].fullUrl deterministically when unambiguous and stays guided otherwise', () => {
    const restfulBundle = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [{
        fullUrl: 'https://fhir.example.org/r4/Patient/wrong-id',
        resource: { resourceType: 'Patient', id: 'pat-42' },
      }],
    };
    const restfulHint = generateRemediationHintForIssue(makeIssue({
      code: 'bundle-entry-fullurl-id-mismatch',
      path: 'Bundle.entry[0].fullUrl',
      message: 'Bundle fullUrl does not match resource id',
    }), restfulBundle);
    expect(restfulHint).toMatchObject({
      confidence: 'deterministic',
      action: 'replace-value',
      suggestedPatch: {
        op: 'replace',
        path: '/entry/0/fullUrl',
        value: 'https://fhir.example.org/r4/Patient/pat-42',
      },
    });

    const uuidBundle = {
      resourceType: 'Bundle',
      type: 'document',
      entry: [{
        resource: { resourceType: 'Patient', id: '550E8400-E29B-41D4-A716-446655440000' },
      }],
    };
    const uuidHint = generateRemediationHintForIssue(makeIssue({
      code: 'reference-bundle-fullurl-mismatch',
      path: 'Bundle.entry[0].fullUrl',
      message: 'Entry[0] (Patient) must have a fullUrl in a document Bundle',
    }), uuidBundle);
    expect(uuidHint).toMatchObject({
      confidence: 'deterministic',
      action: 'add-fixed-value',
      suggestedPatch: {
        op: 'add',
        path: '/entry/0/fullUrl',
        value: 'urn:uuid:550e8400-e29b-41d4-a716-446655440000',
      },
    });

    const noIdBundle = {
      resourceType: 'Bundle',
      type: 'document',
      entry: [{ resource: { resourceType: 'Patient' } }],
    };
    const noIdHint = generateRemediationHintForIssue(makeIssue({
      code: 'reference-bundle-fullurl-mismatch',
      path: 'Bundle.entry[0].fullUrl',
      message: 'Entry[0] must have a fullUrl',
    }), noIdBundle);
    expect(noIdHint?.confidence).toBe('guided');
    expect(noIdHint?.suggestedPatch).toBeUndefined();
  });

  it('normalizes uniquely mappable UCUM unit casing and keeps ambiguous units guided', () => {
    const mgDl = generateRemediationHintForIssue(makeIssue({
      aspect: 'terminology',
      code: 'terminology-code-invalid',
      path: 'Observation.valueQuantity.code',
      message: "Invalid UCUM code 'MG/DL' at Observation.valueQuantity.code",
      details: { system: 'http://unitsofmeasure.org', code: 'MG/DL' },
    }), {
      resourceType: 'Observation',
      valueQuantity: { value: 98, system: 'http://unitsofmeasure.org', code: 'MG/DL' },
    });
    expect(mgDl).toMatchObject({
      confidence: 'deterministic',
      action: 'fix-ucum-unit',
      jsonPointer: '/valueQuantity/code',
      suggestedPatch: { op: 'replace', path: '/valueQuantity/code', value: 'mg/dL' },
    });

    const mmHg = generateRemediationHintForIssue(makeIssue({
      aspect: 'terminology',
      code: 'terminology-ucum-invalid',
      path: 'Observation.valueQuantity',
      message: "Invalid UCUM code 'mmHg'",
      details: { system: 'http://unitsofmeasure.org', code: 'mmHg' },
    }), {
      resourceType: 'Observation',
      valueQuantity: { value: 120, system: 'http://unitsofmeasure.org', code: 'mmHg' },
    });
    expect(mmHg?.confidence).toBe('deterministic');
    expect(mmHg?.suggestedPatch).toEqual({
      op: 'replace',
      path: '/valueQuantity/code',
      value: 'mm[Hg]',
    });

    for (const ambiguousUnit of ['BPM', 'tablets', 'S', 'K', 'FOOBAR', 'MIU/L', 'ML']) {
      const hint = generateRemediationHintForIssue(makeIssue({
        aspect: 'terminology',
        code: 'terminology-ucum-invalid',
        path: 'Observation.valueQuantity.code',
        message: `Invalid UCUM code '${ambiguousUnit}'`,
        details: { system: 'http://unitsofmeasure.org', code: ambiguousUnit },
      }));
      expect(hint?.confidence, `UCUM '${ambiguousUnit}' must stay guided`).toBe('guided');
      expect(hint?.action).toBe('fix-ucum-unit');
      expect(hint?.suggestedPatch).toBeUndefined();
    }

    const validMilliIu = generateRemediationHintForIssue(makeIssue({
      aspect: 'terminology',
      code: 'terminology-ucum-invalid',
      path: 'Observation.valueQuantity.code',
      message: "Invalid UCUM code 'mIU/L'",
      details: { system: 'http://unitsofmeasure.org', code: 'mIU/L' },
    }));
    expect(validMilliIu?.confidence).toBe('deterministic');
    expect(validMilliIu?.suggestedPatch).toEqual({
      op: 'replace',
      path: '/valueQuantity/code',
      value: 'm[IU]/L',
    });
  });
});

describe('CRITICAL INVARIANT — ZERO clinical value fabrication', () => {
  it('NEVER emits deterministic patches for missing required clinical fields', () => {
    const missingCases: Array<Partial<ValidationIssue>> = [
      { code: 'structural-required-element-missing', path: 'Patient.name', message: 'Required element name is missing' },
      { code: 'STRUCTURE_MISSING_REQUIRED', path: 'Patient.birthDate', message: 'Required element birthDate is missing' },
      { code: 'structural-required-element-missing', path: 'Observation.status', message: 'Required element status is missing' },
      { code: 'structural-required-element-missing', path: 'Condition.code', message: 'Required element code is missing' },
      { code: 'structural-cardinality-min', path: 'MedicationRequest.dosageInstruction', message: 'Minimum cardinality 1 not met' },
      { code: 'profile-slice-min-cardinality', path: 'Patient.identifier:kvnr', message: 'Slice kvnr min cardinality 1 not met' },
      { code: 'profile-mustsupport-missing', path: 'Patient.identifier', message: 'MustSupport element missing' },
    ];

    for (const scenario of missingCases) {
      const hint = generateRemediationHintForIssue(makeIssue(scenario));
      expect(hint?.confidence).toBe('guided');
      expect(hint?.action).toBe('populate-required');
      expect(hint?.suggestedPatch).toBeUndefined();
      expect(typeof hint?.details?.expectedConstraint).toBe('string');
    }
  });

  it('NEVER auto-corrects invalid clinical identifier check digits', () => {
    const checkDigitIssues: Array<Partial<ValidationIssue>> = [
      {
        code: 'identifier-check-digit-invalid',
        path: 'Patient.identifier[0].value',
        message: 'GKV KVNR check digit is invalid',
        details: { identifierKind: 'de-kvnr', reason: 'kvnr-check-digit' },
      },
      {
        code: 'terminology-pzn-check-digit-invalid',
        path: 'Medication.code.coding[0].code',
        message: 'PZN check digit is invalid',
        details: { reason: 'pzn-check-digit' },
      },
      {
        code: 'identifier-check-digit-invalid',
        path: 'Practitioner.identifier[0].value',
        message: 'US NPI Luhn check digit failed',
        details: { identifierKind: 'us-npi', reason: 'npi-check-digit' },
      },
      {
        code: 'identifier-check-digit-invalid',
        path: 'Patient.identifier[0].value',
        message: 'CH AHV-13 EAN-13 check digit failed',
        details: { identifierKind: 'ch-ahv13', reason: 'ahv-check-digit' },
      },
    ];

    for (const scenario of checkDigitIssues) {
      const hint = generateRemediationHintForIssue(makeIssue(scenario));
      expect(hint?.confidence).toBe('guided');
      expect(hint?.action).toBe('fix-check-digit');
      expect(hint?.suggestedPatch).toBeUndefined();
      expect(hint?.details?.expectedConstraint).toBeTruthy();
    }
  });

  it('NEVER guesses replacement clinical codes for unknown terminology codes', () => {
    const unknownCodeIssues: Array<Partial<ValidationIssue>> = [
      {
        aspect: 'terminology',
        code: 'terminology-binding-required',
        path: 'Condition.code.coding[0]',
        message: "Code 'INVALID-999' from system 'http://snomed.info/sct' is not in value set 'http://hl7.org/fhir/ValueSet/condition-code'",
        details: {
          system: 'http://snomed.info/sct',
          code: 'INVALID-999',
          valueSet: 'http://hl7.org/fhir/ValueSet/condition-code',
        },
      },
      {
        aspect: 'terminology',
        code: 'TERMINOLOGY_UNKNOWN_CODE',
        path: 'Observation.code.coding[0].code',
        message: "Unknown LOINC code '99999-9'",
        details: { system: 'http://loinc.org', code: '99999-9' },
      },
    ];

    for (const scenario of unknownCodeIssues) {
      const hint = generateRemediationHintForIssue(makeIssue(scenario));
      expect(hint?.confidence).toBe('guided');
      expect(hint?.action).toBe('review-binding');
      expect(hint?.suggestedPatch).toBeUndefined();
    }
  });
});

describe('generateRemediationHints — summary aggregation', () => {
  it('aggregates deterministic and guided counts accurately and ignores suppressed issues', () => {
    const resource = {
      resourceType: 'Observation',
      status: 'final',
      extraGarbage: true,
      code: { coding: [{ system: 'http://loinc.org/', code: '8867-4', display: 'Wrong' }] },
      valueQuantity: { value: 95, system: 'http://unitsofmeasure.org', code: 'MG/DL' },
    };

    const issues: ValidationIssue[] = [
      makeIssue({ code: 'structural-unknown-element', path: 'Observation.extraGarbage', message: 'Unknown element' }),
      makeIssue({
        aspect: 'terminology',
        code: 'terminology-code-invalid',
        path: 'Observation.code.coding[0].system',
        message: "Trailing slash in 'http://loinc.org/'",
        details: { system: 'http://loinc.org/' },
      }),
      makeIssue({
        aspect: 'terminology',
        code: 'terminology-display-mismatch',
        path: 'Observation.code.coding[0].display',
        message: "Wrong Display Name 'Wrong'",
        details: { expectedDisplay: 'Heart rate' },
      }),
      makeIssue({
        aspect: 'terminology',
        code: 'terminology-ucum-invalid',
        path: 'Observation.valueQuantity.code',
        message: "Invalid UCUM code 'MG/DL'",
        details: { system: 'http://unitsofmeasure.org', code: 'MG/DL' },
      }),
      makeIssue({
        code: 'structural-required-element-missing',
        path: 'Observation.subject',
        message: 'Required element subject is missing',
      }),
      makeIssue({
        code: 'identifier-check-digit-invalid',
        path: 'Observation.identifier[0].value',
        message: 'Invalid check digit',
        details: { reason: 'kvnr-check-digit' },
      }),
      makeIssue({
        code: 'structural-unknown-element',
        path: 'Observation.suppressedField',
        message: 'Suppressed by advisor rule',
        disposition: 'suppressed',
      }),
    ];

    const summary = generateRemediationHints(issues, { resource });
    expect(summary.totalHints).toBe(6);
    expect(summary.deterministicCount).toBe(4);
    expect(summary.guidedCount).toBe(2);
    expect(summary.hints).toHaveLength(6);

    const patches = summary.hints
      .filter((h): h is RemediationHint & { suggestedPatch: NonNullable<RemediationHint['suggestedPatch']> } =>
        h.confidence === 'deterministic')
      .map(h => h.suggestedPatch);
    expect(patches).toEqual([
      { op: 'remove', path: '/extraGarbage' },
      { op: 'replace', path: '/code/coding/0/system', value: 'http://loinc.org' },
      { op: 'replace', path: '/code/coding/0/display', value: 'Heart rate' },
      { op: 'replace', path: '/valueQuantity/code', value: 'mg/dL' },
    ]);

    const guided = summary.hints.filter(h => h.confidence === 'guided');
    expect(guided.every(h => h.suggestedPatch === undefined)).toBe(true);
    expect(guided.map(h => h.action)).toEqual(['populate-required', 'fix-check-digit']);
  });
});
