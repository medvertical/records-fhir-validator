import type { ValidationIssue, ValidationIssueLocation } from '@records-fhir/validation-types';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { ValidationDeltaReport } from './core/upgrade-delta-engine.js';
import type { PublicFhirVersion } from './index.js';
import {
  generateRemediationHints,
  type RemediationHint,
  type RemediationSummary,
} from './remediation/fix-hint-engine.js';
import type { ComplianceStatus } from './validators/complies-with-slicing.js';
import type { MustSupportReadinessSummary, MustSupportSeverity } from './validators/must-support-validator.js';
import type { ActorObligationSummary, ObligationSeverity } from './validators/obligation-instance-validator.js';
import {
  DEFAULT_TERMINOLOGY_AUDIT_MAX_ENTRIES,
  summarizeTerminologyAuditLog,
  type TerminologyAuditEntry,
  type TerminologyAuditLogSnapshot,
} from './validators/terminology-audit-log.js';

export type FailOn = 'error' | 'warning' | 'none';
export type OutputFormat = 'text' | 'json' | 'sarif' | 'operation-outcome' | 'junit';

export interface ResolvedCliPackage {
  id: string;
  version: string;
  pin: string;
  manifestSha256?: string;
}

export interface CliOptions {
  paths: string[];
  stdin?: boolean;
  profileUrl?: string;
  profileFiles?: string[];
  txServer?: string;
  txHeaders?: Record<string, string>;
  packageCache?: string;
  igs?: Record<string, string>;
  lockfile?: string;
  writeLockfile?: string;
  validatorVersion?: string;
  resolvedPackages?: ResolvedCliPackage[];
  advisor?: string;
  pack?: string;
  validationDate?: string;
  actor?: string;
  actorSeverity?: ObligationSeverity;
  mustSupport?: boolean;
  mustSupportSeverity?: MustSupportSeverity;
  crossResource?: boolean;
  atDate?: string;
  compareBaseline?: string;
  compareIg?: string;
  toIg?: string;
  includeFixHints?: boolean;
  logicalModel?: string;
  logicalModelCanonical?: string;
  logicalModelFile?: string;
  logicalModelRootName?: string;
  txLog?: string;
  includeTxLog?: boolean;
  offline?: boolean;
  /**
   * Enforce HL7 IG-Publisher publication checks such as rejecting `example.org`
   * URLs (`structural-example-url`). Defaults to `false` in CLI runs so FHIR
   * spec / SUSHI / developer fixtures using `example.org` pass out of the box.
   */
  forPublication?: boolean;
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
  remediationHints?: RemediationSummary;
}

export interface CliMustSupportSummary {
  enabled: true;
  severity: MustSupportSeverity;
  profilesEvaluated: number;
  totalElements: number;
  populatedCount: number;
  missingCount: number;
  choiceGroupsSatisfied: number;
  coveragePct: number;
  profiles: MustSupportReadinessSummary[];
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
  actorObligations?: ActorObligationSummary;
  txLog?: TerminologyAuditLogSnapshot;
  mustSupport?: CliMustSupportSummary;
  remediationHints?: RemediationSummary;
  cutoverDate?: string;
  deltaReport?: ValidationDeltaReport;
}

export interface SingleFileOutcome {
  results: FileResult[];
  errors: number;
  warnings: number;
  issues: number;
  actorObligations?: ActorObligationSummary;
  txLog?: TerminologyAuditLogSnapshot;
  mustSupportSummaries?: MustSupportReadinessSummary[];
}

export function mergeMustSupportSummaries(
  summaries: readonly MustSupportReadinessSummary[],
  severity: MustSupportSeverity = 'info',
  results?: readonly FileResult[],
): CliMustSupportSummary {
  if (summaries.length > 0) {
    let totalElements = 0;
    let populatedCount = 0;
    let missingCount = 0;
    let choiceGroupsSatisfied = 0;
    for (const summary of summaries) {
      totalElements += summary.totalElements;
      populatedCount += summary.populatedCount;
      missingCount += summary.missingCount;
      choiceGroupsSatisfied += summary.choiceGroupsSatisfied;
    }
    const coveragePct = totalElements > 0
      ? Math.round((populatedCount / totalElements) * 1000) / 10
      : 100;
    return {
      enabled: true,
      severity,
      profilesEvaluated: summaries.length,
      totalElements,
      populatedCount,
      missingCount,
      choiceGroupsSatisfied,
      coveragePct,
      profiles: [...summaries],
    };
  }
  let missingCount = 0;
  for (const fileResult of results ?? []) {
    for (const issue of fileResult.issues) {
      if (issue.code === 'profile-must-support-missing' || issue.code === 'profile-mustsupport-missing') {
        missingCount++;
      }
    }
  }
  return {
    enabled: true,
    severity,
    profilesEvaluated: 0,
    totalElements: missingCount,
    populatedCount: 0,
    missingCount,
    choiceGroupsSatisfied: 0,
    coveragePct: missingCount > 0 ? 0 : 100,
    profiles: [],
  };
}

export function mergeRemediationSummaries(results: readonly FileResult[]): RemediationSummary {
  const hints: RemediationHint[] = [];
  let deterministicCount = 0;
  let guidedCount = 0;
  for (const fileResult of results) {
    const fileSummary = fileResult.remediationHints
      ?? generateRemediationHints(fileResult.issues as unknown as ValidationIssue[]);
    deterministicCount += fileSummary.deterministicCount;
    guidedCount += fileSummary.guidedCount;
    hints.push(...fileSummary.hints);
  }
  return {
    totalHints: hints.length,
    deterministicCount,
    guidedCount,
    hints,
  };
}

export function mergeActorObligationSummaries(
  actor: string,
  summaries: readonly ActorObligationSummary[],
  results?: readonly FileResult[],
): ActorObligationSummary {
  if (summaries.length > 0) {
    let evaluated = 0;
    let satisfied = 0;
    let missing = 0;
    let prohibited = 0;
    for (const summary of summaries) {
      evaluated += summary.evaluated;
      satisfied += summary.satisfied;
      missing += summary.missing;
      prohibited += summary.prohibited;
    }
    return { actor, evaluated, satisfied, missing, prohibited };
  }
  let missing = 0;
  let prohibited = 0;
  for (const fileResult of results ?? []) {
    for (const issue of fileResult.issues) {
      if (issue.code === 'profile-obligation-missing') missing++;
      else if (issue.code === 'profile-obligation-prohibited') prohibited++;
    }
  }
  return { actor, evaluated: missing + prohibited, satisfied: 0, missing, prohibited };
}

export function mergeTerminologyAuditSnapshots(
  snapshots: readonly TerminologyAuditLogSnapshot[],
  maxEntries = DEFAULT_TERMINOLOGY_AUDIT_MAX_ENTRIES,
): TerminologyAuditLogSnapshot {
  const entries: TerminologyAuditEntry[] = [];
  let droppedCount = 0;
  let truncated = false;
  for (const snapshot of snapshots) {
    if (snapshot.truncated) truncated = true;
    droppedCount += snapshot.droppedCount;
    for (const entry of snapshot.entries) {
      if (entries.length >= maxEntries) {
        truncated = true;
        droppedCount++;
        continue;
      }
      entries.push(Object.freeze({ ...entry, seq: entries.length + 1 }));
    }
  }
  return Object.freeze({
    entries: Object.freeze(entries),
    summary: summarizeTerminologyAuditLog(entries),
    maxEntries,
    truncated,
    droppedCount,
  });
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
  const actorSummaries: ActorObligationSummary[] = [];
  const txSnapshots: TerminologyAuditLogSnapshot[] = [];
  const mustSupportSummaries: MustSupportReadinessSummary[] = [];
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
    if (outcome.actorObligations) actorSummaries.push(outcome.actorObligations);
    if (outcome.txLog) txSnapshots.push(outcome.txLog);
    if (outcome.mustSupportSummaries?.length) mustSupportSummaries.push(...outcome.mustSupportSummaries);
  }

  return {
    results,
    summary: {
      files: results.length,
      errors: totalErrors,
      warnings: totalWarnings,
      issues: totalIssues,
    },
    ...(options.actor ? { actorObligations: mergeActorObligationSummaries(options.actor, actorSummaries, results) } : {}),
    ...(options.txLog || options.includeTxLog ? { txLog: mergeTerminologyAuditSnapshots(txSnapshots) } : {}),
    ...(options.mustSupport ? {
      mustSupport: mergeMustSupportSummaries(mustSupportSummaries, options.mustSupportSeverity ?? 'info', results),
    } : {}),
    ...(options.includeFixHints ? { remediationHints: mergeRemediationSummaries(results) } : {}),
    ...(options.atDate ? { cutoverDate: options.atDate } : {}),
  };
}
