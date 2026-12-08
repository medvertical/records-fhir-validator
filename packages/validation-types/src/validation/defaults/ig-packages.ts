// Neutral FHIR Core infrastructure package pins (R4/R4B/R5/R6, terminology, extensions).
// Curated regional/program presets (MII, EHDS) live in the Records platform (`shared/validation/program-presets.ts`).

export interface FhirPackagePin {
  id: string;
  version: string;
}

export const FHIR_CORE_PACKAGE_VERSIONS = {
  'hl7.fhir.r4.core': '4.0.1',
  'hl7.fhir.r4b.core': '4.3.0',
  'hl7.fhir.r5.core': '5.0.0',
  'hl7.fhir.r6.core': '6.0.0-ballot4',
} as const;

export const FHIR_CORE_PACKAGE_SET: FhirPackagePin[] = Object.entries(
  FHIR_CORE_PACKAGE_VERSIONS,
).map(([id, version]) => ({ id, version }));

export const FHIR_CORE_TERMINOLOGY_PACKAGE_VERSIONS = {
  'hl7.terminology.r4': '7.1.0',
  'hl7.terminology.r5': '7.1.0',
} as const;

export const FHIR_CORE_TERMINOLOGY_PACKAGE_SET: FhirPackagePin[] = Object.entries(
  FHIR_CORE_TERMINOLOGY_PACKAGE_VERSIONS,
).map(([id, version]) => ({ id, version }));

export const FHIR_CORE_EXTENSION_PACKAGE_VERSIONS = {
  'hl7.fhir.uv.extensions.r4': '5.3.0',
  'hl7.fhir.uv.extensions.r5': '5.3.0',
} as const;

export const FHIR_CORE_EXTENSION_PACKAGE_SET: FhirPackagePin[] = Object.entries(
  FHIR_CORE_EXTENSION_PACKAGE_VERSIONS,
).map(([id, version]) => ({ id, version }));
