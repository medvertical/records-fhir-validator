import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationDependencySnapshot } from '../validation-dependency-snapshot.js';
import { clearCanonicalPinCaches, recordProfilePackageProvenance } from '../package/canonical-pin-context.js';
import {
  expandSliceValueSetWithLoader,
  extractSlicingInfo,
  MAX_SLICE_VALUESET_EXPANSION_DEPTH,
  type ValueSetLoaderLike,
} from '../validators/slice-info-extractor.js';
import { createIsolatedSlicingValueSetLoader, SlicingValidator } from '../validators/slicing-validator.js';
import type { CodeSystem, ValueSet } from '../validators/valueset-types.js';

const DOCTORAL_SYSTEM = 'http://ihe-d.de/CodeSystems/AerztlicheFachrichtungen';
const NON_DOCTORAL_SYSTEM = 'http://ihe-d.de/CodeSystems/NichtaerztlicheFachrichtungen';
const EXTENDED_DEPT_SYSTEM = 'http://fhir.de/CodeSystem/dkgev/Fachabteilungsschluessel-erweitert';

const PRACTICE_SETTING_VS = 'http://ihe-d.de/ValueSets/IHEXDSpracticeSettingCode';
const PRACTICE_DOCTORAL_VS = 'http://ihe-d.de/ValueSets/IHEXDSpracticeSettingCodeDoctoral';
const PRACTICE_NON_DOCTORAL_VS = 'http://ihe-d.de/ValueSets/IHEXDSpracticeSettingCodeNonDoctoral';
const EXTENDED_DEPT_VS = 'http://fhir.de/ValueSet/dkgev/Fachabteilungsschluessel-erweitert';

function createResourceValueSetLoader(
  valueSets: readonly ValueSet[],
  codeSystems: readonly CodeSystem[] = [],
): ValueSetLoaderLike {
  const vsByExact = new Map<string, ValueSet>();
  const vsByUrl = new Map<string, ValueSet>();
  for (const vs of valueSets) {
    if (vs.version) vsByExact.set(`${vs.url}|${vs.version}`, vs);
    vsByUrl.set(vs.url, vs);
  }

  const csByExact = new Map<string, CodeSystem>();
  const csByUrl = new Map<string, CodeSystem>();
  for (const cs of codeSystems) {
    if (cs.version) csByExact.set(`${cs.url}|${cs.version}`, cs);
    csByUrl.set(cs.url, cs);
  }

  return {
    async loadValueSet(url: string): Promise<string[] | null> {
      return expandSliceValueSetWithLoader(url, this);
    },
    async loadValueSetResource(url: string): Promise<ValueSet | null> {
      if (url.includes('|')) return vsByExact.get(url) ?? null;
      return vsByUrl.get(url) ?? null;
    },
    async loadCodeSystem(systemUrl: string, _preferredMajor?: string, requestedVersion?: string): Promise<CodeSystem | null> {
      const [base, piped] = systemUrl.split('|');
      const ver = requestedVersion ?? piped;
      if (ver) return csByExact.get(`${base}|${ver}`) ?? null;
      return csByUrl.get(base) ?? null;
    },
  };
}

function buildSpecialtyCodingProfile(
  resourceType: 'Appointment' | 'HealthcareService' | 'Schedule',
  discriminatorType: 'pattern' | 'value' = 'pattern',
): StructureDefinition {
  const codingPath = `${resourceType}.specialty.coding`;
  return {
    resourceType: 'StructureDefinition',
    id: `ISiK${resourceType}Test`,
    url: `https://gematik.de/fhir/isik/StructureDefinition/ISiK${resourceType}Test`,
    version: '6.0.0',
    name: `ISiK${resourceType}Test`,
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: resourceType,
    fhirVersion: '4.0.1',
    baseDefinition: `http://hl7.org/fhir/StructureDefinition/${resourceType}`,
    derivation: 'constraint',
    snapshot: {
      element: [
        { id: resourceType, path: resourceType, min: 0, max: '*' },
        { id: `${resourceType}.specialty`, path: `${resourceType}.specialty`, min: 0, max: '*', type: [{ code: 'CodeableConcept' }] },
        {
          id: codingPath,
          path: codingPath,
          min: 1,
          max: '*',
          type: [{ code: 'Coding' }],
          slicing: {
            discriminator: [{ type: discriminatorType, path: '$this' }],
            rules: 'open',
          },
        },
        {
          id: `${codingPath}:Fachrichtung`,
          path: codingPath,
          sliceName: 'Fachrichtung',
          min: 1,
          max: '1',
          type: [{ code: 'Coding' }],
          binding: {
            strength: 'required',
            valueSet: PRACTICE_SETTING_VS,
          },
        },
        {
          id: `${codingPath}:ErweiterterFachabteilungsschluessel`,
          path: codingPath,
          sliceName: 'ErweiterterFachabteilungsschluessel',
          min: 0,
          max: '1',
          type: [{ code: 'Coding' }],
          binding: {
            strength: 'required',
            valueSet: EXTENDED_DEPT_VS,
          },
        },
      ],
    },
  };
}

function createIhePracticeSettingValueSets(): ValueSet[] {
  return [
    {
      resourceType: 'ValueSet',
      url: PRACTICE_SETTING_VS,
      version: '2019-05-17T13:46:31',
      status: 'active',
      compose: {
        include: [
          { valueSet: [PRACTICE_DOCTORAL_VS] },
          { valueSet: [PRACTICE_NON_DOCTORAL_VS] },
        ],
      },
    },
    {
      resourceType: 'ValueSet',
      url: PRACTICE_DOCTORAL_VS,
      version: '2019-04-05T08:35:59',
      status: 'active',
      compose: {
        include: [
          {
            system: DOCTORAL_SYSTEM,
            concept: [
              { code: 'ALLG', display: 'Allgemeinmedizin' },
              { code: 'INTM', display: 'Intensivmedizin' },
              { code: 'CHIR', display: 'Chirurgie' },
            ],
          },
        ],
      },
    },
    {
      resourceType: 'ValueSet',
      url: PRACTICE_NON_DOCTORAL_VS,
      version: '2021-11-14T15:59:46',
      status: 'active',
      compose: {
        include: [
          {
            system: NON_DOCTORAL_SYSTEM,
            concept: [
              { code: 'ERG', display: 'Ergotherapie' },
              { code: 'PFL', display: 'Pflege und Betreuung' },
            ],
          },
        ],
      },
    },
    {
      resourceType: 'ValueSet',
      url: EXTENDED_DEPT_VS,
      version: '1.6.0',
      status: 'active',
      compose: {
        include: [
          {
            system: EXTENDED_DEPT_SYSTEM,
            concept: [
              { code: '0100', display: 'Innere Medizin' },
              { code: '3600', display: 'Intensivmedizin' },
            ],
          },
        ],
      },
    },
  ];
}

describe('FG2: Nested compose.include[].valueSet slice discrimination', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    clearCanonicalPinCaches();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('ISiK 6.0.0 specialty.coding:Fachrichtung nested ValueSet discrimination', () => {
    it.each([
      ['Appointment', 'pattern', [{ system: DOCTORAL_SYSTEM, code: 'ALLG' }]],
      ['Appointment', 'pattern', [{ system: DOCTORAL_SYSTEM, code: 'INTM' }, { system: EXTENDED_DEPT_SYSTEM, code: '3600' }]],
      ['HealthcareService', 'pattern', [{ system: DOCTORAL_SYSTEM, code: 'ALLG' }]],
      ['Schedule', 'pattern', [{ system: DOCTORAL_SYSTEM, code: 'ALLG' }]],
      ['Appointment', 'value', [{ system: NON_DOCTORAL_SYSTEM, code: 'PFL' }]],
    ] as const)(
      'matches %s.specialty.coding:Fachrichtung (%s:$this) via nested compose.include[].valueSet',
      async (resourceType, discriminatorType, codings) => {
        const loader = createResourceValueSetLoader(createIhePracticeSettingValueSets());
        const validator = new SlicingValidator({ valueSetLoader: loader });
        const profile = buildSpecialtyCodingProfile(resourceType, discriminatorType);

        const issues = await validator.validateSlicing(
          [...codings],
          `${resourceType}.specialty.coding`,
          profile,
          null,
          `${resourceType}.specialty.coding`,
          'R4',
          { resourceType, specialty: [{ coding: [...codings] }] },
          `${resourceType}.specialty[0].coding`,
        );

        expect(issues.filter(i => i.severity === 'error')).toEqual([]);
        expect(issues.some(i => i.code === 'profile-slice-min-cardinality')).toBe(false);
        expect(issues.some(i => i.code === 'profile-slice-open-unmatched')).toBe(false);
      },
    );

    it('still reports profile-slice-min-cardinality when only ErweiterterFachabteilungsschluessel is present without Fachrichtung', async () => {
      const loader = createResourceValueSetLoader(createIhePracticeSettingValueSets());
      const validator = new SlicingValidator({ valueSetLoader: loader });
      const profile = buildSpecialtyCodingProfile('Appointment', 'pattern');
      const codings = [{ system: EXTENDED_DEPT_SYSTEM, code: '3600' }];

      const issues = await validator.validateSlicing(
        codings,
        'Appointment.specialty.coding',
        profile,
        null,
        'Appointment.specialty.coding',
        'R4',
        { resourceType: 'Appointment', specialty: [{ coding: codings }] },
        'Appointment.specialty[0].coding',
      );

      expect(issues.filter(i => i.code === 'profile-slice-min-cardinality')).toHaveLength(1);
      expect(issues.find(i => i.code === 'profile-slice-min-cardinality')?.details).toMatchObject({
        sliceName: 'Fachrichtung',
      });
    });
  });

  describe('Installed package dependency-closure canonical pinning & PreparedSlicingPlanCache', () => {
    it('prefers the referencing profile dependency-closure ValueSet over a stale same-version copy in an unrelated package', async () => {
      const rootDir = mkdtempSync(join(tmpdir(), 'fg2-nested-vs-closure-'));
      tempDirs.push(rootDir);

      // Unrelated older package (de.basisprofil.r4#1.4.0) with same ValueSet version
      // but broken nested ART-DECOR ValueSet import (reproducing the exact ISiK 6 bug).
      const stalePkgDir = join(rootDir, 'de.basisprofil.r4#1.4.0', 'package');
      mkdirSync(stalePkgDir, { recursive: true });
      writeFileSync(
        join(stalePkgDir, 'package.json'),
        JSON.stringify({ name: 'de.basisprofil.r4', version: '1.4.0', fhirVersions: ['4.0.1'], canonical: 'http://fhir.de' }),
      );
      writeFileSync(
        join(stalePkgDir, 'ValueSet-stale-practice.json'),
        JSON.stringify({
          resourceType: 'ValueSet',
          url: PRACTICE_SETTING_VS,
          version: '2019-05-17T13:46:31',
          status: 'active',
          compose: {
            include: [
              { valueSet: ['http://art-decor.org/fhir/ValueSet/missing-doctoral'] },
              { valueSet: [PRACTICE_NON_DOCTORAL_VS] },
            ],
          },
        }),
      );

      // Dependency package (de.ihe-d.terminology#3.0.1) declared by de.gematik.isik#6.0.0
      const ihePkgDir = join(rootDir, 'de.ihe-d.terminology#3.0.1', 'package');
      mkdirSync(ihePkgDir, { recursive: true });
      writeFileSync(
        join(ihePkgDir, 'package.json'),
        JSON.stringify({ name: 'de.ihe-d.terminology', version: '3.0.1', fhirVersions: ['4.0.1'], canonical: 'http://ihe-d.de' }),
      );
      for (const [idx, vs] of createIhePracticeSettingValueSets().entries()) {
        writeFileSync(join(ihePkgDir, `ValueSet-ihe-${idx}.json`), JSON.stringify(vs));
      }

      // Owning IG package (de.gematik.isik#6.0.0) depending on de.ihe-d.terminology#3.0.1
      const isikPkgDir = join(rootDir, 'de.gematik.isik#6.0.0', 'package');
      mkdirSync(isikPkgDir, { recursive: true });
      writeFileSync(
        join(isikPkgDir, 'package.json'),
        JSON.stringify({
          name: 'de.gematik.isik',
          version: '6.0.0',
          fhirVersions: ['4.0.1'],
          canonical: 'https://gematik.de/fhir/isik',
          dependencies: {
            'de.ihe-d.terminology': '3.0.1',
          },
        }),
      );

      const profile = buildSpecialtyCodingProfile('Appointment', 'pattern');
      recordProfilePackageProvenance(profile, 'de.gematik.isik#6.0.0', isikPkgDir);

      const packageLoader = createIsolatedSlicingValueSetLoader([rootDir]);
      const validator = new SlicingValidator({
        valueSetLoader: packageLoader,
        terminologyPackageDirectories: [rootDir],
      });

      // Run across two full dependency snapshots so both PreparedSlicingPlanCache
      // miss (prepare) and hit (verify) exercise pinned ValueSet resolution.
      const preparedProfile = validator.prepareProfileForSlicing(profile);
      await createValidationDependencySnapshot({ requireProfileLookup: false }).run(async () => {
        const firstRun = await validator.validateSlicing(
          [{ system: DOCTORAL_SYSTEM, code: 'ALLG' }],
          'Appointment.specialty.coding',
          preparedProfile,
          null,
          'Appointment.specialty.coding',
          'R4',
        );
        expect(firstRun).toEqual([]);
      });

      await createValidationDependencySnapshot({ requireProfileLookup: false }).run(async () => {
        const secondRun = await validator.validateSlicing(
          [{ system: DOCTORAL_SYSTEM, code: 'INTM' }, { system: EXTENDED_DEPT_SYSTEM, code: '3600' }],
          'Appointment.specialty.coding',
          preparedProfile,
          null,
          'Appointment.specialty.coding',
          'R4',
        );
        expect(secondRun).toEqual([]);
      });
    });
  });

  describe('Cycle guard, max depth (<= 16), compose.exclude, expansion.contains hierarchy, and url|version pins', () => {
    it('guards direct and multi-hop compose.include[].valueSet cycles using Set<string> without failing acyclic branches', async () => {
      const loader = createResourceValueSetLoader([
        {
          resourceType: 'ValueSet',
          url: 'http://example.org/ValueSet/cycle-a',
          version: '1.0.0',
          status: 'active',
          compose: {
            include: [
              { system: 'http://example.org/cs', concept: [{ code: 'ALPHA' }] },
              { valueSet: ['http://example.org/ValueSet/cycle-b'] },
              { valueSet: ['http://example.org/ValueSet/cycle-a'] },
            ],
          },
        },
        {
          resourceType: 'ValueSet',
          url: 'http://example.org/ValueSet/cycle-b',
          version: '1.0.0',
          status: 'active',
          compose: {
            include: [
              { system: 'http://example.org/cs', concept: [{ code: 'BETA' }] },
              { valueSet: ['http://example.org/ValueSet/cycle-c|1.0.0'] },
            ],
          },
        },
        {
          resourceType: 'ValueSet',
          url: 'http://example.org/ValueSet/cycle-c',
          version: '1.0.0',
          status: 'active',
          compose: {
            include: [
              { system: 'http://example.org/cs', concept: [{ code: 'GAMMA' }] },
              { valueSet: ['http://example.org/ValueSet/cycle-a|1.0.0'] },
            ],
          },
        },
      ]);

      const codes = await expandSliceValueSetWithLoader('http://example.org/ValueSet/cycle-a', loader);
      expect(codes).toEqual(expect.arrayContaining([
        'http://example.org/cs|ALPHA',
        'http://example.org/cs|BETA',
        'http://example.org/cs|GAMMA',
      ]));
    });

    it('resolves diamond ValueSet DAGs and enforces MAX_SLICE_VALUESET_EXPANSION_DEPTH <= 16', async () => {
      expect(MAX_SLICE_VALUESET_EXPANSION_DEPTH).toBeLessThanOrEqual(16);

      const chainValueSets: ValueSet[] = [];
      const totalChainLength = MAX_SLICE_VALUESET_EXPANSION_DEPTH + 4;
      for (let i = 0; i < totalChainLength; i += 1) {
        chainValueSets.push({
          resourceType: 'ValueSet',
          url: `http://example.org/ValueSet/depth-${i}`,
          status: 'active',
          compose: {
            include: [
              { system: 'http://example.org/depth', concept: [{ code: `D${i}` }] },
              ...(i + 1 < totalChainLength
                ? [{ valueSet: [`http://example.org/ValueSet/depth-${i + 1}`] }]
                : []),
            ],
          },
        });
      }

      // Diamond DAG: root -> left & right -> shared-leaf
      chainValueSets.push(
        {
          resourceType: 'ValueSet',
          url: 'http://example.org/ValueSet/diamond-root',
          status: 'active',
          compose: {
            include: [
              { valueSet: ['http://example.org/ValueSet/diamond-left'] },
              { valueSet: ['http://example.org/ValueSet/diamond-right'] },
            ],
          },
        },
        {
          resourceType: 'ValueSet',
          url: 'http://example.org/ValueSet/diamond-left',
          status: 'active',
          compose: { include: [{ valueSet: ['http://example.org/ValueSet/diamond-leaf'] }] },
        },
        {
          resourceType: 'ValueSet',
          url: 'http://example.org/ValueSet/diamond-right',
          status: 'active',
          compose: { include: [{ valueSet: ['http://example.org/ValueSet/diamond-leaf'] }] },
        },
        {
          resourceType: 'ValueSet',
          url: 'http://example.org/ValueSet/diamond-leaf',
          status: 'active',
          compose: { include: [{ system: 'http://example.org/diamond', concept: [{ code: 'SHARED' }] }] },
        },
      );

      const loader = createResourceValueSetLoader(chainValueSets);
      const chainCodes = await expandSliceValueSetWithLoader('http://example.org/ValueSet/depth-0', loader);
      expect(chainCodes).toContain(`http://example.org/depth|D${MAX_SLICE_VALUESET_EXPANSION_DEPTH - 1}`);
      expect(chainCodes).not.toContain(`http://example.org/depth|D${MAX_SLICE_VALUESET_EXPANSION_DEPTH}`);

      const diamondCodes = await expandSliceValueSetWithLoader('http://example.org/ValueSet/diamond-root', loader);
      expect(diamondCodes).toContain('http://example.org/diamond|SHARED');
    });

    it('applies compose.exclude (concepts and nested valueSet) and preserves same-code entries from other systems', async () => {
      const loader = createResourceValueSetLoader([
        {
          resourceType: 'ValueSet',
          url: 'http://example.org/ValueSet/root-with-excludes',
          status: 'active',
          compose: {
            include: [
              { valueSet: ['http://example.org/ValueSet/inc-sys-a'] },
              { valueSet: ['http://example.org/ValueSet/inc-sys-b'] },
            ],
            exclude: [
              { system: 'http://example.org/sys-a', concept: [{ code: 'SHARED' }] },
              { valueSet: ['http://example.org/ValueSet/excluded-subset'] },
            ],
          },
        },
        {
          resourceType: 'ValueSet',
          url: 'http://example.org/ValueSet/inc-sys-a',
          status: 'active',
          compose: {
            include: [{
              system: 'http://example.org/sys-a',
              concept: [{ code: 'SHARED' }, { code: 'KEEP-A' }, { code: 'DROP-BY-VS' }],
            }],
          },
        },
        {
          resourceType: 'ValueSet',
          url: 'http://example.org/ValueSet/inc-sys-b',
          status: 'active',
          compose: {
            include: [{
              system: 'http://example.org/sys-b',
              concept: [{ code: 'SHARED' }],
            }],
          },
        },
        {
          resourceType: 'ValueSet',
          url: 'http://example.org/ValueSet/excluded-subset',
          status: 'active',
          compose: {
            include: [{
              system: 'http://example.org/sys-a',
              concept: [{ code: 'DROP-BY-VS' }],
            }],
          },
        },
      ]);

      const codes = new Set(await expandSliceValueSetWithLoader('http://example.org/ValueSet/root-with-excludes', loader));
      expect(codes.has('http://example.org/sys-a|KEEP-A')).toBe(true);
      expect(codes.has('http://example.org/sys-a|SHARED')).toBe(false);
      expect(codes.has('http://example.org/sys-b|SHARED')).toBe(true);
      expect(codes.has('SHARED')).toBe(true);
      expect(codes.has('http://example.org/sys-a|DROP-BY-VS')).toBe(false);
      expect(codes.has('DROP-BY-VS')).toBe(false);
    });

    it('recurses into nested expansion.contains hierarchies while skipping abstract headers and inactive concepts when requested', async () => {
      const loader = createResourceValueSetLoader([
        {
          resourceType: 'ValueSet',
          url: 'http://example.org/ValueSet/hierarchical-expansion',
          status: 'active',
          compose: { inactive: false },
          expansion: {
            contains: [
              {
                system: 'http://example.org/hier',
                code: 'ABSTRACT-GROUP',
                abstract: true,
                contains: [
                  {
                    system: 'http://example.org/hier',
                    code: 'ACTIVE-CHILD',
                    contains: [
                      { system: 'http://example.org/hier', code: 'ACTIVE-GRANDCHILD' },
                      {
                        system: 'http://example.org/hier',
                        code: 'RETIRED-GRANDCHILD',
                        // Expansion entry inactive flag
                        ...({ inactive: true } as Record<string, unknown>),
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      ]);

      const codes = new Set(await expandSliceValueSetWithLoader('http://example.org/ValueSet/hierarchical-expansion', loader));
      expect(codes.has('http://example.org/hier|ABSTRACT-GROUP')).toBe(false);
      expect(codes.has('http://example.org/hier|ACTIVE-CHILD')).toBe(true);
      expect(codes.has('http://example.org/hier|ACTIVE-GRANDCHILD')).toBe(true);
      expect(codes.has('http://example.org/hier|RETIRED-GRANDCHILD')).toBe(false);
    });

    it('honors canonical url|version pins on slice bindings and nested compose.include[].valueSet references', async () => {
      const loader = createResourceValueSetLoader([
        {
          resourceType: 'ValueSet',
          url: 'http://example.org/ValueSet/versioned-parent',
          version: '1.0.0',
          status: 'active',
          compose: { include: [{ valueSet: ['http://example.org/ValueSet/versioned-leaf|1.0.0'] }] },
        },
        {
          resourceType: 'ValueSet',
          url: 'http://example.org/ValueSet/versioned-parent',
          version: '2.0.0',
          status: 'active',
          compose: { include: [{ valueSet: ['http://example.org/ValueSet/versioned-leaf|2.0.0'] }] },
        },
        {
          resourceType: 'ValueSet',
          url: 'http://example.org/ValueSet/versioned-leaf',
          version: '1.0.0',
          status: 'active',
          compose: { include: [{ system: 'http://example.org/ver', concept: [{ code: 'V1-ONLY' }] }] },
        },
        {
          resourceType: 'ValueSet',
          url: 'http://example.org/ValueSet/versioned-leaf',
          version: '2.0.0',
          status: 'active',
          compose: { include: [{ system: 'http://example.org/ver', concept: [{ code: 'V2-ONLY' }] }] },
        },
      ]);

      const v1Codes = await expandSliceValueSetWithLoader('http://example.org/ValueSet/versioned-parent|1.0.0', loader);
      const v2Codes = await expandSliceValueSetWithLoader('http://example.org/ValueSet/versioned-parent|2.0.0', loader);
      expect(v1Codes).toContain('http://example.org/ver|V1-ONLY');
      expect(v1Codes).not.toContain('http://example.org/ver|V2-ONLY');
      expect(v2Codes).toContain('http://example.org/ver|V2-ONLY');
      expect(v2Codes).not.toContain('http://example.org/ver|V1-ONLY');
    });
  });

  describe('Cross-datatype ValueSet slice discriminators (CodeableConcept, Coding, code, R5 CodeableReference, choice children)', () => {
    const loader = createResourceValueSetLoader(createIhePracticeSettingValueSets());

    it('discriminates CodeableConcept $this slices backed by nested ValueSets', async () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/CCBindingSlice',
        name: 'CCBindingSlice',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'HealthcareService',
        fhirVersion: '4.0.1',
        snapshot: {
          element: [
            { id: 'HealthcareService', path: 'HealthcareService', min: 0, max: '*' },
            {
              id: 'HealthcareService.specialty',
              path: 'HealthcareService.specialty',
              min: 1,
              max: '*',
              type: [{ code: 'CodeableConcept' }],
              slicing: { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'closed' },
            },
            {
              id: 'HealthcareService.specialty:Practice',
              path: 'HealthcareService.specialty',
              sliceName: 'Practice',
              min: 1,
              max: '1',
              type: [{ code: 'CodeableConcept' }],
              binding: { strength: 'required', valueSet: PRACTICE_SETTING_VS },
            },
          ],
        },
      };

      const validator = new SlicingValidator({ valueSetLoader: loader });
      const validIssues = await validator.validateSlicing(
        [{ coding: [{ system: NON_DOCTORAL_SYSTEM, code: 'ERG' }], text: 'Ergotherapie' }],
        'HealthcareService.specialty',
        profile,
      );
      expect(validIssues).toEqual([]);

      const textOnlyIssues = await validator.validateSlicing(
        [{ text: 'Unkodiert' }],
        'HealthcareService.specialty',
        profile,
      );
      expect(textOnlyIssues.some(i => i.code === 'profile-slice-closed-unmatched')).toBe(true);
    });

    it('discriminates primitive code $this slices backed by nested ValueSets', async () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/PrimitiveCodeBindingSlice',
        name: 'PrimitiveCodeBindingSlice',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Basic',
        fhirVersion: '4.0.1',
        snapshot: {
          element: [
            { id: 'Basic', path: 'Basic', min: 0, max: '*' },
            {
              id: 'Basic.extension.valueCode',
              path: 'Basic.extension.valueCode',
              min: 1,
              max: '*',
              type: [{ code: 'code' }],
              slicing: { discriminator: [{ type: 'value', path: '$this' }], rules: 'closed' },
            },
            {
              id: 'Basic.extension.valueCode:SpecialtyCode',
              path: 'Basic.extension.valueCode',
              sliceName: 'SpecialtyCode',
              min: 1,
              max: '1',
              type: [{ code: 'code' }],
              binding: { strength: 'required', valueSet: PRACTICE_SETTING_VS },
            },
          ],
        },
      };

      const validator = new SlicingValidator({ valueSetLoader: loader });
      expect(await validator.validateSlicing(['ALLG'], 'Basic.extension.valueCode', profile)).toEqual([]);
      const invalid = await validator.validateSlicing(['UNKNOWN'], 'Basic.extension.valueCode', profile);
      expect(invalid.some(i => i.code === 'profile-slice-closed-unmatched')).toBe(true);
    });

    it('discriminates FHIR R5 CodeableReference $this slices backed by nested ValueSets', async () => {
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/R5AppointmentReasonSlice',
        name: 'R5AppointmentReasonSlice',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Appointment',
        fhirVersion: '5.0.0',
        snapshot: {
          element: [
            { id: 'Appointment', path: 'Appointment', min: 0, max: '*' },
            {
              id: 'Appointment.reason',
              path: 'Appointment.reason',
              min: 1,
              max: '*',
              type: [{ code: 'CodeableReference' }],
              slicing: { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'closed' },
            },
            {
              id: 'Appointment.reason:PracticeReason',
              path: 'Appointment.reason',
              sliceName: 'PracticeReason',
              min: 1,
              max: '1',
              type: [{ code: 'CodeableReference' }],
              binding: { strength: 'required', valueSet: PRACTICE_SETTING_VS },
            },
          ],
        },
      };

      const validator = new SlicingValidator({ valueSetLoader: loader });
      const matched = await validator.validateSlicing(
        [{ concept: { coding: [{ system: DOCTORAL_SYSTEM, code: 'CHIR' }] } }],
        'Appointment.reason',
        profile,
        null,
        'Appointment.reason',
        'R5',
      );
      expect(matched).toEqual([]);

      const refOnly = await validator.validateSlicing(
        [{ reference: { reference: 'Condition/example' } }],
        'Appointment.reason',
        profile,
        null,
        'Appointment.reason',
        'R5',
      );
      expect(refOnly.some(i => i.code === 'profile-slice-closed-unmatched')).toBe(true);
    });

    it('discriminates choice-sliced child bindings (value[x]:valueCodeableConcept) and profiled Coding root bindings', async () => {
      const componentProfile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/ChoiceChildBindingSlice',
        name: 'ChoiceChildBindingSlice',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Observation',
        fhirVersion: '4.0.1',
        snapshot: {
          element: [
            { id: 'Observation', path: 'Observation', min: 0, max: '*' },
            {
              id: 'Observation.component',
              path: 'Observation.component',
              min: 1,
              max: '*',
              type: [{ code: 'BackboneElement' }],
              slicing: {
                discriminator: [{ type: 'pattern', path: 'value.ofType(CodeableConcept)' }],
                rules: 'closed',
              },
            },
            {
              id: 'Observation.component:SpecialtyFinding',
              path: 'Observation.component',
              sliceName: 'SpecialtyFinding',
              min: 1,
              max: '1',
              type: [{ code: 'BackboneElement' }],
            },
            {
              id: 'Observation.component:SpecialtyFinding.value[x]:valueCodeableConcept',
              path: 'Observation.component.value[x]',
              sliceName: 'valueCodeableConcept',
              min: 1,
              max: '1',
              type: [{ code: 'CodeableConcept' }],
              binding: { strength: 'required', valueSet: PRACTICE_SETTING_VS },
            },
          ],
        },
      };

      const extracted = await extractSlicingInfo('Observation.component', componentProfile, null, loader);
      expect(extracted?.slices[0]?.childBindingCodes?.get('value[x]:valueCodeableConcept')?.has(`${DOCTORAL_SYSTEM}|ALLG`)).toBe(true);

      const validator = new SlicingValidator({ valueSetLoader: loader });
      const validChoice = await validator.validateSlicing(
        [{ code: { text: 'finding' }, valueCodeableConcept: { coding: [{ system: DOCTORAL_SYSTEM, code: 'ALLG' }] } }],
        'Observation.component',
        componentProfile,
      );
      expect(validChoice).toEqual([]);

      const wrongChoiceArm = await validator.validateSlicing(
        [{ code: { text: 'finding' }, valueString: 'ALLG' }],
        'Observation.component',
        componentProfile,
      );
      expect(wrongChoiceArm.some(i => i.code === 'profile-slice-closed-unmatched')).toBe(true);

      const profiledCodingSD: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/PracticeSettingCoding',
        name: 'PracticeSettingCoding',
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        type: 'Coding',
        fhirVersion: '4.0.1',
        snapshot: {
          element: [
            {
              id: 'Coding',
              path: 'Coding',
              min: 0,
              max: '*',
              binding: { strength: 'required', valueSet: PRACTICE_SETTING_VS },
            },
          ],
        },
      };
      const hostProfile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/ProfiledCodingSliceHost',
        name: 'ProfiledCodingSliceHost',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Appointment',
        fhirVersion: '4.0.1',
        snapshot: {
          element: [
            { id: 'Appointment', path: 'Appointment', min: 0, max: '*' },
            {
              id: 'Appointment.specialty',
              path: 'Appointment.specialty',
              min: 1,
              max: '*',
              type: [{ code: 'CodeableConcept' }],
            },
            {
              id: 'Appointment.specialty.coding',
              path: 'Appointment.specialty.coding',
              min: 1,
              max: '*',
              type: [{ code: 'Coding' }],
              slicing: { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'closed' },
            },
            {
              id: 'Appointment.specialty.coding:Fachrichtung',
              path: 'Appointment.specialty.coding',
              sliceName: 'Fachrichtung',
              min: 1,
              max: '1',
              type: [{ code: 'Coding', profile: [profiledCodingSD.url] }],
            },
          ],
        },
      };

      const profileAwareValidator = new SlicingValidator({ valueSetLoader: loader });
      profileAwareValidator.setTypeProfileResolver(
        async (url: string) => (url === profiledCodingSD.url ? profiledCodingSD : null),
      );
      expect(
        await profileAwareValidator.validateSlicing(
          [{ system: DOCTORAL_SYSTEM, code: 'ALLG' }],
          'Appointment.specialty.coding',
          hostProfile,
        ),
      ).toEqual([]);
    });

    it('expands nested ValueSets whose leaf uses CodeSystem is-a hierarchy filters', async () => {
      const hierarchyCs: CodeSystem = {
        resourceType: 'CodeSystem',
        url: 'http://example.org/CodeSystem/dept-tree',
        content: 'complete',
        concept: [
          {
            code: 'MED',
            concept: [
              { code: 'INTM', concept: [{ code: 'CARD' }] },
              { code: 'DERM' },
            ],
          },
          { code: 'SURG' },
        ],
      };
      const csLoader = createResourceValueSetLoader(
        [
          {
            resourceType: 'ValueSet',
            url: 'http://example.org/ValueSet/parent-filter-vs',
            status: 'active',
            compose: { include: [{ valueSet: ['http://example.org/ValueSet/intm-branch-vs'] }] },
          },
          {
            resourceType: 'ValueSet',
            url: 'http://example.org/ValueSet/intm-branch-vs',
            status: 'active',
            compose: {
              include: [
                {
                  system: hierarchyCs.url,
                  filter: [{ property: 'concept', op: 'is-a', value: 'INTM' }],
                },
              ],
            },
          },
        ],
        [hierarchyCs],
      );

      const expanded = await expandSliceValueSetWithLoader('http://example.org/ValueSet/parent-filter-vs', csLoader);
      expect(expanded).toContain(`${hierarchyCs.url}|INTM`);
      expect(expanded).toContain(`${hierarchyCs.url}|CARD`);
      expect(expanded).not.toContain(`${hierarchyCs.url}|DERM`);
      expect(expanded).not.toContain(`${hierarchyCs.url}|SURG`);
    });
  });
});
