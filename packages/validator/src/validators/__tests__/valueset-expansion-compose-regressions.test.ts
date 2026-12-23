import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TerminologyResourceValidator } from '../codesystem-resource-validator';
import { ValueSetCache } from '../valueset-cache';
import { validateValueSetComposeFilters as validateWithCache } from '../valueset-compose-filter-validator';
import { applyConceptFilter, collectCodesFromValueSet } from '../valueset-package-expansion';
import { hasIncompleteComposeOrExpansion } from '../valueset-package-loader.js';
import { KNOWN_VALUE_SET_EXPANSIONS } from '../valueset-package-resource-access';
import { versionedCacheKey, type CodeSystem, type ValueSet } from '../valueset-types';
import { ValueSetValidator } from '../valueset-validator';

describe("valueset-compose-filter-validator", () => {
  const valueSetCache = new ValueSetCache();
  const validateValueSetComposeFilters = (entry: unknown, path: string) =>
    validateWithCache(entry, path, valueSetCache);

  describe('ValueSet compose filter validation', () => {
    afterEach(() => valueSetCache.clear());

    it('does not treat cached partial metadata for terminology-server-only systems as authoritative', () => {
      valueSetCache.setCodeSystem('http://snomed.info/sct', {
        resourceType: 'CodeSystem',
        url: 'http://snomed.info/sct',
        status: 'active',
        content: 'fragment',
        property: [{ code: 'inactive', type: 'boolean' }],
      });

      const issues = validateValueSetComposeFilters({
        system: 'http://snomed.info/sct',
        filter: [{ property: 'constraint', op: '=', value: '234234 << 234234' }],
      }, 'ValueSet.compose.include[0]');

      expect(issues).not.toContainEqual(expect.objectContaining({
        code: 'tx-valueset-filter-property-unknown',
      }));
    });

    it('still rejects unknown filter properties on authoritative local CodeSystems', () => {
      valueSetCache.setCodeSystem('http://example.org/CodeSystem/local', {
        resourceType: 'CodeSystem',
        url: 'http://example.org/CodeSystem/local',
        status: 'active',
        content: 'complete',
        property: [{ code: 'known', type: 'string' }],
      });

      const issues = validateValueSetComposeFilters({
        system: 'http://example.org/CodeSystem/local',
        filter: [{ property: 'unknown', op: '=', value: 'x' }],
      }, 'ValueSet.compose.include[0]');

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'tx-valueset-filter-property-unknown',
        severity: 'error',
      }));
    });

    it('accepts the standard implicit concept hierarchy filter', () => {
      valueSetCache.setCodeSystem('http://terminology.hl7.org/CodeSystem/v3-ActCode', {
        resourceType: 'CodeSystem',
        url: 'http://terminology.hl7.org/CodeSystem/v3-ActCode',
        status: 'active',
        content: 'complete',
        hierarchyMeaning: 'is-a',
        property: [{ code: 'subsumedBy', type: 'code' }],
      });

      const issues = validateValueSetComposeFilters({
        system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode',
        filter: [{ property: 'concept', op: 'is-a', value: '_ActAccountCode' }],
      }, 'ValueSet.compose.include[0]');

      expect(issues).not.toContainEqual(expect.objectContaining({
        code: 'tx-valueset-filter-property-unknown',
      }));
    });

    it('validates Coding property values against system(|version)#code format', () => {
      valueSetCache.setCodeSystem('http://example.org/CodeSystem/local', {
        resourceType: 'CodeSystem',
        url: 'http://example.org/CodeSystem/local',
        content: 'complete',
        property: [{ code: 'parentCoding', type: 'Coding' }],
      });

      const issues = validateValueSetComposeFilters({
        system: 'http://example.org/CodeSystem/local',
        filter: [{ property: 'parentCoding', op: '=', value: 'not-a-coding' }],
      }, 'ValueSet.compose.include[0]');

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'tx-valueset-filter-value-format',
        severity: 'error',
      }));
    });

    it('skips malformed filter entries and continues validating later filters', () => {
      const issues = validateValueSetComposeFilters({
        filter: [
          null,
          [],
          { property: 'concept', op: 'invented-op', value: 'x' },
        ],
      }, 'ValueSet.compose.include[0]');

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'tx-valueset-filter-op-invalid',
        path: 'ValueSet.compose.include[0].filter[2]',
      }));
    });

    it('returns no filter issues for malformed non-object entries', () => {
      expect(validateValueSetComposeFilters(null, 'ValueSet.compose.include[0]')).toEqual([]);
      expect(validateValueSetComposeFilters([], 'ValueSet.compose.include[0]')).toEqual([]);
    });
  });
});

describe("valueset-concept-hierarchy", () => {
  const PARENT_URI = 'http://hl7.org/fhir/concept-properties#parent';

  // HL7 Terminology ships every v3 CodeSystem this way: one flat concept list,
  // the hierarchy carried by a property it names `subsumedBy`.
  const FLAT_V3_STYLE: CodeSystem = {
    resourceType: 'CodeSystem',
    url: 'http://terminology.hl7.org/CodeSystem/v3-ActCode',
    hierarchyMeaning: 'is-a',
    property: [{ code: 'subsumedBy', uri: PARENT_URI, type: 'code' }],
    concept: [
      { code: '_ActEncounterCode' },
      { code: 'AMB', property: [{ code: 'subsumedBy', valueCode: '_ActEncounterCode' }] },
      { code: 'IMP', property: [{ code: 'subsumedBy', valueCode: '_ActEncounterCode' }] },
      { code: 'ACUTE', property: [{ code: 'subsumedBy', valueCode: 'IMP' }] },
      { code: 'ELSEWHERE', property: [{ code: 'subsumedBy', valueCode: '_ActPriority' }] },
    ],
  } as CodeSystem;

  const NESTED: CodeSystem = {
    resourceType: 'CodeSystem',
    url: 'http://example.test/CodeSystem/nested',
    concept: [
      { code: 'root', concept: [{ code: 'child', concept: [{ code: 'grandchild' }] }] },
      { code: 'unrelated' },
    ],
  } as CodeSystem;

  describe('concept filters over a code system hierarchy', () => {
    it('follows a parent-naming property, not only the nesting', () => {
      const codes = applyConceptFilter(FLAT_V3_STYLE, {
        property: 'concept', op: 'is-a', value: '_ActEncounterCode',
      });
      expect(codes.sort()).toEqual(['ACUTE', 'AMB', 'IMP', '_ActEncounterCode']);
    });

    it('leaves the code itself out of descendent-of', () => {
      const codes = applyConceptFilter(FLAT_V3_STYLE, {
        property: 'concept', op: 'descendent-of', value: '_ActEncounterCode',
      });
      expect(codes.sort()).toEqual(['ACUTE', 'AMB', 'IMP']);
    });

    it('still reads a nested hierarchy', () => {
      expect(applyConceptFilter(NESTED, { property: 'concept', op: 'is-a', value: 'root' }).sort())
        .toEqual(['child', 'grandchild', 'root']);
    });

    it('says nothing about a code the system does not define', () => {
      expect(applyConceptFilter(FLAT_V3_STYLE, {
        property: 'concept', op: 'is-a', value: 'http://example.test/absent',
      })).toEqual([]);
    });

    // A property named `parent` carries the same meaning without declaring a uri.
    it('accepts the conventional property name', () => {
      const codeSystem = {
        resourceType: 'CodeSystem',
        url: 'http://example.test/CodeSystem/plain',
        property: [{ code: 'parent', type: 'code' }],
        concept: [
          { code: 'top' },
          { code: 'under', property: [{ code: 'parent', valueCode: 'top' }] },
        ],
      } as CodeSystem;
      expect(applyConceptFilter(codeSystem, { property: 'concept', op: 'is-a', value: 'top' }).sort())
        .toEqual(['top', 'under']);
    });

    // A cycle in the declared parents must not hang the expansion.
    it('terminates on a cyclic hierarchy', () => {
      const codeSystem = {
        resourceType: 'CodeSystem',
        url: 'http://example.test/CodeSystem/cyclic',
        property: [{ code: 'subsumedBy', uri: PARENT_URI, type: 'code' }],
        concept: [
          { code: 'a', property: [{ code: 'subsumedBy', valueCode: 'b' }] },
          { code: 'b', property: [{ code: 'subsumedBy', valueCode: 'a' }] },
        ],
      } as CodeSystem;
      expect(applyConceptFilter(codeSystem, { property: 'concept', op: 'is-a', value: 'a' }).sort())
        .toEqual(['a', 'b']);
    });
  });
});

describe("valueset-expansion-checks", () => {
  describe('TerminologyResourceValidator — ValueSet.expansion best-practice', () => {
    const validator = new TerminologyResourceValidator();

    function vsWithExpansion(expansion: any, compose?: any) {
      return {
        resourceType: 'ValueSet',
        url: 'http://example.org/vs',
        status: 'active',
        ...(compose ? { compose } : {}),
        expansion,
      };
    }

    it('flags missing expansion.parameter as a warning', () => {
      const issues = validator.validate(vsWithExpansion({
        timestamp: '2024-01-01',
        identifier: 'urn:uuid:abc',
        contains: [{ system: 'http://example.org/cs|1.0', code: 'a' }],
      }));
      const noParams = issues.filter(i => i.code === 'tx-valueset-expansion-no-parameters');
      expect(noParams).toHaveLength(1);
      expect(noParams[0].severity).toBe('warning');
      expect(noParams[0].path).toBe('ValueSet.expansion');
    });

    it('flags missing expansion.identifier as information', () => {
      const issues = validator.validate(vsWithExpansion({
        parameter: [{ name: 'used-codesystem', valueUri: 'http://example.org/cs|1.0' }],
        contains: [{ system: 'http://example.org/cs|1.0', code: 'a' }],
      }));
      const noIdent = issues.filter(i => i.code === 'tx-valueset-expansion-no-identifier');
      expect(noIdent).toHaveLength(1);
      expect(noIdent[0].severity).toBe('information');
    });

    it('flags an unversioned system without used-codesystem parameter', () => {
      const issues = validator.validate(vsWithExpansion({
        parameter: [{ name: 'profile', valueUri: 'http://hl7.org/fhir/ValueSet/expansion-profile' }],
        identifier: 'urn:uuid:abc',
        contains: [{ system: 'http://loinc.org', code: '80764-4' }],
      }));
      const noVer = issues.filter(i => i.code === 'tx-valueset-expansion-system-no-version');
      expect(noVer).toHaveLength(1);
      expect(noVer[0].severity).toBe('warning');
      expect(noVer[0].message).toContain("'http://loinc.org'");
      expect(noVer[0].message).toContain("'used-codesystem'");
    });

    it('does not flag an unversioned system when used-codesystem declares it', () => {
      const issues = validator.validate(vsWithExpansion({
        parameter: [
          { name: 'used-codesystem', valueUri: 'http://loinc.org|2.78' },
        ],
        identifier: 'urn:uuid:abc',
        contains: [{ system: 'http://loinc.org', code: '80764-4' }],
      }));
      expect(issues.some(i => i.code === 'tx-valueset-expansion-system-no-version')).toBe(false);
    });

    it('does not flag a system that already pins a version inline', () => {
      const issues = validator.validate(vsWithExpansion({
        parameter: [{ name: 'profile', valueUri: 'http://example.org/p' }],
        identifier: 'urn:uuid:abc',
        contains: [{ system: 'http://loinc.org|2.78', code: '80764-4' }],
      }));
      expect(issues.some(i => i.code === 'tx-valueset-expansion-system-no-version')).toBe(false);
    });

    it('reports a system only once even when many contains entries share it', () => {
      const issues = validator.validate(vsWithExpansion({
        parameter: [{ name: 'profile', valueUri: 'http://example.org/p' }],
        identifier: 'urn:uuid:abc',
        contains: [
          { system: 'http://loinc.org', code: 'a' },
          { system: 'http://loinc.org', code: 'b' },
          { system: 'http://loinc.org', code: 'c' },
        ],
      }));
      const noVer = issues.filter(i => i.code === 'tx-valueset-expansion-system-no-version');
      expect(noVer).toHaveLength(1);
    });

    it('does not run when ValueSet has no expansion', () => {
      const issues = validator.validate({
        resourceType: 'ValueSet',
        url: 'http://example.org/vs',
        status: 'active',
      });
      expect(issues.some(i => i.code?.startsWith('tx-valueset-expansion-'))).toBe(false);
    });

    it('flags the parent-filter anchor when it appears as an extra expansion code', () => {
      const issues = validator.validate(vsWithExpansion({
        identifier: 'urn:uuid:abc',
        parameter: [{ name: 'used-codesystem', valueUri: 'http://loinc.org|2.82' }],
        contains: [{ system: 'http://loinc.org', code: '80764-4' }],
      }, {
        include: [{
          system: 'http://loinc.org',
          filter: [{ property: 'parent', op: '=', value: '80764-4' }],
        }],
      }));

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'tx-valueset-expansion-extra-code',
        severity: 'warning',
        path: 'ValueSet.expansion',
      }));
    });

    it('flags compose.include/exclude system URLs that resolve to a ValueSet instead of a CodeSystem', () => {
      const cache = new ValueSetCache();
      cache.sourceContexts.run('R5', () => {
        cache.setValueSetFile(
          versionedCacheKey('http://hl7.org/fhir/ValueSet/FHIR-version', '5.0.0', 'R5'),
          {
            resourceType: 'ValueSet',
            url: 'http://hl7.org/fhir/ValueSet/FHIR-version',
            version: '5.0.0',
            status: 'active',
            compose: { include: [{ system: 'http://hl7.org/fhir/FHIR-version', version: '5.0.0' }] },
          },
        );
        cache.setValueSetFile(
          versionedCacheKey('http://example.org/ValueSet/other', undefined, 'R5'),
          {
            resourceType: 'ValueSet',
            url: 'http://example.org/ValueSet/other',
            status: 'active',
          },
        );
        cache.setCodeSystem('http://hl7.org/fhir/FHIR-version', {
          resourceType: 'CodeSystem',
          url: 'http://hl7.org/fhir/FHIR-version',
          status: 'active',
          content: 'complete',
        });
      });

      const cachedValidator = new TerminologyResourceValidator(cache);
      const issues = cachedValidator.validate({
        resourceType: 'ValueSet',
        url: 'http://example.org/ValueSet/bad',
        status: 'active',
        compose: {
          include: [
            { system: 'http://hl7.org/fhir/ValueSet/FHIR-version', version: '5.0.0' },
            { system: 'http://hl7.org/fhir/FHIR-version', version: '5.0.0' },
          ],
          exclude: [
            { system: 'http://example.org/ValueSet/other' },
          ],
        },
      }, 'R5');

      const vsIssues = issues.filter(i => i.code === 'tx-valueset-compose-system-is-valueset');
      expect(vsIssues).toEqual([
        expect.objectContaining({
          path: 'ValueSet.compose.include[0]',
          severity: 'error',
          message:
            "The system 'http://hl7.org/fhir/ValueSet/FHIR-version' is actually a value set, " +
            "which itself refers to the system 'http://hl7.org/fhir/FHIR-version|5.0.0' so that may be what is intended here",
        }),
        expect.objectContaining({
          path: 'ValueSet.compose.exclude[0]',
          severity: 'error',
          message: "The system 'http://example.org/ValueSet/other' is actually a value set, not a code system",
        }),
      ]);
    });
  });
});

describe("valueset-filter-delegation", () => {
  const VALUE_SET_URL = 'http://example.org/fhir/ValueSet/filtered-required';
  const UNSUPPORTED_FILTER_VALUE_SET_URL = 'http://example.org/fhir/ValueSet/loinc-filtered';
  const PARTIAL_VALUE_SET_URL = 'http://example.org/fhir/ValueSet/partial-lab';
  const SNOMED = 'http://snomed.info/sct';
  const LOINC = 'http://loinc.org';

  async function writePackage(root: string, valueSet: ValueSet): Promise<void> {
    const packageDir = path.join(root, 'test.package#1.0.0', 'package');
    await mkdir(packageDir, { recursive: true });
    const filename = `ValueSet-${valueSet.url?.split('/').pop() ?? 'test'}.json`;
    await writeFile(
      path.join(packageDir, filename),
      JSON.stringify(valueSet, null, 2)
    );
  }

  function filteredValueSet(): ValueSet {
    return {
      resourceType: 'ValueSet',
      url: VALUE_SET_URL,
      status: 'active',
      compose: {
        include: [
          {
            system: SNOMED,
            concept: [{ code: 'explicit-code' }],
          },
          {
            system: SNOMED,
            filter: [{ property: 'concept', op: 'is-a', value: '404684003' }],
          },
        ],
      },
    };
  }

  function unsupportedFilteredValueSet(): ValueSet {
    return {
      resourceType: 'ValueSet',
      url: UNSUPPORTED_FILTER_VALUE_SET_URL,
      status: 'active',
      compose: {
        include: [
          {
            system: LOINC,
            concept: [{ code: 'explicit-code' }],
          },
          {
            system: LOINC,
            filter: [{ property: 'CLASSTYPE', op: '=', value: '1' }],
          },
        ],
      },
    };
  }

  function partialValueSet(): ValueSet {
    return {
      resourceType: 'ValueSet',
      url: PARTIAL_VALUE_SET_URL,
      status: 'active',
      compose: {
        include: [
          {
            system: LOINC,
            concept: [{ code: 'explicit-code' }],
          },
        ],
      },
    };
  }

  describe('ValueSet filtered include server delegation', () => {
    let tempDir: string;

    beforeEach(async () => {
      vi.resetModules();
      tempDir = await mkdtemp(path.join(os.tmpdir(), 'records-filtered-vs-'));
      await writePackage(tempDir, filteredValueSet());
      await writePackage(tempDir, unsupportedFilteredValueSet());
      await writePackage(tempDir, partialValueSet());
    });

    afterEach(async () => {
      vi.doUnmock('../terminology-http-transport');
      await rm(tempDir, { recursive: true, force: true });
    });

    it('delegates required filtered ValueSets even when local expansion is partial', async () => {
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
      const validator = new ValueSetValidator(undefined, undefined, [tempDir]);
      validator.clearCache();
      validator.setResolutionConfig({
        strategy: 'local-first',
        serverUrl: 'https://tx.example/fhir',
        serverDelegation: {
          expandValueSets: true,
          validateCodes: true,
          cacheResults: true,
          cacheTTLSeconds: 3600,
        },
      });

      await expect(
        validator.isCodeValidForBinding('descendant-code', SNOMED, VALUE_SET_URL, 'required')
      ).resolves.toBe(true);
      expect(validator.getCacheStats().terminologyDiagnostics.delegatedBindings).toEqual({
        total: 1,
        byReason: {
          'server-validate-code': 1,
        },
      });
      expect(get).toHaveBeenCalledWith(
        'https://tx.example/fhir/ValueSet/$validate-code',
        expect.objectContaining({
          params: expect.objectContaining({
            url: VALUE_SET_URL,
            system: SNOMED,
            code: 'descendant-code',
          }),
        })
      );
    });

    it('does not override a definitive ValueSet rejection with a broader ancestor match', async () => {
      const get = vi.fn(async (url: string) => {
        if (url.endsWith('/ValueSet/$validate-code')) {
          return {
            data: {
              resourceType: 'Parameters',
              parameter: [{ name: 'result', valueBoolean: false }],
            },
          };
        }
        if (url.endsWith('/CodeSystem/$subsumes')) {
          return {
            data: {
              resourceType: 'Parameters',
              parameter: [{ name: 'outcome', valueCode: 'subsumes' }],
            },
          };
        }
        throw new Error(`Unexpected terminology request: ${url}`);
      });
      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(), get  };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { ValueSetValidator } = await import('../valueset-validator');
      const validator = new ValueSetValidator(undefined, undefined, [tempDir]);
      validator.clearCache();
      validator.setResolutionConfig({
        strategy: 'local-first',
        serverUrl: 'https://tx.example/fhir',
      });

      await expect(
        validator.isCodeValidForBinding('descendant-code', SNOMED, VALUE_SET_URL, 'required')
      ).resolves.toBe(false);
      expect(get).not.toHaveBeenCalledWith(
        'https://tx.example/fhir/CodeSystem/$subsumes',
        expect.objectContaining({
          params: expect.objectContaining({
            system: SNOMED,
            codeA: '404684003',
            codeB: 'descendant-code',
          }),
        })
      );
    });

    it('does not use a versionless filter fallback for a versioned Coding', async () => {
      const version = 'http://snomed.info/sct/999000041000000102/version/20250701';
      const get = vi.fn(async (url: string) => {
        if (url.endsWith('/ValueSet/$validate-code')) {
          return {
            data: {
              resourceType: 'Parameters',
              parameter: [{ name: 'result', valueBoolean: false }],
            },
          };
        }
        if (url.endsWith('/CodeSystem/$subsumes')) {
          return {
            data: {
              resourceType: 'Parameters',
              parameter: [{ name: 'outcome', valueCode: 'subsumes' }],
            },
          };
        }
        throw new Error(`Unexpected terminology request: ${url}`);
      });
      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(), get  };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { ValueSetValidator } = await import('../valueset-validator');
      const validator = new ValueSetValidator(undefined, undefined, [tempDir]);
      validator.setResolutionConfig({
        strategy: 'server-first',
        servers: [{
          id: 'uk-edition',
          url: 'https://uk-snomed.example/fhir',
          enabled: true,
          fhirVersions: ['R4'],
          snomedEditions: ['999000041000000102'],
        }],
        reportUnverifiedBindings: true,
        strictUnverifiedRequiredBindings: true,
      });

      await expect(validator.validateBinding(
        { system: SNOMED, version, code: 'descendant-code' },
        { strength: 'required', valueSet: VALUE_SET_URL },
        'Observation.code',
        { fhirVersion: 'R4' },
      )).resolves.toContainEqual(expect.objectContaining({
        code: 'terminology-binding-required',
        severity: 'error',
      }));

      expect(get).toHaveBeenCalledTimes(1);
      expect(get).toHaveBeenCalledWith(
        'https://uk-snomed.example/fhir/ValueSet/$validate-code',
        expect.objectContaining({
          params: expect.objectContaining({ systemVersion: version }),
        }),
      );
    });

    it('preserves authoritative rejections for non-required filtered bindings', async () => {
      const get = vi.fn(async (url: string) => {
        if (url.endsWith('/ValueSet/$validate-code')) {
          return {
            data: {
              resourceType: 'Parameters',
              parameter: [{ name: 'result', valueBoolean: false }],
            },
          };
        }
        if (url.endsWith('/CodeSystem/$subsumes')) {
          return {
            data: {
              resourceType: 'OperationOutcome',
              issue: [{ severity: 'error', code: 'not-found' }],
            },
          };
        }
        throw new Error(`Unexpected terminology request: ${url}`);
      });
      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(), get  };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { ValueSetValidator } = await import('../valueset-validator');
      const validator = new ValueSetValidator(undefined, undefined, [tempDir]);
      validator.clearCache();
      validator.setResolutionConfig({
        strategy: 'local-first',
        serverUrl: 'https://tx.example/fhir',
      });

      await expect(validator.validateBinding(
        { system: SNOMED, code: '449411000124106' },
        { strength: 'extensible', valueSet: VALUE_SET_URL },
        'Observation.code',
        { fhirVersion: 'R4' },
      )).resolves.toContainEqual(expect.objectContaining({
        code: 'terminology-binding-extensible',
        severity: 'warning',
      }));
    });

    it('preserves default validate-code delegation when an update has undefined serverDelegation', async () => {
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
      const validator = new ValueSetValidator(undefined, undefined, [tempDir]);
      validator.clearCache();
      validator.setResolutionConfig({
        strategy: 'local-first',
        serverUrl: 'https://tx.example/fhir',
        serverDelegation: undefined,
      } as any);

      await expect(
        validator.isCodeValidForBinding('787-2', LOINC, PARTIAL_VALUE_SET_URL, 'extensible')
      ).resolves.toBe(true);
      expect(get).toHaveBeenCalledWith(
        'https://tx.example/fhir/ValueSet/$validate-code',
        expect.objectContaining({
          params: expect.objectContaining({
            url: PARTIAL_VALUE_SET_URL,
            system: LOINC,
            code: '787-2',
          }),
        })
      );
    });

    it('keeps required SNOMED national-extension bindings strict in filtered ValueSets', async () => {
      const get = vi.fn(async (url: string) => {
        if (url.endsWith('/ValueSet/$validate-code')) {
          return {
            data: {
              resourceType: 'Parameters',
              parameter: [{ name: 'result', valueBoolean: false }],
            },
          };
        }
        if (url.endsWith('/CodeSystem/$subsumes')) {
          return {
            data: {
              resourceType: 'OperationOutcome',
              issue: [{ severity: 'error', code: 'not-found' }],
            },
          };
        }
        throw new Error(`Unexpected terminology request: ${url}`);
      });
      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(), get  };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { ValueSetValidator } = await import('../valueset-validator');
      const validator = new ValueSetValidator(undefined, undefined, [tempDir]);
      validator.clearCache();
      validator.setResolutionConfig({
        strategy: 'local-first',
        serverUrl: 'https://tx.example/fhir',
      });

      await expect(
        validator.isCodeValidForBinding('449411000124106', SNOMED, VALUE_SET_URL, 'required')
      ).resolves.toBe(false);
    });

    it('does not warn on non-required bindings when a ValueSet uses unsupported terminology filters', async () => {
      const get = vi.fn().mockResolvedValue({
        data: {
          resourceType: 'Parameters',
          parameter: [
            { name: 'result', valueBoolean: false },
            { name: 'message', valueString: 'ValueSet could not be resolved by this terminology server' },
          ],
        },
      });
      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(), get  };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { ValueSetValidator } = await import('../valueset-validator');
      const validator = new ValueSetValidator(undefined, undefined, [tempDir]);
      validator.clearCache();
      validator.setResolutionConfig({
        strategy: 'local-first',
        serverUrl: 'https://tx.example/fhir',
        serverDelegation: {
          expandValueSets: true,
          validateCodes: false,
          cacheResults: true,
          cacheTTLSeconds: 3600,
        },
      });

      await expect(
        validator.isCodeValidForBinding('58410-2', LOINC, UNSUPPORTED_FILTER_VALUE_SET_URL, 'extensible')
      ).resolves.toBe(true);
      expect(validator.getCacheStats().terminologyDiagnostics.unverifiedBindings.byReason['unsupported-filter']).toBe(1);
    });

    it('fails open for direct membership checks against unsupported terminology filters', async () => {
      const get = vi.fn().mockResolvedValue({
        data: {
          resourceType: 'Parameters',
          parameter: [{ name: 'result', valueBoolean: false }],
        },
      });
      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(), get  };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { ValueSetValidator } = await import('../valueset-validator');
      const validator = new ValueSetValidator(undefined, undefined, [tempDir]);
      validator.clearCache();
      validator.setResolutionConfig({
        strategy: 'local-first',
        serverUrl: 'https://tx.example/fhir',
        serverDelegation: {
          expandValueSets: true,
          validateCodes: false,
          cacheResults: true,
          cacheTTLSeconds: 3600,
        },
      });

      await expect(
        validator.isCodeInValueSet('58410-2', LOINC, UNSUPPORTED_FILTER_VALUE_SET_URL)
      ).resolves.toBe(true);
      expect(validator.getCacheStats().terminologyDiagnostics.failOpenMembershipChecks.byReason['unsupported-filter']).toBe(1);
    });

    it('fails open on required bindings when unsupported filters cannot be checked locally or via server', async () => {
      const get = vi.fn().mockResolvedValue({
        data: {
          resourceType: 'Parameters',
          parameter: [{ name: 'result', valueBoolean: false }],
        },
      });
      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(), get  };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { ValueSetValidator } = await import('../valueset-validator');
      const validator = new ValueSetValidator(undefined, undefined, [tempDir]);
      validator.clearCache();
      validator.setResolutionConfig({
        strategy: 'local-first',
        serverUrl: 'https://tx.example/fhir',
        serverDelegation: {
          expandValueSets: true,
          validateCodes: false,
          cacheResults: true,
          cacheTTLSeconds: 3600,
        },
      });

      // With validate-code delegation off the server cannot be asked, and a
      // non-concept property filter (CLASSTYPE) makes the local expansion
      // provably incomplete for LOINC — a required miss is unprovable, so it
      // degrades to unverified instead of a false-positive error.
      await expect(
        validator.isCodeValidForBinding('58410-2', LOINC, UNSUPPORTED_FILTER_VALUE_SET_URL, 'required')
      ).resolves.toBe(true);
      expect(
        validator.getCacheStats().terminologyDiagnostics.unverifiedBindings.byReason['unsupported-filter']
      ).toBe(1);
    });
  });
});

describe("valueset-incomplete-expansion", () => {
  describe('hasIncompleteComposeOrExpansion', () => {
    it('flags stored expansions whose total exceeds locally assembled codes', async () => {
      const valueSet: ValueSet = {
        resourceType: 'ValueSet',
        url: 'https://example.test/vs/truncated',
        status: 'active',
        expansion: { total: 43, contains: [{ system: 'urn:oid:2.16.840.1.113883.6.238', code: '2135-2' }] },
      };

      const result = await hasIncompleteComposeOrExpansion({
        valueSet,
        fhirVersion: 'R4',
        loadValueSetResource: vi.fn(async () => null),
        countAssembledCodes: vi.fn(async () => 1),
      });

      expect(result).toBe(true);
    });

    it('flags unexpanded compose imports when an imported ValueSet is missing or incomplete', async () => {
      const parent: ValueSet = {
        resourceType: 'ValueSet',
        url: 'http://hl7.org/fhir/us/core/ValueSet/omb-ethnicity-category',
        version: '7.0.0',
        status: 'active',
        compose: {
          include: [
            { valueSet: ['http://cts.nlm.nih.gov/fhir/ValueSet/2.16.840.1.114222.4.11.837'] },
          ],
        },
      };

      const missingNested = await hasIncompleteComposeOrExpansion({
        valueSet: parent,
        fhirVersion: 'R4',
        loadValueSetResource: vi.fn(async () => null),
        countAssembledCodes: vi.fn(async () => 0),
      });
      expect(missingNested).toBe(true);

      const incompleteNestedVs: ValueSet = {
        resourceType: 'ValueSet',
        url: 'http://cts.nlm.nih.gov/fhir/ValueSet/2.16.840.1.114222.4.11.837',
        status: 'active',
        expansion: { total: 43, contains: [{ system: 'urn:oid:2.16.840.1.113883.6.238', code: '2135-2' }] },
      };
      const truncatedNested = await hasIncompleteComposeOrExpansion({
        valueSet: parent,
        fhirVersion: 'R4',
        loadValueSetResource: vi.fn(async () => incompleteNestedVs),
        countAssembledCodes: vi.fn(async vs => vs.expansion?.contains?.length ?? 0),
      });
      expect(truncatedNested).toBe(true);
    });

    it('returns false when imported ValueSets resolve completely and handle cycles safely', async () => {
      const leaf: ValueSet = {
        resourceType: 'ValueSet',
        url: 'https://example.test/vs/leaf',
        status: 'active',
        expansion: { total: 1, contains: [{ system: 'https://example.test/cs', code: 'ok' }] },
      };
      const root: ValueSet = {
        resourceType: 'ValueSet',
        url: 'https://example.test/vs/root',
        status: 'active',
        compose: {
          include: [{ valueSet: ['https://example.test/vs/leaf', 'https://example.test/vs/root'] }],
        },
      };

      const result = await hasIncompleteComposeOrExpansion({
        valueSet: root,
        fhirVersion: 'R4',
        loadValueSetResource: vi.fn(async ref => (ref.endsWith('/leaf') ? leaf : root)),
        countAssembledCodes: vi.fn(async vs => vs.expansion?.contains?.length ?? 0),
      });
      expect(result).toBe(false);
    });
  });
});

describe("valueset-iso3166-compose", () => {
  describe('valueset ISO 3166-1 compose expansion', () => {
    it('expands compose.include for urn:iso:std:iso:3166 alongside local extension CodeSystems', async () => {
      const codes = await collectCodesFromValueSet(
        {
          resourceType: 'ValueSet',
          url: 'https://gematik.de/fhir/vsdm2/ValueSet/VSDMISO3166VS',
          compose: {
            include: [
              { system: 'urn:iso:std:iso:3166' },
              { system: 'https://gematik.de/fhir/vsdm2/CodeSystem/VSDMISO3166ErgaenzungCS' },
            ],
          },
        },
        {
          loadValueSetResource: async () => null,
          loadCodeSystem: async (systemUrl) => systemUrl.endsWith('VSDMISO3166ErgaenzungCS')
            ? {
              resourceType: 'CodeSystem',
              url: systemUrl,
              content: 'complete',
              concept: [{ code: 'XK' }, { code: 'CP' }],
            }
            : null,
        },
        new Set(),
        0,
        '4',
      );

      expect(codes).toContain('urn:iso:std:iso:3166|DE');
      expect(codes).toContain('urn:iso:std:iso:3166|DEU');
      expect(codes).toContain('https://gematik.de/fhir/vsdm2/CodeSystem/VSDMISO3166ErgaenzungCS|XK');
    });
  });
});

describe("valueset-known-expansions", () => {
  // gap P-3 step a: newly bundled required-binding ValueSets validate locally
  // (no terminology server), without producing false positives.

  const localOnly = (v: ValueSetValidator) => v.setResolutionConfig({
    strategy: 'local-only',
    serverUrl: undefined,
    serverDelegation: {
      expandValueSets: false,
      validateCodes: false,
      cacheResults: false,
      cacheTTLSeconds: 0,
    },
  });

  describe('bundled required-binding ValueSet expansions (P-3a)', () => {
    it('accepts a valid code from a newly bundled ValueSet without a tx server', async () => {
      const validator = new ValueSetValidator();
      localOnly(validator);
      const issues = await validator.validateBinding(
        { system: 'http://hl7.org/fhir/publication-status', code: 'active' },
        { strength: 'required', valueSet: 'http://hl7.org/fhir/ValueSet/publication-status' },
        'StructureDefinition.status',
      );
      expect(issues).toHaveLength(0);
    });

    it('flags an invalid code against a locally-expandable required binding', async () => {
      const validator = new ValueSetValidator();
      localOnly(validator);
      const issues = await validator.validateBinding(
        { system: 'http://hl7.org/fhir/publication-status', code: 'bogus-status' },
        { strength: 'required', valueSet: 'http://hl7.org/fhir/ValueSet/publication-status' },
        'StructureDefinition.status',
      );
      expect(issues.length).toBeGreaterThan(0);
    });

    it('validates MIME type required bindings by BCP13 code syntax', async () => {
      const validator = new ValueSetValidator();
      localOnly(validator);

      await expect(validator.validateBinding(
        'application/fhir+json',
        { strength: 'required', valueSet: 'http://hl7.org/fhir/ValueSet/mimetypes|5.0.0' },
        'TestScript.setup.action.operation.accept',
      )).resolves.toHaveLength(0);

      await expect(validator.validateBinding(
        'application/xml',
        { strength: 'required', valueSet: 'http://hl7.org/fhir/ValueSet/mimetypes|5.0.0' },
        'TestScript.setup.action.operation.contentType',
      )).resolves.toHaveLength(0);
    });

    it('accepts Attachment content types the way the reference terminology server does', async () => {
      const validator = new ValueSetValidator();
      localOnly(validator);
      const binding = { strength: 'required', valueSet: 'http://hl7.org/fhir/ValueSet/mimetypes|4.0.1' } as const;
      const path = 'DocumentReference.content[0].attachment.contentType';

      // tx.fhir.org checks type and subtype only and leaves parameters unparsed.
      for (const accepted of ['text/plain; charset=utf-8', 'application/xml;charset=utf-8', 'text/plain;base64', 'text/plain; charset']) {
        await expect(validator.validateBinding(accepted, binding, path), accepted).resolves.toHaveLength(0);
      }
      for (const rejected of ['text/', 'a/b/c', 'textplain', 'text/;charset=utf-8']) {
        const issues = await validator.validateBinding(rejected, binding, path);
        expect(issues[0], rejected).toEqual(expect.objectContaining({ code: 'terminology-binding-required-code', path }));
      }
    });

    it('flags TestScript MIME shorthand codes that are not BCP13 media types', async () => {
      const validator = new ValueSetValidator();
      localOnly(validator);

      const jsonIssues = await validator.validateBinding(
        'json',
        { strength: 'required', valueSet: 'http://hl7.org/fhir/ValueSet/mimetypes|5.0.0' },
        'TestScript.test[0].action[0].operation.accept',
      );
      const noneIssues = await validator.validateBinding(
        'none',
        { strength: 'required', valueSet: 'http://hl7.org/fhir/ValueSet/mimetypes|5.0.0' },
        'TestScript.test[0].action[0].operation.contentType',
      );

      expect(jsonIssues[0]).toEqual(expect.objectContaining({
        code: 'terminology-binding-required-code',
        path: 'TestScript.test[0].action[0].operation.accept',
      }));
      expect(noneIssues[0]).toEqual(expect.objectContaining({
        code: 'terminology-binding-required-code',
        path: 'TestScript.test[0].action[0].operation.contentType',
      }));
    });

    it('accepts simple FHIR format codes only on elements that explicitly allow them', async () => {
      const validator = new ValueSetValidator();
      localOnly(validator);

      await expect(validator.validateBinding(
        'json',
        { strength: 'required', valueSet: 'http://hl7.org/fhir/ValueSet/mimetypes|4.0.1' },
        'CapabilityStatement.format[0]',
      )).resolves.toHaveLength(0);

      await expect(validator.validateBinding(
        'ttl',
        { strength: 'required', valueSet: 'http://hl7.org/fhir/ValueSet/mimetypes|4.0.1' },
        'Signature.targetFormat',
      )).resolves.toHaveLength(0);

      const issues = await validator.validateBinding(
        'json',
        { strength: 'required', valueSet: 'http://hl7.org/fhir/ValueSet/mimetypes|4.0.1' },
        'Attachment.contentType',
      );
      expect(issues[0]).toEqual(expect.objectContaining({
        code: 'terminology-binding-required-code',
        path: 'Attachment.contentType',
      }));
    });

    it('keeps every bundled expansion version-stable (system|code + bare code forms)', () => {
      for (const [url, codes] of Object.entries(KNOWN_VALUE_SET_EXPANSIONS)) {
        expect(codes.length, url).toBeGreaterThan(0);
        // Each entry mixes fully-qualified `system|code` and bare `code` forms.
        expect(codes.some(c => c.includes('|')), url).toBe(true);
        expect(codes.some(c => !c.includes('|')), url).toBe(true);
      }
    });
  });
});

describe("valueset-required-unsupported-filter", () => {
  const DOC_TYPE_VALUE_SET_URL = 'http://example.org/fhir/ValueSet/doc-type';
  const ENUMERATED_VALUE_SET_URL = 'http://example.org/fhir/ValueSet/enumerated-status';
  const LOINC = 'http://loinc.org';
  const NULL_FLAVOR = 'http://terminology.hl7.org/CodeSystem/v3-NullFlavor';

  async function writePackage(root: string, valueSet: ValueSet): Promise<void> {
    const packageDir = path.join(root, 'test.package#1.0.0', 'package');
    await mkdir(packageDir, { recursive: true });
    const filename = `ValueSet-${valueSet.url?.split('/').pop() ?? 'test'}.json`;
    await writeFile(path.join(packageDir, filename), JSON.stringify(valueSet, null, 2));
  }

  /** us-core-documentreference-type shape: enumerated NullFlavor + LOINC property filter. */
  function docTypeValueSet(): ValueSet {
    return {
      resourceType: 'ValueSet',
      url: DOC_TYPE_VALUE_SET_URL,
      status: 'active',
      compose: {
        include: [
          { system: NULL_FLAVOR, concept: [{ code: 'UNK' }] },
          { system: LOINC, filter: [{ property: 'SCALE_TYP', op: '=', value: 'LP32888-7' }] },
        ],
      },
    };
  }

  function enumeratedValueSet(): ValueSet {
    return {
      resourceType: 'ValueSet',
      url: ENUMERATED_VALUE_SET_URL,
      status: 'active',
      compose: {
        include: [
          {
            system: 'http://example.org/fhir/CodeSystem/status',
            concept: [{ code: 'planned' }, { code: 'active' }],
          },
        ],
      },
    };
  }

  describe('required bindings against locally unexpandable filter ValueSets', () => {
    let tempDir: string;

    beforeEach(async () => {
      vi.resetModules();
      tempDir = await mkdtemp(path.join(os.tmpdir(), 'records-required-filter-vs-'));
      await writePackage(tempDir, docTypeValueSet());
      await writePackage(tempDir, enumeratedValueSet());
    });

    afterEach(async () => {
      vi.doUnmock('../terminology-http-transport');
      await rm(tempDir, { recursive: true, force: true });
    });

    async function offlineValidator() {
      const { ValueSetValidator } = await import('../valueset-validator');
      const validator = new ValueSetValidator(undefined, undefined, [tempDir]);
      validator.clearCache();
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
      return validator;
    }

    it('degrades a required miss to unverified when the coded system has an unsupported filter', async () => {
      const validator = await offlineValidator();

      await expect(
        validator.resolveCodeBindingForBinding('34133-9', LOINC, DOC_TYPE_VALUE_SET_URL, 'required'),
      ).resolves.toBe('unverified');
      expect(
        validator.getCacheStats().terminologyDiagnostics.unverifiedBindings.byReason['unsupported-filter'],
      ).toBe(1);
    });

    it('keeps the authoritative miss for the enumerated system of the same ValueSet', async () => {
      const validator = await offlineValidator();

      await expect(
        validator.resolveCodeBindingForBinding('NOPE', NULL_FLAVOR, DOC_TYPE_VALUE_SET_URL, 'required'),
      ).resolves.toBe('invalid');
    });

    it('keeps the authoritative miss for a fully enumerated compose', async () => {
      const validator = await offlineValidator();

      await expect(
        validator.resolveCodeBindingForBinding(
          'bogus',
          'http://example.org/fhir/CodeSystem/status',
          ENUMERATED_VALUE_SET_URL,
          'required',
        ),
      ).resolves.toBe('invalid');
    });

    it('keeps a server-confirmed required miss even with an unsupported filter', async () => {
      const get = vi.fn().mockResolvedValue({
        data: {
          resourceType: 'Parameters',
          parameter: [{ name: 'result', valueBoolean: false }],
        },
      });
      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(), get  };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });

      const { ValueSetValidator } = await import('../valueset-validator');
      const validator = new ValueSetValidator(undefined, undefined, [tempDir]);
      validator.clearCache();
      validator.setResolutionConfig({
        strategy: 'local-first',
        serverUrl: 'https://tx.example/fhir',
      });

      await expect(
        validator.resolveCodeBindingForBinding('34133-9', LOINC, DOC_TYPE_VALUE_SET_URL, 'required'),
      ).resolves.toBe('invalid');
      expect(get).toHaveBeenCalled();
    });

    it('leaves a partial expansion unverified when the configured server cannot resolve the binding', async () => {
      const get = vi.fn().mockResolvedValue({ data: {
        resourceType: 'Parameters',
        parameter: [
          { name: 'result', valueBoolean: false },
          { name: 'issues', resource: {
            resourceType: 'OperationOutcome', issue: [{ code: 'not-found' }],
          } },
        ],
      } });
      vi.doMock('../terminology-http-transport', async () => {
        const actual = await vi.importActual<typeof import('../terminology-http-transport')>('../terminology-http-transport');
        const transport = { ...actual.getTerminologyHttpTransport(), get };
        return { ...actual, getTerminologyHttpTransport: () => transport };
      });
      const { ValueSetValidator } = await import('../valueset-validator');
      const validator = new ValueSetValidator(undefined, undefined, [tempDir]);
      validator.setResolutionConfig({
        strategy: 'local-first', serverUrl: 'https://unavailable-vs.example/fhir',
        serverDelegation: { expandValueSets: false, validateCodes: true, cacheResults: false, cacheTTLSeconds: 0 },
      });
      await expect(validator.resolveCodeBindingForBinding(
        '34133-9', LOINC, DOC_TYPE_VALUE_SET_URL, 'required',
      )).resolves.toBe('unverified');
      expect(get).toHaveBeenCalled();
    });
  });
});
