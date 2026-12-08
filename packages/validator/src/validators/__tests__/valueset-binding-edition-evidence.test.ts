import { getTerminologyHttpTransport } from '../terminology-http-transport.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ValueSet } from '../../types/fhir-types.js';
import { extractValueSetValidateCodeEvidence } from '../terminology-parameters.js';
import { ValueSetValidator } from '../valueset-validator.js';
import { withTerminologyBindingEvidenceCollector } from '../terminology-binding-evidence-context.js';
import { createTerminologyApiHost, withTerminologyApiHost } from '../../host/terminology.js';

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
