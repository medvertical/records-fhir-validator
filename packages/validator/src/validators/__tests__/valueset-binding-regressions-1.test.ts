import type { ValueSet } from '../../types/fhir-types.js';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTerminologyApiHost, withTerminologyApiHost } from '../../host/preparation.js';
import { extractValueSetValidateCodeEvidence, isVerifiedCodeSystemResult, withTerminologyBindingEvidenceCollector } from '../code-system-validation-evidence.js';
import type { TerminologyApiClient } from '../terminology-api-client';
import { getTerminologyHttpTransport } from '../terminology-http-transport.js';
import { TwoPhaseShadowEvaluator } from '../terminology-two-phase-expansion';
import { bindingWithoutCodeIssues } from '../valueset-binding-validator';
import { ValueSetCache } from '../valueset-cache.js';
import { createEmptyTerminologyDiagnostics, resolveVersionedLocalBinding } from '../valueset-code-binding-subresolvers';
import { resolveValueSetCodeBinding } from '../valueset-compose-filter-validator';
import { ValueSetPackageLoader } from '../valueset-package-loader';
import { ValueSetPackageResourceAccess } from '../valueset-package-resource-access.js';
import { validateCodeSystemVersions } from '../valueset-terminology-server-validation';
import type { CodeSystem, TerminologyResolutionConfig, ValueSetComposeInclude } from '../valueset-types.js';
import { expandValueSet } from '../valueset-validation-pipeline';
import { ValueSetValidator } from '../valueset-validator.js';

describe("valueset-binding-coding-version", () => {
  const SNOMED_SYSTEM = 'http://snomed.info/sct';
  const UK_VERSION = 'http://snomed.info/sct/999000041000000102/version/20250701';
  const INTERNATIONAL_VERSION =
    'http://snomed.info/sct/900000000000207008/version/20250701';

  describe('Coding.version binding delegation', () => {
    it('routes only declared editions and isolates binding cache entries', async () => {
      vi.resetModules();
      const get = vi.fn().mockResolvedValue({
        data: {
          resourceType: 'Parameters',
          parameter: [{ name: 'result', valueBoolean: true }],
        },
      });
      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(), get  };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });
      const { ValueSetValidator } = await import('../valueset-validator');
      const validator = new ValueSetValidator();
      validator.setResolutionConfig({
        strategy: 'server-first',
        serverUrl: 'https://generic-snomed.example/fhir',
        servers: [
          {
            id: 'generic-snomed',
            url: 'https://generic-snomed.example/fhir',
            enabled: true,
            fhirVersions: ['R4'],
            preferredSystems: [SNOMED_SYSTEM],
          },
          {
            id: 'uk-edition',
            url: 'https://uk-snomed.example/fhir',
            enabled: true,
            fhirVersions: ['R4'],
            snomedEditions: ['999000041000000102'],
          },
        ],
        serverDelegation: {
          cacheResults: true,
          cacheTTLSeconds: 60,
          expandValueSets: false,
          validateCodes: true,
        },
        reportUnverifiedBindings: true,
        strictUnverifiedRequiredBindings: true,
      });
      const binding = {
        strength: 'required' as const,
        valueSet: 'http://example.org/ValueSet/version-routing',
      };

      await expect(validator.validateBinding(
        { system: SNOMED_SYSTEM, version: UK_VERSION, code: '35901911000001104' },
        binding,
        'Observation.code',
        { fhirVersion: 'R4' },
      )).resolves.toEqual([]);
      await expect(validator.validateBinding(
        {
          system: SNOMED_SYSTEM,
          version: INTERNATIONAL_VERSION,
          code: '35901911000001104',
        },
        binding,
        'Observation.code',
        { fhirVersion: 'R4' },
      )).resolves.toContainEqual(expect.objectContaining({
        code: 'terminology-binding-unverified',
      }));

      expect(get).toHaveBeenCalledTimes(1);
      expect(get.mock.calls[0]?.[0]).toBe(
        'https://uk-snomed.example/fhir/ValueSet/$validate-code',
      );
      expect(get.mock.calls[0]?.[1]).toMatchObject({
        params: { system: SNOMED_SYSTEM, systemVersion: UK_VERSION },
      });
      vi.doUnmock('../terminology-http-transport');
    });
  });
});

describe("valueset-binding-edition-evidence", () => {
  const SNOMED = 'http://snomed.info/sct';
  const VS_URL = 'http://example.org/fhir/ValueSet/malaga-binding';
  const EDITION_X = 'http://snomed.info/sct/900000000000207008/version/20250101';
  const EDITION_Y = 'http://snomed.info/sct/900000000000207008/version/20260101';
  const SNAPSHOT_SHA = 'b'.repeat(64);

  const OBSERVATION_CODE = {
    coding: [{ system: SNOMED, code: '386661006' }],
  };

  const OBSERVATION_BINDING = {
    strength: 'required' as const,
    valueSet: `${VS_URL}|1.0.0`,
  };

  const VALIDATE_OPTIONS = {
    fhirVersion: 'R4' as const,
    resourceType: 'Observation',
  };

  const DELEGATION_ON = {
    expandValueSets: true,
    validateCodes: true,
    cacheResults: true,
    cacheTTLSeconds: 300,
  };

  function parametersPayload(parameter: Array<Record<string, unknown>>) {
    return {
      status: 200,
      data: { resourceType: 'Parameters', parameter },
    };
  }

  describe('ValueSet binding CodeSystem edition evidence', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('extracts confirmed CodeSystem edition separately from ValueSet version and rejects ambiguous parameters', () => {
      const clean = extractValueSetValidateCodeEvidence(
        {
          resourceType: 'Parameters',
          parameter: [
            { name: 'result', valueBoolean: true },
            { name: 'system', valueUri: SNOMED },
            { name: 'version', valueString: EDITION_Y },
            { name: 'x-used-valueset', valueCanonical: `${VS_URL}|1.0.0` },
          ],
        },
        { system: SNOMED, valueSetUrl: VS_URL },
      );
      expect(clean).toEqual({
        codeSystemUrl: SNOMED,
        codeSystemVersion: EDITION_Y,
        valueSetVersion: '1.0.0',
      });

      const vsVersionOnly = extractValueSetValidateCodeEvidence(
        {
          resourceType: 'Parameters',
          parameter: [
            { name: 'result', valueBoolean: true },
            { name: 'x-used-valueset', valueCanonical: `${VS_URL}|2.0.0` },
          ],
        },
        { system: SNOMED, valueSetUrl: VS_URL },
      );
      expect(vsVersionOnly.valueSetVersion).toBe('2.0.0');
      expect(vsVersionOnly.codeSystemVersion).toBeUndefined();

      const wrongSystem = extractValueSetValidateCodeEvidence(
        {
          resourceType: 'Parameters',
          parameter: [
            { name: 'result', valueBoolean: true },
            { name: 'system', valueUri: 'http://loinc.org' },
            { name: 'version', valueString: '2.77' },
          ],
        },
        { system: SNOMED, valueSetUrl: VS_URL },
      );
      expect(wrongSystem.codeSystemVersion).toBeUndefined();

      const conflicting = extractValueSetValidateCodeEvidence(
        {
          resourceType: 'Parameters',
          parameter: [
            { name: 'result', valueBoolean: true },
            { name: 'system', valueUri: SNOMED },
            { name: 'version', valueString: EDITION_X },
            { name: 'x-used-system', valueCanonical: `${SNOMED}|${EDITION_Y}` },
          ],
        },
        { system: SNOMED, valueSetUrl: VS_URL },
      );
      expect(conflicting.codeSystemVersion).toBeUndefined();
    });

    it('records passing live $validate-code binding with requested Edition X and not-reported edition without creating findings', async () => {
      const getSpy = vi.spyOn(getTerminologyHttpTransport(), 'get').mockImplementation(async (url, config) => {
        expect(url).toBe('https://tx-primary.example.test/fhir/ValueSet/$validate-code');
        expect((config?.params as Record<string, string>)?.systemVersion).toBe(EDITION_X);
        return parametersPayload([
          { name: 'result', valueBoolean: true },
          { name: 'x-used-valueset', valueCanonical: `${VS_URL}|1.0.0` },
        ]);
      });

      const validator = new ValueSetValidator();
      validator.setResolutionConfig({
        strategy: 'server-first',
        serverUrl: 'https://tx-primary.example.test/fhir',
        servers: [{
          id: 'tx-primary',
          url: 'https://tx-primary.example.test/fhir',
          enabled: true,
          fhirVersions: ['R4'],
          snomedEditions: ['900000000000207008'],
        }],
        serverDelegation: DELEGATION_ON,
        defaultCodeSystemVersions: { [SNOMED]: EDITION_X },
      });

      const { issues, collector } = await withTerminologyBindingEvidenceCollector(async collector => {
        const issues = await validator.validateBinding(
          OBSERVATION_CODE,
          OBSERVATION_BINDING,
          'Observation.code',
          VALIDATE_OPTIONS,
        );
        return { issues, collector };
      });

      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(issues).toEqual([]);
      expect(collector).toHaveLength(1);
      expect(collector[0]).toMatchObject({
        path: 'Observation.code',
        bindingStrength: 'required',
        outcome: 'valid',
        valueSetUrl: VS_URL,
        valueSetVersion: '1.0.0',
        codeSystemUrl: SNOMED,
        requestedCodeSystemVersion: EDITION_X,
        editionState: 'not-reported',
        origin: 'live-validate-code',
        serverUrl: 'https://tx-primary.example.test/fhir',
      });
      expect(collector[0].evidencedCodeSystemVersion).toBeUndefined();
    });

    it('records failing live $validate-code with explicit Edition Y and preserves evidence on cache hit', async () => {
      const getSpy = vi.spyOn(getTerminologyHttpTransport(), 'get').mockResolvedValue(parametersPayload([
        { name: 'result', valueBoolean: false },
        { name: 'message', valueString: 'Code is not in ValueSet in Edition Y' },
        { name: 'system', valueUri: SNOMED },
        { name: 'version', valueString: EDITION_Y },
        { name: 'x-used-valueset', valueCanonical: `${VS_URL}|1.0.0` },
      ]));

      const validator = new ValueSetValidator();
      validator.setResolutionConfig({
        strategy: 'server-first',
        serverUrl: 'https://tx-primary.example.test/fhir',
        servers: [{
          id: 'tx-primary',
          url: 'https://tx-primary.example.test/fhir',
          enabled: true,
          fhirVersions: ['R4'],
          snomedEditions: ['900000000000207008'],
        }],
        serverDelegation: DELEGATION_ON,
        defaultCodeSystemVersions: { [SNOMED]: EDITION_X },
      });

      const first = await withTerminologyBindingEvidenceCollector(async collector => {
        const issues = await validator.validateBinding(
          OBSERVATION_CODE,
          OBSERVATION_BINDING,
          'Observation.code',
          VALIDATE_OPTIONS,
        );
        return { issues, collector };
      });

      expect(first.issues).toHaveLength(1);
      expect(first.issues[0].details).toMatchObject({
        valueSetVersion: '1.0.0',
        system: SNOMED,
        requestedCodeSystemVersion: EDITION_X,
        evidencedCodeSystemVersion: EDITION_Y,
        terminologyEditionState: 'confirmed',
        terminologyEvidenceOrigin: 'live-validate-code',
        terminologyServerUrl: 'https://tx-primary.example.test/fhir',
      });
      expect(first.collector[0]).toMatchObject({
        outcome: 'invalid',
        valueSetVersion: '1.0.0',
        requestedCodeSystemVersion: EDITION_X,
        evidencedCodeSystemVersion: EDITION_Y,
        editionState: 'confirmed',
        origin: 'live-validate-code',
        serverUrl: 'https://tx-primary.example.test/fhir',
      });
      expect(first.collector[0].cacheHit).toBeUndefined();

      // Second call hits TerminologyOperationCache — preserves original evidence and marks cacheHit.
      const second = await withTerminologyBindingEvidenceCollector(async collector => {
        await validator.validateBinding(
          OBSERVATION_CODE,
          OBSERVATION_BINDING,
          'Observation.code',
          VALIDATE_OPTIONS,
        );
        return collector;
      });
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(second[0]).toMatchObject({
        outcome: 'invalid',
        requestedCodeSystemVersion: EDITION_X,
        evidencedCodeSystemVersion: EDITION_Y,
        editionState: 'confirmed',
        origin: 'live-validate-code',
        serverUrl: 'https://tx-primary.example.test/fhir',
        cacheHit: true,
      });
    });

    it('attributes multi-server fallback evidence strictly to the server that delivered the outcome', async () => {
      const getSpy = vi.spyOn(getTerminologyHttpTransport(), 'get').mockImplementation(async url => {
        if (url.startsWith('https://tx-first.example.test')) {
          throw new Error('Primary server unavailable');
        }
        return parametersPayload([
          { name: 'result', valueBoolean: true },
          { name: 'x-used-system', valueCanonical: `${SNOMED}|${EDITION_Y}` },
        ]);
      });

      const validator = new ValueSetValidator();
      validator.setResolutionConfig({
        strategy: 'server-first',
        serverDelegation: DELEGATION_ON,
        servers: [
          { id: 'tx-1', url: 'https://tx-first.example.test/fhir', enabled: true, fhirVersions: ['R4'], snomedEditions: ['900000000000207008'] },
          { id: 'tx-2', url: 'https://tx-second.example.test/fhir', enabled: true, fhirVersions: ['R4'], snomedEditions: ['900000000000207008'] },
        ],
        defaultCodeSystemVersions: { [SNOMED]: EDITION_X },
      });

      const { issues, collector } = await withTerminologyBindingEvidenceCollector(async collector => {
        const issues = await validator.validateBinding(
          OBSERVATION_CODE,
          OBSERVATION_BINDING,
          'Observation.code',
          VALIDATE_OPTIONS,
        );
        return { issues, collector };
      });

      expect(getSpy).toHaveBeenCalledTimes(2);
      expect(issues).toEqual([]);
      expect(collector[0]).toMatchObject({
        outcome: 'valid',
        requestedCodeSystemVersion: EDITION_X,
        evidencedCodeSystemVersion: EDITION_Y,
        editionState: 'confirmed',
        origin: 'live-validate-code',
        serverUrl: 'https://tx-second.example.test/fhir',
      });
    });

    it('uses the frozen snapshot reference and reports an edition only when evidenced by the snapshot', async () => {
      const versionedVs: ValueSet = {
        resourceType: 'ValueSet',
        url: VS_URL,
        version: '1.0.0',
        status: 'active',
        compose: {
          include: [{
            system: SNOMED,
            version: EDITION_X,
            concept: [{ code: '386661006', display: 'Fever' }],
          }],
        },
      };
      const validatorConfirmed = new ValueSetValidator();
      validatorConfirmed.setSourceContext({ terminologySnapshotSha256: SNAPSHOT_SHA });
      validatorConfirmed.setResolutionConfig({
        strategy: 'local-only',
        defaultCodeSystemVersions: { [SNOMED]: EDITION_X },
      });
      validatorConfirmed.getDefinitionLookup().cache.setValueSetFile(`${VS_URL}|1.0.0`, versionedVs);
      validatorConfirmed.getDefinitionLookup().cache.setValueSetFile(VS_URL, versionedVs);

      const confirmed = await withTerminologyBindingEvidenceCollector(async collector => {
        const issues = await validatorConfirmed.validateBinding(
          OBSERVATION_CODE,
          OBSERVATION_BINDING,
          'Observation.code',
          VALIDATE_OPTIONS,
        );
        return { issues, collector };
      });
      expect(confirmed.issues).toEqual([]);
      expect(confirmed.collector[0]).toMatchObject({
        outcome: 'valid',
        valueSetUrl: VS_URL,
        valueSetVersion: '1.0.0',
        codeSystemUrl: SNOMED,
        requestedCodeSystemVersion: EDITION_X,
        evidencedCodeSystemVersion: EDITION_X,
        editionState: 'confirmed',
        origin: 'frozen-snapshot',
        snapshotSha256: SNAPSHOT_SHA,
      });

      // When the snapshot ValueSet has NO CodeSystem version, edition remains unknown (even for valid unversioned checks).
      const unversionedVs: ValueSet = {
        resourceType: 'ValueSet',
        url: VS_URL,
        version: '1.0.0',
        status: 'active',
        compose: {
          include: [{
            system: SNOMED,
            concept: [{ code: '386661006', display: 'Fever' }],
          }],
        },
      };
      const validatorUnknown = new ValueSetValidator();
      validatorUnknown.setSourceContext({ terminologySnapshotSha256: SNAPSHOT_SHA });
      validatorUnknown.setResolutionConfig({
        strategy: 'local-only',
      });
      validatorUnknown.getDefinitionLookup().cache.setValueSetFile(`${VS_URL}|1.0.0`, unversionedVs);
      validatorUnknown.getDefinitionLookup().cache.setValueSetFile(VS_URL, unversionedVs);

      const unknown = await withTerminologyBindingEvidenceCollector(async collector => {
        const issues = await validatorUnknown.validateBinding(
          OBSERVATION_CODE,
          OBSERVATION_BINDING,
          'Observation.code',
          VALIDATE_OPTIONS,
        );
        return { issues, collector };
      });
      expect(unknown.issues).toEqual([]);
      expect(unknown.collector[0]).toMatchObject({
        outcome: 'valid',
        valueSetUrl: VS_URL,
        valueSetVersion: '1.0.0',
        codeSystemUrl: SNOMED,
        editionState: 'unknown',
        origin: 'frozen-snapshot',
        snapshotSha256: SNAPSHOT_SHA,
      });
      expect(unknown.collector[0].evidencedCodeSystemVersion).toBeUndefined();
    });

    it('preserves remote $expand CodeSystem edition provenance across TerminologyApiHost delegation and host cache hits', async () => {
      const getSpy = vi.spyOn(getTerminologyHttpTransport(), 'get').mockResolvedValue({
        status: 200,
        data: {
          resourceType: 'ValueSet',
          url: VS_URL,
          version: '1.0.0',
          expansion: {
            parameter: [
              { name: 'used-codesystem', valueCanonical: `${SNOMED}|${EDITION_Y}` },
            ],
            contains: [
              { system: SNOMED, code: '386661006', display: 'Fever' },
            ],
          },
        },
      });

      const host = createTerminologyApiHost();
      const expandOnlyConfig = {
        strategy: 'server-first' as const,
        serverUrl: 'https://tx-primary.example.test/fhir',
        serverDelegation: {
          expandValueSets: true,
          validateCodes: false,
          cacheResults: true,
          cacheTTLSeconds: 300,
        },
      };

      const runWithFreshValidator = async () => {
        const validator = new ValueSetValidator();
        validator.setResolutionConfig(expandOnlyConfig);
        return withTerminologyApiHost(host, () =>
          withTerminologyBindingEvidenceCollector(async collector => {
            const issues = await validator.validateBinding(
              OBSERVATION_CODE,
              OBSERVATION_BINDING,
              'Observation.code',
              VALIDATE_OPTIONS,
            );
            return { issues, collector };
          }),
        );
      };

      const first = await runWithFreshValidator();
      const second = await runWithFreshValidator();

      expect(getSpy).toHaveBeenCalledTimes(1);
      for (const run of [first, second]) {
        expect(run.issues).toEqual([]);
        expect(run.collector).toHaveLength(1);
        expect(run.collector[0]).toMatchObject({
          path: 'Observation.code',
          outcome: 'valid',
          valueSetUrl: VS_URL,
          valueSetVersion: '1.0.0',
          codeSystemUrl: SNOMED,
          evidencedCodeSystemVersion: EDITION_Y,
          editionState: 'confirmed',
          origin: 'live-expand',
          serverUrl: 'https://tx-primary.example.test/fhir',
        });
      }
    });
  });
});

describe("valueset-binding-no-code", () => {
  const IDENTIFIER_TYPE = 'http://hl7.org/fhir/ValueSet/identifier-type';

  describe('a bound CodeableConcept without a coding', () => {
    const validator = new ValueSetValidator();

    it('asks for a code from an extensible value set, as the reference validator does', async () => {
      const issues = await validator.validateBinding(
        { text: 'Local id' },
        { strength: 'extensible', valueSet: IDENTIFIER_TYPE },
        'Patient.identifier[0].type',
      );

      expect(issues).toEqual([expect.objectContaining({
        code: 'terminology-binding-extensible-no-code',
        severity: 'warning',
        path: 'Patient.identifier[0].type',
      })]);
    });

    it('stays quiet for preferred bindings and for a bare Coding', async () => {
      await expect(validator.validateBinding(
        { text: 'Local id' },
        { strength: 'preferred', valueSet: IDENTIFIER_TYPE },
        'Patient.identifier[0].type',
      )).resolves.toEqual([]);
      await expect(validator.validateBinding(
        { system: 'http://terminology.hl7.org/CodeSystem/v2-0203' },
        { strength: 'extensible', valueSet: IDENTIFIER_TYPE },
        'Patient.identifier[0].type.coding[0]',
      )).resolves.toEqual([]);
    });

    it('treats codings with nothing but a display as no code, and says each lacks a system', async () => {
      const issues = await validator.validateBinding(
        { coding: [{ display: 'INSURANCE-ID' }, { system: 'http://terminology.hl7.org/CodeSystem/v2-0203' }] },
        { strength: 'extensible', valueSet: IDENTIFIER_TYPE },
        'Coverage.identifier[0].type',
      );

      expect(issues).toEqual([
        expect.objectContaining({
          code: 'terminology-coding-missing-system', severity: 'warning', path: 'Coverage.identifier[0].type.coding[0]',
        }),
        expect.objectContaining({
          code: 'terminology-binding-extensible-no-code', severity: 'warning', path: 'Coverage.identifier[0].type',
        }),
      ]);
    });

    it('skips empty objects that already violate ele-1 rather than cascading extensible-no-code (Fix #68)', () => {
      const vs = 'http://hl7.org/fhir/ValueSet/endpoint-connection-type';
      expect(bindingWithoutCodeIssues({}, { strength: 'extensible', valueSet: vs }, 'Endpoint.connectionType', vs, undefined)).toEqual([]);
      expect(bindingWithoutCodeIssues({ text: 'hl7-fhir-rest' }, { strength: 'extensible', valueSet: vs }, 'Endpoint.connectionType', vs, undefined)).toEqual([
        expect.objectContaining({ code: 'terminology-binding-extensible-no-code', severity: 'warning', path: 'Endpoint.connectionType' }),
      ]);
      expect(bindingWithoutCodeIssues({ coding: [{ display: 'REST' }] }, { strength: 'extensible', valueSet: vs }, 'Endpoint.connectionType', vs, undefined)).toEqual([
        expect.objectContaining({ code: 'terminology-coding-missing-system', severity: 'warning', path: 'Endpoint.connectionType.coding[0]' }),
        expect.objectContaining({ code: 'terminology-binding-extensible-no-code', severity: 'warning', path: 'Endpoint.connectionType' }),
      ]);
    });
  });
});

describe("valueset-binding-singleflight", () => {
  describe('ValueSetValidator binding single-flight', () => {
    it('shares an identical in-flight binding resolution across page concurrency', async () => {
      const validator = new ValueSetValidator();
      let release!: (value: 'valid') => void;
      const result = new Promise<'valid'>(resolve => { release = resolve; });
      const resolveCodeBinding = vi.spyOn(
        validator as unknown as { resolveCodeBinding: () => Promise<'valid'> },
        'resolveCodeBinding',
      ).mockReturnValue(result);

      const first = validator.resolveCodeBindingForBinding(
        '123', 'http://loinc.org', 'http://example.test/vs', 'required', 'R4', 'Observation.code',
      );
      const second = validator.resolveCodeBindingForBinding(
        '123', 'http://loinc.org', 'http://example.test/vs', 'required', 'R4', 'Observation.code',
      );
      expect(resolveCodeBinding).toHaveBeenCalledTimes(1);

      release('valid');
      await expect(Promise.all([first, second])).resolves.toEqual(['valid', 'valid']);
    });

    it('does not share resolutions across paths or settings epochs', async () => {
      const validator = new ValueSetValidator();
      const resolveCodeBinding = vi.spyOn(
        validator as unknown as { resolveCodeBinding: () => Promise<'valid'> },
        'resolveCodeBinding',
      ).mockResolvedValue('valid');

      await validator.resolveCodeBindingForBinding('x', undefined, 'vs', 'preferred', 'R4', 'A.code');
      validator.setResolutionConfig({ strategy: 'local-only' });
      await validator.resolveCodeBindingForBinding('x', undefined, 'vs', 'preferred', 'R4', 'B.code');
      expect(resolveCodeBinding).toHaveBeenCalledTimes(2);
    });
  });
});

describe("valueset-binding-version-validator", () => {
  const STUDY_DESIGN = 'http://hl7.org/fhir/study-design';

  function loader(valueSet: Record<string, unknown>) {
    return { loadValueSetResource: async () => valueSet } as unknown as ValueSetPackageLoader;
  }

  const coreValueSet = {
    resourceType: 'ValueSet',
    url: 'http://hl7.org/fhir/ValueSet/study-design',
    version: '5.0.0',
    status: 'active',
    compose: { include: [{ system: STUDY_DESIGN }] },
  };

  async function check(valueSet: Record<string, unknown>, version: string) {
    return validateCodeSystemVersions(
      loader(valueSet),
      { coding: [{ system: STUDY_DESIGN, version, code: 'SEVCO:01002' }] },
      [{ system: STUDY_DESIGN, version, code: 'SEVCO:01002', codingIndex: 0 }] as never,
      'extensible',
      'http://hl7.org/fhir/ValueSet/study-design',
      'Evidence.studyDesign[0]',
      { fhirVersion: 'R5' },
    );
  }

  describe('validateCodeSystemVersions', () => {
    it('holds a versionless include of a specification code system to the release of its value set', async () => {
      expect(await check(coreValueSet, '5.0.0-cibuild')).toEqual([expect.objectContaining({
        code: 'terminology-code-system-version-mismatch',
        severity: 'warning',
        path: 'Evidence.studyDesign[0].coding[0].version',
      })]);
      expect(await check(coreValueSet, '5.0.0')).toEqual([]);
    });

    it('leaves a versionless include of an IG or external code system unconstrained', async () => {
      const igValueSet = { ...coreValueSet, url: 'http://hl7.org/fhir/uv/ebm/ValueSet/study-design' };
      expect(await check(igValueSet, '5.0.0-cibuild')).toEqual([]);
    });

    it('does not compare Coding.version against not-present CodeSystem metadata stubs on versionless IG includes', async () => {
      const meddraVs = {
        resourceType: 'ValueSet',
        url: 'https://www.medizininformatik-initiative.de/fhir/ext/modul-fall/ValueSet/meddra',
        version: '2026.0.0',
        status: 'active',
        compose: { include: [{ system: 'https://www.meddra.org' }] },
      };
      const stubLoader = {
        loadValueSetResource: async () => meddraVs,
        loadCodeSystem: async () => ({
          resourceType: 'CodeSystem',
          url: 'https://www.meddra.org',
          version: '3.0.0',
          content: 'not-present',
        }),
      } as unknown as ValueSetPackageLoader;

      const issues = await validateCodeSystemVersions(
        stubLoader,
        { coding: [{ system: 'https://www.meddra.org', version: 'Version 27.0', code: '10016256' }] },
        [{ system: 'https://www.meddra.org', version: 'Version 27.0', code: '10016256', codingIndex: 0 }] as never,
        'required',
        meddraVs.url,
        'AdverseEvent.event',
        { fhirVersion: 'R4' },
      );
      expect(issues).toEqual([]);
    });

    it('still checks the package active CodeSystem version when remote evidence echoes the caller version', async () => {
      const maritalVs = {
        resourceType: 'ValueSet',
        url: 'http://hl7.org/fhir/ValueSet/marital-status',
        version: '4.0.1',
        status: 'active',
        compose: { include: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-MaritalStatus' }] },
      };
      const codeInfo = {
        system: 'http://terminology.hl7.org/CodeSystem/v3-MaritalStatus',
        version: '2018-08-12',
        code: 'M',
        codingIndex: 0,
      };
      const stubLoader = {
        loadValueSetResource: async () => maritalVs,
        loadCodeSystem: async () => ({
          resourceType: 'CodeSystem',
          url: 'http://terminology.hl7.org/CodeSystem/v3-MaritalStatus',
          version: '2.1.0',
          content: 'complete',
        }),
      } as unknown as ValueSetPackageLoader;

      const issues = await validateCodeSystemVersions(
        stubLoader,
        { coding: [codeInfo] },
        [codeInfo] as never,
        'extensible',
        maritalVs.url,
        'Patient.maritalStatus',
        {
          fhirVersion: 'R4',
          evidencedVersions: new Map([[codeInfo as never, '2018-08-12']]),
        },
      );
      expect(issues).toEqual([expect.objectContaining({
        code: 'terminology-versionless-include-mismatch',
        severity: 'warning',
        path: 'Patient.maritalStatus.coding[0].version',
      })]);
    });
  });
});

describe("valueset-incomplete-expansion-binding", () => {
  const VALUE_SET_URL = 'http://cts.nlm.nih.gov/fhir/ValueSet/2.16.840.1.113762.1.4.1010.4';
  const NDC = 'http://hl7.org/fhir/sid/ndc';

  describe('required binding against a stored expansion shorter than its total', () => {
    const roots: string[] = [];

    afterEach(async () => {
      await Promise.all(roots.splice(0).map(root => fs.rm(root, { force: true, recursive: true })));
    });

    async function harness(total: number) {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'records-incomplete-expansion-'));
      roots.push(root);
      const packagePath = path.join(root, 'us.nlm.vsac#0.11.0', 'package');
      await fs.mkdir(packagePath, { recursive: true });
      await fs.writeFile(path.join(packagePath, 'ValueSet-2.16.840.1.113762.1.4.1010.4.json'), JSON.stringify({
        resourceType: 'ValueSet',
        url: VALUE_SET_URL,
        version: '20170601',
        status: 'active',
        expansion: {
          total,
          contains: [{ system: NDC, code: '0002-1433-80' }, { system: NDC, code: '0002-1434-80' }],
        },
      }));

      const cache = new ValueSetCache();
      const packageLoader = new ValueSetPackageLoader(cache, new ValueSetPackageResourceAccess([root]));
      const resolutionConfig: TerminologyResolutionConfig = {
        strategy: 'local-only',
        serverDelegation: { expandValueSets: false, validateCodes: false, cacheResults: false, cacheTTLSeconds: 0 },
      };
      const terminologyDiagnostics = createEmptyTerminologyDiagnostics();
      const deps = {
        getExpandedValueSet: (valueSetUrl: string, fhirVersion?: 'R4' | 'R5' | 'R6') =>
          expandValueSet({ cache, apiClient: {} as TerminologyApiClient, packageLoader, resolutionConfig }, valueSetUrl, fhirVersion),
        hasTerminologyServer: () => false,
        packageLoader,
        resolutionConfig,
        resolveServerForSystem: () => undefined,
        terminologyDiagnostics,
        twoPhaseShadow: new TwoPhaseShadowEvaluator(packageLoader, resolutionConfig.twoPhaseExpansion),
        validateViaServer: async () => 'unverified' as const,
      };
      return { deps, terminologyDiagnostics };
    }

    const check = (deps: Awaited<ReturnType<typeof harness>>['deps'], code: string) =>
      resolveValueSetCodeBinding(deps, code, NDC, VALUE_SET_URL, 'required', 'R4', 'MedicationDispense.medicationCodeableConcept');

    it('leaves a miss unverified when the stored expansion is cut short', async () => {
      const { deps, terminologyDiagnostics } = await harness(81405);

      await expect(check(deps, '0002-1433-80')).resolves.toBe('valid');
      await expect(check(deps, '55513-0192-01')).resolves.toBe('unverified');
      expect(terminologyDiagnostics.unverifiedBindings.byReason['incomplete-expansion']).toBe(1);
    });

    it('keeps the error when the stored expansion is whole', async () => {
      const { deps } = await harness(2);

      await expect(check(deps, '55513-0192-01')).resolves.toBe('invalid');
    });
  });
});

describe("valueset-unenumerable-include-binding", () => {
  const VALUE_SET_URL = 'http://example.org/fhir/ValueSet/procedure-codes';
  const LOCAL_SYSTEM = 'http://example.org/fhir/CodeSystem/local-codes';
  const MISSING_SYSTEM = 'https://example.org/external/HIPPSCodes';
  const PINNED_SYSTEM = 'http://example.org/fhir/CodeSystem/pinned-codes';

  describe('required binding with unenumerable whole-system includes', () => {
    const temporaryRoots: string[] = [];

    afterEach(async () => {
      await Promise.all(temporaryRoots.splice(0).map(root =>
        fs.rm(root, { force: true, recursive: true }),
      ));
    });

    interface PackageOptions {
      pinnedVersion?: string;
      pipedVersion?: string;
      onlyUnenumerable?: boolean;
    }

    async function writePackage(root: string, options: PackageOptions): Promise<void> {
      const packagePath = path.join(root, 'example.pkg#1.0.0', 'package');
      await fs.mkdir(packagePath, { recursive: true });
      const include: Array<Record<string, unknown>> = options.onlyUnenumerable
        ? [{ system: MISSING_SYSTEM }]
        : [
          { system: LOCAL_SYSTEM, concept: [{ code: 'not-applicable' }] },
          { system: MISSING_SYSTEM },
        ];
      if (options.pinnedVersion) {
        include.push({ system: PINNED_SYSTEM, version: options.pinnedVersion });
      }
      if (options.pipedVersion) {
        include.push({ system: `${PINNED_SYSTEM}|${options.pipedVersion}` });
      }
      await fs.writeFile(
        path.join(packagePath, 'ValueSet-procedure-codes.json'),
        JSON.stringify({
          resourceType: 'ValueSet',
          url: VALUE_SET_URL,
          version: '1.0.0',
          status: 'active',
          compose: { include },
        }),
      );
      await fs.writeFile(
        path.join(packagePath, 'CodeSystem-pinned-codes.json'),
        JSON.stringify({
          resourceType: 'CodeSystem',
          url: PINNED_SYSTEM,
          version: '2.0.0',
          status: 'active',
          content: 'complete',
          concept: [{ code: 'author' }],
        }),
      );
    }

    async function makeHarness(options: PackageOptions = {}) {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'records-unenumerable-include-'));
      temporaryRoots.push(root);
      await writePackage(root, options);

      const cache = new ValueSetCache();
      const packageLoader = new ValueSetPackageLoader(
        cache,
        new ValueSetPackageResourceAccess([root]),
      );
      const resolutionConfig: TerminologyResolutionConfig = {
        strategy: 'local-only',
        serverDelegation: {
          expandValueSets: false,
          validateCodes: false,
          cacheResults: false,
          cacheTTLSeconds: 0,
        },
      };
      const apiClient = {} as TerminologyApiClient;
      const terminologyDiagnostics = createEmptyTerminologyDiagnostics();
      const deps = {
        getExpandedValueSet: (valueSetUrl: string, fhirVersion?: 'R4' | 'R5' | 'R6') =>
          expandValueSet({ cache, apiClient, packageLoader, resolutionConfig }, valueSetUrl, fhirVersion),
        hasTerminologyServer: () => false,
        packageLoader,
        resolutionConfig,
        resolveServerForSystem: () => undefined,
        terminologyDiagnostics,
        twoPhaseShadow: new TwoPhaseShadowEvaluator(packageLoader, resolutionConfig.twoPhaseExpansion),
        validateViaServer: async () => 'unverified' as const,
      };
      return { deps, terminologyDiagnostics };
    }

    it("yields 'unverified' for a code from an include whose CodeSystem is absent", async () => {
      const { deps, terminologyDiagnostics } = await makeHarness();

      const outcome = await resolveValueSetCodeBinding(
        deps, 'BB201', MISSING_SYSTEM, VALUE_SET_URL, 'required', 'R4',
        'ExplanationOfBenefit.item[0].productOrService',
      );

      expect(outcome).toBe('unverified');
      expect(terminologyDiagnostics.unverifiedBindings.byReason['unenumerable-system-include']).toBe(1);
    });

    it("yields 'unverified' when the include pins a version with no same-major local candidate", async () => {
      const { deps, terminologyDiagnostics } = await makeHarness({ pinnedVersion: '7.0.0' });

      const outcome = await resolveValueSetCodeBinding(
        deps, 'author', PINNED_SYSTEM, VALUE_SET_URL, 'required', 'R4',
        'Provenance.agent[0].type',
      );

      expect(outcome).toBe('unverified');
      expect(terminologyDiagnostics.unverifiedBindings.byReason['unenumerable-system-include']).toBe(1);
    });

    it('rejects a code from a system the compose never names, even without an expansion', async () => {
      // The http:// twin of the https:// system the value set includes.
      const otherSystem = MISSING_SYSTEM.replace('https://', 'http://');
      const withLocalConcepts = await makeHarness();
      const withoutExpansion = await makeHarness({ onlyUnenumerable: true });

      await expect(resolveValueSetCodeBinding(
        withLocalConcepts.deps, 'BB201', otherSystem, VALUE_SET_URL, 'required', 'R4',
        'ExplanationOfBenefit.item[0].modifier[0]',
      )).resolves.toBe('invalid');
      await expect(resolveValueSetCodeBinding(
        withoutExpansion.deps, 'BB201', otherSystem, VALUE_SET_URL, 'required', 'R4',
        'ExplanationOfBenefit.item[0].modifier[0]',
      )).resolves.toBe('invalid');
      await expect(resolveValueSetCodeBinding(
        withoutExpansion.deps, 'BB201', MISSING_SYSTEM, VALUE_SET_URL, 'required', 'R4',
        'ExplanationOfBenefit.item[0].modifier[0]',
      )).resolves.toBe('unverified');
    });

    it('keeps the authoritative error for a miss in a fully enumerated system', async () => {
      const { deps } = await makeHarness();

      await expect(resolveValueSetCodeBinding(
        deps, 'wrong-code', LOCAL_SYSTEM, VALUE_SET_URL, 'required', 'R4',
        'ExplanationOfBenefit.item[0].productOrService',
      )).resolves.toBe('invalid');
    });

    it('accepts codes from an enumerated concept include as valid', async () => {
      const { deps } = await makeHarness();

      await expect(resolveValueSetCodeBinding(
        deps, 'not-applicable', LOCAL_SYSTEM, VALUE_SET_URL, 'required', 'R4',
        'ExplanationOfBenefit.item[0].productOrService',
      )).resolves.toBe('valid');
    });

    it('matches a matching pinned include version authoritatively', async () => {
      const { deps } = await makeHarness({ pinnedVersion: '2.0.0' });

      await expect(resolveValueSetCodeBinding(
        deps, 'author', PINNED_SYSTEM, VALUE_SET_URL, 'required', 'R4',
        'Provenance.agent[0].type',
      )).resolves.toBe('valid');
    });

    it('keys a versioned "system|version" include under the bare canonical', async () => {
      const { deps } = await makeHarness({ pipedVersion: '2.0.0' });

      await expect(resolveValueSetCodeBinding(
        deps, 'author', PINNED_SYSTEM, VALUE_SET_URL, 'required', 'R4',
        'Provenance.agent[0].type',
      )).resolves.toBe('valid');
    });
  });
});

describe("valueset-unverified-binding", () => {
  /**
   * Gap P-3: a binding that cannot be expanded locally and is not confirmed by a
   * terminology server is "unverified", not "valid". Default behavior fails open
   * silently (precision-neutral); with `reportUnverifiedBindings` the skip is
   * surfaced as an informational issue.
   */
  describe('ValueSetValidator unverified bindings (P-3)', () => {
    const valueSetUrl = 'http://example.org/fhir/ValueSet/unexpandable';
    const coding = {
      coding: [{ system: 'http://example.org/fhir/CodeSystem/cs', code: 'whatever' }],
    };

    it('stays silent by default when a binding cannot be verified', async () => {
      const validator = new ValueSetValidator();
      validator.setResolutionConfig({
        strategy: 'local-only',
        serverUrl: undefined,
        serverDelegation: {
          expandValueSets: false,
          validateCodes: false,
          cacheResults: false,
          cacheTTLSeconds: 0,
        },
      });

      const issues = await validator.validateBinding(
        coding,
        { strength: 'extensible', valueSet: valueSetUrl },
        'Observation.code',
      );

      expect(issues).toHaveLength(0);
      expect(validator.getCacheStats().terminologyDiagnostics.unverifiedBindings).toEqual({
        total: 1,
        byReason: {
          'empty-expansion': 1,
          'unsupported-filter': 0,
          'unenumerable-system-include': 0,
          'incomplete-expansion': 0,
          'unresolvable-snomed-extension-filter': 0,
          'versioned-binding-unverified': 0,
          'validation-error': 0,
        },
      });
    });

    it('emits an informational issue when reportUnverifiedBindings is enabled', async () => {
      const validator = new ValueSetValidator();
      validator.setResolutionConfig({
        strategy: 'local-only',
        serverUrl: undefined,
        reportUnverifiedBindings: true,
        serverDelegation: {
          expandValueSets: false,
          validateCodes: false,
          cacheResults: false,
          cacheTTLSeconds: 0,
        },
      });

      const issues = await validator.validateBinding(
        coding,
        { strength: 'extensible', valueSet: valueSetUrl },
        'Observation.code',
      );

      expect(issues).toHaveLength(1);
      expect(issues[0].code).toBe('terminology-binding-unverified');
      expect(issues[0].severity).toBe('information');
    });

    it('raises unverifiable required bindings to warning under strict policy', async () => {
      const validator = new ValueSetValidator();
      validator.setResolutionConfig({
        strategy: 'local-only',
        serverUrl: undefined,
        strictUnverifiedRequiredBindings: true,
        serverDelegation: {
          expandValueSets: false,
          validateCodes: false,
          cacheResults: false,
          cacheTTLSeconds: 0,
        },
      });

      const issues = await validator.validateBinding(
        coding,
        { strength: 'required', valueSet: valueSetUrl },
        'Observation.code',
      );

      expect(issues).toHaveLength(1);
      expect(issues[0].code).toBe('terminology-binding-unverified');
      expect(issues[0].severity).toBe('warning');
    });

    it('keeps extensible bindings informational even under strict policy', async () => {
      const validator = new ValueSetValidator();
      validator.setResolutionConfig({
        strategy: 'local-only',
        serverUrl: undefined,
        strictUnverifiedRequiredBindings: true,
        serverDelegation: {
          expandValueSets: false,
          validateCodes: false,
          cacheResults: false,
          cacheTTLSeconds: 0,
        },
      });

      const issues = await validator.validateBinding(
        coding,
        { strength: 'extensible', valueSet: valueSetUrl },
        'Observation.code',
      );

      expect(issues).toHaveLength(1);
      expect(issues[0].code).toBe('terminology-binding-unverified');
      expect(issues[0].severity).toBe('information');
    });

    it('does not downgrade a real local-expansion violation to unverified', async () => {
      const validator = new ValueSetValidator();
      validator.setResolutionConfig({
        strategy: 'local-only',
        serverUrl: undefined,
        reportUnverifiedBindings: true,
        serverDelegation: {
          expandValueSets: false,
          validateCodes: false,
          cacheResults: false,
          cacheTTLSeconds: 0,
        },
      });

      // A non-empty local expansion is authoritative: an absent code is a real
      // violation, not "unverified".
      const issues = await validator.validateBinding(
        'invalid-code',
        {
          strength: 'required',
          valueSet: 'http://hl7.org/fhir/ValueSet/administrative-gender|4.0.1',
        },
        'Patient.gender',
      );

      expect(issues.some(issue => issue.code === 'terminology-binding-unverified')).toBe(false);
      expect(issues.some(issue => issue.code.startsWith('terminology-binding-required'))).toBe(true);
    });

    it('never turns a resolver failure into a required-binding error', async () => {
      const validator = new ValueSetValidator();
      validator.setResolutionConfig({
        strategy: 'local-only',
        serverUrl: undefined,
        strictUnverifiedRequiredBindings: true,
        serverDelegation: {
          expandValueSets: false,
          validateCodes: false,
          cacheResults: false,
          cacheTTLSeconds: 0,
        },
      });
      const internal = validator as unknown as {
        resolveCodeBinding: () => Promise<never>;
      };
      const original = internal.resolveCodeBinding;
      internal.resolveCodeBinding = async () => {
        throw new Error('package index unavailable');
      };

      try {
        const issues = await validator.validateBinding(
          coding,
          { strength: 'required', valueSet: valueSetUrl },
          'Observation.code',
        );

        expect(issues).toHaveLength(1);
        expect(issues[0].code).toBe('terminology-binding-unverified');
        expect(issues[0].severity).toBe('warning');
        expect(validator.getCacheStats().terminologyDiagnostics.unverifiedBindings.byReason['validation-error'])
          .toBe(1);
      } finally {
        internal.resolveCodeBinding = original;
      }
    });

    it('turns a terminology-server cannot-resolve response into an incomplete warning', async () => {
      const validator = new ValueSetValidator();
      validator.setResolutionConfig({
        strategy: 'server-first',
        serverUrl: 'https://tx.example/fhir',
        reportUnverifiedBindings: true,
        strictUnverifiedRequiredBindings: true,
        serverDelegation: {
          expandValueSets: true,
          validateCodes: true,
          cacheResults: false,
          cacheTTLSeconds: 0,
        },
      });
      const apiClient = (validator as unknown as {
        apiClient: {
          expandValueSet: (url: string) => Promise<Set<string> | null>;
          validateCodeAttempt: () => Promise<{ outcome: 'unverified'; accepted: boolean; reason: 'value-set-not-found' }>;
          isValueSetNotResolvable: () => boolean;
        };
      }).apiClient;
      vi.spyOn(apiClient, 'expandValueSet').mockResolvedValue(null);
      const validateCodeAttempt = vi.spyOn(apiClient, 'validateCodeAttempt')
        .mockResolvedValue({ outcome: 'unverified', accepted: false, reason: 'value-set-not-found' });
      vi.spyOn(apiClient, 'isValueSetNotResolvable').mockReturnValue(true);

      const issues = await validator.validateBinding(
        coding,
        { strength: 'required', valueSet: valueSetUrl },
        'Observation.code',
      );

      expect(issues).toEqual([
        expect.objectContaining({
          code: 'terminology-binding-unverified',
          severity: 'warning',
          details: expect.objectContaining({
            valueSet: valueSetUrl,
            validationStatus: 'incomplete',
          }),
        }),
      ]);
      expect(validateCodeAttempt).toHaveBeenCalledOnce();
    });
  });
});

describe("valueset-version-fallback-binding", () => {
  const VALUE_SET_CANONICAL = 'http://hl7.org/fhir/ValueSet/encounter-status';
  const CODE_SYSTEM_CANONICAL = 'http://hl7.org/fhir/encounter-status';

  const R4_CODES = [
    'planned', 'arrived', 'triaged', 'in-progress', 'onleave',
    'finished', 'cancelled', 'entered-in-error', 'unknown',
  ];
  const R5_CODES = [
    'planned', 'in-progress', 'on-hold', 'discharged', 'completed',
    'cancelled', 'discontinued', 'entered-in-error', 'unknown',
  ];

  describe('required binding with cross-major version fallback (R5 Encounter.status)', () => {
    const temporaryRoots: string[] = [];

    afterEach(async () => {
      await Promise.all(temporaryRoots.splice(0).map(root =>
        fs.rm(root, { force: true, recursive: true }),
      ));
    });

    async function writeCorePackage(root: string, major: '4' | '5'): Promise<void> {
      const version = major === '4' ? '4.0.1' : '5.0.0';
      const packagePath = path.join(root, `hl7.fhir.r${major}.core#${version}`, 'package');
      await fs.mkdir(packagePath, { recursive: true });
      await fs.writeFile(
        path.join(packagePath, 'ValueSet-encounter-status.json'),
        JSON.stringify({
          resourceType: 'ValueSet',
          url: VALUE_SET_CANONICAL,
          version,
          status: 'active',
          compose: { include: [{ system: CODE_SYSTEM_CANONICAL }] },
        }),
      );
      await fs.writeFile(
        path.join(packagePath, 'CodeSystem-encounter-status.json'),
        JSON.stringify({
          resourceType: 'CodeSystem',
          url: CODE_SYSTEM_CANONICAL,
          version,
          status: 'active',
          content: 'complete',
          concept: (major === '4' ? R4_CODES : R5_CODES).map(code => ({ code })),
        }),
      );
    }

    async function makeHarness(majors: Array<'4' | '5'>) {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'records-version-fallback-'));
      temporaryRoots.push(root);
      for (const major of majors) await writeCorePackage(root, major);

      const cache = new ValueSetCache();
      const packageLoader = new ValueSetPackageLoader(
        cache,
        new ValueSetPackageResourceAccess([root]),
      );
      const resolutionConfig: TerminologyResolutionConfig = {
        strategy: 'local-only',
        serverDelegation: {
          expandValueSets: false,
          validateCodes: false,
          cacheResults: false,
          cacheTTLSeconds: 0,
        },
      };
      const apiClient = {} as TerminologyApiClient;
      const terminologyDiagnostics = createEmptyTerminologyDiagnostics();
      const deps = {
        getExpandedValueSet: (valueSetUrl: string, fhirVersion?: 'R4' | 'R5' | 'R6') =>
          expandValueSet({ cache, apiClient, packageLoader, resolutionConfig }, valueSetUrl, fhirVersion),
        hasTerminologyServer: () => false,
        packageLoader,
        resolutionConfig,
        resolveServerForSystem: () => undefined,
        terminologyDiagnostics,
        twoPhaseShadow: new TwoPhaseShadowEvaluator(packageLoader, resolutionConfig.twoPhaseExpansion),
        validateViaServer: async () => 'unverified' as const,
      };
      return { deps, packageLoader, terminologyDiagnostics };
    }

    it("yields 'unverified' (not 'invalid') for R5 'completed' when only the R4 4.0.1 copy exists", async () => {
      const { deps, packageLoader, terminologyDiagnostics } = await makeHarness(['4']);

      await expect(
        packageLoader.loadValueSet(`${VALUE_SET_CANONICAL}|5.0.0`, 'R5'),
      ).resolves.toBeNull();

      const outcome = await resolveValueSetCodeBinding(
        deps,
        'completed',
        CODE_SYSTEM_CANONICAL,
        `${VALUE_SET_CANONICAL}|5.0.0`,
        'required',
        'R5',
        'Encounter.status',
      );

      expect(outcome).toBe('unverified');
      expect(terminologyDiagnostics.unverifiedBindings.byReason['empty-expansion']).toBe(1);
    });

    it('resolves the 5.0.0 expansion exactly when the R5 copy is present alongside R4', async () => {
      const { deps } = await makeHarness(['4', '5']);

      await expect(resolveValueSetCodeBinding(
        deps,
        'completed',
        CODE_SYSTEM_CANONICAL,
        `${VALUE_SET_CANONICAL}|5.0.0`,
        'required',
        'R5',
        'Encounter.status',
      )).resolves.toBe('valid');

      // 'finished' exists only in the R4 code system — an 'invalid' here proves
      // the 5.0.0 expansion (not a cross-major stand-in) is authoritative.
      await expect(resolveValueSetCodeBinding(
        deps,
        'finished',
        CODE_SYSTEM_CANONICAL,
        `${VALUE_SET_CANONICAL}|5.0.0`,
        'required',
        'R5',
        'Encounter.status',
      )).resolves.toBe('invalid');
    });
  });
});

describe("valueset-versioned-named-binding", () => {
  const system = 'http://snomed.info/sct';
  const edition = `${system}/900000000000207008/version/20250201`;
  const otherEdition = `${system}/999000041000000102/version/20250701`;
  const absentCodes = ['8921000202108', '8941000202104', '8951000202101', '8981000202109'];
  const namedCode = '386661006';
  const detailCode = '271649006';
  const valueSetUrl = 'https://example.test/ValueSet/named-code-binding';
  const prefix = 'https://records-fhir.dev/StructureDefinition/imported-terminology-';
  const scalar = (url: string, value: unknown, key = 'valueString') => ({ url, [key]: value });
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');

  // Synthetic inventory controls using the four own NO performer ValueSet IDs; no clinical resource fixture.
  function projection(version = edition) {
    return { resourceType: 'CodeSystem', url: system, version, content: 'fragment', count: 2,
      caseSensitive: true, language: 'en', concept: [{ code: namedCode },
        { code: detailCode, extension: [{ url: prefix + 'label-coverage', extension: [
          scalar('completeSourceDescriptions', true, 'valueBoolean'), scalar('sourceDescriptionCount', 0, 'valueInteger'),
        ] }] },
      ], extension: [{ url: prefix + 'source', extension: [
        scalar('contract', 'records.fhirsmith.terminology-projection.v2', 'valueCode'), scalar('format', 'snomed', 'valueCode'),
        scalar('displayLanguageMatch', 'base-language', 'valueCode'), scalar('sha256', hash('synthetic-metadata-only')),
        scalar('businessVersion', version), scalar('selection', 'all-named-codes', 'valueCode'),
        scalar('completeNamedCodeInventory', true, 'valueBoolean'), scalar('datasetNamedCodeCount', 2, 'valueInteger'),
        scalar('projectedNamedCodeCount', 2, 'valueInteger'), scalar('descriptionsCompleteForIncludedCodes', false, 'valueBoolean'),
        scalar('propertiesCompleteForIncludedCodes', false, 'valueBoolean'), scalar('relationshipsCompleteForIncludedCodes', false, 'valueBoolean'),
        scalar('detailSelection', 'code-list', 'valueCode'), scalar('detailCodeCount', 1, 'valueInteger'),
        scalar('detailCodesSha256', hash(JSON.stringify([detailCode]))), scalar('detailDescriptionsComplete', true, 'valueBoolean'),
        scalar('detailPropertiesComplete', false, 'valueBoolean'), scalar('detailRelationshipsComplete', false, 'valueBoolean'),
      ] }] };
  }
  const listed = (version?: string): ValueSetComposeInclude => ({ system,
    ...(version ? { version } : {}), concept: absentCodes.map(code => ({ code })) });
  afterEach(() => vi.restoreAllMocks());

  function validator(include: ValueSetComposeInclude[] = [listed()], defaultVersion: string | undefined = edition,
    resource: unknown = projection(), exclude?: ValueSetComposeInclude[]) {
    vi.spyOn(ValueSetPackageResourceAccess.prototype, 'getPackageDirectories').mockReturnValue([]);
    const values = new ValueSetValidator(new ValueSetCache(), undefined, []);
    values.setResolutionConfig({ strategy: 'local-only', servers: [], reportUnverifiedBindings: true,
      serverDelegation: { validateCodes: false, expandValueSets: false },
      ...(defaultVersion ? { defaultCodeSystemVersions: { [system]: defaultVersion } } : {}),
    });
    expect(values.registerExternalTerminologyResource(resource, 'R4')).toBe(true);
    expect(values.registerExternalTerminologyResource({ resourceType: 'ValueSet', url: valueSetUrl,
      compose: { include, ...(exclude ? { exclude } : {}) } }, 'R4')).toBe(true);
    return values;
  }
  const resolve = (values: ValueSetValidator, code = absentCodes[0], version?: string, family: 'R4' | 'R5' = 'R4') =>
    values.resolveCodeBindingForBinding(code, system, valueSetUrl, 'required', family, 'Procedure.performer.function', version);

  describe('versioned bindings preserve owned named-code rejection', () => {
    it.each(absentCodes)('rejects listed %s under the explicitly selected default edition', async code => {
      const values = validator();
      const result = await values.validateCodeInCodeSystem(code, system, undefined, 'R4');
      expect(result).toMatchObject({ valid: false, reason: 'code-unknown', incompleteCodeSystem: false });
      expect(isVerifiedCodeSystemResult(result)).toBe(true);
      await expect(resolve(values, code)).resolves.toBe('invalid');
      const issues = await values.validateBinding({ system, code }, { strength: 'required', valueSet: valueSetUrl },
        'Procedure.performer.function', { fhirVersion: 'R4' });
      expect(issues).toContainEqual(expect.objectContaining({ code: 'terminology-binding-required', severity: 'error' }));
      expect(issues.some(issue => issue.code === 'terminology-binding-unverified')).toBe(false);
    });

    it('uses explicit Coding.version ahead of a different default edition', async () => {
      await expect(resolve(validator([listed()], otherEdition), absentCodes[0], edition)).resolves.toBe('invalid');
      await expect(resolve(validator(), absentCodes[0], otherEdition)).resolves.toBe('unverified');
    });

    it('uses an explicit compose edition ahead of the default and retains its listed concept authority', async () => {
      await expect(resolve(validator([listed(edition)], otherEdition))).resolves.toBe('invalid');
      await expect(resolve(validator([listed(otherEdition)]))).resolves.toBe('valid');
      await expect(resolve(validator([listed(otherEdition)]), detailCode)).resolves.toBe('unverified');
    });

    it('accepts own named membership in a matching explicit alternative edition', async () => {
      const source = { ...projection(otherEdition), concept: projection(otherEdition).concept.map(concept =>
        concept.code === namedCode ? { ...concept, code: absentCodes[0] } : concept) };
      await expect(resolve(validator([listed(otherEdition)], edition, source))).resolves.toBe('valid');
    });

    it('does not turn presence of the system or an ordinary fragment into a named-code N', async () => {
      await expect(resolve(validator([listed()], edition, { ...projection(), extension: [] }))).resolves.toBe('unverified');
    });

    it('does not treat unversioned named-inventory absence as an explicit rejection', async () => {
      const values = validator();
      values.setResolutionConfig({ strategy: 'local-only', servers: [],
        serverDelegation: { validateCodes: false, expandValueSets: false } });
      const result = await values.validateCodeInCodeSystem(absentCodes[0], system, undefined, 'R4');
      expect(result.reason).not.toBe('code-unknown');
      expect(isVerifiedCodeSystemResult(result)).toBe(false);
      await expect(resolve(values)).resolves.not.toBe('invalid');
    });

    it.each([
      { include: [listed(), { system, version: otherEdition }] }, { include: [listed(), { system, version: '*' }] },
      { include: [listed(), { system, valueSet: [valueSetUrl + '/unknown'] }] },
      { include: [{ ...listed(), filter: [{ property: 'opaque', op: '=', value: 'unknown' }] }] },
    ])('retains U for unresolved filters, imports and open edition alternatives: %j', async ({ include }) => {
      await expect(resolve(validator(include))).resolves.toBe('unverified');
    });

    it('does not erase unresolved exclusions or unknown compose modifiers with code-negative evidence', async () => {
      await expect(resolve(validator([listed()], edition, projection(), [{ valueSet: [valueSetUrl + '/unknown'] }])))
        .resolves.toBe('unverified');
      const modified = { ...listed(), modifierExtension: [{ url: 'https://example.test/unknown', valueBoolean: true }] };
      await expect(resolve(validator([modified]))).resolves.toBe('unverified');
    });

    it.each([
      { modifierExtension: [{ url: 'https://example.test/unknown', valueBoolean: true }] },
      { implicitRules: 'https://example.test/unknown-rules' },
    ])('retains U for exclusion modifiers before a named-code include rejection: %j', async modifier => {
      const exclude = [{ ...listed(), ...modifier }];
      await expect(resolve(validator([listed()], edition, projection(), exclude))).resolves.toBe('unverified');
      await expect(resolve(validator([listed()], edition, projection(), [{ ...listed(), modifierExtension: [] }])))
        .resolves.toBe('invalid');
    });

    it('does not use code-negative evidence to resolve a different explicit compose edition', async () => {
      await expect(resolve(validator([listed(otherEdition)]), absentCodes[0], edition)).resolves.toBe('unverified');
    });

    it('leaves unknown property filters U for a present named concept', async () => {
      await expect(resolve(validator([{ system, filter: [{ property: 'opaque', op: '=', value: 'unknown' }] }]), namedCode))
        .resolves.toBe('unverified');
    });

    it('does not transfer a registered R4 rejection to an R5 binding', async () => {
      await expect(resolve(validator(), absentCodes[0], undefined, 'R5')).resolves.toBe('unverified');
    });

    it('does not accept a copied or fabricated negative result as an owner witness', async () => {
      const values = validator();
      const result = await values.validateCodeInCodeSystem(absentCodes[0], system, undefined, 'R4');
      const loader = { loadCodeSystem: async () => projection() as CodeSystem,
        loadValueSetResource: async () => ({ resourceType: 'ValueSet' as const, status: 'active', url: valueSetUrl, compose: { include: [listed()] } }) };
      await expect(resolveVersionedLocalBinding(loader, absentCodes[0], system, edition, valueSetUrl, 'R4', async () => ({ ...result })))
        .resolves.toBe('unverified');
    });
  });
});
