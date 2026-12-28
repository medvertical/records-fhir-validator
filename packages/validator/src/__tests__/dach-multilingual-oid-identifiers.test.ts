import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getDefaultEngineValidationSettingsForVersion } from '@records-fhir/validation-types';
import { validateCodingHygiene } from '../core/executors/terminology-binding-dependency-pins.js';
import { CodeSystemReferenceLookupCache, validateCodeSystemReference, validateCodeSystemUrl, validateExternalCodeSystems } from '../core/executors/terminology-code-system-reference-rules.js';
import { TerminologyExecutor } from '../core/executors/terminology-executor.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { getValueAtPath } from '../core/validation-utils.js';
import { recordsValidator } from '../index.js';
import { attachCodeSystemSupplements, clearCodeSystemSupplementCache } from '../validators/codesystem-supplement-lookup.js';
import {
  AT_SVNR_SYSTEM,
  DE_ARGE_IKNR_SYSTEM,
  DE_GKV_KVNR_SYSTEM,
  DE_KBV_LANR_SYSTEM,
  DE_KZBV_ZANR_SYSTEM,
  DE_PKV_KVNR_SYSTEM,
  hasInvalidAtSvnrCheckDigit,
  hasInvalidIknrCheckDigit,
  hasInvalidKvnrCheckDigit,
  hasInvalidLanrCheckDigit,
  validateDachIdentifierCheckDigit,
} from '../validators/dach-identifier-validator.js';
import { canonicalsForCodeSystemOid, clearCodeSystemOidRegistryCache, extractValueSetSystemOidMappings, validateValueSetIncludeSystemOids } from '../validators/hl7-registrar-packages.js';
import { assessLocalDisplay, filterExpansionAuthorizedDisplayIssues, matchesValueSetComposeDisplay } from '../validators/terminology-api-cache.js';
import { ValueSetCache } from '../validators/valueset-cache.js';
import { ValueSetPackageLoader } from '../validators/valueset-package-loader.js';
import { ValueSetPackageResourceAccess } from '../validators/valueset-package-resource-access.js';
import { clearPackageCanonicalIndex } from '../validators/valueset-package-search.js';
import type { CodeSystem, ValueSet } from '../validators/valueset-types.js';
import { ValueSetValidator } from '../validators/valueset-validator.js';

describe('DACH-3: Multilingual CodeSystem supplements, ValueSet.compose designations & BCP-47 base-language matching', () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    clearCodeSystemSupplementCache();
    clearPackageCanonicalIndex();
    await Promise.all(tempRoots.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });

  async function createTempPackageStore(
    packages: Record<string, Array<{ filename: string; resource: Record<string, unknown>; indexMeta?: Record<string, unknown> }>>,
    withIndex = true,
  ): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), 'dach-tx-supp-'));
    tempRoots.push(root);
    for (const [pkgDirName, items] of Object.entries(packages)) {
      const packageDir = path.join(root, pkgDirName, 'package');
      await mkdir(packageDir, { recursive: true });
      const [name, version = '1.0.0'] = pkgDirName.split('#');
      await writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ name, version }));
      if (withIndex) {
        const files = items.map(item => ({
          filename: item.filename,
          resourceType: item.resource.resourceType,
          url: item.resource.url,
          version: item.resource.version,
          ...(item.indexMeta ?? {}),
        }));
        await writeFile(path.join(packageDir, '.index.json'), JSON.stringify({ files }));
      }
      await Promise.all(items.map(item =>
        writeFile(path.join(packageDir, item.filename), JSON.stringify(item.resource))));
    }
    return root;
  }

  it('matches base BCP-47 language tags (de, fr, it, rm) against regional designations while rejecting mismatched regions', () => {
    const baseSystem: CodeSystem = {
      resourceType: 'CodeSystem',
      url: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical',
      version: '1.0.0',
      language: 'en',
      content: 'complete',
      concept: [{ code: 'active', display: 'Active' }],
    };
    const chSupplement: CodeSystem = {
      resourceType: 'CodeSystem',
      url: 'http://fhir.ch/ig/ch-allergyintolerance/CodeSystem/allergyintolerance-clinical-supplement',
      version: '3.3.0',
      content: 'supplement',
      supplements: baseSystem.url,
      concept: [{
        code: 'active',
        display: 'Active',
        designation: [
          { language: 'de-CH', value: 'Aktiv' },
          { language: 'fr-CH', value: 'Actif' },
          { language: 'it-CH', value: 'Attiva' },
          { language: 'rm-CH', value: 'Activ' },
        ],
      }],
    };
    attachCodeSystemSupplements(baseSystem, [chSupplement]);
    const concept = baseSystem.concept![0]!;

    expect(assessLocalDisplay(baseSystem, concept, 'Aktiv', undefined).outcome).toBe('accepted');
    expect(assessLocalDisplay(baseSystem, concept, 'Aktiv', 'de-CH').outcome).toBe('accepted');
    expect(assessLocalDisplay(baseSystem, concept, 'Aktiv', 'de').outcome).toBe('accepted');
    expect(assessLocalDisplay(baseSystem, concept, 'Actif', 'fr-CH').outcome).toBe('accepted');
    expect(assessLocalDisplay(baseSystem, concept, 'Actif', 'fr').outcome).toBe('accepted');
    expect(assessLocalDisplay(baseSystem, concept, 'Attiva', 'it-CH').outcome).toBe('accepted');
    expect(assessLocalDisplay(baseSystem, concept, 'Attiva', 'it').outcome).toBe('accepted');
    expect(assessLocalDisplay(baseSystem, concept, 'Activ', 'rm').outcome).toBe('accepted');

    // German display under French resource language must remain a mismatch
    expect(assessLocalDisplay(baseSystem, concept, 'Aktiv', 'fr-CH')).toMatchObject({
      outcome: 'mismatch',
      displays: ['Actif'],
    });
    // Distinct regional sibling (de-DE requested vs only de-CH available) stays unverified rather than falsely accepted
    expect(assessLocalDisplay(baseSystem, concept, 'Aktiv', 'de-DE').outcome).toBe('unverified');
  });

  it('merges installed CodeSystem supplements (both IG-Publisher indexed and SUSHI index-less metadata) without false display errors', async () => {
    const clinicalCsUrl = 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical';
    const clinicalVsUrl = 'http://hl7.org/fhir/ValueSet/allergyintolerance-clinical';
    const root = await createTempPackageStore({
      'hl7.terminology.r4#7.0.1': [
        {
          filename: 'CodeSystem-allergyintolerance-clinical.json',
          indexMeta: { content: 'complete' },
          resource: {
            resourceType: 'CodeSystem',
            url: clinicalCsUrl,
            version: '1.0.1',
            language: 'en',
            content: 'complete',
            caseSensitive: true,
            concept: [
              { code: 'active', display: 'Active' },
              { code: 'inactive', display: 'Inactive' },
              { code: 'resolved', display: 'Resolved' },
            ],
          },
        },
        {
          filename: 'ValueSet-allergyintolerance-clinical.json',
          resource: {
            resourceType: 'ValueSet',
            url: clinicalVsUrl,
            version: '4.0.1',
            status: 'active',
            compose: { include: [{ system: clinicalCsUrl }] },
          },
        },
      ],
      // SUSHI-style .index.json without `content` or `supplements` fields
      'ch.fhir.ig.ch-term#3.3.0': [
        {
          filename: 'CodeSystem-allergyintolerance-clinical-supplement.json',
          resource: {
            resourceType: 'CodeSystem',
            url: 'http://fhir.ch/ig/ch-allergyintolerance/CodeSystem/allergyintolerance-clinical-supplement',
            version: '3.3.0',
            status: 'active',
            content: 'supplement',
            supplements: clinicalCsUrl,
            concept: [{
              code: 'active',
              display: 'Active',
              designation: [
                { language: 'de-CH', value: 'Aktiv' },
                { language: 'fr-CH', value: 'Actif' },
                { language: 'it-CH', value: 'Attiva' },
              ],
            }],
          },
        },
      ],
    });

    const cache = new ValueSetCache();
    const vsValidator = new ValueSetValidator(cache, undefined, [root]);
    vsValidator.setResolutionConfig({
      strategy: 'local-only',
      servers: [],
      serverDelegation: { expandValueSets: false, validateCodes: false, cacheResults: false, cacheTTLSeconds: 0 },
    });
    const executor = new TerminologyExecutor(vsValidator, cache);
    const structureDef: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://fhir.ch/ig/ch-allergyintolerance/StructureDefinition/ch-allergyintolerance',
      name: 'CHAllergyIntolerance',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'AllergyIntolerance',
      snapshot: {
        element: [
          { id: 'AllergyIntolerance', path: 'AllergyIntolerance' },
          {
            id: 'AllergyIntolerance.clinicalStatus',
            path: 'AllergyIntolerance.clinicalStatus',
            min: 0,
            max: '1',
            type: [{ code: 'CodeableConcept' }],
            binding: { strength: 'required', valueSet: clinicalVsUrl },
          },
        ],
      },
    };

    for (const [language, display] of [
      [undefined, 'Aktiv'],
      ['de-CH', 'Aktiv'],
      ['de', 'Aktiv'],
      ['fr-CH', 'Actif'],
      ['fr', 'Actif'],
      ['it-CH', 'Attiva'],
      ['it', 'Attiva'],
    ] as const) {
      const resource = {
        resourceType: 'AllergyIntolerance',
        ...(language ? { language } : {}),
        clinicalStatus: {
          coding: [{ system: clinicalCsUrl, code: 'active', display }],
        },
      };
      const issues = await executor.validate({
        resource,
        structureDef,
        getValueAtPath,
        fhirVersion: 'R4',
      });
      expect(issues.filter(i => i.code === 'terminology-display-mismatch' || i.code === 'terminology-display-unverified')).toEqual([]);
    }

    // Wrong display still triggers terminology-display-mismatch
    const wrongIssues = await executor.validate({
      resource: {
        resourceType: 'AllergyIntolerance',
        language: 'de',
        clinicalStatus: {
          coding: [{ system: clinicalCsUrl, code: 'active', display: 'Ungültig' }],
        },
      },
      structureDef,
      getValueAtPath,
      fhirVersion: 'R4',
    });
    expect(wrongIssues).toContainEqual(expect.objectContaining({
      code: 'terminology-display-mismatch',
      severity: 'error',
    }));
  });

  it('honors bound package ValueSet compose.include.concept.designation displays across TerminologyExecutor and filterExpansionAuthorizedDisplayIssues', async () => {
    const csUrl = 'http://example.ch/CodeSystem/reaction-substance';
    const vsUrl = 'http://fhir.ch/ig/ch-allergyintolerance/ValueSet/CHAllergyIntoleranceValueSet';
    const chValueSet: ValueSet = {
      resourceType: 'ValueSet',
      url: vsUrl,
      version: '3.3.0',
      status: 'active',
      compose: {
        include: [{
          system: csUrl,
          concept: [{
            code: '716186003',
            display: 'No known allergy (situation)',
            designation: [
              { language: 'de-CH', value: 'Keine bekannte Allergie' },
              { language: 'fr-CH', value: "pas d'allergie connue" },
              { language: 'it-CH', value: 'nessuna allergia nota' },
            ],
          }],
        }],
      },
    };

    expect(matchesValueSetComposeDisplay(chValueSet, {
      system: csUrl,
      code: '716186003',
      display: 'Keine bekannte Allergie',
    }, 'de')).toBe(true);

    expect(filterExpansionAuthorizedDisplayIssues([
      {
        id: '1',
        aspect: 'terminology',
        severity: 'error',
        code: 'terminology-display-mismatch',
        message: 'Mismatch',
        path: 'AllergyIntolerance.code.coding[0].display',
        details: { system: csUrl, code: '716186003', display: 'Keine bekannte Allergie' },
      },
    ], chValueSet, undefined)).toEqual([]);

    const root = await createTempPackageStore({
      'ch.fhir.ig.ch-term#3.3.0': [
        {
          filename: 'CodeSystem-reaction-substance.json',
          indexMeta: { content: 'complete' },
          resource: {
            resourceType: 'CodeSystem',
            url: csUrl,
            version: '1.0.0',
            language: 'en',
            content: 'complete',
            concept: [{ code: '716186003', display: 'No known allergy (situation)' }],
          },
        },
        {
          filename: 'ValueSet-CHAllergyIntoleranceValueSet.json',
          resource: chValueSet as unknown as Record<string, unknown>,
        },
      ],
    });

    const cache = new ValueSetCache();
    const vsValidator = new ValueSetValidator(cache, undefined, [root]);
    vsValidator.setResolutionConfig({
      strategy: 'local-only',
      servers: [],
      serverDelegation: { expandValueSets: false, validateCodes: false, cacheResults: false, cacheTTLSeconds: 0 },
    });
    const executor = new TerminologyExecutor(vsValidator, cache);
    const structureDef: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://fhir.ch/ig/ch-core/StructureDefinition/ch-core-allergyintolerance',
      name: 'CHCoreAllergyIntolerance',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'AllergyIntolerance',
      snapshot: {
        element: [
          { id: 'AllergyIntolerance', path: 'AllergyIntolerance' },
          {
            id: 'AllergyIntolerance.code',
            path: 'AllergyIntolerance.code',
            min: 0,
            max: '1',
            type: [{ code: 'CodeableConcept' }],
            binding: { strength: 'preferred', valueSet: vsUrl },
          },
        ],
      },
    };

    for (const language of [undefined, 'de-CH', 'de', 'fr', 'it'] as const) {
      const displayByLang = language === 'fr'
        ? "pas d'allergie connue"
        : language === 'it'
          ? 'nessuna allergia nota'
          : 'Keine bekannte Allergie';
      const issues = await executor.validate({
        resource: {
          resourceType: 'AllergyIntolerance',
          ...(language ? { language } : {}),
          code: { coding: [{ system: csUrl, code: '716186003', display: displayByLang }] },
        },
        structureDef,
        getValueAtPath,
        fhirVersion: 'R4',
      });
      expect(issues.filter(i => i.code === 'terminology-display-mismatch' || i.code === 'terminology-display-unverified')).toEqual([]);
    }
  });
});

describe('DACH-4: National OID <-> Canonical CodeSystem resolution, urn:oid: package filenames & DACH URL whitelist', () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    clearCodeSystemOidRegistryCache();
    clearPackageCanonicalIndex();
    await Promise.all(tempRoots.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });

  it.each([
    'http://fhir.de/CodeSystem/bfarm/ops',
    'http://fhir.de/CodeSystem/bfarm/icd-10-gm',
    'https://terminologieserver.bfarm.de/CodeSystem/example',
    'https://fhir.kbv.de/CodeSystem/KBV_CS_Base_Role_Care',
    'https://gematik.de/fhir/ti/CodeSystem/ti-organization-profession-oid',
    'http://fhir.abda.de/eRezeptAbgabedaten/CodeSystem/DAV-CS-ERP-ZusatzattributeGruppen',
    'https://termgit.elga.gv.at/CodeSystem/elga-medikationdarreichungsform',
    'https://fhir.hl7.at/elga/CodeSystem/example',
    'http://hl7.at/fhir/HL7ATCoreProfiles/4.0.1/CodeSystem/at-core-cs-iso-3166-1-alpha-3',
  ])('recognizes DACH CodeSystem URL %s without emitting terminology-codesystem-unresolvable', async systemUrl => {
    expect(validateCodeSystemUrl(systemUrl)).toEqual({ valid: true });
    const cache = new ValueSetCache();
    const vsValidator = new ValueSetValidator(cache, undefined, []);
    vsValidator.setResolutionConfig({
      strategy: 'local-only',
      servers: [],
      serverDelegation: { expandValueSets: false, validateCodes: false, cacheResults: false, cacheTTLSeconds: 0 },
    });
    const issues = await validateExternalCodeSystems(
      [{ system: systemUrl, code: '03752864' }],
      'Medication.code.coding',
      vsValidator,
      'R4',
      undefined,
      cache,
      new CodeSystemReferenceLookupCache(),
    );
    expect(issues.filter(i => i.code === 'terminology-codesystem-unresolvable')).toEqual([]);
  });

  it('strips urn:oid: prefix when loading CodeSystem-<oid>.json from unindexed packages', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'dach-oid-loader-'));
    tempRoots.push(root);
    const pkgDir = path.join(root, 'ch.fhir.ig.ch-term#3.3.0', 'package');
    await mkdir(pkgDir, { recursive: true });
    await writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'ch.fhir.ig.ch-term', version: '3.3.0' }));
    const oidUrl = 'urn:oid:2.16.756.5.30.1.127.3.10.10';
    await writeFile(
      path.join(pkgDir, 'CodeSystem-2.16.756.5.30.1.127.3.10.10.json'),
      JSON.stringify({
        resourceType: 'CodeSystem',
        id: '2.16.756.5.30.1.127.3.10.10',
        url: oidUrl,
        version: '3.3.0',
        content: 'complete',
        concept: [{ code: 'urn:che:epr:EPR_Unstructured_Document', display: 'EPR Unstructured Document' }],
      }),
    );

    const cache = new ValueSetCache();
    const loader = new ValueSetPackageLoader(cache, new ValueSetPackageResourceAccess([root]));
    const loaded = await loader.loadCodeSystem(oidUrl, '4');
    expect(loaded?.url).toBe(oidUrl);
    expect(loaded?.concept?.[0]?.code).toBe('urn:che:epr:EPR_Unstructured_Document');
  });

  it('indexes national CodeSystem.identifier OIDs and at-core-ext-valueset-systemoid across ValueSet.compose and Coding.system', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'dach-at-oid-'));
    tempRoots.push(root);
    const pkgDir = path.join(root, 'hl7.at.fhir.elga#1.0.0', 'package');
    await mkdir(pkgDir, { recursive: true });
    await writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'hl7.at.fhir.elga', version: '1.0.0' }));

    const elgaFormOid = 'urn:oid:1.2.40.0.34.5.40';
    const elgaFormCanonical = 'https://termgit.elga.gv.at/CodeSystem/elga-medikationdarreichungsform';
    const elgaAllergyOid = 'urn:oid:1.2.40.0.34.5.211';
    const elgaAllergyCanonical = 'https://termgit.elga.gv.at/CodeSystem/elga-allergiearten';
    const elgaFormVsUrl = 'https://termgit.elga.gv.at/ValueSet/elga-medikationdarreichungsform';

    const elgaFormVs = {
      resourceType: 'ValueSet',
      url: elgaFormVsUrl,
      version: '1.0.0',
      status: 'active',
      compose: {
        include: [{
          system: elgaFormCanonical,
          extension: [{
            url: 'http://hl7.at/fhir/HL7ATCoreProfiles/4.0.1/StructureDefinition/at-core-ext-valueset-systemoid',
            valueOid: elgaFormOid,
          }],
          concept: [{ code: 'TAB', display: 'Tablette' }],
        }],
      },
    };

    await writeFile(
      path.join(pkgDir, 'CodeSystem-elga-allergiearten.json'),
      JSON.stringify({
        resourceType: 'CodeSystem',
        url: elgaAllergyCanonical,
        version: '1.0.0',
        content: 'complete',
        identifier: [{ system: 'urn:ietf:rfc:3986', value: elgaAllergyOid }],
        concept: [{ code: 'ALG', display: 'Allergie' }],
      }),
    );
    await writeFile(
      path.join(pkgDir, 'ValueSet-elga-medikationdarreichungsform.json'),
      JSON.stringify(elgaFormVs),
    );
    await writeFile(
      path.join(pkgDir, '.index.json'),
      JSON.stringify({
        files: [
          { filename: 'CodeSystem-elga-allergiearten.json', resourceType: 'CodeSystem', url: elgaAllergyCanonical },
          { filename: 'ValueSet-elga-medikationdarreichungsform.json', resourceType: 'ValueSet', url: elgaFormVsUrl },
        ],
      }),
    );

    expect(extractValueSetSystemOidMappings(elgaFormVs).get(elgaFormOid)).toEqual(new Set([elgaFormCanonical]));
    expect(await canonicalsForCodeSystemOid(elgaFormOid, [root])).toEqual([elgaFormCanonical]);
    expect(await canonicalsForCodeSystemOid(elgaAllergyOid, [root])).toEqual([elgaAllergyCanonical]);

    // 1) ValueSet.compose OID -> canonical error diagnostic
    const badVsIssues = await validateValueSetIncludeSystemOids({
      resourceType: 'ValueSet',
      compose: { include: [{ system: elgaAllergyOid }, { system: elgaFormOid }] },
    }, [root]);
    expect(badVsIssues).toHaveLength(2);
    expect(badVsIssues[0]).toMatchObject({
      code: 'tx-valueset-compose-system-oid',
      severity: 'error',
      path: 'ValueSet.compose.include[0]',
      message: expect.stringContaining(elgaAllergyCanonical),
    });
    expect(badVsIssues[1]).toMatchObject({
      code: 'tx-valueset-compose-system-oid',
      severity: 'error',
      path: 'ValueSet.compose.include[1]',
      message: expect.stringContaining(elgaFormCanonical),
    });

    // 2) Coding.system OID -> canonical warning diagnostic + enriched binding suggestion
    const cache = new ValueSetCache();
    const vsValidator = new ValueSetValidator(cache, undefined, [root]);
    vsValidator.setResolutionConfig({
      strategy: 'local-only',
      servers: [],
      serverDelegation: { expandValueSets: false, validateCodes: false, cacheResults: false, cacheTTLSeconds: 0 },
    });
    const refIssues = await validateCodeSystemReference(
      { system: elgaFormOid, code: 'TAB' },
      'Medication.form.coding',
      0,
      true,
      'not-found',
      'R4',
      undefined,
      cache,
      new CodeSystemReferenceLookupCache(),
      vsValidator.getDefinitionLookup(),
    );
    expect(refIssues).toContainEqual(expect.objectContaining({
      code: 'terminology-code-system-oid-not-canonical',
      severity: 'warning',
      path: 'Medication.form.coding[0].system',
      details: expect.objectContaining({
        system: elgaFormOid,
        suggestedSystem: elgaFormCanonical,
      }),
    }));

    const executor = new TerminologyExecutor(vsValidator, cache);
    const medProfile: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.at/fhir/ELGA/StructureDefinition/at-elga-medication',
      name: 'AtElgaMedication',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Medication',
      snapshot: {
        element: [
          { id: 'Medication', path: 'Medication' },
          {
            id: 'Medication.form',
            path: 'Medication.form',
            min: 0,
            max: '1',
            type: [{ code: 'CodeableConcept' }],
            binding: { strength: 'required', valueSet: elgaFormVsUrl },
          },
        ],
      },
    };
    const medIssues = await executor.validate({
      resource: {
        resourceType: 'Medication',
        form: { coding: [{ system: elgaFormOid, code: 'TAB' }] },
      },
      structureDef: medProfile,
      getValueAtPath,
      fhirVersion: 'R4',
    });
    expect(medIssues).toContainEqual(expect.objectContaining({
      code: 'terminology-code-system-oid-not-canonical',
      severity: 'warning',
      path: 'Medication.form.coding[0].system',
      details: expect.objectContaining({ suggestedSystem: elgaFormCanonical }),
    }));
    const bindingIssue = medIssues.find(i => i.code === 'terminology-binding-required');
    expect(bindingIssue?.message).toContain(elgaFormCanonical);
    expect(bindingIssue?.details).toMatchObject({ suggestedSystem: elgaFormCanonical });
  });
});

describe('DACH-5: Statutory DACH identifier check-digit validators (default information, best-practice warning)', () => {
  describe('DE KVNR (§ 290 SGB V)', () => {
    it.each([
      'X110411319',
      'A123456780',
      'B234567895',
      'C345678908',
      'D456789013',
      'E567890127',
      'F678901231',
      'G789012344',
      'H890123459',
      'I901234562',
      'J012345677',
      'K123456781',
      'L234567896',
      'M345678909',
      'N456789014',
      'O567890128',
      'P678901232',
    ])('accepts valid official gematik KVNR %s', value => {
      expect(hasInvalidKvnrCheckDigit(value)).toBe(false);
      expect(validateDachIdentifierCheckDigit(DE_GKV_KVNR_SYSTEM, value)).toBeUndefined();
      expect(validateDachIdentifierCheckDigit(DE_PKV_KVNR_SYSTEM, value)).toBeUndefined();
    });

    it.each(['A123456789', 'X110411318', 'B234567890'])('flags invalid KVNR %s with default information severity and bestPractice marker', value => {
      expect(hasInvalidKvnrCheckDigit(value)).toBe(true);
      const issues = validateCodingHygiene({
        resourceType: 'Patient',
        identifier: [{ system: DE_GKV_KVNR_SYSTEM, value }],
      }, []);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'identifier-check-digit-invalid',
        severity: 'information',
        path: 'Patient.identifier[0].value',
        details: {
          system: DE_GKV_KVNR_SYSTEM,
          value,
          identifierKind: 'de-kvnr',
          reason: 'kvnr-check-digit',
          bestPractice: true,
        },
      });
    });

    it.each(['a123456789', 'A1234567890', '1234567890', 'A12345'])('leaves malformed KVNR %s to structural/profile regex rules', value => {
      expect(hasInvalidKvnrCheckDigit(value)).toBe(false);
    });
  });

  describe('DE LANR / ZANR (KBV § 75 Abs. 7 SGB V)', () => {
    it.each(['123456601', '999999900', '333333300', '000000000'])('accepts valid LANR/ZANR %s', value => {
      expect(hasInvalidLanrCheckDigit(value)).toBe(false);
      expect(validateDachIdentifierCheckDigit(DE_KBV_LANR_SYSTEM, value)).toBeUndefined();
      expect(validateDachIdentifierCheckDigit(DE_KZBV_ZANR_SYSTEM, value)).toBeUndefined();
    });

    it.each([
      [DE_KBV_LANR_SYSTEM, '123456901', 'de-lanr'],
      [DE_KZBV_ZANR_SYSTEM, '123456901', 'de-zanr'],
    ] as const)('flags invalid %s=%s as default information', (system, value, expectedKind) => {
      const issues = validateCodingHygiene({
        resourceType: 'Practitioner',
        identifier: [{ system, value }],
      }, []);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'identifier-check-digit-invalid',
        severity: 'information',
        path: 'Practitioner.identifier[0].value',
        details: { system, value, identifierKind: expectedKind, bestPractice: true },
      });
    });
  });

  describe('DE IKNR (§ 293 SGB V / ARGE-IK)', () => {
    it.each([
      '260326822',
      '260326855',
      '260120196',
      '109519005',
      '261101015',
      '104178397',
      '108028771',
      '103169760',
    ])('accepts real valid German IKNR %s with 0 false warnings', value => {
      expect(hasInvalidIknrCheckDigit(value)).toBe(false);
      expect(validateCodingHygiene({
        resourceType: 'Organization',
        identifier: [{ system: DE_ARGE_IKNR_SYSTEM, value }],
      }, [])).toEqual([]);
    });

    it('flags invalid IKNR 260326829 as default information (including nested assigner.identifier)', () => {
      expect(hasInvalidIknrCheckDigit('260326829')).toBe(true);
      const issues = validateCodingHygiene({
        resourceType: 'Patient',
        identifier: [{
          system: DE_GKV_KVNR_SYSTEM,
          value: 'X110411319',
          assigner: { identifier: { system: DE_ARGE_IKNR_SYSTEM, value: '260326829' } },
        }],
      }, []);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'identifier-check-digit-invalid',
        severity: 'information',
        path: 'Patient.identifier[0].assigner.identifier.value',
        details: { system: DE_ARGE_IKNR_SYSTEM, value: '260326829', identifierKind: 'de-iknr', bestPractice: true },
      });
    });
  });

  describe('AT SVNR (urn:oid:1.2.40.0.10.1.4.3.1)', () => {
    it('accepts valid 10-digit Austrian SVNR and rejects wrong check digit or mod-11 remainder 10', () => {
      // 1*3 + 2*7 + 3*9 + 1*5 + 0*8 + 0*4 + 1*2 + 8*1 + 0*6 = 3 + 14 + 27 + 5 + 0 + 0 + 2 + 8 + 0 = 59; 59 % 11 = 4 -> 1234100180
      expect(hasInvalidAtSvnrCheckDigit('1234100180')).toBe(false);
      expect(validateCodingHygiene({
        resourceType: 'Patient',
        identifier: [{ system: AT_SVNR_SYSTEM, value: '1234100180' }],
      }, [])).toEqual([]);

      // Corrupted 4th digit ('1239010180' from #7: 1*3+2*7+3*9+0*5+1*8+0*4+1*2+8*1+0*6 = 62, 62 % 11 = 7 != 9)
      const badDigitIssues = validateCodingHygiene({
        resourceType: 'Patient',
        identifier: [{ system: AT_SVNR_SYSTEM, value: '1239010180' }],
      }, []);
      expect(badDigitIssues).toHaveLength(1);
      expect(badDigitIssues[0]).toMatchObject({
        code: 'identifier-check-digit-invalid',
        severity: 'information',
        path: 'Patient.identifier[0].value',
        details: { system: AT_SVNR_SYSTEM, value: '1239010180', identifierKind: 'at-svnr', bestPractice: true },
      });

      // Remainder 10 is unassignable: 1*3 + 0*7 + 0*9 + 1*5 + 0*8 + 0*4 + 1*2 + 0*1 + 0*6 = 10 -> 10 % 11 = 10
      expect(hasInvalidAtSvnrCheckDigit('1000100100')).toBe(true);
    });

    it('emits information by default and escalates to warning under bestPracticeSeverity=warning through full recordsValidator validation', async () => {
      const resource = {
        resourceType: 'Patient',
        identifier: [
          { system: DE_GKV_KVNR_SYSTEM, value: 'A123456789' },
          { system: AT_SVNR_SYSTEM, value: '1239010180' },
        ],
      };
      const defaultIssues = await recordsValidator.validateRequest({
        resource,
        fhirVersion: 'R4',
      });
      const defaultCheckDigits = defaultIssues.filter(i => i.code === 'identifier-check-digit-invalid');
      expect(defaultCheckDigits).toHaveLength(2);
      expect(defaultCheckDigits.every(i => i.severity === 'information')).toBe(true);
      expect(defaultIssues.filter(i => i.severity === 'error')).toEqual([]);

      const strictIssues = await recordsValidator.validateRequest({
        resource,
        fhirVersion: 'R4',
        settings: {
          ...getDefaultEngineValidationSettingsForVersion('R4'),
          bestPracticeSeverity: 'warning',
        },
      });
      const strictCheckDigits = strictIssues.filter(i => i.code === 'identifier-check-digit-invalid');
      expect(strictCheckDigits).toHaveLength(2);
      expect(strictCheckDigits.every(i => i.severity === 'warning')).toBe(true);
      expect(strictIssues.filter(i => i.severity === 'error')).toEqual([]);
    }, 30_000);
  });
});
