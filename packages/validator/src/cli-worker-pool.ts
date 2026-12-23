import type { ValidationIssueLocation } from '@records-fhir/validation-types';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { PublicFhirVersion } from './index.js';
import type { ComplianceStatus } from './validators/complies-with-slicing.js';

export type FailOn = 'error' | 'warning' | 'none';
export type OutputFormat = 'text' | 'json' | 'sarif' | 'operation-outcome';

export interface CliOptions {
  paths: string[];
  stdin?: boolean;
  profileUrl?: string;
  txServer?: string;
  packageCache?: string;
  igs?: Record<string, string>;
  lockfile?: string;
  advisor?: string;
  pack?: string;
  validationDate?: string;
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
  sourceLocation?: ValidationIssueLocation;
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

interface WorkerEntrySpec {
  url: URL;
  execArgv?: string[];
}

function resolveWorkerEntrySpec(): WorkerEntrySpec {
  const compiledUrl = new URL('./cli-worker.js', import.meta.url);
  if (existsSync(compiledUrl)) {
    return { url: compiledUrl };
  }

  const sourceUrl = new URL('./cli-worker.ts', import.meta.url);
  if (existsSync(sourceUrl)) {
    const req = createRequire(import.meta.url);
    const tsxLoader = pathToFileURL(req.resolve('tsx')).href;
    return {
      url: sourceUrl,
      execArgv: ['--import', tsxLoader],
    };
  }

  return { url: compiledUrl };
}

export async function runValidationInWorkerPool(
  files: string[],
  options: CliOptions,
  workerCount: number,
): Promise<CliRunResult> {
  const poolSize = Math.max(1, Math.min(workerCount, files.length));
  const spec = resolveWorkerEntrySpec();
  const workerOptions: CliOptions = { ...options, workers: 1 };
  const slotOutcomes = new Array<SingleFileOutcome | undefined>(files.length);
  const workers: Worker[] = [];

  try {
    await new Promise<void>((resolvePool, rejectPool) => {
      let nextFileIndex = 0;
      let completedFiles = 0;
      let settled = false;

      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        if (error) rejectPool(error);
        else resolvePool();
      };

      for (let i = 0; i < poolSize; i++) {
        let worker: Worker;
        try {
          worker = new Worker(spec.url, {
            workerData: { options: workerOptions },
            ...(spec.execArgv ? { execArgv: spec.execArgv } : {}),
          });
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
          return;
        }

        workers.push(worker);
        let shuttingDown = false;

        const dispatchNext = (): void => {
          if (settled) return;
          if (nextFileIndex < files.length) {
            const index = nextFileIndex++;
            const request: CliWorkerRequest = { type: 'validate', index, file: files[index] };
            worker.postMessage(request);
          } else if (!shuttingDown) {
            shuttingDown = true;
            const request: CliWorkerRequest = { type: 'shutdown' };
            worker.postMessage(request);
          }
        };

        worker.on('message', (message: CliWorkerResponse) => {
          if (settled) return;
          if (message.type === 'fatal') {
            finish(new Error(`Validation worker failed: ${message.error}`));
            return;
          }
          slotOutcomes[message.index] = message.outcome;
          completedFiles++;
          if (completedFiles === files.length) {
            finish();
            return;
          }
          dispatchNext();
        });

        worker.on('error', (err: Error) => {
          if (!shuttingDown) {
            finish(err);
          }
        });

        worker.on('exit', (code: number) => {
          if (!shuttingDown && completedFiles < files.length) {
            finish(new Error(`Validation worker exited unexpectedly with code ${code}`));
          }
        });

        dispatchNext();
      }
    });
  } finally {
    await Promise.allSettled(workers.map(worker => worker.terminate()));
  }

  const results: FileResult[] = [];
  let totalErrors = 0;
  let totalWarnings = 0;
  let totalIssues = 0;

  for (let index = 0; index < files.length; index++) {
    const outcome = slotOutcomes[index];
    if (!outcome) {
      throw new Error(`Missing validation result for file at index ${index}`);
    }
    results.push(...outcome.results);
    totalErrors += outcome.errors;
    totalWarnings += outcome.warnings;
    totalIssues += outcome.issues;
  }

  return {
    results,
    summary: {
      files: results.length,
      errors: totalErrors,
      warnings: totalWarnings,
      issues: totalIssues,
    },
  };
}
