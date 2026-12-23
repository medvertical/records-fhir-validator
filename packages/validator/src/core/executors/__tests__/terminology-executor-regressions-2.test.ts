import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTerminologyValidationPortMock } from './terminology-validation-port.test-support.js';
import { selectSliceScopedValues, TerminologySlicePlanCache, validateUcumAtPath } from '../terminology-binding-selection.js';
import { CodeSystemReferenceLookupCache, validateCodeSystemReference, validateExternalCodeSystems, validateLocalCodeSystemCoding } from '../terminology-code-system-reference-rules';
import { buildCodeSystemResultIssues, extractAcceptedDisplays, isHl7CoreNamespaceUrl, uniqueAcceptedDisplays, validateKnownLoincDisplays } from '../terminology-code-system-result-issues.js';
import { additionalBindingsForElement } from '../terminology-element-validator';
import { TerminologyExecutor } from '../terminology-executor.js';
import { undefinedCoreCodeSystemIssues } from '../terminology-translation-rules';
import { TerminologyElementPlanCache, validateDeepLocalCodings } from '../terminology-validation-pipeline';
import type { ElementDefinition, StructureDefinition } from '../../structure-definition-types.js';
import { aggregateRemoteCodeSystemBudgetIssues, getValueAtPath } from '../../validation-utils.js';
import { setProfileSource, type ProfileSourceContext } from '../../../persistence';
import { isVerifiedCodeSystemResult, type CodeSystemValidationResult } from '../../../validators/code-system-validation-evidence.js';
import { inInstalledHl7CodeSystemSpace } from '../../../validators/hl7-registrar-packages';
import { parseCodeSystemValidationParameters } from '../../../validators/terminology-api-client-runtime.js';
import { ValueSetCache } from '../../../validators/valueset-cache.js';
import { clearPackageCanonicalIndex } from '../../../validators/valueset-package-search';
import { ValueSetValidator, type TerminologyDefinitionLookup } from '../../../validators/valueset-validator.js';

describe("terminology-additional-bindings-matrix", () => {
  const URL = 'http://hl7.org/fhir/tools/StructureDefinition/additional-binding';

  function additional(purpose: string, valueSet: string) {
    return {
      url: URL,
      extension: [
        { url: 'purpose', valueCode: purpose },
        { url: 'valueSet', valueCanonical: valueSet },
      ],
    };
  }

  describe('additional binding execution matrix', () => {
    it('executes membership purposes, preserves versions, and ignores descriptive purposes', () => {
      const versioned = 'http://example.org/ValueSet/required|2026.1';
      const element = {
        path: 'Observation.code',
        binding: {
          strength: 'example',
          valueSet: 'http://example.org/ValueSet/base',
          extension: [
            additional('required', versioned),
            additional('required', versioned),
            additional('extensible', 'http://example.org/ValueSet/extensible'),
            additional('preferred', 'http://example.org/ValueSet/preferred'),
            additional('candidate', 'http://example.org/ValueSet/candidate'),
            additional('starter', 'http://example.org/ValueSet/starter'),
            additional('ui', 'http://example.org/ValueSet/ui'),
          ],
        },
      } as ElementDefinition;

      expect(additionalBindingsForElement(element)).toEqual([
        { strength: 'required', valueSet: versioned },
        { strength: 'extensible', valueSet: 'http://example.org/ValueSet/extensible' },
        { strength: 'preferred', valueSet: 'http://example.org/ValueSet/preferred' },
      ]);
    });
  });
});

describe("terminology-canonical-guidance", () => {
  describe('legacy CodeSystem guidance', () => {
    it.each([
      ['http://hl7.org/fhir/v2/0203', 'http://terminology.hl7.org/CodeSystem/v2-0203'],
      ['http://hl7.org/fhir/v3/MaritalStatus', 'http://terminology.hl7.org/CodeSystem/v3-MaritalStatus'],
    ])('keeps %s unverified while identifying the current canonical', (system, suggestedSystem) => {
      const issues = undefinedCoreCodeSystemIssues(system, 'example', undefined, 'Patient.identifier.type.coding[0].system');
      expect(issues).toHaveLength(2);
      expect(issues[0]).toMatchObject({ severity: 'error', details: { system, suggestedSystem } });
      expect(issues[1]).toMatchObject({ severity: 'warning', details: { system, suggestedSystem,
        validationComplete: false, validationStatus: 'incomplete', fixHint: expect.stringContaining(suggestedSystem) } });
    });

    it('asks for the identifier-type code authority without substituting a ValueSet', () => {
      const issues = undefinedCoreCodeSystemIssues('http://hl7.org/fhir/identifier-type', 'MR', undefined, 'Patient.identifier.type.coding[0].system');
      expect(issues[1].details).toMatchObject({ validationComplete: false,
        fixHint: expect.stringContaining('Identify the CodeSystem that defines') });
      expect(issues[1].details).not.toHaveProperty('suggestedSystem');
    });
  });
});

describe("terminology-code-system-reference-kind-regression", () => {
  const packageRoots: string[] = [];

  const valueSetSystem = 'http://hl7.org/fhir/ValueSet/communication-category';
  const coding = { system: valueSetSystem, code: 'alert' };
  const codingPath = 'Communication.category[0].coding';
  const systemPath = `${codingPath}[0].system`;
  const sourceContext: ProfileSourceContext = {
    organizationId: 7,
    serverId: 314,
    fhirVersion: 'R4',
  };

  async function knownValueSetLookup(context?: ProfileSourceContext) {
    const validator = new ValueSetValidator();
    const lookup = validator.getDefinitionLookup();
    const valueSet = await validator.withSourceContext(context, () =>
      lookup.packageLoader.loadValueSetResource(valueSetSystem, 'R4'),
    );
    expect(valueSet).toMatchObject({ resourceType: 'ValueSet', url: valueSetSystem });
    const valueSetRead = vi.spyOn(lookup.packageLoader, 'loadValueSetResource');
    return { lookup, valueSetRead };
  }

  function validateSystemKind(lookup: TerminologyDefinitionLookup, context?: ProfileSourceContext,
    referenceCache = new CodeSystemReferenceLookupCache()) {
    return validateCodeSystemReference(
      coding, codingPath, 0, true, 'syntax', 'R4', context,
      lookup.cache, referenceCache, lookup,
    );
  }

  describe('Coding.system kind evidence', () => {
    beforeEach(() => {
      setProfileSource({});
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      setProfileSource({});
      clearPackageCanonicalIndex();
      await Promise.all(packageRoots.splice(0).map(root => rm(root, { recursive: true, force: true })));
    });

    it('keeps a rejected tenant CodeSystem lookup undecided despite a known ValueSet', async () => {
      const hasCodeSystem = vi.fn().mockRejectedValue(new Error('CodeSystem host lookup failed'));
      setProfileSource({ hasCodeSystem });
      const { lookup, valueSetRead } = await knownValueSetLookup(sourceContext);
      const packageCodeSystemRead = vi.spyOn(lookup.packageLoader, 'loadCodeSystemOutcome');

      const issues = await validateSystemKind(lookup, sourceContext);

      expect(valueSetRead).toHaveBeenCalledExactlyOnceWith(valueSetSystem, 'R4');
      expect(hasCodeSystem).toHaveBeenCalledExactlyOnceWith(valueSetSystem, undefined, sourceContext);
      expect(packageCodeSystemRead).not.toHaveBeenCalled();
      expect(issues.filter(issue => issue.code === 'terminology-coding-system-valueset')).toEqual([]);
    });

    it('keeps a rejected package CodeSystem lookup undecided despite a known ValueSet', async () => {
      const { lookup, valueSetRead } = await knownValueSetLookup();
      const codeSystemRead = vi.spyOn(lookup.packageLoader, 'loadCodeSystemOutcome')
        .mockRejectedValue(new Error('CodeSystem package lookup failed'));

      const issues = await validateSystemKind(lookup);

      expect(valueSetRead).toHaveBeenCalledExactlyOnceWith(valueSetSystem, 'R4');
      expect(codeSystemRead).toHaveBeenCalledOnce();
      expect(codeSystemRead.mock.calls[0].slice(0, 2)).toEqual([valueSetSystem, '4']);
      expect(codeSystemRead.mock.calls[0][2]).toBeUndefined();
      expect(issues.filter(issue => issue.code === 'terminology-coding-system-valueset')).toEqual([]);
    });

    it('rejects a known ValueSet when the tenant successfully confirms CodeSystem absence', async () => {
      const hasCodeSystem = vi.fn().mockResolvedValue(false);
      const findCanonicalResource = vi.fn().mockResolvedValue(null);
      setProfileSource({ hasCodeSystem, findCanonicalResource });
      const { lookup, valueSetRead } = await knownValueSetLookup(sourceContext);
      const packageCodeSystemRead = vi.spyOn(lookup.packageLoader, 'loadCodeSystemOutcome');

      const issues = await validateSystemKind(lookup, sourceContext);

      expect(valueSetRead).toHaveBeenCalledExactlyOnceWith(valueSetSystem, 'R4');
      expect(hasCodeSystem).toHaveBeenCalledExactlyOnceWith(valueSetSystem, undefined, sourceContext);
      expect(packageCodeSystemRead).toHaveBeenCalledOnce();
      expect(packageCodeSystemRead.mock.calls[0].slice(0, 2)).toEqual([valueSetSystem, '4']);
      expect(packageCodeSystemRead.mock.calls[0][2]).toBeUndefined();
      await expect(packageCodeSystemRead.mock.results[0].value).resolves.toEqual({ codeSystem: null, blocked: false });
      expect(findCanonicalResource.mock.calls.filter(call => call[1] === 'CodeSystem'))
        .toEqual([[valueSetSystem, 'CodeSystem', undefined, sourceContext]]);
      expect(issues).toEqual([expect.objectContaining({
        severity: 'error',
        code: 'terminology-coding-system-valueset',
        path: systemPath,
      })]);
    });

    it('rejects a known ValueSet when the actual package lookup successfully returns no CodeSystem', async () => {
      const { lookup, valueSetRead } = await knownValueSetLookup();
      const codeSystemRead = vi.spyOn(lookup.packageLoader, 'loadCodeSystemOutcome');

      const issues = await validateSystemKind(lookup);

      expect(valueSetRead).toHaveBeenCalledExactlyOnceWith(valueSetSystem, 'R4');
      expect(codeSystemRead).toHaveBeenCalledOnce();
      expect(codeSystemRead.mock.calls[0].slice(0, 2)).toEqual([valueSetSystem, '4']);
      expect(codeSystemRead.mock.calls[0][2]).toBeUndefined();
      await expect(codeSystemRead.mock.results[0].value).resolves.toEqual({ codeSystem: null, blocked: false });
      expect(issues).toEqual([expect.objectContaining({
        severity: 'error',
        code: 'terminology-coding-system-valueset',
        path: systemPath,
      })]);
    });

    it.each(['complete', 'not-present'] as const)(
      'recognizes a same-canonical %s CodeSystem as kind evidence independently of membership',
      async content => {
        const { lookup, valueSetRead } = await knownValueSetLookup();
        const codeSystemRead = vi.spyOn(lookup.packageLoader, 'loadCodeSystemOutcome').mockResolvedValue({ codeSystem: {
          resourceType: 'CodeSystem',
          url: valueSetSystem,
          version: '4.0.1',
          status: 'active',
          content,
          ...(content === 'complete' ? { concept: [{ code: 'alert' }] } : {}),
        }, blocked: false });

        const issues = await validateSystemKind(lookup);

        expect(valueSetRead).toHaveBeenCalledExactlyOnceWith(valueSetSystem, 'R4');
        expect(codeSystemRead).toHaveBeenCalledOnce();
      expect(codeSystemRead.mock.calls[0].slice(0, 2)).toEqual([valueSetSystem, '4']);
      expect(codeSystemRead.mock.calls[0][2]).toBeUndefined();
        expect(issues.filter(issue => issue.code === 'terminology-coding-system-valueset')).toEqual([]);
      },
    );

    it('keeps the actual host canonical lookup rejection unknown cold and warm', async () => {
      const findCanonicalResource = vi.fn(async (_url: string, resourceType: string) => {
        if (resourceType === 'CodeSystem') throw new Error('Host unavailable');
        return null;
      });
      setProfileSource({ findCanonicalResource });
      const { lookup } = await knownValueSetLookup(sourceContext);
      const codeSystemRead = vi.spyOn(lookup.packageLoader, 'loadCodeSystemOutcome');
      const referenceCache = new CodeSystemReferenceLookupCache();

      for (let round = 0; round < 2; round++) {
        const issues = await validateSystemKind(lookup, sourceContext, referenceCache);
        expect(issues.filter(issue => issue.code === 'terminology-coding-system-valueset')).toEqual([]);
      }

      expect(codeSystemRead).toHaveBeenCalledOnce();
      expect(codeSystemRead.mock.calls[0].slice(0, 2)).toEqual([valueSetSystem, '4']);
      expect(codeSystemRead.mock.calls[0][2]).toBeUndefined();
      await expect(codeSystemRead.mock.results[0].value).resolves.toEqual({ codeSystem: null, blocked: true });
      expect(findCanonicalResource.mock.calls.filter(call => call[1] === 'CodeSystem'))
        .toEqual([[valueSetSystem, 'CodeSystem', undefined, sourceContext]]);
    });

    it('does not infer CodeSystem absence from a false host membership check when selection fails', async () => {
      const hasCodeSystem = vi.fn().mockResolvedValue(false);
      const findCanonicalResource = vi.fn(async (_url: string, resourceType: string) => {
        if (resourceType === 'CodeSystem') throw new Error('Host unavailable');
        return null;
      });
      setProfileSource({ hasCodeSystem, findCanonicalResource });
      const { lookup } = await knownValueSetLookup(sourceContext);
      const codeSystemRead = vi.spyOn(lookup.packageLoader, 'loadCodeSystemOutcome');

      const issues = await validateSystemKind(lookup, sourceContext);

      expect(hasCodeSystem).toHaveBeenCalledExactlyOnceWith(valueSetSystem, undefined, sourceContext);
      expect(codeSystemRead).toHaveBeenCalledOnce();
      expect(codeSystemRead.mock.calls[0].slice(0, 2)).toEqual([valueSetSystem, '4']);
      expect(codeSystemRead.mock.calls[0][2]).toBeUndefined();
      await expect(codeSystemRead.mock.results[0].value).resolves.toEqual({ codeSystem: null, blocked: true });
      expect(issues.filter(issue => issue.code === 'terminology-coding-system-valueset')).toEqual([]);
    });

    it('uses a selected host not-present CodeSystem as kind evidence after false membership availability', async () => {
      const selectedCodeSystem = {
        resourceType: 'CodeSystem', url: valueSetSystem, version: '4.0.1',
        status: 'active', content: 'not-present',
      };
      const hasCodeSystem = vi.fn().mockResolvedValue(false);
      const findCanonicalResource = vi.fn(async (_url: string, resourceType: string) =>
        resourceType === 'CodeSystem' ? selectedCodeSystem : null,
      );
      setProfileSource({ hasCodeSystem, findCanonicalResource });
      const { lookup } = await knownValueSetLookup(sourceContext);
      const codeSystemRead = vi.spyOn(lookup.packageLoader, 'loadCodeSystemOutcome');

      const issues = await validateSystemKind(lookup, sourceContext);

      expect(hasCodeSystem).toHaveBeenCalledExactlyOnceWith(valueSetSystem, undefined, sourceContext);
      expect(codeSystemRead).toHaveBeenCalledOnce();
      expect(codeSystemRead.mock.calls[0].slice(0, 2)).toEqual([valueSetSystem, '4']);
      expect(codeSystemRead.mock.calls[0][2]).toBeUndefined();
      await expect(codeSystemRead.mock.results[0].value).resolves.toEqual({ codeSystem: selectedCodeSystem, blocked: false });
      expect(issues.filter(issue => issue.code === 'terminology-coding-system-valueset')).toEqual([]);
    });

    it('keeps an indexed CodeSystem with invalid JSON unknown cold and warm', async () => {
      const genuine = new ValueSetValidator().getDefinitionLookup();
      const valueSet = await genuine.packageLoader.loadValueSetResource(valueSetSystem, 'R4');
      expect(valueSet).toMatchObject({ resourceType: 'ValueSet', url: valueSetSystem });
      const root = await mkdtemp(join(tmpdir(), 'records-kind-declaration-'));
      packageRoots.push(root);
      const packagePath = join(root, 'kind-evidence#1.0.0', 'package');
      await mkdir(packagePath, { recursive: true });
      await writeFile(join(packagePath, 'package.json'), JSON.stringify({
        name: 'kind-evidence', version: '1.0.0', fhirVersions: ['4.0.1'],
      }));
      await writeFile(join(packagePath, '.index.json'), JSON.stringify({
        'index-version': 2,
        files: [
          { filename: 'ValueSet-owned.json', resourceType: 'ValueSet', url: valueSetSystem },
          { filename: 'CodeSystem-owned.json', resourceType: 'CodeSystem', url: valueSetSystem },
        ],
      }));
      await writeFile(join(packagePath, 'ValueSet-owned.json'), JSON.stringify(valueSet));
      await writeFile(join(packagePath, 'CodeSystem-owned.json'), '{');
      clearPackageCanonicalIndex();
      const lookup = new ValueSetValidator(new ValueSetCache(), undefined, [root]).getDefinitionLookup();
      await expect(lookup.packageLoader.loadValueSetResource(valueSetSystem, 'R4')).resolves.toMatchObject({
        resourceType: 'ValueSet', url: valueSetSystem,
      });
      const codeSystemRead = vi.spyOn(lookup.packageLoader, 'loadCodeSystemOutcome');
      const referenceCache = new CodeSystemReferenceLookupCache();

      for (let round = 0; round < 2; round++) {
        const issues = await validateSystemKind(lookup, undefined, referenceCache);
        expect(issues.filter(issue => issue.code === 'terminology-coding-system-valueset')).toEqual([]);
      }

      expect(codeSystemRead).toHaveBeenCalledOnce();
      expect(codeSystemRead.mock.calls[0].slice(0, 2)).toEqual([valueSetSystem, '4']);
      expect(codeSystemRead.mock.calls[0][2]).toBeUndefined();
      await expect(codeSystemRead.mock.results[0].value).resolves.toEqual({ codeSystem: null, blocked: true });
    });
  });
});

describe("terminology-codesystem-completeness", () => {
  const coding = { system: 'https://example.test/CodeSystem/completeness', code: 'known' };
  const unknown: CodeSystemValidationResult[] = [
    { valid: false, reason: 'system-unresolvable' },
    { valid: false, reason: 'server-failure' },
    { valid: false, reason: 'code-unknown', incompleteCodeSystem: true },
    { valid: true, reason: 'remote-budget-exhausted' },
    { valid: true, reason: 'national-extension-unverified' },
    { valid: true, reason: 'delegation-disabled' },
    { valid: true, reason: 'snapshot-unavailable' },
  ];
  const resultIssues = (result: CodeSystemValidationResult, version?: string) =>
    buildCodeSystemResultIssues({ ...coding, ...(version ? { version } : {}) }, result,
      'Observation.code.coding', 2, true);

  describe('CodeSystem result completeness', () => {
    it.each(unknown)('preserves unknown evidence for $reason', result => {
      const issues = resultIssues(result);
      expect(issues).toHaveLength(1);
      const partialInventory = result.reason === 'code-unknown' && result.incompleteCodeSystem;
      expect(issues[0].details).toMatchObject({
        validationComplete: false, validationStatus: 'incomplete',
        reason: partialInventory ? 'codesystem-incomplete' : result.reason,
      });
      expect(issues[0].severity).toBe(result.valid || partialInventory ? 'information' : 'warning');
      const sourceFailure = result.reason === 'system-unresolvable' || result.reason === 'server-failure';
      expect(issues[0].path).toBe(`Observation.code.coding[2].${sourceFailure ? 'system' : 'code'}`);
      expect(issues[0].details).not.toHaveProperty('codeSystemVersion');
    });

    it.each(unknown)('retains the requested business version for $reason', result => {
      expect(resultIssues(result, 'business-edition-A')[0].details).toHaveProperty('codeSystemVersion', 'business-edition-A');
    });

    it.each([false, true])('does not invent unknown for a proven fragment member: %s', incompleteCodeSystem => {
      expect(resultIssues({ valid: true, incompleteCodeSystem })).toEqual([]);
    });

    it('retains an independently proved complete-code rejection', () => {
      const issues = resultIssues({ valid: false, reason: 'code-unknown' });
      expect(issues[0]).toMatchObject({ code: 'terminology-code-invalid', severity: 'error' });
      expect(issues[0].details).not.toHaveProperty('validationComplete');
    });

    it.each(['system-unresolvable', 'server-failure'] as const)('does not trust display rejection beside %s', reason => {
      const issues = buildCodeSystemResultIssues({ ...coding, display: 'Unrelated rejected label' }, {
        valid: false, reason, display: 'Preferred source label',
        issues: [{ code: 'invalid-display', severity: 'error', message: 'Explicit source mismatch' }],
      }, 'Observation.code.coding', 0, true);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({ severity: 'warning', details: { reason, validationComplete: false } });
      expect(issues.some(issue => issue.code === 'terminology-display-mismatch')).toBe(false);
    });

    it('retains a display rejection when the CodeSystem result is decisive', () => {
      const issues = buildCodeSystemResultIssues({ ...coding, display: 'Rejected label' }, {
        valid: false, reason: 'display-mismatch', display: 'Preferred source label',
        issues: [{ code: 'invalid-display', severity: 'error', message: 'Explicit source mismatch' }],
      }, 'Observation.code.coding', 0, true);
      expect(issues).toContainEqual(expect.objectContaining({ code: 'terminology-display-mismatch', severity: 'error' }));
    });

    it.each(unknown.slice(0, 2))('keeps source-failure warnings incomplete for $reason', result => {
      const issues = buildCodeSystemResultIssues(coding, result, 'Observation.code.coding[0]', 0, false, false);
      expect(issues[0]).toMatchObject({ severity: 'warning', details: { validationComplete: false } });
    });

    it('omits optional incomplete-inventory notices without inventing an invalid code', () => {
      expect(buildCodeSystemResultIssues(coding, { valid: false, reason: 'code-unknown', incompleteCodeSystem: true },
        'Observation.code.coding[0]', 0, false, false)).toEqual([]);
    });

    it('keeps budget completeness after aggregation', () => {
      const issues = Array.from({ length: 6 }, (_, index) => buildCodeSystemResultIssues(
        { ...coding, code: `c${index}` }, { valid: true, reason: 'remote-budget-exhausted' },
        'Observation.code.coding', index, true,
      )[0]);
      expect(aggregateRemoteCodeSystemBudgetIssues(issues)).toEqual([
        expect.objectContaining({ details: expect.objectContaining({ count: 6, validationComplete: false }) }),
      ]);
    });
  });
});

describe("terminology-configured-package-lookup", () => {
  const directory = mkdtempSync(join(tmpdir(), 'configured-package-lookup-'));
  const configured = join(directory, 'configured');
  const contrary = join(directory, 'contrary');
  const priorBundledPath = process.env.RECORDS_BUNDLED_PROFILES_PATH;
  const system = 'http://hl7.org/fhir/us/physical-activity/CodeSystem/pa-temporary-codes';
  const coding = { system, code: 'PhysicalActivity' };

  function store(base: string, resource: Record<string, unknown>): void {
    const packagePath = join(base, 'hl7.fhir.us.physical-activity#1.0.0', 'package');
    mkdirSync(packagePath, { recursive: true });
    writeFileSync(join(packagePath, 'package.json'), JSON.stringify({ name: 'hl7.fhir.us.physical-activity', version: '1.0.0', fhirVersions: ['4.0.1'] }));
    writeFileSync(join(packagePath, `${resource.resourceType}-contrary.json`), JSON.stringify(resource));
  }

  afterAll(() => {
    if (priorBundledPath === undefined) delete process.env.RECORDS_BUNDLED_PROFILES_PATH;
    else process.env.RECORDS_BUNDLED_PROFILES_PATH = priorBundledPath;
    rmSync(directory, { recursive: true, force: true });
  });

  describe('configured terminology package lookup', () => {
    it('keeps reference, unavailable-edition and meta consumers on the facade stores despite a contradictory default ValueSet', async () => {
      store(configured, { resourceType: 'CodeSystem', url: system, version: '1.0.0', status: 'active', content: 'complete', concept: [{ code: coding.code }] });
      store(contrary, { resourceType: 'ValueSet', id: 'contradictory-default', url: system, status: 'active', compose: { include: [{ system: 'urn:synthetic:wrong' }] } });
      process.env.RECORDS_BUNDLED_PROFILES_PATH = contrary;
      const facade = new ValueSetValidator(new ValueSetCache(), undefined, [configured]);
      facade.setResolutionConfig({ strategy: 'local-only', servers: [] });

      const external = await validateExternalCodeSystems(coding, 'Parameters.parameter[0].valueCoding', facade, 'R4');
      const unavailable = await validateLocalCodeSystemCoding({ ...coding, version: '99.0.0' }, 'Parameters.parameter[0].valueCoding', facade, 'R4');
      const meta = await validateDeepLocalCodings({ resourceType: 'Parameters', meta: { tag: [coding] } }, [], facade, 'R4');
      expect(external).toEqual([]);
      expect(unavailable).toContainEqual(expect.objectContaining({
        code: 'terminology-codesystem-unverified',
        details: expect.objectContaining({ validationComplete: false, codeSystemVersion: '99.0.0' }),
      }));
      expect(meta).toEqual([]);
      expect(facade.getDefinitionLookup().packageLoader.getPackageDirectories()).toEqual([configured]);
    });
  });
});

describe("terminology-content-reference", () => {
  const MIME_TYPES = 'http://hl7.org/fhir/ValueSet/mimetypes|5.0.0';

  function element(path: string, options: Partial<ElementDefinition> = {}): ElementDefinition {
    return {
      id: path,
      path,
      min: 0,
      max: '1',
      ...options,
    };
  }

  function requiredMimeCode(path: string): ElementDefinition {
    return element(path, {
      type: [{ code: 'code' }],
      binding: {
        strength: 'required',
        valueSet: MIME_TYPES,
      },
    });
  }

  const testScriptStructureDefinition: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/TestScript',
    name: 'TestScript',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'TestScript',
    snapshot: {
      element: [
        element('TestScript'),
        element('TestScript.setup'),
        element('TestScript.setup.action', { max: '*' }),
        element('TestScript.setup.action.operation'),
        requiredMimeCode('TestScript.setup.action.operation.accept'),
        requiredMimeCode('TestScript.setup.action.operation.contentType'),
        element('TestScript.setup.action.assert'),
        requiredMimeCode('TestScript.setup.action.assert.contentType'),
        element('TestScript.test', { max: '*' }),
        element('TestScript.test.action', { min: 1, max: '*' }),
        element('TestScript.test.action.operation', {
          contentReference: '#TestScript.setup.action.operation',
        }),
        element('TestScript.test.action.assert', {
          contentReference: '#TestScript.setup.action.assert',
        }),
      ],
    },
  };

  describe('TerminologyExecutor contentReference bindings', () => {
    it('validates MIME required bindings on every indexed direct and contentReference path', async () => {
      const executor = new TerminologyExecutor();
      const issues = await executor.validate({
        resource: {
          resourceType: 'TestScript',
          setup: {
            action: [
              { operation: { accept: 'json' } },
              { assert: { contentType: 'application/fhir+json' } },
              { operation: { accept: 'json', contentType: 'json' } },
            ],
          },
          test: [{
            action: [
              { operation: { accept: 'json', contentType: 'none' } },
              { assert: { contentType: 'application/fhir+json' } },
              { assert: { contentType: 'json' } },
            ],
          }],
        },
        structureDef: testScriptStructureDefinition,
        getValueAtPath,
        fhirVersion: 'R5',
      });

      const mimeIssuePaths = issues
        .filter(issue => issue.code === 'terminology-binding-required-code')
        .map(issue => issue.path)
        .sort();

      expect(mimeIssuePaths).toEqual([
        'TestScript.setup.action[0].operation.accept',
        'TestScript.setup.action[2].operation.accept',
        'TestScript.setup.action[2].operation.contentType',
        'TestScript.test[0].action[0].operation.accept',
        'TestScript.test[0].action[0].operation.contentType',
        'TestScript.test[0].action[2].assert.contentType',
      ].sort());
    });
  });
});

describe("terminology-display-choice-parser", () => {
  const system = 'http://loinc.org';
  const code = '11369-6';
  const originalChoices = "Valid display is one of 3 choices: 'History of Immunization note' (en-US), "
    + "'History of Immunization note' (en-US) or 'Hx of Immunization note' (en-US) (for the language(s) 'en-NZ')";
  function response(message: string, display?: string) {
    return parseCodeSystemValidationParameters({
      resourceType: 'Parameters', parameter: [
        { name: 'result', valueBoolean: false },
        ...(display ? [{ name: 'display', valueString: display }] : []),
        { name: 'message', valueString: message },
        { name: 'issues', resource: { resourceType: 'OperationOutcome', issue: [{
          severity: 'error', code: 'invalid', details: {
            coding: [{ system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'invalid-display' }],
            text: message,
          },
        }] } },
      ],
    }, code, system);
  }
  function issues(message: string, display: string, preferred?: string) {
    return buildCodeSystemResultIssues({ system, code, display }, response(message, preferred), 'Observation.code.coding', 0, true);
  }

  describe('complete terminology display choice messages', () => {
    it('preserves each comma-separated original choice before deduplication', () => {
      expect(extractAcceptedDisplays(originalChoices)).toEqual([
        'History of Immunization note', 'History of Immunization note', 'Hx of Immunization note',
      ]);
      expect(uniqueAcceptedDisplays(extractAcceptedDisplays(originalChoices))).toEqual([
        'History of Immunization note', 'Hx of Immunization note',
      ]);
    });
    it('publishes only real source designations beside the original display negative', () => {
      expect(issues(originalChoices, 'History of Immunization Narrative')).toEqual([expect.objectContaining({
        code: 'terminology-display-mismatch', severity: 'error',
        details: expect.objectContaining({ acceptedDisplays: ['History of Immunization note', 'Hx of Immunization note'] }),
      })]);
    });
    it('does not accept the former fabricated concatenation as a designation', () => {
      expect(issues(originalChoices, "History of Immunization note' (en-US), 'History of Immunization note"))
        .toContainEqual(expect.objectContaining({ code: 'terminology-display-mismatch' }));
    });
    it.each(['History of Immunization note', 'Hx of Immunization note'])(
      'retains a typed rejection even for a listed designation: %s', display => expect(issues(originalChoices, display))
        .toContainEqual(expect.objectContaining({ code: 'terminology-display-mismatch' })),
    );
    it.each([', ', ' or ', ', or '])('keeps inner punctuation with outer separator %s', separator => {
      const choices = ["Patient's history, narrative (reported)", 'History (for the language(s) recorded)'];
      const message = "Valid display is one of 2 choices: '" + choices[0] + "' (en-NZ)" + separator
        + "'" + choices[1] + "' (en-US) (for the language(s) 'en-NZ')";
      expect(extractAcceptedDisplays(message)).toEqual(choices);
    });
    it.each([
      "Valid display is one of 2 choices: 'Alpha' (en-US)",
      "Valid display is one of 2 choices: 'Alpha' (en-US) or 'Beta",
      "Valid display is one of 2 choices: 'Alpha' (en-US); 'Beta' (en-US)",
      "Valid display is one of 2 choices: 'Alpha' (en-US) or 'Beta' or 'Gamma' (en-US)",
      "Valid display is one of 2 choices: 'Alpha' (en-US) or 'Beta', 'Gamma' (en-US)",
      "Valid display is one of 2 choices: 'Alpha' (en-US) or 'Beta'; 'Gamma' (en-US)",
      "Valid display is one of 2 choices: 'Alpha' (en-US) or 'Beta' (en-US) unexpected",
    ])('never lets malformed prose suppress a typed display error: %s', message => {
      expect(extractAcceptedDisplays(message)).toEqual([]);
      expect(issues(message, 'Alpha')).toContainEqual(expect.objectContaining({ code: 'terminology-display-mismatch' }));
    });
    it('does not replace explicit source rejection with overlapping LOINC vocabulary', () => {
      expect(issues(originalChoices, 'History of Immunization note describing unrelated findings'))
        .toContainEqual(expect.objectContaining({ code: 'terminology-display-mismatch' }));
    });
    it('keeps typed display authority when quoted language text is ambiguous in prose', () => {
      const preferred = "Label 'quoted' (en-US) note";
      const message = "Valid display is one of 1 choices: '" + preferred + "' (en-US)";
      expect(extractAcceptedDisplays(message)).toEqual([]);
      expect(issues(message, preferred, preferred)).toContainEqual(expect.objectContaining({ code: 'terminology-display-mismatch' }));
      expect(issues(message, 'quoted', preferred)).toContainEqual(expect.objectContaining({ code: 'terminology-display-mismatch' }));
    });
    it('retains a single designation containing an apostrophe and internal punctuation', () => {
      const display = "Patient's history, narrative (reported)";
      expect(extractAcceptedDisplays("Valid display is '" + display + "' (en-NZ) (for the language(s) 'en-NZ')"))
        .toEqual([display]);
    });
    it('retains typed preferred display authority when the prose is incomplete', () => {
      const message = "Valid display is one of 3 choices: 'Alpha' (en-US)";
      expect(issues(message, 'Typed preferred', 'Typed preferred')).toContainEqual(expect.objectContaining({ code: 'terminology-display-mismatch' }));
      expect(issues(message, 'Wrong', 'Typed preferred')).toContainEqual(expect.objectContaining({
        details: expect.objectContaining({ expectedDisplay: 'Typed preferred', acceptedDisplays: ['Typed preferred'] }),
      }));
    });
    it('does not change the typed response or its membership evidence marker', () => {
      const result = response(originalChoices);
      const before = structuredClone(result);
      expect(isVerifiedCodeSystemResult(result)).toBe(true);
      buildCodeSystemResultIssues({ system, code, display: 'History of Immunization Narrative' }, result, 'Observation.code.coding', 0, true);
      expect(result).toEqual(before);
      expect(isVerifiedCodeSystemResult(result)).toBe(true);
    });
    it('preserves a separate code-invalid finding even when prose lists the display', () => {
      const result = { valid: false, reason: 'code-unknown', message: originalChoices };
      expect(buildCodeSystemResultIssues({ system, code, display: 'History of Immunization note' }, result, 'Observation.code.coding', 0, true))
        .toContainEqual(expect.objectContaining({ code: 'terminology-code-invalid' }));
    });
    it('keeps an unavailable source incomplete without inventing a display error', () => {
      const result = { valid: true, reason: 'no-server', message: originalChoices };
      expect(buildCodeSystemResultIssues({ system, code, display: 'Wrong' }, result, 'Observation.code.coding', 0, true))
        .toEqual([expect.objectContaining({ code: 'terminology-codesystem-unverified', details: expect.objectContaining({ validationComplete: false }) })]);
      expect(isVerifiedCodeSystemResult(result)).toBe(false);
    });
  });
});

describe("terminology-display-severity", () => {
  describe('buildCodeSystemResultIssues display severity preservation', () => {
    const coding = {
      system: 'http://www.nlm.nih.gov/research/umls/rxnorm',
      code: '197361',
      display: 'Amlodipine 5 MG Oral Tablet',
    };

    it('preserves severity information for informational TX display notices instead of promoting to error', () => {
      const issues = buildCodeSystemResultIssues(
        { ...coding, display: 'Amlodipin 5 mg Tablette' },
        {
          valid: true,
          display: 'amlodipine 5 MG Oral Tablet',
          issues: [{
            severity: 'information',
            code: 'invalid-display',
            message: 'NO_VALID_DISPLAY_FOUND_NONE_FOR_LANG_OK',
          }],
        },
        'Medication.code.coding',
        0,
        true,
      );

      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'terminology-display-mismatch',
        severity: 'information',
        path: 'Medication.code.coding[0].display',
      });
    });

    it('preserves warning and error severities and prefers higher severity when multiple display issues exist', () => {
      const warningIssues = buildCodeSystemResultIssues(
        coding,
        {
          valid: true,
          issues: [
            { severity: 'information', code: 'invalid-display', message: 'Info display notice' },
            { severity: 'warning', code: 'invalid-display', message: 'Warning display notice' },
          ],
        },
        'Medication.code.coding',
        0,
        true,
      );
      expect(warningIssues).toHaveLength(1);
      expect(warningIssues[0]).toMatchObject({
        code: 'terminology-display-mismatch',
        severity: 'warning',
        message: 'Warning display notice',
      });

      const errorIssues = buildCodeSystemResultIssues(
        coding,
        {
          valid: false,
          reason: 'display-mismatch',
          issues: [
            { severity: 'information', code: 'invalid-display', message: 'Info display notice' },
            { severity: 'error', code: 'invalid-display', message: 'Wrong Display Name' },
          ],
        },
        'Medication.code.coding',
        0,
        true,
      );
      expect(errorIssues).toHaveLength(1);
      expect(errorIssues[0]).toMatchObject({
        code: 'terminology-display-mismatch',
        severity: 'error',
        message: 'Wrong Display Name',
      });
    });

    it('deduplicates repeated choices in Valid displays messages', () => {
      const issues = buildCodeSystemResultIssues(
        { system: 'http://snomed.info/sct', code: '394814009', display: 'General practice' },
        {
          valid: false,
          reason: 'display-mismatch',
          issues: [{
            severity: 'error',
            code: 'invalid-display',
            message: "Invalid display 'General practice' for 'http://snomed.info/sct#394814009'. Valid displays: 'General practice (specialty)' (en), 'General practice (specialty) (qualifier value)' (en), 'General practice (specialty)' (en)",
          }],
        },
        'Appointment.specialty[0].coding',
        0,
        true,
      );

      expect(issues).toHaveLength(1);
      expect(issues[0]?.message).toBe(
        "Invalid display 'General practice' for 'http://snomed.info/sct#394814009'. Valid displays: 'General practice (specialty)' (en), 'General practice (specialty) (qualifier value)' (en)",
      );
    });
  });
});

describe("terminology-element-plan-cache", () => {
  function structureDefinition(elements: unknown[]): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url: 'https://example.test/StructureDefinition/Observation',
      name: 'Observation',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Observation',
      snapshot: { element: elements as ElementDefinition[] },
    };
  }

  describe('TerminologyElementPlanCache', () => {
    it('selects bound, coded, and UCUM-bearing elements while ignoring unusable entries', () => {
      const cache = new TerminologyElementPlanCache();
      const structureDef = structureDefinition([
        { path: 'Observation.status', binding: { strength: 'required' } },
        { path: 'Observation.code', type: [{ code: 'CodeableConcept' }] },
        { path: 'Observation.method', type: [{ code: 'Coding' }] },
        { path: 'Observation.valueQuantity', type: [{ code: 'Quantity' }] },
        { path: 'Observation.note', type: [{ code: 'Annotation' }] },
        { type: [{ code: 'Coding' }] },
        null,
      ]);

      expect(cache.get(structureDef).map(element => element.path)).toEqual([
        'Observation.status',
        'Observation.code',
        'Observation.method',
        'Observation.valueQuantity',
      ]);
    });

    it('plans coded children expanded from content references and reuses the plan', () => {
      const cache = new TerminologyElementPlanCache();
      const structureDef = structureDefinition([
        { id: 'Observation.component', path: 'Observation.component' },
        {
          id: 'Observation.component.code',
          path: 'Observation.component.code',
          type: [{ code: 'CodeableConcept' }],
        },
        {
          id: 'Observation.related',
          path: 'Observation.related',
          contentReference: '#Observation.component',
        },
      ]);

      const first = cache.get(structureDef);

      expect(first.map(element => element.path)).toEqual([
        'Observation.component.code',
        'Observation.related.code',
      ]);
      expect(cache.get(structureDef)).toBe(first);
    });
  });
});

describe("terminology-hl7-namespace-rules", () => {
  const lookupFor = (directories: string[]) => new ValueSetValidator(undefined, undefined, directories).getDefinitionLookup();

  describe('isHl7CoreNamespaceUrl', () => {
    it('covers URLs only the core specification can define', () => {
      expect(isHl7CoreNamespaceUrl('http://hl7.org/fhir/security-source-type')).toBe(true);
      expect(isHl7CoreNamespaceUrl('http://hl7.org/fhir/v3/ParticipationMode')).toBe(true);
      expect(isHl7CoreNamespaceUrl('http://hl7.org/fhir/CodeSystem/unknown')).toBe(true);
    });

    it('leaves IG canonicals, identifier namespaces and version-specific URLs out', () => {
      expect(isHl7CoreNamespaceUrl('http://hl7.org/fhir/us/core/CodeSystem/careplan-category')).toBe(false);
      expect(isHl7CoreNamespaceUrl('http://hl7.org/fhir/sid/icd-10')).toBe(false);
      expect(isHl7CoreNamespaceUrl('http://hl7.org/fhir/5.0/StructureDefinition/extension-x')).toBe(false);
      expect(isHl7CoreNamespaceUrl('http://hl7.org/fhir/w5')).toBe(false);
      expect(isHl7CoreNamespaceUrl('http://loinc.org')).toBe(false);
      // Retired between HL7 Terminology releases that older IGs still pin.
      expect(isHl7CoreNamespaceUrl('http://terminology.hl7.org/CodeSystem/v2-0360/2.7')).toBe(false);
    });
  });

  describe('undefined HL7 core-namespace code systems', () => {
    let root = '';
    let lookup: ReturnType<typeof lookupFor>;
    beforeAll(async () => {
      root = await mkdtemp(path.join(tmpdir(), 'core-namespace-'));
      for (const [name, version, canonical, system] of [
        ['hl7.fhir.r4.core', '4.0.1', 'http://hl7.org/fhir', 'http://hl7.org/fhir/administrative-gender'],
        ['hl7.terminology.r4', '99.0.0', 'http://terminology.hl7.org', 'http://terminology.hl7.org/CodeSystem/security-source-type'],
      ]) {
        const directory = path.join(root, `${name}#${version}`, 'package');
        await mkdir(directory, { recursive: true });
        const filename = `CodeSystem-${system.split('/').pop()}.json`;
        await writeFile(path.join(directory, 'package.json'), JSON.stringify({ name, version, canonical, fhirVersions: ['4.0.1'] }));
        await writeFile(path.join(directory, '.index.json'), JSON.stringify({ files: [{ filename, resourceType: 'CodeSystem', url: system }] }));
        await writeFile(path.join(directory, filename), JSON.stringify({ resourceType: 'CodeSystem', url: system, content: 'not-present' }));
      }
      lookup = lookupFor([root]);
    });
    afterAll(async () => { await rm(root, { recursive: true, force: true }); });
    const check = (system: string, code = 'x') => validateCodeSystemReference(
      { system, code },
      'AuditEvent.source.type',
      0,
      true,
      'not-found',
      'R4',
      undefined, undefined, undefined, lookup,
    );

    it('rejects a retired core URL no HL7 package defines', async () => {
      expect(await check('http://hl7.org/fhir/security-source-type', '4')).toEqual([
        expect.objectContaining({
          severity: 'error',
          code: 'terminology-codesystem-undefined',
          message: "No definition could be found for URL value 'http://hl7.org/fhir/security-source-type'",
          path: 'AuditEvent.source.type[0].system',
        }),
        expect.objectContaining({ severity: 'warning', code: 'terminology-codesystem-unresolvable' }),
      ]);
    });

    it('accepts core and HL7 Terminology code systems that exist', async () => {
      expect(await check('http://hl7.org/fhir/administrative-gender', 'male')).toEqual([]);
      expect(await check('http://terminology.hl7.org/CodeSystem/security-source-type', '4')).toEqual([]);
    });

    it('does not judge IG code systems whose package may simply not be installed', async () => {
      expect(await check('http://hl7.org/fhir/us/example-ig/CodeSystem/not-installed')).toEqual([]);
    });
  });

  describe('undefined HL7 Terminology code systems', () => {
    let root = '';
    let lookup: ReturnType<typeof lookupFor>;
    const defined = 'http://terminology.hl7.org/CodeSystem/records-test-defined';

    beforeAll(async () => {
      root = await mkdtemp(path.join(tmpdir(), 'tho-undefined-'));
      const packageDir = path.join(root, 'hl7.terminology.r4#99.0.0', 'package');
      await mkdir(packageDir, { recursive: true });
      await writeFile(path.join(packageDir, 'package.json'), JSON.stringify({
        name: 'hl7.terminology.r4', version: '99.0.0', canonical: 'http://terminology.hl7.org',
      }));
      const igDir = path.join(root, 'hl7.fhir.us.records-test#1.0.0', 'package');
      await mkdir(igDir, { recursive: true });
      await writeFile(path.join(igDir, 'package.json'), JSON.stringify({
        name: 'hl7.fhir.us.records-test', version: '1.0.0', canonical: 'http://hl7.org/fhir/us/records-test',
      }));
      await writeFile(path.join(igDir, '.index.json'), JSON.stringify({ files: [] }));
      // MedMorph publishes its usage-context code systems only among its examples.
      const exampleDir = path.join(igDir, 'example');
      await mkdir(exampleDir, { recursive: true });
      await writeFile(path.join(exampleDir, '.index.json'), JSON.stringify({ files: [{
        filename: 'CodeSystem-example-only.json', resourceType: 'CodeSystem', url: 'http://hl7.org/fhir/us/records-test/CodeSystem/example-only',
      }] }));
      // R5's version-algorithm, shipped for R4 use by the extensions pack, and
      // a code system only an R5 core package defines.
      for (const [name, url] of [
        ['hl7.fhir.uv.extensions.r4#5.3.0', 'http://hl7.org/fhir/records-test-version-algorithm'],
        ['hl7.fhir.r5.core#99.0.0', 'http://hl7.org/fhir/records-test-version-algorithm'],
        ['hl7.fhir.r5.core#99.0.0', 'http://hl7.org/fhir/records-test-r5-only'],
      ] as const) {
        const dir = path.join(root, name, 'package');
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: name.split('#')[0], version: name.split('#')[1] }));
        const filename = `CodeSystem-${url.split('/').pop()}.json`;
        const indexPath = path.join(dir, '.index.json');
        const index = await readFile(indexPath, 'utf8').then(text => JSON.parse(text) as { files: unknown[] }, () => ({ files: [] }));
        index.files.push({ filename, resourceType: 'CodeSystem', url, version: '5.0.0' });
        await writeFile(indexPath, JSON.stringify(index));
        await writeFile(path.join(dir, filename), JSON.stringify({
          resourceType: 'CodeSystem', url, version: '5.0.0', content: 'complete', concept: [{ code: 'x' }],
        }));
      }
      await writeFile(path.join(packageDir, '.index.json'), JSON.stringify({
        files: [{ filename: 'CodeSystem-records-test-defined.json', resourceType: 'CodeSystem', url: defined }],
      }));
      await writeFile(path.join(packageDir, 'CodeSystem-records-test-defined.json'), JSON.stringify({
        resourceType: 'CodeSystem', url: defined, content: 'complete', concept: [{ code: 'x' }],
      }));
      lookup = lookupFor([root]);
      clearPackageCanonicalIndex();
    });

    afterAll(async () => {
      clearPackageCanonicalIndex();
      await rm(root, { recursive: true, force: true });
    });

    const check = (system: string) => validateCodeSystemReference(
      { system, code: 'x' }, 'Practitioner.qualification[0].code.coding', 1, true, 'not-found', 'R4',
      undefined, undefined, undefined, lookup,
    );

    it('rejects a URL no installed release defines', async () => {
      for (const system of [
        'http://terminology.hl7.org/CodeSystem/records-test-never-defined',
        `${defined}%7C2.7`,
        'http://hl7.org/fhir/us/records-test/CodeSystem/misspelt-CSS',
      ]) {
        expect((await check(system)).map(issue => [issue.code, issue.severity])).toEqual([
          ['terminology-codesystem-undefined', 'error'],
          ['terminology-codesystem-unresolvable', 'warning'],
        ]);
      }
    });

    it('accepts a URL some installed release defines, among its examples too', async () => {
      expect(await check(defined)).toEqual([]);
      expect((await check('http://hl7.org/fhir/us/records-test/CodeSystem/example-only')).map(issue => issue.code))
        .not.toContain('terminology-codesystem-undefined');
    });

    it('accepts a core code system a package for this release carries, whatever version it names', async () => {
      expect(await check('http://hl7.org/fhir/records-test-version-algorithm')).toEqual([]);
      expect((await check('http://hl7.org/fhir/records-test-r5-only')).map(issue => issue.code))
        .toContain('terminology-codesystem-undefined');
    });

    it('keeps indexed R4 cross-version core CodeSystem declarations visible when a sibling package is opaque', async () => {
      const store = await mkdtemp(path.join(tmpdir(), 'xver-opaque-'));
      try {
        const xverDir = path.join(store, 'hl7.fhir.uv.xver-r5.r4#0.1.0', 'package');
        await mkdir(xverDir, { recursive: true });
        const xverUrl = 'http://hl7.org/fhir/research-study-party-role';
        await writeFile(path.join(xverDir, 'package.json'), JSON.stringify({ name: 'hl7.fhir.uv.xver-r5.r4', version: '0.1.0' }));
        await writeFile(path.join(xverDir, '.index.json'), JSON.stringify({
          files: [{ filename: 'CodeSystem-research-study-party-role.json', resourceType: 'CodeSystem', url: xverUrl, version: '5.0.0' }],
        }));
        await writeFile(path.join(xverDir, 'CodeSystem-research-study-party-role.json'), JSON.stringify({
          resourceType: 'CodeSystem', url: xverUrl, version: '5.0.0', content: 'complete', concept: [{ code: 'sponsor' }],
        }));

        // Exceed MAX_UNINDEXED_FILES (4000) without .index.json so this sibling is marked opaque.
        const opaqueDir = path.join(store, 'hl7.terminology.r4#5.0.0', 'package');
        await mkdir(opaqueDir, { recursive: true });
        for (let i = 0; i < 4001; i += 200) {
          await Promise.all(Array.from({ length: Math.min(200, 4001 - i) }, (_, k) =>
            writeFile(path.join(opaqueDir, `e${i + k}.json`), '{}')));
        }

        clearPackageCanonicalIndex();
        const issues = await validateCodeSystemReference(
          { system: xverUrl, code: 'sponsor' }, 'ResearchStudy.extension[0].valueCodeableConcept.coding', 1, true,
          'not-found', 'R4', undefined, undefined, undefined, lookupFor([store]),
        );
        expect(issues).toEqual([]);
      } finally {
        clearPackageCanonicalIndex();
        await rm(store, { recursive: true, force: true });
      }
    });

    it('judges only the CodeSystem space of an installed HL7 package', async () => {
      expect(await inInstalledHl7CodeSystemSpace('http://terminology.hl7.org/CodeSystem/x', [root])).toBe(true);
      expect(await inInstalledHl7CodeSystemSpace('http://terminology.hl7.org/codesystem/consentscope', [root])).toBe(true);
      expect(await inInstalledHl7CodeSystemSpace('http://hl7.org/fhir/us/records-test/CodeSystem/x', [root])).toBe(true);
      // An IG that is not installed may simply define it.
      expect(await inInstalledHl7CodeSystemSpace('http://hl7.org/fhir/us/other-ig/CodeSystem/x', [root])).toBe(false);
      expect(await inInstalledHl7CodeSystemSpace('http://terminology.hl7.org/CodeSystem/x', [path.join(root, 'absent')]))
        .toBe(false);
      expect(await check('http://hl7.org/fhir/us/other-ig/CodeSystem/x')).toEqual([]);
    });
  });
});

describe("terminology-identifier-evidence", () => {
  describe('Identifier syntax and terminology authority stay separate', () => {
    it.each([
      ['http://snomed.info/sct', '100014', 'snomed-component-kind'],
      ['http://snomed.info/sct', '100545', 'snomed-partition'],
      ['http://fhir.de/CodeSystem/ifa/pzn', '27580898', 'pzn-check-digit'],
    ])('reports a local defect in %s#%s when the exact edition is unavailable', async (system, code, reason) => {
      const port = createTerminologyValidationPortMock();
      port.validateCodeInCodeSystem.mockResolvedValue({ valid: false, reason: 'system-unresolvable' });
      const resource = { resourceType: 'Observation', code: { coding: [{ system, code, version: 'unavailable-edition' }] } };
      const issues = await new TerminologyExecutor(port).validate({
        resource, getValueAtPath: () => resource.code,
        structureDef: { type: 'Observation', snapshot: { element: [
          { path: 'Observation.code', type: [{ code: 'CodeableConcept' }] },
        ] } },
      });
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'terminology-code-invalid', severity: 'error',
        path: 'Observation.code.coding[0].code', details: expect.objectContaining({ reason }),
      }));
      expect(port.validateCodeInCodeSystem).toHaveBeenCalledWith(code, system, undefined, 'R4', 'unavailable-edition');
    });

    it.each([
      ['http://snomed.info/sct', '100005'],
      ['http://snomed.info/sct', '11000001160'],
      ['http://fhir.de/CodeSystem/ifa/pzn', '27580899'],
      ['http://fhir.de/CodeSystem/ifa/pzn', '03752864'],
    ])('retains missing-membership evidence for checksum-valid %s#%s', async (system, code) => {
      const port = createTerminologyValidationPortMock();
      port.validateCodeInCodeSystem.mockResolvedValue({ valid: false, reason: 'system-unresolvable' });
      const resource = { resourceType: 'Observation', code: { coding: [{ system, code, version: 'unavailable-edition' }] } };
      const issues = await new TerminologyExecutor(port).validate({
        resource, getValueAtPath: () => resource.code,
        structureDef: { type: 'Observation', snapshot: { element: [
          { path: 'Observation.code', type: [{ code: 'CodeableConcept' }] },
        ] } },
      });
      expect(issues.some(issue => issue.code === 'terminology-code-invalid')).toBe(false);
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'terminology-codesystem-unresolvable',
        details: expect.objectContaining({ codeSystemVersion: 'unavailable-edition' }),
      }));
    });
  });
});

describe("terminology-invalid-slice", () => {
  describe('terminology under contradictory slice definitions', () => {
    it('keeps the broken binding unverified and checks a valid sibling', async () => {
      const port = createTerminologyValidationPortMock();
      const binding = (name: string) => ({ strength: 'required' as const, valueSet: `https://example.test/${name}` });
      const structureDef: StructureDefinition = {
        resourceType: 'StructureDefinition', url: 'https://example.test/observation', name: 'ObservationProfile',
        status: 'active', kind: 'resource', abstract: false, type: 'Observation',
        snapshot: { element: [
          { id: 'Observation', path: 'Observation' },
          { id: 'Observation.code.coding', path: 'Observation.code.coding', type: [{ code: 'Coding' }],
            slicing: { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'open' } },
          ...['broken', 'valid'].map(name => ({
            id: `Observation.code.coding:${name}`, path: 'Observation.code.coding', sliceName: name,
            min: name === 'broken' ? 3 : 1, max: '1', type: [{ code: 'Coding' }],
            patternCoding: { system: `https://example.test/${name}` }, binding: binding(name),
          })),
        ] },
      };
      const issues = await new TerminologyExecutor(port).validate({
        resource: { resourceType: 'Observation', code: { coding: [
          { system: 'https://example.test/broken', code: 'control' },
          { system: 'https://example.test/valid', code: 'control' },
        ] } }, structureDef, getValueAtPath,
      });
      expect(issues).toContainEqual(expect.objectContaining({ code: 'terminology-binding-unverified',
        details: expect.objectContaining({ reason: 'inconsistent-slice-cardinality', checkOutcome: 'unverified' }) }));
      expect(port.validateBinding).toHaveBeenCalledTimes(1);
      expect(port.validateBinding).toHaveBeenCalledWith(expect.anything(), binding('valid'),
        'Observation.code.coding[1]', expect.anything());
    });
  });
});

describe("terminology-issue-policy", () => {
  describe('terminology issue policy', () => {
    it('creates deterministic IDs for repeated external coding findings', async () => {
      const valuesetValidator = {
        validateCodeInCodeSystem: vi.fn(),
      };
      const coding = { code: 'yes' };

      const first = await validateExternalCodeSystems(
        coding,
        'Questionnaire.item[0].answerOption[0].valueCoding',
        valuesetValidator,
        'R4',
      );
      const second = await validateExternalCodeSystems(
        coding,
        'Questionnaire.item[0].answerOption[0].valueCoding',
        valuesetValidator,
        'R4',
      );

      expect(first.map((issue) => issue.id)).toEqual(second.map((issue) => issue.id));
      expect(first[0]).toMatchObject({
        resourceType: 'Questionnaire',
        validationMethod: 'terminology-validation',
      });
    });

    it('does not add a generic not-found warning to a precise canonical error', async () => {
      const coding = {
        system: 'http://hl7.org/fhir/observation-category',
        code: 'vital-signs',
      };

      const syntaxIssues = await validateCodeSystemReference(
        coding,
        'Observation.category.coding',
        0,
        true,
        'syntax',
        'R4',
      );
      const notFoundIssues = await validateCodeSystemReference(
        coding,
        'Observation.category.coding',
        0,
        true,
        'not-found',
        'R4',
      );

      expect(syntaxIssues.map((issue) => issue.code)).toEqual(['terminology-code-system-canonical-mismatch']);
      expect(notFoundIssues).toEqual([]);
    });

    it('walks cyclic resources safely and keeps LOINC findings deterministic', () => {
      const resource: Record<string, unknown> = {
        resourceType: 'Observation',
        code: {
          coding: [
            {
              system: 'http://loinc.org',
              code: '8716-3',
              display: 'Wrong label',
            },
          ],
        },
      };
      resource.self = resource;

      const first = validateKnownLoincDisplays(resource);
      const second = validateKnownLoincDisplays(resource);

      expect(first).toHaveLength(1);
      expect(first[0]?.id).toBe(second[0]?.id);
      expect(first[0]?.path).toBe('Observation.code.coding[0].display');
    });

    it('normalizes harmless LOINC display differences consistently', () => {
      const issues = validateKnownLoincDisplays({
        resourceType: 'Observation',
        code: {
          coding: [
            {
              system: 'http://loinc.org',
              code: '8716-3',
              display: '  VITAL   signs NOTE ',
            },
          ],
        },
      });

      expect(issues).toEqual([]);
    });

    it('accepts the authoritative LOINC display for the patient summary document', () => {
      const issues = validateKnownLoincDisplays({
        resourceType: 'Composition',
        type: {
          coding: [
            {
              system: 'http://loinc.org',
              code: '60591-5',
              display: 'Patient summary Document',
            },
          ],
        },
      });

      expect(issues).toEqual([]);
    });

    it('handles malformed UCUM definitions and emits distinct stable array paths', () => {
      expect(
        validateUcumAtPath(
          { resourceType: 'Observation', valueQuantity: { code: 'invalid-unit' } },
          { type: {} },
          'Observation.value[x]',
        ),
      ).toEqual([]);

      const resource = {
        resourceType: 'Observation',
        referenceRange: [
          { low: { system: 'http://unitsofmeasure.org', code: 'invalid-unit' } },
          { low: { system: 'http://unitsofmeasure.org', code: 'invalid-unit' } },
        ],
      };
      const definition = { type: [{ code: 'SimpleQuantity' }] };
      const first = validateUcumAtPath(resource, definition, 'Observation.referenceRange.low');
      const second = validateUcumAtPath(resource, definition, 'Observation.referenceRange.low');

      expect(first.map((issue) => issue.id)).toEqual(second.map((issue) => issue.id));
      expect(new Set(first.map((issue) => issue.id)).size).toBe(2);
    });
  });
});

describe("terminology-known-display-compatibility", () => {
  describe('remote display validation and known historical designations', () => {
    it('still reports a SNOMED display rejected by authoritative terminology validation', () => {
      expect(buildCodeSystemResultIssues({
        system: 'http://snomed.info/sct', code: '322236009', display: 'Unrelated medicine',
      }, {
        valid: false, reason: 'display-mismatch', display: 'Acetaminophen 500 mg oral tablet',
        issues: [{ code: 'invalid-display', severity: 'error', message: 'Wrong display' }],
      }, 'Medication.code.coding', 0, true)).toContainEqual(expect.objectContaining({
        code: 'terminology-display-mismatch',
      }));
    });

    const result = { valid: false, reason: 'display-mismatch' as const,
      display: 'Hospital discharge procedure note',
      issues: [{ code: 'invalid-display', severity: 'error' as const, message: 'Wrong display' }],
    };
    const coding = { system: 'http://loinc.org', code: '10185-7', display: 'Hospital discharge procedures Narrative' };

    it('preserves the resolved source rejection for an unversioned historical designation', () => {
      expect(buildCodeSystemResultIssues(coding, result, 'Composition.section.code.coding', 0, true)).toContainEqual(expect.objectContaining({
        code: 'terminology-display-mismatch', severity: 'error',
      }));
    });

    it('preserves the rejection when the coding explicitly pins the newer edition', () => {
      expect(buildCodeSystemResultIssues({ ...coding, version: '2.82' }, result,
        'Composition.section.code.coding', 0, true)).toContainEqual(expect.objectContaining({
        code: 'terminology-display-mismatch',
      }));
    });

    it('preserves a clinically different display', () => {
      expect(buildCodeSystemResultIssues({ ...coding, display: 'Hospital admission diagnoses' }, result,
        'Composition.section.code.coding', 0, true)).toContainEqual(expect.objectContaining({
        code: 'terminology-display-mismatch',
      }));
    });
  });
});

describe("terminology-local-codesystem", () => {
  const valueSetCache = new ValueSetCache();

  describe('TerminologyExecutor local CodeSystem validation', () => {
    beforeEach(() => {
      valueSetCache.clear();
      valueSetCache.setCodeSystem('http://terminology.hl7.org/CodeSystem/benefit-type', {
        resourceType: 'CodeSystem',
        url: 'http://terminology.hl7.org/CodeSystem/benefit-type',
        content: 'complete',
        concept: [
          { code: 'copay', display: 'Copayment per service' },
          { code: 'deductible', display: 'Deductible' },
        ],
      });
    });

    it('validates CodeableConcept codings from local CodeSystems with concrete array paths', async () => {
      const resource = {
        resourceType: 'CoverageEligibilityResponse',
        insurance: [{
          item: [{
            benefit: [
              {
                type: {
                  coding: [{
                    system: 'http://terminology.hl7.org/CodeSystem/benefit-type',
                    code: 'copay',
                    display: 'Copay',
                  }],
                },
              },
              {
                type: {
                  coding: [{
                    system: 'http://terminology.hl7.org/CodeSystem/benefit-type',
                    code: 'coinsurance',
                    display: 'Coinsurance',
                  }],
                },
              },
            ],
          }],
        }],
      };
      const structureDef = {
        url: 'http://hl7.org/fhir/StructureDefinition/CoverageEligibilityResponse',
        type: 'CoverageEligibilityResponse',
        snapshot: {
          element: [{
            id: 'CoverageEligibilityResponse.insurance.item.benefit.type',
            path: 'CoverageEligibilityResponse.insurance.item.benefit.type',
            type: [{ code: 'CodeableConcept' }],
          }],
        },
      } as StructureDefinition;

      const issues = await new TerminologyExecutor(undefined, valueSetCache).validate({
        resource,
        structureDef,
        getValueAtPath,
        fhirVersion: 'R4',
      });

      expect(issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          code: 'terminology-display-mismatch',
          severity: 'error',
          path: 'CoverageEligibilityResponse.insurance[0].item[0].benefit[0].type.coding[0].display',
        }),
        expect.objectContaining({
          code: 'terminology-code-invalid',
          path: 'CoverageEligibilityResponse.insurance[0].item[0].benefit[1].type.coding[0].code',
        }),
      ]));
    });
  });
});

describe("terminology-local-coding-version", () => {
  describe('deep local Coding validation', () => {
    it('forwards Coding.version below complex datatype boundaries', async () => {
      const validateCodeInLocalCodeSystemOnly = vi.fn().mockResolvedValue(null);
      const version = 'http://snomed.info/sct/999000041000000102/version/20250701';
      const resource = {
        resourceType: 'Practitioner',
        identifier: [{
          type: {
            coding: [{
              system: 'http://snomed.info/sct',
              version,
              code: '35901911000001104',
            }],
          },
          value: 'example',
        }],
      };

      await expect(validateDeepLocalCodings(
        resource,
        [],
        { validateCodeInLocalCodeSystemOnly },
        'R4',
      )).resolves.toEqual([expect.objectContaining({
        code: 'terminology-codesystem-unverified',
        severity: 'information',
        details: expect.objectContaining({ validationComplete: false, validationStatus: 'incomplete' }),
      })]);

      expect(validateCodeInLocalCodeSystemOnly).toHaveBeenCalledWith(
        '35901911000001104',
        'http://snomed.info/sct',
        undefined,
        'R4',
        version,
      );
    });
  });
});

describe("terminology-nested-slice-scope", () => {
  // eCR's us-ph-patient expands US Core race and ethnicity inline, each with an
  // ombCategory bound to its own value set.
  const RACE = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-race';
  const ETHNICITY = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-ethnicity';
  const byUrl = { discriminator: [{ type: 'value' as const, path: 'url' }], rules: 'open' as const };
  const extensionSlice = (name: string, url: string) => [
    { id: `Patient.extension:${name}`, path: 'Patient.extension', sliceName: name },
    { id: `Patient.extension:${name}.extension`, path: 'Patient.extension.extension', slicing: byUrl },
    { id: `Patient.extension:${name}.extension:ombCategory`, path: 'Patient.extension.extension', sliceName: 'ombCategory' },
    { id: `Patient.extension:${name}.extension:ombCategory.url`, path: 'Patient.extension.extension.url', fixedUri: 'ombCategory' },
    { id: `Patient.extension:${name}.extension:ombCategory.value[x]`, path: 'Patient.extension.extension.value[x]' },
    {
      id: `Patient.extension:${name}.extension:ombCategory.value[x]:valueCoding`,
      path: 'Patient.extension.extension.value[x]',
      sliceName: 'valueCoding',
      type: [{ code: 'Coding' }],
    },
    { id: `Patient.extension:${name}.extension:text`, path: 'Patient.extension.extension', sliceName: 'text' },
    { id: `Patient.extension:${name}.extension:text.url`, path: 'Patient.extension.extension.url', fixedUri: 'text' },
    { id: `Patient.extension:${name}.url`, path: 'Patient.extension.url', fixedUri: url },
  ];
  const profile = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/us/ecr/StructureDefinition/us-ph-patient',
    type: 'Patient',
    snapshot: {
      element: [
        { id: 'Patient', path: 'Patient' },
        { id: 'Patient.extension', path: 'Patient.extension', slicing: byUrl },
        ...extensionSlice('race', RACE),
        ...extensionSlice('ethnicity', ETHNICITY),
      ],
    },
  } as unknown as StructureDefinition;
  const white = { system: 'urn:oid:2.16.840.1.113883.6.238', code: '2106-3', display: 'White' };
  const notHispanic = { system: 'urn:oid:2.16.840.1.113883.6.238', code: '2186-5' };
  const patient = {
    resourceType: 'Patient',
    extension: [
      { url: RACE, extension: [{ url: 'ombCategory', valueCoding: white }, { url: 'text', valueString: 'White' }] },
      { url: ETHNICITY, extension: [{ url: 'ombCategory', valueCoding: notHispanic }] },
    ],
  };
  const select = (id: string) => selectSliceScopedValues(
    patient, profile.snapshot!.element.find(element => element.id === id)!, profile, getValueAtPath, new TerminologySlicePlanCache(),
  );

  describe('slices nested in slices', () => {
    it('ranges over the instances inside the enclosing slice only', () => {
      expect(select('Patient.extension:ethnicity.extension:ombCategory.value[x]')).toMatchObject({
        values: [notHispanic],
        paths: ['Patient.extension[1].extension[0].valueCoding'],
      });
    });

    it('takes a type slice on a choice at its JSON key, not the text beside it', () => {
      expect(select('Patient.extension:race.extension:ombCategory.value[x]:valueCoding')).toMatchObject({
        values: [white],
        paths: ['Patient.extension[0].extension[0].valueCoding'],
      });
    });
  });
});

describe("terminology-sibling-slice-specificity", () => {
  const CODED_STRING_EXT = 'http://hl7.org/fhir/StructureDefinition/iso21090-codedString';
  const ANLAGE8_SYSTEM = 'http://fhir.de/CodeSystem/deuev/anlage-8-laenderkennzeichen';

  function buildVsdmCountrySliceProfile(): {
    structureDef: StructureDefinition;
    countryCodeValue: ElementDefinition;
    anlage8Value: ElementDefinition;
  } {
    const countryCodeValue: ElementDefinition = {
      id: 'Patient.address:StrassenAdresse.country.extension:countryCode.value[x]',
      path: 'Patient.address.country.extension.value[x]',
      binding: { strength: 'required', valueSet: 'https://gematik.de/fhir/vsdm2/ValueSet/VSDMISO3166VS' },
    };
    const anlage8Value: ElementDefinition = {
      id: 'Patient.address:StrassenAdresse.country.extension:anlage8.value[x]',
      path: 'Patient.address.country.extension.value[x]',
      binding: { strength: 'required', valueSet: 'https://fhir.kbv.de/ValueSet/KBV_VS_Base_Deuev_Anlage_8' },
    };
    const structureDef = {
      resourceType: 'StructureDefinition',
      type: 'Patient',
      url: 'https://gematik.de/fhir/vsdm2/StructureDefinition/VSDMPatient',
      snapshot: {
        element: [
          {
            id: 'Patient.address:StrassenAdresse',
            path: 'Patient.address',
            sliceName: 'StrassenAdresse',
          },
          {
            id: 'Patient.address:StrassenAdresse.type',
            path: 'Patient.address.type',
            fixedCode: 'both',
          },
          {
            id: 'Patient.address:StrassenAdresse.country.extension:countryCode',
            path: 'Patient.address.country.extension',
            sliceName: 'countryCode',
            min: 1,
          },
          {
            id: 'Patient.address:StrassenAdresse.country.extension:countryCode.url',
            path: 'Patient.address.country.extension.url',
            fixedUri: CODED_STRING_EXT,
          },
          countryCodeValue,
          {
            id: 'Patient.address:StrassenAdresse.country.extension:anlage8',
            path: 'Patient.address.country.extension',
            sliceName: 'anlage8',
            min: 0,
          },
          {
            id: 'Patient.address:StrassenAdresse.country.extension:anlage8.url',
            path: 'Patient.address.country.extension.url',
            fixedUri: CODED_STRING_EXT,
          },
          anlage8Value,
          {
            id: 'Patient.address:StrassenAdresse.country.extension:anlage8.value[x].system',
            path: 'Patient.address.country.extension.value[x].system',
            fixedUri: ANLAGE8_SYSTEM,
          },
        ],
      },
    } as StructureDefinition;
    return { structureDef, countryCodeValue, anlage8Value };
  }

  describe('terminology sibling slice specificity', () => {
    it('excludes extension instances matching a more-specific sibling slice sharing the same URL', () => {
      const { structureDef, countryCodeValue, anlage8Value } = buildVsdmCountrySliceProfile();
      const planCache = new TerminologySlicePlanCache();
      const isoExtension = { url: CODED_STRING_EXT, valueCoding: { system: 'urn:iso:std:iso:3166', code: 'DE' } };
      const anlage8Extension = { url: CODED_STRING_EXT, valueCoding: { system: ANLAGE8_SYSTEM, code: 'D' } };
      const patient = {
        resourceType: 'Patient',
        address: [{
          type: 'both',
          _country: { extension: [isoExtension, anlage8Extension] },
        }],
      };
      const getValueAtPath = (_res: unknown, _path: string) => undefined;

      const isoSelected = selectSliceScopedValues(patient, countryCodeValue, structureDef, getValueAtPath, planCache);
      expect(isoSelected?.values).toEqual([{ system: 'urn:iso:std:iso:3166', code: 'DE' }]);

      const anlage8Selected = selectSliceScopedValues(patient, anlage8Value, structureDef, getValueAtPath, planCache);
      expect(anlage8Selected?.values).toEqual([{ system: ANLAGE8_SYSTEM, code: 'D' }]);
    });
  });
});

describe("terminology-slice-plan-cache", () => {
  describe('TerminologySlicePlanCache', () => {
    it('invalidates cached plans when snapshot elements are added in place', () => {
      const slice: ElementDefinition = {
        id: 'Observation.category:first',
        path: 'Observation.category',
        sliceName: 'first',
      };
      const elements = [slice];
      const structureDef = {
        resourceType: 'StructureDefinition',
        snapshot: { element: elements },
      } as StructureDefinition;
      const cache = new TerminologySlicePlanCache();

      expect(cache.getSiblingSlicePatterns(structureDef, slice)).toEqual([]);
      elements.push({
        id: 'Observation.category:second',
        path: 'Observation.category',
        sliceName: 'second',
        patternCodeableConcept: { text: 'second' },
      } as ElementDefinition);

      expect(cache.getSiblingSlicePatterns(structureDef, slice)).toHaveLength(1);
    });

    it('does not sort by value set the slices that fix the discriminator value', () => {
      const base = 'Observation.code.coding';
      const slice = (name: string, system: string, valueSet: string): ElementDefinition[] => [
        { id: `${base}:${name}`, path: base, sliceName: name, binding: { strength: 'required', valueSet } },
        { id: `${base}:${name}.system`, path: `${base}.system`, fixedUri: system } as ElementDefinition,
      ];
      const [loinc, ...loincChildren] = slice('loinc', 'http://loinc.org', 'https://example.test/ValueSet/loinc-tests');
      const structureDef = {
        resourceType: 'StructureDefinition',
        snapshot: { element: [
          { id: base, path: base, slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'closed' } },
          loinc, ...loincChildren,
          ...slice('snomedCT', 'http://snomed.info/sct', 'https://example.test/ValueSet/snomed-tests'),
        ] },
      } as StructureDefinition;

      expect(new TerminologySlicePlanCache().isValueSetDiscriminatedSliceRoot(loinc, structureDef)).toBe(false);
    });

    it('sorts by value set the slices told apart by their bindings alone', () => {
      const base = 'Condition.category';
      const usCore: ElementDefinition = { id: `${base}:us-core`, path: base, sliceName: 'us-core',
        binding: { strength: 'required', valueSet: 'http://hl7.org/fhir/us/core/ValueSet/us-core-problem-or-health-concern' } };
      const structureDef = {
        resourceType: 'StructureDefinition',
        snapshot: { element: [
          { id: base, path: base, slicing: { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'open' } },
          usCore,
          { id: `${base}:screening-assessment`, path: base, sliceName: 'screening-assessment',
            binding: { strength: 'required', valueSet: 'http://hl7.org/fhir/us/core/ValueSet/us-core-screening-assessment-condition-category' } },
        ] },
      } as StructureDefinition;

      expect(new TerminologySlicePlanCache().isValueSetDiscriminatedSliceRoot(usCore, structureDef)).toBe(true);
    });
  });
});
