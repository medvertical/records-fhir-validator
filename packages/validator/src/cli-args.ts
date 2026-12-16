import { splitPatterns } from './cli-file-matching.js';
import type { CliOptions } from './cli-types.js';
import type { PublicFhirVersion } from './index.js';
import { isSafePackageId, isSafePackageVersion } from './package/package-artifact-policy.js';
import { isCalendarDate } from './validators/profile-business-date.js';

export function usage(): string {
  return `Usage:
  records-fhir-validator <file-or-folder... | -> [options]

Options:
  --profile-url <url>       Validate every resource against this canonical profile.
  --tx-server <url>         FHIR terminology server base URL for local-first lookups.
  --package-cache <path>    Use this cache for all packages, including FHIR core.
  --ig <id#version>         Pin an installed IG package. Repeatable.
  --lockfile <file>         Load pinned IG package versions from a .records-lock.json file.
  --advisor <file>          Apply advisor/suppression rules (AdvisorRule, HL7 advisor.json, Firely QC, gematik JSON).
  --pack <file>             Apply a CompiledValidationPack (.json or .zip) with full policy, pins, and OR-routing.
  --validation-date <date>  Simulate validation at YYYY-MM-DD for dated pack dependencyLists (time-travel QA).
  --stdin                   Read a single FHIR JSON or XML resource from stdin (same as passing '-').
  --offline                Disable package downloads and remote terminology.
  --persist-terminology-index  Write the terminology index into the package cache.
  --workers <n>             Number of worker threads for multi-file validation (1-16). Default: 1.
  --fhir-version <version>  R4, R4B, R5, or R6. Default: R4.
  --fail-on <level>         error, warning, or none. Default: error.
  --format <format>         text, json, sarif, or operation-outcome. Default: text.
  --output <file>           Write validation output to a file instead of stdout.
  --summary-only            Print only aggregate counts; omit per-issue output.
  --include <glob>          Include matching FHIR inputs. Repeatable.
                            Default: **/*.json, **/*.xml, **/*.ndjson.
  --exclude <glob>          Exclude matching FHIR inputs. Repeatable.
  -h, --help                Show this help.

Exit codes:
  0  Validation completed and did not meet the fail threshold.
  1  Validation completed and met --fail-on threshold.
  2  Invalid CLI input, unreadable paths, no matched FHIR inputs, or output write failure.

Examples:
  npx -p @records-fhir/validator records-fhir-validator ./patient.json
  npx -p @records-fhir/validator records-fhir-validator ./patient.xml
  npx -p @records-fhir/validator records-fhir-validator ./fixtures --format=sarif --output results.sarif
  cat ./patient.json | npx -p @records-fhir/validator records-fhir-validator --stdin`;
}

function readOption(args: string[], index: number): [string | undefined, number] {
  const current = args[index];
  const eq = current.indexOf('=');
  if (eq >= 0) return [current.slice(eq + 1), index];
  return [args[index + 1], index + 1];
}

function parseTxServerValue(value: string): string {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (!url || !/^https?:\/\//i.test(value) || url.username || url.password || /[?#]/.test(value)) {
    throw new Error('--tx-server requires an HTTP(S) base URL without credentials, query or fragment');
  }
  return url.href.replace(/\/+$/, '');
}

function parseIgEntry(value: string, existing?: Record<string, string>): Record<string, string> {
  const [id, version, extra] = value.split('#');
  if (!id || !version || extra !== undefined || !isSafePackageId(id) || !isSafePackageVersion(version)) {
    throw new Error('--ig requires an installed package in <id#version> form');
  }
  const installedVersion = existing && Object.hasOwn(existing, id) ? existing[id] : undefined;
  if (installedVersion && installedVersion !== version) throw new Error(`Conflicting --ig versions for ${id}`);
  return { ...existing, [id]: version };
}

function parseWorkersValue(value: string | undefined): number {
  if (!value || !/^\d+$/.test(value)) {
    throw new Error('--workers must be an integer between 1 and 16');
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 16) {
    throw new Error('--workers must be an integer between 1 and 16');
  }
  return parsed;
}

function readRequiredPathOption(args: string[], index: number, flag: string, label = 'a file path'): [string, number] {
  const [value, nextIndex] = readOption(args, index);
  if (!value || value.startsWith('--')) throw new Error(`${flag} requires ${label}`);
  return [value, nextIndex];
}

function parseValueOption(args: string[], index: number, options: CliOptions): number | null {
  const arg = args[index];
  if (arg.startsWith('--profile-url')) {
    const [value, nextIndex] = readOption(args, index);
    if (!value) throw new Error('--profile-url requires a value');
    options.profileUrl = value;
    return nextIndex;
  }
  if (arg === '--tx-server' || arg.startsWith('--tx-server=')) {
    const [value = '', nextIndex] = readOption(args, index);
    options.txServer = parseTxServerValue(value);
    return nextIndex;
  }
  if (arg === '--package-cache' || arg.startsWith('--package-cache=')) {
    const [value, nextIndex] = readRequiredPathOption(args, index, '--package-cache', 'a path');
    options.packageCache = value;
    return nextIndex;
  }
  if (arg === '--ig' || arg.startsWith('--ig=')) {
    const [value = '', nextIndex] = readOption(args, index);
    options.igs = parseIgEntry(value, options.igs);
    return nextIndex;
  }
  if (arg === '--lockfile' || arg.startsWith('--lockfile=')) {
    const [value, nextIndex] = readRequiredPathOption(args, index, '--lockfile');
    options.lockfile = value;
    return nextIndex;
  }
  if (arg === '--advisor' || arg.startsWith('--advisor=')) {
    const [value, nextIndex] = readRequiredPathOption(args, index, '--advisor');
    options.advisor = value;
    return nextIndex;
  }
  if (arg === '--pack' || arg.startsWith('--pack=')) {
    const [value, nextIndex] = readRequiredPathOption(args, index, '--pack');
    options.pack = value;
    return nextIndex;
  }
  if (arg === '--validation-date' || arg.startsWith('--validation-date=')) {
    const [value, nextIndex] = readOption(args, index);
    if (!value || !isCalendarDate(value)) {
      throw new Error('--validation-date requires a valid YYYY-MM-DD calendar date');
    }
    options.validationDate = value;
    return nextIndex;
  }
  if (arg === '--workers' || arg.startsWith('--workers=')) {
    const [value, nextIndex] = readOption(args, index);
    options.workers = parseWorkersValue(value);
    return nextIndex;
  }
  return null;
}

function parseOutputAndFilterOption(args: string[], index: number, options: CliOptions): number | null {
  const arg = args[index];
  if (arg.startsWith('--fhir-version')) {
    const [value, nextIndex] = readOption(args, index);
    if (!['R4', 'R4B', 'R5', 'R6'].includes(value || '')) {
      throw new Error('--fhir-version must be one of: R4, R4B, R5, R6');
    }
    options.fhirVersion = value as PublicFhirVersion;
    return nextIndex;
  }
  if (arg.startsWith('--fail-on')) {
    const [value, nextIndex] = readOption(args, index);
    if (!['error', 'warning', 'none'].includes(value || '')) {
      throw new Error('--fail-on must be one of: error, warning, none');
    }
    options.failOn = value as CliOptions['failOn'];
    return nextIndex;
  }
  if (arg.startsWith('--format')) {
    const [value, nextIndex] = readOption(args, index);
    if (!['text', 'json', 'sarif', 'operation-outcome'].includes(value || '')) {
      throw new Error('--format must be one of: text, json, sarif, operation-outcome');
    }
    options.format = value as CliOptions['format'];
    return nextIndex;
  }
  if (arg.startsWith('--output')) {
    const [value, nextIndex] = readOption(args, index);
    if (!value) throw new Error('--output requires a value');
    options.output = value;
    return nextIndex;
  }
  if (arg.startsWith('--include')) {
    const [value, nextIndex] = readOption(args, index);
    if (!value) throw new Error('--include requires a value');
    options.include.push(...splitPatterns(value));
    return nextIndex;
  }
  if (arg.startsWith('--exclude')) {
    const [value, nextIndex] = readOption(args, index);
    if (!value) throw new Error('--exclude requires a value');
    options.exclude.push(...splitPatterns(value));
    return nextIndex;
  }
  return null;
}

export function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = {
    paths: [],
    fhirVersion: 'R4',
    failOn: 'error',
    format: 'text',
    summaryOnly: false,
    include: [],
    exclude: [],
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-h' || arg === '--help') {
      console.log(usage());
      process.exit(0);
    }
    if (arg === '--stdin' || arg === '-') {
      options.stdin = true;
      continue;
    }
    if (arg === '--offline') {
      options.offline = true;
      continue;
    }
    if (arg === '--persist-terminology-index') {
      options.persistTerminologyIndex = true;
      continue;
    }
    if (arg === '--summary-only') {
      options.summaryOnly = true;
      continue;
    }
    const nextIndex = parseValueOption(args, i, options) ?? parseOutputAndFilterOption(args, i, options);
    if (nextIndex !== null) {
      i = nextIndex;
      continue;
    }
    if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
    options.paths.push(arg);
  }

  if (options.offline && options.txServer) throw new Error('--offline and --tx-server cannot be combined');
  if (options.paths.length === 0 && !options.stdin) throw new Error('At least one file or folder path is required');
  return options;
}
