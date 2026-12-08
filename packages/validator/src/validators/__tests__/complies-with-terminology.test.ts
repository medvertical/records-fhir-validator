import { getTerminologyHttpTransport } from '../terminology-http-transport.js';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StructureDefinitionLoader } from '../../core/structure-definition-loader.js';
import type { StructureDefinition } from '../../core/structure-definition-types.js';
import { CompliesWithValidator } from '../complies-with-validator.js';
import { TerminologyOperationCache } from '../terminology-operation-cache.js';
import { ValueSetCache } from '../valueset-cache.js';
import { ValueSetValidator } from '../valueset-validator.js';

const prefix = 'https://compliance.example.test/';
const system = prefix + 'CodeSystem/categories';
const expectedUrl = prefix + 'ValueSet/expected';
const actualUrl = prefix + 'ValueSet/actual';
const target = profile(prefix + 'StructureDefinition/target', expectedUrl);
const source = {
  ...profile(prefix + 'StructureDefinition/source', actualUrl),
  extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/structuredefinition-compliesWithProfile', valueCanonical: target.url }],
};

function profile(url: string, valueSet: string): StructureDefinition {
  return {
    resourceType: 'StructureDefinition', url, version: '1.0.0', name: 'ObservationProfile',
    type: 'Observation', status: 'active', kind: 'resource', abstract: false,
    snapshot: { element: [{ id: 'Observation', path: 'Observation' }, {
      id: 'Observation.status', path: 'Observation.status', binding: { valueSet: `${valueSet}|1.0.0`, strength: 'required' },
    }] },
  };
}

function validator(terminology: ValueSetValidator): CompliesWithValidator {
  return new CompliesWithValidator({ loadReferencedProfile: async () => target } as StructureDefinitionLoader, terminology);
}

const tempDirectories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempDirectories.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe('compliesWithProfile terminology evidence', () => {
  it.each([
    [['accepted'], 'pass', undefined],
    [['accepted', 'extra'], 'fail', 'cw-binding-valueset-not-subset'],
  ])('compares installed ValueSet definitions completed offline (%j)', async (actual, status, reason) => {
    const root = await mkdtemp(join(tmpdir(), 'records-cw-valuesets-'));
    tempDirectories.push(root);
    const packageDirectory = join(root, 'example.cw#1.0.0', 'package');
    await mkdir(packageDirectory, { recursive: true });
    await writeFile(join(packageDirectory, 'package.json'), JSON.stringify({
      name: 'example.cw', version: '1.0.0', fhirVersions: ['4.0.1'],
    }));
    for (const [name, codes] of [['expected', ['accepted', 'allowed']], ['actual', actual]] as const) {
      await writeFile(join(packageDirectory, `ValueSet-${name}.json`), JSON.stringify({
        resourceType: 'ValueSet', url: prefix + 'ValueSet/' + name, version: '1.0.0',
        compose: { include: [{ system, concept: codes.map(code => ({ code })) }] },
      }));
    }

    const terminology = new ValueSetValidator(new ValueSetCache(), new TerminologyOperationCache(), [root]);
    terminology.setResolutionConfig({ strategy: 'local-only', serverUrl: 'https://unused.example.test/fhir' });
    const requests = vi.spyOn(getTerminologyHttpTransport(), 'get').mockRejectedValue(new Error('Unexpected network request'));
    const [issue] = await validator(terminology).validate(source);
    expect(issue).toMatchObject({ details: { complianceStatus: status,
      reasons: reason ? [expect.objectContaining({ code: reason, path: 'Observation.status' })] : [] } });
    expect(requests).not.toHaveBeenCalled();
  });

  it.each([
    ['complete', 'pass'],
    ['partial', 'unknown'],
    ['wrong edition', 'unknown'],
    ['offline', 'unknown'],
  ])('requires the requested edition and a full remote expansion (%s)', async (scenario, status) => {
    const terminology = new ValueSetValidator(new ValueSetCache(), new TerminologyOperationCache(), []);
    terminology.setResolutionConfig({
      strategy: scenario === 'offline' ? 'local-only' : 'local-first',
      serverUrl: 'https://terminology.example.test/fhir',
    });
    const requests = vi.spyOn(getTerminologyHttpTransport(), 'get').mockImplementation(async (_url, config) => {
      const url = config?.params?.url;
      const contains = [{ system, code: 'accepted' }];
      if (url === expectedUrl && scenario !== 'partial') contains.push({ system, code: 'allowed' });
      return { data: {
        url, resourceType: 'ValueSet', version: scenario === 'wrong edition' ? '2.0.0' : '1.0.0',
        expansion: { total: scenario === 'partial' ? 2 : contains.length, contains },
      } };
    });
    const [issue] = await validator(terminology).validate(source);
    expect(issue).toMatchObject({ details: { complianceStatus: status } });
    if (scenario === 'offline') {
      expect(requests).not.toHaveBeenCalled();
    } else {
      expect(requests).toHaveBeenCalledTimes(2);
      expect(requests).toHaveBeenCalledWith('https://terminology.example.test/fhir/ValueSet/$expand',
        expect.objectContaining({ params: { url: expectedUrl, valueSetVersion: '1.0.0', _format: 'json' } }));
    }
  });
});
