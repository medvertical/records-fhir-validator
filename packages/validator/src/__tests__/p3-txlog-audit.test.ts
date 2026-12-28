import type { ValidationIssue } from '@records-fhir/validation-types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TerminologyExecutor } from '../core/executors/terminology-executor.js';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { getValueAtPath } from '../core/validation-utils.js';
import { attachCodeSystemSupplements } from '../validators/codesystem-supplement-lookup.js';
import {
  collectTerminologyAuditLog,
  createTerminologyAuditLogCollector,
  DEFAULT_TERMINOLOGY_AUDIT_MAX_ENTRIES,
  getActiveTerminologyAuditLog,
  isTerminologyAuditLogActive,
  runWithTerminologyAuditLog,
  sanitizeTxServerUrl,
  summarizeTerminologyAuditLog,
  type TerminologyAuditEntry,
} from '../validators/terminology-audit-log.js';
import {
  setTerminologyHttpTransport,
  TerminologyHttpError,
  type TerminologyHttpRequestConfig,
  type TerminologyHttpTransport,
} from '../validators/terminology-http-transport.js';
import { ValueSetCache } from '../validators/valueset-cache.js';
import { ValueSetValidator } from '../validators/valueset-validator.js';
import type { CodeSystem, ValueSet } from '../validators/valueset-types.js';

function element(path: string, overrides: Partial<ElementDefinition> = {}): ElementDefinition {
  return {
    id: path,
    path,
    min: 0,
    max: '1',
    ...overrides,
  };
}

function makeStructureDef(
  type: string,
  elements: ElementDefinition[],
  contained?: unknown[],
): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url: `https://example.test/StructureDefinition/${type}`,
    name: type,
    status: 'active',
    kind: 'resource',
    abstract: false,
    type,
    ...(contained ? { contained } : {}),
    snapshot: { element: [element(type), ...elements] },
  } as StructureDefinition;
}

function createIsolatedExecutor(config?: Parameters<ValueSetValidator['setResolutionConfig']>[0]): {
  cache: ValueSetCache;
  validator: ValueSetValidator;
  executor: TerminologyExecutor;
} {
  const cache = new ValueSetCache();
  const validator = new ValueSetValidator(cache, undefined, []);
  validator.setResolutionConfig({
    strategy: 'local-only',
    reportUnverifiedBindings: true,
    ...config,
  });
  const executor = new TerminologyExecutor(validator, cache);
  return { cache, validator, executor };
}

function stripTimestamps(issues: ValidationIssue[]): Array<Omit<ValidationIssue, 'timestamp'>> {
  return issues.map(({ timestamp: _ts, ...rest }) => rest);
}

describe('p3-txlog-audit: Deterministic Terminology Audit Log', () => {
  afterEach(() => {
    setTerminologyHttpTransport(null);
    vi.restoreAllMocks();
  });

  describe('sanitizeTxServerUrl and collector primitives', () => {
    it('strips userinfo, query parameters, fragments, and auth scopes from txServer URLs', () => {
      expect(
        sanitizeTxServerUrl('https://alice:s3cr3t@tx.example.test/r4/?api_key=abc&token=xyz#section'),
      ).toBe('https://tx.example.test/r4');
      expect(
        sanitizeTxServerUrl('https://tx.example.test/fhir?secret=123|auth:deadbeef12345678'),
      ).toBe('https://tx.example.test/fhir');
      expect(sanitizeTxServerUrl('http://localhost:8080/tx/')).toBe('http://localhost:8080/tx');
      expect(sanitizeTxServerUrl('file:///etc/passwd')).toBeUndefined();
      expect(sanitizeTxServerUrl('javascript:alert(1)')).toBeUndefined();
      expect(sanitizeTxServerUrl('   ')).toBeUndefined();
      expect(sanitizeTxServerUrl(undefined)).toBeUndefined();
    });

    it('produces deterministic summary counts and lexicographically sorted txServersUsed', () => {
      const collector = createTerminologyAuditLogCollector();
      collector.record({
        path: 'Observation.status',
        system: 'http://hl7.org/fhir/observation-status',
        code: 'final',
        valueSet: 'http://hl7.org/fhir/ValueSet/observation-status',
        bindingStrength: 'required',
        source: 'local-expansion',
        outcome: 'valid',
        durationMs: 0.4,
      });
      collector.record({
        path: 'Observation.code.coding[0]',
        system: 'http://loinc.org',
        code: '8867-4',
        source: 'remote-tx',
        txServer: 'https://z-tx.example.test/r4?token=secret',
        outcome: 'valid',
        durationMs: 12.3,
      });
      collector.record({
        path: 'Observation.code.coding[1]',
        system: 'http://snomed.info/sct',
        code: '386661006',
        source: 'cache',
        txServer: 'https://a-tx.example.test/r4?api_key=hidden',
        outcome: 'valid',
        durationMs: 0.1,
      });
      collector.record({
        path: 'Observation.category[0].coding[0]',
        system: 'http://example.test/cs/intensional',
        code: 'X',
        valueSet: 'http://example.test/vs/intensional',
        bindingStrength: 'extensible',
        source: 'unverified',
        outcome: 'unverified',
        durationMs: 0.2,
      });
      collector.record({
        path: 'Observation.interpretation[0].coding[0]',
        system: 'http://example.test/cs/local',
        code: 'H',
        display: 'Hoch',
        source: 'supplement',
        outcome: 'valid',
        durationMs: 0.3,
      });

      const summary = summarizeTerminologyAuditLog(collector.entries);
      expect(summary).toEqual({
        total: 5,
        bySource: {
          'local-expansion': 1,
          'local-codesystem': 0,
          supplement: 1,
          cache: 1,
          'remote-tx': 1,
          unverified: 1,
        },
        byOutcome: {
          valid: 4,
          invalid: 0,
          'display-mismatch': 0,
          unverified: 1,
          error: 0,
        },
        remoteCalls: 1,
        cacheHits: 1,
        unverifiedCount: 1,
        txServersUsed: ['https://a-tx.example.test/r4', 'https://z-tx.example.test/r4'],
      });
      expect(collector.maxEntries).toBe(DEFAULT_TERMINOLOGY_AUDIT_MAX_ENTRIES);
      expect(collector.truncated).toBe(false);
      expect(collector.droppedCount).toBe(0);
    });
  });

  describe('local expansion and cache hit tracking', () => {
    const colorSystem = 'https://example.test/CodeSystem/colors';
    const colorValueSetUrl = 'https://example.test/ValueSet/colors';
    const colorValueSet: ValueSet = {
      resourceType: 'ValueSet',
      url: colorValueSetUrl,
      version: '1.0.0',
      status: 'active',
      compose: {
        include: [{
          system: colorSystem,
          concept: [
            { code: 'red', display: 'Red' },
            { code: 'blue', display: 'Blue' },
          ],
        }],
      },
    };
    const sd = makeStructureDef('Basic', [
      element('Basic.code', {
        type: [{ code: 'code' }],
        binding: { strength: 'required', valueSet: colorValueSetUrl },
      }),
    ]);

    it('records local-expansion on first lookup, cache on subsequent lookup, and invalid outcome on bad code', async () => {
      const { validator, executor } = createIsolatedExecutor();
      validator.registerExternalTerminologyResource(colorValueSet, 'R4');

      const first = await executor.validateWithAuditLog({
        resource: { resourceType: 'Basic', code: 'red' },
        structureDef: sd,
        getValueAtPath,
        fhirVersion: 'R4',
      });
      expect(first.issues).toEqual([]);
      expect(first.auditLog.entries).toHaveLength(1);
      expect(first.auditLog.entries[0]).toMatchObject({
        seq: 1,
        path: 'Basic.code',
        code: 'red',
        valueSet: colorValueSetUrl,
        bindingStrength: 'required',
        source: 'local-expansion',
        outcome: 'valid',
      });
      expect(first.auditLog.entries[0].durationMs).toBeGreaterThanOrEqual(0);

      // Second validation uses the cached ValueSet expansion.
      const second = await executor.validateWithAuditLog({
        resource: { resourceType: 'Basic', code: 'blue' },
        structureDef: sd,
        getValueAtPath,
        fhirVersion: 'R4',
      });
      expect(second.issues).toEqual([]);
      expect(second.auditLog.entries).toHaveLength(1);
      expect(second.auditLog.entries[0]).toMatchObject({
        seq: 1,
        path: 'Basic.code',
        code: 'blue',
        valueSet: colorValueSetUrl,
        bindingStrength: 'required',
        source: 'cache',
        outcome: 'valid',
      });
      expect(second.auditLog.summary.cacheHits).toBe(1);

      // Invalid code reports outcome: 'invalid' with message.
      const invalid = await executor.validateWithAuditLog({
        resource: { resourceType: 'Basic', code: 'green' },
        structureDef: sd,
        getValueAtPath,
        fhirVersion: 'R4',
      });
      expect(invalid.issues.some(i => i.severity === 'error')).toBe(true);
      expect(invalid.auditLog.entries[0]).toMatchObject({
        path: 'Basic.code',
        code: 'green',
        valueSet: colorValueSetUrl,
        bindingStrength: 'required',
        outcome: 'invalid',
      });
      expect(invalid.auditLog.entries[0].message).toBeTruthy();
    });

    it('records contained ValueSet expansion lookups and additional binding purposes', async () => {
      const containedVs: ValueSet = {
        resourceType: 'ValueSet',
        url: 'https://example.test/ValueSet/contained-status',
        status: 'active',
        expansion: {
          contains: [{ system: colorSystem, code: 'red', display: 'Red' }],
        },
      };
      const maxVsUrl = 'https://example.test/ValueSet/max-colors';
      const maxVs: ValueSet = {
        resourceType: 'ValueSet',
        url: maxVsUrl,
        status: 'active',
        compose: {
          include: [{ system: colorSystem, concept: [{ code: 'red' }, { code: 'blue' }] }],
        },
      };
      const sdWithContained = makeStructureDef(
        'Basic',
        [
          element('Basic.code', {
            type: [{ code: 'CodeableConcept' }],
            binding: {
              strength: 'extensible',
              valueSet: '#local-vs',
              additional: [
                { purpose: 'maximum', valueSet: maxVsUrl },
              ],
            } as ElementDefinition['binding'],
          }),
        ],
        [{ ...containedVs, id: 'local-vs' }],
      );

      const { validator, executor } = createIsolatedExecutor();
      validator.registerExternalTerminologyResource(maxVs, 'R5');

      const { auditLog } = await executor.validateWithAuditLog({
        resource: {
          resourceType: 'Basic',
          code: { coding: [{ system: colorSystem, code: 'red' }] },
        },
        structureDef: sdWithContained,
        getValueAtPath,
        fhirVersion: 'R5',
      });

      const primaryEntry = auditLog.entries.find(e => e.valueSet === '#local-vs');
      const maxEntry = auditLog.entries.find(e => e.valueSet === maxVsUrl);
      expect(primaryEntry).toMatchObject({
        path: 'Basic.code.coding[0]',
        system: colorSystem,
        code: 'red',
        bindingStrength: 'extensible',
        source: 'local-expansion',
        outcome: 'valid',
      });
      expect(maxEntry).toMatchObject({
        path: 'Basic.code.coding[0]',
        system: colorSystem,
        code: 'red',
        bindingStrength: 'required',
        bindingPurpose: 'maximum',
        source: 'local-expansion',
        outcome: 'valid',
      });
    });
  });

  describe('local CodeSystem and CodeSystem Supplement evaluation', () => {
    const localSystem = 'https://example.test/CodeSystem/clinical-status';
    const baseCodeSystem: CodeSystem = {
      resourceType: 'CodeSystem',
      url: localSystem,
      version: '2.0.0',
      status: 'active',
      content: 'complete',
      language: 'en',
      concept: [
        { code: 'active', display: 'Active' },
        { code: 'resolved', display: 'Resolved' },
      ],
    };

    const sd = makeStructureDef('Observation', [
      element('Observation.code', {
        type: [{ code: 'CodeableConcept' }],
      }),
    ]);

    it('records local-codesystem valid, invalid, and display-mismatch outcomes', async () => {
      const { validator, executor } = createIsolatedExecutor();
      validator.registerExternalTerminologyResource(baseCodeSystem, 'R4');

      const validRun = await executor.validateWithAuditLog({
        resource: {
          resourceType: 'Observation',
          code: { coding: [{ system: localSystem, code: 'active', display: 'Active' }] },
        },
        structureDef: sd,
        getValueAtPath,
        fhirVersion: 'R4',
      });
      expect(validRun.issues).toEqual([]);
      expect(validRun.auditLog.entries).toContainEqual(expect.objectContaining({
        path: 'Observation.code.coding[0]',
        system: localSystem,
        code: 'active',
        display: 'Active',
        source: 'local-codesystem',
        outcome: 'valid',
      }));

      const badDisplayRun = await executor.validateWithAuditLog({
        resource: {
          resourceType: 'Observation',
          code: { coding: [{ system: localSystem, code: 'active', display: 'Totally Wrong' }] },
        },
        structureDef: sd,
        getValueAtPath,
        fhirVersion: 'R4',
      });
      expect(badDisplayRun.issues.some(i => i.code === 'terminology-display-mismatch')).toBe(true);
      expect(badDisplayRun.auditLog.entries).toContainEqual(expect.objectContaining({
        path: 'Observation.code.coding[0]',
        system: localSystem,
        code: 'active',
        display: 'Totally Wrong',
        source: 'local-codesystem',
        outcome: 'display-mismatch',
      }));

      const badCodeRun = await executor.validateWithAuditLog({
        resource: {
          resourceType: 'Observation',
          code: { coding: [{ system: localSystem, code: 'does-not-exist' }] },
        },
        structureDef: sd,
        getValueAtPath,
        fhirVersion: 'R4',
      });
      expect(badCodeRun.issues.some(i => i.code === 'terminology-code-invalid')).toBe(true);
      expect(badCodeRun.auditLog.entries).toContainEqual(expect.objectContaining({
        path: 'Observation.code.coding[0]',
        system: localSystem,
        code: 'does-not-exist',
        source: 'local-codesystem',
        outcome: 'invalid',
      }));
    });

    it('records source: supplement when a CodeSystem supplement authorizes the display', async () => {
      const { validator, executor } = createIsolatedExecutor();
      const baseWithSupplement: CodeSystem = { ...baseCodeSystem };
      const germanSupplement: CodeSystem = {
        resourceType: 'CodeSystem',
        url: 'https://example.test/CodeSystem/clinical-status-de',
        version: '2.0.0',
        status: 'active',
        content: 'supplement',
        supplements: localSystem,
        language: 'de',
        concept: [
          {
            code: 'active',
            designation: [{ language: 'de', value: 'Aktiv' }],
          },
        ],
      };
      attachCodeSystemSupplements(baseWithSupplement, [germanSupplement]);
      validator.registerExternalTerminologyResource(baseWithSupplement, 'R4');

      const { issues, auditLog } = await executor.validateWithAuditLog({
        resource: {
          resourceType: 'Observation',
          language: 'de',
          code: { coding: [{ system: localSystem, code: 'active', display: 'Aktiv' }] },
        },
        structureDef: sd,
        getValueAtPath,
        fhirVersion: 'R4',
      });

      expect(issues.filter(i => i.severity === 'error')).toEqual([]);
      expect(auditLog.entries).toContainEqual(expect.objectContaining({
        path: 'Observation.code.coding[0]',
        system: localSystem,
        code: 'active',
        display: 'Aktiv',
        source: 'supplement',
        outcome: 'valid',
      }));
      expect(auditLog.summary.bySource.supplement).toBeGreaterThanOrEqual(1);
    });

    it('records source: supplement when validating concepts declared in a CodeSystem supplement resource', async () => {
      const { validator, executor } = createIsolatedExecutor();
      validator.registerExternalTerminologyResource(baseCodeSystem, 'R4');
      const csSd = makeStructureDef('CodeSystem', []);

      const { issues, auditLog } = await executor.validateWithAuditLog({
        resource: {
          resourceType: 'CodeSystem',
          url: 'https://example.test/CodeSystem/clinical-status-fr',
          status: 'active',
          content: 'supplement',
          supplements: localSystem,
          concept: [
            { code: 'active', display: 'Actif' },
            { code: 'ghost', display: 'Fantôme' },
          ],
        },
        structureDef: csSd,
        getValueAtPath,
        fhirVersion: 'R4',
      });

      expect(issues.some(i => i.code === 'tx-codesystem-supplement-concept-unknown')).toBe(true);
      expect(auditLog.entries).toContainEqual(expect.objectContaining({
        path: 'CodeSystem.concept[0]',
        system: localSystem,
        code: 'active',
        source: 'supplement',
        outcome: 'valid',
      }));
      expect(auditLog.entries).toContainEqual(expect.objectContaining({
        path: 'CodeSystem.concept[1]',
        system: localSystem,
        code: 'ghost',
        source: 'supplement',
        outcome: 'invalid',
      }));
    });
  });

  describe('remote $validate-code, operation cache hits, and URL sanitization', () => {
    const rawSecretServerUrl = 'https://txuser:s3cr3tPass@tx.example.test/r4?api_key=leak-me&token=jwt-secret#frag';
    const expectedCleanServerUrl = 'https://tx.example.test/r4';
    const remoteVsUrl = 'https://example.test/ValueSet/remote-labs';
    const remoteSystem = 'http://loinc.org';

    it('records remote-tx on first remote $validate-code, cache on second, and strips all credentials/tokens', async () => {
      const getMock = vi.fn(async (url: string, config?: TerminologyHttpRequestConfig) => {
        const params = config?.params ?? {};
        if (url.includes('/ValueSet/$validate-code')) {
          const valid = params.code === '8867-4';
          return {
            status: 200,
            statusText: 'OK',
            headers: {},
            data: {
              resourceType: 'Parameters',
              parameter: [
                { name: 'result', valueBoolean: valid },
                ...(valid ? [] : [{ name: 'message', valueString: `Code '${String(params.code)}' is not in ValueSet` }]),
              ],
            },
          };
        }
        if (url.includes('/CodeSystem/$validate-code')) {
          const code = String(params.code ?? '');
          if (code === '500-err') {
            throw new TerminologyHttpError('Server exploded at https://txuser:s3cr3tPass@tx.example.test/r4?token=boom Authorization: Bearer leaked-bearer', {
              response: { status: 500, data: { resourceType: 'OperationOutcome', issue: [] } },
            });
          }
          const valid = code === '8867-4';
          return {
            status: 200,
            statusText: 'OK',
            headers: {},
            data: {
              resourceType: 'Parameters',
              parameter: [
                { name: 'result', valueBoolean: valid },
                { name: 'display', valueString: 'Heart rate' },
              ],
            },
          };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const postMock = vi.fn(async () => {
        throw new Error('Unexpected POST');
      });
      setTerminologyHttpTransport({
        get: getMock as unknown as TerminologyHttpTransport['get'],
        post: postMock as unknown as TerminologyHttpTransport['post'],
      });

      const { executor } = createIsolatedExecutor({
        strategy: 'local-first',
        serverUrl: rawSecretServerUrl,
        auth: { type: 'bearer', token: 'bearer-secret-token' },
        serverDelegation: { expandValueSets: false, validateCodes: true, cacheResults: true, cacheTTLSeconds: 300 },
        servers: [],
      });

      const sd = makeStructureDef('Observation', [
        element('Observation.code', {
          type: [{ code: 'CodeableConcept' }],
          binding: { strength: 'required', valueSet: remoteVsUrl },
        }),
      ]);

      const resource = {
        resourceType: 'Observation',
        code: { coding: [{ system: remoteSystem, code: '8867-4', display: 'Heart rate' }] },
      };

      const first = await executor.validateWithAuditLog({
        resource,
        structureDef: sd,
        getValueAtPath,
        fhirVersion: 'R4',
      });

      const vsEntry1 = first.auditLog.entries.find(e => e.valueSet === remoteVsUrl);
      const csEntry1 = first.auditLog.entries.find(e => !e.valueSet && e.system === remoteSystem);
      expect(vsEntry1).toMatchObject({
        path: 'Observation.code.coding[0]',
        system: remoteSystem,
        code: '8867-4',
        valueSet: remoteVsUrl,
        bindingStrength: 'required',
        source: 'remote-tx',
        txServer: expectedCleanServerUrl,
        outcome: 'valid',
      });
      expect(csEntry1).toMatchObject({
        path: 'Observation.code.coding[0]',
        system: remoteSystem,
        code: '8867-4',
        source: 'remote-tx',
        txServer: expectedCleanServerUrl,
        outcome: 'valid',
      });
      expect(first.auditLog.summary.remoteCalls).toBe(2);
      expect(first.auditLog.summary.txServersUsed).toEqual([expectedCleanServerUrl]);

      // Verify zero credential/token leakage anywhere in the serialized audit log.
      const serializedFirst = JSON.stringify(first.auditLog);
      for (const secret of ['txuser', 's3cr3tPass', 'api_key', 'leak-me', 'jwt-secret', 'bearer-secret-token', 'frag', 'Authorization']) {
        expect(serializedFirst).not.toContain(secret);
      }

      const callsAfterFirst = getMock.mock.calls.length;

      // Second validation must hit TerminologyOperationCache for both ValueSet & CodeSystem!
      const second = await executor.validateWithAuditLog({
        resource,
        structureDef: sd,
        getValueAtPath,
        fhirVersion: 'R4',
      });
      expect(getMock.mock.calls.length).toBe(callsAfterFirst);
      const vsEntry2 = second.auditLog.entries.find(e => e.valueSet === remoteVsUrl);
      const csEntry2 = second.auditLog.entries.find(e => !e.valueSet && e.system === remoteSystem);
      expect(vsEntry2).toMatchObject({
        source: 'cache',
        txServer: expectedCleanServerUrl,
        outcome: 'valid',
      });
      expect(csEntry2).toMatchObject({
        source: 'cache',
        txServer: expectedCleanServerUrl,
        outcome: 'valid',
      });
      expect(second.auditLog.summary.remoteCalls).toBe(0);
      expect(second.auditLog.summary.cacheHits).toBe(2);

      // Server 500 error produces outcome: 'error' with scrubbed message.
      const errorSd = makeStructureDef('Observation', [
        element('Observation.code', { type: [{ code: 'CodeableConcept' }] }),
      ]);
      const errorRun = await executor.validateWithAuditLog({
        resource: {
          resourceType: 'Observation',
          code: { coding: [{ system: remoteSystem, code: '500-err' }] },
        },
        structureDef: errorSd,
        getValueAtPath,
        fhirVersion: 'R4',
      });
      expect(errorRun.auditLog.entries).toContainEqual(expect.objectContaining({
        system: remoteSystem,
        code: '500-err',
        source: 'remote-tx',
        txServer: expectedCleanServerUrl,
        outcome: 'error',
      }));
      expect(JSON.stringify(errorRun.auditLog)).not.toContain('leaked-bearer');
    });
  });

  describe('unverified intensional bindings', () => {
    it('records source: unverified and outcome: unverified for an intensional SNOMED filter in local-only mode', async () => {
      const intensionalVsUrl = 'https://example.test/ValueSet/intensional-snomed-findings';
      const intensionalVs: ValueSet = {
        resourceType: 'ValueSet',
        url: intensionalVsUrl,
        status: 'active',
        compose: {
          include: [{
            system: 'http://snomed.info/sct',
            filter: [{ property: 'concept', op: 'is-a', value: '404684003' }],
          }],
        },
      };
      const sd = makeStructureDef('Condition', [
        element('Condition.code', {
          type: [{ code: 'CodeableConcept' }],
          binding: { strength: 'extensible', valueSet: intensionalVsUrl },
        }),
      ]);

      const { validator, executor } = createIsolatedExecutor({
        strategy: 'local-only',
        reportUnverifiedBindings: true,
      });
      validator.registerExternalTerminologyResource(intensionalVs, 'R4');

      const { auditLog } = await executor.validateWithAuditLog({
        resource: {
          resourceType: 'Condition',
          code: { coding: [{ system: 'http://snomed.info/sct', code: '386661006', display: 'Fever' }] },
        },
        structureDef: sd,
        getValueAtPath,
        fhirVersion: 'R4',
      });

      const bindingEntry = auditLog.entries.find(e => e.valueSet === intensionalVsUrl);
      expect(bindingEntry).toMatchObject({
        path: 'Condition.code.coding[0]',
        system: 'http://snomed.info/sct',
        code: '386661006',
        valueSet: intensionalVsUrl,
        bindingStrength: 'extensible',
        source: 'unverified',
        outcome: 'unverified',
      });
      expect(auditLog.summary.unverifiedCount).toBeGreaterThanOrEqual(1);
    });
  });

  describe('AsyncLocalStorage concurrent isolation', () => {
    it('never cross-contaminates audit entries across concurrent async validations', async () => {
      setTerminologyHttpTransport({
        get: (async <T = unknown>(_url: string, config?: TerminologyHttpRequestConfig) => {
          const code = String(config?.params?.code ?? '');
          // Deliberately skew response latency so slower/faster branches interleave.
          const delayMs = code.endsWith('-0') ? 25 : code.endsWith('-1') ? 5 : 15;
          await new Promise(resolve => setTimeout(resolve, delayMs));
          return {
            status: 200,
            statusText: 'OK',
            headers: {},
            data: {
              resourceType: 'Parameters',
              parameter: [{ name: 'result', valueBoolean: true }],
            } as T,
          };
        }),
        post: async () => { throw new Error('Unexpected POST'); },
      });

      const sd = makeStructureDef('Observation', [
        element('Observation.code', {
          type: [{ code: 'CodeableConcept' }],
          binding: { strength: 'required', valueSet: 'https://example.test/ValueSet/concurrent-vs' },
        }),
      ]);

      const runs = await Promise.all(
        [0, 1, 2, 3].map(idx => {
          const { executor } = createIsolatedExecutor({
            strategy: 'local-first',
            serverUrl: 'https://tx.example.test/r4',
            serverDelegation: { expandValueSets: false, validateCodes: true, cacheResults: true, cacheTTLSeconds: 300 },
          });
          const uniqueCode = `CODE-${idx}`;
          return collectTerminologyAuditLog({}, async () => {
            await executor.validate({
              resource: {
                resourceType: 'Observation',
                code: { coding: [{ system: 'http://loinc.org', code: uniqueCode }] },
              },
              structureDef: sd,
              getValueAtPath,
              fhirVersion: 'R4',
            });
            return uniqueCode;
          });
        }),
      );

      for (let idx = 0; idx < runs.length; idx++) {
        const expectedCode = `CODE-${idx}`;
        expect(runs[idx].result).toBe(expectedCode);
        expect(runs[idx].auditLog.entries.length).toBeGreaterThanOrEqual(2);
        expect(runs[idx].auditLog.entries.every(e => e.code === expectedCode)).toBe(true);
        expect(runs[idx].auditLog.entries.map(e => e.seq)).toEqual(
          runs[idx].auditLog.entries.map((_, i) => i + 1),
        );
      }
    });
  });

  describe('maxEntries cap and truncation metadata', () => {
    it('enforces maxEntries cap with accurate truncated flag, droppedCount, and monotonic seq', async () => {
      const vsUrl = 'https://example.test/ValueSet/many-codes';
      const system = 'https://example.test/CodeSystem/many-codes';
      const concepts = Array.from({ length: 10 }, (_, i) => ({ code: `C${i}` }));
      const vs: ValueSet = {
        resourceType: 'ValueSet',
        url: vsUrl,
        status: 'active',
        compose: { include: [{ system, concept: concepts }] },
      };
      const sd = makeStructureDef('Observation', [
        element('Observation.category', {
          max: '*',
          type: [{ code: 'CodeableConcept' }],
          binding: { strength: 'required', valueSet: vsUrl },
        }),
      ]);

      const { validator, executor } = createIsolatedExecutor();
      validator.registerExternalTerminologyResource(vs, 'R4');

      const categories = concepts.map(c => ({ coding: [{ system, code: c.code }] }));
      const uncapped = await executor.validateWithAuditLog({
        resource: { resourceType: 'Observation', category: categories },
        structureDef: sd,
        getValueAtPath,
        fhirVersion: 'R4',
      });
      const totalEntries = uncapped.auditLog.entries.length;
      expect(totalEntries).toBeGreaterThanOrEqual(10);
      expect(uncapped.auditLog.truncated).toBe(false);
      expect(uncapped.auditLog.droppedCount).toBe(0);

      const capped = await executor.validateWithAuditLog(
        {
          resource: { resourceType: 'Observation', category: categories },
          structureDef: sd,
          getValueAtPath,
          fhirVersion: 'R4',
        },
        { maxEntries: 3 },
      );
      expect(capped.auditLog.entries).toHaveLength(3);
      expect(capped.auditLog.entries.map((e: TerminologyAuditEntry) => e.seq)).toEqual([1, 2, 3]);
      expect(capped.auditLog.truncated).toBe(true);
      expect(capped.auditLog.droppedCount).toBe(totalEntries - 3);
      expect(capped.auditLog.maxEntries).toBe(3);

      const zeroCap = await executor.validateWithAuditLog(
        {
          resource: { resourceType: 'Observation', category: categories },
          structureDef: sd,
          getValueAtPath,
          fhirVersion: 'R4',
        },
        { maxEntries: 0 },
      );
      expect(zeroCap.auditLog.entries).toHaveLength(0);
      expect(zeroCap.auditLog.truncated).toBe(true);
      expect(zeroCap.auditLog.droppedCount).toBe(totalEntries);
    });
  });

  describe('zero drift when disabled and PHI/clinical text non-persistence', () => {
    it('produces identical ValidationIssues whether txLog is disabled or enabled and never persists clinical narrative text', async () => {
      const system = 'https://example.test/CodeSystem/obs-codes';
      const vsUrl = 'https://example.test/ValueSet/obs-codes';
      const cs: CodeSystem = {
        resourceType: 'CodeSystem',
        url: system,
        status: 'active',
        content: 'complete',
        concept: [{ code: 'valid-code', display: 'Valid Display' }],
      };
      const vs: ValueSet = {
        resourceType: 'ValueSet',
        url: vsUrl,
        status: 'active',
        compose: { include: [{ system, concept: [{ code: 'valid-code', display: 'Valid Display' }] }] },
      };
      const sd = makeStructureDef('Observation', [
        element('Observation.code', {
          type: [{ code: 'CodeableConcept' }],
          binding: { strength: 'required', valueSet: vsUrl },
        }),
        element('Observation.category', {
          max: '*',
          type: [{ code: 'CodeableConcept' }],
          binding: { strength: 'required', valueSet: vsUrl },
        }),
      ]);

      const resource = {
        resourceType: 'Observation',
        code: {
          text: 'Patient John Doe reports severe chest pain SSN 123-45-6789',
          coding: [{ system, code: 'valid-code', display: 'Valid Display' }],
        },
        category: [
          {
            text: 'Private clinical note: Jane Smith DOB 1980-01-01',
            coding: [{ system, code: 'bad-code', display: 'Wrong' }],
          },
        ],
      };

      const makeReady = () => {
        const ctx = createIsolatedExecutor();
        ctx.validator.registerExternalTerminologyResource(cs, 'R4');
        ctx.validator.registerExternalTerminologyResource(vs, 'R4');
        return ctx.executor;
      };

      expect(isTerminologyAuditLogActive()).toBe(false);
      expect(getActiveTerminologyAuditLog()).toBeUndefined();

      const disabledIssues = await makeReady().validate({
        resource,
        structureDef: sd,
        getValueAtPath,
        fhirVersion: 'R4',
      });

      const explicitDisabledIssues = await runWithTerminologyAuditLog({ enabled: false }, collector => {
        expect(isTerminologyAuditLogActive()).toBe(false);
        expect(collector.entries).toEqual([]);
        return makeReady().validate({
          resource,
          structureDef: sd,
          getValueAtPath,
          fhirVersion: 'R4',
        });
      });

      let callbackSnapshotCount = 0;
      const enabledCollector = createTerminologyAuditLogCollector();
      const enabledIssues = await makeReady().validate({
        resource,
        structureDef: sd,
        getValueAtPath,
        fhirVersion: 'R4',
        auditLog: { collector: enabledCollector },
        onAuditLog: snapshot => {
          callbackSnapshotCount = snapshot.entries.length;
        },
      });

      expect(stripTimestamps(explicitDisabledIssues)).toEqual(stripTimestamps(disabledIssues));
      expect(stripTimestamps(enabledIssues)).toEqual(stripTimestamps(disabledIssues));
      expect(callbackSnapshotCount).toBe(enabledCollector.entries.length);
      expect(enabledCollector.entries.length).toBeGreaterThanOrEqual(2);

      // Clinical narrative / PHI in CodeableConcept.text must never appear in audit entries.
      const serialized = JSON.stringify(enabledCollector.snapshot());
      expect(serialized).not.toContain('John Doe');
      expect(serialized).not.toContain('severe chest pain');
      expect(serialized).not.toContain('123-45-6789');
      expect(serialized).not.toContain('Jane Smith');
      expect(serialized).not.toContain('1980-01-01');
    });

    it('keeps nested { enabled: false } runs completely isolated from an outer active collector', () => {
      const outer = createTerminologyAuditLogCollector();
      runWithTerminologyAuditLog(outer, () => {
        expect(isTerminologyAuditLogActive()).toBe(true);
        outer.record({
          path: 'Patient.gender',
          code: 'male',
          source: 'local-expansion',
          outcome: 'valid',
          durationMs: 0.1,
        });
        runWithTerminologyAuditLog({ enabled: false }, () => {
          expect(isTerminologyAuditLogActive()).toBe(false);
          expect(getActiveTerminologyAuditLog()).toBeUndefined();
        });
        expect(isTerminologyAuditLogActive()).toBe(true);
      });
      expect(outer.entries).toHaveLength(1);
    });
  });
});
