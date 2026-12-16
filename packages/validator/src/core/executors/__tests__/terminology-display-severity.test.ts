import { describe, expect, it } from 'vitest';
import { buildCodeSystemResultIssues } from '../terminology-code-system-result-issues.js';

describe('buildCodeSystemResultIssues display severity preservation', () => {
  const coding = {
    system: 'http://www.nlm.nih.gov/research/umls/rxnorm',
    code: '197361',
    display: 'Amlodipine 5 MG Oral Tablet',
  };

  it('preserves severity information for informational TX display notices instead of promoting to error', () => {
    const issues = buildCodeSystemResultIssues(
      { ...coding, display: 'Amlodipin 5 mg Tablette' },
      {
        valid: true,
        display: 'amlodipine 5 MG Oral Tablet',
        issues: [{
          severity: 'information',
          code: 'invalid-display',
          message: 'NO_VALID_DISPLAY_FOUND_NONE_FOR_LANG_OK',
        }],
      },
      'Medication.code.coding',
      0,
      true,
    );

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      code: 'terminology-display-mismatch',
      severity: 'information',
      path: 'Medication.code.coding[0].display',
    });
  });

  it('preserves warning and error severities and prefers higher severity when multiple display issues exist', () => {
    const warningIssues = buildCodeSystemResultIssues(
      coding,
      {
        valid: true,
        issues: [
          { severity: 'information', code: 'invalid-display', message: 'Info display notice' },
          { severity: 'warning', code: 'invalid-display', message: 'Warning display notice' },
        ],
      },
      'Medication.code.coding',
      0,
      true,
    );
    expect(warningIssues).toHaveLength(1);
    expect(warningIssues[0]).toMatchObject({
      code: 'terminology-display-mismatch',
      severity: 'warning',
      message: 'Warning display notice',
    });

    const errorIssues = buildCodeSystemResultIssues(
      coding,
      {
        valid: false,
        reason: 'display-mismatch',
        issues: [
          { severity: 'information', code: 'invalid-display', message: 'Info display notice' },
          { severity: 'error', code: 'invalid-display', message: 'Wrong Display Name' },
        ],
      },
      'Medication.code.coding',
      0,
      true,
    );
    expect(errorIssues).toHaveLength(1);
    expect(errorIssues[0]).toMatchObject({
      code: 'terminology-display-mismatch',
      severity: 'error',
      message: 'Wrong Display Name',
    });
  });

  it('deduplicates repeated choices in Valid displays messages', () => {
    const issues = buildCodeSystemResultIssues(
      { system: 'http://snomed.info/sct', code: '394814009', display: 'General practice' },
      {
        valid: false,
        reason: 'display-mismatch',
        issues: [{
          severity: 'error',
          code: 'invalid-display',
          message: "Invalid display 'General practice' for 'http://snomed.info/sct#394814009'. Valid displays: 'General practice (specialty)' (en), 'General practice (specialty) (qualifier value)' (en), 'General practice (specialty)' (en)",
        }],
      },
      'Appointment.specialty[0].coding',
      0,
      true,
    );

    expect(issues).toHaveLength(1);
    expect(issues[0]?.message).toBe(
      "Invalid display 'General practice' for 'http://snomed.info/sct#394814009'. Valid displays: 'General practice (specialty)' (en), 'General practice (specialty) (qualifier value)' (en)",
    );
  });
});
