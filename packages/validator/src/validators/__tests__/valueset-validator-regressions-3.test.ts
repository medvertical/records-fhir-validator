import { setProfileSource, type ProfileSourceContext } from '../../persistence';
import { ValueSetCache } from '../valueset-cache.js';
import { ValueSetPackageLoader } from '../valueset-package-loader.js';
import { ValueSetPackageResourceAccess } from '../valueset-package-resource-access.js';
import { clearPackageCanonicalIndex } from '../valueset-package-search.js';
import type { CodeSystem, ValueSet } from '../valueset-types';
import { ValueSetValidator } from '../valueset-validator';
import { createHash } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe("valueset-core-release-codesystems", () => {
  const RESOURCE_TYPES = 'http://hl7.org/fhir/resource-types';
  const THO_SYSTEM = 'http://terminology.hl7.org/CodeSystem/audit-entity-type';

  describe('core-namespace CodeSystems belong to their release', () => {
    const roots: string[] = [];

    afterEach(async () => {
      await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
    });

    async function loaderWithR4Core(): Promise<ValueSetPackageLoader> {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'records-core-release-'));
      roots.push(root);
      const packageDir = path.join(root, 'hl7.fhir.r4.core#4.0.1', 'package');
      await fs.mkdir(packageDir, { recursive: true });
      const codeSystem = (url: string, version: string, code: string) => JSON.stringify({
        resourceType: 'CodeSystem', url, version, status: 'active', content: 'complete', concept: [{ code }],
      });
      await fs.writeFile(path.join(packageDir, 'CodeSystem-resource-types.json'), codeSystem(RESOURCE_TYPES, '4.0.1', 'Patient'));
      await fs.writeFile(path.join(packageDir, 'CodeSystem-audit-entity-type.json'), codeSystem(THO_SYSTEM, '4.0.1', '2'));
      return new ValueSetPackageLoader(new ValueSetCache(), new ValueSetPackageResourceAccess([root]));
    }

    it('does not let R5 validation use a core system only R4 defines', async () => {
      const loader = await loaderWithR4Core();

      await expect(loader.loadCodeSystem(RESOURCE_TYPES, '5')).resolves.toBeNull();
      await expect(loader.loadCodeSystem(RESOURCE_TYPES, '4')).resolves.toMatchObject({ url: RESOURCE_TYPES });
    });

    it('keeps HL7 Terminology systems usable across releases', async () => {
      const loader = await loaderWithR4Core();

      await expect(loader.loadCodeSystem(THO_SYSTEM, '5')).resolves.toMatchObject({ url: THO_SYSTEM });
    });
  });
});

describe("valueset-publication-read-epoch", () => {
  const fixture=new URL('./fixtures/fhir-publication-context/',import.meta.url);
  const roots:string[]=[];
  const digest=(bytes:string)=>createHash('sha256').update(bytes).digest('hex');
  const read=(release:string,kind:string)=>readFileSync(new URL(`device-${release}-${kind}.json`,fixture),'utf8');
  async function harness(release:'r4'|'r5',route:'named'|'declared'|'scan') {
   const root=await fs.mkdtemp(path.join(os.tmpdir(),'records-publication-read-epoch-'));roots.push(root);
   const version=release==='r4'?'4.0.1':'5.0.0';const directory=path.join(root,`hl7.fhir.${release}.core#${version}`,'package');await fs.mkdir(directory,{recursive:true});
   const filename=route==='scan'?'ValueSet-unconventional-device.json':'ValueSet-device-nametype.json';
   await fs.writeFile(path.join(directory,filename),read(release,'valueset'));
   const manifestPath=path.join(directory,'package.json');const originalManifest=read(release,'manifest');await fs.writeFile(manifestPath,originalManifest);
   if (route==='declared') await fs.writeFile(path.join(directory,'.index.json'),JSON.stringify({files:[{filename,resourceType:'ValueSet',url:'http://hl7.org/fhir/ValueSet/device-nametype',version}]}));
   const access=new ValueSetPackageResourceAccess([root]);const loader=new ValueSetPackageLoader(new ValueSetCache(),access);
   const valueSet=route==='scan'?await access.findByCanonicalScan('http://hl7.org/fhir/ValueSet/device-nametype','ValueSet',undefined,version):await loader.loadValueSetResource(`http://hl7.org/fhir/ValueSet/device-nametype|${version}`);
   expect(valueSet).not.toBeNull();return {access,loader,valueSet:valueSet!,manifestPath,originalManifest,version};
  }
  afterEach(async()=>{clearPackageCanonicalIndex();await Promise.all(roots.splice(0).map(root=>fs.rm(root,{recursive:true,force:true})));});
  describe('cached ValueSet publication belongs to its actual read epoch',()=>{
   it.each((['r4','r5'] as const).flatMap(release=>(['named','declared','scan'] as const).flatMap(route=>[false,true].map(priorGet=>({release,route,priorGet})))))('$release $route changed manifest after prior attestation $priorGet',async ({release,route,priorGet})=>{
    const h=await harness(release,route);const original=release==='r4'?'R4':'R5';const other=release==='r4'?'5.0.0':'4.0.1';
    if(priorGet) expect((await h.access.getPublicationContext(h.valueSet))?.fhirVersion).toBe(original);
    const changed={...JSON.parse(h.originalManifest),fhirVersions:[other]};await fs.writeFile(h.manifestPath,JSON.stringify(changed));
    const origin=await h.access.getPublicationContext(h.valueSet);
    expect(origin?.fhirVersion).toBeUndefined();
    expect(origin?.packageManifestSha256).toBe(digest(h.originalManifest));
    await fs.writeFile(h.manifestPath,h.originalManifest);
    expect((await h.access.getPublicationContext(h.valueSet))?.fhirVersion).toBe(original);
   });
   it.each(['r4','r5'] as const)('%s must not upgrade absent original metadata using a new manifest',async release=>{
    const h=await harness(release,'named');await fs.rm(h.manifestPath);
    // A cold read after absence is a new object; restore metadata only afterwards.
    const cold=await h.access.findInPackages('http://hl7.org/fhir/ValueSet/device-nametype',['ValueSet-device-nametype.json'],undefined,h.version);
    await fs.writeFile(h.manifestPath,h.originalManifest);
    const origin=await h.access.getPublicationContext(cold!);expect(origin?.fhirVersion).toBeUndefined();expect(origin?.packageManifestSha256).toBeUndefined();
   });
   it.each(['r4','r5'] as const)('%s retains source SHA separately from malformed replacement',async release=>{
    const h=await harness(release,'named');await fs.writeFile(h.manifestPath,'{');
    const origin=await h.access.getPublicationContext(h.valueSet);expect(origin?.fhirVersion).toBeUndefined();expect(origin?.packageManifestSha256).toBe(digest(h.originalManifest));
   });
   it('does not let a returned declaration array mutate the origin of a later get',async()=>{
    const h=await harness('r4','named');const first=(await h.access.getPublicationContext(h.valueSet))!;first.declaredFhirVersions[0]='5.0.0';
    expect((await h.access.getPublicationContext(h.valueSet))?.declaredFhirVersions).toEqual(['4.0.1']);
   });
  });
});

describe("valueset-validator-host-packages", () => {
  const VS_URL = 'https://example.test/ValueSet/person-relationship-type';
  const CS_URL = 'https://example.test/CodeSystem/relationship-role';

  const relationshipValueSet: ValueSet = {
      resourceType: 'ValueSet',
      url: VS_URL,
      version: '2.1.0',
      status: 'active',
      compose: { include: [{ system: CS_URL }] },
  };

  const relationshipCodeSystem: CodeSystem = {
      resourceType: 'CodeSystem',
      url: CS_URL,
      version: '1.0.0',
      status: 'active',
      content: 'complete',
      concept: [{ code: 'N', display: 'Next-of-Kin' }, { code: 'C', display: 'Emergency Contact' }],
  };

  const originalPackageCachePath = process.env.FHIR_PACKAGE_CACHE_PATH;
  let emptyCacheDir: string;

  beforeEach(async () => {
      emptyCacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'records-empty-cache-'));
      process.env.FHIR_PACKAGE_CACHE_PATH = emptyCacheDir;
  });

  afterEach(async () => {
      setProfileSource({});
      if (originalPackageCachePath === undefined) delete process.env.FHIR_PACKAGE_CACHE_PATH;
      else process.env.FHIR_PACKAGE_CACHE_PATH = originalPackageCachePath;
      await fs.rm(emptyCacheDir, { recursive: true, force: true });
  });

  function tenantPackages(organizationId: number) {
      const findCanonicalResource = vi.fn(async (
          url: string,
          resourceType: string,
          _version: string | undefined,
          context?: ProfileSourceContext,
      ) => {
          if (context?.organizationId !== organizationId) return null;
          if (resourceType === 'ValueSet' && url === VS_URL) return relationshipValueSet;
          if (resourceType === 'CodeSystem' && url === CS_URL) return relationshipCodeSystem;
          return null;
      });
      setProfileSource({ findCanonicalResource });
      return findCanonicalResource;
  }

  function localOnlyValidator(): ValueSetValidator {
      const validator = new ValueSetValidator();
      validator.setResolutionConfig({ strategy: 'local-only' });
      return validator;
  }

  describe('bindings against an installed package no terminology server knows', () => {
      it('stays unverified while the runtime is not bound to a tenant', async () => {
          const host = tenantPackages(7);
          const validator = localOnlyValidator();

          await expect(validator.resolveCodeBindingForBinding('N', CS_URL, VS_URL, 'extensible', 'R4'))
              .resolves.toBe('unverified');
          expect(host).not.toHaveBeenCalled();
      });

      it('verifies the code from the tenant packages once the scope is bound, discarding earlier misses', async () => {
          const host = tenantPackages(7);
          const validator = localOnlyValidator();
          await expect(validator.resolveCodeBindingForBinding('N', CS_URL, VS_URL, 'extensible', 'R4'))
              .resolves.toBe('unverified');

          validator.setSourceContext({ organizationId: 7, fhirVersion: 'R4' });

          await expect(validator.resolveCodeBindingForBinding('N', CS_URL, VS_URL, 'extensible', 'R4'))
              .resolves.toBe('valid');
          await expect(validator.resolveCodeBindingForBinding('X', CS_URL, VS_URL, 'extensible', 'R4'))
              .resolves.toBe('invalid');
          expect(host).toHaveBeenCalledWith(
              VS_URL, 'ValueSet', undefined, expect.objectContaining({ organizationId: 7 }),
          );
      });

      it('does not answer one tenant from another tenant\'s packages', async () => {
          tenantPackages(7);
          const validator = localOnlyValidator();
          validator.setSourceContext({ organizationId: 8, fhirVersion: 'R4' });

          await expect(validator.resolveCodeBindingForBinding('N', CS_URL, VS_URL, 'extensible', 'R4'))
              .resolves.toBe('unverified');
      });
  });
});
