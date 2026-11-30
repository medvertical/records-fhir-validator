import { describe, expect, it } from 'vitest';
import {
  clearProfileCanonicalSuggestionCache,
  suggestProfilesForUnresolvedCanonical,
} from '../profile-canonical-suggestions';
import { createProfileFallbackIssue } from '../profile-loader-utils';

const namespace = 'http://hl7.eu/fhir/eps/StructureDefinition/';

describe('unresolved profile reference guidance', () => {
  it('offers the published case without treating it as the declared canonical', () => {
    const requested = `${namespace}medicationStatement-eu-eps`;
    const published = `${namespace}MedicationStatement-eu-eps`;
    expect(suggestProfilesForUnresolvedCanonical(requested, [requested, published])).toEqual([published]);
    const issue = createProfileFallbackIssue(requested, 'MedicationStatement', {
      getAvailableProfiles: () => [published],
    });
    expect(issue).toMatchObject({ code: 'profile-not-resolved', profile: requested, details: {
      validationComplete: false, profileApplicationStatus: 'not-applied', suggestedProfiles: [published],
      fixHint: expect.stringContaining(published),
    } });
  });

  it('retains concrete candidate versions when the requested R4 business version is absent', () => {
    const url = 'https://fhir.kbv.de/StructureDefinition/KBV_PR_ERP_Bundle';
    expect(suggestProfilesForUnresolvedCanonical(`${url}|1.4`, [url, `${url}|1.4`, `${url}|1.4.4`]))
      .toEqual([`${url}|1.4.4`]);
  });

  it('keeps suggestions inside the same publisher namespace and bounded', () => {
    const requested = `${namespace}medicationStatement-eu-eps`;
    expect(suggestProfilesForUnresolvedCanonical(requested, [
      'http://another.example/StructureDefinition/MedicationStatement-eu-eps',
      `${namespace}MedicationStatement-eu-eps`, `${namespace}MedicationStatement-eu-eps`,
      `${namespace}medicationRequest-eu-eps`,
    ], 1)).toEqual([`${namespace}MedicationStatement-eu-eps`]);
  });

  it('memoizes suggestions across equivalent fresh arrays, invalidates on catalog updates, and preserves pre-filter parity', () => {
    clearProfileCanonicalSuggestionCache();
    const kbv = 'https://fhir.kbv.de/StructureDefinition/';
    const requested = `${kbv}KBV_PR_ERP_Prescription`;
    const close = `${kbv}KBV_PR_ERP_Prescriptions`;
    const distantLength = `${kbv}KBV_PR_ERP_Medication_Compounding_Ingredient_Very_Long_Name`;
    const unrelated = `${kbv}KBV_CS_SFB_Care_Type`;
    const available = [close, distantLength, unrelated];

    const first = suggestProfilesForUnresolvedCanonical(requested, [...available]);
    expect(first).toEqual([close]);

    // Mutating returned array does not poison memoized cache on subsequent fresh-array calls.
    first.push('mutated');
    expect(suggestProfilesForUnresolvedCanonical(requested, [...available])).toEqual([close]);
    expect(suggestProfilesForUnresolvedCanonical(requested, [...available], 0)).toEqual([]);

    // Adding a closer match invalidates the catalog key immediately.
    const exactCase = `${kbv}kbv_pr_erp_prescription`;
    expect(suggestProfilesForUnresolvedCanonical(requested, [...available, exactCase], 2))
      .toEqual([exactCase, close]);
  });
});
