import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ValueSetPackageResourceAccess } from '../valueset-package-resource-access';
import { ValueSetPackageLoader } from '../valueset-package-loader';
import { ValueSetCache } from '../valueset-cache';
import { pinBindingToDependencyPins } from '../../core/executors/terminology-binding-dependency-pins';

const tempDirs: string[] = [];

function writePkg(root: string, name: string, version: string, deps: Record<string, string>, files: Record<string, object>): void {
  const dir = join(root, `${name}#${version}`, 'package');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version, fhirVersions: ['4.0.1'], dependencies: deps }));
  for (const [file, content] of Object.entries(files)) {
    writeFileSync(join(dir, file), JSON.stringify(content));
  }
}

describe('ValueSetPackageLoader transitive closure resolution', () => {
  afterEach(() => {
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it('resolves a ValueSet CodeSystem along a multi-hop package dependency closure', async () => {
    const store = mkdtempSync(join(tmpdir(), 'vs-closure-'));
    tempDirs.push(store);

    const csUrl = 'http://hl7.org/fhir/test/CodeSystem/transitive-cs';
    const vsUrl = 'http://hl7.org/fhir/test/ValueSet/transitive-vs';

    writePkg(store, 'example.base', '0.1.0', {}, {
      'CodeSystem-transitive-cs.json': {
        resourceType: 'CodeSystem', url: csUrl, version: '0.1.0', status: 'active', content: 'complete',
        concept: [{ code: 'v1-code' }],
      },
    });
    writePkg(store, 'example.base', '0.2.0', {}, {
      'CodeSystem-transitive-cs.json': {
        resourceType: 'CodeSystem', url: csUrl, version: '0.2.0', status: 'active', content: 'complete',
        concept: [{ code: 'v2-code' }],
      },
    });
    writePkg(store, 'example.mid', '0.1.0', { 'example.base': '0.1.0' }, {});
    writePkg(store, 'example.top', '0.1.0', { 'example.mid': '0.1.0' }, {
      'ValueSet-transitive-vs.json': {
        resourceType: 'ValueSet', url: vsUrl, version: '0.1.0', status: 'active',
        compose: { include: [{ system: csUrl }] },
      },
    });

    const loader = new ValueSetPackageLoader(new ValueSetCache(), new ValueSetPackageResourceAccess([store]));
    const codes = await loader.loadValueSet(vsUrl, 'R4');

    expect(codes).toContain('v1-code');
    expect(codes).not.toContain('v2-code');

    const unenumerable = await loader.getUnenumerableSystemIncludes(vsUrl, 'R4');
    expect(unenumerable).toEqual([]);
    const systems = await loader.getComposeSystems(vsUrl, 'R4');
    expect(systems).toEqual([csUrl]);
    const filters = await loader.getIncludeConceptFilters(vsUrl, 'R4');
    expect(filters).toEqual([]);
  });

  it('pins bindings for an unpackaged derived profile via its packaged baseDefinition provenance', async () => {
    const store = mkdtempSync(join(tmpdir(), 'vs-base-prov-'));
    tempDirs.push(store);

    const vsUrl = 'http://hl7.org/fhir/test/ValueSet/base-prov-vs';
    const baseProfileUrl = 'http://hl7.org/fhir/test/StructureDefinition/base-profile';

    writePkg(store, 'example.dep', '0.1.0', {}, {
      'ValueSet-base-prov-vs.json': {
        resourceType: 'ValueSet', url: vsUrl, version: '0.1.0', status: 'active',
      },
    });
    writePkg(store, 'example.dep', '0.2.0', {}, {
      'ValueSet-base-prov-vs.json': {
        resourceType: 'ValueSet', url: vsUrl, version: '0.2.0', status: 'active',
      },
    });
    writePkg(store, 'example.wrapper', '0.1.0', { 'example.dep': '0.1.0' }, {
      'StructureDefinition-base-profile.json': {
        resourceType: 'StructureDefinition', url: baseProfileUrl, version: '0.1.0', status: 'active',
        kind: 'resource', abstract: false, type: 'Observation',
      },
    });

    const externalChildProfile = {
      url: 'http://hl7.org/fhir/test/StructureDefinition/external-child',
      version: '0.1.0',
      baseDefinition: baseProfileUrl,
    };
    const pinned = await pinBindingToDependencyPins(
      { strength: 'required' as const, valueSet: vsUrl },
      externalChildProfile,
      'R4',
      [store],
    );
    expect(pinned?.valueSet).toBe(`${vsUrl}|0.1.0`);
  });
});
