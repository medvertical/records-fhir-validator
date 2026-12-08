import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getTerminologyHttpTransport } from '../../../validators/terminology-http-transport.js';
import { TerminologyExecutor } from '../terminology-executor.js';
import { ValueSetValidator } from '../../../validators/valueset-validator.js';
import { ValueSetCache } from '../../../validators/valueset-cache.js';
import { ValueSetPackageResourceAccess } from '../../../validators/valueset-package-resource-access.js';
import { DEFAULT_RESOLUTION_CONFIG } from '../../../validators/valueset-types.js';
import type { StructureDefinition } from '../../structure-definition-types.js';
import type { ProfileSourceContext } from '../../../persistence/index.js';
import type { ValidationIssue } from '@records-fhir/validation-types';

const system = 'urn:iso:std:iso:3166';
const endpoint = 'https://tx.example.test/fhir/r4';
const definition: StructureDefinition = {
  resourceType: 'StructureDefinition', id: 'Patient', url: 'https://profiles.example.test/Patient',
  name: 'Patient', status: 'active', kind: 'resource', abstract: false, type: 'Patient', derivation: 'constraint',
  snapshot: { element: [{ id: 'Patient', path: 'Patient' }] },
};
const coding = (code = 'DE', version = '2024') => ({ system, code, version });
const resource = (code = 'DE') => ({ resourceType: 'Patient', extension: [
  { url: 'https://profiles.example.test/nationality', valueCodeableConcept: { coding: [coding(code)] } },
] });
const parameters = (result: boolean) => ({ resourceType: 'Parameters', parameter: [
  { name: 'result', valueBoolean: result }, { name: 'system', valueUri: system },
  { name: 'version', valueString: '2024' },
] });
const incomplete = (issues: ValidationIssue[]) => issues.some(issue =>
  typeof issue.details === 'object' && issue.details !== null && issue.details.validationComplete === false);
let catalog: string;
let getter: ReturnType<typeof vi.spyOn>;
beforeAll(async () => { catalog = await mkdtemp(join(tmpdir(), 'records-deep-authority-')); });
beforeEach(() => {
  vi.spyOn(ValueSetPackageResourceAccess.prototype, 'getPackageDirectories').mockReturnValue([catalog]);
  getter = vi.spyOn(getTerminologyHttpTransport(), 'get').mockRejectedValue(new Error('Unexpected request'));
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => { await rm(catalog, { recursive: true, force: true }); });
function validator() {
  const values = new ValueSetValidator(new ValueSetCache(), undefined, [catalog]);
  values.setResolutionConfig({ strategy: 'local-first', serverUrl: endpoint, servers: [{
    id: 'iso-authority', url: endpoint, enabled: true, fhirVersions: ['R4'], preferredSystems: [system],
  }], serverDelegation: { ...DEFAULT_RESOLUTION_CONFIG.serverDelegation!, validateCodes: true, expandValueSets: false } });
  return values;
}
async function execute(values = validator(), body: unknown = resource(), context?: ProfileSourceContext) {
  return new TerminologyExecutor(values).validate({ resource: body, structureDef: definition,
    getValueAtPath: () => undefined, fhirVersion: 'R4', sourceContext: context });
}

describe('owning deep Coding online authority', () => {
  it.each([true, false])('uses its own actual remote result %s', async accepted => {
    getter.mockResolvedValue({ data: parameters(accepted), status: 200, headers: {} });
    const body = resource(accepted ? 'DE' : 'NOT-A-COUNTRY');
    const original = JSON.stringify(body);
    const issues = await execute(validator(), body);
    expect(incomplete(issues)).toBe(false);
    expect(issues.some(issue => issue.code === 'terminology-code-invalid')).toBe(!accepted);
    expect(getter).toHaveBeenCalledExactlyOnceWith(endpoint + '/CodeSystem/$validate-code', expect.objectContaining({
      params: expect.objectContaining({ url: system, code: accepted ? 'DE' : 'NOT-A-COUNTRY', version: '2024' }),
    }));
    expect(JSON.stringify(body)).toBe(original);
  });

  it.each(['offline', 'delegation-disabled', 'snapshot', 'wrong-release', 'disabled-server', 'unconfigured'] as const)(
    'preserves the %s boundary without a network request', async boundary => {
      const values = validator();
      const config = values.getResolutionConfig();
      if (boundary === 'offline') config.strategy = 'local-only';
      if (boundary === 'delegation-disabled') config.serverDelegation!.validateCodes = false;
      if (boundary === 'wrong-release') config.servers![0].fhirVersions = ['R5'];
      if (boundary === 'disabled-server') config.servers![0].enabled = false;
      if (boundary === 'unconfigured') config.servers![0].preferredSystems = [];
      values.setResolutionConfig(config);
      const context = boundary === 'snapshot' ? { fhirVersion: 'R4' as const, terminologySnapshotSha256: 'a'.repeat(64) } : undefined;
      const issues = await execute(values, resource(), context);
      expect(incomplete(issues)).toBe(true);
      expect(issues.some(issue => issue.severity === 'error')).toBe(false);
      expect(getter).not.toHaveBeenCalled();
    },
  );

  it.each(['failure', 'unresolved', 'conflicting-results'] as const)('keeps %s unverified', async response => {
    if (response === 'failure') getter.mockRejectedValue(new Error('Synthetic outage'));
    else getter.mockResolvedValue({ status: 200, headers: {}, data: response === 'unresolved'
      ? { resourceType: 'Parameters', parameter: [] }
      : { ...parameters(true), parameter: [...parameters(true).parameter, { name: 'result', valueBoolean: false }] } });
    const issues = await execute();
    expect(incomplete(issues)).toBe(true);
    expect(issues.some(issue => issue.severity === 'error')).toBe(false);
  });

  it('does not use a root receipt or make an out-of-context request for an embedded resource', async () => {
    getter.mockResolvedValue({ data: parameters(true), status: 200, headers: {} });
    const issues = await execute(validator(), { resourceType: 'Patient', contained: [resource()] });
    expect(incomplete(issues)).toBe(true);
    expect(getter).not.toHaveBeenCalled();
  });

  it('preserves local complete authority without consulting the online service', async () => {
    const values = validator();
    values.registerExternalTerminologyResource({ resourceType: 'CodeSystem', url: system, status: 'active',
      version: '2024', content: 'complete', concept: [{ code: 'DE' }] }, 'R4');
    expect(incomplete(await execute(values))).toBe(false);
    expect(getter).not.toHaveBeenCalled();
  });

  it('keeps operational metadata tags outside clinical code membership requests', async () => {
    expect(incomplete(await execute(validator(), { resourceType: 'Patient', meta: { tag: [coding()] } }))).toBe(false);
    expect(getter).not.toHaveBeenCalled();
  });
});
