import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { parseArgs, usage } from './cli-args.js';
import { extractPackPackagePins, loadAdvisorRulesFromFile, loadCompiledPackArchive, loadLockfilePackagePins } from './cli-config-loaders.js';
import { renderCliOutput } from './cli-renderer.js';
import { findInputFiles, runValidation, runValidationFromContent } from './cli-runner.js';
import type { CliOptions } from './cli-worker-pool.js';
import { setEngineLogger } from './logger.js';
import { PackageInstallationStore } from './package/package-installation-store.js';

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
  let skipCacheCheckForEmbeddedPack = false;
  if (options.pack) {
    options.pack = resolve(options.pack);
    const loadedPack = await loadCompiledPackArchive(options.pack, options.packageCache);
    if (loadedPack.packageViewDir) {
      skipCacheCheckForEmbeddedPack = true;
    } else {
      const packPins = extractPackPackagePins(loadedPack.pack);
      options.igs = { ...packPins, ...(options.igs ?? {}) };
    }
  }
  if (options.advisor) {
    options.advisor = resolve(options.advisor);
    loadAdvisorRulesFromFile(options.advisor);
  }
  if (options.igs && !skipCacheCheckForEmbeddedPack) {
    const cache = new PackageInstallationStore(process.env.FHIR_PACKAGE_CACHE_PATH ?? resolve(homedir(), '.fhir', 'packages'));
    for (const [id, version] of Object.entries(options.igs)) {
      if (!await cache.findInstalledPackage(id, version)) throw new Error(`IG package is not installed: ${id}#${version}`);
    }
  }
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

if (options.txServer || options.offline) {
  const { recordsValidator } = await import('./index.js');
  await recordsValidator.configureTerminologyResolution({
    strategy: options.offline ? 'local-only' : 'local-first',
    serverUrl: options.txServer,
    reportUnverifiedBindings: true,
    strictUnverifiedRequiredBindings: true,
  });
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

const { summary, results } = options.stdin && files.length === 0
  ? await runValidationFromContent(await readBoundedStdin(MAX_CLI_STDIN_BYTES), '<stdin>', options)
  : await runValidation(files, options);
const rendered = renderCliOutput(summary, results, options);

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

if (options.failOn === 'error' && summary.errors > 0) process.exit(1);
if (options.failOn === 'warning' && (summary.errors > 0 || summary.warnings > 0)) process.exit(1);
