import type { ValidationIssue, ValidationSeverity } from '@records-fhir/validation-types';
import { readFileSync, statSync } from 'node:fs';
import {
  mergeMustSupportSummaries,
  mergeRemediationSummaries,
  type CliMustSupportSummary,
  type CliOptions,
  type CliValidationIssue,
  type FileResult,
} from './cli-worker-pool.js';
import {
  compareValidationRuns,
  type DeltaFindingInput,
  type ValidationDeltaReport,
  type ValidationRunInput,
  type ValidationRunMeta,
} from './core/upgrade-delta-engine.js';
import { withMustSupportRuntimeSettings } from './core/validator-runtime-settings.js';
import { isSafePackageId, isSafePackageVersion } from './package/package-artifact-policy.js';
import {
  generateRemediationHints,
  type RemediationSummary,
} from './remediation/fix-hint-engine.js';
import type { CompiledDependencyList, CompiledValidationPack } from './validation-pack/compiled-validation-pack-schema.js';
import { resolveCutoverDependencyList } from './validation-pack/cutover-date-router.js';
import { validateCrossResourceConsistency } from './validators/cross-resource-consistency-validator.js';
import { isCalendarDate } from './validators/fhirpath-sandbox.js';
import type { MustSupportReadinessSummary, MustSupportSeverity } from './validators/must-support-validator.js';

export { mergeMustSupportSummaries, mergeRemediationSummaries, type CliMustSupportSummary };

const VALID_MUST_SUPPORT_SEVERITIES = new Set<MustSupportSeverity>(['info', 'warning', 'error']);
const MAX_BASELINE_JSON_BYTES = 32 * 1024 * 1024;

export interface CliReleaseScopedResult<T> {
  value: T;
  mustSupportSummaries?: MustSupportReadinessSummary[];
}

export function parseIgPinSpec(spec: string, flagName: string): { id: string; version: string } {
  const [id, version, extra] = spec.split('#');
  if (!id || !version || extra !== undefined || !isSafePackageId(id) || !isSafePackageVersion(version)) {
    throw new Error(`${flagName} requires a package specifier in <id#version> form`);
  }
  return { id, version };
}

export function parseReleaseCliOption(
  args: string[],
  index: number,
  options: CliOptions,
  readOption: (args: string[], index: number) => [string | undefined, number],
): number | null {
  const arg = args[index];
  if (arg === '--must-support') {
    options.mustSupport = true;
    return index;
  }
  if (arg === '--must-support-severity' || arg.startsWith('--must-support-severity=')) {
    const [rawValue, nextIndex] = readOption(args, index);
    const normalized = rawValue?.trim().toLowerCase() as MustSupportSeverity | undefined;
    if (!normalized || !VALID_MUST_SUPPORT_SEVERITIES.has(normalized)) {
      throw new Error('--must-support-severity must be one of: info, warning, error');
    }
    options.mustSupportSeverity = normalized;
    return nextIndex;
  }
  if (arg === '--cross-resource') {
    options.crossResource = true;
    return index;
  }
  if (arg === '--at-date' || arg.startsWith('--at-date=')) {
    const [rawValue, nextIndex] = readOption(args, index);
    const value = rawValue?.trim();
    if (!value || !isCalendarDate(value)) {
      throw new Error('--at-date requires a valid YYYY-MM-DD calendar date');
    }
    options.atDate = value;
    return nextIndex;
  }
  if (arg === '--compare-baseline' || arg.startsWith('--compare-baseline=')) {
    const [rawValue, nextIndex] = readOption(args, index);
    const value = rawValue?.trim();
    if (!value || value.startsWith('--') || value.includes('\0')) {
      throw new Error('--compare-baseline requires a baseline JSON file path');
    }
    options.compareBaseline = value;
    return nextIndex;
  }
  if (arg === '--compare-ig' || arg.startsWith('--compare-ig=')) {
    const [rawValue, nextIndex] = readOption(args, index);
    const value = rawValue?.trim();
    if (!value) throw new Error('--compare-ig requires a package specifier in <id#version> form');
    parseIgPinSpec(value, '--compare-ig');
    options.compareIg = value;
    return nextIndex;
  }
  if (arg === '--to-ig' || arg.startsWith('--to-ig=')) {
    const [rawValue, nextIndex] = readOption(args, index);
    const value = rawValue?.trim();
    if (!value) throw new Error('--to-ig requires a package specifier in <id#version> form');
    parseIgPinSpec(value, '--to-ig');
    options.toIg = value;
    return nextIndex;
  }
  if (arg === '--include-fix-hints') {
    options.includeFixHints = true;
    return index;
  }
  return null;
}

export function validateReleaseCliOptionCombinations(options: CliOptions): void {
  if (options.mustSupportSeverity && !options.mustSupport) {
    throw new Error('--must-support-severity requires --must-support');
  }
  if (options.atDate && options.validationDate && options.atDate !== options.validationDate) {
    throw new Error('--at-date and --validation-date cannot specify different dates');
  }
  if (Boolean(options.compareIg) !== Boolean(options.toIg)) {
    throw new Error('--compare-ig and --to-ig must be used together');
  }
  if (options.compareBaseline && options.compareIg) {
    throw new Error('--compare-baseline cannot be combined with --compare-ig / --to-ig');
  }
}

/**
 * Run a CLI validation operation inside opt-in ALS scope for `--must-support`.
 * Zero runtime overhead when `--must-support` is not enabled.
 */
export async function runWithCliReleaseScopes<T>(
  options: Pick<CliOptions, 'mustSupport' | 'mustSupportSeverity'>,
  operation: () => Promise<T>,
): Promise<CliReleaseScopedResult<T>> {
  if (!options.mustSupport) {
    return { value: await operation() };
  }
  const captured: MustSupportReadinessSummary[] = [];
  const value = await withMustSupportRuntimeSettings(
    {
      mustSupport: true,
      ...(options.mustSupportSeverity ? { mustSupportSeverity: options.mustSupportSeverity } : {}),
      onMustSupportSummary: summary => {
        captured.push(summary);
      },
    },
    operation,
  );
  return {
    value,
    mustSupportSummaries: captured,
  };
}

export function appendCrossResourceIssues(
  resource: unknown,
  issues: CliValidationIssue[],
  options: Pick<CliOptions, 'crossResource'>,
): CliValidationIssue[] {
  if (!options.crossResource || !resource || typeof resource !== 'object' || Array.isArray(resource)) {
    return issues;
  }
  const resourceType = (resource as { resourceType?: unknown }).resourceType;
  if (resourceType !== 'Bundle' && resourceType !== 'Parameters') {
    return issues;
  }
  const consistency = validateCrossResourceConsistency(resource);
  if (consistency.issues.length === 0) return issues;
  return [
    ...issues,
    ...(consistency.issues as unknown as CliValidationIssue[]),
  ];
}

export function computeFileRemediationHints(
  resource: unknown,
  issues: readonly CliValidationIssue[],
  options: Pick<CliOptions, 'includeFixHints'>,
): RemediationSummary | undefined {
  if (!options.includeFixHints) return undefined;
  const record = resource && typeof resource === 'object' && !Array.isArray(resource)
    ? (resource as Record<string, unknown>)
    : undefined;
  return generateRemediationHints(issues as unknown as ValidationIssue[], record ? { resource: record } : undefined);
}

export function resolveCliPackCutoverCandidates(
  pack: CompiledValidationPack,
  resource: unknown,
  atDate: string,
): { status: 'matched' | 'outside-validity'; dependencyLists: CompiledDependencyList[]; businessDate?: string } {
  const resolution = resolveCutoverDependencyList(pack, resource, { atDate });
  if (resolution.outsideValidityWindow || !resolution.dependencyList) {
    return {
      status: 'outside-validity',
      dependencyLists: [],
      businessDate: resolution.effectiveDate ?? atDate,
    };
  }
  return {
    status: 'matched',
    dependencyLists: [resolution.dependencyList],
    businessDate: resolution.effectiveDate ?? atDate,
  };
}

function normalizeDeltaInputSeverity(raw: unknown): ValidationSeverity {
  if (typeof raw !== 'string') return 'information';
  const lower = raw.trim().toLowerCase();
  if (lower === 'fatal' || lower === 'error' || lower === 'warning' || lower === 'information') {
    return lower;
  }
  if (lower === 'info') return 'info';
  return 'information';
}

export function cliResultsToValidationRunInput(
  results: readonly FileResult[],
  meta?: ValidationRunMeta,
): ValidationRunInput {
  const findings: DeltaFindingInput[] = [];
  for (const fileResult of results) {
    const fileOrResourceId = fileResult.file;
    if (fileResult.error) {
      findings.push({
        fileOrResourceId,
        ...(fileResult.resourceType ? { resourceType: fileResult.resourceType } : {}),
        ...(fileResult.profileUrl ? { profileUrl: fileResult.profileUrl } : {}),
        code: 'fhir-input-error',
        severity: 'error',
        message: fileResult.error,
      });
      continue;
    }
    for (const issue of fileResult.issues) {
      findings.push({
        fileOrResourceId,
        ...(fileResult.resourceType ? { resourceType: fileResult.resourceType } : {}),
        ...(fileResult.profileUrl ? { profileUrl: fileResult.profileUrl } : {}),
        ...(typeof issue.path === 'string' && issue.path.length > 0 ? { path: issue.path } : {}),
        ...(typeof issue.code === 'string' && issue.code.length > 0 ? { code: issue.code } : {}),
        severity: normalizeDeltaInputSeverity(issue.severity),
        ...(typeof issue.message === 'string' && issue.message.length > 0 ? { message: issue.message } : {}),
      });
    }
  }
  return {
    ...(meta ? { meta } : {}),
    findings,
  };
}

function toDeltaFhirVersion(fhirVersion: string | undefined): 'R4' | 'R5' | 'R6' | undefined {
  if (fhirVersion === 'R4' || fhirVersion === 'R5' || fhirVersion === 'R6') return fhirVersion;
  if (fhirVersion === 'R4B') return 'R4';
  return undefined;
}

export function loadCliBaselineRunInput(baselinePath: string): ValidationRunInput {
  let raw: string;
  try {
    const stats = statSync(baselinePath);
    if (!stats.isFile()) {
      throw new Error('baseline path is not a regular file');
    }
    if (stats.size > MAX_BASELINE_JSON_BYTES) {
      throw new Error(`baseline file exceeds ${MAX_BASELINE_JSON_BYTES} byte limit`);
    }
    raw = readFileSync(baselinePath, 'utf8');
  } catch (err) {
    throw new Error(`Could not read --compare-baseline '${baselinePath}': ${err instanceof Error ? err.message : String(err)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error('Invalid JSON syntax in --compare-baseline file');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('--compare-baseline file must be a JSON object');
  }
  const record = parsed as Record<string, unknown>;
  if (Array.isArray(record.results)) {
    const packagePins: Record<string, string> = {};
    if (Array.isArray(record.resolvedPackages)) {
      for (const entry of record.resolvedPackages) {
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          const id = (entry as { id?: unknown }).id;
          const version = (entry as { version?: unknown }).version;
          if (typeof id === 'string' && typeof version === 'string') {
            packagePins[id] = version;
          }
        }
      }
    }
    const meta: ValidationRunMeta = {
      label: baselinePath,
      ...(typeof record.validatorVersion === 'string' ? { rulesetVersion: record.validatorVersion } : {}),
      ...(Object.keys(packagePins).length > 0 ? { packagePins } : {}),
    };
    return cliResultsToValidationRunInput(record.results as FileResult[], meta);
  }
  if (Array.isArray(record.findings)) {
    const meta = record.meta && typeof record.meta === 'object' && !Array.isArray(record.meta)
      ? (record.meta as ValidationRunMeta)
      : { label: baselinePath };
    return {
      meta,
      findings: record.findings as DeltaFindingInput[],
    };
  }
  throw new Error('--compare-baseline JSON must contain a CLI "results" array or "findings" array');
}

export function compareCliRunToBaseline(
  baselineInput: ValidationRunInput,
  results: readonly FileResult[],
  options: Pick<CliOptions, 'fhirVersion' | 'validatorVersion' | 'igs'>,
): ValidationDeltaReport {
  const deltaFhirVersion = toDeltaFhirVersion(options.fhirVersion);
  const candidateMeta: ValidationRunMeta = {
    label: 'current',
    ...(options.validatorVersion ? { rulesetVersion: options.validatorVersion } : {}),
    ...(deltaFhirVersion ? { fhirVersion: deltaFhirVersion } : {}),
    ...(options.igs ? { packagePins: options.igs } : {}),
  };
  const candidateInput = cliResultsToValidationRunInput(results, candidateMeta);
  return compareValidationRuns(baselineInput, candidateInput);
}

export function renderDeltaReportText(deltaReport: ValidationDeltaReport, heading = 'Validation delta'): string {
  const { summary } = deltaReport;
  const sign = summary.netErrorDelta >= 0 ? '+' : '';
  const lines = [
    `${heading}: ${summary.addedCount} added, ${summary.resolvedCount} resolved, `
      + `${summary.severityChangedCount} severity-changed, ${summary.unchangedCount} unchanged `
      + `(errors: ${summary.baselineErrors} -> ${summary.candidateErrors}, delta ${sign}${summary.netErrorDelta}, `
      + `regression=${summary.regressionDetected}, sha256=${deltaReport.reportSha256.slice(0, 12)}).`,
  ];
  for (const item of deltaReport.added) {
    lines.push(`  + [${item.severity.toUpperCase()}] ${item.fileOrResourceId} ${item.path || '<resource>'} ${item.code}: ${item.originalMessage}`);
  }
  for (const item of deltaReport.resolved) {
    lines.push(`  - [${item.severity.toUpperCase()}] ${item.fileOrResourceId} ${item.path || '<resource>'} ${item.code}: ${item.originalMessage}`);
  }
  for (const item of deltaReport.severityChanged) {
    lines.push(`  ~ [${item.fromSeverity.toUpperCase()} -> ${item.toSeverity.toUpperCase()}] ${item.candidate.fileOrResourceId} ${item.candidate.path || '<resource>'} ${item.candidate.code}: ${item.candidate.originalMessage}`);
  }
  return lines.join('\n');
}
