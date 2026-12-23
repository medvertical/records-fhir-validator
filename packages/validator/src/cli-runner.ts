import { readFileSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { prepareCliExecutionContext, resolveCliExecutionContext, resolveRunnerValidator, shouldIncludeFile, walkFhirInput } from './cli-args.js';
import { streamFhirNdjsonFile, validateResourceRecord, type CliRecordExecutionContext, type CliValidateRequest, type FhirResourceLike } from './cli-config-loaders.js';
import { runValidationInWorkerPool, type CliOptions, type CliRunResult, type FileResult, type SingleFileOutcome } from './cli-worker-pool.js';
import { buildJsonSourceMap } from './core/json-source-map.js';
import type { recordsValidator } from './index.js';
import type { FhirInputDiagnostic } from './input/fhir-xml-schema-cursor.js';
import { parseFhirXml } from './input/index.js';
import { checkStructureLimits, parseJsonWithNumberSources, type IssueSourceMap } from './input/issue-source-location.js';
import { withBatchProfileMetadataCache } from './validation-dependency-snapshot.js';
import { probeAndApplyServerCapabilities } from './validators/terminology-server-capabilities-probe.js';

export type { CliRunResult } from './cli-worker-pool.js';
export { prepareCliExecutionContext, resolveCliExecutionContext };

const MAX_CLI_INPUT_BYTES = 20 * 1024 * 1024;

function isFhirResource(value: unknown): value is FhirResourceLike {
  return typeof value === 'object'
    && value !== null
    && typeof (value as { resourceType?: unknown }).resourceType === 'string';
}

export function findInputFiles(options: Pick<CliOptions, 'paths' | 'include' | 'exclude' | 'output'>): string[] {
  let files = Array.from(new Set(options.paths.flatMap((path) => Array.from(walkFhirInput(path))))).sort();
  if (files.length === 0) {
    throw new Error('No FHIR JSON, XML, or NDJSON files found.');
  }

  files = files.filter((file) => shouldIncludeFile(file, options));
  if (options.output) {
    const outputPath = resolve(options.output);
    files = files.filter((file) => resolve(file) !== outputPath);
  }
  if (files.length === 0) {
    throw new Error('No FHIR input files matched the include/exclude filters.');
  }

  return files;
}

export async function runValidationFromContent(
  source: string,
  label: string,
  options: CliOptions,
  validateRequest?: CliValidateRequest,
): Promise<CliRunResult> {
  const executionContext = await prepareCliExecutionContext(options);
  const resolveValidator = resolveRunnerValidator(options, validateRequest, executionContext, createDefaultCliValidateRequest);
  return withBatchProfileMetadataCache(async () => {
    const trimmed = source.replace(/^\uFEFF/, '').trimStart();
    const inferredExt = trimmed.startsWith('<') ? '.xml' : '.json';
    const inputDiagnostics: FhirInputDiagnostic[] = [];
    let parsed: { resources: FhirResourceLike[]; sourceMap?: IssueSourceMap };
    try {
      parsed = parseNonNdjsonResources(
        `${label}${inferredExt}`,
        source,
        options.fhirVersion,
        inputDiagnostics,
      );
    } catch (err) {
      const failed = parseErrorOutcome(label, err);
      return {
        results: failed.results,
        summary: { files: failed.results.length, errors: failed.errors, warnings: failed.warnings, issues: failed.issues },
      };
    }

    const results: FileResult[] = [];
    let totalErrors = 0;
    let totalWarnings = 0;
    let totalIssues = 0;
    for (let i = 0; i < parsed.resources.length; i++) {
      const resource = parsed.resources[i];
      const resultFile = parsed.resources.length === 1 ? label : `${label}#${i + 1}`;
      const validated = await validateResourceRecord(
        resource,
        resultFile,
        options,
        resolveValidator,
        inputDiagnostics,
        parsed.sourceMap,
        0,
        executionContext,
      );
      results.push(validated.result);
      totalErrors += validated.errors;
      totalWarnings += validated.warnings;
      totalIssues += validated.issues;
    }
    return {
      results,
      summary: { files: results.length, errors: totalErrors, warnings: totalWarnings, issues: totalIssues },
    };
  });
}

export async function runValidation(
  files: string[],
  options: CliOptions,
  validateRequest?: CliValidateRequest,
): Promise<CliRunResult> {
  const workerCount = options.workers ?? 1;
  if (!validateRequest && workerCount > 1 && files.length > 1) {
    return runValidationInWorkerPool(files, options, Math.min(workerCount, files.length));
  }
  const executionContext = await prepareCliExecutionContext(options);
  const resolveValidator = resolveRunnerValidator(options, validateRequest, executionContext, createDefaultCliValidateRequest);
  return withBatchProfileMetadataCache(() => runValidationFiles(files, options, resolveValidator, executionContext));
}

export function createDefaultCliValidateRequest(options: CliOptions): CliValidateRequest {
  let validatorPromise: Promise<typeof recordsValidator> | undefined;
  const loadValidator = () => (validatorPromise ??= import('./index.js').then(async module => {
    const validator = module.recordsValidator;
    if (options.txServer || options.offline) {
      const probedServer = options.txServer && !options.offline
        ? await probeAndApplyServerCapabilities({ id: 'cli-tx-server', url: options.txServer, enabled: true, fhirVersions: [] })
        : undefined;
      await validator.configureTerminologyResolution({
        strategy: options.offline ? 'local-only' : 'local-first',
        serverUrl: options.txServer,
        ...(probedServer ? { servers: [probedServer] } : {}),
        reportUnverifiedBindings: true,
        strictUnverifiedRequiredBindings: true,
      });
    }
    return validator;
  }));
  const runtime = options.igs || options.offline || options.packageCache
    ? {
      key: JSON.stringify([options.packageCache, options.igs, options.offline]),
      config: {
        packageCachePath: options.packageCache,
        ...(options.packageCache ? { bundledProfilesPath: null, terminologyPackageDirectories: [options.packageCache] } : {}),
        ...(options.offline ? { autoDownload: false } : {}),
        packageVersionPins: options.igs,
        preloadPackageInventory: false,
      },
    }
    : undefined;
  return async request => {
    // Help, invalid options and malformed input do not need the engine's dependency graph.
    const validator = await loadValidator();
    return runtime ? validator.validateRequest(request, runtime) : validator.validateRequest(request);
  };
}

async function runValidationFiles(
  files: string[],
  options: CliOptions,
  validateRequest: CliValidateRequest,
  executionContext?: CliRecordExecutionContext,
): Promise<CliRunResult> {
  const results: FileResult[] = [];
  let totalErrors = 0;
  let totalWarnings = 0;
  let totalIssues = 0;

  for (const file of files) {
    const outcome = await validateSingleFile(file, options, validateRequest, executionContext);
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

export async function validateSingleFile(
  file: string,
  options: CliOptions,
  validateRequest: CliValidateRequest,
  executionContext?: CliRecordExecutionContext,
): Promise<SingleFileOutcome> {
  if (extname(file).toLowerCase() === '.ndjson') {
    return validateStreamingNdjsonFile(file, options, validateRequest, executionContext);
  }

  const inputDiagnostics: FhirInputDiagnostic[] = [];
  let parsed: { resources: FhirResourceLike[]; sourceMap?: IssueSourceMap };
  try {
    const fileStats = statSync(file);
    if (fileStats.size > MAX_CLI_INPUT_BYTES) {
      throw new Error(`FHIR input exceeded ${MAX_CLI_INPUT_BYTES} byte limit`);
    }
    parsed = parseNonNdjsonResources(
      file,
      readFileSync(file, 'utf8'),
      options.fhirVersion,
      inputDiagnostics,
    );
  } catch (err) {
    return parseErrorOutcome(file, err);
  }

  const { resources, sourceMap } = parsed;
  const results: FileResult[] = [];
  let totalErrors = 0;
  let totalWarnings = 0;
  let totalIssues = 0;

  for (let resourceIndex = 0; resourceIndex < resources.length; resourceIndex++) {
    const resource = resources[resourceIndex];
    const resultFile = resources.length === 1 ? file : `${file}#${resourceIndex + 1}`;
    const validated = await validateResourceRecord(
      resource,
      resultFile,
      options,
      validateRequest,
      inputDiagnostics,
      sourceMap,
      0,
      executionContext,
    );
    results.push(validated.result);
    totalErrors += validated.errors;
    totalWarnings += validated.warnings;
    totalIssues += validated.issues;
  }

  return { results, errors: totalErrors, warnings: totalWarnings, issues: totalIssues };
}

async function validateStreamingNdjsonFile(
  file: string,
  options: CliOptions,
  validateRequest: CliValidateRequest,
  executionContext?: CliRecordExecutionContext,
): Promise<SingleFileOutcome> {
  const results: FileResult[] = [];
  let totalErrors = 0;
  let totalWarnings = 0;
  let totalIssues = 0;

  try {
    for await (const { resource, recordIndex, lineNumber, rawLine } of streamFhirNdjsonFile(file)) {
      if (recordIndex === 1 && results.length === 1) {
        results[0].file = `${file}#1`;
      }
      const resultFile = recordIndex === 0 ? file : `${file}#${recordIndex + 1}`;
      const lineSourceMap = buildJsonSourceMap(rawLine);
      const validated = await validateResourceRecord(
        resource,
        resultFile,
        options,
        validateRequest,
        [],
        lineSourceMap,
        lineNumber - 1,
        executionContext,
      );
      results.push(validated.result);
      totalErrors += validated.errors;
      totalWarnings += validated.warnings;
      totalIssues += validated.issues;
    }
  } catch (err) {
    return parseErrorOutcome(file, err);
  }

  return { results, errors: totalErrors, warnings: totalWarnings, issues: totalIssues };
}

function parseErrorOutcome(file: string, err: unknown): SingleFileOutcome {
  return {
    results: [{
      file,
      error: `Could not parse FHIR input: ${err instanceof Error ? err.message : String(err)}`,
      issues: [],
    }],
    errors: 1,
    warnings: 0,
    issues: 0,
  };
}

function parseNonNdjsonResources(
  file: string,
  source: string,
  fhirVersion?: string,
  diagnostics?: FhirInputDiagnostic[],
): { resources: FhirResourceLike[]; sourceMap?: IssueSourceMap } {
  const extension = extname(file).toLowerCase();
  if (extension === '.xml') {
    // The release decides primitive types and cardinality, so parsing without
    // it normalises R4B/R5/R6 documents into the R4 shape and every later
    // finding is drawn from the wrong definitions.
    const parsed = parseFhirXml(source, {}, { fhirVersion });
    // Serialisation defects disappear in the object the validator sees, so the
    // adapter's findings have to be carried forward here.
    if (parsed.diagnostics?.length && diagnostics) diagnostics.push(...parsed.diagnostics);
    return { resources: requireFhirResources(parsed.resources, 'XML'), sourceMap: parsed.sourceMap };
  }
  if (Buffer.byteLength(source, 'utf8') > MAX_CLI_INPUT_BYTES) {
    throw new Error(`FHIR input exceeded ${MAX_CLI_INPUT_BYTES} byte limit`);
  }
  const normalizedSource = source.replace(/^\uFEFF/, '');
  let parsed: unknown;
  try {
    parsed = parseJsonWithNumberSources(normalizedSource);
  } catch {
    // V8 SyntaxError messages quote raw clinical JSON slices; never surface them.
    throw new Error('Invalid JSON syntax in FHIR input');
  }
  if (!isFhirResource(parsed)) {
    throw new Error('FHIR JSON input must contain an object with resourceType');
  }
  checkStructureLimits(parsed, {});
  return { resources: [parsed], sourceMap: buildJsonSourceMap(normalizedSource) };
}

function requireFhirResources(
  resources: Array<Record<string, unknown>>,
  format: string,
): FhirResourceLike[] {
  const valid: FhirResourceLike[] = [];
  for (const resource of resources) {
    if (!isFhirResource(resource)) {
      throw new Error(`FHIR ${format} input contains a record without resourceType`);
    }
    valid.push(resource);
  }
  return valid;
}
