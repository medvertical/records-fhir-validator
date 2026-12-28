import type { AdvisorRule, AdvisorRuleSet } from '../advisor-rules.js';

/**
 * Built-in MII KDS 2026 Advisor Rule preset.
 *
 * Pure TypeScript mirror of the MII Kerndatensatz post-validation guidance
 * rules: never suppresses conformance errors outright, only adds targeted
 * guidance messages or demotes known legacy DE-source data-quality findings
 * for MII KDS / NUM-CODEX / ISiK profiles.
 */
export const MII_KDS_ADVISOR_PRESET: AdvisorRuleSet = {
  version: '1.0',
  rules: [
    {
      id: 'mii-kds-numcodex-secondary-coding-hint',
      action: 'override-message',
      match: {
        code: 'terminology-binding-required',
        profile: 'https://www.netzwerk-universitaetsmedizin.de/fhir/',
      },
      transform: {
        message: 'NUM-CODEX requires a secondary coding alongside the primary clinical code. Add the NUM-CODEX-specific Coding to CodeableConcept.coding before publishing.',
      },
      reason: 'MII NUM-CODEX KDS — secondary coding pattern',
      enabled: true,
    },
    {
      id: 'mii-kds-patientennummer-assigner-missing',
      action: 'override-severity',
      match: {
        code: [
          'profile-slice-min-cardinality',
          'profile-extension-min-cardinality',
        ],
        path: 'Patient.identifier',
        profile: 'https://www.medizininformatik-initiative.de/fhir/core/modul-person/',
      },
      transform: {
        severity: 'information',
      },
      reason: 'MII KDS Person — Patientennummer assigner often missing in legacy DE-source data',
      enabled: true,
    },
    {
      id: 'mii-kds-patientennummer-assigner-mustsupport',
      action: 'override-severity',
      match: {
        code: 'profile-mustsupport-missing',
        path: 'Patient.identifier.assigner',
        profile: 'https://www.medizininformatik-initiative.de/fhir/core/modul-person/',
      },
      transform: {
        severity: 'information',
      },
      reason: 'MII KDS Person — Patient.identifier.assigner MustSupport often unpopulated in legacy DE-source data',
      enabled: true,
    },
    {
      id: 'mii-kds-isik-patientennummer-slice-missing',
      action: 'override-severity',
      match: {
        code: 'profile-slice-min-cardinality',
        path: 'Patient.identifier',
        ruleId: 'slice-min-Patientennummer',
        profile: 'https://gematik.de/fhir/isik/StructureDefinition/ISiKPatient',
      },
      transform: {
        severity: 'information',
      },
      reason: 'MII KDS Person / ISiKPatient — Patientennummer slice often absent in pseudonymized or legacy DE-source data',
      enabled: true,
    },
    {
      id: 'mii-kds-patientennummer-system-typo',
      action: 'override-message',
      match: {
        code: 'profile-fixed-value-mismatch',
        path: 'Patient.identifier',
        profile: 'https://www.medizininformatik-initiative.de/fhir/core/modul-person/',
      },
      transform: {
        message: 'Patient.identifier.system must be a fhir.de SID (e.g. http://fhir.de/sid/gkv/kvid-10 for GKV). Check spelling and trailing slashes; a common error is using fhir.de/StructureDefinition/... or a custom URL.',
      },
      reason: 'MII KDS Person — Patientennummer system URL typo guidance',
      enabled: true,
    },
    {
      id: 'mii-kds-fall-identifier-slice-missing',
      action: 'override-severity',
      match: {
        code: [
          'profile-slice-min-cardinality',
          'profile-slice-fixed-value-missing',
        ],
        path: 'Encounter.identifier',
        profile: 'https://www.medizininformatik-initiative.de/fhir/core/modul-fall/',
      },
      transform: {
        severity: 'warning',
      },
      reason: 'MII KDS Fall — identifier slice (Aufnahme/Besuch/Abrechnungsfall) often partial in real data',
      enabled: true,
    },
    {
      id: 'mii-kds-fall-identifier-mustsupport-hint',
      action: 'override-message',
      match: {
        code: 'profile-mustsupport-missing',
        path: 'Encounter.identifier',
        profile: 'https://www.medizininformatik-initiative.de/fhir/core/modul-fall/',
      },
      transform: {
        message: 'MII KDS Fall defines Encounter.identifier slices (Aufnahmenummer, Besuchsnummer, Abrechnungsfall). Populate the applicable identifier slice(s) when available in the source system.',
      },
      reason: 'MII KDS Fall — Encounter.identifier MustSupport guidance (Aufnahme/Besuch/Abrechnungsfall)',
      enabled: true,
    },
    {
      id: 'mii-kds-fall-servicetype-slicing-hint',
      action: 'override-message',
      match: {
        code: [
          'profile-slice-pattern-mismatch',
          'slicing-violation',
          'profile-mustsupport-missing',
        ],
        path: 'Encounter.serviceType',
        profile: 'https://www.medizininformatik-initiative.de/fhir/core/modul-fall/',
      },
      transform: {
        message: 'Encounter.serviceType is MustSupport with stricter slicing in MII KDS Fall than in the base FHIR Encounter. Confirm the Coding system matches the MII Fachabteilungsschluessel CodeSystem and the discriminator fixed values are present.',
      },
      reason: 'MII KDS Fall — serviceType slicing and MustSupport guidance',
      enabled: true,
    },
    {
      id: 'mii-kds-medication-prefer-reference',
      action: 'override-message',
      match: {
        code: [
          'terminology-binding-required',
          'profile-extension-min-cardinality',
          'profile-mustsupport-missing',
          'terminology-binding-unverified',
          'terminology-codesystem-unverified',
        ],
        path: 'medicationCodeableConcept',
        profile: 'https://www.medizininformatik-initiative.de/fhir/core/modul-medikation/',
      },
      transform: {
        message: 'MII KDS Medikation prefers medicationReference to a contained Medication resource over inline medicationCodeableConcept. See KDS Modul Medikation §3.2 for the recommended shape.',
      },
      reason: 'MII KDS Medikation — medicationReference preferred shape',
      enabled: true,
    },
  ],
};

export const BUILT_IN_ADVISOR_PRESET_NAMES = ['@mii-kds'] as const;

function cloneAdvisorRule(rule: AdvisorRule): AdvisorRule {
  return {
    ...rule,
    match: {
      ...rule.match,
      ...(Array.isArray(rule.match.code) ? { code: [...rule.match.code] } : {}),
    },
    ...(rule.transform ? { transform: { ...rule.transform } } : {}),
  };
}

/**
 * Resolve a built-in advisor preset specifier such as `@mii-kds`.
 * Returns a defensive copy so callers can customize rules without mutating the shared preset.
 */
export function resolveBuiltInAdvisorPreset(spec: string): AdvisorRuleSet | null {
  const normalized = spec.trim().toLowerCase();
  if (normalized === '@mii-kds') {
    return {
      version: MII_KDS_ADVISOR_PRESET.version,
      rules: MII_KDS_ADVISOR_PRESET.rules.map(cloneAdvisorRule),
    };
  }
  return null;
}
