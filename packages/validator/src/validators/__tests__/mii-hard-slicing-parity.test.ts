/**
 * Isolated parity and regression tests for hard MII slicing, nested extension,
 * and snapshot-proof cases (MII-5 in docs/product/mii-conformance-scope.md and
 * R01 in docs/internal/research/issue-quality-maximization-2026-11-10.md).
 */
import { describe, expect, it, vi } from 'vitest';
import type { ValidationIssue } from '@records-fhir/validation-types';
import type { ElementDefinition, StructureDefinition } from '../../core/structure-definition-types';
import { getValueAtPath } from '../../core/validation-utils';
import { ExtensionValidator } from '../extension-validator';
import { extractSlicingInfo } from '../slice-info-extractor';
import { SlicingValidator } from '../slicing-validator';
import type { ValueSetLoaderLike } from '../slice-types';
import fixture from '../__fixtures__/slicing-mii-hard-fixtures-metadata.json';

interface MiiHardFixture {
  consent: StructureDefinition;
  domainReference: StructureDefinition;
  pathoComposition: StructureDefinition;
  fallKontakt: StructureDefinition;
  entlassungsgrund: StructureDefinition;
  medikationsliste: StructureDefinition;
}

const miiFixture = fixture as unknown as MiiHardFixture;

function createMockValueSetLoader(valueSets: Record<string, string[]>): ValueSetLoaderLike {
  return {
    loadValueSet: async (url: string) => valueSets[url] ?? null,
  };
}

function createExtensionValidator(definitions: Record<string, StructureDefinition>): ExtensionValidator {
  const loader = {
    loadProfile: vi.fn(async (url: string) => definitions[url] ?? null),
    pinProfileReference: vi.fn(async (url: string) => url),
  };
  return new ExtensionValidator(
    loader as never,
    { validate: vi.fn().mockResolvedValue([]) } as never,
    { validate: vi.fn().mockResolvedValue([]), validateBinding: vi.fn().mockResolvedValue([]) } as never,
    { validate: vi.fn().mockReturnValue([]) } as never,
  );
}

function stripSnapshotToDifferential(sd: StructureDefinition): StructureDefinition {
  const elements = (sd.snapshot?.element ?? []).map(element => ({ ...element }));
  return {
    ...sd,
    snapshot: undefined,
    differential: { element: elements },
  };
}

function codesOf(issues: ValidationIssue[]): string[] {
  return issues.map(issue => issue.code ?? '');
}

describe('MII R01 Consent and Patho published slicing parity', () => {
  it('matches HAPI oracle behavior on Consent.category (consent-nominal vs counterexample)', async () => {
    const validator = new SlicingValidator({ valueSetLoader: null });
    const consentNominal = {
      resourceType: 'Consent',
      category: [
        { coding: [{ system: 'http://loinc.org', code: '57016-8' }] },
        {
          coding: [{
            system: 'https://www.medizininformatik-initiative.de/fhir/modul-consent/CodeSystem/mii-cs-consent-version-modules',
            code: '2.16.840.1.113883.3.1937.777.24.2.184',
          }],
        },
      ],
    };
    const consentCounterexample = {
      resourceType: 'Consent',
      category: [
        { coding: [{ system: 'https://example.test/other-category', code: '57016-8' }] },
        {
          coding: [{
            system: 'https://example.test/other-category',
            code: '2.16.840.1.113883.3.1937.777.24.2.184',
          }],
        },
      ],
    };

    const nominalIssues = await validator.validateSlicing(
      consentNominal.category,
      'Consent.category',
      miiFixture.consent,
      undefined,
      undefined,
      'R4',
      consentNominal,
      'Consent.category',
    );
    const sliceEvalErrors = nominalIssues.filter(i => i.code === 'profile-slice-validation-error');
    expect(sliceEvalErrors).toHaveLength(4);
    expect(codesOf(nominalIssues)).not.toContain('profile-slice-min-cardinality');

    const unresolvedLoaderValidator = new SlicingValidator({
      valueSetLoader: createMockValueSetLoader({}),
    });
    const unresolvedIssues = await unresolvedLoaderValidator.validateSlicing(
      consentNominal.category,
      'Consent.category',
      miiFixture.consent,
      undefined,
      undefined,
      'R4',
      consentNominal,
      'Consent.category',
    );
    expect(codesOf(unresolvedIssues)).toContain('profile-slice-validation-incomplete');

    const counterIssues = await validator.validateSlicing(
      consentCounterexample.category,
      'Consent.category',
      miiFixture.consent,
      undefined,
      undefined,
      'R4',
      consentCounterexample,
      'Consent.category',
    );
    expect(counterIssues.filter(i => i.code === 'profile-slice-min-cardinality')).toHaveLength(2);
    expect(counterIssues.filter(i => i.code === 'profile-slice-open-unmatched')).toHaveLength(2);
  });

  it('verifies required Consent.category:resultType binding when ValueSet is resolved', async () => {
    const validator = new SlicingValidator({
      valueSetLoader: createMockValueSetLoader({
        'http://fhir.de/ConsentManagement/ValueSet/ResultType': ['http://fhir.de/ConsentManagement/CodeSystem/ResultType|opt-in'],
      }),
    });
    const info = await extractSlicingInfo('Consent.category', miiFixture.consent, async () => null, createMockValueSetLoader({
      'http://fhir.de/ConsentManagement/ValueSet/ResultType': ['http://fhir.de/ConsentManagement/CodeSystem/ResultType|opt-in'],
    }));
    const resultTypeSlice = info.slices.find(slice => slice.sliceName === 'resultType');
    expect(resultTypeSlice?.undiscriminated).not.toBe(true);
    expect(resultTypeSlice?.bindingCodes?.size).toBe(1);

    const issues = await validator.validateSlicing(
      [{ coding: [{ system: 'http://fhir.de/ConsentManagement/CodeSystem/ResultType', code: 'opt-in' }] }],
      'Consent.category',
      miiFixture.consent,
    );
    expect(codesOf(issues)).not.toContain('profile-slice-validation-incomplete');
  });

  it('matches HAPI oracle behavior on Patho Composition.category.coding (nominal vs counterexample)', async () => {
    const validator = new SlicingValidator({ valueSetLoader: null });
    const nominalCoding = [{ system: 'http://ihe-d.de/CodeSystems/IHEXDSclassCode', code: 'BEF' }];
    const counterCoding = [{ system: 'https://example.test/other-category', code: 'BEF' }];

    const nominalIssues = await validator.validateSlicing(
      nominalCoding,
      'Composition.category.coding',
      miiFixture.pathoComposition,
    );
    expect(nominalIssues.filter(i => i.code === 'profile-slice-validation-error')).toHaveLength(1);
    expect(codesOf(nominalIssues)).not.toContain('profile-slice-open-unmatched');

    const counterIssues = await validator.validateSlicing(
      counterCoding,
      'Composition.category.coding',
      miiFixture.pathoComposition,
    );
    expect(counterIssues.filter(i => i.code === 'profile-slice-validation-error')).toHaveLength(1);
    expect(counterIssues.filter(i => i.code === 'profile-slice-open-unmatched')).toHaveLength(1);
  });

  it('avoids false undiscriminated errors when only differential metadata is supplied', async () => {
    const differentialConsent = stripSnapshotToDifferential(miiFixture.consent);
    const differentialInfo = await extractSlicingInfo('Consent.category', differentialConsent, async () => null, null);
    expect(differentialInfo.slices.some(slice => slice.undiscriminated)).toBe(false);
  });
});

describe('MII-5 hard slicing and nested extension parity', () => {
  it('validates Fall-Kontakt Encounter.identifier and Encounter.type slices', async () => {
    const validator = new SlicingValidator({
      valueSetLoader: createMockValueSetLoader({
        'http://fhir.de/ValueSet/kontaktebene-de': ['http://fhir.de/CodeSystem/Kontaktebene|einrichtungskontakt'],
        'http://fhir.de/ValueSet/kontaktart-de': ['http://fhir.de/CodeSystem/kontaktart-de|normalstationaer'],
      }),
    });

    const validEncounter = {
      resourceType: 'Encounter',
      identifier: [{
        type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: 'VN' }] },
        system: 'https://www.charite.de/fhir/sid/aufnahmenummer',
        value: 'E0',
      }],
      type: [
        { coding: [{ system: 'http://fhir.de/CodeSystem/Kontaktebene', code: 'einrichtungskontakt' }] },
        { coding: [{ system: 'http://fhir.de/CodeSystem/kontaktart-de', code: 'normalstationaer' }] },
      ],
    };

    const identifierIssues = await validator.validateSlicing(
      validEncounter.identifier,
      'Encounter.identifier',
      miiFixture.fallKontakt,
    );
    expect(identifierIssues).toEqual([]);

    const wrongIdentifierIssues = await validator.validateSlicing(
      [{
        type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: 'MR' }] },
        system: 'https://www.charite.de/fhir/sid/aufnahmenummer',
        value: 'E0',
      }],
      'Encounter.identifier',
      miiFixture.fallKontakt,
    );
    expect(codesOf(wrongIdentifierIssues)).toContain('profile-slice-open-unmatched');

    const validTypeIssues = await validator.validateSlicing(
      validEncounter.type,
      'Encounter.type',
      miiFixture.fallKontakt,
    );
    expect(validTypeIssues).toEqual([]);

    const duplicateKontaktebeneIssues = await validator.validateSlicing(
      [validEncounter.type[0], validEncounter.type[0]],
      'Encounter.type',
      miiFixture.fallKontakt,
    );
    expect(codesOf(duplicateKontaktebeneIssues)).toContain('profile-slice-max-cardinality');
  });

  it('validates Fall-Kontakt Entlassungsgrund and Consent DomainReference nested sub-extensions', async () => {
    const entlassungUrl = 'http://fhir.de/StructureDefinition/Entlassungsgrund';
    const domainRefUrl = 'http://fhir.de/ConsentManagement/StructureDefinition/DomainReference';
    const hostEncounterProfile: StructureDefinition = {
      ...miiFixture.fallKontakt,
      snapshot: {
        element: [
          ...(miiFixture.fallKontakt.snapshot?.element ?? []),
          {
            id: 'Encounter.hospitalization.dischargeDisposition.extension:Entlassungsgrund',
            path: 'Encounter.hospitalization.dischargeDisposition.extension',
            sliceName: 'Entlassungsgrund',
            min: 0,
            max: '1',
            type: [{ code: 'Extension', profile: [entlassungUrl] }],
          } as ElementDefinition,
        ],
      },
    };
    const hostConsentProfile: StructureDefinition = {
      ...miiFixture.consent,
      snapshot: {
        element: [
          ...(miiFixture.consent.snapshot?.element ?? []),
        ],
      },
    };

    const extensionValidator = createExtensionValidator({
      [entlassungUrl]: miiFixture.entlassungsgrund,
      [domainRefUrl]: miiFixture.domainReference,
    });

    const validEncounter = {
      resourceType: 'Encounter',
      hospitalization: {
        dischargeDisposition: {
          extension: [{
            url: entlassungUrl,
            extension: [
              { url: 'ErsteUndZweiteStelle', valueCoding: { system: 'http://fhir.de/CodeSystem/dkgev/EntlassungsgrundErsteUndZweiteStelle', code: '01' } },
              { url: 'DritteStelle', valueCoding: { system: 'http://fhir.de/CodeSystem/dkgev/EntlassungsgrundDritteStelle', code: '1' } },
            ],
          }],
        },
      },
    };
    const validExtIssues = await extensionValidator.validateExtensions(validEncounter, hostEncounterProfile, {
      resource: validEncounter,
      profileSD: hostEncounterProfile,
      strictMode: false,
      fhirVersion: 'R4',
      profileUrl: hostEncounterProfile.url,
      getValueAtPath: (value, path) => getValueAtPath(value, path),
    });
    expect(validExtIssues.filter(i => i.severity === 'error')).toEqual([]);

    const invalidSubExtEncounter = {
      resourceType: 'Encounter',
      hospitalization: {
        dischargeDisposition: {
          extension: [{
            url: entlassungUrl,
            extension: [{ url: 'invalidSub', valueString: 'bad' }],
          }],
        },
      },
    };
    const invalidExtIssues = await extensionValidator.validateExtensions(invalidSubExtEncounter, hostEncounterProfile, {
      resource: invalidSubExtEncounter,
      profileSD: hostEncounterProfile,
      strictMode: false,
      fhirVersion: 'R4',
      profileUrl: hostEncounterProfile.url,
      getValueAtPath: (value, path) => getValueAtPath(value, path),
    });
    expect(codesOf(invalidExtIssues)).toContain('profile-extension-subextension-invalid');

    const invalidDomainRefConsent = {
      resourceType: 'Consent',
      extension: [{
        url: domainRefUrl,
        extension: [{ url: 'invalidDomSub', valueString: 'bad' }],
      }],
    };
    const domainIssues = await extensionValidator.validateExtensions(invalidDomainRefConsent, hostConsentProfile, {
      resource: invalidDomainRefConsent,
      profileSD: hostConsentProfile,
      strictMode: false,
      fhirVersion: 'R4',
      profileUrl: hostConsentProfile.url,
      getValueAtPath: (value, path) => getValueAtPath(value, path),
    });
    expect(codesOf(domainIssues)).toContain('profile-extension-subextension-invalid');
    expect(codesOf(domainIssues)).toContain('profile-extension-min-cardinality');
  });

  it('validates Medikationsliste List.code.coding required medCode and contextCode slices', async () => {
    const validator = new SlicingValidator({
      valueSetLoader: createMockValueSetLoader({
        'https://www.medizininformatik-initiative.de/fhir/core/modul-medikation/ValueSet/fallkontext': [
          'http://ihe-d.de/CodeSystems/FallkontextBeiDokumentenerstellung|E200',
        ],
      }),
    });

    const validCodings = [
      { system: 'http://terminology.hl7.org/CodeSystem/list-example-use-codes', code: 'medications' },
      { system: 'http://ihe-d.de/CodeSystems/FallkontextBeiDokumentenerstellung', code: 'E200' },
    ];
    const validIssues = await validator.validateSlicing(validCodings, 'List.code.coding', miiFixture.medikationsliste);
    expect(validIssues).toEqual([]);

    const invalidIssues = await validator.validateSlicing(
      [{ system: 'https://example.test/other', code: 'other' }],
      'List.code.coding',
      miiFixture.medikationsliste,
    );
    expect(invalidIssues.filter(i => i.code === 'profile-slice-min-cardinality')).toHaveLength(2);
    expect(codesOf(invalidIssues)).toContain('profile-slice-open-unmatched');
  });
});
