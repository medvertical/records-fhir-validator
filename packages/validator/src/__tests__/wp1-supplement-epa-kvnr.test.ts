import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getDefaultEngineValidationSettingsForVersion } from '@records-fhir/validation-types';
import { validateCodingHygiene } from '../core/executors/terminology-binding-dependency-pins.js';
import { validateKnownLoincDisplays } from '../core/executors/terminology-code-system-result-issues.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { recordsValidator } from '../index.js';
import { validateParametersReferenceIssues } from '../reference/parameters-reference-validation.js';
import { extractReferences } from '../reference/reference-contained-validation.js';
import { governValidationIssues } from '../strictness/strictness-filter.js';
import { attachCodeSystemSupplements, clearCodeSystemSupplementCache } from '../validators/codesystem-supplement-lookup.js';
import { DE_GKV_KVNR_SYSTEM } from '../validators/dach-identifier-validator.js';
import {
  assessLocalDisplay,
  filterStructureContainedDisplayIssues,
  normalizeElementPathForBinding,
  rememberStructureBoundValueSets,
} from '../validators/terminology-api-cache.js';
import { ValueSetCache } from '../validators/valueset-cache.js';
import { validateCodeInLocalCodeSystem } from '../validators/valueset-code-system-operations.js';
import { ValueSetPackageLoader } from '../validators/valueset-package-loader.js';
import { ValueSetPackageResourceAccess } from '../validators/valueset-package-resource-access.js';
import { clearPackageCanonicalIndex } from '../validators/valueset-package-search.js';
import type { CodeSystem, ValueSet } from '../validators/valueset-types.js';

describe('WP-1: Supplement display semantics on not-present/fragment CodeSystems & Bundle path normalization', () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    clearCodeSystemSupplementCache();
    clearPackageCanonicalIndex();
    await Promise.all(tempRoots.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });

  it('proves positive matches from supplements on not-present/fragment CodeSystems but never exhaustive mismatches', () => {
    for (const content of ['not-present', 'fragment'] as const) {
      const loincBase: CodeSystem = {
        resourceType: 'CodeSystem',
        url: 'http://loinc.org',
        version: '2.77',
        language: 'en',
        content,
        concept: [{ code: '10160-0', display: 'History of Medication use Narrative' }],
      };
      const deSupplement: CodeSystem = {
        resourceType: 'CodeSystem',
        url: 'https://example.de/CodeSystem/loinc-de-supplement',
        version: '1.0.0',
        content: 'supplement',
        supplements: 'http://loinc.org',
        concept: [{
          code: '10160-0',
          designation: [{ language: 'de-DE', value: 'Medikationsanamnese - Freitext' }],
        }],
      };
      attachCodeSystemSupplements(loincBase, [deSupplement]);
      const concept = loincBase.concept![0]!;

      // Positive matches in both English base and German supplement are accepted.
      expect(assessLocalDisplay(loincBase, concept, 'Medikationsanamnese - Freitext', 'de-DE').outcome).toBe('accepted');
      expect(assessLocalDisplay(loincBase, concept, 'History of Medication use Narrative', undefined).outcome).toBe('accepted');

      // Non-supplement display on not-present/fragment base stays unverified (never exhaustive mismatch).
      const crossLang = assessLocalDisplay(loincBase, concept, 'History of Medication use Narrative', 'de');
      expect(crossLang.outcome).toBe('unverified');
      expect(crossLang.defaultMatch).toBe(true);

      const unknownDisplay = assessLocalDisplay(loincBase, concept, 'Other unrecognized LOINC synonym', 'de-DE');
      expect(unknownDisplay.outcome).toBe('unverified');
      expect(unknownDisplay.defaultMatch).toBeUndefined();
    }
  });

  it('returns warning display-unverified (not error display-mismatch) from validateCodeInLocalCodeSystem on fragment CodeSystems with attached supplements', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'wp1-frag-supp-'));
    tempRoots.push(root);

    const basePkg = path.join(root, 'example.loinc.fragment#1.0.0', 'package');
    const suppPkg = path.join(root, 'example.loinc.de-supp#1.0.0', 'package');
    await mkdir(basePkg, { recursive: true });
    await mkdir(suppPkg, { recursive: true });
    await writeFile(path.join(basePkg, 'package.json'), JSON.stringify({ name: 'example.loinc.fragment', version: '1.0.0' }));
    await writeFile(path.join(suppPkg, 'package.json'), JSON.stringify({ name: 'example.loinc.de-supp', version: '1.0.0' }));

    const snomedFragment = {
      resourceType: 'CodeSystem',
      url: 'http://snomed.info/sct',
      version: '20260101',
      language: 'en',
      content: 'fragment',
      caseSensitive: true,
      concept: [{ code: '73211009', display: 'Diabetes mellitus' }],
    };
    const snomedDeSupplement = {
      resourceType: 'CodeSystem',
      url: 'https://example.de/CodeSystem/snomed-de-supp',
      version: '1.0.0',
      content: 'supplement',
      supplements: 'http://snomed.info/sct',
      concept: [{
        code: '73211009',
        designation: [{ language: 'de-DE', value: 'Diabetes mellitus (Störung)' }],
      }],
    };
    await writeFile(path.join(basePkg, 'CodeSystem-sct-fragment.json'), JSON.stringify(snomedFragment));
    await writeFile(path.join(basePkg, '.index.json'), JSON.stringify({
      files: [{ filename: 'CodeSystem-sct-fragment.json', resourceType: 'CodeSystem', url: 'http://snomed.info/sct', version: '20260101', content: 'fragment' }],
    }));
    await writeFile(path.join(suppPkg, 'CodeSystem-sct-de-supp.json'), JSON.stringify(snomedDeSupplement));
    await writeFile(path.join(suppPkg, '.index.json'), JSON.stringify({
      files: [{ filename: 'CodeSystem-sct-de-supp.json', resourceType: 'CodeSystem', url: snomedDeSupplement.url, content: 'supplement', supplements: 'http://snomed.info/sct' }],
    }));

    const cache = new ValueSetCache();
    const packageLoader = new ValueSetPackageLoader(cache, new ValueSetPackageResourceAccess([root]));

    const accepted = await validateCodeInLocalCodeSystem(
      { cache, packageLoader },
      '73211009',
      'http://snomed.info/sct',
      'Diabetes mellitus (Störung)',
      'R4',
      '20260101',
      'de-DE',
    );
    expect(accepted?.valid).toBe(true);
    expect(accepted?.issues ?? []).toEqual([]);

    const unverified = await validateCodeInLocalCodeSystem(
      { cache, packageLoader },
      '73211009',
      'http://snomed.info/sct',
      'Zuckerkrankheit',
      'R4',
      '20260101',
      'de-DE',
    );
    expect(unverified?.valid).toBe(true);
    expect(unverified?.reason).toBe('display-unverified');
    expect(unverified?.issues).toEqual([expect.objectContaining({
      severity: 'warning',
      code: 'display-unverified',
    })]);
  });

  it('strips Bundle.entry[i].resource/*Type/id*/ prefixes in normalizeElementPathForBinding and filters bound ValueSet displays inside Bundles', () => {
    expect(normalizeElementPathForBinding(
      'Bundle.entry[0].resource/*Composition/UC1-Composition1*/.section[0].code.coding[0].display',
    )).toBe('Composition.section.code.coding.display');
    expect(normalizeElementPathForBinding(
      'Bundle.entry[0].resource/*Bundle/outer*/.entry[2].resource/*Composition/inner*/.type.coding[0].display',
    )).toBe('Composition.type.coding.display');
    expect(normalizeElementPathForBinding(
      'Bundle.entry[1].resource.type.coding[0].display',
    )).toBe('type.coding.display');

    const compositionSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://fhir.ch/ig/ch-ips/StructureDefinition/ch-ips-composition',
      name: 'ChIpsComposition',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Composition',
      snapshot: { element: [{ id: 'Composition', path: 'Composition' }] },
    };
    const boundVs: ValueSet = {
      resourceType: 'ValueSet',
      url: 'http://example.ch/ValueSet/ips-sections',
      status: 'active',
      compose: {
        include: [{
          system: 'http://loinc.org',
          concept: [{
            code: '10160-0',
            display: 'History of Medication use Narrative',
            designation: [{ language: 'de-CH', value: 'Medikationsanamnese - Freitext' }],
          }],
        }],
      },
    };
    rememberStructureBoundValueSets(compositionSd, 'Composition.section.code', [boundVs]);

    const filtered = filterStructureContainedDisplayIssues([
      {
        id: 'bundle-disp-1',
        aspect: 'terminology',
        severity: 'error',
        code: 'terminology-display-mismatch',
        message: 'Mismatch',
        path: 'Bundle.entry[0].resource/*Composition/UC1-Composition1*/.section[0].code.coding[0].display',
        details: {
          system: 'http://loinc.org',
          code: '10160-0',
          display: 'History of Medication use Narrative',
        },
      },
      {
        id: 'bundle-disp-2',
        aspect: 'terminology',
        severity: 'error',
        code: 'terminology-display-mismatch',
        message: 'Mismatch',
        path: 'Bundle.entry[0].resource.section[0].code.coding[0].display',
        details: {
          system: 'http://loinc.org',
          code: '10160-0',
          display: 'Medikationsanamnese - Freitext',
        },
      },
    ], compositionSd);

    expect(filtered).toEqual([]);
  });

  it('emits warning (not error) for valid default-language English LOINC displays on de-CH Composition resources while keeping truly invalid displays as errors', () => {
    const validEnglishOnDeCh = validateKnownLoincDisplays({
      resourceType: 'Composition',
      language: 'de-CH',
      type: { coding: [{ system: 'http://loinc.org', code: '60591-5', display: 'Patient summary Document' }] },
      section: [
        { code: { coding: [{ system: 'http://loinc.org', code: '10160-0', display: 'History of Medication use Narrative' }] } },
        { code: { coding: [{ system: 'http://loinc.org', code: '48765-2', display: 'Allergies and adverse reactions Document' }] } },
      ],
    });
    expect(validEnglishOnDeCh).toHaveLength(3);
    expect(validEnglishOnDeCh.every(issue => issue.severity === 'warning')).toBe(true);

    const bogusDisplayOnDeCh = validateKnownLoincDisplays({
      resourceType: 'Composition',
      language: 'de-CH',
      type: { coding: [{ system: 'http://loinc.org', code: '60591-5', display: 'Not A Real LOINC Display' }] },
    });
    expect(bogusDisplayOnDeCh).toHaveLength(1);
    expect(bogusDisplayOnDeCh[0]?.severity).toBe('error');
  });
});

describe('WP-1: ePA 3.0 eMP Parameters reference validation', () => {
  const epaOutputParameters = {
    resourceType: 'Parameters',
    id: 'example-epa-op-emp-entry-output-parameters-1',
    meta: {
      profile: ['https://gematik.de/fhir/epa-medication/StructureDefinition/epa-op-emp-entry-output-parameters|1.3.0'],
    },
    parameter: [
      {
        name: 'empEntry',
        resource: {
          resourceType: 'MedicationRequest',
          id: '71b66f1b-8032-4886-b7bf-e775daee22fb',
          extension: [{
            url: 'https://gematik.de/fhir/epa-medication/StructureDefinition/emp-origin-medication-extension',
            valueReference: { reference: 'Medication/13c66845-d0ce-43e1-9b0b-884cbbe8df7f' },
          }],
          medicationReference: { reference: 'Medication/fc7b28e8-05ac-4ac8-86d7-7677d9c6134e' },
        },
      },
      {
        name: 'relatedActivity',
        resource: {
          resourceType: 'Provenance',
          id: '8faa45dd-b2dc-4a80-8956-94aeab1db04b',
          target: [
            { reference: 'MedicationRequest/173439a1-40ee-4b61-bb8c-aab3f5a1af10/_history/2' },
          ],
          agent: [{
            who: { reference: 'Organization/450a9511-53e5-4af7-be36-a18444bb8dd2' },
          }],
        },
      },
    ],
  };

  it('allows server-resident RESTful relative references in ePA 3.0 eMP operation Parameters', async () => {
    const refs = extractReferences(epaOutputParameters, 'Parameters');
    const issues = await validateParametersReferenceIssues(epaOutputParameters, 'Parameters', refs);
    expect(issues.filter(i => i.code === 'reference-parameters-unresolved')).toEqual([]);
  });

  it('still emits error for unresolved urn:uuid:, urn:oid:, and explicit local-aggregation paths in operation Parameters', async () => {
    const withUrns = {
      resourceType: 'Parameters',
      meta: {
        profile: ['https://gematik.de/fhir/epa-medication/StructureDefinition/epa-op-add-emp-entry-input-parameters|1.3.0'],
      },
      parameter: [
        {
          name: 'empEntry',
          resource: {
            resourceType: 'MedicationRequest',
            id: 'mr-1',
            medicationReference: { reference: 'Medication/server-resident-med' },
            subject: { reference: 'urn:uuid:3b1b7c7e-5f8a-4b38-9d8e-0f0a7f3d1c11' },
            requester: { reference: 'urn:oid:1.2.276.0.76.4.8' },
          },
        },
      ],
    };

    const refs = extractReferences(withUrns, 'Parameters');
    const issues = await validateParametersReferenceIssues(withUrns, 'Parameters', refs);
    const unresolvedRefs = issues
      .filter(i => i.code === 'reference-parameters-unresolved' && i.severity === 'error')
      .map(i => (i.details as Record<string, unknown> | undefined)?.reference);
    expect(unresolvedRefs).toEqual([
      'urn:uuid:3b1b7c7e-5f8a-4b38-9d8e-0f0a7f3d1c11',
      'urn:oid:1.2.276.0.76.4.8',
    ]);

    const bundledIssues = await validateParametersReferenceIssues(
      withUrns,
      'Parameters',
      refs,
      undefined,
      { requiredLocalPaths: new Set(['Parameters.parameter[0].resource.medicationReference']) },
    );
    const bundledRefs = bundledIssues
      .filter(i => i.code === 'reference-parameters-unresolved' && i.severity === 'error')
      .map(i => (i.details as Record<string, unknown> | undefined)?.reference);
    expect(bundledRefs).toEqual([
      'Medication/server-resident-med',
      'urn:uuid:3b1b7c7e-5f8a-4b38-9d8e-0f0a7f3d1c11',
      'urn:oid:1.2.276.0.76.4.8',
    ]);
  });
});

describe('WP-1: Statutory DACH identifier check-digit default severity vs best-practice escalation', () => {
  const kbvSyntheticPatient = {
    resourceType: 'Patient',
    id: '40acd463-b25d-4ede-8b1f-2b0994f29aa5',
    identifier: [{ system: DE_GKV_KVNR_SYSTEM, value: 'X234567890' }],
  };

  it('emits information by default for synthetic KBV KVNR X234567890 and escalates to warning under bestPracticeSeverity=warning', async () => {
    const rawIssues = validateCodingHygiene(kbvSyntheticPatient, []);
    expect(rawIssues).toHaveLength(1);
    expect(rawIssues[0]).toMatchObject({
      code: 'identifier-check-digit-invalid',
      severity: 'information',
      path: 'Patient.identifier[0].value',
      details: expect.objectContaining({
        system: DE_GKV_KVNR_SYSTEM,
        value: 'X234567890',
        bestPractice: true,
      }),
    });

    const defaultGoverned = governValidationIssues(rawIssues, {});
    expect(defaultGoverned.resultIssues[0]?.severity).toBe('information');

    const strictGoverned = governValidationIssues(rawIssues, { bestPracticeSeverity: 'warning' });
    expect(strictGoverned.resultIssues[0]?.severity).toBe('warning');

    const fullDefault = await recordsValidator.validateRequest({
      resource: kbvSyntheticPatient,
      fhirVersion: 'R4',
    });
    expect(fullDefault.filter(i => i.code === 'identifier-check-digit-invalid').map(i => i.severity)).toEqual(['information']);

    const fullBestPractice = await recordsValidator.validateRequest({
      resource: kbvSyntheticPatient,
      fhirVersion: 'R4',
      settings: {
        ...getDefaultEngineValidationSettingsForVersion('R4'),
        bestPracticeSeverity: 'warning',
      },
    });
    expect(fullBestPractice.filter(i => i.code === 'identifier-check-digit-invalid').map(i => i.severity)).toEqual(['warning']);
  });
});
