import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDefaultEngineValidationSettings } from '@records-fhir/validation-types';
import { getEngineLogger, setEngineLogger, type EngineLogger } from '../../logger.js';
import {
  getCustomRulesSource,
  getProfileSource,
  setCustomRulesSource,
  setProfileSource,
  type CustomRulesSource,
  type ProfileSource,
} from '../../persistence/index.js';
import {
  getTerminologyHttpTransport,
  setTerminologyHttpTransport,
  type TerminologyHttpResponse,
  type TerminologyHttpTransport,
} from '../../validators/terminology-http-transport.js';
import {
  getTerminologyBrokerObserver,
  setTerminologyBrokerObserver,
  type TerminologyBrokerObservation,
} from '../../validators/terminology-request-broker.js';
import type { ElementDefinition, StructureDefinition } from '../structure-definition-types.js';
import { RecordsValidator } from '../validator-engine.js';

const PROFILE_URL = 'https://example.org/fhir/StructureDefinition/di-tenant-patient';
const VALUESET_URL = 'https://example.org/fhir/ValueSet/di-tenant-marital';
const SYSTEM_URL = 'https://example.org/fhir/CodeSystem/di-tenant-marital';
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

const field = (path: string, type: string, extra: Partial<ElementDefinition> = {}): ElementDefinition => ({
  id: path, path, min: 0, max: '1', type: [{ code: type }], ...extra,
});

function baseDef(type: string, kind: 'resource' | 'complex-type', children: ElementDefinition[]): StructureDefinition {
  return {
    resourceType: 'StructureDefinition', id: type, url: `http://hl7.org/fhir/StructureDefinition/${type}`,
    version: '4.0.1', fhirVersion: '4.0.1', name: type, status: 'active', kind, abstract: type === 'Resource', type,
    snapshot: { element: [{ id: type, path: type, min: 0, max: '*' }, ...children] },
  };
}

function tenantProfile(requiredField: 'birthDate' | 'gender' | 'id'): StructureDefinition {
  return {
    resourceType: 'StructureDefinition', id: `di-patient-${requiredField}`, url: PROFILE_URL,
    version: '1.0.0', fhirVersion: '4.0.1', name: `DiPatientRequire_${requiredField}`, status: 'active',
    kind: 'resource', abstract: false, type: 'Patient',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient', derivation: 'constraint',
    snapshot: {
      element: [
        { id: 'Patient', path: 'Patient', min: 0, max: '*' },
        field('Patient.id', 'id', { min: requiredField === 'id' ? 1 : 0 }),
        field('Patient.meta', 'Meta'),
        field('Patient.birthDate', 'date', { min: requiredField === 'birthDate' ? 1 : 0 }),
        field('Patient.gender', 'code', { min: requiredField === 'gender' ? 1 : 0 }),
        field('Patient.maritalStatus', 'CodeableConcept', {
          binding: { strength: 'required', valueSet: VALUESET_URL },
        }),
      ],
    },
  };
}

function makeLogger(): { logger: EngineLogger; messages: string[] } {
  const messages: string[] = [];
  const push = (lvl: string) => (msg: string | Error) => {
    messages.push(`${lvl}:${typeof msg === 'string' ? msg : msg.message}`);
  };
  return { messages, logger: { debug: vi.fn(push('debug')), info: vi.fn(push('info')), warn: vi.fn(push('warn')), error: vi.fn(push('error')) } };
}

function makeRule(ruleId: string, expression: string, validationMessage: string, delayMs = 0): CustomRulesSource {
  return {
    getRulesByResourceType: vi.fn(async () => {
      if (delayMs > 0) await delay(delayMs);
      return [{ ruleId, name: ruleId, expression, severity: 'error' as const, validationMessage }];
    }),
  };
}

function makeTxTransport(acceptedCode: string, rejectionTag: string, delayMs: number): { transport: TerminologyHttpTransport; urls: string[] } {
  const urls: string[] = [];
  const respond = async <T>(url: string, body?: unknown, params?: Record<string, unknown>): Promise<TerminologyHttpResponse<T>> => {
    urls.push(url);
    await delay(delayMs);
    if (url.includes('/metadata')) {
      return { status: 200, statusText: 'OK', headers: {}, data: { resourceType: 'CapabilityStatement', fhirVersion: '4.0.1' } as T };
    }
    const accepted = JSON.stringify({ url, body, params }).includes(acceptedCode);
    return {
      status: 200, statusText: 'OK', headers: {},
      data: {
        resourceType: 'Parameters',
        parameter: [
          { name: 'result', valueBoolean: accepted },
          ...(accepted ? [] : [{ name: 'message', valueString: rejectionTag }]),
        ],
      } as T,
    };
  };
  return {
    urls,
    transport: {
      get: vi.fn((url, config) => respond(url, undefined, config?.params)),
      post: vi.fn((url, data, config) => respond(url, data, config?.params)),
    },
  };
}

function makeSettings(serverUrl?: string) {
  const settings = createDefaultEngineValidationSettings('R4');
  settings.autoApplyCustomRules = true;
  if (serverUrl) {
    settings.aspects.terminology.enabled = true;
    settings.terminologyServers = [{
      id: 'di-tx',
      name: 'DI Test TX',
      url: serverUrl,
      enabled: true,
      fhirVersions: ['R4'],
    }];
    settings.terminologyResolution = {
      strategy: 'server-only',
      serverDelegation: { validateCodes: true, expandValueSets: true, cacheResults: false, cacheTTLSeconds: 60 },
    };
  }
  return settings;
}

describe('RecordsValidator instance-scoped DI isolation', () => {
  let tempRoot: string;
  let packageCachePath: string;
  let bundledProfilesPath: string;

  const originalLogger = getEngineLogger();
  const originalProfileSource = getProfileSource();
  const originalCustomRulesSource = getCustomRulesSource();
  const originalTransport = getTerminologyHttpTransport();
  const originalObserver = getTerminologyBrokerObserver();

  beforeAll(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'records-instance-di-'));
    packageCachePath = join(tempRoot, 'packages');
    bundledProfilesPath = join(tempRoot, 'bundled');
    const coreDir = join(packageCachePath, 'hl7.fhir.r4.core#4.0.1', 'package');
    await mkdir(coreDir, { recursive: true });
    await mkdir(bundledProfilesPath, { recursive: true });

    const coreDefs: StructureDefinition[] = [
      baseDef('Resource', 'resource', [field('Resource.id', 'id'), field('Resource.meta', 'Meta')]),
      baseDef('Patient', 'resource', [
        field('Patient.id', 'id'), field('Patient.meta', 'Meta'), field('Patient.birthDate', 'date'),
        field('Patient.gender', 'code'), field('Patient.maritalStatus', 'CodeableConcept'),
      ]),
      baseDef('Meta', 'complex-type', [
        field('Meta.versionId', 'id'), field('Meta.lastUpdated', 'instant'), field('Meta.profile', 'canonical', { max: '*' }),
      ]),
      baseDef('CodeableConcept', 'complex-type', [
        field('CodeableConcept.coding', 'Coding', { max: '*' }), field('CodeableConcept.text', 'string'),
      ]),
      baseDef('Coding', 'complex-type', [
        field('Coding.system', 'uri'), field('Coding.version', 'string'), field('Coding.code', 'code'), field('Coding.display', 'string'),
      ]),
    ];

    await writeFile(join(coreDir, 'package.json'), JSON.stringify({ name: 'hl7.fhir.r4.core', version: '4.0.1', fhirVersions: ['4.0.1'] }));
    await writeFile(join(coreDir, '.index.json'), JSON.stringify({
      'index-version': 2,
      files: coreDefs.map(def => ({ filename: `StructureDefinition-${def.type}.json`, resourceType: def.resourceType, url: def.url, version: def.version })),
    }));
    await Promise.all(coreDefs.map(def => writeFile(join(coreDir, `StructureDefinition-${def.type}.json`), JSON.stringify(def))));
  });

  afterEach(() => {
    setEngineLogger(originalLogger);
    setProfileSource(originalProfileSource);
    setCustomRulesSource(originalCustomRulesSource);
    setTerminologyHttpTransport(originalTransport);
    setTerminologyBrokerObserver(originalObserver);
  });

  afterAll(async () => { await rm(tempRoot, { recursive: true, force: true }); });

  const baseConfig = () => ({
    packageCachePath, bundledProfilesPath, autoDownload: false, prewarmProfileSource: false, terminologyPackageDirectories: [] as string[],
  });

  it('isolates all five DI hooks across concurrent RecordsValidator instances with zero cross-bleed', async () => {
    const globalLog = makeLogger();
    const globalResolve = vi.fn(async () => tenantProfile('id'));
    const globalRules = makeRule('rule-global', 'id.exists()', 'global-rule-violation');
    const globalTx = makeTxTransport('GLOBAL_ONLY', 'rejected-by-global', 2);
    const globalObs: TerminologyBrokerObservation[] = [];

    setEngineLogger(globalLog.logger);
    setProfileSource({ findByUrl: globalResolve, resolveProfile: globalResolve });
    setCustomRulesSource(globalRules);
    setTerminologyHttpTransport(globalTx.transport);
    setTerminologyBrokerObserver(obs => globalObs.push(obs));

    const logA = makeLogger();
    const logB = makeLogger();
    const resolveA = vi.fn(async (url: string) => { await delay(15); return url === PROFILE_URL ? tenantProfile('birthDate') : null; });
    const resolveB = vi.fn(async (url: string) => { await delay(5); return url === PROFILE_URL ? tenantProfile('gender') : null; });
    const profileSourceA: ProfileSource = { findByUrl: resolveA, resolveProfile: resolveA };
    const profileSourceB: ProfileSource = { findByUrl: resolveB, resolveProfile: resolveB };
    const txA = makeTxTransport('ALPHA_CODE', 'rejected-by-transport-a', 12);
    const txB = makeTxTransport('BETA_CODE', 'rejected-by-transport-b', 4);
    const obsA: TerminologyBrokerObservation[] = [];
    const obsB: TerminologyBrokerObservation[] = [];

    const validatorA = new RecordsValidator({
      ...baseConfig(), profileSource: profileSourceA, customRulesSource: makeRule('rule-alpha', 'gender.exists()', 'alpha-only-violation', 10),
      logger: logA.logger, terminologyHttpTransport: txA.transport, terminologyBrokerObserver: obs => obsA.push(obs),
    });
    const validatorB = new RecordsValidator({
      ...baseConfig(), profileSource: profileSourceB, customRulesSource: makeRule('rule-beta', 'birthDate.exists()', 'beta-only-violation', 5),
      logger: logB.logger, terminologyHttpTransport: txB.transport, terminologyBrokerObserver: obs => obsB.push(obs),
    });

    const patient = { resourceType: 'Patient', maritalStatus: { coding: [{ system: SYSTEM_URL, code: 'ALPHA_CODE' }] } };

    const [issuesA, issuesB] = await Promise.all([
      validatorA.validate(patient, PROFILE_URL, 'R4', makeSettings('https://tx-a.example.test/r4'), undefined, undefined, 101),
      validatorB.validate(patient, PROFILE_URL, 'R4', makeSettings('https://tx-b.example.test/r4'), undefined, undefined, 202),
    ]);

    expect(profileSourceA.resolveProfile).toHaveBeenCalled();
    expect(profileSourceB.resolveProfile).toHaveBeenCalled();
    expect(issuesA.some(i => i.path?.includes('birthDate'))).toBe(true);
    expect(issuesA.some(i => i.path?.includes('gender') && i.aspect === 'profile')).toBe(false);
    expect(issuesB.some(i => i.path?.includes('gender'))).toBe(true);
    expect(issuesB.some(i => i.path?.includes('birthDate') && i.aspect === 'profile')).toBe(false);

    expect(issuesA.some(i => i.message.includes('alpha-only-violation'))).toBe(true);
    expect(issuesA.some(i => i.message.includes('beta-only-violation') || i.message.includes('global-rule-violation'))).toBe(false);
    expect(issuesB.some(i => i.message.includes('beta-only-violation'))).toBe(true);
    expect(issuesB.some(i => i.message.includes('alpha-only-violation') || i.message.includes('global-rule-violation'))).toBe(false);

    expect(logA.messages.length).toBeGreaterThan(0);
    expect(logB.messages.length).toBeGreaterThan(0);
    expect(globalLog.messages).toEqual([]);

    expect(txA.urls.length).toBeGreaterThan(0);
    expect(txB.urls.length).toBeGreaterThan(0);
    expect(txA.urls.every(u => u.startsWith('https://tx-a.example.test/r4'))).toBe(true);
    expect(txB.urls.every(u => u.startsWith('https://tx-b.example.test/r4'))).toBe(true);
    expect(issuesA.some(i => i.aspect === 'terminology' && i.severity === 'error')).toBe(false);
    expect(issuesB.some(i => i.aspect === 'terminology' && i.severity === 'error')).toBe(true);

    expect(obsA.length).toBeGreaterThan(0);
    expect(obsB.length).toBeGreaterThan(0);
    expect(globalResolve).not.toHaveBeenCalled();
    expect(globalRules.getRulesByResourceType).not.toHaveBeenCalled();
    expect(globalTx.urls).toEqual([]);
    expect(globalObs).toEqual([]);
  });

  it('falls back cleanly to module-global defaults when an instance has no DI overrides', async () => {
    const globalLog = makeLogger();
    const globalTx = makeTxTransport('GLOBAL_OK', 'rejected-by-global-fallback', 5);
    const globalObs: TerminologyBrokerObservation[] = [];

    const globalFind = vi.fn(async (url: string) => (url === PROFILE_URL ? tenantProfile('id') : null));
    const scopedFind = vi.fn(async (url: string) => (url === PROFILE_URL ? tenantProfile('birthDate') : null));
    setEngineLogger(globalLog.logger);
    setProfileSource({ findByUrl: globalFind, resolveProfile: globalFind });
    setCustomRulesSource(makeRule('rule-global', 'id.exists()', 'global-fallback-violation'));
    setTerminologyHttpTransport(globalTx.transport);
    setTerminologyBrokerObserver(obs => globalObs.push(obs));

    const scopedTx = makeTxTransport('SCOPED_OK', 'rejected-by-scoped', 8);
    const scopedObs: TerminologyBrokerObservation[] = [];
    const defaultValidator = new RecordsValidator(baseConfig());
    const scopedValidator = new RecordsValidator({
      ...baseConfig(),
      profileSource: { findByUrl: scopedFind, resolveProfile: scopedFind },
      customRulesSource: makeRule('rule-scoped', 'gender.exists()', 'scoped-only-violation'),
      logger: makeLogger().logger,
      terminologyHttpTransport: scopedTx.transport,
      terminologyBrokerObserver: obs => scopedObs.push(obs),
    });

    const patient = { resourceType: 'Patient', maritalStatus: { coding: [{ system: SYSTEM_URL, code: 'SCOPED_OK' }] } };
    const [defaultIssues, scopedIssues] = await Promise.all([
      defaultValidator.validate(patient, PROFILE_URL, 'R4', makeSettings('https://tx-global.example.test/r4'), undefined, undefined, 303),
      scopedValidator.validate(patient, PROFILE_URL, 'R4', makeSettings('https://tx-scoped.example.test/r4'), undefined, undefined, 404),
    ]);

    expect(defaultIssues.some(i => i.path?.includes('id'))).toBe(true);
    expect(defaultIssues.some(i => i.message.includes('global-fallback-violation'))).toBe(true);
    expect(defaultIssues.some(i => i.message.includes('scoped-only-violation'))).toBe(false);
    expect(defaultIssues.some(i => i.aspect === 'terminology' && i.severity === 'error')).toBe(true);
    expect(globalLog.messages.length).toBeGreaterThan(0);
    expect(globalTx.urls.length).toBeGreaterThan(0);
    expect(globalTx.urls.every(u => u.startsWith('https://tx-global.example.test/r4'))).toBe(true);
    expect(globalObs.length).toBeGreaterThan(0);

    expect(scopedIssues.some(i => i.path?.includes('birthDate'))).toBe(true);
    expect(scopedIssues.some(i => i.message.includes('scoped-only-violation'))).toBe(true);
    expect(scopedIssues.some(i => i.message.includes('global-fallback-violation'))).toBe(false);
    expect(scopedIssues.some(i => i.aspect === 'terminology' && i.severity === 'error')).toBe(false);
    expect(scopedTx.urls.every(u => u.startsWith('https://tx-scoped.example.test/r4'))).toBe(true);
    expect(scopedObs.length).toBeGreaterThan(0);
  });

  it('propagates instance-scoped DI through validateBatch, loadProfileWithSnapshot, and partial overrides', async () => {
    const globalResolve = vi.fn(async (url: string) => (url === PROFILE_URL ? tenantProfile('id') : null));
    setProfileSource({ findByUrl: globalResolve, resolveProfile: globalResolve });

    const partialLog = makeLogger();
    const partialValidator = new RecordsValidator({
      ...baseConfig(),
      logger: partialLog.logger,
      customRulesSource: makeRule('rule-partial', 'gender.exists()', 'partial-override-violation'),
    });
    const batchResolve = async (url: string) => (url === PROFILE_URL ? tenantProfile('birthDate') : null);
    const batchValidator = new RecordsValidator({
      ...baseConfig(),
      logger: makeLogger().logger,
      profileSource: { findByUrl: batchResolve, resolveProfile: batchResolve },
      customRulesSource: makeRule('rule-batch', 'birthDate.exists()', 'batch-override-violation'),
    });

    const settings = makeSettings();
    const patient = { resourceType: 'Patient' };
    const [partialBatch, batchResult, loadedProfile] = await Promise.all([
      partialValidator.validateBatch([patient], { profileUrl: PROFILE_URL, fhirVersion: 'R4', settings, organizationId: 505 }),
      batchValidator.validateBatch([patient], { profileUrl: PROFILE_URL, fhirVersion: 'R4', settings, organizationId: 606 }),
      batchValidator.loadProfileWithSnapshot(PROFILE_URL, 'R4'),
    ]);

    const partialIssues = partialBatch.get(patient) as Array<{ message: string; path?: string }>;
    const batchIssues = batchResult.get(patient) as Array<{ message: string; path?: string }>;

    expect(globalResolve).toHaveBeenCalled();
    expect(partialLog.messages.length).toBeGreaterThan(0);
    expect(partialIssues.some(i => i.message.includes('partial-override-violation'))).toBe(true);
    expect(partialIssues.some(i => i.path?.includes('id'))).toBe(true);
    expect(batchIssues.some(i => i.message.includes('batch-override-violation'))).toBe(true);
    expect(batchIssues.some(i => i.path?.includes('birthDate'))).toBe(true);
    expect(loadedProfile?.id).toBe('di-patient-birthDate');
  });
});
