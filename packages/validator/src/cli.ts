#!/usr/bin/env node
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { resolveBuiltInAdvisorPreset } from './advisor/presets/mii-kds.js';
import { ensureInstalledIgPackages, parseArgs, resolveCliTxRuntimeConfig, usage } from './cli-args.js';
import {
  extractPackPackagePins,
  getCliValidatorVersion,
  loadAdvisorRulesFromFile,
  loadCliProfileFiles,
  loadCompiledPackArchive,
  loadLockfilePackagePins,
  resolveCliPackageDependencyClosure,
  writeCliLockfile,
  type CliResolvedClosure,
  type LoadedCliPackArchive,
} from './cli-config-loaders.js';
import { applyResolvedLogicalModelOption, writeCliTxLogFile } from './cli-ehds-options.js';
import {
  cliResultsToValidationRunInput,
  compareCliRunToBaseline,
  loadCliBaselineRunInput,
  parseIgPinSpec,
} from './cli-release-options.js';
import { renderCliCompareIgOutput, renderCliOutput } from './cli-renderer.js';
import { findInputFiles, runValidation, runValidationFromContent } from './cli-runner.js';
import type { CliOptions } from './cli-worker-pool.js';
import { compareValidationRuns, type ValidationRunInput } from './core/upgrade-delta-engine.js';
import { setEngineLogger } from './logger.js';
import { parsePackArchiveSpecifier } from './validation-pack/gematik-refv-archive-compiler.js';
import { resolveValueSetPackageDirectories } from './validators/valueset-package-resource-access.js';

setEngineLogger({
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: (message, meta) => {
    if (meta !== undefined) console.error(message, meta);
    else console.error(message);
  },
});

let options: CliOptions;
let baselineRunInput: ValidationRunInput | undefined;
let effectiveRootPins: Record<string, string> = {};
let resolvedClosure: CliResolvedClosure = {
  packages: [],
  missingPackages: [],
  closureSha256: '',
  truncated: false,
  resolvedPackages: [],
};
try {
  options = parseArgs(process.argv.slice(2));
  if (options.packageCache) {
    options.packageCache = resolve(options.packageCache);
    if (!statSync(options.packageCache).isDirectory()) throw new Error('--package-cache must name a directory');
    process.env.FHIR_PACKAGE_CACHE_PATH = options.packageCache;
  }
  if (options.lockfile) {
    options.lockfile = resolve(options.lockfile);
    const lockPins = loadLockfilePackagePins(options.lockfile);
    options.igs = { ...lockPins, ...(options.igs ?? {}) };
  }
  if (options.writeLockfile) {
    options.writeLockfile = resolve(options.writeLockfile);
  }
  if (options.txLog) {
    options.txLog = resolve(options.txLog);
  }
  if (options.compareBaseline) {
    options.compareBaseline = resolve(options.compareBaseline);
    baselineRunInput = loadCliBaselineRunInput(options.compareBaseline);
  }
  if (options.logicalModel) {
    options = applyResolvedLogicalModelOption(options);
  }
  let skipCacheCheckForEmbeddedPack = false;
  let loadedPack: LoadedCliPackArchive | undefined;
  if (options.pack) {
    const parsedPack = parsePackArchiveSpecifier(options.pack);
    const resolvedArchive = resolve(parsedPack.archivePath);
    options.pack = parsedPack.moduleName ? `${resolvedArchive}#${parsedPack.moduleName}` : resolvedArchive;
    loadedPack = await loadCompiledPackArchive(options.pack, options.packageCache);
    if (loadedPack.packageViewDir) {
      skipCacheCheckForEmbeddedPack = true;
    } else {
      const packPins = extractPackPackagePins(loadedPack.pack);
      options.igs = { ...packPins, ...(options.igs ?? {}) };
    }
  }
  effectiveRootPins = {
    ...(loadedPack ? extractPackPackagePins(loadedPack.pack) : {}),
    ...(options.igs ?? {}),
  };
  if (options.writeLockfile && Object.keys(effectiveRootPins).length === 0) {
    throw new Error('--write-lockfile requires at least one pinned package via --ig, --lockfile, or --pack');
  }
  if (options.advisor) {
    if (!resolveBuiltInAdvisorPreset(options.advisor) && !options.advisor.trim().startsWith('@')) {
      options.advisor = resolve(options.advisor);
    }
    loadAdvisorRulesFromFile(options.advisor);
  }
  if (options.profileFiles && options.profileFiles.length > 0) {
    options.profileFiles = options.profileFiles.map(filePath => resolve(filePath));
    loadCliProfileFiles(options.profileFiles, options.fhirVersion);
  }
  // Eagerly validate TX auth headers / FHIR_TX_BEARER_TOKEN so malformed tokens fail fast without echoing secrets.
  resolveCliTxRuntimeConfig(options);
  const globalCache = resolve(homedir(), '.fhir', 'packages');
  const cacheRoot = process.env.FHIR_PACKAGE_CACHE_PATH ?? globalCache;
  const bundledDirs = !options.packageCache && !process.env.FHIR_PACKAGE_CACHE_PATH
    ? resolveValueSetPackageDirectories().filter(dir => resolve(dir) !== globalCache && existsSync(dir))
    : [];
  const comparePins: Record<string, string> = {};
  if (options.compareIg && options.toIg) {
    const oldIg = parseIgPinSpec(options.compareIg, '--compare-ig');
    const newIg = parseIgPinSpec(options.toIg, '--to-ig');
    comparePins[oldIg.id] = oldIg.version;
    if (!skipCacheCheckForEmbeddedPack) {
      await ensureInstalledIgPackages({ [oldIg.id]: oldIg.version }, { offline: options.offline, cacheRoot, bundledDirs });
      await ensureInstalledIgPackages({ [newIg.id]: newIg.version }, { offline: options.offline, cacheRoot, bundledDirs });
    }
  }
  if (options.igs && !skipCacheCheckForEmbeddedPack) {
    await ensureInstalledIgPackages(options.igs, {
      offline: options.offline,
      cacheRoot,
      bundledDirs,
    });
  }
  const validatorVersion = getCliValidatorVersion();
  const closureRootPins = Object.keys(effectiveRootPins).length > 0 ? effectiveRootPins : comparePins;
  if (Object.keys(closureRootPins).length > 0) {
    const searchDirs = [
      ...(loadedPack?.packageViewDir ? [loadedPack.packageViewDir] : []),
      cacheRoot,
      ...bundledDirs,
    ];
    resolvedClosure = resolveCliPackageDependencyClosure(closureRootPins, {
      searchDirs,
      packPackageRefs: loadedPack?.pack.packageRefs,
    });
  }
  options.validatorVersion = validatorVersion;
  options.resolvedPackages = resolvedClosure.resolvedPackages;
  if (options.persistTerminologyIndex) process.env.RECORDS_PERSIST_TERMINOLOGY_INDEX = 'true';
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  console.error('');
  console.error(usage());
  process.exit(2);
}

let files: string[] = [];
if (!options.stdin || options.paths.length > 0) {
  try {
    files = findInputFiles(options);
    if (options.lockfile || options.writeLockfile || options.txLog || options.compareBaseline) {
      const excludedPaths = new Set(
        [options.lockfile, options.writeLockfile, options.txLog, options.compareBaseline]
          .filter((candidate): candidate is string => Boolean(candidate))
          .map(candidate => resolve(candidate)),
      );
      files = files.filter(file => !excludedPaths.has(resolve(file)));
      if (files.length === 0) {
        throw new Error('No FHIR input files matched the include/exclude filters.');
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (
      message === 'No FHIR JSON, XML, or NDJSON files found.'
      || message === 'No FHIR input files matched the include/exclude filters.'
    ) {
      console.error(message);
    } else {
      console.error(`Could not read input path: ${message}`);
    }
    process.exit(2);
  }
}

if (options.writeLockfile) {
  try {
    writeCliLockfile(options.writeLockfile, {
      rootPins: effectiveRootPins,
      fhirVersion: options.fhirVersion,
      validatorVersion: options.validatorVersion ?? getCliValidatorVersion(),
      closure: resolvedClosure,
    });
  } catch (err) {
    console.error(`Could not write lockfile: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
}

const MAX_CLI_STDIN_BYTES = 20 * 1024 * 1024;

async function readBoundedStdin(maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new Error(`FHIR stdin input exceeded ${maxBytes} byte limit`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

const useStdin = Boolean(options.stdin && files.length === 0);
const stdinContent = useStdin ? await readBoundedStdin(MAX_CLI_STDIN_BYTES) : undefined;

let summary: Awaited<ReturnType<typeof runValidation>>['summary'];
let rendered: string;

if (options.compareIg && options.toIg) {
  const oldIg = parseIgPinSpec(options.compareIg, '--compare-ig');
  const newIg = parseIgPinSpec(options.toIg, '--to-ig');
  const baselineOptions: CliOptions = {
    ...options,
    igs: { ...(options.igs ?? {}), [oldIg.id]: oldIg.version },
  };
  const candidateOptions: CliOptions = {
    ...options,
    igs: { ...(options.igs ?? {}), [newIg.id]: newIg.version },
  };
  const baselineRun = useStdin
    ? await runValidationFromContent(stdinContent!, '<stdin>', baselineOptions)
    : await runValidation(files, baselineOptions);
  const candidateRun = useStdin
    ? await runValidationFromContent(stdinContent!, '<stdin>', candidateOptions)
    : await runValidation(files, candidateOptions);
  if (options.txLog && candidateRun.txLog) {
    try {
      writeCliTxLogFile(options.txLog, candidateRun.txLog);
    } catch (err) {
      console.error(`Could not write terminology audit log: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(2);
    }
  }
  const deltaFhirVersion = options.fhirVersion === 'R4B' ? 'R4' : options.fhirVersion;
  const deltaReport = compareValidationRuns(
    cliResultsToValidationRunInput(baselineRun.results, {
      label: options.compareIg,
      rulesetId: oldIg.id,
      rulesetVersion: oldIg.version,
      fhirVersion: deltaFhirVersion,
      packagePins: baselineOptions.igs,
    }),
    cliResultsToValidationRunInput(candidateRun.results, {
      label: options.toIg,
      rulesetId: newIg.id,
      rulesetVersion: newIg.version,
      fhirVersion: deltaFhirVersion,
      packagePins: candidateOptions.igs,
    }),
  );
  summary = candidateRun.summary;
  rendered = renderCliCompareIgOutput(deltaReport, options.format);
} else {
  const runResult = useStdin
    ? await runValidationFromContent(stdinContent!, '<stdin>', options)
    : await runValidation(files, options);
  summary = runResult.summary;
  const { results, actorObligations, txLog, mustSupport, remediationHints, cutoverDate } = runResult;

  if (options.txLog && txLog) {
    try {
      writeCliTxLogFile(options.txLog, txLog);
    } catch (err) {
      console.error(`Could not write terminology audit log: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(2);
    }
  }

  const deltaReport = baselineRunInput
    ? compareCliRunToBaseline(baselineRunInput, results, options)
    : undefined;
  rendered = renderCliOutput(summary, results, options, {
    actorObligations,
    txLog,
    mustSupport,
    remediationHints,
    cutoverDate,
    deltaReport,
  });
}

if (options.output) {
  try {
    const outputPath = resolve(options.output);
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, `${rendered}\n`, 'utf8');
  } catch (err) {
    console.error(`Could not write output file: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
} else {
  console.log(rendered);
}

/**
 * Exit only after stdout has drained. A bare process.exit() tears the
 * process down while piped stdout is still buffered, truncating large
 * JSON output at the 64KB pipe buffer. Fall back to immediate exit when
 * stdout is already closed or emits an error (e.g. EPIPE).
 */
function exitAfterStdoutFlush(code: number): void {
  process.exitCode = code;
  const { stdout } = process;
  if (stdout.destroyed || stdout.writableEnded || !stdout.writable) {
    process.exit(code);
    return;
  }

  let exited = false;
  const finish = (): void => {
    if (exited) return;
    exited = true;
    stdout.off('error', finish);
    stdout.off('close', finish);
    process.exit(code);
  };

  stdout.once('error', finish);
  stdout.once('close', finish);
  try {
    stdout.write('', () => finish());
  } catch {
    finish();
  }
}

const shouldFail =
  (options.failOn === 'error' && summary.errors > 0)
  || (options.failOn === 'warning' && (summary.errors > 0 || summary.warnings > 0));
if (shouldFail) exitAfterStdoutFlush(1);
