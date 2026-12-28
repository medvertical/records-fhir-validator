import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadCliProfileFiles } from './cli-config-loaders.js';
import { mergeActorObligationSummaries, type CliOptions } from './cli-worker-pool.js';
import { withObligationRuntimeSettings } from './core/validator-runtime-settings.js';
import { isLogicalModelStructureDefinition, resolveLogicalModelRootIdentity } from './validators/logical-model-validator.js';
import type { ActorObligationSummary, ObligationSeverity } from './validators/obligation-instance-validator.js';
import { collectTerminologyAuditLog, type TerminologyAuditLogSnapshot } from './validators/terminology-audit-log.js';

const VALID_ACTOR_SEVERITIES = new Set<ObligationSeverity>(['error', 'warning', 'info']);
const CANONICAL_URI_SCHEME_RE = /^(?:https?:\/\/|urn:)/i;

export interface ResolvedCliLogicalModel {
  canonical: string;
  filePath?: string;
  rootName?: string;
}

export function parseEhdsCliOption(
  args: string[],
  index: number,
  options: CliOptions,
  readOption: (args: string[], index: number) => [string | undefined, number],
): number | null {
  const arg = args[index];
  if (arg === '--actor' || arg.startsWith('--actor=')) {
    const [rawValue, nextIndex] = readOption(args, index);
    const value = rawValue?.trim();
    if (!value || value.startsWith('--')) {
      throw new Error('--actor requires a role mode (producer, consumer, all) or ActorDefinition canonical/name');
    }
    options.actor = value;
    return nextIndex;
  }
  if (arg === '--actor-severity' || arg.startsWith('--actor-severity=')) {
    const [rawValue, nextIndex] = readOption(args, index);
    const normalized = rawValue?.trim().toLowerCase() as ObligationSeverity | undefined;
    if (!normalized || !VALID_ACTOR_SEVERITIES.has(normalized)) {
      throw new Error('--actor-severity must be one of: error, warning, info');
    }
    options.actorSeverity = normalized;
    return nextIndex;
  }
  if (arg === '--logical-model' || arg.startsWith('--logical-model=')) {
    const [rawValue, nextIndex] = readOption(args, index);
    const value = rawValue?.trim();
    if (!value || value.startsWith('--')) {
      throw new Error('--logical-model requires a StructureDefinition canonical URL or local file path');
    }
    if (value.includes('\0')) {
      throw new Error('--logical-model must not contain NUL characters');
    }
    options.logicalModel = value;
    return nextIndex;
  }
  if (arg === '--tx-log' || arg.startsWith('--tx-log=')) {
    const [rawValue, nextIndex] = readOption(args, index);
    const value = rawValue?.trim();
    if (!value || value.startsWith('--')) {
      throw new Error('--tx-log requires a file path');
    }
    if (value.includes('\0')) {
      throw new Error('--tx-log must not contain NUL characters');
    }
    options.txLog = value;
    return nextIndex;
  }
  if (arg === '--include-tx-log') {
    options.includeTxLog = true;
    return index;
  }
  return null;
}

export function validateEhdsCliOptionCombinations(options: CliOptions): void {
  if (options.actorSeverity && !options.actor) {
    throw new Error('--actor-severity requires --actor');
  }
  if (options.logicalModel && options.profileUrl) {
    throw new Error('--logical-model and --profile-url cannot be combined');
  }
}

function inferLogicalRootNameFromCanonical(canonical: string): string | undefined {
  const withoutVersion = canonical.split('|', 1)[0].trim();
  const slashIdx = withoutVersion.lastIndexOf('/');
  const segment = slashIdx >= 0 ? withoutVersion.slice(slashIdx + 1) : withoutVersion;
  return /^[A-Za-z][A-Za-z0-9_-]*$/.test(segment) ? segment : undefined;
}

/**
 * Resolve `--logical-model <canonical-or-file>`:
 * - If `<spec>` points to an existing local file (or is not an HTTP(S)/URN canonical),
 *   parse it and verify it provides a `StructureDefinition` with `kind === 'logical'`.
 * - Otherwise treat `<spec>` as a canonical URL resolved via loaded IGs or `--profile-file`.
 */
export function resolveCliLogicalModelOption(
  spec: string,
  fhirVersion?: string,
): ResolvedCliLogicalModel {
  const trimmed = spec.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error('--logical-model requires a valid canonical URL or file path');
  }
  const resolvedPath = path.resolve(trimmed);
  const treatAsFile = !CANONICAL_URI_SCHEME_RE.test(trimmed) || existsSync(resolvedPath);
  if (!treatAsFile) {
    return {
      canonical: trimmed,
      rootName: inferLogicalRootNameFromCanonical(trimmed),
    };
  }
  if (!existsSync(resolvedPath)) {
    throw new Error(`--logical-model file '${trimmed}' does not exist`);
  }
  const loaded = loadCliProfileFiles([resolvedPath], fhirVersion);
  const logicalSd = loaded.structureDefinitions.find(sd => isLogicalModelStructureDefinition(sd));
  if (!logicalSd) {
    throw new Error(`--logical-model file '${trimmed}' did not contain a StructureDefinition with kind='logical'`);
  }
  const identity = resolveLogicalModelRootIdentity(logicalSd);
  return {
    canonical: logicalSd.url,
    filePath: resolvedPath,
    rootName: identity.rootPath,
  };
}

/**
 * Return a normalized shallow copy of `CliOptions` with `--logical-model` resolved
 * into `logicalModelCanonical`, `logicalModelRootName`, and (when file-backed) `profileFiles`.
 */
export function applyResolvedLogicalModelOption(options: CliOptions): CliOptions {
  if (!options.logicalModel || options.logicalModelCanonical) {
    return options;
  }
  const resolved = resolveCliLogicalModelOption(options.logicalModel, options.fhirVersion);
  const nextProfileFiles = options.profileFiles ? [...options.profileFiles] : [];
  if (resolved.filePath && !nextProfileFiles.some(existing => path.resolve(existing) === resolved.filePath)) {
    nextProfileFiles.push(resolved.filePath);
  }
  return {
    ...options,
    logicalModelCanonical: resolved.canonical,
    ...(resolved.filePath ? { logicalModelFile: resolved.filePath } : {}),
    ...(resolved.rootName ? { logicalModelRootName: resolved.rootName } : {}),
    ...(nextProfileFiles.length > 0 ? { profileFiles: nextProfileFiles } : {}),
  };
}

export interface CliEhdsScopedResult<T> {
  value: T;
  actorObligations?: ActorObligationSummary;
  txLog?: TerminologyAuditLogSnapshot;
}

/**
 * Run a CLI validation operation inside opt-in ALS scopes for `--actor` and `--tx-log` / `--include-tx-log`.
 * Adds zero runtime wrapping when none of those flags are configured.
 */
export async function runWithCliEhdsScopes<T>(
  options: Pick<CliOptions, 'actor' | 'actorSeverity' | 'txLog' | 'includeTxLog'>,
  operation: () => Promise<T>,
): Promise<CliEhdsScopedResult<T>> {
  const actor = options.actor?.trim();
  const collectTxLog = Boolean(options.txLog || options.includeTxLog);
  if (!actor && !collectTxLog) {
    return { value: await operation() };
  }

  const capturedSummaries: ActorObligationSummary[] = [];
  const runActorScoped = (): Promise<T> => {
    if (!actor) return operation();
    return withObligationRuntimeSettings(
      {
        obligationActor: actor,
        ...(options.actorSeverity ? { obligationSeverity: options.actorSeverity } : {}),
        onObligationSummary: summary => {
          capturedSummaries.push(summary);
        },
      },
      operation,
    );
  };

  if (collectTxLog) {
    const { result, auditLog } = await collectTerminologyAuditLog(undefined, runActorScoped);
    return {
      value: result,
      ...(actor ? { actorObligations: mergeActorObligationSummaries(actor, capturedSummaries) } : {}),
      txLog: auditLog,
    };
  }

  const value = await runActorScoped();
  return {
    value,
    actorObligations: mergeActorObligationSummaries(actor!, capturedSummaries),
  };
}

/**
 * Write a deterministic JSON `TerminologyAuditLogSnapshot` to `txLogPath` using
 * CWE-59 symlink-safe atomic exclusive-create (`wx`) + rename semantics.
 */
export function writeCliTxLogFile(
  txLogPath: string,
  snapshot: TerminologyAuditLogSnapshot,
): string {
  if (!txLogPath || !txLogPath.trim() || txLogPath.includes('\0')) {
    throw new Error('Invalid terminology audit log output path');
  }
  const resolvedTarget = path.resolve(txLogPath);
  if (resolvedTarget.split(path.sep).includes('.git')) {
    throw new Error('Refusing to write terminology audit log inside a .git directory');
  }

  assertSafeTxLogTarget(resolvedTarget);

  const parentDir = path.dirname(resolvedTarget);
  mkdirSync(parentDir, { recursive: true });
  if (!statSync(parentDir).isDirectory()) {
    throw new Error(`Terminology audit log parent '${parentDir}' is not a directory`);
  }
  const realParentDir = realpathSync(parentDir);
  const finalTargetInRealParent = path.join(realParentDir, path.basename(resolvedTarget));
  assertSafeTxLogTarget(finalTargetInRealParent);

  const payload = `${JSON.stringify(snapshot, null, 2)}\n`;
  const tempPath = path.join(
    realParentDir,
    `.records-tx-log.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    writeFileSync(tempPath, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    assertSafeTxLogTarget(finalTargetInRealParent);
    renameSync(tempPath, finalTargetInRealParent);
  } catch (err) {
    try { rmSync(tempPath, { force: true }); } catch { /* best-effort temp cleanup */ }
    throw err;
  }
  return resolvedTarget;
}

function assertSafeTxLogTarget(targetPath: string): void {
  try {
    const existing = lstatSync(targetPath);
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing to write terminology audit log to symbolic link '${targetPath}'`);
    }
    if (existing.isDirectory()) {
      throw new Error(`Terminology audit log target '${targetPath}' is a directory`);
    }
    if (!existing.isFile()) {
      throw new Error(`Terminology audit log target '${targetPath}' is not a regular file`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}
