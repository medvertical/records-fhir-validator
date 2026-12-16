import { RecordsValidator } from './core/validator-engine.js';
import type { CliOptions } from './cli-types.js';
import type { CliRecordExecutionContext, CliValidateRequest } from './cli-record-validator.js';
import {
  extractPackAdvisorRules,
  loadAdvisorRulesFromFile,
  loadCompiledPackArchive,
  loadCompiledPackFromFile,
} from './cli-config-loaders.js';
import {
  buildRecordsConfigFromPack,
  createOutsideValidityIssue,
  createPackRoutingRejectionIssue,
  resolveCandidateDependencyLists,
  type CompiledDependencyList,
  type CompiledValidationPack,
} from './validation-pack/index-helpers.js';
import { probeAndApplyServerCapabilities } from './validators/terminology-server-capabilities-probe.js';

export { createOutsideValidityIssue };

export function resolveCliExecutionContext(options: CliOptions): CliRecordExecutionContext | undefined {
  const compiledPack = options.pack ? loadCompiledPackFromFile(options.pack) : undefined;
  const advisorRules = [
    ...(compiledPack ? extractPackAdvisorRules(compiledPack) : []),
    ...(options.advisor ? loadAdvisorRulesFromFile(options.advisor) : []),
  ];
  if (!compiledPack && advisorRules.length === 0) return undefined;
  return {
    ...(compiledPack ? { compiledPack } : {}),
    ...(advisorRules.length > 0 ? { advisorRules } : {}),
  };
}

export async function prepareCliExecutionContext(options: CliOptions): Promise<CliRecordExecutionContext | undefined> {
  const loadedPack = options.pack
    ? await loadCompiledPackArchive(options.pack, options.packageCache)
    : undefined;
  const advisorRules = [
    ...(loadedPack ? extractPackAdvisorRules(loadedPack.pack) : []),
    ...(options.advisor ? loadAdvisorRulesFromFile(options.advisor) : []),
  ];
  if (!loadedPack && advisorRules.length === 0) return undefined;
  return {
    ...(loadedPack ? { compiledPack: loadedPack.pack, packageViewDir: loadedPack.packageViewDir } : {}),
    ...(advisorRules.length > 0 ? { advisorRules } : {}),
  };
}

export function resolveRunnerValidator(
  options: CliOptions,
  validateRequest: CliValidateRequest | undefined,
  executionContext: CliRecordExecutionContext | undefined,
  createDefault: (opts: CliOptions) => CliValidateRequest,
): CliValidateRequest {
  if (validateRequest) return validateRequest;
  if (executionContext?.compiledPack) {
    executionContext.packExecutorHandledPolicy = true;
    return createCliPackValidateRequest(options, executionContext.compiledPack, executionContext.packageViewDir);
  }
  return createDefault(options);
}

function createCliTerminologyConfigurator(options: CliOptions): (validator: RecordsValidator) => Promise<void> {
  if (!options.txServer && !options.offline) return async () => undefined;
  let probedServer: Promise<Awaited<ReturnType<typeof probeAndApplyServerCapabilities>> | undefined> | undefined;
  return async validator => {
    probedServer ??= options.txServer && !options.offline
      ? probeAndApplyServerCapabilities({ id: 'cli-tx-server', url: options.txServer, enabled: true, fhirVersions: [] })
      : Promise.resolve(undefined);
    const server = await probedServer;
    await validator.configureTerminologyResolution({
      strategy: options.offline ? 'local-only' : 'local-first',
      serverUrl: options.txServer,
      ...(server ? { servers: [server] } : {}),
      reportUnverifiedBindings: true,
      strictUnverifiedRequiredBindings: true,
    });
  };
}

/**
 * Create a full `CompiledValidationPack` request executor for the CLI:
 * - routes each resource via `resolveCandidateDependencyLists` (including `--validation-date`),
 * - constructs/caches one `RecordsValidator` per `dependencyList` backed by the pack's CAS view,
 * - evaluates overlapping `dependencyLists` with gematik RefV OR-semantics.
 */
export function createCliPackValidateRequest(
  options: CliOptions,
  pack: CompiledValidationPack,
  packageViewDir?: string,
): CliValidateRequest {
  const validators = new Map<string, Promise<RecordsValidator>>();
  const configureTerminology = createCliTerminologyConfigurator(options);

  const getValidator = (dep: CompiledDependencyList): Promise<RecordsValidator> => {
    let validator = validators.get(dep.id);
    if (!validator) {
      const baseConfig = buildRecordsConfigFromPack(pack, {
        dependencyListId: dep.id,
        packageViewDir,
        ...(options.packageCache ? { bundledProfilesPath: null } : {}),
      });
      if (!packageViewDir && options.packageCache) {
        baseConfig.packageCachePath = options.packageCache;
        baseConfig.terminologyPackageDirectories = [options.packageCache];
      }
      if (options.offline) {
        baseConfig.autoDownload = false;
      }
      // Every dependencyList validator needs the CLI terminology settings, not only the first one built.
      const created = new RecordsValidator(baseConfig);
      validator = configureTerminology(created).then(() => created);
      validators.set(dep.id, validator);
    }
    return validator;
  };

  return async request => {
    const resolution = resolveCandidateDependencyLists(pack, request.resource, {
      validationDateOverride: options.validationDate,
    });
    if (resolution.status === 'outside-validity' || resolution.status === 'unsupported') {
      return [createPackRoutingRejectionIssue(resolution.status, request.resource, pack, {
        businessDate: resolution.businessDate,
        profileUrl: request.profileUrl,
      })];
    }

    const candidates = resolution.dependencyLists;
    if (candidates.length === 0) {
      return [createOutsideValidityIssue(request.resource, pack, resolution.businessDate)];
    }
    const fhirVersion: 'R4' | 'R5' | 'R6' =
      request.fhirVersion === 'R4' || request.fhirVersion === 'R5' || request.fhirVersion === 'R6'
        ? request.fhirVersion
        : pack.fhirVersion;
    let firstIssues: Awaited<ReturnType<RecordsValidator['validate']>> | undefined;

    for (const dep of candidates) {
      const validator = await getValidator(dep);
      const issues = await validator.validate(
        request.resource,
        request.profileUrl,
        fhirVersion,
      );
      if (!firstIssues) firstIssues = issues;
      if (!issues.some(issue => issue.severity === 'error' || issue.severity === 'fatal')) {
        return issues;
      }
    }
    return firstIssues ?? [];
  };
}
