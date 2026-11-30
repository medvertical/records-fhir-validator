import { ISO_3166_1_ALPHA2, ISO_3166_1_ALPHA3 } from './iso3166-country-codes.js';
import type { CodeSystemConcept } from './valueset-types.js';

const V2_0203 = 'http://terminology.hl7.org/CodeSystem/v2-0203';
const V2_0136 = 'http://terminology.hl7.org/CodeSystem/v2-0136';
const V2_0532 = 'http://terminology.hl7.org/CodeSystem/v2-0532';
const V2_0136_SHARED_CODES = new Set(['Y', 'N']);

/**
 * v2 table 0203 defines national person identifiers as a pattern, NN plus an
 * ISO 3166 country code (NNFIN in Finnish Base), rather than enumerating them;
 * the reference validator accepts every such code.
 */
export function specialV2Concept(system: string, code: string): CodeSystemConcept | undefined {
  if (system !== V2_0203 || !code.startsWith('NN') || code.length <= 3) return undefined;
  const country = code.slice(2);
  return ISO_3166_1_ALPHA3.has(country) || ISO_3166_1_ALPHA2.has(country) ? { code } : undefined;
}

/**
 * FHIR R4 core publishes HL7 v2 Table 0136 ('Y', 'N') under `CodeSystem/v2-0136`
 * (OID `2.16.840.1.113883.18.347`), while HL7 THO consolidates the same OID into
 * `CodeSystem/v2-0532` and defines `ValueSet/v2-0136` (`2.0.0`/`3.0.0`) over
 * `v2-0532` restricted to `{Y, N}`. Bridge only `'Y'` and `'N'` in R4 (or when
 * the release is unspecified) so valid R4 `v2-0136` codings satisfy THO
 * `ValueSet/v2-0136` without admitting `v2-0532`-only or invalid codes.
 */
export function v2YesNoAlternateSystem(
  system: string | undefined,
  code: string,
  fhirMajorOrVersion?: string,
): string | undefined {
  if (!system || !V2_0136_SHARED_CODES.has(code)) return undefined;
  if (fhirMajorOrVersion && fhirMajorOrVersion !== '4' && fhirMajorOrVersion !== 'R4') return undefined;
  const base = system.split('|')[0];
  if (base === V2_0532) return V2_0136;
  if (base === V2_0136) return V2_0532;
  return undefined;
}

export function isV2YesNoSystemEquivalent(
  leftSystem: string | undefined,
  rightSystem: string | undefined,
  code: string,
  fhirMajorOrVersion?: string,
): boolean {
  if (!leftSystem || !rightSystem) return false;
  const alternate = v2YesNoAlternateSystem(leftSystem, code, fhirMajorOrVersion);
  return alternate !== undefined && alternate === rightSystem.split('|')[0];
}
