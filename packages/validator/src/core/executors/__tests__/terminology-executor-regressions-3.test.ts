import type { ValidationIssue } from '@records-fhir/validation-types';
import fs, { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TerminologySlicePlanCache } from '../terminology-binding-selection.js';
import { CodeSystemReferenceLookupCache, validateLocalCodeSystemCoding } from '../terminology-code-system-reference-rules.js';
import { validateTerminologyElement } from '../terminology-element-validator.js';
import { TerminologyExecutor } from '../terminology-executor.js';
import { createTerminologyEvidencePort, undefinedCoreCodeSystemIssues } from '../terminology-translation-rules.js';
import type { StructureDefinition } from '../../structure-definition-types.js';
import type { ProfileSourceContext } from '../../../persistence/index.js';
import { setProfileSource } from '../../../persistence/profile-source.js';
import type { FhirResourceRecord } from '../../../reference/bundle-reference-finder.js';
import type { CodeSystemValidationResult } from '../../../validators/code-system-validation-evidence.js';
import { parseCodeSystemValidationParameters } from '../../../validators/terminology-api-client-runtime.js';
import { getTerminologyHttpTransport } from '../../../validators/terminology-http-transport.js';
import { UcumCodeValidator } from '../../../validators/ucum-validator.js';
import { ValueSetCache } from '../../../validators/valueset-cache.js';
import { ValueSetPackageResourceAccess } from '../../../validators/valueset-package-resource-access.js';
import { DEFAULT_RESOLUTION_CONFIG } from '../../../validators/valueset-types.js';
import { ValueSetValidator } from '../../../validators/valueset-validator.js';

describe("terminology-deep-online-authority", () => {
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
});

describe("terminology-display-language", () => {
  const system = 'http://loinc.org';
  const path = 'Composition.section.code';
  const elementDef = { path, type: [{ code: 'CodeableConcept' }] };
  const structureDef: StructureDefinition = { resourceType: 'StructureDefinition', name: 'SyntheticComposition', status: 'draft', kind: 'resource', abstract: false, url: 'https://example.test/Composition', type: 'Composition', snapshot: { element: [elementDef] } };
  const syntheticMessage = "Wrong Display Name 'History of past illness' for http://loinc.org#11369-6. Valid displays are 'note', 'Hx note'";

  // These protocol responses establish no clinical or native edition authority.
  function parameters(outcome: 'positive' | 'negative' | 'unknown') {
    return { resourceType: 'Parameters', parameter: [
      { name: 'result', valueBoolean: outcome === 'positive' },
      ...(outcome === 'positive' ? [{ name: 'display', valueString: 'History of past illness' }] : [
        { name: 'message', valueString: outcome === 'negative' ? syntheticMessage : 'Requested edition or language is not available' },
        { name: 'issues', resource: { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: outcome === 'negative' ? 'invalid' : 'not-found',
          details: { coding: [{ system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: outcome === 'negative' ? 'invalid-display' : 'not-found' }],
            text: outcome === 'negative' ? syntheticMessage : 'Unable to resolve CodeSystem for requested edition or language' } }] } },
      ]),
    ] };
  }

  function validator() {
    const checked = new ValueSetValidator(new ValueSetCache(), undefined, []);
    checked.setResolutionConfig({ strategy: 'server-first', serverUrl: 'https://tx.example.test/r4', servers: [{ id: 'authority', url: 'https://tx.example.test/r4', enabled: true, fhirVersions: ['R4', 'R5'], preferredSystems: [system] }] });
    return checked;
  }

  async function validate(checked: ValueSetValidator, language?: unknown, version = '2.82') {
    const resource = { resourceType: 'Composition', ...(language === undefined ? {} : { language }), section: Array.from({ length: 4 }, (_, index) => index === 3
      ? { code: { coding: [{ system, code: '11369-6', display: 'History of past illness', version }] } } : {}) };
    return validateTerminologyElement({ resource, elementDef, structureDef, getValueAtPath: () => undefined, fhirVersion: 'R4' }, {
      valueSetCache: checked.getDefinitionLookup().cache, valueSetValidator: checked, slicePlanCache: new TerminologySlicePlanCache(),
      codeSystemReferenceLookupCache: new CodeSystemReferenceLookupCache(), ucumValidator: new UcumCodeValidator(),
    });
  }

  function requestParams(get: { mock: { calls: unknown[][] } }) {
    return get.mock.calls.map(call => (call[1] as { params: Record<string, string> }).params);
  }

  beforeEach(() => { setProfileSource({ findCanonicalResource: async () => null, hasCodeSystem: async () => false }); });
  afterEach(() => { vi.restoreAllMocks(); setProfileSource({}); });

  describe('CodeSystem display language context', () => {
    it.each(['positive', 'negative', 'unknown'] as const)('I-display-%s retains en-NZ and edition through the real facade and Parameters parser', async outcome => {
      const get = vi.spyOn(getTerminologyHttpTransport(), 'get').mockResolvedValue({ data: parameters(outcome) });
      const issues = await validate(validator(), 'en-NZ');
      expect(requestParams(get)).toEqual([{ url: system, code: '11369-6', version: '2.82', display: 'History of past illness', displayLanguage: 'en-NZ', _format: 'json' }]);
      const displays = issues.filter(issue => issue.code === 'terminology-display-mismatch');
      expect(displays).toHaveLength(outcome === 'negative' ? 1 : 0);
      if (outcome === 'negative') expect(displays[0]).toMatchObject({ severity: 'error', path: 'Composition.section[3].code.coding[0].display' });
      if (outcome === 'unknown') expect(issues.some(issue => typeof issue.details === 'object' && issue.details?.validationComplete === false)).toBe(true);
      else expect(issues.some(issue => typeof issue.details === 'object' && issue.details?.validationComplete === false)).toBe(false);
    });

    it('keeps omitted and non-string resource language requests compatible', async () => {
      const get = vi.spyOn(getTerminologyHttpTransport(), 'get').mockResolvedValue({ data: parameters('positive') });
      const checked = validator();
      expect(await validate(checked)).toEqual([]);
      expect(await validate(checked, { code: 'en-NZ' })).toEqual([]);
      expect(requestParams(get)).toEqual([{ url: system, code: '11369-6', version: '2.82', display: 'History of past illness', _format: 'json' }]);
    });

    it('separates completed results for distinct languages while reusing the same language', async () => {
      const get = vi.spyOn(getTerminologyHttpTransport(), 'get').mockImplementation(async (_url, config) => ({ data: parameters((config?.params as Record<string, unknown> | undefined)?.displayLanguage === 'de-DE' ? 'negative' : 'positive') }));
      const checked = validator();
      expect((await validate(checked, 'en-NZ')).filter(issue => issue.code === 'terminology-display-mismatch')).toHaveLength(0);
      expect((await validate(checked, 'de-DE')).filter(issue => issue.code === 'terminology-display-mismatch')).toHaveLength(1);
      expect((await validate(checked, 'en-NZ')).filter(issue => issue.code === 'terminology-display-mismatch')).toHaveLength(0);
      expect(requestParams(get).map(params => params.displayLanguage)).toEqual(['en-NZ', 'de-DE']);
    });

    it('isolates language in-flight work and coalesces only the same request', async () => {
      let release!: () => void;
      const barrier = new Promise<void>(resolve => { release = resolve; });
      const get = vi.spyOn(getTerminologyHttpTransport(), 'get').mockImplementation(async (_url, config) => { await barrier; return { data: parameters((config?.params as Record<string, unknown> | undefined)?.displayLanguage === 'de-DE' ? 'negative' : 'positive') }; });
      const checked = validator();
      const pending = [validate(checked, 'en-NZ'), validate(checked, 'de-DE'), validate(checked, 'en-NZ')];
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2));
      release();
      const results = await Promise.all(pending);
      expect(results.map(issues => issues.filter(issue => issue.code === 'terminology-display-mismatch').length)).toEqual([0, 1, 0]);
      expect(requestParams(get).map(params => params.displayLanguage).sort()).toEqual(['de-DE', 'en-NZ']);
    });

    it('retains edition and tenant/server/FHIR scope separation for the same language', async () => {
      const get = vi.spyOn(getTerminologyHttpTransport(), 'get').mockResolvedValue({ data: parameters('positive') });
      const checked = validator();
      const run = (organizationId: number, serverId: number, fhirVersion: 'R4' | 'R5', version: string) => checked.withSourceContext({ organizationId, serverId, fhirVersion }, () =>
        checked.validateCodeInCodeSystem('11369-6', system, 'History of past illness', fhirVersion, version, 'en-NZ'));
      await run(1, 10, 'R4', '2.82'); await run(1, 10, 'R4', '2.77');
      await run(2, 10, 'R4', '2.82'); await run(1, 11, 'R4', '2.82'); await run(1, 10, 'R5', '2.82');
      await run(1, 10, 'R4', '2.82');
      expect(get).toHaveBeenCalledTimes(5);
      expect(requestParams(get).map(params => params.version)).toEqual(['2.82', '2.77', '2.82', '2.82', '2.82']);
      expect(requestParams(get).every(params => params.displayLanguage === 'en-NZ')).toBe(true);
    });

    it.each(['membership', 'display', 'inactive'] as const)('preserves language and edition on the %s fallback request', async kind => {
      const get = vi.spyOn(getTerminologyHttpTransport(), 'get').mockImplementation(async url => {
        if (String(url).startsWith('https://secondary.example.test')) return { data: parameters('positive') };
        if (kind !== 'inactive') return { data: parameters(kind === 'display' ? 'negative' : 'unknown') };
        const response = parameters('positive');
        return { data: { ...response, parameter: [...response.parameter, { name: 'inactive', valueBoolean: true }] } };
      });
      const checked = validator();
      checked.setResolutionConfig({ servers: [
        { id: 'authority', url: 'https://tx.example.test/r4', enabled: true, fhirVersions: ['R4'], preferredSystems: [system] },
        { id: 'fallback', url: 'https://secondary.example.test/r4', enabled: true, fhirVersions: ['R4'] },
      ] });
      expect(await validate(checked, 'en-NZ')).toEqual([]);
      const requests = requestParams(get);
      expect(requests).toHaveLength(2);
      expect(requests.every(params => params.displayLanguage === 'en-NZ' && params.version === '2.82')).toBe(true);
      expect(requests.map(params => params.display)).toEqual(['History of past illness', kind === 'inactive' ? undefined : 'History of past illness']);
    });

  });
});

describe("terminology-local-authority", () => {
  let own: string;
  const originalEnvironment = {
    FHIR_PACKAGE_CACHE_PATH: process.env.FHIR_PACKAGE_CACHE_PATH,
    RECORDS_BUNDLED_PROFILES_PATH: process.env.RECORDS_BUNDLED_PROFILES_PATH,
  };
  const delegationDefaults=()=>{
   const defaults=DEFAULT_RESOLUTION_CONFIG.serverDelegation;
   if(!defaults)throw Error('Terminology defaults require server delegation configuration');
   return defaults;
  };
  const system='https://authority.example.test/CodeSystem/codes';
  const coding=(code='member',version?:string,display?:string)=>({system,code,...(version?{version}:{}),...(display?{display}:{})});
  const details=(issue:ValidationIssue)=>typeof issue.details==='object'&&issue.details!==null?issue.details:{};
  const incomplete=(issues:ValidationIssue[])=>issues.some(issue=>details(issue).validationComplete===false||details(issue).validationStatus==='incomplete');
  const parameters=(result:boolean,extra:unknown[]=[])=>({resourceType:'Parameters',parameter:[{name:'result',valueBoolean:result},...extra]});
  const minimalSD:StructureDefinition={resourceType:'StructureDefinition',id:'Observation',url:'https://profiles.example.test/Observation',name:'Observation',status:'active',kind:'resource',abstract:false,type:'Observation',derivation:'constraint',snapshot:{element:[{id:'Observation',path:'Observation'},{id:'Observation.code',path:'Observation.code',min:0,max:'1',type:[{code:'CodeableConcept'}]}]}};
  const resource=(codings=[coding()]):FhirResourceRecord=>({resourceType:'Observation',code:{coding:codings}});
  let getter:ReturnType<typeof vi.spyOn>;
  beforeAll(async()=>{own=await fs.mkdtemp(path.join(tmpdir(),'records-local-authority-'));await fs.mkdir(own+'/test-catalog',{recursive:true});process.env.FHIR_PACKAGE_CACHE_PATH=own+'/test-catalog';process.env.RECORDS_BUNDLED_PROFILES_PATH=own+'/test-catalog';});
  beforeEach(()=>{vi.spyOn(ValueSetPackageResourceAccess.prototype,'getPackageDirectories').mockReturnValue([own+'/test-catalog']);getter=vi.spyOn(getTerminologyHttpTransport(), 'get');getter.mockImplementation(()=>{throw Error('Undeclared request');});});
  afterEach(()=>{vi.restoreAllMocks();});
  afterAll(async()=>{
    try { await fs.rm(own,{recursive:true,force:true}); } finally {
      for(const [name,value] of Object.entries(originalEnvironment)){
        if(value===undefined)delete process.env[name];else process.env[name]=value;
      }
    }
  });
  function validator(local?:{version?:string;content?:string;concept?:unknown[]}){
   const values=new ValueSetValidator(new ValueSetCache(),undefined,[own+'/test-catalog']);
   values.setResolutionConfig({strategy:'local-first',serverUrl:'https://tx.example.test',servers:[{id:'synthetic-authority',url:'https://tx.example.test',enabled:true,fhirVersions:['R4','R5','R6'],preferredSystems:[system]}],serverDelegation:{...delegationDefaults(),validateCodes:true,expandValueSets:false}});
   if(local)values.registerExternalTerminologyResource({resourceType:'CodeSystem',id:'test',url:system,status:'active',content:local.content??'complete',version:local.version??'1',concept:local.concept??[{code:'member',display:'Member'}]},'R4');
   return values;
  }
  async function execute(values:ValueSetValidator,body=resource(),fhirVersion:'R4'|'R5'|'R6'='R4',sourceContext?:ProfileSourceContext){
   return new TerminologyExecutor(values).validate({resource:body,structureDef:minimalSD,getValueAtPath:()=>undefined,fhirVersion,sourceContext});
  }
  const respond=(payload:unknown)=>getter.mockResolvedValue({data:payload,status:200,headers:{}});

  describe('same-Coding remote authority and local fallback',()=>{
   it.each([true,false])('preserves an explicit remote result %s when local data is absent',async result=>{
    respond(parameters(result));const issues=await execute(validator());
    expect(incomplete(issues)).toBe(false);expect(issues.filter(issue=>issue.code==='terminology-code-invalid')).toHaveLength(result?0:1);expect(getter).toHaveBeenCalledTimes(1);
   });
   it('does not trust unmarked transport-failure acceptance',async()=>{
    getter.mockRejectedValue(new Error('Synthetic network failure'));const issues=await execute(validator());
    expect(incomplete(issues)).toBe(true);expect(issues.some(issue=>issue.severity==='error')).toBe(false);
   });
   it('preserves a remote display error without adding local uncertainty',async()=>{
    respond(parameters(false,[{name:'message',valueString:'Wrong Display Name'},{name:'issues',resource:{resourceType:'OperationOutcome',issue:[{severity:'error',code:'invalid',details:{coding:[{system:'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type',code:'invalid-display'}],text:'Wrong Display Name'}}]}}]));
    const issues=await execute(validator(),resource([coding('member','1','Wrong')]));
    expect(issues.some(issue=>issue.code==='terminology-display-mismatch')).toBe(true);expect(incomplete(issues)).toBe(false);
   });
   it('keeps an unresolved response unknown',async()=>{
    respond({resourceType:'Parameters',parameter:[{name:'message',valueString:'CodeSystem unavailable'}]});const issues=await execute(validator());expect(incomplete(issues)).toBe(true);
   });
   it('does not let a receipt for one edition cover a different edition',async()=>{
    getter.mockImplementation(async(_url:unknown,config:unknown)=>{
    const params=typeof config==='object'&&config!==null&&'params' in config?config.params:undefined;
    const version=typeof params==='object'&&params!==null&&'version' in params?params.version:undefined;
    return {data:version==='1'?parameters(true):{resourceType:'Parameters',parameter:[{name:'message',valueString:'Cannot resolve CodeSystem'}]},status:200,headers:{}};
   });
    const issues=await execute(validator(),resource([coding('member','1'),coding('member','2')]));
    expect(issues.some(issue=>issue.path?.includes('[0]')&&details(issue).validationComplete===false)).toBe(false);
    expect(issues.some(issue=>issue.path?.includes('[1]')&&details(issue).validationComplete===false)).toBe(true);
    expect(getter.mock.calls.map(([, config]) => config?.params?.version)).toEqual(['1', '2']);
   });
   it('never shares one validation run receipt with another run',async()=>{
    const values=validator();respond(parameters(true));expect(incomplete(await execute(values,resource(),'R4',{organizationId:1,serverId:1,fhirVersion:'R4'}))).toBe(false);
    getter.mockRejectedValue(new Error('Synthetic outage in next scope'));const issues=await execute(values,resource(),'R5',{organizationId:2,serverId:2,fhirVersion:'R5'});expect(incomplete(issues)).toBe(true);
   });

   it('does not cover an unvisited Coding from a different edition',async()=>{
    getter.mockImplementation(async (_url:unknown,config:unknown)=>{
     const requested=typeof config==='object'&&config!==null&&'params' in config?config.params:undefined;
     const version=typeof requested==='object'&&requested!==null&&'version' in requested?requested.version:undefined;
     return {data:version==='1'?parameters(true):{resourceType:'Parameters',parameter:[]},status:200,headers:{}};
    });
    const issues=await execute(validator(),{...resource([coding('member','1')]),extension:[{url:'https://example.test/ext',valueCoding:coding('member','2')}]});
    expect(issues.some(issue=>issue.path?.includes('code.coding')&&details(issue).validationComplete===false)).toBe(false);expect(issues.some(issue=>issue.path?.includes('extension')&&details(issue).validationComplete===false)).toBe(true);
   });
   it('does not cover an unvisited Coding from a different display',async()=>{
    getter.mockImplementation(async (_url:unknown,config:unknown)=>{
     const requested=typeof config==='object'&&config!==null&&'params' in config?config.params:undefined;
     const display=typeof requested==='object'&&requested!==null&&'display' in requested?requested.display:undefined;
     return {data:display==='Remote label'?parameters(true):{resourceType:'Parameters',parameter:[]},status:200,headers:{}};
    });
    const issues=await execute(validator(),{...resource([coding('member','1','Remote label')]),extension:[{url:'https://example.test/ext',valueCoding:coding('member','1','Other label')}]});expect(issues.some(issue=>issue.path?.includes('extension')&&details(issue).validationComplete===false)).toBe(true);
   });
   it('does not treat conflicting duplicate result booleans as completion evidence',async()=>{
    respond(parameters(true,[{name:'result',valueBoolean:false}]));expect(incomplete(await execute(validator()))).toBe(true);
   });

   it('retains verified rejection despite equivalent display spelling',async()=>{
    respond(parameters(false,[{name:'message',valueString:"Wrong Display Name 'member'. Valid display is 'Member'."},{name:'issues',resource:{resourceType:'OperationOutcome',issue:[{severity:'error',code:'invalid',details:{coding:[{system:'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type',code:'invalid-display'}],text:"Wrong Display Name 'member'. Valid display is 'Member'."}}]}}]));
    const issues=await execute(validator(),resource([coding('member','1','member')]));expect(issues).toContainEqual(expect.objectContaining({code:'terminology-display-mismatch',severity:'error'}));expect(incomplete(issues)).toBe(false);
   });
   it('does not reuse a language-specific remote receipt for an omitted-language local request',async()=>{
    const values=validator();
    const remote=vi.spyOn(values,'validateCodeInCodeSystem').mockImplementation(async(code,system)=>parseCodeSystemValidationParameters(parameters(true),code,system));
    const local=vi.spyOn(values,'validateCodeInLocalCodeSystemOnly').mockResolvedValue(null);
    const wrapped=createTerminologyEvidencePort(values);
    await wrapped.validateCodeInCodeSystem('member',system,'Member','R4','1','en-NZ');
    expect(await wrapped.validateCodeInLocalCodeSystemOnly('member',system,'Member','R4','1')).toBeNull();
    expect(remote).toHaveBeenCalledWith('member',system,'Member','R4','1','en-NZ');
    expect(local).toHaveBeenCalledWith('member',system,'Member','R4','1');
   });
   it('preserves legacy exact-coding receipts and original private-field receivers',async()=>{
    class PrivateEvidencePort extends ValueSetValidator {
     #calls=0;get callCount(){return this.#calls;}
     override async validateCodeInCodeSystem(...args:Parameters<ValueSetValidator['validateCodeInCodeSystem']>):Promise<CodeSystemValidationResult>{this.#calls++;return parseCodeSystemValidationParameters(parameters(true),args[0],args[1]);}
     override async validateCodeInLocalCodeSystemOnly(..._args:Parameters<ValueSetValidator['validateCodeInLocalCodeSystemOnly']>):Promise<CodeSystemValidationResult|null>{this.#calls++;return null;}
     override getResolutionConfig(){this.#calls++;return super.getResolutionConfig();}
    }
    const values=new PrivateEvidencePort(new ValueSetCache(),undefined,[own+'/test-catalog']);
    const wrapped=createTerminologyEvidencePort(values);
    const receipt=await wrapped.validateCodeInCodeSystem('member',system,'Member','R4','1');
    expect(await wrapped.validateCodeInLocalCodeSystemOnly('member',system,'Member','R4','1')).toBe(receipt);
    expect(wrapped.getResolutionConfig()).toBeDefined();expect(Reflect.get(wrapped,'callCount')).toBe(3);
   });
   it('preserves host-port receivers that use private fields',async()=>{
    class PrivatePort extends ValueSetValidator {#calls=0;get callCount(){return this.#calls;}override getResolutionConfig(){this.#calls+=1;return super.getResolutionConfig();}}
    respond(parameters(true));const values=new PrivatePort(new ValueSetCache(),undefined,[own+'/test-catalog']);values.setResolutionConfig(validator().getResolutionConfig());expect(incomplete(await execute(values))).toBe(false);expect(values.getResolutionConfig()).toBeDefined();expect(values.callCount).toBeGreaterThan(0);
   });
  });

  describe('actual local authority and its unavailable boundary',()=>{
   it.each([['member',true],['absent',false]] as const)('preserves complete local %s',async(code,valid)=>{
    const issues=await execute(validator({content:'complete'}),resource([coding(code,'1')]));expect(incomplete(issues)).toBe(false);expect(issues.some(issue=>issue.code==='terminology-code-invalid')).toBe(!valid);expect(getter).not.toHaveBeenCalled();
   });
   it('preserves complete local display mismatch',async()=>{const issues=await execute(validator({content:'complete'}),resource([coding('member','1','Wrong')]));expect(issues.some(issue=>issue.code==='terminology-display-mismatch')).toBe(true);expect(incomplete(issues)).toBe(false);});
   it('preserves a present fragment code',async()=>{const issues=await execute(validator({content:'fragment'}));expect(incomplete(issues)).toBe(false);expect(issues.some(issue=>issue.severity==='error')).toBe(false);});
   it('keeps absence from a fragment uncertain',async()=>{const issues=await execute(validator({content:'fragment'}),resource([coding('absent')]));expect(incomplete(issues)).toBe(true);expect(issues.some(issue=>issue.severity==='error')).toBe(false);});
   it.each(['not-present','supplement'])('keeps non-assertable %s local-only data unknown',async content=>{
    const values=validator({content});values.setResolutionConfig({strategy:'local-only',serverDelegation:{...delegationDefaults(),validateCodes:false,expandValueSets:false}});
    const issues=await execute(values,{resourceType:'Observation',extension:[{url:'https://example.test/ext',valueCoding:coding()}]});
    expect(incomplete(issues)).toBe(true);expect(issues.some(issue=>issue.severity==='error')).toBe(false);
   });
   it('does not reinterpret another local edition as requested membership',async()=>{
    const values=validator({version:'1'});const issues=await validateLocalCodeSystemCoding(coding('member','99'),'Observation.valueCoding',values,'R4');expect(incomplete(issues)).toBe(true);expect(issues.some(issue=>issue.severity==='error')).toBe(false);
   });
   it('keeps the namespace error but annotates the cannot-validate warning',()=>{
    const issues=undefinedCoreCodeSystemIssues('http://hl7.org/fhir/CodeSystem/absent','member',undefined,'Observation.code.system');
    expect(issues.map(issue=>[issue.code,issue.severity,issue.path])).toEqual([['terminology-codesystem-undefined','error','Observation.code.system'],['terminology-codesystem-unresolvable','warning','Observation.code.system']]);expect(details(issues[0]).validationComplete).toBeUndefined();expect(details(issues[1]).validationComplete).toBe(false);
   });
  });

  describe('existing algorithmic namespaces and response shape',()=>{
   it.each([['https://example.test/id',false],['relative',true]] as const)('keeps URI code %s',async(code,invalid)=>{
    const issues=await validateLocalCodeSystemCoding({system:'urn:ietf:rfc:3986',code},'Parameters.parameter[0].valueCoding',{validateCodeInLocalCodeSystemOnly:async()=>null},'R4');expect(incomplete(issues)).toBe(false);expect(issues.some(issue=>issue.severity==='error')).toBe(invalid);
   });
   it.each([['mg',false],['invalid_unit_xyz',true]] as const)('keeps UCUM code %s',async(code,invalid)=>{
    const issues=await validateLocalCodeSystemCoding({system:'http://unitsofmeasure.org',code},'Observation.valueCoding',{validateCodeInLocalCodeSystemOnly:async()=>null},'R4');expect(incomplete(issues)).toBe(false);expect(issues.some(issue=>issue.severity==='error')).toBe(invalid);
   });
   it('keeps operational meta.tag out of membership validation',async()=>{
    const issues=await execute(validator(),{resourceType:'Observation',meta:{tag:[{system:'https://example.test/tags',code:'custom'}]}});expect(incomplete(issues)).toBe(false);expect(getter).not.toHaveBeenCalled();
   });
   it('retains the exact public parser result shape',()=>{
    expect(parseCodeSystemValidationParameters(parameters(true),'member',system)).toEqual({valid:true,message:undefined,issues:[],inactive:false,display:undefined});
    expect(parseCodeSystemValidationParameters(parameters(false),'member',system)).toEqual({valid:false,message:`Unknown code 'member' in CodeSystem '${system}'`,reason:'code-unknown',issues:[],inactive:false,display:undefined});
   });
  });
});
