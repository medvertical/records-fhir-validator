import { afterEach, describe, expect, it } from 'vitest';
import { getProfileSource, setProfileSource } from '../../persistence/profile-source.js';
import { ValueSetValidator } from '../valueset-validator.js';
import type { CodeSystem, ValueSet } from '../valueset-types.js';

const V2_0136_VS = 'http://terminology.hl7.org/ValueSet/v2-0136';
const V2_0136_CS = 'http://terminology.hl7.org/CodeSystem/v2-0136';
const V2_0532_CS = 'http://terminology.hl7.org/CodeSystem/v2-0532';
const YES_NO_DONT_KNOW_VS = 'http://hl7.org/fhir/ValueSet/yesnodontknow';

/** Exact HL7 THO ValueSet/v2-0136 v3.0.0 compose (hl7.terminology.r4#7.1.0–7.4.0). */
const thoValueSetV20136: ValueSet = {
  resourceType: 'ValueSet',
  url: V2_0136_VS,
  version: '3.0.0',
  status: 'active',
  compose: {
    include: [
      {
        system: V2_0532_CS,
        concept: [{ code: 'Y' }, { code: 'N' }],
      },
    ],
  },
};

/** Exact HL7 FHIR R4 core CodeSystem/v2-0136 v2.9 (hl7.fhir.r4.core#4.0.1). */
const r4CodeSystemV20136: CodeSystem = {
  resourceType: 'CodeSystem',
  url: V2_0136_CS,
  version: '2.9',
  status: 'active',
  content: 'complete',
  concept: [
    {
      code: 'N',
      display: 'No',
      designation: [{ language: 'de', value: 'Nein' }],
    },
    {
      code: 'Y',
      display: 'Yes',
      designation: [{ language: 'de', value: 'Ja' }],
    },
  ],
};

/** Exact HL7 THO CodeSystem/v2-0532 v3.0.0 (subset relevant for tests). */
const thoCodeSystemV20532: CodeSystem = {
  resourceType: 'CodeSystem',
  url: V2_0532_CS,
  version: '3.0.0',
  status: 'active',
  caseSensitive: true,
  content: 'complete',
  concept: [
    { code: 'Y', display: 'Yes' },
    { code: 'N', display: 'No' },
    { code: 'NI', display: 'No Information' },
  ],
};

/** Exact HL7 FHIR R4 core ValueSet/yesnodontknow v4.0.1. */
const r4YesNoDontKnowVs: ValueSet = {
  resourceType: 'ValueSet',
  url: YES_NO_DONT_KNOW_VS,
  version: '4.0.1',
  status: 'draft',
  compose: {
    include: [
      { valueSet: [V2_0136_VS] },
      {
        system: 'http://terminology.hl7.org/CodeSystem/data-absent-reason',
        concept: [{ code: 'asked-unknown', display: "Don't know" }],
      },
    ],
  },
};

const originalProfileSource = getProfileSource();

function createLocalValidator() {
  const validator = new ValueSetValidator(undefined, undefined, []);
  validator.setResolutionConfig({
    strategy: 'local-only',
    servers: [],
    serverDelegation: { validateCodes: false, expandValueSets: false },
  });
  return validator;
}

function installHostTerminology(resources: Array<ValueSet | CodeSystem>) {
  setProfileSource({
    packageDirectories: [],
    findCanonicalResource: async (canonical, resourceType, requestedVersion) => {
      const matches = resources.filter(
        resource => resource.resourceType === resourceType && resource.url === canonical,
      );
      if (requestedVersion) {
        return matches.find(resource => resource.version === requestedVersion) ?? null;
      }
      return matches[0] ?? null;
    },
  });
}

afterEach(() => {
  setProfileSource(originalProfileSource);
});

describe('ValueSet/v2-0136 (THO 3.0.0) with R4 CodeSystem/v2-0136 (2.9)', () => {
  it('accepts Y and N from CodeSystem/v2-0136 against THO ValueSet/v2-0136 (3.0.0) in R4', async () => {
    installHostTerminology([thoValueSetV20136, r4CodeSystemV20136, thoCodeSystemV20532]);
    const validator = createLocalValidator();
    const binding = { strength: 'required' as const, valueSet: V2_0136_VS };

    await validator.withSourceContext({ organizationId: 4, serverId: 521, fhirVersion: 'R4' }, async () => {
      const yesIssues = await validator.validateBinding(
        { coding: [{ system: V2_0136_CS, code: 'Y', display: 'Yes' }] },
        binding,
        'Observation.valueCodeableConcept',
        { fhirVersion: 'R4' },
      );
      const noIssues = await validator.validateBinding(
        { coding: [{ system: V2_0136_CS, code: 'N', display: 'No' }] },
        binding,
        'Observation.valueCodeableConcept',
        { fhirVersion: 'R4' },
      );
      const v20532Issues = await validator.validateBinding(
        { coding: [{ system: V2_0532_CS, code: 'Y', display: 'Yes' }] },
        binding,
        'Observation.valueCodeableConcept',
        { fhirVersion: 'R4' },
      );

      expect(yesIssues).toEqual([]);
      expect(noIssues).toEqual([]);
      expect(v20532Issues).toEqual([]);
    });
  });

  it('also accepts versioned Coding (CodeSystem/v2-0136 version 2.9) against THO ValueSet/v2-0136', async () => {
    installHostTerminology([thoValueSetV20136, r4CodeSystemV20136, thoCodeSystemV20532]);
    const validator = createLocalValidator();
    const binding = { strength: 'required' as const, valueSet: V2_0136_VS };

    await validator.withSourceContext({ organizationId: 4, serverId: 521, fhirVersion: 'R4' }, async () => {
      const validVersioned = await validator.validateBinding(
        { coding: [{ system: V2_0136_CS, version: '2.9', code: 'Y' }] },
        binding,
        'Observation.valueCodeableConcept',
        { fhirVersion: 'R4' },
      );
      const invalidVersioned = await validator.validateBinding(
        { coding: [{ system: V2_0136_CS, version: '2.9', code: 'X' }] },
        binding,
        'Observation.valueCodeableConcept',
        { fhirVersion: 'R4' },
      );

      expect(validVersioned).toEqual([]);
      expect(invalidVersioned.map(issue => issue.code)).toContain('terminology-binding-required');
    });
  });

  it('still rejects invalid codes, v2-0532-only codes (NI), and unrelated systems', async () => {
    installHostTerminology([thoValueSetV20136, r4CodeSystemV20136, thoCodeSystemV20532]);
    const validator = createLocalValidator();
    const binding = { strength: 'required' as const, valueSet: V2_0136_VS };

    await validator.withSourceContext({ organizationId: 4, serverId: 521, fhirVersion: 'R4' }, async () => {
      const invalidCode = await validator.validateBinding(
        { coding: [{ system: V2_0136_CS, code: 'X' }] },
        binding,
        'Observation.valueCodeableConcept',
        { fhirVersion: 'R4' },
      );
      const niInV20136 = await validator.validateBinding(
        { coding: [{ system: V2_0136_CS, code: 'NI' }] },
        binding,
        'Observation.valueCodeableConcept',
        { fhirVersion: 'R4' },
      );
      const niInV20532 = await validator.validateBinding(
        { coding: [{ system: V2_0532_CS, code: 'NI' }] },
        binding,
        'Observation.valueCodeableConcept',
        { fhirVersion: 'R4' },
      );
      const wrongSystem = await validator.validateBinding(
        { coding: [{ system: 'http://example.org/other', code: 'Y' }] },
        binding,
        'Observation.valueCodeableConcept',
        { fhirVersion: 'R4' },
      );
      const standaloneNiInV20136 = await validator.validateCodeInLocalCodeSystemOnly(
        'NI',
        V2_0136_CS,
        undefined,
        'R4',
      );

      expect(invalidCode.map(issue => issue.code)).toContain('terminology-binding-required');
      expect(niInV20136.map(issue => issue.code)).toContain('terminology-binding-required');
      expect(niInV20532.map(issue => issue.code)).toContain('terminology-binding-required');
      expect(wrongSystem.map(issue => issue.code)).toContain('terminology-binding-required');
      expect(standaloneNiInV20136).toMatchObject({ valid: false, reason: 'code-unknown' });
    });
  });

  it('propagates R4 v2-0136 Y/N compatibility through ValueSets that include ValueSet/v2-0136', async () => {
    installHostTerminology([thoValueSetV20136, r4YesNoDontKnowVs, r4CodeSystemV20136, thoCodeSystemV20532]);
    const validator = createLocalValidator();
    const binding = { strength: 'required' as const, valueSet: YES_NO_DONT_KNOW_VS };

    await validator.withSourceContext({ organizationId: 4, serverId: 521, fhirVersion: 'R4' }, async () => {
      const issues = await validator.validateBinding(
        { coding: [{ system: V2_0136_CS, code: 'N' }] },
        binding,
        'Observation.valueCodeableConcept',
        { fhirVersion: 'R4' },
      );
      expect(issues).toEqual([]);
    });
  });
});
