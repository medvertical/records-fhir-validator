import { DEFAULT_ENGINE_VALIDATION_SETTINGS_R4 as DEFAULT_VALIDATION_SETTINGS_R4, type ValidationIssue } from '@records-fhir/validation-types';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TerminologyExecutor } from '../executors/terminology-executor';
import { getValueAtPath } from '../validation-utils';
import { createValidatorCoreRuntime } from '../validator-engine-components';
import { resolveRecordsValidatorConfig } from '../validator-engine-config';
import { RecordsValidator } from '../validator-engine';
import { clearCanonicalPinCaches, lookupProfilePackageProvenance } from '../../package/canonical-pin-context';
import { createFilesystemProfileSource } from '../../persistence/filesystem-profile-source';
import { setProfileSource } from '../../persistence';
import { createValidationDependencySnapshot } from '../../validation-dependency-snapshot';
import { validateExtensionValueElements } from '../../validators/extension-value-profile-validation';
import { validateComplexTypeSubElement } from '../../validators/valueset-validator';

describe("captured-profile-package-origin", () => {
  const profileUrl = 'https://example.test/StructureDefinition/CapturedPatient';
  const valueSetUrl = 'https://example.test/ValueSet/captured-gender';
  const system = 'https://example.test/CodeSystem/captured-gender';
  const roots: string[] = [];
  afterEach(async () => {
    setProfileSource({}); clearCanonicalPinCaches();
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  interface FixtureResource extends Record<string, unknown> { resourceType: string; id: string; url: string; version: string }
  async function writePackage(root: string, name: string, version: string, resources: FixtureResource[], dependencies = {}) {
    const folder = join(root, `${name}#${version}`, 'package'); await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'package.json'), JSON.stringify({ name, version, fhirVersions: ['4.0.1'], dependencies }));
    await Promise.all(resources.map(resource => writeFile(join(folder, `${resource.resourceType}-${resource.id}.json`), JSON.stringify(resource))));
    await writeFile(join(folder, '.index.json'), JSON.stringify({ 'index-version': 2, files: resources.map(resource => ({
      resourceType: resource.resourceType, url: resource.url, version: resource.version,
      filename: `${resource.resourceType}-${resource.id}.json`,
    })) }));
  }
  async function fixture(closed = false) {
    const root = await mkdtemp(join(tmpdir(), 'records-captured-origin-')); roots.push(root);
    const elements = [{ id: 'Patient', path: 'Patient', min: 0, max: '*' },
      { id: 'Patient.gender', path: 'Patient.gender', min: 0, max: '1', type: [{ code: 'code' }] }];
    const definition = { resourceType: 'StructureDefinition', id: 'CapturedPatient', url: profileUrl, version: '7.0.0',
      name: 'CapturedPatient', status: 'active', kind: 'resource', abstract: false, type: 'Patient', fhirVersion: '4.0.1',
      derivation: 'constraint', baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
      snapshot: { element: [elements[0], { ...elements[1], binding: { strength: 'required', valueSet: valueSetUrl } }] } };
    await writePackage(root, 'example.source', '3.0.0', [definition], { 'example.tx': '1.0.0' });
    await writePackage(root, 'hl7.fhir.r4.core', '4.0.1', [{ ...definition, id: 'Patient',
      url: 'http://hl7.org/fhir/StructureDefinition/Patient', version: '4.0.1', snapshot: { element: elements } }]);
    for (const [release, businessVersion, code] of [['1.0.0', '5.0.0', 'female'], ['2.0.0', '6.0.0', 'male']]) {
      await writePackage(root, 'example.tx', release, [
        { resourceType: 'ValueSet', id: 'captured-gender', url: valueSetUrl, version: businessVersion, status: 'active',
          compose: { include: [{ system, concept: [{ code }] }] } },
        { resourceType: 'CodeSystem', id: 'captured-gender', url: system, version: '1.0.0', status: 'active',
          content: 'complete', caseSensitive: true, concept: [{ code: 'female' }, { code: 'male' }] },
      ]);
    }
    const validator = new RecordsValidator({ packageCachePath: root, bundledProfilesPath: root, autoDownload: false,
      prewarmProfileSource: false, terminologyPackageDirectories: closed ? [] : [root], enableCaching: false });
    await validator.waitForInitialization();
    const loaded = await validator.getSdLoader().loadProfile(`${profileUrl}|7.0.0`, 'R4');
    expect(loaded).not.toBeNull();
    expect(lookupProfilePackageProvenance(loaded!)).toEqual({ name: 'example.source', version: '3.0.0' });
    const settings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
    settings.terminologyServers = []; settings.advisorRules = [];
    settings.terminologyResolution = { ...settings.terminologyResolution, strategy: 'local-only',
      serverDelegation: { ...settings.terminologyResolution?.serverDelegation, validateCodes: false, expandValueSets: false } };
    await validator.configureTerminologyResolution(settings.terminologyResolution);
    const validate = async (api: 'single' | 'multi', code: string): Promise<ValidationIssue[]> => {
      const resource = { resourceType: 'Patient', gender: code };
      if (api === 'single') return validator.validate(resource, `${profileUrl}|7.0.0`, 'R4', settings);
      const result = await validator.validateAspects(resource, { aspects: ['structural', 'profile', 'terminology'], settings,
        fhirVersion: 'R4', profileUrl: `${profileUrl}|7.0.0` });
      return result.aspects.flatMap(aspect => aspect.issues);
    };
    return { validate };
  }
  const bindings = (issues: ValidationIssue[]) => issues.filter(issue => issue.code.startsWith('terminology-binding-'));

  describe('captured actual package origin owns public binding decisions', () => {
    for (const api of ['single', 'multi'] as const) {
      it.each([false, true])(`${api} preserves dependency binding in both capture orders (%s)`, async capturedFirst => {
        const { validate } = await fixture();
        const captures = capturedFirst ? [true, false] : [false, true];
        for (let round = 0; round < 2; round++) {
          for (const capture of captures) {
            const snapshot = createValidationDependencySnapshot();
            const run = (code: string) => capture ? snapshot.run(() => validate(api, code)) : validate(api, code);
            const accepted = bindings(await run('female'));
            expect(accepted, JSON.stringify({ capture, accepted })).toEqual([]);
            const rejected = bindings(await run('male'));
            expect(rejected.some(issue => issue.severity === 'error' && issue.message.includes(`${valueSetUrl}|5.0.0`)), JSON.stringify(rejected)).toBe(true);
            expect(rejected.some(issue => issue.details?.validationComplete === false)).toBe(false);
            if (capture) expect(snapshot.evidence()).toMatchObject({ status: 'captured' });
          }
        }
      });
      it(`${api} preserves Unknown for closed terminology stores with and without capture`, async () => {
        const { validate } = await fixture(true);
        for (const capture of [false, true]) {
          const snapshot = createValidationDependencySnapshot();
          const issues = bindings(await (capture ? snapshot.run(() => validate(api, 'female')) : validate(api, 'female')));
          expect(issues.some(issue => issue.code === 'terminology-binding-unverified' && (issue.details?.validationComplete === false || issue.details?.validationStatus === 'incomplete')), JSON.stringify({ capture, issues })).toBe(true);
          expect(issues.some(issue => issue.severity === 'error')).toBe(false);
        }
      });
    }
  });
});

describe("datatype-conforms-to", () => {
  const holder = 'http://example.org/StructureDefinition/manufacturer-identifier';
  const actual = 'http://example.org/StructureDefinition/actual-identifier';
  const folders: string[] = [];
  afterEach(async () => { setProfileSource({});clearCanonicalPinCaches();await Promise.all(folders.splice(0).map(p=>rm(p,{recursive:true,force:true}))); });
  async function validator(missing = false) {
   const root=await mkdtemp(join(tmpdir(),'records-datatype-conforms-'));folders.push(root);
   const folder=join(root,'example.datatype#1.0.0','package');await mkdir(folder,{recursive:true});
   await writeFile(join(folder,'package.json'),JSON.stringify({name:'example.datatype',version:'1.0.0',fhirVersions:['4.0.1']}));
   for(const [url,elements]of [
    [holder,[{id:'Identifier',path:'Identifier',constraint:[{key:'manufacturer',severity:'error',human:'Conform to identifier',expression:`conformsTo('${actual}')`}]}]],
    [actual,[{id:'Identifier',path:'Identifier'},{id:'Identifier.system',path:'Identifier.system',min:1,max:'1',type:[{code:'uri'}],patternUri:'urn:manufacturer'},
     {id:'Identifier.value',path:'Identifier.value',min:1,max:'1',type:[{code:'string'}],constraint:[{key:'digits',severity:'error',human:'Nine digits',expression:"matches('^[0-9]{9}$')"}]}]],
   ] as const)if (!missing || url !== actual) await writeFile(join(folder,url.split('/').at(-1)+'.json'),JSON.stringify({resourceType:'StructureDefinition',url,version:'1.0.0',
    name:'Identifier',status:'active',kind:'complex-type',abstract:false,type:'Identifier',fhirVersion:'4.0.1',
    baseDefinition:'http://hl7.org/fhir/StructureDefinition/Identifier',derivation:'constraint',snapshot:{element:elements}}));
   const pins={'example.datatype':'1.0.0'};setProfileSource(createFilesystemProfileSource({packageDirs:[root],packageVersionPins:pins}));
   const v=new RecordsValidator({packageCachePath:root,bundledProfilesPath:null,autoDownload:false,packageVersionPins:pins,prewarmProfileSource:false,preloadPackageInventory:false});
   await v.waitForInitialization();return v;
  }
  describe('actual conformance of a typed datatype projection',()=>{
   it('evaluates its target definition rather than requiring meta.profile on an Identifier',async()=>{
    const v=await validator();const resource={resourceType:'Identifier',system:'urn:manufacturer',value:'123456789'};
    const issues=await v.validate(resource,holder,'R4');
    expect(issues.filter(i=>i.severity==='error'||i.severity==='fatal')).toEqual([]);
    expect(resource).not.toHaveProperty('meta');
   });
   it.each([{system:'urn:other',value:'123456789'},{system:'urn:manufacturer',value:'123'}])('rejects actual target-profile defects: $system / $value',async fields=>{
    const v=await validator();const issues=await v.validate({resourceType:'Identifier',...fields},holder,'R4');
    expect(issues).toContainEqual(expect.objectContaining({severity:'error',ruleId:'manufacturer'}));
   });
   it('reports an unavailable target as incomplete without inventing a conformance violation',async()=>{
    const v=await validator(true);const issues=await v.validate({resourceType:'Identifier',system:'urn:manufacturer',value:'123456789'},holder,'R4');
    expect(issues.some(i=>i.severity==='error'||i.severity==='fatal')).toBe(false);
    expect(issues).toContainEqual(expect.objectContaining({code:'profile-constraint-evaluation-error',ruleId:'manufacturer'}));
   });
  });
});

describe("terminology-binding-store-isolation", () => {
  const profileUrl = 'https://example.test/StructureDefinition/BindingScope';
  const valueSetUrl = 'https://example.test/ValueSet/binding-scope';
  const system = 'https://example.test/CodeSystem/binding-scope';
  const extensionUrl = 'https://example.test/StructureDefinition/ScopedExtension';
  const datatypeUrl = 'https://example.test/StructureDefinition/ScopedIdentifier';
  const roots: string[] = [];

  afterEach(async () => {
    setProfileSource({});
    clearCanonicalPinCaches();
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  async function fixture(version: string, code: string, terminologyClosed = false) {
    const root = await mkdtemp(path.join(tmpdir(), 'records-binding-scope-'));
    roots.push(root);
    const store = path.join(root, 'packages'); const bundled = path.join(root, 'bundled');
    const folder = path.join(store, 'scope.profile#1.0.0', 'package');
    await mkdir(folder, { recursive: true }); await mkdir(bundled);
    const resources = [
      { resourceType: 'StructureDefinition', id: 'BindingScope', url: profileUrl, version: '1.0.0', name: 'BindingScope',
        status: 'active', kind: 'resource', abstract: false, type: 'Patient', fhirVersion: '4.0.1', derivation: 'constraint',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient', snapshot: { element: [
          { id: 'Patient', path: 'Patient', min: 0, max: '*' },
          { id: 'Patient.gender', path: 'Patient.gender', min: 0, max: '1', type: [{ code: 'code' }],
            binding: { strength: 'required', valueSet: valueSetUrl } },
        ] } },
      { resourceType: 'StructureDefinition', id: 'ScopedExtension', url: extensionUrl, version: '1.0.0', name: 'ScopedExtension',
        status: 'active', kind: 'complex-type', abstract: false, type: 'Extension', fhirVersion: '4.0.1', derivation: 'constraint',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Extension', snapshot: { element: [
          { id: 'Extension', path: 'Extension', min: 0, max: '*' },
          { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 1, max: '1', type: [{ code: 'code' }],
            binding: { strength: 'required', valueSet: valueSetUrl } },
        ] } },
      { resourceType: 'StructureDefinition', id: 'ScopedIdentifier', url: datatypeUrl, version: '1.0.0', name: 'ScopedIdentifier',
        status: 'active', kind: 'complex-type', abstract: false, type: 'Identifier', fhirVersion: '4.0.1', derivation: 'constraint',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Identifier', snapshot: { element: [
          { id: 'Identifier', path: 'Identifier', min: 0, max: '*' },
          { id: 'Identifier.type', path: 'Identifier.type', min: 0, max: '1', type: [{ code: 'CodeableConcept' }],
            binding: { strength: 'required', valueSet: valueSetUrl } },
        ] } },
      { resourceType: 'ValueSet', id: 'binding-scope', url: valueSetUrl, version, status: 'active',
        compose: { include: [{ system, concept: [{ code }] }] } },
      { resourceType: 'CodeSystem', id: 'binding-scope', url: system, version: '1.0.0', status: 'active',
        content: 'complete', caseSensitive: true, concept: [{ code: 'a' }, { code: 'b' }] },
    ];
    await writeFile(path.join(folder, 'package.json'), JSON.stringify({ name: 'scope.profile', version: '1.0.0', fhirVersions: ['4.0.1'] }));
    await Promise.all(resources.map(resource => writeFile(path.join(folder, `${resource.resourceType}-${resource.id}.json`), JSON.stringify(resource))));
    await writeFile(path.join(folder, '.index.json'), JSON.stringify({ 'index-version': 2,
      files: resources.map(({ resourceType, id, url, version: businessVersion }) => ({ filename: `${resourceType}-${id}.json`, resourceType, url, version: businessVersion })) }));
    const runtime = createValidatorCoreRuntime(resolveRecordsValidatorConfig({
      packageCachePath: store, bundledProfilesPath: bundled, autoDownload: false, prewarmProfileSource: false,
      terminologyPackageDirectories: terminologyClosed ? [] : [store],
    }));
    await runtime.components.sdLoader.waitForInitialization();
    const profile = await runtime.components.sdLoader.loadProfile(`${profileUrl}|1.0.0`, 'R4');
    if (!profile) throw new Error('Fixture profile unavailable');
    const executor = new TerminologyExecutor(runtime.components.valuesetValidator, runtime.terminologyCache);
    executor.configureResolution({ strategy: 'local-only', reportUnverifiedBindings: true, strictUnverifiedRequiredBindings: true });
    const validate = (candidate: string) => executor.validate({
      resource: { resourceType: 'Patient', gender: candidate }, structureDef: profile,
      fhirVersion: 'R4', getValueAtPath,
    });
    return { store, validate, runtime };
  }

  describe('binding versions use the same instance stores as ValueSet membership', () => {
    it.each([['1.0.0', '2.0.0'], ['2.0.0', '1.0.0']])('isolates concurrent stores with ValueSet versions %s and %s', async (firstVersion, secondVersion) => {
      const first = await fixture(firstVersion, 'a'); const second = await fixture(secondVersion, 'b');
      setProfileSource({ packageDirectories: [second.store] });
      for (let round = 0; round < 2; round++) {
        const [validFirst, validSecond, invalidFirst, invalidSecond] = await Promise.all([
          first.validate('a'), second.validate('b'), first.validate('b'), second.validate('a'),
        ]);
        expect(validFirst).toEqual([]); expect(validSecond).toEqual([]);
        for (const issues of [invalidFirst, invalidSecond]) {
          expect(issues.some(issue => issue.code === 'terminology-binding-required-code' && issue.severity === 'error')).toBe(true);
          expect(issues.some(issue => issue.details?.validationComplete === false || issue.code.includes('unverified'))).toBe(false);
        }
      }
    });

    it('keeps unavailable local terminology incomplete when an unrelated global store can answer', async () => {
      const closed = await fixture('1.0.0', 'a', true); const global = await fixture('2.0.0', 'b');
      setProfileSource({ packageDirectories: [global.store] });
      const issues = await closed.validate('a');
      expect(issues.some(issue => issue.code === 'terminology-binding-unverified')).toBe(true);
      expect(issues.some(issue => issue.code === 'terminology-binding-required-code')).toBe(false);
      expect(issues.find(issue => issue.code === 'terminology-binding-unverified')?.message).toContain(valueSetUrl);
      expect(issues.find(issue => issue.code === 'terminology-binding-unverified')?.message).not.toContain(`${valueSetUrl}|2.0.0`);
    });

    it.each(['extension', 'datatype'] as const)('keeps %s value bindings in the same scoped stores', async pathKind => {
      const first = await fixture('1.0.0', 'a'); const second = await fixture('2.0.0', 'b');
      setProfileSource({ packageDirectories: [second.store] });
      const components = first.runtime.components;
      const definition = await components.sdLoader.loadProfile(pathKind === 'extension' ? extensionUrl : datatypeUrl, 'R4');
      if (!definition?.snapshot) throw new Error('Scoped definition unavailable');
      const element = definition.snapshot.element[1];
      const validate = (code: string) => pathKind === 'extension'
        ? validateExtensionValueElements({
          extension: { url: extensionUrl, valueCode: code }, valueElements: [element], path: 'Patient.extension[0]',
          profileUrl, definition, context: { resource: { resourceType: 'Patient' }, fhirVersion: 'R4',
            profileSD: definition, profileUrl, strictMode: false, getValueAtPath },
          typeValidator: components.typeValidator, valueSetValidator: components.valuesetValidator,
          elementRulesValidator: components.elementRulesValidator,
        })
        : validateComplexTypeSubElement({
          value: { type: { coding: [{ system, code }] } }, elementPath: 'Identifier.type', subElementDef: element,
          typeCode: 'Identifier', basePath: 'Patient.identifier[0]', profileUrl, parentStructureDef: definition, fhirVersion: 'R4',
        }, { valueSetValidator: components.valuesetValidator, validateNested: async () => [] });
      expect(await validate('a')).toEqual([]);
      expect(await validate('b')).toEqual(expect.arrayContaining([expect.objectContaining({
        code: pathKind === 'extension' ? 'terminology-binding-required-code' : 'terminology-binding-required', severity: 'error',
        message: expect.stringContaining(`${valueSetUrl}|1.0.0`),
      })]));
    });
  });
});
