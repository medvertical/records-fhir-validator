import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyAdvisorRules, CANONICAL_URL_SANITY_RULES, normalizeCanonicalUrl } from '../advisor/advisor-rules.js';
import { resolveContextQuestionnaire } from '../core/context-questionnaire-resolution.js';
import { CodeSystemReferenceLookupCache, validateCodeSystemUrl, validateExternalCodeSystems } from '../core/executors/terminology-code-system-reference-rules.js';
import { detectKnownPackageForProfile } from '../package/package-profile-patterns.js';
import {
  codeSystemCanonicalCandidates,
  codeSystemIdentitiesEquivalent,
  normalizeCodeSystemIdentity,
} from '../validators/code-system-validation-evidence.js';
import { NarrativeValidator } from '../validators/narrative-validator.js';
import { withExampleUrlPackageScope } from '../validators/type-validator.js';
import { ValueSetCache } from '../validators/valueset-cache.js';
import {
  qualifiedExpansionMembership,
  snomedEditionVersionsCompatible,
} from '../validators/valueset-code-system-operations.js';
import type { CodeSystem, ValueSet } from '../validators/valueset-types.js';
import { ValueSetValidator } from '../validators/valueset-validator.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('r2-us-core-davinci-parity', () => {
  describe('US IG package auto-routing (package-profile-patterns)', () => {
    it.each([
      ['http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient|7.0.0', 'hl7.fhir.us.core'],
      ['http://hl7.org/fhir/us/carin-bb/StructureDefinition/C4BB-ExplanationOfBenefit-Inpatient-Institutional', 'hl7.fhir.us.carin-bb'],
      ['http://hl7.org/fhir/us/davinci-pas/StructureDefinition/profile-claim|2.1.0', 'hl7.fhir.us.davinci-pas'],
      ['http://hl7.org/fhir/us/davinci-pdex/StructureDefinition/pdex-member-match-in', 'hl7.fhir.us.davinci-pdex'],
      ['http://hl7.org/fhir/us/davinci-pdex-plan-net/StructureDefinition/plannet-PractitionerRole', 'hl7.fhir.us.davinci-pdex-plan-net'],
      ['http://hl7.org/fhir/us/davinci-crd/StructureDefinition/profile-appointment', 'hl7.fhir.us.davinci-crd'],
      ['http://hl7.org/fhir/us/davinci-dtr/StructureDefinition/dtr-std-questionnaire', 'hl7.fhir.us.davinci-dtr'],
      ['http://hl7.org/fhir/us/davinci-cdex/StructureDefinition/cdex-task-attachment-request', 'hl7.fhir.us.davinci-cdex'],
      ['http://hl7.org/fhir/us/davinci-hrex/StructureDefinition/hrex-coverage', 'hl7.fhir.us.davinci-hrex'],
      ['http://hl7.org/fhir/us/davinci-atr/StructureDefinition/atr-group', 'hl7.fhir.us.davinci-atr'],
      ['http://hl7.org/fhir/us/mcode/StructureDefinition/mcode-primary-cancer-condition', 'hl7.fhir.us.mcode'],
      ['http://hl7.org/fhir/us/qicore/StructureDefinition/qicore-patient', 'hl7.fhir.us.qicore'],
      ['http://hl7.org/fhir/us/ndh/StructureDefinition/ndh-Practitioner', 'hl7.fhir.us.ndh'],
      ['http://cts.nlm.nih.gov/fhir/ValueSet/2.16.840.1.114222.4.11.836', 'us.nlm.vsac'],
      ['http://phinvads.cdc.gov/fhir/ValueSet/2.16.840.1.114222.4.11.836', 'us.cdc.phinvads'],
    ])('auto-routes %s -> %s', (canonicalUrl, expectedPackageId) => {
      expect(detectKnownPackageForProfile(canonicalUrl)?.packageId).toBe(expectedPackageId);
    });
  });

  describe('US canonical system normalization & advisor rules', () => {
    it.each([
      ['http://snomed.info/sct/731000124108', 'http://snomed.info/sct'],
      ['https://snomed.info/sct/731000124108/version/20240901', 'http://snomed.info/sct'],
      ['https://www.ama-assn.org/go/cpt', 'http://www.ama-assn.org/go/cpt'],
      ['http://www.ama-assn.org/go/cpt/', 'http://www.ama-assn.org/go/cpt'],
      ['https://www.nlm.nih.gov/research/umls/rxnorm/', 'http://www.nlm.nih.gov/research/umls/rxnorm'],
      ['https://hl7.org/fhir/sid/icd-10-cm/', 'http://hl7.org/fhir/sid/icd-10-cm'],
      ['http://hl7.org/fhir/sid/icd-10-cm/', 'http://hl7.org/fhir/sid/icd-10-cm'],
      ['https://hl7.org/fhir/sid/cvx', 'http://hl7.org/fhir/sid/cvx'],
      ['http://hl7.org/fhir/sid/ndc/', 'http://hl7.org/fhir/sid/ndc'],
      ['https://www.cms.gov/Medicare/Coding/HCPCSReleaseCodeSets', 'http://www.cms.gov/Medicare/Coding/HCPCSReleaseCodeSets'],
      ['http://www.cms.gov/Medicare/Coding/HCPCSReleaseCodeSets/', 'http://www.cms.gov/Medicare/Coding/HCPCSReleaseCodeSets'],
      ['https://nucc.org/provider-taxonomy/', 'http://nucc.org/provider-taxonomy'],
      ['http://www.nubc.org/CodeSystem/TypeOfBill/', 'https://www.nubc.org/CodeSystem/TypeOfBill'],
      ['http://codesystem.x12.org/005010/1365/', 'https://codesystem.x12.org/005010/1365'],
    ])('normalizes US system URI %s -> %s', (inputUrl, expectedCanonical) => {
      const normalized = normalizeCanonicalUrl(inputUrl);
      expect(normalized.wasNormalized).toBe(true);
      expect(normalized.normalized).toBe(expectedCanonical);
    });

    it('leaves already-canonical US system URIs untouched', () => {
      for (const canonical of [
        'http://snomed.info/sct',
        'http://www.ama-assn.org/go/cpt',
        'http://www.nlm.nih.gov/research/umls/rxnorm',
        'http://hl7.org/fhir/sid/icd-10-cm',
        'http://hl7.org/fhir/sid/cvx',
        'http://hl7.org/fhir/sid/ndc',
        'http://www.cms.gov/Medicare/Coding/HCPCSReleaseCodeSets',
        'http://nucc.org/provider-taxonomy',
        'https://www.nubc.org/CodeSystem/TypeOfBill',
        'https://codesystem.x12.org/005010/1365',
      ]) {
        expect(normalizeCanonicalUrl(canonical)).toEqual({
          normalized: canonical,
          wasNormalized: false,
        });
      }
    });

    it('overrides unhelpful error text with actionable US canonical guidance via CANONICAL_URL_SANITY_RULES', () => {
      const applied = applyAdvisorRules([
        {
          severity: 'warning',
          aspect: 'terminology',
          code: 'terminology-codesystem-unresolvable',
          path: 'Condition.code.coding[0].system',
          message: "A definition for CodeSystem 'http://snomed.info/sct/731000124108' could not be found",
        },
        {
          severity: 'warning',
          aspect: 'terminology',
          code: 'terminology-codesystem-unresolvable',
          path: 'Procedure.code.coding[0].system',
          message: "Unknown CodeSystem URL: https://www.ama-assn.org/go/cpt",
        },
        {
          severity: 'warning',
          aspect: 'terminology',
          code: 'terminology-codesystem-unresolvable',
          path: 'Claim.item[0].category.coding[0].system',
          message: "Unknown CodeSystem URL: http://codesystem.x12.org/005010/1365",
        },
        {
          severity: 'warning',
          aspect: 'terminology',
          code: 'terminology-codesystem-unresolvable',
          path: 'ExplanationOfBenefit.supportingInfo[0].code.coding[0].system',
          message: "Unknown CodeSystem URL: http://www.nubc.org/CodeSystem/TypeOfBill",
        },
      ], CANONICAL_URL_SANITY_RULES);

      expect(applied.overriddenCount).toBe(4);
      expect(applied.resultIssues[0]?.message).toContain('Coding.version');
      expect(applied.resultIssues[1]?.message).toContain('http://www.ama-assn.org/go/cpt');
      expect(applied.resultIssues[2]?.message).toContain('https://codesystem.x12.org/');
      expect(applied.resultIssues[3]?.message).toContain('https://www.nubc.org/CodeSystem/');
    });
  });

  describe('Recognized US external licensed CodeSystems offline boundary', () => {
    it.each([
      'http://www.ama-assn.org/go/cpt',
      'http://www.nlm.nih.gov/research/umls/rxnorm',
      'http://hl7.org/fhir/sid/icd-10-cm',
      'http://hl7.org/fhir/sid/cvx',
      'http://hl7.org/fhir/sid/ndc',
      'http://www.cms.gov/Medicare/Coding/HCPCSReleaseCodeSets',
      'https://www.cms.gov/Medicare/Coding/HCPCSReleaseCodeSets',
      'https://www.cms.gov/Medicare/Coding/place-of-service-codes/Place_of_Service_Code_Set',
      'https://www.cms.gov/Medicare/Medicare-Fee-for-Service-Payment/ProspMedicareFeeSvcPmtGen/HIPPSCodes',
      'https://www.nubc.org/CodeSystem/TypeOfBill',
      'https://www.nubc.org/CodeSystem/RevenueCodes',
      'http://nucc.org/provider-taxonomy',
      'https://nahdo.org/sopt',
      'https://www.cdc.gov/nhsn/cdaportal/terminology/codesystem/hsloc.html',
      'http://www.ada.org/cdt',
      'http://cancerstaging.org',
      'http://ncicb.nci.nih.gov/xml/owl/EVS/Thesaurus.owl',
      'http://www.genenames.org',
      'http://www.ncbi.nlm.nih.gov/clinvar',
      'http://www.sequenceontology.org/',
      'https://www.usps.com/',
    ])('recognizes %s offline without emitting terminology-codesystem-unresolvable errors', async (systemUrl) => {
      expect(validateCodeSystemUrl(systemUrl)).toEqual({ valid: true });
      const cache = new ValueSetCache();
      const vsValidator = new ValueSetValidator(cache, undefined, []);
      vsValidator.setResolutionConfig({
        strategy: 'local-only',
        servers: [],
        serverDelegation: { expandValueSets: false, validateCodes: false, cacheResults: false, cacheTTLSeconds: 0 },
      });
      const issues = await validateExternalCodeSystems(
        [{ system: systemUrl, code: 'SAMPLE-1' }],
        'Claim.item[0].productOrService.coding',
        vsValidator,
        'R4',
        undefined,
        cache,
        new CodeSystemReferenceLookupCache(),
      );
      expect(issues.filter((issue) => issue.code === 'terminology-codesystem-unresolvable')).toEqual([]);
      expect(issues.filter((issue) => issue.severity === 'error')).toEqual([]);
    });
  });

  describe('SNOMED CT US Edition matching with us.nlm.vsac expansions', () => {
    it('matches undated SNOMED US Edition URI against dated US Edition release while rejecting mismatched dates or editions', () => {
      const usUndated = 'http://snomed.info/sct/731000124108';
      const usDated2024 = 'http://snomed.info/sct/731000124108/version/20240901';
      const usDated2023 = 'http://snomed.info/sct/731000124108/version/20230901';
      const intlDated = 'http://snomed.info/sct/900000000000207008/version/20240901';

      expect(snomedEditionVersionsCompatible('http://snomed.info/sct', usDated2024, usUndated)).toBe(true);
      expect(snomedEditionVersionsCompatible('http://snomed.info/sct', usUndated, usDated2024)).toBe(true);
      expect(snomedEditionVersionsCompatible('http://snomed.info/sct', usDated2024, usDated2024)).toBe(true);
      expect(snomedEditionVersionsCompatible('http://snomed.info/sct', usDated2024, usDated2023)).toBe(false);
      expect(snomedEditionVersionsCompatible('http://snomed.info/sct', intlDated, usUndated)).toBe(false);
      expect(snomedEditionVersionsCompatible('http://loinc.org', '2.77', '2.78')).toBe(false);
    });

    it('evaluates qualifiedExpansionMembership when a VSAC expansion carries a dated US Edition and coding uses undated US Edition', () => {
      const codeSystem: CodeSystem = {
        resourceType: 'CodeSystem',
        url: 'http://snomed.info/sct',
        version: 'http://snomed.info/sct/731000124108/version/20240901',
        status: 'active',
        content: 'fragment',
        caseSensitive: true,
        concept: [{ code: '44054006', display: 'Diabetes mellitus type 2 (disorder)' }],
      };
      const valueSet: ValueSet = {
        resourceType: 'ValueSet',
        url: 'http://cts.nlm.nih.gov/fhir/ValueSet/2.16.840.1.113883.3.464.1003.103.12.1001',
        status: 'active',
        expansion: {
          total: 1,
          contains: [
            {
              system: 'http://snomed.info/sct',
              version: 'http://snomed.info/sct/731000124108/version/20240901',
              code: '44054006',
              display: 'Diabetes mellitus type 2 (disorder)',
            },
          ],
        },
      };

      expect(
        qualifiedExpansionMembership(valueSet, codeSystem, '44054006', 'http://snomed.info/sct/731000124108'),
      ).toBe(true);
      expect(
        qualifiedExpansionMembership(valueSet, codeSystem, '99999999', 'http://snomed.info/sct/731000124108'),
      ).toBe(false);
      expect(
        qualifiedExpansionMembership(
          valueSet,
          codeSystem,
          '44054006',
          'http://snomed.info/sct/900000000000207008/version/20240901',
        ),
      ).toBeNull();
    });
  });

  describe('VSAC CDCREC alias & US Core OMB Race/Ethnicity parity', () => {
    it('maps http://cts.nlm.nih.gov/fhir/cs/cdcrec bidirectionally to urn:oid:2.16.840.1.113883.6.238', () => {
      const legacy = 'http://cts.nlm.nih.gov/fhir/cs/cdcrec';
      const canonical = 'urn:oid:2.16.840.1.113883.6.238';
      expect(normalizeCodeSystemIdentity(legacy)).toBe(canonical);
      expect(codeSystemIdentitiesEquivalent(legacy, canonical)).toBe(true);
      expect(codeSystemCanonicalCandidates(canonical)).toEqual(expect.arrayContaining([canonical, legacy]));
      expect(codeSystemCanonicalCandidates(legacy)).toEqual(expect.arrayContaining([legacy, canonical]));
    });

    it('validates US Core OMB race code against a synthetic VSAC 0.3.0 ValueSet using legacy cdcrec system', async () => {
      const store = createTempDir('r2-vsac-cdcrec-');
      const pkgDir = path.join(store, 'us.nlm.vsac#0.3.0', 'package');
      const vsPath = path.join(pkgDir, 'ValueSet-2.16.840.1.114222.4.11.836.json');
      const parentPath = path.join(pkgDir, 'ValueSet-omb-race-category.json');
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'us.nlm.vsac', version: '0.3.0' }));
      writeFileSync(vsPath, JSON.stringify({
        resourceType: 'ValueSet',
        url: 'http://cts.nlm.nih.gov/fhir/ValueSet/2.16.840.1.114222.4.11.836',
        version: '20121025',
        status: 'active',
        compose: {
          include: [{
            system: 'http://cts.nlm.nih.gov/fhir/cs/cdcrec',
            concept: [{ code: '2106-3', display: 'White' }],
          }],
        },
      }));
      writeFileSync(parentPath, JSON.stringify({
        resourceType: 'ValueSet',
        url: 'http://hl7.org/fhir/us/core/ValueSet/omb-race-category',
        version: '7.0.0',
        status: 'active',
        compose: {
          include: [{ valueSet: ['http://cts.nlm.nih.gov/fhir/ValueSet/2.16.840.1.114222.4.11.836'] }],
        },
      }));

      const cache = new ValueSetCache();
      const vsValidator = new ValueSetValidator(cache, undefined, [store]);
      vsValidator.setResolutionConfig({
        strategy: 'local-only',
        servers: [],
        serverDelegation: { expandValueSets: false, validateCodes: false, cacheResults: false, cacheTTLSeconds: 0 },
      });

      const validOutcome = await vsValidator.resolveCodeBindingForBinding(
        '2106-3',
        'urn:oid:2.16.840.1.113883.6.238',
        'http://hl7.org/fhir/us/core/ValueSet/omb-race-category',
        'required',
        'R4',
      );
      expect(validOutcome).toBe('valid');

      const invalidOutcome = await vsValidator.resolveCodeBindingForBinding(
        'INVALID-RACE',
        'urn:oid:2.16.840.1.113883.6.238',
        'http://hl7.org/fhir/us/core/ValueSet/omb-race-category',
        'required',
        'R4',
      );
      expect(invalidOutcome).toBe('invalid');
    });
  });

  describe('Bundle local narrative hyperlink anchor parity with HL7 Java Validator', () => {
    it('flags unresolved #ResourceType_id fragments in Bundle entry narratives unless defined in the entry narrative itself', () => {
      const validator = new NarrativeValidator();
      const enclosingBundle = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          { resource: { resourceType: 'Patient', id: 'cancer-patient-1' } },
          { resource: { resourceType: 'Condition', id: 'cond-1' } },
        ],
      };

      const selfAnchoredEntry = {
        resourceType: 'Condition',
        id: 'cond-1',
        text: {
          status: 'generated',
          div: '<div xmlns="http://www.w3.org/1999/xhtml"><a name="Patient_cancer-patient-1"></a><a href="#Patient_cancer-patient-1">See above</a></div>',
        },
      };
      expect(
        validator.validateNarrative(selfAnchoredEntry, 'Condition', enclosingBundle)
          .filter((issue) => issue.code === 'narrative-hyperlink-target-not-found'),
      ).toEqual([]);

      const externalBundleAnchorEntry = {
        resourceType: 'Condition',
        id: 'cond-1',
        text: {
          status: 'generated',
          div: '<div xmlns="http://www.w3.org/1999/xhtml"><a href="#Patient_cancer-patient-1">See above (Patient/cancer-patient-1)</a></div>',
        },
      };
      expect(
        validator.validateNarrative(externalBundleAnchorEntry, 'Condition', enclosingBundle)
          .filter((issue) => issue.code === 'narrative-hyperlink-target-not-found'),
      ).toHaveLength(1);
    });
  });

  describe('IG-pinned Questionnaire resolution isolation', () => {
    it('resolves unversioned Questionnaire from active pinned packageDirectories before scanning newer packages', async () => {
      const pinnedStore = createTempDir('r2-q-pinned-');
      const pinnedExampleDir = path.join(pinnedStore, 'hl7.fhir.us.core#6.1.0', 'package', 'example');
      mkdirSync(pinnedExampleDir, { recursive: true });
      writeFileSync(
        path.join(pinnedStore, 'hl7.fhir.us.core#6.1.0', 'package', 'package.json'),
        JSON.stringify({ name: 'hl7.fhir.us.core', version: '6.1.0', fhirVersions: ['4.0.1'] }),
      );
      writeFileSync(
        path.join(pinnedExampleDir, 'Questionnaire-r2-synthetic-hvs.json'),
        JSON.stringify({
          resourceType: 'Questionnaire',
          id: 'r2-synthetic-hvs',
          url: 'http://hl7.org/fhir/us/core/Questionnaire/r2-synthetic-hvs',
          version: '6.1.0',
          status: 'active',
          item: [{ linkId: '/88122-7', text: 'Original 6.1.0 wording', type: 'choice' }],
        }),
      );

      const response = {
        resourceType: 'QuestionnaireResponse',
        status: 'completed',
        questionnaire: 'http://hl7.org/fhir/us/core/Questionnaire/r2-synthetic-hvs',
        item: [{ linkId: '/88122-7', text: 'Original 6.1.0 wording' }],
      };

      const resolved = await withExampleUrlPackageScope(
        { packageDirectories: [pinnedStore], pinnedPackages: { 'hl7.fhir.us.core': '6.1.0' } },
        () => resolveContextQuestionnaire(response, undefined, { fhirVersion: 'R4' }),
      );

      expect(resolved).toMatchObject({
        resourceType: 'Questionnaire',
        version: '6.1.0',
      });
    });
  });
});
