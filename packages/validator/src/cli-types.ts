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
  workers?: number;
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

export interface CliRunResult {
  summary: CliSummary;
  results: FileResult[];
}

export interface SingleFileOutcome {
  results: FileResult[];
  errors: number;
  warnings: number;
  issues: number;
}

export type CliWorkerRequest =
  | { type: 'validate'; index: number; file: string }
  | { type: 'shutdown' };

export type CliWorkerResponse =
  | { type: 'result'; index: number; outcome: SingleFileOutcome }
  | { type: 'fatal'; error: string };
