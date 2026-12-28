import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { prepareCliExecutionContext, probeCliTerminologyServer, resolveCliExecutionContext, resolveCliTxRuntimeConfig, resolveRunnerValidator, shouldIncludeFile, walkFhirInput } from './cli-args.js';
import { applyCliProfileFilesToValidator, loadCliProfileFiles, streamFhirNdjsonFile, validateResourceRecord, type CliRecordExecutionContext, type CliValidateRequest, type FhirResourceLike } from './cli-config-loaders.js';
import { applyResolvedLogicalModelOption, runWithCliEhdsScopes } from './cli-ehds-options.js';
import { runWithCliReleaseScopes } from './cli-release-options.js';
import {
  mergeActorObligationSummaries,
  mergeMustSupportSummaries,
  mergeRemediationSummaries,
  runValidationInWorkerPool,
  type CliOptions,
  type CliRunResult,
  type FileResult,
  type SingleFileOutcome,
} from './cli-worker-pool.js';
import type { MustSupportReadinessSummary } from './validators/must-support-validator.js';
import { buildJsonSourceMap } from './core/json-source-map.js';
import { parseAllowedPackages } from './core/sd-loader-filesystem.js';
import type { RecordsValidatorConfig } from './core/validator-engine-config.js';
import type { RecordsValidator } from './core/validator-engine.js';
import type { FhirInputDiagnostic } from './input/fhir-xml-schema-cursor.js';
import { parseFhirXml } from './input/index.js';
import { checkStructureLimits, parseJsonWithNumberSources, type IssueSourceMap } from './input/issue-source-location.js';
import { isSafePackageId, isSafePackageVersion } from './package/package-artifact-policy.js';
import { configurePublicReleaseRuntime, defaultAllowedPackages, resolveFhirReleaseContext, settingsWithPublicRelease, type PublicFhirVersion } from './public-validation-api.js';
import { withBatchProfileMetadataCache } from './validation-dependency-snapshot.js';
import { withExampleUrlPackageScope, type ExampleUrlPackageScope } from './validators/type-validator.js';
import { resolveValueSetPackageDirectories } from './validators/valueset-package-resource-access.js';

export type { CliRunResult } from './cli-worker-pool.js';
export { prepareCliExecutionContext, resolveCliExecutionContext };

const MAX_CLI_INPUT_BYTES = 20 * 1024 * 1024;

function isFhirResource(value: unknown): value is FhirResourceLike {
  return typeof value === 'object'
    && value !== null
    && typeof (value as { resourceType?: unknown }).resourceType === 'string';
}

export function findInputFiles(options: Pick<CliOptions, 'paths' | 'include' | 'exclude' | 'output' | 'txLog'>): string[] {
  let files = Array.from(new Set(options.paths.flatMap((path) => Array.from(walkFhirInput(path))))).sort();
  if (files.length === 0) {
    throw new Error('No FHIR JSON, XML, or NDJSON files found.');
  }

  files = files.filter((file) => shouldIncludeFile(file, options));
  if (options.output) {
    const outputPath = resolve(options.output);
    files = files.filter((file) => resolve(file) !== outputPath);
  }
  if (options.txLog) {
    const txLogPath = resolve(options.txLog);
    files = files.filter((file) => resolve(file) !== txLogPath);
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
  const effectiveOptions = applyResolvedLogicalModelOption(options);
  const executionContext = await prepareCliExecutionContext(effectiveOptions);
  const rawValidator = resolveRunnerValidator(effectiveOptions, validateRequest, executionContext, createDefaultCliValidateRequest);
  const resolveValidator = applyCliExampleUrlPolicy(rawValidator, effectiveOptions, executionContext);
  try {
    const scoped = await runWithCliEhdsScopes(effectiveOptions, () =>
      runWithCliReleaseScopes(effectiveOptions, () =>
        withExampleUrlPackageScope(buildCliExampleUrlScope(effectiveOptions, executionContext), () =>
          withBatchProfileMetadataCache(async () => {
            const trimmed = source.replace(/^\uFEFF/, '').trimStart();
            const inferredExt = trimmed.startsWith('<') ? '.xml' : '.json';
            const inputDiagnostics: FhirInputDiagnostic[] = [];
            let parsed: { resources: FhirResourceLike[]; sourceMap?: IssueSourceMap };
            try {
              parsed = parseNonNdjsonResources(
                `${label}${inferredExt}`,
                source,
                effectiveOptions.fhirVersion,
                inputDiagnostics,
                Boolean(effectiveOptions.logicalModel),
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
                effectiveOptions,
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
          }),
        ),
      ),
    );
    return attachEhdsRunResult(
      scoped.value.value,
      effectiveOptions,
      scoped.actorObligations,
      scoped.txLog,
      scoped.value.mustSupportSummaries,
    );
  } finally {
    if (!validateRequest) disposeCliValidateRequest(rawValidator);
  }
}

function attachEhdsRunResult(
  base: CliRunResult,
  options: CliOptions,
  actorObligations: CliRunResult['actorObligations'],
  txLog: CliRunResult['txLog'],
  mustSupportSummaries?: readonly MustSupportReadinessSummary[],
): CliRunResult {
  const effectiveActorSummary = options.actor
    ? (actorObligations && actorObligations.evaluated > 0
      ? actorObligations
      : mergeActorObligationSummaries(options.actor, [], base.results))
    : undefined;
  const effectiveMustSupport = options.mustSupport
    ? mergeMustSupportSummaries(mustSupportSummaries ?? [], options.mustSupportSeverity ?? 'info', base.results)
    : undefined;
  const remediationHints = options.includeFixHints
    ? mergeRemediationSummaries(base.results)
    : undefined;
  return {
    ...base,
    ...(effectiveActorSummary ? { actorObligations: effectiveActorSummary } : {}),
    ...(txLog ? { txLog } : {}),
    ...(effectiveMustSupport ? { mustSupport: effectiveMustSupport } : {}),
    ...(remediationHints ? { remediationHints } : {}),
    ...(options.atDate ? { cutoverDate: options.atDate } : {}),
  };
}

export async function runValidation(
  files: string[],
  options: CliOptions,
  validateRequest?: CliValidateRequest,
): Promise<CliRunResult> {
  const effectiveOptions = applyResolvedLogicalModelOption(options);
  const workerCount = effectiveOptions.workers ?? 1;
  if (!validateRequest && workerCount > 1 && files.length > 1) {
    return runValidationInWorkerPool(files, effectiveOptions, Math.min(workerCount, files.length));
  }
  const executionContext = await prepareCliExecutionContext(effectiveOptions);
  const rawValidator = resolveRunnerValidator(effectiveOptions, validateRequest, executionContext, createDefaultCliValidateRequest);
  const resolveValidator = applyCliExampleUrlPolicy(rawValidator, effectiveOptions, executionContext);
  try {
    const scoped = await runWithCliEhdsScopes(effectiveOptions, () =>
      runWithCliReleaseScopes(effectiveOptions, () =>
        withExampleUrlPackageScope(buildCliExampleUrlScope(effectiveOptions, executionContext), () =>
          withBatchProfileMetadataCache(() => runValidationFiles(files, effectiveOptions, resolveValidator, executionContext)),
        ),
      ),
    );
    return attachEhdsRunResult(
      scoped.value.value,
      effectiveOptions,
      scoped.actorObligations,
      scoped.txLog,
      scoped.value.mustSupportSummaries,
    );
  } finally {
    if (!validateRequest) disposeCliValidateRequest(rawValidator);
  }
}

const cliValidateDisposers = new WeakMap<CliValidateRequest, () => void>();
const CORE_SD_PREFIX = 'http://hl7.org/fhir/StructureDefinition/';
const MAX_PINNED_VIEW_PACKAGES = 64;

export function disposeCliValidateRequest(validateRequest: CliValidateRequest): void {
  const dispose = cliValidateDisposers.get(validateRequest);
  if (!dispose) return;
  cliValidateDisposers.delete(validateRequest);
  dispose();
}

export function shouldAllowCliExampleUrls(
  options: CliOptions,
  executionContext?: CliRecordExecutionContext,
): boolean {
  if (options.forPublication === true) return false;
  if (executionContext?.compiledPack?.policy.allowExampleUrls === false) return false;
  return true;
}

export function buildCliExampleUrlScope(
  options: CliOptions,
  executionContext?: CliRecordExecutionContext,
  terminologyDirs?: readonly string[],
): ExampleUrlPackageScope {
  const packageDirectories = terminologyDirs ?? (options.packageCache ? [options.packageCache] : undefined);
  return {
    ...(options.igs ? { pinnedPackages: options.igs } : {}),
    ...(packageDirectories ? { packageDirectories } : {}),
    allowExampleUrls: shouldAllowCliExampleUrls(options, executionContext),
  };
}

function applyCliExampleUrlPolicy(
  validateRequest: CliValidateRequest,
  options: CliOptions,
  executionContext?: CliRecordExecutionContext,
): CliValidateRequest {
  if (!shouldAllowCliExampleUrls(options, executionContext)) return validateRequest;
  return async request => {
    const issues = await validateRequest(request);
    return issues.filter(issue => issue.code !== 'structural-example-url');
  };
}

function resolveExistingBundledPackageDirs(): string[] {
  const globalCache = resolve(homedir(), '.fhir', 'packages');
  return resolveValueSetPackageDirectories().filter(dir => resolve(dir) !== globalCache && existsSync(dir));
}

function hasCorePackageForRelease(dirs: readonly string[], fhirVersion: PublicFhirVersion): boolean {
  const corePrefix = `${resolveFhirReleaseContext(fhirVersion).corePackage.split('#')[0]}#`;
  for (const dir of dirs) {
    try {
      if (readdirSync(dir).some(entry => entry.startsWith(corePrefix))) return true;
    } catch {
      /* ignore unreadable directory */
    }
  }
  return false;
}

function isLocallyRegisteredProfile(
  canonical: string,
  registeredProfileUrls?: ReadonlySet<string>,
): boolean {
  if (!registeredProfileUrls || registeredProfileUrls.size === 0) return false;
  return registeredProfileUrls.has(canonical) || registeredProfileUrls.has(canonical.split('|')[0]);
}

function hasNonCoreDeclaredProfile(
  resource: unknown,
  requestedProfileUrl?: string,
  registeredProfileUrls?: ReadonlySet<string>,
): boolean {
  if (
    requestedProfileUrl
    && !requestedProfileUrl.startsWith(CORE_SD_PREFIX)
    && !isLocallyRegisteredProfile(requestedProfileUrl, registeredProfileUrls)
  ) {
    return true;
  }
  if (!resource || typeof resource !== 'object') return false;
  const record = resource as Record<string, unknown>;
  const meta = record.meta;
  if (meta && typeof meta === 'object' && Array.isArray((meta as { profile?: unknown }).profile)) {
    for (const profile of (meta as { profile: unknown[] }).profile) {
      if (
        typeof profile === 'string'
        && profile
        && !profile.startsWith(CORE_SD_PREFIX)
        && !isLocallyRegisteredProfile(profile, registeredProfileUrls)
      ) {
        return true;
      }
    }
  }
  if (Array.isArray(record.contained)) {
    for (const contained of record.contained) {
      if (hasNonCoreDeclaredProfile(contained, undefined, registeredProfileUrls)) return true;
    }
  }
  if (record.resourceType === 'Bundle' && Array.isArray(record.entry)) {
    for (const entry of record.entry) {
      if (
        entry
        && typeof entry === 'object'
        && hasNonCoreDeclaredProfile((entry as { resource?: unknown }).resource, undefined, registeredProfileUrls)
      ) {
        return true;
      }
    }
  }
  return false;
}

function readPackageDependenciesSync(packageDir: string): Array<[string, string]> {
  for (const manifestPath of [join(packageDir, 'package', 'package.json'), join(packageDir, 'package.json')]) {
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { dependencies?: unknown };
      if (!parsed.dependencies || typeof parsed.dependencies !== 'object' || Array.isArray(parsed.dependencies)) {
        return [];
      }
      return Object.entries(parsed.dependencies as Record<string, unknown>)
        .filter((entry): entry is [string, string] =>
          typeof entry[0] === 'string' && typeof entry[1] === 'string'
          && isSafePackageId(entry[0]) && isSafePackageVersion(entry[1]),
        );
    } catch {
      /* try alternate layout */
    }
  }
  return [];
}

function createPinnedIgTerminologyView(
  igs: Readonly<Record<string, string>>,
  bundledDirs: readonly string[],
  userCacheDir: string,
): { viewDir?: string; cleanup: () => void } {
  const neededFromUserCache: string[] = [];
  const visited = new Set<string>();
  const queue: Array<[string, string]> = Object.entries(igs);
  const resolvedUserCache = resolve(userCacheDir);

  while (queue.length > 0 && visited.size < MAX_PINNED_VIEW_PACKAGES) {
    const [id, version] = queue.shift()!;
    if (!isSafePackageId(id) || !isSafePackageVersion(version)) continue;
    const dirName = `${id}#${version}`;
    if (visited.has(dirName)) continue;
    visited.add(dirName);

    const inBundled = bundledDirs.find(dir => existsSync(join(dir, dirName)));
    if (inBundled) {
      for (const dep of readPackageDependenciesSync(join(inBundled, dirName))) queue.push(dep);
      continue;
    }

    const candidate = resolve(resolvedUserCache, dirName);
    if (dirname(candidate) !== resolvedUserCache || !existsSync(candidate)) continue;
    neededFromUserCache.push(dirName);
    for (const dep of readPackageDependenciesSync(candidate)) queue.push(dep);
  }

  if (neededFromUserCache.length === 0) {
    return { cleanup: () => undefined };
  }

  const viewDir = mkdtempSync(join(tmpdir(), 'records-cli-ig-view-'));
  for (const dirName of neededFromUserCache) {
    const target = resolve(resolvedUserCache, dirName);
    const linkPath = join(viewDir, dirName);
    symlinkSync(target, linkPath, 'junction');
  }

  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    process.off('exit', cleanup);
    try {
      rmSync(viewDir, { recursive: true, force: true });
    } catch {
      /* best-effort temp view cleanup */
    }
  };
  process.once('exit', cleanup);
  return { viewDir, cleanup };
}

function isOwnedRealDirectory(dirPath: string): boolean {
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
    return true;
  } catch {
    return false;
  }
}

function createCoreReleaseTerminologyView(
  fhirVersion: PublicFhirVersion,
  bundledDirs: readonly string[],
): { viewDir?: string; cleanup?: () => void } {
  const corePrefix = `${resolveFhirReleaseContext(fhirVersion).corePackage.split('#')[0]}#`;
  const family = fhirVersion === 'R4' || fhirVersion === 'R4B' ? 'r4' : 'r5';
  const prefixes = [
    corePrefix,
    `hl7.terminology.${family}#`,
    `hl7.fhir.uv.extensions.${family}#`,
  ];
  const matched = new Map<string, string>();
  for (const dir of bundledDirs) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (matched.has(entry)) continue;
      if (prefixes.some(prefix => entry.startsWith(prefix))) {
        matched.set(entry, resolve(dir, entry));
      }
    }
  }
  if (matched.size === 0) {
    return {};
  }
  const sortedEntries = [...matched.entries()].sort(([a], [b]) => a.localeCompare(b));
  const viewHash = createHash('sha256')
    .update(JSON.stringify(sortedEntries))
    .digest('hex')
    .slice(0, 16);
  const uidTag = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
  const baseDir = join(tmpdir(), `records-cli-core-views-${uidTag}`);
  let viewDir: string | undefined;
  let cleanup: (() => void) | undefined;

  try {
    mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    if (isOwnedRealDirectory(baseDir)) {
      const candidateViewDir = join(baseDir, `${fhirVersion.toLowerCase()}-${viewHash}`);
      mkdirSync(candidateViewDir, { recursive: true, mode: 0o700 });
      if (isOwnedRealDirectory(candidateViewDir)) {
        viewDir = candidateViewDir;
      }
    }
  } catch {
    viewDir = undefined;
  }

  if (!viewDir) {
    const fallbackDir = mkdtempSync(join(tmpdir(), 'records-cli-core-view-'));
    viewDir = fallbackDir;
    let cleaned = false;
    cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      process.off('exit', cleanup!);
      try {
        rmSync(fallbackDir, { recursive: true, force: true });
      } catch {
        /* best-effort temp view cleanup */
      }
    };
    process.once('exit', cleanup);
  }

  for (const [entry, target] of sortedEntries) {
    const linkPath = join(viewDir, entry);
    if (existsSync(linkPath)) continue;
    try {
      symlinkSync(target, linkPath, 'junction');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  return { viewDir, ...(cleanup ? { cleanup } : {}) };
}

export function createDefaultCliValidateRequest(options: CliOptions): CliValidateRequest {
  // Always construct lazy, isolated RecordsValidator runtimes with
  // preloadPackageInventory: false and prewarmProfileSource: false so CLI runs
  // never fall back to the eager global singleton or scan all of ~/.fhir/packages.
  let engineModulePromise: Promise<typeof import('./core/validator-engine.js')> | undefined;
  let terminologyResolutionPromise: Promise<RecordsValidatorConfig['terminologyResolution']> | undefined;
  let pinnedView: { viewDir?: string; cleanup: () => void } | undefined;
  const coreViews = new Map<PublicFhirVersion, { viewDir?: string; cleanup?: () => void }>();
  const validators = new Map<string, Promise<RecordsValidator>>();
  const bundledDirs = !options.packageCache && !process.env.FHIR_PACKAGE_CACHE_PATH
    ? resolveExistingBundledPackageDirs()
    : [];
  const txRuntime = resolveCliTxRuntimeConfig(options);
  const loadedProfileFiles = options.profileFiles?.length
    ? loadCliProfileFiles(options.profileFiles, options.fhirVersion)
    : undefined;

  const loadTerminologyResolution = (): Promise<RecordsValidatorConfig['terminologyResolution']> => {
    if (!options.txServer && !options.offline) return Promise.resolve(undefined);
    return (terminologyResolutionPromise ??= (async () => {
      const probedServer = await probeCliTerminologyServer(options, txRuntime);
      return {
        strategy: options.offline ? 'local-only' : 'local-first',
        serverUrl: options.txServer,
        ...(txRuntime?.auth ? { auth: txRuntime.auth } : {}),
        ...(probedServer ? { servers: [probedServer] } : {}),
        reportUnverifiedBindings: true,
        strictUnverifiedRequiredBindings: true,
      };
    })());
  };

  const resolveTerminologyDirs = (
    fhirVersion: PublicFhirVersion,
    resource: unknown,
    requestedProfileUrl?: string,
  ): { dirs?: string[]; isolatedCoreView?: string } => {
    if (options.packageCache) return { dirs: [options.packageCache] };
    if (process.env.FHIR_PACKAGE_CACHE_PATH) return {};
    if (bundledDirs.length === 0 || !hasCorePackageForRelease(bundledDirs, fhirVersion)) return {};
    if (options.igs) {
      pinnedView ??= createPinnedIgTerminologyView(options.igs, bundledDirs, resolve(homedir(), '.fhir', 'packages'));
      return { dirs: pinnedView.viewDir ? [...bundledDirs, pinnedView.viewDir] : bundledDirs };
    }
    if (hasNonCoreDeclaredProfile(resource, requestedProfileUrl, loadedProfileFiles?.profileUrls)) {
      return {};
    }
    let coreView = coreViews.get(fhirVersion);
    if (!coreView) {
      coreView = createCoreReleaseTerminologyView(fhirVersion, bundledDirs);
      coreViews.set(fhirVersion, coreView);
    }
    return coreView.viewDir
      ? { dirs: [coreView.viewDir], isolatedCoreView: coreView.viewDir }
      : { dirs: bundledDirs };
  };

  const getValidator = async (
    fhirVersion: PublicFhirVersion,
    terminologyDirs: string[] | undefined,
    isolatedCoreView?: string,
  ): Promise<{ validator: RecordsValidator; context: ReturnType<typeof resolveFhirReleaseContext> }> => {
    const context = resolveFhirReleaseContext(fhirVersion);
    const cacheKey = `${context.publicVersion}:${terminologyDirs ? terminologyDirs.join('\0') : '*'}`;
    let pending = validators.get(cacheKey);
    if (!pending) {
      pending = (async () => {
        const [{ RecordsValidator: ValidatorClass }, terminologyResolution] = await Promise.all([
          engineModulePromise ??= import('./core/validator-engine.js'),
          loadTerminologyResolution(),
        ]);
        const scopedPackageCachePath = options.packageCache ?? isolatedCoreView;
        const config: RecordsValidatorConfig = {
          enableCaching: true,
          strictMode: false,
          timeout: 30000,
          allowedPackages: process.env.FHIR_ALLOWED_PACKAGES ? parseAllowedPackages() : [...defaultAllowedPackages],
          packageCachePath: scopedPackageCachePath,
          ...(options.packageCache
            ? { bundledProfilesPath: null }
            : isolatedCoreView
              ? { bundledProfilesPath: isolatedCoreView }
              : {}),
          ...(terminologyDirs ? { terminologyPackageDirectories: terminologyDirs } : {}),
          ...(options.offline ? { autoDownload: false } : {}),
          ...(options.igs ? { packageVersionPins: options.igs } : {}),
          preloadPackageInventory: false,
          prewarmProfileSource: false,
          ...(terminologyResolution ? { terminologyResolution } : {}),
          ...(txRuntime?.transport ? { terminologyHttpTransport: txRuntime.transport } : {}),
        };
        const instance = new ValidatorClass(config);
        configurePublicReleaseRuntime(instance, context);
        if (loadedProfileFiles) {
          applyCliProfileFilesToValidator(instance, loadedProfileFiles, context.engineVersion);
        }
        return instance;
      })();
      validators.set(cacheKey, pending);
    }
    return { validator: await pending, context };
  };

  const allowExampleUrls = shouldAllowCliExampleUrls(options);
  const validateFn: CliValidateRequest = async request => {
    // Help, invalid options and malformed input do not need the engine's dependency graph.
    const fhirVersion: PublicFhirVersion = request.fhirVersion ?? options.fhirVersion ?? 'R4';
    const { dirs: terminologyDirs, isolatedCoreView } = resolveTerminologyDirs(fhirVersion, request.resource, request.profileUrl);
    const { validator, context } = await getValidator(fhirVersion, terminologyDirs, isolatedCoreView);
    const releaseArg = request.selectedRelease === undefined ? context.publicVersion : request.selectedRelease;
    const effectiveSettings = settingsWithPublicRelease(request.settings, context);
    const args: Parameters<RecordsValidator['validate']> = [
      request.resource,
      request.profileUrl,
      context.engineVersion,
      effectiveSettings,
      request.fhirClient,
      request.referenceResolver,
      request.organizationId,
      request.serverId,
      0,
      releaseArg,
    ];
    if (request.launchContext !== undefined || request.bundleRules !== undefined) {
      args.push(request.launchContext);
      if (request.bundleRules !== undefined) args.push(request.bundleRules);
    }
    const scope = buildCliExampleUrlScope(options, undefined, terminologyDirs);
    const issues = await withExampleUrlPackageScope(scope, () => validator.validate(...args));
    return allowExampleUrls ? issues.filter(issue => issue.code !== 'structural-example-url') : issues;
  };

  cliValidateDisposers.set(validateFn, () => {
    pinnedView?.cleanup();
    pinnedView = undefined;
    for (const view of coreViews.values()) view.cleanup?.();
    coreViews.clear();
  });
  return validateFn;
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
  const effectiveValidateRequest = applyCliExampleUrlPolicy(validateRequest, options, executionContext);
  if (extname(file).toLowerCase() === '.ndjson') {
    return validateStreamingNdjsonFile(file, options, effectiveValidateRequest, executionContext);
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
      Boolean(options.logicalModel),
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
      effectiveValidateRequest,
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
    for await (const { resource, recordIndex, lineNumber, rawLine } of streamFhirNdjsonFile(file, {
      allowMissingResourceType: Boolean(options.logicalModel),
    })) {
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
  allowLogicalObject = false,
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
  if (allowLogicalObject) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Logical model JSON input must contain a JSON object');
    }
    checkStructureLimits(parsed, {});
    return { resources: [parsed as FhirResourceLike], sourceMap: buildJsonSourceMap(normalizedSource) };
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
