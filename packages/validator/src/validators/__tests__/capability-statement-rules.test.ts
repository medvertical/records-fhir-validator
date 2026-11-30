import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateCapabilityStatementSearchParams } from '../capability-statement-rules';

const packageDirectories = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../valueset-package-resource-access.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../valueset-package-resource-access.js')>();
  return { ...actual, resolveValueSetPackageDirectories: () => {
    packageDirectories.calls++;
    return actual.resolveValueSetPackageDirectories();
  } };
});

// Core example CapabilityStatement/measure-processor declares Measure's
// version search parameter as a string; the core definition makes it a token.
const statement = (searchParam: Array<Record<string, unknown>>) => ({
  resourceType: 'CapabilityStatement',
  rest: [{ mode: 'server', resource: [{ type: 'Measure', searchParam }] }],
});
const MEASURE_VERSION = 'http://hl7.org/fhir/SearchParameter/Measure-version';
const definitions: Record<string, Record<string, unknown>> = {
  [MEASURE_VERSION]: { resourceType: 'SearchParameter', url: MEASURE_VERSION, version: '4.0.1', type: 'token' },
};

describe('CapabilityStatement search parameters', () => {
  const roots: string[] = [];
  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  it('holds a search parameter to the type of the SearchParameter it names', async () => {
    const lookup = vi.fn(async (canonical: string) => definitions[canonical] ?? null);

    const issues = await validateCapabilityStatementSearchParams(statement([
      { name: 'title', definition: 'http://hl7.org/fhir/SearchParameter/Measure-title', type: 'string' },
      { name: 'version', definition: MEASURE_VERSION, type: 'string' },
      { name: 'version-again', definition: MEASURE_VERSION, type: 'token' },
      { name: 'no-definition', type: 'string' },
    ]), 'R4', lookup);

    expect(issues).toEqual([expect.objectContaining({
      severity: 'error',
      code: 'capabilitystatement-searchparam-type-mismatch',
      path: 'CapabilityStatement.rest[0].resource[0].searchParam[1]',
      message: `Type mismatch - SearchParameter '${MEASURE_VERSION}|4.0.1' type is token, but type here is string`,
    })]);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('reads definitions from the local packages by the file their id names', async () => {
    const root = await mkdtemp(join(tmpdir(), 'capability-statement-'));
    roots.push(root);
    const packageDir = join(root, 'hl7.fhir.r4.core#4.0.1', 'package');
    await mkdir(packageDir, { recursive: true });
    await writeFile(join(packageDir, 'package.json'), JSON.stringify({ name: 'hl7.fhir.r4.core', version: '4.0.1' }));
    await writeFile(join(packageDir, 'SearchParameter-Measure-version.json'), JSON.stringify(definitions[MEASURE_VERSION]));
    vi.stubEnv('FHIR_PACKAGE_CACHE_PATH', root);

    const issues = await validateCapabilityStatementSearchParams(
      statement([{ name: 'version', definition: MEASURE_VERSION, type: 'string' }]),
      'R4',
    );

    expect(issues.map(issue => issue.code)).toEqual(['capabilitystatement-searchparam-type-mismatch']);
  });
});

it('resolves each canonical once while reporting every mismatched occurrence in input order', async () => {
  const missing = 'https://example.org/SearchParameter/unavailable';
  const lookup = vi.fn(async (url: string) => {
    if (url === missing) throw new Error('unreadable');
    return definitions[url] ?? null;
  });
  const mismatch = { definition: MEASURE_VERSION, type: 'string' };
  const resource = {
    resourceType: 'CapabilityStatement',
    rest: [
      { resource: [{ searchParam: [mismatch, { definition: missing }, mismatch] }] },
      { resource: [{}, { searchParam: [{ definition: missing }, mismatch] }] },
    ],
  };
  const issues = await validateCapabilityStatementSearchParams(resource, 'R4', lookup);
  expect(lookup.mock.calls).toEqual([[MEASURE_VERSION], [missing]]);
  expect(issues.map(issue => issue.path)).toEqual([
    'CapabilityStatement.rest[0].resource[0].searchParam[0]',
    'CapabilityStatement.rest[0].resource[0].searchParam[2]',
    'CapabilityStatement.rest[1].resource[1].searchParam[1]',
  ]);
});

it('checks each occurrence before asking the lookup for the next definition', async () => {
  const shared = { url: '', type: '' };
  const lookup = async (url: string) => Object.assign(shared, { url, type: url.endsWith('/a') ? 'string' : 'token' });
  const issues = await validateCapabilityStatementSearchParams(statement([
    { definition: 'https://example.org/a', type: 'string' },
    { definition: 'https://example.org/b', type: 'token' },
  ]), 'R4', lookup);
  expect(issues).toEqual([]);
});

it('looks for installed packages only when validating a CapabilityStatement', async () => {
  packageDirectories.calls = 0;
  expect(await validateCapabilityStatementSearchParams({ resourceType: 'Patient' }, 'R4')).toEqual([]);
  expect(packageDirectories.calls).toBe(0);
  expect(await validateCapabilityStatementSearchParams(statement([]), 'R4')).toEqual([]);
  expect(packageDirectories.calls).toBe(1);
});
