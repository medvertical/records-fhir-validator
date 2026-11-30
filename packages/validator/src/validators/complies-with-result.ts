const CLAIM_EXTENSION = 'http://hl7.org/fhir/StructureDefinition/structuredefinition-compliesWithProfile';

export type ComplianceStatus = 'pass' | 'fail' | 'unknown' | 'unresolved';

export interface ComplianceReason {
  code: string;
  status: 'fail' | 'unknown' | 'unresolved' | 'information';
  path: string;
  message: string;
}

export function extractCompliesWithClaims(sd: unknown): string[] {
  if (!isRecord(sd) || sd.resourceType !== 'StructureDefinition' || !Array.isArray(sd.extension)) return [];
  return [...new Set(sd.extension.flatMap((ext: unknown) => isRecord(ext) && ext.url === CLAIM_EXTENSION
    && typeof ext.valueCanonical === 'string' && ext.valueCanonical ? [ext.valueCanonical] : []))];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
