import { DEFAULT_ENGINE_VALIDATION_SETTINGS_R4 as DEFAULT_VALIDATION_SETTINGS_R4 } from '@records-fhir/validation-types';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fromOperationOutcome, toOperationOutcome } from '../../core/operation-outcome-converter';
import { mapToHl7IssueType } from '../../core/operation-outcome-issue-mapping.js';
import { withPackageCatalogPreparation } from '../../core/package-catalog-preparation.js';
import { prepareFileProfileDefinition } from '../../core/prepared-profile-definitions.js';
import type { StructureDefinitionLoader } from '../../core/structure-definition-loader.js';
import type { ElementDefinition, StructureDefinition } from '../../core/structure-definition-types.js';
import { createValidatorCoreRuntime } from '../../core/validator-engine-components';
import { resolveRecordsValidatorConfig } from '../../core/validator-engine-config';
import { RecordsValidator } from '../../core/validator-engine';
import { clearCanonicalPinCaches } from '../../package/canonical-pin-context';
import { setProfileSource } from '../../persistence';
import { ComplexTypeValidator } from '../complex-type-validator';
import { deepProfileValidator, ElementRulesValidator, REGEX_EXTENSION_URL, validateElementStringMaxLength, validateElementStringRegex, validateSliceElementStringConstraints } from '../deep-profile-validator.js';
import { validateIdPrimitiveFormat, validateOidPrimitiveIssues, validatePrimitiveStringFormat, withMarkdownValidationPolicy } from '../primitive-string-format-validator';
import { createProfileBindingSelector, prepareProfileBindingSlicingBases, withProfileBindingPreparation } from '../profile-binding-selection.js';
import { validateSearchParameter } from '../search-parameter-validator';
import * as sliceInfoExtractor from '../slice-info-extractor.js';
import { validateSdDifferentialElementOrder } from '../structure-definition-element-path-rules';
import { validateSdSlicingDiscriminators, validateSdTargetProfileResolution, validateSdTypeProfileCompatibility } from '../structure-definition-type-rules.js';
import { StructureDefinitionValidator } from '../structure-definition-validator.js';
import { TypeValidator } from '../type-validator';
import { ValueSetValidator } from '../valueset-validator';

describe("complex-type-profile-bindings", () => {
  const system = 'https://example.test/CodeSystem/identifier';
  const baseValueSet = 'https://example.test/ValueSet/base';
  const profileValueSet = 'https://example.test/ValueSet/profile';
  const profileUrl = 'https://example.test/StructureDefinition/Identifiers';
  const roots: string[] = [];
  const identifierElement: ElementDefinition = { id: 'Patient.identifier', path: 'Patient.identifier',
    min: 0, max: '*', type: [{ code: 'Identifier' }] };
  const binding = { strength: 'required' as const, valueSet: `${profileValueSet}|2.3.0` };

  afterEach(async () => {
    setProfileSource({}); clearCanonicalPinCaches();
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  async function fixture(options: { sliced?: boolean; noBinding?: boolean; missing?: boolean; closed?: boolean;
    fhirVersion?: 'R4' | 'R5'; children?: ElementDefinition[]; resourceType?: 'Patient' | 'Questionnaire' } = {}) {
    const root = await mkdtemp(path.join(tmpdir(), 'records-effective-bindings-')); roots.push(root);
    const store = path.join(root, 'packages'); const bundled = path.join(root, 'bundled');
    const folder = path.join(store, 'test.identifier#7.0.0', 'package');
    await mkdir(folder, { recursive: true }); await mkdir(bundled);
    const fhirVersion = options.fhirVersion ?? 'R4'; const release = fhirVersion === 'R4' ? '4.0.1' : '5.0.0';
    const children: ElementDefinition[] = options.children ?? (options.sliced ? [
      { ...identifierElement, slicing: { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'open' } },
      { ...identifierElement, id: 'Patient.identifier:visit', sliceName: 'visit', patternIdentifier: { system: 'https://example.test/visit' } },
      { id: 'Patient.identifier:visit.type', path: 'Patient.identifier.type', min: 0, max: '1', type: [{ code: 'CodeableConcept' }], binding },
    ] : [identifierElement, { id: 'Patient.identifier.type', path: 'Patient.identifier.type', min: 0, max: '1',
      type: [{ code: 'CodeableConcept' }], ...(options.noBinding ? {} : { binding }) }]);
    const sd = (type: string, elements: ElementDefinition[], url = `http://hl7.org/fhir/StructureDefinition/${type}`,
      version = release): StructureDefinition => ({ resourceType: 'StructureDefinition', id: type, url, version,
        name: type, status: 'active', kind: type === 'Patient' || type === 'Questionnaire' ? 'resource' : 'complex-type', abstract: false, type,
        fhirVersion: release, snapshot: { element: [{ id: type, path: type, min: 0, max: '*' }, ...elements] } });
    const profile = sd(options.resourceType ?? 'Patient', children, profileUrl, '7.0.0');
    const resources = [profile,
      sd('Identifier', [
        { id: 'Identifier.type', path: 'Identifier.type', min: 0, max: '1', type: [{ code: 'CodeableConcept' }],
          binding: { strength: 'extensible', valueSet: `${baseValueSet}|1.0.0` } },
        { id: 'Identifier.system', path: 'Identifier.system', min: 0, max: '1', type: [{ code: 'uri' }] },
        { id: 'Identifier.value', path: 'Identifier.value', min: 0, max: '1', type: [{ code: 'string' }] },
      ]),
      sd('CodeableConcept', [{ id: 'CodeableConcept.coding', path: 'CodeableConcept.coding', min: 0, max: '*', type: [{ code: 'Coding' }] }]),
      sd('Coding', [
        { id: 'Coding.system', path: 'Coding.system', min: 0, max: '1', type: [{ code: 'uri' }] },
        { id: 'Coding.code', path: 'Coding.code', min: 0, max: '1', type: [{ code: 'code' }] },
      ]),
      sd('UsageContext', [
        { id: 'UsageContext.code', path: 'UsageContext.code', min: 1, max: '1', type: [{ code: 'Coding' }] },
        { id: 'UsageContext.value[x]', path: 'UsageContext.value[x]', min: 1, max: '1', type: [{ code: 'CodeableConcept' }, { code: 'Quantity' }],
          binding: { strength: 'extensible', valueSet: `${baseValueSet}|1.0.0` } },
      ]),
      sd('Quantity', [{ id: 'Quantity.value', path: 'Quantity.value', type: [{ code: 'decimal' }] }]),
      { resourceType: 'ValueSet', id: 'base', url: baseValueSet, version: '1.0.0', status: 'active',
        compose: { include: [{ system, concept: [{ code: 'a' }] }] } },
      ...(!options.missing ? [{ resourceType: 'ValueSet', id: 'profile', url: profileValueSet, version: '2.3.0', status: 'active',
        compose: { include: [{ system, concept: [{ code: 'b' }] }] } }] : []),
      { resourceType: 'CodeSystem', id: 'identifier', url: system, version: '1.0.0', status: 'active', content: 'complete',
        caseSensitive: true, concept: [{ code: 'a' }, { code: 'b' }] },
    ];
    const coreFolder = path.join(store, `hl7.fhir.${fhirVersion.toLowerCase()}.core#${release}`, 'package');
    await mkdir(coreFolder, { recursive: true });
    for (const [directory, name, version, installed] of [
      [folder, 'test.identifier', '7.0.0', resources.filter(resource => !resource.url.startsWith('http://hl7.org/fhir/StructureDefinition/'))],
      [coreFolder, `hl7.fhir.${fhirVersion.toLowerCase()}.core`, release, resources.filter(resource => resource.url.startsWith('http://hl7.org/fhir/StructureDefinition/'))],
    ] as const) {
      await writeFile(path.join(directory, 'package.json'), JSON.stringify({ name, version, fhirVersions: [release] }));
      await Promise.all(installed.map(resource => writeFile(path.join(directory, `${resource.resourceType}-${resource.id}.json`), JSON.stringify(resource))));
      await writeFile(path.join(directory, '.index.json'), JSON.stringify({ 'index-version': 2,
        files: installed.map(resource => ({ filename: `${resource.resourceType}-${resource.id}.json`, resourceType: resource.resourceType,
          url: resource.url, version: resource.version })) }));
    }
    const runtime = createValidatorCoreRuntime(resolveRecordsValidatorConfig({ packageCachePath: store, bundledProfilesPath: bundled,
      autoDownload: false, prewarmProfileSource: false, terminologyPackageDirectories: options.closed ? [] : [store] }));
    await runtime.components.sdLoader.waitForInitialization();
    expect(await runtime.components.sdLoader.loadProfile('http://hl7.org/fhir/StructureDefinition/Identifier', fhirVersion)).toMatchObject({ type: 'Identifier', version: release });
    runtime.components.valuesetValidator.setResolutionConfig({ strategy: 'local-only', reportUnverifiedBindings: true, strictUnverifiedRequiredBindings: true });
    const validator = new ComplexTypeValidator(runtime.components.sdLoader, runtime.components.typeValidator, runtime.components.valuesetValidator);
    const validate = async (items: ReturnType<typeof identifier>[]) => {
      const resource = { resourceType: 'Patient', identifier: items };
      return validator.validateComplexTypeSubElements(items, identifierElement, 'Patient.identifier', profileUrl,
        profile, fhirVersion, resource);
    };
    return { validate, validator, store, bundled, profile, runtime };
  }
  function identifier(code: string, selected = true) {
    return { system: selected ? 'https://example.test/visit' : 'https://example.test/other', value: 'test',
      type: { coding: [{ system, code }] } };
  }
  function complete(issues: Awaited<ReturnType<ComplexTypeValidator['validateComplexTypeSubElements']>>) {
    return !issues.some(issue => issue.details?.validationComplete === false || issue.code.includes('unverified'));
  }

  describe('effective datatype bindings use the selected profile and occurrence', () => {
    it.each(['R4', 'R5'] as const)('replaces the base binding with the profile binding in %s', async fhirVersion => {
      const { validate } = await fixture({ fhirVersion });
      expect(await validate([identifier('b')])).toEqual([]);
      const invalid = await validate([identifier('a')]);
      expect(invalid).toEqual(expect.arrayContaining([expect.objectContaining({ severity: 'error', path: 'Patient.identifier[0].type',
        message: expect.stringContaining(`${profileValueSet}|2.3.0`) })]));
      expect(complete(invalid)).toBe(true);
      expect(invalid.every(issue => !issue.message.includes(baseValueSet))).toBe(true);
    });
    it('retains the base binding when the profile does not replace it', async () => {
      const { validate } = await fixture({ noBinding: true });
      expect(await validate([identifier('a')])).toEqual([]);
      expect(await validate([identifier('b')])).toEqual(expect.arrayContaining([expect.objectContaining({ severity: 'warning',
        message: expect.stringContaining(baseValueSet) })]));
    });
    it.each([{}, { sliced: true }])('reports missing effective terminology as Unknown (%j)', async options => {
      const { validate } = await fixture({ ...options, missing: true });
      const issues = await validate([identifier('b')]);
      expect(complete(issues)).toBe(false);
      expect(issues.some(issue => issue.message.includes(`${profileValueSet}|2.3.0`))).toBe(true);
      expect(issues.every(issue => issue.severity !== 'error')).toBe(true);
      expect(issues.every(issue => !issue.message.includes(baseValueSet))).toBe(true);
    });
    it.each([false, true])('isolates a sliced override from open siblings and cached reverse order (%s)', async reverse => {
      const { validate } = await fixture({ sliced: true });
      const items = [identifier('b'), identifier('b', false)]; if (reverse) items.reverse();
      const issues = await validate(items);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({ severity: 'warning', path: `Patient.identifier[${reverse ? 0 : 1}].type` });
      expect(issues[0].message).toContain(baseValueSet);
      const reversed = await validate([...items].reverse());
      expect(reversed).toHaveLength(1);
      expect(reversed[0].path).toBe(`Patient.identifier[${reverse ? 1 : 0}].type`);
      const invalid = await validate([identifier('a')]);
      expect(invalid).toEqual(expect.arrayContaining([expect.objectContaining({ severity: 'error', path: 'Patient.identifier[0].type',
        message: expect.stringContaining(`${profileValueSet}|2.3.0`) })]));
      expect(complete(invalid)).toBe(true);
    });
    it('does not import a colon-labelled child into the unsliced definition cache', async () => {
      const { validate } = await fixture({ children: [identifierElement,
        { id: 'Patient.identifier:unresolved.type', path: 'Patient.identifier.type', type: [{ code: 'CodeableConcept' }], binding }] });
      const issues = await validate([identifier('b', false)]);
      expect(complete(issues)).toBe(false);
      expect(issues.every(issue => !issue.message.includes(baseValueSet))).toBe(true);
    });
    it('keeps explicit empty terminology stores closed despite a global answering store', async () => {
      const scoped = await fixture({ closed: true }); const global = await fixture();
      setProfileSource({ packageDirectories: [global.store] });
      const issues = await scoped.validate([identifier('b')]);
      expect(complete(issues)).toBe(false);
      expect(issues.some(issue => issue.message.includes(profileValueSet))).toBe(true);
      expect(issues.every(issue => issue.severity !== 'error')).toBe(true);
    });
    it.each(['unknown', 'overlap', 'duplicate'] as const)('does not select a binding from %s slice identity', async kind => {
      const sliced = { ...identifierElement, slicing: { discriminator: [{ type: 'pattern' as const, path: '$this' }], rules: 'open' as const } };
      const visit = { ...identifierElement, id: 'Patient.identifier:visit', sliceName: 'visit', patternIdentifier: { system: 'https://example.test/visit' } };
      const leaf = { id: 'Patient.identifier:visit.type', path: 'Patient.identifier.type', min: 0, max: '1', type: [{ code: 'CodeableConcept' }], binding };
      const children = kind === 'duplicate' ? [sliced, visit, leaf, { ...leaf, binding: { ...binding, valueSet: baseValueSet } }]
        : [sliced, visit, leaf, { ...identifierElement, id: 'Patient.identifier:other', sliceName: 'other',
          ...(kind === 'overlap' ? { patternIdentifier: { system: 'https://example.test/visit' } } : {}) },
          { ...leaf, id: 'Patient.identifier:other.type', binding: { ...binding, valueSet: baseValueSet } }];
      const { validate } = await fixture({ children });
      const issues = await validate([identifier('b')]);
      expect(complete(issues)).toBe(false);
      expect(issues).toEqual(expect.arrayContaining([expect.objectContaining({ details: expect.objectContaining({ reason: 'binding-slice-membership-unverified' }) })]));
      expect(issues.every(issue => issue.severity !== 'error' && issue.severity !== 'warning')).toBe(true);
    });
    it('uses a reslice own discriminator and inherits the parent binding only outside that reslice', async () => {
      const children: ElementDefinition[] = [
        { ...identifierElement, slicing: { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'open' } },
        { ...identifierElement, id: 'Patient.identifier:visit', sliceName: 'visit', patternIdentifier: { system: 'https://example.test/visit' },
          slicing: { discriminator: [{ type: 'pattern', path: 'value' }], rules: 'open' } },
        { id: 'Patient.identifier:visit.type', path: 'Patient.identifier.type', type: [{ code: 'CodeableConcept' }],
          binding: { strength: 'required', valueSet: `${baseValueSet}|1.0.0` } },
        { ...identifierElement, id: 'Patient.identifier:visit/special', sliceName: 'visit/special' },
        { id: 'Patient.identifier:visit/special.value', path: 'Patient.identifier.value', patternString: 'test' },
        { id: 'Patient.identifier:visit/special.type', path: 'Patient.identifier.type', type: [{ code: 'CodeableConcept' }], binding },
      ];
      const { validate } = await fixture({ children });
      expect(await validate([identifier('b')])).toEqual([]);
      expect(await validate([{ ...identifier('a'), value: 'ordinary' }])).toEqual([]);
      const negative = await validate([identifier('a')]);
      expect(negative).toEqual(expect.arrayContaining([expect.objectContaining({ severity: 'error', message: expect.stringContaining(profileValueSet) })]));
      expect(await validate([identifier('a', false)])).toEqual([]);
    });
    it('keeps failed package pinning incomplete instead of testing the unpinned fallback', async () => {
      const { validate, runtime } = await fixture();
      vi.spyOn(runtime.components.valuesetValidator, 'pinBindingToProfile').mockRejectedValue(new Error('controlled test failure'));
      const issues = await validate([identifier('b')]);
      expect(complete(issues)).toBe(false);
      expect(issues.every(issue => issue.severity !== 'error')).toBe(true);
    });
    it.each(['positive', 'negative', 'unknown'] as const)('publishes real effective bindings through Single and Multi (%s)', async kind => {
      const { store, bundled } = await fixture({ sliced: true, missing: kind === 'unknown' });
      const validator = new RecordsValidator({ packageCachePath: store, bundledProfilesPath: bundled, autoDownload: false,
        prewarmProfileSource: false, terminologyPackageDirectories: [store], enableCaching: false });
      await validator.waitForInitialization();
      await validator.configureTerminologyResolution({ strategy: 'local-only', reportUnverifiedBindings: true, strictUnverifiedRequiredBindings: true });
      const resource = { resourceType: 'Patient', identifier: [identifier(kind === 'negative' ? 'a' : 'b')] };
      const single = await validator.validate(resource, `${profileUrl}|7.0.0`, 'R4');
      const multi = await validator.validateAspects(resource, { profileUrl: `${profileUrl}|7.0.0`, fhirVersion: 'R4', aspects: ['structural', 'terminology'], settings: { ...DEFAULT_VALIDATION_SETTINGS_R4, terminologyResolution: { strategy: 'local-only', reportUnverifiedBindings: true, strictUnverifiedRequiredBindings: true } } });
      for (const issues of [single, multi.aspects.flatMap(aspect => aspect.issues)]) {
        const findings = issues.filter(issue => issue.code.startsWith('terminology-binding-'));
        if (kind === 'positive') expect(findings).toEqual([]);
        else if (kind === 'negative') {
          expect(findings.filter(issue => issue.severity === 'error')).toHaveLength(1);
          expect(findings[0].message).toContain(`${profileValueSet}|2.3.0`);
        } else {
          expect(complete(findings)).toBe(false);
          expect(findings.every(issue => issue.code === 'terminology-binding-unverified')).toBe(true);
        }
        expect(findings.every(issue => !issue.message.includes(baseValueSet))).toBe(true);
        if (kind === 'positive') continue;
        const roundTrip = fromOperationOutcome(toOperationOutcome(findings));
        expect(roundTrip.map(issue => ({ code: issue.code, severity: issue.severity, path: issue.path, message: issue.message })))
          .toEqual(findings.map(issue => ({ code: issue.code, severity: issue.severity, path: issue.path, message: issue.message })));
        if (kind === 'unknown') expect(roundTrip.some(issue => issue.details?.validationComplete === false
          && issue.details?.validationStatus === 'incomplete')).toBe(true);
        else expect(roundTrip.every(issue => issue.details?.validationComplete !== false)).toBe(true);
      }
    });

    it('selects separate bindings for repeated Coding children without leaking occurrence state', async () => {
      const children: ElementDefinition[] = [identifierElement,
        { id: 'Patient.identifier.type.coding', path: 'Patient.identifier.type.coding', type: [{ code: 'Coding' }],
          binding: { strength: 'extensible', valueSet: `${baseValueSet}|1.0.0` },
          slicing: { discriminator: [{ type: 'pattern', path: 'display' }], rules: 'open' } },
        { id: 'Patient.identifier.type.coding:chosen', path: 'Patient.identifier.type.coding', sliceName: 'chosen',
          type: [{ code: 'Coding' }], binding },
        { id: 'Patient.identifier.type.coding:chosen.display', path: 'Patient.identifier.type.coding.display', patternString: 'chosen' },
      ];
      const { validate } = await fixture({ children });
      const item = { ...identifier('a'), type: { coding: [{ system, code: 'b', display: 'chosen' }, { system, code: 'a', display: 'other' }] } };
      // One base member satisfies Identifier.type; each Coding has its own binding.
      // This membership-only CodeSystem supplies no display labels.
      for (const reverse of [false, true]) {
        const codings = reverse ? [...item.type.coding].reverse() : item.type.coding;
        const issues = await validate([{ ...item, type: { coding: codings } }]);
        expect(issues).toHaveLength(3);
        expect(issues.every(issue => issue.code === 'terminology-display-unverified'
          && issue.details?.validationComplete === false)).toBe(true);
        expect(issues.map(issue => [issue.details?.code, issue.path]).sort()).toEqual([
          ['a', `Patient.identifier[0].type.coding[${reverse ? 0 : 1}].display`],
          ['a', `Patient.identifier[0].type.coding[${reverse ? 0 : 1}].display`],
          ['b', `Patient.identifier[0].type.coding[${reverse ? 1 : 0}].display`],
        ]);
      }
      const invalid = await validate([{ ...item, type: { coding: [{ system, code: 'a', display: 'chosen' }] } }]);
      expect(invalid).toEqual(expect.arrayContaining([expect.objectContaining({ severity: 'error',
        path: 'Patient.identifier[0].type.coding[0]', message: expect.stringContaining(profileValueSet) })]));
    });
    it.each([false, true])('keeps an unknown inner slice incomplete only within its proved ancestor (%s)', async reverse => {
      const children: ElementDefinition[] = [
        { ...identifierElement, slicing: { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'open' } },
        { ...identifierElement, id: 'Patient.identifier:visit', sliceName: 'visit', patternIdentifier: { system: 'https://example.test/visit' } },
        { id: 'Patient.identifier:visit.type.coding', path: 'Patient.identifier.type.coding', type: [{ code: 'Coding' }],
          slicing: { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'open' } },
        { id: 'Patient.identifier:visit.type.coding:unresolved', path: 'Patient.identifier.type.coding', sliceName: 'unresolved', type: [{ code: 'Coding' }], binding },
      ];
      const { validate } = await fixture({ children, missing: true });
      expect(await validate([identifier('a', false)])).toEqual([]);
      const items = [identifier('a'), identifier('a', false)]; if (reverse) items.reverse();
      const issues = await validate(items);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({ path: `Patient.identifier[${reverse ? 1 : 0}].type.coding[0]`,
        details: { reason: 'binding-slice-membership-unverified', validationComplete: false } });
    });
    it('does not prove a ValueSet-only discriminator from an unavailable expansion', async () => {
      const children: ElementDefinition[] = [
        { ...identifierElement, slicing: { discriminator: [{ type: 'value', path: 'type' }], rules: 'open' } },
        { ...identifierElement, id: 'Patient.identifier:visit', sliceName: 'visit' },
        { id: 'Patient.identifier:visit.type', path: 'Patient.identifier.type', type: [{ code: 'CodeableConcept' }], binding },
      ];
      const { validate } = await fixture({ children, missing: true });
      const issues = await validate([identifier('b')]);
      expect(issues).toEqual(expect.arrayContaining([expect.objectContaining({ details: expect.objectContaining({
        reason: 'binding-slice-membership-unverified', validationComplete: false }) })]));
      expect(issues.every(issue => issue.severity !== 'warning' && issue.severity !== 'error')).toBe(true);
    });
    it('proves required ValueSet-only slice membership when a complete local expansion is available', async () => {
      const children: ElementDefinition[] = [
        { ...identifierElement, slicing: { discriminator: [{ type: 'value', path: 'type' }], rules: 'open' } },
        { ...identifierElement, id: 'Patient.identifier:visit', sliceName: 'visit' },
        { id: 'Patient.identifier:visit.type', path: 'Patient.identifier.type', type: [{ code: 'CodeableConcept' }], binding },
      ];
      const { validate } = await fixture({ children });
      // Member ('b') matches slice :visit via required ValueSet expansion -> complete and valid
      expect(await validate([identifier('b')])).toEqual([]);
      // Non-member ('a') proves nonmember of :visit -> falls back to base extensible binding -> complete and valid
      expect(await validate([identifier('a')])).toEqual([]);
      // Unknown code ('z') proves nonmember of :visit -> fails base extensible binding (warning, no unverified slice)
      const invalid = await validate([identifier('z')]);
      expect(complete(invalid)).toBe(true);
      expect(invalid.some(issue => issue.severity === 'warning' && issue.message.includes(baseValueSet))).toBe(true);
    });
    it('keeps required ValueSet-only slice incomplete when local expansion is incomplete', async () => {
      const unenumerableVs = 'https://example.test/ValueSet/unenumerable';
      const children: ElementDefinition[] = [
        { ...identifierElement, slicing: { discriminator: [{ type: 'value', path: 'type' }], rules: 'open' } },
        { ...identifierElement, id: 'Patient.identifier:visit', sliceName: 'visit' },
        { id: 'Patient.identifier:visit.type', path: 'Patient.identifier.type', type: [{ code: 'CodeableConcept' }],
          binding: { strength: 'required', valueSet: unenumerableVs } },
      ];
      const { validate, runtime } = await fixture({ children });
      runtime.components.valuesetValidator.registerExternalTerminologyResource({
        resourceType: 'ValueSet',
        url: unenumerableVs,
        status: 'active',
        compose: {
          include: [
            { system, concept: [{ code: 'b' }] },
            { system: 'https://example.test/CodeSystem/missing-external' },
          ],
        },
      });
      const issues = await validate([identifier('a')]);
      expect(issues).toEqual(expect.arrayContaining([expect.objectContaining({
        details: expect.objectContaining({ reason: 'binding-slice-membership-unverified', validationComplete: false }),
      })]));
      expect(issues.every(issue => issue.severity !== 'error')).toBe(true);
    });
    it('resolves $this child-constrained slices without false binding-slice-membership-unverified', async () => {
      const children: ElementDefinition[] = [
        { ...identifierElement, slicing: { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'open' } },
        { ...identifierElement, id: 'Patient.identifier:visit', sliceName: 'visit' },
        { id: 'Patient.identifier:visit.system', path: 'Patient.identifier.system', min: 1, max: '1', patternUri: 'https://example.test/visit' },
        { id: 'Patient.identifier:visit.value', path: 'Patient.identifier.value', min: 0, max: '1', patternString: 'optional-value' },
        { id: 'Patient.identifier:visit.type', path: 'Patient.identifier.type', min: 0, max: '1', type: [{ code: 'CodeableConcept' }], binding },
        { ...identifierElement, id: 'Patient.identifier:other', sliceName: 'other' },
        { id: 'Patient.identifier:other.system', path: 'Patient.identifier.system', min: 1, max: '1', patternUri: 'https://example.test/other' },
      ];
      const { validate } = await fixture({ children });
      // Matches :visit even when optional value is omitted; code 'b' satisfies required binding
      const valid = await validate([{ system: 'https://example.test/visit',
        type: { coding: [{ system, code: 'b' }] } } as ReturnType<typeof identifier>]);
      expect(valid).toEqual([]);
      // Matches :visit with invalid code 'a' -> enforces slice required binding (zero false negative)
      const invalid = await validate([{ system: 'https://example.test/visit',
        type: { coding: [{ system, code: 'a' }] } } as ReturnType<typeof identifier>]);
      expect(complete(invalid)).toBe(true);
      expect(invalid).toEqual(expect.arrayContaining([expect.objectContaining({
        severity: 'error', path: 'Patient.identifier[0].type', message: expect.stringContaining(profileValueSet),
      })]));
      // Nonmember (:other) does not trigger binding-slice-membership-unverified and keeps base binding
      const other = await validate([{ system: 'https://example.test/other',
        type: { coding: [{ system, code: 'a' }] } } as ReturnType<typeof identifier>]);
      expect(other).toEqual([]);
    });
    it('retains base binding when unresolved slices only inherit the exact same binding as the base', async () => {
      const inheritedBinding = { strength: 'extensible' as const, valueSet: `${baseValueSet}|1.0.0` };
      const children: ElementDefinition[] = [
        { ...identifierElement, slicing: { discriminator: [{ type: 'pattern', path: 'assigner' }], rules: 'open' } },
        { ...identifierElement, id: 'Patient.identifier:s1', sliceName: 's1' },
        { id: 'Patient.identifier:s1.type', path: 'Patient.identifier.type', type: [{ code: 'CodeableConcept' }], binding: inheritedBinding },
        { ...identifierElement, id: 'Patient.identifier:s2', sliceName: 's2' },
        { id: 'Patient.identifier:s2.type', path: 'Patient.identifier.type', type: [{ code: 'CodeableConcept' }], binding: inheritedBinding },
      ];
      const { validate } = await fixture({ children });
      expect(await validate([identifier('a')])).toEqual([]);
      const invalid = await validate([identifier('b')]);
      expect(complete(invalid)).toBe(true);
      expect(invalid).toEqual(expect.arrayContaining([expect.objectContaining({
        severity: 'warning', path: 'Patient.identifier[0].type', message: expect.stringContaining(baseValueSet),
      })]));
    });

    it.each(['R4', 'R5'] as const)('applies an effective coded choice binding only to its declared coded choice in %s', async fhirVersion => {
      const parent: ElementDefinition = { id: 'Questionnaire.useContext', path: 'Questionnaire.useContext', type: [{ code: 'UsageContext' }] };
      const { validator, profile } = await fixture({ fhirVersion, resourceType: 'Questionnaire', children: [parent,
        { id: 'Questionnaire.useContext.value[x]', path: 'Questionnaire.useContext.value[x]',
          type: [{ code: 'CodeableConcept' }, { code: 'Quantity' }], binding },
      ] });
      const validate = (value: object) => validator.validateComplexTypeSubElements(value, parent, 'Questionnaire.useContext[0]', profileUrl,
        profile, fhirVersion, { resourceType: 'Questionnaire', useContext: [value] });
      expect(await validate({ code: { code: 'focus' }, valueCodeableConcept: { coding: [{ system, code: 'b' }] } })).toEqual([]);
      expect(await validate({ code: { code: 'focus' }, valueQuantity: { value: 2 } })).toEqual([]);
      const invalid = await validate({ code: { code: 'focus' }, valueCodeableConcept: { coding: [{ system, code: 'a' }] } });
      expect(invalid).toEqual(expect.arrayContaining([expect.objectContaining({ severity: 'error',
        path: 'Questionnaire.useContext[0].valueCodeableConcept', message: expect.stringContaining(profileValueSet) })]));
    });

    it('keeps duplicate unsliced binding owners incomplete', async () => {
      const leaf: ElementDefinition = { id: 'Patient.identifier.type', path: 'Patient.identifier.type', type: [{ code: 'CodeableConcept' }], binding };
      const { validate } = await fixture({ children: [identifierElement, leaf, { ...leaf, binding: { ...binding, valueSet: baseValueSet } }] });
      const issues = await validate([identifier('b')]);
      expect(issues).toEqual(expect.arrayContaining([expect.objectContaining({ details: expect.objectContaining({
        reason: 'binding-slice-membership-unverified', validationComplete: false }) })]));
      expect(issues.every(issue => issue.severity !== 'warning' && issue.severity !== 'error')).toBe(true);
    });
    it('inherits the ValueSet when a profile tightens only binding strength', async () => {
      const { validate } = await fixture({ children: [identifierElement,
        { id: 'Patient.identifier.type', path: 'Patient.identifier.type', type: [{ code: 'CodeableConcept' }], binding: { strength: 'required' } }] });
      expect(await validate([identifier('a')])).toEqual([]);
      expect(await validate([identifier('b')])).toEqual(expect.arrayContaining([expect.objectContaining({ severity: 'error',
        message: expect.stringContaining(baseValueSet) })]));
    });
    it('keeps an unavailable exact ValueSet version Unknown despite another locally available version', async () => {
      const { validate } = await fixture({ children: [identifierElement,
        { id: 'Patient.identifier.type', path: 'Patient.identifier.type', type: [{ code: 'CodeableConcept' }],
          binding: { ...binding, valueSet: `${profileValueSet}|9.0.0` } }] });
      const issues = await validate([identifier('b')]);
      expect(complete(issues)).toBe(false);
      expect(issues.some(issue => issue.message.includes(`${profileValueSet}|9.0.0`))).toBe(true);
      expect(issues.every(issue => issue.severity !== 'error')).toBe(true);
    });
    it('keeps malformed choice type metadata from suppressing a valid coded choice binding', async () => {
      const parent: ElementDefinition = { id: 'Questionnaire.useContext', path: 'Questionnaire.useContext', type: [{ code: 'UsageContext' }] };
      const { validator, profile } = await fixture({ resourceType: 'Questionnaire', children: [parent,
        { id: 'Questionnaire.useContext.value[x]', path: 'Questionnaire.useContext.value[x]',
          type: [{} as never, { code: 'CodeableConcept' }], binding }] });
      const value = { code: { code: 'focus' }, valueCodeableConcept: { coding: [{ system, code: 'a' }] } };
      const issues = await validator.validateComplexTypeSubElements(value, parent, 'Questionnaire.useContext[0]', profileUrl, profile, 'R4');
      expect(issues).toEqual(expect.arrayContaining([expect.objectContaining({ severity: 'error',
        path: 'Questionnaire.useContext[0].valueCodeableConcept', message: expect.stringContaining(profileValueSet) })]));
    });
    it('carries higher slice ancestors through the public Structural Single and Multi callers', async () => {
      const children: ElementDefinition[] = [
        { ...identifierElement, slicing: { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'open' } },
        { ...identifierElement, id: 'Patient.identifier:visit', sliceName: 'visit', patternIdentifier: { system: 'https://example.test/visit' } },
        { id: 'Patient.identifier:visit.type', path: 'Patient.identifier.type', type: [{ code: 'CodeableConcept' }], binding },
        { id: 'Patient.identifier:visit.type.coding', path: 'Patient.identifier.type.coding', type: [{ code: 'Coding' }], binding },
      ];
      const { store, bundled } = await fixture({ children });
      const validator = new RecordsValidator({ packageCachePath: store, bundledProfilesPath: bundled, autoDownload: false,
        prewarmProfileSource: false, terminologyPackageDirectories: [store], enableCaching: false });
      await validator.waitForInitialization();
      const settings = { ...DEFAULT_VALIDATION_SETTINGS_R4, terminologyResolution: { strategy: 'local-only' as const,
        reportUnverifiedBindings: true, strictUnverifiedRequiredBindings: true } };
      for (const items of [[identifier('b'), identifier('a', false)], [identifier('a', false), identifier('b')]]) {
        const resource = { resourceType: 'Patient', identifier: items };
        const single = await validator.validate(resource, `${profileUrl}|7.0.0`, 'R4', settings);
        const multi = await validator.validateAspects(resource, { profileUrl: `${profileUrl}|7.0.0`, fhirVersion: 'R4',
          aspects: ['structural', 'terminology'], settings });
        for (const issues of [single, multi.aspects.flatMap(aspect => aspect.issues)]) {
          expect(issues.filter(issue => issue.code.startsWith('terminology-binding-'))).toEqual([]);
          expect(complete(issues)).toBe(true);
        }
      }
    });

  });
});

describe("complex-type-validator-period", () => {
  describe('ComplexTypeValidator Period per-1', () => {
    const sdLoader = {
      loadProfile: vi.fn().mockResolvedValue(null),
    } as any;

    it('compares dateTime periods by instant so DST offsets do not look backwards', async () => {
      const validator = new ComplexTypeValidator(sdLoader);

      const issues = await validator.validateComplexTypeSubElements(
        {
          start: '2022-11-06T01:52:06-04:00',
          end: '2022-11-06T01:07:06-05:00',
        },
        {
          id: 'Encounter.period',
          path: 'Encounter.period',
          type: [{ code: 'Period' }],
        },
        'Encounter.period',
        'http://hl7.org/fhir/StructureDefinition/Encounter',
      );

      expect(issues.some(issue => issue.code === 'business-invalid-period-end')).toBe(false);
    });

    it('reuses effective datatype elements across repeated indexed parent paths', async () => {
      const codeableConceptSd = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/CodeableConcept',
        name: 'CodeableConcept',
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        type: 'CodeableConcept',
        snapshot: {
          element: [
            { path: 'CodeableConcept' },
            { path: 'CodeableConcept.coding', min: 0, max: '*', type: [{ code: 'Coding' }] },
            { path: 'CodeableConcept.text', min: 0, max: '1', type: [{ code: 'string' }] },
          ],
        },
      };
      const localLoader = {
        loadProfile: vi.fn().mockImplementation(async (url: string) =>
          url.endsWith('/CodeableConcept') ? codeableConceptSd : null
        ),
      };
      let parentPathReads = 0;
      const parentStructureDef = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/Claim',
        name: 'Claim',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Claim',
        snapshot: {
          element: Array.from({ length: 100 }, (_, index) => ({
            get path() {
              parentPathReads += 1;
              return `Claim.item.productOrService.extension${index}`;
            },
            min: 0,
            max: '1',
            type: [{ code: 'Extension' }],
          })),
        },
      };
      const validator = new ComplexTypeValidator(localLoader as any);
      const elementDef = {
        id: 'Claim.item.productOrService',
        path: 'Claim.item.productOrService',
        type: [{ code: 'CodeableConcept' }],
      };

      await validator.validateComplexTypeSubElements(
        { text: 'one' },
        elementDef,
        'Claim.item[0].productOrService',
        'http://hl7.org/fhir/StructureDefinition/Claim',
        parentStructureDef as any,
      );
      const readsAfterFirstPath = parentPathReads;

      await validator.validateComplexTypeSubElements(
        { text: 'two' },
        elementDef,
        'Claim.item[1].productOrService',
        'http://hl7.org/fhir/StructureDefinition/Claim',
        parentStructureDef as any,
      );

      expect(readsAfterFirstPath).toBeGreaterThan(0);
      expect(parentPathReads).toBe(readsAfterFirstPath);
    });

    it('does not reuse effective elements across distinct profile revisions with the same canonical', async () => {
      const localLoader = {
        loadProfile: vi.fn().mockResolvedValue({
          resourceType: 'StructureDefinition',
          url: 'http://hl7.org/fhir/StructureDefinition/CodeableConcept',
          name: 'CodeableConcept',
          status: 'active',
          kind: 'complex-type',
          abstract: false,
          type: 'CodeableConcept',
          snapshot: {
            element: [
              { path: 'CodeableConcept' },
              { path: 'CodeableConcept.text', min: 0, max: '1', type: [{ code: 'string' }] },
            ],
          },
        }),
      };
      const validator = new ComplexTypeValidator(localLoader as any);
      const elementDef = {
        id: 'Claim.productOrService',
        path: 'Claim.productOrService',
        type: [{ code: 'CodeableConcept' }],
      };
      const profile = (min: number) => ({
        resourceType: 'StructureDefinition',
        url: 'http://example.test/StructureDefinition/Claim',
        version: '1.0.0',
        name: 'Claim',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Claim',
        snapshot: {
          element: [
            {
              path: 'Claim.productOrService.text',
              min,
              max: '1',
              type: [{ code: 'string' }],
            },
          ],
        },
      });

      const initialIssues = await validator.validateComplexTypeSubElements(
        {},
        elementDef,
        'Claim.productOrService',
        'http://example.test/StructureDefinition/Claim',
        profile(0) as any,
      );
      const revisedIssues = await validator.validateComplexTypeSubElements(
        {},
        elementDef,
        'Claim.productOrService',
        'http://example.test/StructureDefinition/Claim',
        profile(1) as any,
      );

      expect(initialIssues).toHaveLength(0);
      expect(revisedIssues.some(issue => issue.code === 'structural-required-element-missing')).toBe(true);
    });

    it('retries a datatype definition that was temporarily unavailable', async () => {
      const codeableConceptSd = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/CodeableConcept',
        name: 'CodeableConcept',
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        type: 'CodeableConcept',
        snapshot: {
          element: [
            { path: 'CodeableConcept' },
            { path: 'CodeableConcept.text', min: 1, max: '1', type: [{ code: 'string' }] },
          ],
        },
      };
      const localLoader = {
        loadProfile: vi.fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValue(codeableConceptSd),
      };
      const validator = new ComplexTypeValidator(localLoader as any);
      const elementDef = {
        path: 'Claim.productOrService',
        type: [{ code: 'CodeableConcept' }],
      };

      // Consumes the transient null; the failed load must not be negative-cached.
      await validator.validateComplexTypeSubElements(
        {}, elementDef, 'Claim.productOrService', 'http://example.test/Claim',
      );
      const retryIssues = await validator.validateComplexTypeSubElements(
        {}, elementDef, 'Claim.productOrService', 'http://example.test/Claim',
      );

      expect(retryIssues.some(issue => issue.code === 'structural-required-element-missing')).toBe(true);
      expect(localLoader.loadProfile.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    it('treats an empty repeating child as missing when its minimum is positive', async () => {
      const localLoader = {
        loadProfile: vi.fn().mockResolvedValue({
          resourceType: 'StructureDefinition',
          url: 'http://hl7.org/fhir/StructureDefinition/CodeableConcept',
          name: 'CodeableConcept',
          status: 'active',
          kind: 'complex-type',
          abstract: false,
          type: 'CodeableConcept',
          snapshot: {
            element: [
              { path: 'CodeableConcept' },
              { path: 'CodeableConcept.coding', min: 1, max: '*', type: [{ code: 'Coding' }] },
            ],
          },
        }),
      };
      const validator = new ComplexTypeValidator(localLoader as any);

      const issues = await validator.validateComplexTypeSubElements(
        { coding: [] },
        { path: 'Claim.productOrService', type: [{ code: 'CodeableConcept' }] },
        'Claim.productOrService',
        'http://example.test/Claim',
      );

      expect(issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          code: 'structural-required-element-missing',
          path: 'Claim.productOrService.coding',
        }),
      ]));
    });

    it('preserves the requested FHIR version for nested primitive bindings', async () => {
      const backboneElementSd = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/BackboneElement',
        name: 'BackboneElement',
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        type: 'BackboneElement',
        snapshot: {
          element: [
            { path: 'BackboneElement' },
            {
              path: 'BackboneElement.type',
              min: 1,
              max: '1',
              type: [{ code: 'code' }],
              binding: {
                strength: 'required',
                valueSet: 'http://hl7.org/fhir/ValueSet/device-nametype',
              },
            },
          ],
        },
      };
      const localLoader = {
        loadProfile: vi.fn().mockResolvedValue(backboneElementSd),
      };
      const validator = new ComplexTypeValidator(localLoader as any);
      const validateBinding = vi
        .spyOn((validator as any).valueSetValidator, 'validateBinding')
        .mockResolvedValue([]);

      await validator.validateComplexTypeSubElements(
        { type: 'model-name' },
        {
          id: 'Device.deviceName',
          path: 'Device.deviceName',
          type: [{ code: 'BackboneElement' }],
        },
        'Device.deviceName[0]',
        'http://hl7.org/fhir/StructureDefinition/Device',
        undefined,
        'R4',
      );

      expect(validateBinding).toHaveBeenCalledWith(
        'model-name',
        expect.objectContaining({
          strength: 'required',
          valueSet: 'http://hl7.org/fhir/ValueSet/device-nametype',
        }),
        'Device.deviceName[0].type',
        expect.objectContaining({ fhirVersion: 'R4' }),
      );
    });

    it('still reports truly backwards dateTime periods', async () => {
      const validator = new ComplexTypeValidator(sdLoader);

      const issues = await validator.validateComplexTypeSubElements(
        {
          start: '2022-11-06T01:52:06-05:00',
          end: '2022-11-06T01:07:06-05:00',
        },
        {
          id: 'Encounter.period',
          path: 'Encounter.period',
          type: [{ code: 'Period' }],
        },
        'Encounter.period',
        'http://hl7.org/fhir/StructureDefinition/Encounter',
      );

      expect(issues.some(issue => issue.code === 'business-invalid-period-end')).toBe(true);
    });

    it('does not report mixed date/dateTime periods when ordering is clearly valid', async () => {
      const validator = new ComplexTypeValidator(sdLoader);

      const issues = await validator.validateComplexTypeSubElements(
        {
          start: '2024-06-14',
          end: '2026-06-29T05:43:22.238Z',
        },
        {
          id: 'Encounter.period',
          path: 'Encounter.period',
          type: [{ code: 'Period' }],
        },
        'Encounter.period',
        'http://hl7.org/fhir/StructureDefinition/Encounter',
      );

      expect(issues.some(issue => issue.code === 'business-invalid-period-end')).toBe(false);
    });

    it('reports mixed date/dateTime periods when start is definitely after end', async () => {
      const validator = new ComplexTypeValidator(sdLoader);

      const issues = await validator.validateComplexTypeSubElements(
        {
          start: '2026-06-30',
          end: '2026-06-29T05:43:22.238Z',
        },
        {
          id: 'Encounter.period',
          path: 'Encounter.period',
          type: [{ code: 'Period' }],
        },
        'Encounter.period',
        'http://hl7.org/fhir/StructureDefinition/Encounter',
      );

      expect(issues.some(issue => issue.code === 'business-invalid-period-end')).toBe(true);
    });

    it('does not report mixed date/dateTime periods when their precision ranges overlap', async () => {
      const validator = new ComplexTypeValidator(sdLoader);

      const issues = await validator.validateComplexTypeSubElements(
        {
          start: '2026-06-29T23:00:00Z',
          end: '2026-06-29',
        },
        {
          id: 'Encounter.period',
          path: 'Encounter.period',
          type: [{ code: 'Period' }],
        },
        'Encounter.period',
        'http://hl7.org/fhir/StructureDefinition/Encounter',
      );

      expect(issues.some(issue => issue.code === 'business-invalid-period-end')).toBe(false);
    });

    it('reports per-1 when a lower-precision start range extends past a higher-precision end on the same day', async () => {
      const validator = new ComplexTypeValidator(sdLoader);

      const issues = await validator.validateComplexTypeSubElements(
        {
          start: '2023-06-21',
          end: '2023-06-21T06:20:00Z',
        },
        {
          id: 'Encounter.period',
          path: 'Encounter.period',
          type: [{ code: 'Period' }],
        },
        'Encounter.period',
        'http://hl7.org/fhir/StructureDefinition/Encounter',
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'business-invalid-period-end',
        severity: 'error',
        path: 'Encounter.period',
        details: expect.objectContaining({ constraintKey: 'per-1' }),
      }));
    });

    it('allows equal date-precision start and end values', async () => {
      const validator = new ComplexTypeValidator(sdLoader);

      const issues = await validator.validateComplexTypeSubElements(
        {
          start: '2023-06-21',
          end: '2023-06-21',
        },
        {
          id: 'Encounter.period',
          path: 'Encounter.period',
          type: [{ code: 'Period' }],
        },
        'Encounter.period',
        'http://hl7.org/fhir/StructureDefinition/Encounter',
      );

      expect(issues.some(issue => issue.code === 'business-invalid-period-end')).toBe(false);
    });
  });
});

describe("element-rules-validator", () => {
  describe('ElementRulesValidator', () => {
    const validator = new ElementRulesValidator();

    it('reports minValueDate violations', () => {
      const elementDef = {
        path: 'Patient.birthDate',
        minValueDate: '2020-01-01',
      } as ElementDefinition;

      const issues = validator.validate('2019-12-31', elementDef, 'Patient.birthDate');

      expect(issues).toHaveLength(1);
      expect(issues[0].code).toBe('profile-min-value-violation');
    });

    it('reports maxValueDuration violations for duration values', () => {
      const elementDef = {
        path: 'Observation.value[x]',
        maxValueDuration: { value: 5, system: 'http://unitsofmeasure.org', code: 'd' },
      } as ElementDefinition;

      const issues = validator.validate(
        { value: 7, system: 'http://unitsofmeasure.org', code: 'd' },
        elementDef,
        'Observation.valueDuration'
      );

      expect(issues).toHaveLength(1);
      expect(issues[0].code).toBe('profile-max-value-violation');
    });

    it('reports minValueDuration violations for temporal values relative to now', () => {
      const elementDef = {
        path: 'Patient.birthDate',
        minValueDuration: { value: 100, system: 'http://unitsofmeasure.org', code: 'a' },
      } as ElementDefinition;

      const issues = validator.validate('1850-01-01', elementDef, 'Patient.birthDate');

      expect(issues).toHaveLength(1);
      expect(issues[0].code).toBe('profile-min-value-duration-violation');
    });

    it('allows values on minValue and maxValue boundaries', () => {
      const elementDef = {
        path: 'Observation.value[x]',
        minValueQuantity: { value: 3, system: 'http://unitsofmeasure.org', code: 'mg' },
        maxValueQuantity: { value: 3, system: 'http://unitsofmeasure.org', code: 'mg' },
      } as ElementDefinition;

      const issues = validator.validate(
        { value: 3, system: 'http://unitsofmeasure.org', code: 'mg' },
        elementDef,
        'Observation.valueQuantity'
      );

      expect(issues).toHaveLength(0);
    });

    it('compares compatible UCUM mass quantities across units', () => {
      const elementDef = {
        path: 'Observation.value[x]',
        minValueQuantity: { value: 1, system: 'http://unitsofmeasure.org', code: 'kg' },
        maxValueQuantity: { value: 2, system: 'http://unitsofmeasure.org', code: 'kg' },
      } as ElementDefinition;

      const validIssues = validator.validate(
        { value: 1500, system: 'http://unitsofmeasure.org', code: 'g' },
        elementDef,
        'Observation.valueQuantity'
      );
      const lowIssues = validator.validate(
        { value: 500, system: 'http://unitsofmeasure.org', code: 'g' },
        elementDef,
        'Observation.valueQuantity'
      );
      const highIssues = validator.validate(
        { value: 2500, system: 'http://unitsofmeasure.org', code: 'g' },
        elementDef,
        'Observation.valueQuantity'
      );

      expect(validIssues).toHaveLength(0);
      expect(lowIssues[0].code).toBe('profile-min-value-violation');
      expect(highIssues[0].code).toBe('profile-max-value-violation');
    });

    it('enforces nested object pattern properties', () => {
      const elementDef = {
        path: 'Observation.code',
        patternCodeableConcept: {
          coding: [{ system: 'http://loinc.org', code: '8310-5' }],
        },
      } as ElementDefinition;

      const issues = validator.validate(
        { coding: [{ system: 'http://loinc.org', code: '1234-5' }] },
        elementDef,
        'Observation.code'
      );

      expect(issues).toHaveLength(1);
      expect(issues[0].code).toBe('profile-pattern-mismatch');
    });

    it('allows pattern arrays to match a subset of actual array entries', () => {
      const elementDef = {
        path: 'Observation.code',
        patternCodeableConcept: {
          coding: [{ system: 'http://loinc.org', code: '8310-5' }],
        },
      } as ElementDefinition;

      const issues = validator.validate(
        {
          coding: [
            { system: 'http://snomed.info/sct', code: '999' },
            { system: 'http://loinc.org', code: '8310-5', display: 'Body temperature' },
          ],
        },
        elementDef,
        'Observation.code'
      );

      expect(issues).toHaveLength(0);
    });

    it('ignores a typed pattern that is incompatible with the declared element type', () => {
      const elementDef = {
        path: 'Location.mode',
        type: [{ code: 'code' }],
        patternCodeableConcept: {
          coding: [{ system: 'http://hl7.org/fhir/location-mode', code: 'instance' }],
        },
      } as ElementDefinition;

      const issues = validator.validate('instance', elementDef, 'Location.mode');

      expect(issues).toHaveLength(0);
    });

    it('handles cyclic fixed values without failing while formatting diagnostics', () => {
      const expected: Record<string, unknown> = {};
      expected.self = expected;
      const actual: Record<string, unknown> = {};
      actual.self = { different: true };
      const elementDef = {
        path: 'Observation.value[x]',
        fixedQuantity: expected,
      } as ElementDefinition;

      expect(() => validator.validate(
        actual,
        elementDef,
        'Observation.valueQuantity',
      )).not.toThrow();
      const issues = validator.validate(
        actual,
        elementDef,
        'Observation.valueQuantity',
      );
      expect(issues.map((issue) => [issue.code, issue.path])).toEqual([
        ['profile-fixed-value-mismatch', 'Observation.valueQuantity.self.self'],
        ['profile-fixed-value-mismatch', 'Observation.valueQuantity.self.different'],
      ]);
    });

    it('matches equivalent cyclic object patterns without recursing forever', () => {
      const pattern: Record<string, unknown> = {};
      pattern.self = pattern;
      const actual: Record<string, unknown> = {};
      actual.self = actual;
      const elementDef = {
        path: 'Observation.value[x]',
        patternQuantity: pattern,
      } as ElementDefinition;

      expect(validator.validate(
        actual,
        elementDef,
        'Observation.valueQuantity',
      )).toEqual([]);
    });
  });
});

describe("element-string-constraints", () => {
  describe('element-string-constraints (Fix #92)', () => {
    it('validates regex and maxLength directly', () => {
      expect(validateElementStringRegex('aaa', '(a)*', 'Parameters.parameter[0].valueString', 'Parameters')).toBeNull();
      const badRegex = validateElementStringRegex('ccc', '(a)*', 'Parameters.parameter[0].valueString', 'Parameters');
      expect(badRegex).toMatchObject({
        code: 'profile-regex-mismatch',
        severity: 'error',
        message: "Element value does not meet regex '(a)*'",
      });
      expect(badRegex?.message).not.toContain('ccc');
      expect(mapToHl7IssueType(badRegex?.code)).toBe('invalid');

      // Invalid regex does not throw or emit false error
      expect(validateElementStringRegex('ccc', '[unclosed', 'Parameters.parameter[0].valueString', 'Parameters')).toBeNull();

      expect(validateElementStringMaxLength('ab', 2, 'Parameters.parameter[0].valueString', 'Parameters')).toBeNull();
      const badLen = validateElementStringMaxLength('ccc', 2, 'Parameters.parameter[0].valueString', 'Parameters');
      expect(badLen).toMatchObject({
        code: 'profile-max-length',
        severity: 'error',
        message: 'value is longer than permitted maximum length of 2',
      });
      expect(mapToHl7IssueType(badLen?.code)).toBe('invalid');
    });

    it('enforces maxLength and regex inside slices and nested _value extension slices', () => {
      const profileElements: ElementDefinition[] = [
        { id: 'Parameters.parameter:string', path: 'Parameters.parameter', sliceName: 'string' },
        { id: 'Parameters.parameter:string.name', path: 'Parameters.parameter.name', fixedString: 'string' },
        {
          id: 'Parameters.parameter:string.valueString',
          path: 'Parameters.parameter.valueString',
          type: [{ code: 'string' }],
          maxLength: 2,
          extension: [{ url: REGEX_EXTENSION_URL, valueString: '(a)*' }],
        },
        {
          id: 'Parameters.parameter:string.valueString.extension:translation',
          path: 'Parameters.parameter.valueString.extension',
          sliceName: 'translation',
          type: [{ code: 'Extension', profile: ['http://hl7.org/fhir/StructureDefinition/translation'] }],
        },
        {
          id: 'Parameters.parameter:string.valueString.extension:translation.extension:content',
          path: 'Parameters.parameter.valueString.extension.extension',
          sliceName: 'content',
        },
        {
          id: 'Parameters.parameter:string.valueString.extension:translation.extension:content.valueString:valueString',
          path: 'Parameters.parameter.valueString.extension.extension.valueString',
          sliceName: 'valueString',
          maxLength: 2,
          extension: [{ url: REGEX_EXTENSION_URL, valueString: '(b)*' }],
        },
      ];

      const badParam = {
        name: 'string',
        valueString: 'ccc',
        _valueString: {
          extension: [{
            url: 'http://hl7.org/fhir/StructureDefinition/translation',
            extension: [
              { url: 'lang', valueCode: 'en' },
              { url: 'content', valueString: 'ddd' },
            ],
          }],
        },
      };

      const issues = validateSliceElementStringConstraints(
        badParam,
        'Parameters.parameter:string',
        'Parameters.parameter[0]',
        profileElements,
        'http://hl7.org/fhir/StructureDefinition/string-extensions-and-constraints',
      );

      expect(issues.map(i => [i.code, i.path, i.severity])).toEqual([
        ['profile-regex-mismatch', 'Parameters.parameter[0].valueString', 'error'],
        ['profile-max-length', 'Parameters.parameter[0].valueString', 'error'],
        ['profile-regex-mismatch', 'Parameters.parameter[0].valueString.extension[0].extension[1].valueString', 'error'],
        ['profile-max-length', 'Parameters.parameter[0].valueString.extension[0].extension[1].valueString', 'error'],
      ]);

      const goodParam = {
        name: 'string',
        valueString: 'aa',
        _valueString: {
          extension: [{
            url: 'http://hl7.org/fhir/StructureDefinition/translation',
            extension: [
              { url: 'lang', valueCode: 'en' },
              { url: 'content', valueString: 'bb' },
            ],
          }],
        },
      };

      expect(validateSliceElementStringConstraints(
        goodParam,
        'Parameters.parameter:string',
        'Parameters.parameter[0]',
        profileElements,
      )).toEqual([]);
    });

    it('enforces regex extension on unsliced elements via DeepProfileValidator', () => {
      const structureDef: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/PatientRegex',
        name: 'PatientRegex',
        status: 'draft',
        kind: 'resource',
        abstract: false,
        type: 'Patient',
        snapshot: {
          element: [
            { id: 'Patient', path: 'Patient' },
            {
              id: 'Patient.id',
              path: 'Patient.id',
              extension: [{ url: REGEX_EXTENSION_URL, valueString: 'pat-[0-9]+' }],
            },
          ],
        },
      };

      const bad = deepProfileValidator.validate({
        resource: { resourceType: 'Patient', id: 'abc' },
        resourceType: 'Patient',
        structureDef,
      });
      expect(bad.map(i => i.code)).toEqual(['profile-regex-mismatch']);

      const good = deepProfileValidator.validate({
        resource: { resourceType: 'Patient', id: 'pat-42' },
        resourceType: 'Patient',
        structureDef,
      });
      expect(good).toEqual([]);
    });
  });
});

describe("primitive-string-format-validator", () => {
  describe('validatePrimitiveStringFormat string whitespace lint', () => {
    it('warns when a string value has leading or trailing whitespace', () => {
      const issue = validatePrimitiveStringFormat(' padded ', 'string', 'Patient.name[0].family');

      expect(issue).toMatchObject({
        code: 'string-whitespace-padding',
        severity: 'warning',
        path: 'Patient.name[0].family',
        details: expect.objectContaining({
          leadingWhitespace: 1,
          trailingWhitespace: 1,
          valueLength: 8,
        }),
      });
      // A padded name is well-formed clinical content and both message and
      // details are persisted, so the value must never appear in either.
      expect(issue?.message).not.toContain('padded');
      expect(JSON.stringify(issue?.details ?? {})).not.toContain('padded');
    });

    it('accepts a clean string value', () => {
      expect(validatePrimitiveStringFormat('clean', 'string', 'Patient.name[0].family')).toBeNull();
    });

    it('accepts internal whitespace', () => {
      expect(validatePrimitiveStringFormat('two words', 'string', 'Patient.name[0].text')).toBeNull();
    });

    it('leaves whitespace-only strings to the whitespace-only primitive rule', () => {
      expect(validatePrimitiveStringFormat('   ', 'string', 'Patient.name[0].family')).toBeNull();
    });

    it('treats exotic Unicode whitespace incl. U+0085 NEL as whitespace-only, not padding', () => {
      expect(validatePrimitiveStringFormat('\t\n\u000b\u000c\r \u0085\u00a0\u2000\u3000', 'string', 'Parameters.parameter[0].value[x]')).toBeNull();
    });

    it('does not lint markdown, and leaves code values to the code whitespace rule', () => {
      expect(validatePrimitiveStringFormat('trailing space ', 'markdown', 'Composition.section[0].text')).toBeNull();
      expect(validatePrimitiveStringFormat(' active', 'code', 'Patient.gender'))
        .toMatchObject({ code: 'structural-invalid-format', severity: 'error' });
    });
  });

  describe('validatePrimitiveStringFormat code whitespace', () => {
    it('rejects a code with leading or irregular whitespace outside Codings', () => {
      expect(validatePrimitiveStringFormat('\u00a0"GEPR"', 'code', 'CodeSystem.concept[0].code')).toMatchObject({
        code: 'structural-invalid-format',
        message: expect.stringContaining('is not valid (whitespace rules)'),
      });
      expect(validatePrimitiveStringFormat('a  b', 'code', 'Patient.gender')).not.toBeNull();
      expect(validatePrimitiveStringFormat('two words', 'code', 'CodeSystem.concept[0].code')).toBeNull();
      // A Coding's code answers to the terminology hygiene rule.
      expect(validatePrimitiveStringFormat(' x', 'code', 'Observation.code.coding[0].code')).toBeNull();
    });
  });


  describe('validatePrimitiveStringFormat dates', () => {
    it.each([
      ['1990-13-01', 'date'],
      ['1990-00', 'date'],
      ['0000-01-01', 'date'],
      ['0000-01-01', 'dateTime'],
      ['2020-01-01', 'instant'],
      ['2020-01-01T10:00:00', 'instant'],
    ])('rejects %s as a %s', (value, type) => {
      expect(validatePrimitiveStringFormat(value, type, 'Observation.x')).toMatchObject({ severity: 'error' });
    });

    it.each([
      ['1990', 'date'],
      ['1990-12', 'date'],
      ['1990-12-31', 'date'],
      ['2020-01-01T10:00:00.123+01:00', 'dateTime'],
      ['2020-01-01T10:00:00Z', 'instant'],
    ])('accepts %s as a %s', (value, type) => {
      expect(validatePrimitiveStringFormat(value, type, 'Observation.x')).toBeNull();
    });
  });

  describe('validatePrimitiveStringFormat markdown embedded HTML (FHIR-38714)', () => {
    it('warns on unescaped HTML-like tags in markdown', () => {
      expect(validatePrimitiveStringFormat('<resource type>\\<id>', 'markdown', 'Communication.note[0].text'))
        .toMatchObject({
          code: 'markdown-embedded-html',
          severity: 'warning',
          path: 'Communication.note[0].text',
        });
      expect(validatePrimitiveStringFormat('See <p>details</p>', 'markdown', 'Communication.note[0].text'))
        .toMatchObject({ code: 'markdown-embedded-html', severity: 'warning' });
    });

    it('ignores tags inside inline code or fenced code blocks and autolinks', () => {
      expect(validatePrimitiveStringFormat('Use `<tag>` inline', 'markdown', 'Communication.note[0].text')).toBeNull();
      expect(validatePrimitiveStringFormat('```\n<div>ok</div>\n```', 'markdown', 'Communication.note[0].text')).toBeNull();
      expect(validatePrimitiveStringFormat('See <https://example.org>', 'markdown', 'Communication.note[0].text')).toBeNull();
      expect(validatePrimitiveStringFormat('x < y and y > z', 'markdown', 'Communication.note[0].text')).toBeNull();
    });

    it('upgrades embedded HTML in markdown to an error when allowHtml is false', () => {
      const issue = withMarkdownValidationPolicy({ allowHtml: false }, () =>
        validatePrimitiveStringFormat('<resource type>\\<id>', 'markdown', 'Communication.note[0].text'),
      );
      expect(issue).toMatchObject({
        code: 'markdown-embedded-html',
        severity: 'error',
        path: 'Communication.note[0].text',
      });
      expect(validatePrimitiveStringFormat('<resource type>\\<id>', 'markdown', 'Communication.note[0].text'))
        .toMatchObject({ code: 'markdown-embedded-html', severity: 'warning' });
    });
  });

  describe('validatePrimitiveStringFormat 1 MB string max length', () => {
    it('accepts a string at exactly 1 MB (1048576 bytes)', () => {
      expect(validatePrimitiveStringFormat('a'.repeat(1_048_576), 'string', 'Location.position.id')).toBeNull();
    });

    it('rejects ASCII and multi-byte UTF-8 strings over 1 MB without leaking content', () => {
      const oversizedAscii = 'SECRET'.repeat(200_000);
      const asciiIssue = validatePrimitiveStringFormat(oversizedAscii, 'string', 'Location.position.id');
      expect(asciiIssue).toMatchObject({
        code: 'structural-invalid-format',
        severity: 'error',
        path: 'Location.position.id',
        message: 'value is longer than permitted maximum length of 1 MB (1048576 bytes)',
        details: { byteLength: 1_200_000, maxBytes: 1_048_576 },
      });
      expect(asciiIssue?.message).not.toContain('SECRET');
      expect(JSON.stringify(asciiIssue?.details ?? {})).not.toContain('SECRET');

      // 350,000 3-byte UTF-8 characters = 1,050,000 bytes > 1,048,576 bytes
      const oversizedUtf8 = '€'.repeat(350_000);
      const utf8Issue = validatePrimitiveStringFormat(oversizedUtf8, 'markdown', 'Observation.note[0].text');
      expect(utf8Issue).toMatchObject({
        code: 'structural-invalid-format',
        severity: 'error',
        path: 'Observation.note[0].text',
        details: { byteLength: 1_050_000, maxBytes: 1_048_576 },
      });
    });
  });

  describe('primitive oid and id format validation (Fix #91)', () => {
    it('validates oid format and URI whitespace/prefix rules', async () => {
      expect(validateOidPrimitiveIssues('urn:oid:1.2.840.10008.1.2.1', 'Parameters.parameter[0].valueOid', 'Parameters')).toEqual([]);

      const oidPrefix = validateOidPrimitiveIssues('oid:0.1.2.3', 'Parameters.parameter[0].valueOid', 'Parameters');
      expect(oidPrefix.map(i => [i.code, i.severity, mapToHl7IssueType(i.code)])).toEqual([
        ['structural-invalid-uri', 'error', 'invalid'],
        ['structural-invalid-format', 'error', 'invalid'],
      ]);

      const oidSpace = validateOidPrimitiveIssues('urn:oid: 0.1.2.3', 'Parameters.parameter[1].valueOid', 'Parameters');
      expect(oidSpace.map(i => [i.code, i.severity])).toEqual([
        ['structural-invalid-uri', 'error'],
        ['structural-invalid-format', 'error'],
      ]);

      expect(validateOidPrimitiveIssues('urn:oid:a0.1.2.3', 'Parameters.parameter[2].valueOid', 'Parameters').map(i => i.code)).toEqual([
        'structural-invalid-format',
      ]);
      expect(validateOidPrimitiveIssues('0.1.2.3', 'Parameters.parameter[3].valueOid', 'Parameters').map(i => i.code)).toEqual([
        'structural-invalid-format',
      ]);

      const tv = new TypeValidator();
      const viaTv = await tv.validate('urn:oid:a0.1.2.3', [{ code: 'oid' }], 'Parameters.parameter[0].valueOid');
      expect(viaTv.map(i => i.code)).toEqual(['structural-invalid-format']);
    });

    it('validates id primitive values while skipping Resource.id handled by sanity rules', async () => {
      expect(validateIdPrimitiveFormat('abc-123.Z', 'Parameters.parameter[0].valueId')).toBeNull();
      expect(validateIdPrimitiveFormat(':12123-23', 'Patient.id')).toBeNull();
      expect(validateIdPrimitiveFormat(':12123-23', 'Patient.contained[0].id')).toBeNull();

      for (const bad of [':12123-23', '12123/23', 'a'.repeat(65)]) {
        const issue = validateIdPrimitiveFormat(bad, 'Parameters.parameter[0].valueId');
        expect(issue).toMatchObject({
          code: 'structural-invalid-id',
          severity: 'error',
          path: 'Parameters.parameter[0].valueId',
        });
        expect(mapToHl7IssueType(issue?.code)).toBe('invalid');
      }

      const tv = new TypeValidator();
      const viaTv = await tv.validate('12123/23', [{ code: 'id' }], 'Parameters.parameter[0].valueId');
      expect(viaTv.map(i => i.code)).toEqual(['structural-invalid-id']);
    });
  });
});

describe("profile-binding-missing-bases", () => {
  const system = 'https://example.test/CodeSystem/slice';
  const valueSet = (name: string) => `https://example.test/ValueSet/${name}`;
  const alphaUrl = 'https://example.test/StructureDefinition/alpha';
  const binding = (name: string) => ({ strength: 'required' as const, valueSet: valueSet(name) });
  const slicing = { discriminator: [{ type: 'value' as const, path: 'url' }], rules: 'open' as const };
  const code = (name: string) => ({ coding: [{ system, code: name }] });
  const extension = (name: string, coding = name) => ({ url: `urn:${name}`, valueCodeableConcept: code(coding) });

  function slice(name: string, prefix = 'Procedure.extension'): ElementDefinition[] {
    const path = prefix.split('.').map(segment => segment.split(':')[0]).join('.');
    return [
      { id: `${prefix}:${name}`, path, sliceName: name, type: [{ code: 'Extension' }] },
      { id: `${prefix}:${name}.url`, path: `${path}.url`, fixedUri: `urn:${name}` },
      { id: `${prefix}:${name}.value[x]`, path: `${path}.value[x]`, type: [{ code: 'CodeableConcept' }], binding: binding(name) },
    ];
  }
  function profile(elements: ElementDefinition[] = [
    { path: 'Procedure.extension', type: [{ code: 'Extension' }], slicing }, ...slice('alpha'), ...slice('beta'),
  ]): StructureDefinition {
    return { resourceType: 'StructureDefinition', url: 'https://example.test/StructureDefinition/procedure',
      name: 'ProcedureProfile', status: 'active', kind: 'resource', abstract: false, type: 'Procedure', fhirVersion: '4.0.1',
      snapshot: { element: [{ id: 'Procedure', path: 'Procedure' }, ...elements] } };
  }
  function selector(selected: StructureDefinition, items = [extension('alpha'), extension('beta')]) {
    const rootResource = { resourceType: 'Procedure', extension: items };
    const loadReferencedProfile = vi.fn(async (_url: string, _source?: StructureDefinition, _family?: string) => null);
    const loader = { loadReferencedProfile } as unknown as StructureDefinitionLoader;
    return { select: createProfileBindingSelector({ profile: selected, rootResource, basePath: 'Procedure',
      value: rootResource, fhirVersion: 'R4', loader }), loadReferencedProfile, rootResource };
  }
  function terminology(missingAlpha = false) {
    const validator = new ValueSetValidator(undefined, undefined, []);
    validator.setResolutionConfig({ strategy: 'local-only', reportUnverifiedBindings: true });
    validator.registerExternalTerminologyResource({ resourceType: 'CodeSystem', url: system, version: '1',
      status: 'active', content: 'complete', concept: ['alpha', 'beta', 'type', 'taken'].map(name => ({ code: name })) });
    for (const name of ['alpha', 'beta', 'type', 'taken'].filter(name => !missingAlpha || name !== 'alpha')) validator.registerExternalTerminologyResource({
      resourceType: 'ValueSet', url: valueSet(name), status: 'active',
      compose: { include: [{ system, concept: [{ code: name }] }] },
    });
    return validator;
  }
  function expectUnknown(result: Awaited<ReturnType<ReturnType<typeof createProfileBindingSelector>>>) {
    expect(result.binding).toBeUndefined();
    expect(result.issues).toEqual([expect.objectContaining({ code: 'terminology-binding-unverified',
      details: expect.objectContaining({ reason: 'binding-slice-membership-unverified', validationComplete: false }) })]);
  }

  function nestedProfile() {
    return profile([
      { path: 'Procedure.extension', slicing },
      { id: 'Procedure.extension:alpha', path: 'Procedure.extension', sliceName: 'alpha', type: [{ code: 'Extension' }] },
      { path: 'Procedure.extension.extension', slicing },
      ...slice('type', 'Procedure.extension:alpha.extension'), ...slice('taken', 'Procedure.extension:alpha.extension'),
      { id: 'Procedure.extension:alpha.url', path: 'Procedure.extension.url', fixedUri: 'urn:alpha' },
      ...slice('beta'),
    ]);
  }

  function frozen<T>(value: T): T {
    if (typeof value === 'object' && value !== null) {
      Object.freeze(value);
      for (const child of Object.values(value)) frozen(child);
    }
    return value;
  }

  describe('own snapshot slicing bases with optional element IDs', () => {
    it('keeps a binding under a contradictory slice unknown while preserving valid siblings', async () => {
      const selected = profile();
      Object.assign(selected.snapshot!.element.find(element => element.id === 'Procedure.extension:alpha')!, { min: 3, max: '1' });
      const { select } = selector(selected);
      expectUnknown(await select(undefined, 'Procedure.extension[0].valueCodeableConcept'));
      expect(await select(undefined, 'Procedure.extension[1].valueCodeableConcept'))
        .toEqual({ binding: binding('beta'), issues: [] });
    });

    it.each([false, true])('selects different occurrences in either order without caching membership (%s)', async reverse => {
      const items = [extension('alpha'), extension('beta')]; if (reverse) items.reverse();
      const { select } = selector(profile(), items);
      for (const index of [1, 0, 1, 0]) {
        const selected = await select(undefined, `Procedure.extension[${index}].valueCodeableConcept`);
        expect(selected).toEqual({ binding: binding(items[index].url.slice(4)), issues: [] });
      }
      const next = selector(profile(), [...items].reverse());
      expect((await next.select(undefined, 'Procedure.extension[0].valueCodeableConcept')).binding)
        .toEqual(binding(items[1].url.slice(4)));
    });
    it('preserves positive and negative required-binding decisions after proven selection', async () => {
      const validator = terminology(); const { select } = selector(profile());
      const path = 'Procedure.extension[0].valueCodeableConcept';
      const selected = await select(undefined, path);
      expect(selected.issues).toEqual([]);
      expect(selected.binding).toEqual(binding('alpha'));
      expect(await validator.validateBinding(code('alpha'), selected.binding, path, { fhirVersion: 'R4' })).toEqual([]);
      expect(await validator.validateBinding(code('beta'), selected.binding, path, { fhirVersion: 'R4' }))
        .toEqual(expect.arrayContaining([expect.objectContaining({ severity: 'error', path })]));
    });
    it('keeps missing terminology unknown after proven slice selection', async () => {
      const path = 'Procedure.extension[0].valueCodeableConcept';
      const selected = await selector(profile()).select(undefined, path);
      expect(selected).toEqual({ binding: binding('alpha'), issues: [] });
      const issues = await terminology(true).validateBinding(code('alpha'), selected.binding, path, { fhirVersion: 'R4' });
      expect(issues.some(issue => issue.details?.validationComplete === false || issue.code.includes('unverified'))).toBe(true);
      expect(issues.every(issue => issue.severity !== 'error')).toBe(true);
    });
    it('retains a base binding for a known nonmember of an open group', async () => {
      const { select } = selector(profile(), [extension('other')]);
      expect(await select(binding('base'), 'Procedure.extension[0].valueCodeableConcept'))
        .toEqual({ binding: binding('base'), issues: [] });
    });
    it.each([false, true])('uses the actual nested occurrence and keeps the enclosing owner (%s)', async reverse => {
      const selected = nestedProfile(); const inner = [extension('type'), extension('taken')]; if (reverse) inner.reverse();
      const rootResource = { resourceType: 'Procedure', extension: [{ url: 'urn:alpha', extension: inner }, extension('beta')] };
      const loader = { loadReferencedProfile: vi.fn(async () => null) } as unknown as StructureDefinitionLoader;
      const select = createProfileBindingSelector({ profile: selected, rootResource, basePath: 'Procedure',
        value: rootResource, fhirVersion: 'R4', loader });
      for (const index of [1, 0, 1]) expect(await select(undefined,
        `Procedure.extension[0].extension[${index}].valueCodeableConcept`))
        .toEqual({ binding: binding(inner[index].url.slice(4)), issues: [] });
      expect(await select(undefined, 'Procedure.extension[1].valueCodeableConcept'))
        .toEqual({ binding: binding('beta'), issues: [] });
    });
    it('keeps unknown membership when a coherent slice lacks discriminator evidence', async () => {
      const selected = profile(); selected.snapshot!.element = selected.snapshot!.element.filter(element => !element.id?.endsWith('.url'));
      expectUnknown(await selector(selected).select(undefined, 'Procedure.extension[0].valueCodeableConcept'));
    });
    it.each(['two-missing', 'explicit-and-missing'] as const)('keeps ambiguous bases unknown (%s)', async kind => {
      const selected = profile(); const base = selected.snapshot!.element[1];
      selected.snapshot!.element.splice(1, 0, { ...base, ...(kind === 'explicit-and-missing' ? { id: base.path } : {}) });
      expectUnknown(await selector(selected).select(undefined, 'Procedure.extension[0].valueCodeableConcept'));
    });
    it.each(['slice', 'binding'] as const)('does not repair real duplicate IDs (%s)', async kind => {
      const selected = profile(); const duplicate = selected.snapshot!.element[kind === 'slice' ? 2 : 4];
      selected.snapshot!.element.push({ ...duplicate });
      expectUnknown(await selector(selected).select(undefined, 'Procedure.extension[0].valueCodeableConcept'));
    });
    it.each(['missing-fhir', 'foreign-fhir', 'kind', 'abstract', 'root-id', 'slice-id', 'non-direct-discriminator'] as const)('does not infer missing bases without the required own authority (%s)', async fault => {
        const selected = profile(); const elements = selected.snapshot!.element;
        if (fault === 'missing-fhir') delete selected.fhirVersion;
        if (fault === 'foreign-fhir') selected.fhirVersion = '5.0.0';
        if (fault === 'kind') selected.kind = 'complex-type';
        if (fault === 'abstract') selected.abstract = true;
        if (fault === 'root-id') elements[0].id = 'Resource';
        if (fault === 'slice-id') elements[2].id = 'Procedure.extension:foreign';
        if (fault === 'non-direct-discriminator') elements[1].slicing = { discriminator: [{ type: 'value', path: 'resolve().url' }] };
        expectUnknown(await selector(selected).select(undefined, 'Procedure.extension[0].valueCodeableConcept'));
      });
    it.each(['unclaimed-colon', 'wrong-suffix', 'missing-parent'] as const)('does not borrow an unclear snapshot ancestor (%s)', fault => {
        const owner: ElementDefinition[] = fault === 'unclaimed-colon'
          ? [{ id: 'Procedure.part:unclaimed', path: 'Procedure.part' }]
          : [{ id: 'Procedure.part:own', path: 'Procedure.part', sliceName: 'own' },
            { ...(fault === 'wrong-suffix' ? { id: 'Procedure.part:own.wrong' } : {}), path: 'Procedure.part.child' }];
        const prefix = fault === 'unclaimed-colon' ? 'Procedure.part.extension' : 'Procedure.part:own.child.extension';
        const path = prefix.split('.').map(segment => segment.split(':')[0]).join('.');
        const selected = profile([...owner, { path, slicing }, ...slice('alpha', prefix)]);
        expect(prepareProfileBindingSlicingBases(selected, 'R4').elements).toBe(selected.snapshot!.element);
      });
    it('requires the basis to precede its slices within the same own branch', () => {
      const selected = profile([...slice('alpha'), { path: 'Procedure.extension', slicing }]);
      expect(prepareProfileBindingSlicingBases(selected, 'R4').elements).toBe(selected.snapshot!.element);
    });
    it('prepares only local copies and resolves type profiles with the original owner object', async () => {
      const selected = profile(); selected.snapshot!.element[2].type = [{ code: 'Extension', profile: [alphaUrl] }];
      const before = JSON.stringify(selected); frozen(selected);
      const rootResource = frozen({ resourceType: 'Procedure', extension: [extension('alpha')] });
      const ownExtension: StructureDefinition = { resourceType: 'StructureDefinition', url: alphaUrl, name: 'Alpha', status: 'active',
        kind: 'complex-type', abstract: false, type: 'Extension', fhirVersion: '4.0.1', snapshot: { element: [
          { id: 'Extension', path: 'Extension' }, { id: 'Extension.url', path: 'Extension.url', fixedUri: 'urn:alpha' },
        ] } };
      const loadReferencedProfile = vi.fn(async (url: string, _source?: StructureDefinition, _family?: string) => url === alphaUrl ? ownExtension : null);
      const loader = { loadReferencedProfile } as unknown as StructureDefinitionLoader;
      const select = createProfileBindingSelector({ profile: selected, rootResource, basePath: 'Procedure',
        value: rootResource, fhirVersion: 'R4', loader });
      expect(await select(undefined, 'Procedure.extension[0].valueCodeableConcept'))
        .toEqual({ binding: binding('alpha'), issues: [] });
      expect(loadReferencedProfile).toHaveBeenCalledWith(alphaUrl, selected, 'R4');
      for (const call of loadReferencedProfile.mock.calls) expect(call[1]).toBe(selected);
      expect(JSON.stringify(selected)).toBe(before);
      expect(selected.snapshot!.element[1].id).toBeUndefined();
      const prepared = prepareProfileBindingSlicingBases(selected, 'R4').elements;
      expect(prepared).not.toBe(selected.snapshot!.element); expect(prepared[1].id).toBe('Procedure.extension');
      expect(prepared[2]).toBe(selected.snapshot!.element[2]);
    });
  });
});

describe("profile-binding-preparation-isolation", () => {
  function fixture() {
    const profile: StructureDefinition = { resourceType: 'StructureDefinition', url: 'http://example.test/Patient',
      type: 'Patient', name: 'Patient', status: 'active', kind: 'resource', abstract: false, fhirVersion: '4.0.1',
      snapshot: { element: [
        { id: 'Patient', path: 'Patient' },
        { id: 'Patient.identifier', path: 'Patient.identifier', slicing: { rules: 'open', discriminator: [{ type: 'value', path: 'system' }] } },
        ...['a', 'b'].flatMap(slice => [
          { id: `Patient.identifier:${slice}`, path: 'Patient.identifier', sliceName: slice },
          { id: `Patient.identifier:${slice}.system`, path: 'Patient.identifier.system', fixedUri: `http://example.test/${slice}` },
          { id: `Patient.identifier:${slice}.type`, path: 'Patient.identifier.type',
            binding: { strength: 'required' as const, valueSet: `http://example.test/ValueSet/${slice}` } },
        ]),
      ] } };
    const resource = { resourceType: 'Patient', identifier: [{ system: 'http://example.test/a' }, { system: 'http://example.test/b' }] };
    const select = (rootResource = resource) => createProfileBindingSelector({
      profile, rootResource, basePath: 'Patient', value: rootResource, fhirVersion: 'R4',
      loader: { loadReferencedProfile: async () => null } as unknown as StructureDefinitionLoader,
    });
    return { profile, resource, select };
  }

  describe('profile binding preparation belongs to a structural invocation', () => {
    it('reuses definitions while still selecting membership for each indexed occurrence and current value', async () => {
      const { resource, select } = fixture();
      await withProfileBindingPreparation(async () => {
        const first = select(), second = select();
        expect((await first(undefined, 'Patient.identifier[0].type')).binding?.valueSet).toBe('http://example.test/ValueSet/a');
        expect((await second(undefined, 'Patient.identifier[1].type')).binding?.valueSet).toBe('http://example.test/ValueSet/b');
        resource.identifier[1].system = 'http://example.test/a';
        expect((await second(undefined, 'Patient.identifier[1].type')).binding?.valueSet).toBe('http://example.test/ValueSet/a');
      });
    });

    it('sees changed definitions in the next invocation on the same resource object', async () => {
      const { profile, select } = fixture();
      const run = () => withProfileBindingPreparation(() => select()(undefined, 'Patient.identifier[0].type'));
      expect((await run()).binding?.valueSet).toBe('http://example.test/ValueSet/a');
      profile.snapshot!.element = profile.snapshot!.element.map(element => element.binding
        ? { ...element, binding: { ...element.binding, valueSet: 'http://example.test/ValueSet/new' } } : element);
      expect((await run()).binding?.valueSet).toBe('http://example.test/ValueSet/new');
    });

    it('keeps overlapping resource occurrences independent under the same profile', async () => {
      const { resource, select } = fixture();
      const other = structuredClone(resource);
      other.identifier[0].system = 'http://example.test/b';
      const choices = await Promise.all([resource, other].map(root => withProfileBindingPreparation(async () => {
        await Promise.resolve();
        return (await select(root)(undefined, 'Patient.identifier[0].type')).binding?.valueSet;
      })));
      expect(choices).toEqual(['http://example.test/ValueSet/a', 'http://example.test/ValueSet/b']);
    });

    it('keeps sibling binding paths and their indexed occurrence proofs separate', async () => {
      const { profile, select } = fixture();
      profile.snapshot!.element.push(...['a', 'b'].map(slice => ({
        id: `Patient.identifier:${slice}.use`, path: 'Patient.identifier.use',
        binding: { strength: 'required' as const, valueSet: `http://example.test/ValueSet/use-${slice}` },
      })));
      await withProfileBindingPreparation(async () => {
        const first = select(), second = select();
        expect((await first(undefined, 'Patient.identifier[0].type')).binding?.valueSet).toBe('http://example.test/ValueSet/a');
        expect((await second(undefined, 'Patient.identifier[1].use')).binding?.valueSet).toBe('http://example.test/ValueSet/use-b');
        expect((await second(undefined, 'Patient.identifier[1].type')).binding?.valueSet).toBe('http://example.test/ValueSet/b');
        expect((await first(undefined, 'Patient.identifier[0].use')).binding?.valueSet).toBe('http://example.test/ValueSet/use-a');
      });
    });

    it('resolves type-profile dependencies again for another selector in the same invocation', async () => {
      const { profile, resource } = fixture();
      const slice = profile.snapshot!.element.find(element => element.id === 'Patient.identifier:a')!;
      slice.type = [{ code: 'Identifier', profile: ['http://example.test/StructureDefinition/Identifier'] }];
      let profileReads = 0;
      const select = () => createProfileBindingSelector({
        profile, rootResource: resource, basePath: 'Patient', value: resource, fhirVersion: 'R4',
        loader: { loadReferencedProfile: async () => { profileReads++; return null; } } as unknown as StructureDefinitionLoader,
      });
      await withProfileBindingPreparation(async () => {
        await select()(undefined, 'Patient.identifier[0].type');
        const firstReads = profileReads;
        expect(firstReads).toBeGreaterThan(0);
        await select()(undefined, 'Patient.identifier[0].type');
        expect(profileReads).toBeGreaterThan(firstReads);
      });
    });

    it('reuses a successful type-profile read only within one selector', async () => {
      const { profile, resource } = fixture();
      const canonical = 'http://example.test/StructureDefinition/Identifier';
      for (const slice of profile.snapshot!.element.filter(element => element.sliceName)) {
        slice.type = [{ code: 'Identifier', profile: [canonical] }];
      }
      const datatypeProfile: StructureDefinition = {
        resourceType: 'StructureDefinition', url: canonical, type: 'Identifier', name: 'Identifier',
        status: 'active', kind: 'complex-type', abstract: false, fhirVersion: '4.0.1',
        snapshot: { element: [{ id: 'Identifier', path: 'Identifier' }] },
      };
      let reads = 0;
      const select = () => createProfileBindingSelector({
        profile, rootResource: resource, basePath: 'Patient', value: resource, fhirVersion: 'R4',
        loader: { loadReferencedProfile: async () => { reads++; return datatypeProfile; } } as unknown as StructureDefinitionLoader,
      });

      await withProfileBindingPreparation(async () => {
        expect((await select()(undefined, 'Patient.identifier[0].type')).binding?.valueSet)
          .toBe('http://example.test/ValueSet/a');
        expect(reads).toBe(1);
        expect((await select()(undefined, 'Patient.identifier[0].type')).binding?.valueSet)
          .toBe('http://example.test/ValueSet/a');
        expect(reads).toBe(2);
      });
    });

    it('retries a missing type profile within the same selector', async () => {
      const { profile, resource } = fixture();
      for (const slice of profile.snapshot!.element.filter(element => element.sliceName)) {
        slice.type = [{ code: 'Identifier', profile: ['http://example.test/StructureDefinition/Identifier'] }];
      }
      let reads = 0;
      const select = createProfileBindingSelector({
        profile, rootResource: resource, basePath: 'Patient', value: resource, fhirVersion: 'R4',
        loader: { loadReferencedProfile: async () => { reads++; return null; } } as unknown as StructureDefinitionLoader,
      });
      await withProfileBindingPreparation(() => select(undefined, 'Patient.identifier[0].type'));
      expect(reads).toBeGreaterThan(1);
    });

    it('caches multiple distinct type profiles within a selector without 1-slot thrashing', async () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.test/PatientMultiSlice',
        type: 'Patient',
        name: 'PatientMultiSlice',
        status: 'active',
        kind: 'resource',
        abstract: false,
        fhirVersion: '4.0.1',
        snapshot: {
          element: [
            { id: 'Patient', path: 'Patient' },
            { id: 'Patient.identifier', path: 'Patient.identifier', slicing: { rules: 'open', discriminator: [{ type: 'value', path: 'system' }] } },
            ...['a1', 'b1', 'a2', 'b2'].flatMap((slice, index) => {
              const canonical = index % 2 === 0
                ? 'http://example.test/StructureDefinition/IdentifierA'
                : 'http://example.test/StructureDefinition/IdentifierB';
              return [
                { id: `Patient.identifier:${slice}`, path: 'Patient.identifier', sliceName: slice, type: [{ code: 'Identifier', profile: [canonical] }] },
                { id: `Patient.identifier:${slice}.system`, path: 'Patient.identifier.system', fixedUri: `http://example.test/${slice}` },
                {
                  id: `Patient.identifier:${slice}.type`,
                  path: 'Patient.identifier.type',
                  binding: { strength: 'required' as const, valueSet: `http://example.test/ValueSet/${slice}` },
                },
              ];
            }),
          ],
        },
      };
      const makeTypeProfile = (url: string): StructureDefinition => ({
        resourceType: 'StructureDefinition',
        url,
        type: 'Identifier',
        name: 'Identifier',
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        fhirVersion: '4.0.1',
        snapshot: { element: [{ id: 'Identifier', path: 'Identifier' }] },
      });
      const reads = new Map<string, number>();
      const resource = { resourceType: 'Patient', identifier: [{ system: 'http://example.test/a2' }] };
      const select = createProfileBindingSelector({
        profile,
        rootResource: resource,
        basePath: 'Patient',
        value: resource,
        fhirVersion: 'R4',
        loader: {
          loadReferencedProfile: async (url: string) => {
            reads.set(url, (reads.get(url) ?? 0) + 1);
            return makeTypeProfile(url);
          },
        } as unknown as StructureDefinitionLoader,
      });

      const result = await withProfileBindingPreparation(() => select(undefined, 'Patient.identifier[0].type'));
      expect(result.binding?.valueSet).toBe('http://example.test/ValueSet/a2');
      expect(reads.get('http://example.test/StructureDefinition/IdentifierA')).toBe(1);
      expect(reads.get('http://example.test/StructureDefinition/IdentifierB')).toBe(1);
    });

    it('reuses PreparedSlicingPlanCache across selectors and invocations while invalidating on scope change', async () => {
      const extractSpy = vi.spyOn(sliceInfoExtractor, 'extractSlicingInfo');
      const typeCanonical = 'http://example.test/StructureDefinition/IdentifierPlan';
      const rawProfile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.test/PatientPlanCache',
        type: 'Patient',
        name: 'PatientPlanCache',
        status: 'active',
        kind: 'resource',
        abstract: false,
        fhirVersion: '4.0.1',
        snapshot: {
          element: [
            { id: 'Patient', path: 'Patient' },
            { id: 'Patient.identifier', path: 'Patient.identifier', slicing: { rules: 'open', discriminator: [{ type: 'value', path: 'system' }] } },
            { id: 'Patient.identifier:a', path: 'Patient.identifier', sliceName: 'a', type: [{ code: 'Identifier', profile: [typeCanonical] }] },
            { id: 'Patient.identifier:a.system', path: 'Patient.identifier.system', fixedUri: 'http://example.test/a' },
            { id: 'Patient.identifier:a.type', path: 'Patient.identifier.type', binding: { strength: 'required', valueSet: 'http://example.test/ValueSet/a' } },
            { id: 'Patient.identifier:b', path: 'Patient.identifier', sliceName: 'b' },
            { id: 'Patient.identifier:b.system', path: 'Patient.identifier.system', fixedUri: 'http://example.test/b' },
            { id: 'Patient.identifier:b.type', path: 'Patient.identifier.type', binding: { strength: 'required', valueSet: 'http://example.test/ValueSet/b' } },
          ],
        },
      };
      const profile = prepareFileProfileDefinition(structuredClone(rawProfile));
      const typeProfile = prepareFileProfileDefinition({
        resourceType: 'StructureDefinition',
        url: typeCanonical,
        type: 'Identifier',
        name: 'IdentifierPlan',
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        fhirVersion: '4.0.1',
        snapshot: { element: [{ id: 'Identifier', path: 'Identifier' }] },
      });
      let scope = {};
      const loader = {
        getDependencyCaptureScope: () => scope,
        loadReferencedProfile: vi.fn(async () => typeProfile),
      } as unknown as StructureDefinitionLoader;
      const resource = { resourceType: 'Patient', identifier: [{ system: 'http://example.test/a' }, { system: 'http://example.test/b' }] };

      try {
        await withPackageCatalogPreparation(() => withProfileBindingPreparation(async () => {
          expect((await createProfileBindingSelector({ profile, rootResource: resource, basePath: 'Patient', value: resource, fhirVersion: 'R4', loader })(undefined, 'Patient.identifier[0].type')).binding?.valueSet)
            .toBe('http://example.test/ValueSet/a');
          expect((await createProfileBindingSelector({ profile, rootResource: resource, basePath: 'Patient', value: resource, fhirVersion: 'R4', loader })(undefined, 'Patient.identifier[1].type')).binding?.valueSet)
            .toBe('http://example.test/ValueSet/b');
        }));
        await withPackageCatalogPreparation(() => withProfileBindingPreparation(async () => {
          expect((await createProfileBindingSelector({ profile, rootResource: resource, basePath: 'Patient', value: resource, fhirVersion: 'R4', loader })(undefined, 'Patient.identifier[0].type')).binding?.valueSet)
            .toBe('http://example.test/ValueSet/a');
        }));
        expect(extractSpy).toHaveBeenCalledTimes(1);

        scope = {};
        await withPackageCatalogPreparation(() => withProfileBindingPreparation(async () => {
          expect((await createProfileBindingSelector({ profile, rootResource: resource, basePath: 'Patient', value: resource, fhirVersion: 'R4', loader })(undefined, 'Patient.identifier[0].type')).binding?.valueSet)
            .toBe('http://example.test/ValueSet/a');
        }));
        expect(extractSpy).toHaveBeenCalledTimes(2);
      } finally {
        extractSpy.mockRestore();
      }
    });

  });
});

describe("search-parameter-derived-from", () => {
  const stubLoader = {
    loadProfile: async () => ({
      resourceType: 'StructureDefinition',
      snapshot: {
        element: [
          { id: 'Organization', path: 'Organization' },
          { id: 'Organization.name', path: 'Organization.name' },
        ],
      },
    }),
  } as unknown as StructureDefinitionLoader;

  describe('validateSearchParameter derivedFrom checks', () => {
    it('flags mismatched base resource type and incompatible expression against derivedFrom SearchParameter', async () => {
      const issues = await validateSearchParameter(
        {
          resourceType: 'SearchParameter',
          derivedFrom: 'http://hl7.org/fhir/SearchParameter/Location-address-country',
          base: ['Organization'],
          expression: 'Organization.address.country',
        },
        'R5',
        stubLoader,
        async canonical => canonical === 'http://hl7.org/fhir/SearchParameter/Location-address-country'
          ? {
              resourceType: 'SearchParameter',
              url: canonical,
              base: ['Location'],
              expression: 'Location.address.country',
            }
          : null,
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'business-rule-searchparam-derived-base-mismatch',
        severity: 'error',
        path: 'SearchParameter',
      }));
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'business-rule-searchparam-derived-expression-incompatible',
        severity: 'warning',
        path: 'SearchParameter',
      }));
    });

    it('passes when base is included in derivedFrom and expression shares the same root', async () => {
      const issues = await validateSearchParameter(
        {
          resourceType: 'SearchParameter',
          derivedFrom: 'http://hl7.org/fhir/SearchParameter/Organization-name',
          base: ['Organization'],
          expression: 'Organization.name',
        },
        'R5',
        stubLoader,
        async () => ({
          resourceType: 'SearchParameter',
          url: 'http://hl7.org/fhir/SearchParameter/Organization-name',
          base: ['Organization'],
          expression: 'Organization.name',
        }),
      );

      expect(issues.filter(i => i.code?.startsWith('business-rule-searchparam-derived-'))).toEqual([]);
    });

    it('allows any concrete base when derivedFrom targets Resource or DomainResource', async () => {
      const issues = await validateSearchParameter(
        {
          resourceType: 'SearchParameter',
          derivedFrom: 'http://hl7.org/fhir/SearchParameter/Resource-id',
          base: ['Organization'],
          expression: 'Organization.id',
        },
        'R5',
        stubLoader,
        async () => ({
          resourceType: 'SearchParameter',
          url: 'http://hl7.org/fhir/SearchParameter/Resource-id',
          base: ['Resource'],
          expression: 'Resource.id',
        }),
      );

      expect(issues.filter(i => i.code === 'business-rule-searchparam-derived-base-mismatch')).toEqual([]);
    });

    it('flags mismatched type against derivedFrom SearchParameter (sp-diff-type)', async () => {
      const issues = await validateSearchParameter(
        {
          resourceType: 'SearchParameter',
          derivedFrom: 'http://hl7.org/fhir/SearchParameter/Organization-name',
          base: ['Organization'],
          type: 'token',
          expression: 'Organization.name | Organization.alias',
        },
        'R4',
        stubLoader,
        async () => ({
          resourceType: 'SearchParameter',
          url: 'http://hl7.org/fhir/SearchParameter/Organization-name',
          base: ['Organization'],
          type: 'string',
          expression: 'Organization.name | Organization.alias',
        }),
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'business-rule-searchparam-derived-type-mismatch',
        severity: 'error',
        path: 'SearchParameter',
      }));
    });

    it('flags dropped union branch in derived expression (sp-diff-expression)', async () => {
      const issues = await validateSearchParameter(
        {
          resourceType: 'SearchParameter',
          derivedFrom: 'http://hl7.org/fhir/SearchParameter/Organization-name',
          base: ['Organization'],
          type: 'string',
          expression: 'Organization.name',
        },
        'R4',
        stubLoader,
        async () => ({
          resourceType: 'SearchParameter',
          url: 'http://hl7.org/fhir/SearchParameter/Organization-name',
          base: ['Organization'],
          type: 'string',
          expression: 'Organization.name | Organization.alias',
        }),
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'business-rule-searchparam-derived-expression-incompatible',
        severity: 'warning',
        path: 'SearchParameter',
      }));
    });

    it('flags invalid root resource type in expression alongside derived base mismatch (sp-diff-base)', async () => {
      const patientLoader = {
        loadProfile: async () => ({
          resourceType: 'StructureDefinition',
          snapshot: {
            element: [
              { id: 'Patient', path: 'Patient' },
              { id: 'Patient.name', path: 'Patient.name' },
            ],
          },
        }),
      } as unknown as StructureDefinitionLoader;

      const issues = await validateSearchParameter(
        {
          resourceType: 'SearchParameter',
          derivedFrom: 'http://hl7.org/fhir/SearchParameter/Organization-name',
          base: ['Patient'],
          type: 'string',
          expression: 'Organization.name | Organization.alias',
        },
        'R4',
        patientLoader,
        async () => ({
          resourceType: 'SearchParameter',
          url: 'http://hl7.org/fhir/SearchParameter/Organization-name',
          base: ['Organization'],
          type: 'string',
          expression: 'Organization.name | Organization.alias',
        }),
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'searchparam-expression-invalid',
        severity: 'error',
        path: 'SearchParameter.expression',
      }));
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'business-rule-searchparam-derived-base-mismatch',
        severity: 'error',
        path: 'SearchParameter',
      }));
      expect(issues.filter(i => i.code === 'business-rule-searchparam-derived-expression-incompatible')).toEqual([]);
    });

    it('allows narrowing a multi-base derivedFrom expression to the selected base and refining with where()', async () => {
      const issues = await validateSearchParameter(
        {
          resourceType: 'SearchParameter',
          derivedFrom: 'http://hl7.org/fhir/SearchParameter/shared-name',
          base: ['Organization'],
          type: 'string',
          expression: "Organization.name.where(use = 'official')",
        },
        'R4',
        stubLoader,
        async () => ({
          resourceType: 'SearchParameter',
          url: 'http://hl7.org/fhir/SearchParameter/shared-name',
          base: ['Patient', 'Organization'],
          type: 'string',
          expression: 'Patient.name | Organization.name',
        }),
      );

      expect(issues.filter(i => i.code?.startsWith('business-rule-searchparam-derived-'))).toEqual([]);
    });
  });
});

describe("structure-definition-differential-paths", () => {
  describe('StructureDefinitionValidator differential path checks', () => {
    const validator = new StructureDefinitionValidator();

    it('does not treat ordinary element names with choice-like prefixes as bad choice paths', () => {
      const issues = validator.validate({
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/CodeSystem',
        type: 'CodeSystem',
        differential: {
          element: [
            { id: 'CodeSystem', path: 'CodeSystem' },
            { id: 'CodeSystem.valueSet', path: 'CodeSystem.valueSet' },
          ],
        },
      });

      expect(issues.filter(issue => issue.code === 'sd-snapshot-error-bad-choice')).toHaveLength(0);
    });

    it('still reports concrete Extension.value[x] paths that do not use the polymorphic base path', () => {
      const issues = validator.validate({
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/bad-extension',
        type: 'Extension',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Extension',
        differential: {
          element: [
            { id: 'Extension', path: 'Extension' },
            { id: 'Extension.valueIdentifier', path: 'Extension.valueIdentifier' },
          ],
        },
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'sd-snapshot-error-bad-choice',
      }));
    });

    it('reports invalid concrete Observation.value[x] paths without a snapshot', () => {
      const issues = validator.validate({
        resourceType: 'StructureDefinition',
        url: 'http://example.com/Observation',
        type: 'Observation',
        differential: {
          element: [{ path: 'Observation.valueBla' }],
        },
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'sd-snapshot-error-bad-choice',
        severity: 'error',
      }));
    });

    it('detects root slicing even when a malformed differential does not put the root first', () => {
      const issues = validator.validate({
        resourceType: 'StructureDefinition',
        url: 'http://example.com/Observation',
        type: 'Observation',
        differential: {
          element: [
            { path: 'Observation.status' },
            { path: 'Observation', slicing: { rules: 'open', discriminator: [] } },
          ],
        },
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'sd-root-slicing-invalid',
        path: 'StructureDefinition.differential.element[1]',
      }));
    });

    it('warns when a CodeableConcept pattern declares a system without a code', () => {
      const issues = validator.validate({
        resourceType: 'StructureDefinition',
        url: 'http://example.com/Encounter',
        type: 'Encounter',
        differential: {
          element: [{
            path: 'Encounter.type',
            patternCodeableConcept: {
              coding: [{ system: 'https://example.com/CodeSystem/test' }],
            },
          }],
        },
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'sd-pattern-coding-missing-code',
        severity: 'warning',
      }));
    });

    it('attributes snapshot-only pattern findings to the snapshot path', () => {
      const issues = validator.validate({
        resourceType: 'StructureDefinition',
        url: 'http://example.com/Encounter',
        type: 'Encounter',
        snapshot: {
          element: [{
            id: 'Encounter.type',
            path: 'Encounter.type',
            patternCodeableConcept: {
              coding: [{ system: 'https://example.com/CodeSystem/test' }],
            },
          }],
        },
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'sd-pattern-coding-missing-code',
        path: 'StructureDefinition.snapshot.element[0].patternCodeableConcept.coding[0].code',
      }));
    });

    it('does not duplicate the same pattern finding from differential and snapshot', () => {
      const element = {
        id: 'Encounter.type',
        path: 'Encounter.type',
        patternCodeableConcept: {
          coding: [{ system: 'https://example.com/CodeSystem/test', code: '' }],
        },
      };
      const issues = validator.validate({
        resourceType: 'StructureDefinition',
        url: 'http://example.com/Encounter',
        type: 'Encounter',
        differential: { element: [element] },
        snapshot: { element: [element] },
      });

      expect(issues.filter(issue =>
        issue.code === 'sd-pattern-coding-missing-code'
      )).toHaveLength(1);
    });
  });

  describe('validateSdDifferentialElementOrder', () => {
    const basePatient = {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/StructureDefinition/Patient',
      type: 'Patient',
      snapshot: {
        element: [
          { id: 'Patient', path: 'Patient' },
          { id: 'Patient.identifier', path: 'Patient.identifier' },
          { id: 'Patient.active', path: 'Patient.active' },
          { id: 'Patient.birthDate', path: 'Patient.birthDate' },
          { id: 'Patient.deceased[x]', path: 'Patient.deceased[x]' },
        ],
      },
    };
    const sdLoader = {
      loadProfile: vi.fn(async (url: string) => (url === basePatient.url ? basePatient : null)),
    } as never;

    it('reports per-element and summary errors when differential elements are out of base order', async () => {
      const issues = await validateSdDifferentialElementOrder({
        resourceType: 'StructureDefinition',
        url: 'http://example.org/other-patient-profile',
        type: 'Patient',
        baseDefinition: basePatient.url,
        derivation: 'constraint',
        differential: {
          element: [
            { id: 'Patient.birthDate', path: 'Patient.birthDate', min: 1 },
            { id: 'Patient.identifier', path: 'Patient.identifier', min: 1 },
          ],
        },
      } as never, 'R4', sdLoader);

      expect(issues).toHaveLength(2);
      expect(issues[0]).toMatchObject({
        code: 'sd-differential-unmatched-element',
        severity: 'error',
        path: 'StructureDefinition.differential.element[0]',
      });
      expect(issues[1]).toMatchObject({
        code: 'sd-differential-unmatched-element',
        severity: 'error',
        path: 'StructureDefinition',
      });
      expect(mapToHl7IssueType(issues[0].code)).toBe('value');
    });

    it('accepts in-order differentials including nested datatype children and concrete choice paths', async () => {
      const issues = await validateSdDifferentialElementOrder({
        resourceType: 'StructureDefinition',
        url: 'http://example.org/good-patient-profile',
        type: 'Patient',
        baseDefinition: basePatient.url,
        derivation: 'constraint',
        differential: {
          element: [
            { id: 'Patient', path: 'Patient' },
            { id: 'Patient.identifier', path: 'Patient.identifier', min: 1 },
            { id: 'Patient.identifier.system', path: 'Patient.identifier.system', min: 1 },
            { id: 'Patient.birthDate', path: 'Patient.birthDate', min: 1 },
            { id: 'Patient.deceasedBoolean', path: 'Patient.deceasedBoolean' },
          ],
        },
      } as never, 'R4', sdLoader);

      expect(issues).toHaveLength(0);
    });
  });
});

describe("structure-definition-type-rules", () => {
  function makeBaseSd(overrides: Partial<StructureDefinition> = {}): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/test-sd',
      name: 'TestSd',
      status: 'draft',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Patient',
      derivation: 'constraint',
      ...overrides,
    };
  }

  function makeStubLoader(profiles: Record<string, Partial<StructureDefinition>>): StructureDefinitionLoader {
    return {
      loadProfile: async (url: string) => (profiles[url] as StructureDefinition | undefined) ?? null,
    } as unknown as StructureDefinitionLoader;
  }

  describe('StructureDefinition type, profile, and discriminator rules', () => {
    const validator = new StructureDefinitionValidator();

    it('flags eld-13 duplicate type codes on an element while allowing distinct codes', () => {
      const duplicate = makeBaseSd({
        type: 'HealthcareService',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/HealthcareService',
        differential: {
          element: [{
            id: 'HealthcareService.endpoint',
            path: 'HealthcareService.endpoint',
            type: [
              { code: 'Reference', targetProfile: ['http://example.org/StructureDefinition/a'] },
              { code: 'Reference', targetProfile: ['http://hl7.org/fhir/StructureDefinition/Endpoint'] },
            ],
          }],
        },
      });
      const issues = validator.validate(duplicate);
      const eld13 = issues.filter(i => i.code === 'sd-eld-13-duplicate-type-code');
      expect(eld13).toHaveLength(1);
      expect(eld13[0].severity).toBe('error');
      expect(eld13[0].path).toBe('StructureDefinition.differential.element[0]');
      expect(mapToHl7IssueType(eld13[0].code)).toBe('invariant');

      const distinct = makeBaseSd({
        type: 'Observation',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Observation',
        differential: {
          element: [{
            id: 'Observation.value[x]',
            path: 'Observation.value[x]',
            type: [{ code: 'Quantity' }, { code: 'CodeableConcept' }],
          }],
        },
      });
      expect(validator.validate(distinct).filter(i => i.code === 'sd-eld-13-duplicate-type-code')).toHaveLength(0);
    });

    it('checks type.profile type compatibility (Count vs SimpleQuantity vs Resource)', async () => {
      const loader = makeStubLoader({
        'http://hl7.org/fhir/StructureDefinition/Count': {
          resourceType: 'StructureDefinition',
          url: 'http://hl7.org/fhir/StructureDefinition/Count',
          version: '4.0.1',
          name: 'Count',
          status: 'active',
          kind: 'complex-type',
          abstract: false,
          type: 'Count',
        },
        'http://hl7.org/fhir/StructureDefinition/Quantity': {
          resourceType: 'StructureDefinition',
          url: 'http://hl7.org/fhir/StructureDefinition/Quantity',
          version: '4.0.1',
          name: 'Quantity',
          status: 'active',
          kind: 'complex-type',
          abstract: false,
          type: 'Quantity',
        },
        'http://hl7.org/fhir/StructureDefinition/SimpleQuantity': {
          resourceType: 'StructureDefinition',
          url: 'http://hl7.org/fhir/StructureDefinition/SimpleQuantity',
          version: '4.0.1',
          name: 'SimpleQuantity',
          status: 'active',
          kind: 'complex-type',
          abstract: false,
          type: 'Quantity',
        },
        'http://example.org/StructureDefinition/my-patient': {
          resourceType: 'StructureDefinition',
          url: 'http://example.org/StructureDefinition/my-patient',
          version: '1.0.0',
          name: 'MyPatient',
          status: 'draft',
          kind: 'resource',
          abstract: false,
          type: 'Patient',
        },
      });

      const badSd = makeBaseSd({
        type: 'Observation',
        differential: {
          element: [{
            id: 'Observation.valueQuantity',
            path: 'Observation.valueQuantity',
            type: [{ code: 'Quantity', profile: ['http://hl7.org/fhir/StructureDefinition/Count'] }],
          }],
        },
      });
      const badIssues = await validateSdTypeProfileCompatibility(badSd, 'R4', loader);
      expect(badIssues).toHaveLength(1);
      expect(badIssues[0]).toMatchObject({
        code: 'sd-type-profile-incompatible',
        severity: 'error',
        path: 'StructureDefinition.differential.element[0].type[0].profile[0]',
      });
      expect(mapToHl7IssueType(badIssues[0].code)).toBe('exception');

      const simpleQtySd = makeBaseSd({
        type: 'Observation',
        differential: {
          element: [{
            id: 'Observation.valueQuantity',
            path: 'Observation.valueQuantity',
            type: [{ code: 'Quantity', profile: ['http://hl7.org/fhir/StructureDefinition/SimpleQuantity'] }],
          }],
        },
      });
      expect(await validateSdTypeProfileCompatibility(simpleQtySd, 'R4', loader)).toHaveLength(0);

      const bundleResourceSd = makeBaseSd({
        type: 'Bundle',
        differential: {
          element: [{
            id: 'Bundle.entry.resource',
            path: 'Bundle.entry.resource',
            type: [{ code: 'Resource', profile: ['http://example.org/StructureDefinition/my-patient'] }],
          }],
        },
      });
      expect(await validateSdTypeProfileCompatibility(bundleResourceSd, 'R4', loader)).toHaveLength(0);
    });

    it('validates slicing.discriminator required path/type and version-specific DiscriminatorType', () => {
      const missingAndBadType = makeBaseSd({
        differential: {
          element: [{
            id: 'Patient.identifier',
            path: 'Patient.identifier',
            slicing: {
              discriminator: [
                { type: 'expression' as never, path: '' },
                { type: 'exists', path: '' },
                { type: 'position' as never, path: 'value' },
              ],
              rules: 'closed',
            },
          }],
        },
      });

      const r4Issues = validateSdSlicingDiscriminators(missingAndBadType, 'R4');
      expect(r4Issues.map(i => i.code)).toEqual([
        'sd-slicing-discriminator-missing-path',
        'sd-slicing-discriminator-invalid-type',
        'sd-snapshot-error-invalid-discriminator-type',
        'sd-slicing-discriminator-missing-path',
        'sd-slicing-discriminator-invalid-type',
        'sd-snapshot-error-invalid-discriminator-type',
      ]);
      expect(mapToHl7IssueType(r4Issues[0].code)).toBe('structure');
      expect(mapToHl7IssueType(r4Issues[1].code)).toBe('code-invalid');
      expect(mapToHl7IssueType(r4Issues[2].code)).toBe('exception');

      const withSnapshot = makeBaseSd({
        snapshot: {
          element: [{
            id: 'Patient.identifier',
            path: 'Patient.identifier',
            slicing: { discriminator: [{ type: 'expression' as never, path: 'value' }], rules: 'closed' },
          }],
        },
      });
      expect(validateSdSlicingDiscriminators(withSnapshot, 'R4').map(i => i.code)).toEqual([
        'sd-slicing-discriminator-invalid-type',
      ]);

      const positionOnly = makeBaseSd({
        differential: {
          element: [{
            id: 'Patient.identifier',
            path: 'Patient.identifier',
            slicing: {
              discriminator: [{ type: 'position' as never, path: 'value' }],
              rules: 'closed',
            },
          }],
        },
      });
      expect(validateSdSlicingDiscriminators(positionOnly, 'R4').map(i => i.code)).toEqual([
        'sd-slicing-discriminator-invalid-type',
        'sd-snapshot-error-invalid-discriminator-type',
      ]);
      expect(validateSdSlicingDiscriminators(positionOnly, 'R5')).toHaveLength(0);
    });

    it('warns when ElementDefinition.type.targetProfile is unresolved without a version-specific sidecar', async () => {
      const loader = makeStubLoader({
        'http://hl7.org/fhir/StructureDefinition/Endpoint': {
          resourceType: 'StructureDefinition',
          url: 'http://hl7.org/fhir/StructureDefinition/Endpoint',
          type: 'Endpoint',
          status: 'active',
          kind: 'resource',
          abstract: false,
        },
      });
      const sd = makeBaseSd({
        type: 'HealthcareService',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/HealthcareService',
        differential: {
          element: [{
            id: 'HealthcareService.endpoint',
            path: 'HealthcareService.endpoint',
            type: [{
              code: 'Reference',
              targetProfile: [
                'http://example.org/StructureDefinition/missing-endpoint',
                'http://hl7.org/fhir/StructureDefinition/Endpoint',
              ],
            }],
          }],
        },
      });

      const issues = await validateSdTargetProfileResolution(sd, 'R4', loader);
      expect(issues.map(i => ({ code: i.code, severity: i.severity, path: i.path, hl7: mapToHl7IssueType(i.code) }))).toEqual([
        {
          code: 'sd-target-profile-unresolved',
          severity: 'warning',
          path: 'StructureDefinition.differential.element[0].type[0].targetProfile[0]',
          hl7: 'exception',
        },
        {
          code: 'sd-target-profile-base-check-skipped',
          severity: 'warning',
          path: 'StructureDefinition.differential.element[0]',
          hl7: 'business-rule',
        },
      ]);
    });
  });
});
