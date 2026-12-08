import { describe, expect, it, vi } from 'vitest';
import { appendMandatedProfileValidationResults } from '../multi-aspect-mandated-profile.js';
import type { AspectResult, MultiAspectValidateResult } from '../multi-aspect-types.js';

const systolicObservation = {
  resourceType: 'Observation',
  status: 'final',
  meta: { profile: ['http://hl7.org/fhir/StructureDefinition/vitalsigns'] },
  code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] },
  valueQuantity: { value: 133, unit: 'mm[Hg]', system: 'http://unitsofmeasure.org', code: 'mm[Hg]' },
};

function aspect(issues: AspectResult['issues']): AspectResult {
  return { aspect: 'structural', issues, validationTime: 0, isValid: issues.length === 0 };
}

describe('mandated profile validation', () => {
  it('preserves governed warnings and suppressed evidence without reapplying policy', async () => {
    const warning = { severity: 'warning' as const, rawSeverity: 'error' as const,
      code: 'structural-cardinality-min', path: 'Observation.component', message: 'Missing components',
      aspect: 'structural' as const };
    const suppressed = { ...warning, path: 'Observation.category', disposition: 'suppressed' as const };
    const collected: AspectResult[] = [{ ...aspect([]), evidenceIssues: [] }];
    const containing = { resourceType: 'Patient' };
    const validate = vi.fn(async () => ({ isValid: true, aspects: [{
      ...aspect([warning]), isValid: true, evidenceIssues: [warning, suppressed],
    }] }));

    await appendMandatedProfileValidationResults(systolicObservation, 'urn:declared', 'R4', 0,
      validate, collected, undefined, undefined, containing);

    expect(collected[0].issues).toMatchObject([{ severity: 'warning', rawSeverity: 'error' }]);
    expect(collected[0].evidenceIssues).toMatchObject([warning, suppressed]);
    expect(collected[0].isValid).toBe(true);
    expect(validate).toHaveBeenCalledWith(systolicObservation,
      'http://hl7.org/fhir/StructureDefinition/bp', 'R4', 0, undefined, true, containing, true);
  });

  it('keeps an audit-only finding when the mandated result was suppressed', async () => {
    const suppressed = { severity: 'error' as const, rawSeverity: 'error' as const,
      code: 'structural-cardinality-min', path: 'Observation.component', message: 'Missing components',
      aspect: 'structural' as const, disposition: 'suppressed' as const };
    const collected: AspectResult[] = [];
    await appendMandatedProfileValidationResults(systolicObservation, 'urn:declared', 'R4', 0,
      async () => ({ isValid: true, aspects: [{ ...aspect([]), evidenceIssues: [suppressed] }] }),
      collected, undefined, undefined);
    expect(collected[0].issues).toEqual([]);
    expect(collected[0].evidenceIssues).toMatchObject([suppressed]);
    expect(collected[0].isValid).toBe(true);
  });

  it('does not turn a failed mandated-profile evaluation into successful validation', async () => {
    const failure = new Error('validator unavailable');
    await expect(appendMandatedProfileValidationResults(systolicObservation, 'urn:declared', 'R4', 0,
      async () => { throw failure; }, [], undefined, undefined)).rejects.toBe(failure);
  });

  it('validates a vital-sign Observation against the profile its code mandates', async () => {
    const seen: string[] = [];
    const collected: AspectResult[] = [aspect([])];
    await appendMandatedProfileValidationResults(
      systolicObservation,
      'http://hl7.org/fhir/StructureDefinition/vitalsigns',
      'R4',
      0,
      async (_resource, profileUrl) => {
        seen.push(profileUrl);
        return {
          isValid: false,
          aspects: [aspect([{
            severity: 'error', code: 'structural-cardinality-min', path: 'Observation.component',
            message: 'Element Observation.component has too few values: expected at least 2, found 0',
            aspect: 'structural',
          } as never])],
        } as MultiAspectValidateResult;
      },
      collected,
      undefined,
      undefined,
    );
    expect(seen).toEqual(['http://hl7.org/fhir/StructureDefinition/bp']);
    expect(collected[0].issues.map(issue => issue.code)).toEqual(['structural-cardinality-min']);
    expect(collected[0].isValid).toBe(false);
  });

  it('does not run a second pass when the applied profile is the mandated one', async () => {
    const seen: string[] = [];
    await appendMandatedProfileValidationResults(
      systolicObservation,
      'http://hl7.org/fhir/StructureDefinition/bp|4.0.1',
      'R4',
      0,
      async (_resource, profileUrl) => {
        seen.push(profileUrl);
        return { isValid: true, aspects: [] } as MultiAspectValidateResult;
      },
      [],
      undefined,
      undefined,
    );
    expect(seen).toEqual([]);
  });

  it('keeps a finding the declared pass already made out of the merge', async () => {
    const duplicate = {
      severity: 'error', code: 'terminology-code-invalid', path: 'Observation.valueQuantity.code',
      message: "Invalid UCUM code 'x'", aspect: 'terminology',
    } as never;
    const collected: AspectResult[] = [aspect([duplicate])];
    await appendMandatedProfileValidationResults(
      systolicObservation,
      'http://hl7.org/fhir/StructureDefinition/vitalsigns',
      'R4',
      0,
      async () => ({ isValid: false, aspects: [aspect([duplicate])] }) as MultiAspectValidateResult,
      collected,
      undefined,
      undefined,
    );
    expect(collected[0].issues).toHaveLength(1);
  });

  // Finland's kanta-document-metadata-profile imposes the agent roles of
  // kanta-document-other-metadata-profile on the Provenance declaring it.
  it('validates a resource against the profiles its applied profile imposes', async () => {
    const FI = 'https://hl7.fi/fhir/finnish-base-profiles/StructureDefinition/';
    const provenance = { resourceType: 'Provenance', agent: [{ who: { display: 'Pirkanmaa' } }] };
    const applied = { extension: [
      { url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-imposeProfile', valueCanonical: `${FI}kanta-document-other-metadata-profile` },
      { url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-imposeProfile', valueCanonical: `${FI}kanta-document-metadata-profile` },
    ] };
    const seen: string[] = [];
    const collected: AspectResult[] = [aspect([])];

    await appendMandatedProfileValidationResults(provenance, `${FI}kanta-document-metadata-profile`, 'R4', 0,
      async (_resource, profileUrl) => {
        seen.push(profileUrl);
        return { isValid: false, aspects: [aspect([{
          severity: 'error', code: 'structural-cardinality-min', path: 'Provenance.agent[0].role',
          message: 'Element Provenance.agent[0].role has too few values: expected at least 1, found 0', aspect: 'structural',
        } as never])] } as MultiAspectValidateResult;
      },
      collected, undefined, undefined, undefined, applied);

    expect(seen).toEqual([`${FI}kanta-document-other-metadata-profile`]);
    expect(collected[0].issues).toMatchObject([{ path: 'Provenance.agent[0].role', profile: `${FI}kanta-document-other-metadata-profile` }]);
  });

  it('merges mandated terminology binding warnings when primary pass used base Observation, not a specialized profile', async () => {
    const heartRateObs = {
      resourceType: 'Observation',
      status: 'final',
      meta: { profile: ['http://hl7.org/fhir/uv/phd/StructureDefinition/PhdNumericObservation'] },
      code: { coding: [{ system: 'http://loinc.org', code: '8867-4' }] },
    };
    const bindingWarning = {
      severity: 'warning',
      code: 'terminology-binding-extensible',
      path: 'Observation.component[0].code',
      message: 'Code not in Vital Signs value set',
      aspect: 'terminology',
    } as never;
    const validateOne = async () => ({
      isValid: true,
      aspects: [{ aspect: 'terminology', issues: [bindingWarning], validationTime: 1, isValid: true }],
    }) as MultiAspectValidateResult;

    const fromBase: AspectResult[] = [];
    await appendMandatedProfileValidationResults(
      heartRateObs,
      'http://hl7.org/fhir/uv/phd/StructureDefinition/PhdNumericObservation',
      'R4',
      0,
      validateOne,
      fromBase,
      undefined,
      undefined,
      undefined,
      { url: 'http://hl7.org/fhir/StructureDefinition/Observation' },
    );
    expect(fromBase).toHaveLength(1);
    expect(fromBase[0].issues).toMatchObject([{
      code: 'terminology-binding-extensible',
      profile: 'http://hl7.org/fhir/StructureDefinition/heartrate',
    }]);

    const fromResolvedPhd: AspectResult[] = [];
    await appendMandatedProfileValidationResults(
      heartRateObs,
      'http://hl7.org/fhir/uv/phd/StructureDefinition/PhdNumericObservation',
      'R4',
      0,
      validateOne,
      fromResolvedPhd,
      undefined,
      undefined,
      undefined,
      { url: 'http://hl7.org/fhir/uv/phd/StructureDefinition/PhdNumericObservation', version: '2.0.0' },
    );
    expect(fromResolvedPhd).toEqual([]);
  });
});
