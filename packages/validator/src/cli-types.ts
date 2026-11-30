import type { PublicFhirVersion } from './index.js';
import type { ComplianceStatus } from './validators/complies-with-result.js';

export type FailOn = 'error' | 'warning' | 'none';
export type OutputFormat = 'text' | 'json';

export interface CliOptions {
  paths: string[];
  profileUrl?: string;
  txServer?: string;
  packageCache?: string;
  igs?: Record<string, string>;
  offline?: boolean;
  persistTerminologyIndex?: boolean;
  fhirVersion: PublicFhirVersion;
  failOn: FailOn;
  format: OutputFormat;
  output?: string;
  summaryOnly: boolean;
  include: string[];
  exclude: string[];
}

export interface CliValidationIssue {
  severity?: unknown;
  path?: unknown;
  message?: unknown;
  code?: unknown;
  details?: unknown;
  claimedCanonical?: string;
}

export interface FileResult {
  file: string;
  resourceType?: string;
  profileUrl?: string;
  error?: string;
  issues: CliValidationIssue[];
  profileCompliance?: Array<{ claimedCanonical: string; status: ComplianceStatus }>;
}

export interface CliSummary {
  files: number;
  errors: number;
  warnings: number;
  issues: number;
}
