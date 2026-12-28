import { describe, expect, it } from 'vitest';
import { getDefaultEngineValidationSettingsForVersion } from '@records-fhir/validation-types';
import { validateCodingHygiene } from '../core/executors/terminology-binding-dependency-pins.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { RecordsValidator } from '../core/validator-engine.js';
import { recordsValidator } from '../index.js';
import {
  CH_AHV_SYSTEM,
  CH_GLN_SYSTEM,
  CH_ZSR_SYSTEM,
  CH_ZSR_URL_SYSTEM,
  hasInvalidChAhvCheckDigit,
  hasInvalidChAhvFormat,
  hasInvalidChGlnCheckDigit,
  hasInvalidChGlnFormat,
  hasInvalidChZsrFormat,
  validateDachIdentifier,
  validateDachIdentifierCheckDigit,
} from '../validators/dach-identifier-validator.js';
import {
  DE_ICD10GM_BFARM_SYSTEM,
  DE_ICD10GM_DIAGNOSESICHERHEIT_EXT_URL,
  DE_ICD10GM_DIMDI_SYSTEM,
  DE_ICD10GM_SEITENLOKALISATION_EXT_URL,
  DE_PZN_SYSTEM,
  hasInvalidDePznCheckDigit,
  hasInvalidUsNdcFormat,
  US_NDC_SYSTEM,
  validatePharmaCoding,
} from '../validators/pharma-coding-validator.js';
import {
  hasInvalidUsDeaCheckDigit,
  hasInvalidUsDeaFormat,
  hasInvalidUsMbiFormat,
  hasInvalidUsNpiCheckDigit,
  hasInvalidUsNpiFormat,
  US_DEA_OID_SYSTEM,
  US_DEA_SYSTEM,
  US_MBI_SYSTEM,
  US_NPI_SYSTEM,
  validateUsIdentifier,
  validateUsIdentifierCheckDigit,
} from '../validators/us-identifier-validator.js';

describe('R1: Swiss DACH identifiers (AHV / NAVS13, GLN, ZSR)', () => {
  describe('Swiss AHV / NAVS13 (urn:oid:2.16.756.5.32)', () => {
    it.each([
      '756.1234.5678.97',
      '756.9217.0769.85',
      '756.0000.0000.02',
      '7561234567897',
      '7569217076985',
      '7560000000002',
    ])('accepts valid EAN-13 Swiss AHV / NAVS13 %s', value => {
      expect(hasInvalidChAhvFormat(value)).toBe(false);
      expect(hasInvalidChAhvCheckDigit(value)).toBe(false);
      expect(validateDachIdentifierCheckDigit(CH_AHV_SYSTEM, value)).toBeUndefined();
      expect(validateDachIdentifier({ system: CH_AHV_SYSTEM, value })).toEqual([]);
    });

    it.each([
      '756.1234.5678.98',
      '756.9217.0769.80',
      '7561234567890',
      '7569217076984',
    ])('rejects Swiss AHV %s with invalid EAN-13 modulo 10 check digit', value => {
      expect(hasInvalidChAhvFormat(value)).toBe(false);
      expect(hasInvalidChAhvCheckDigit(value)).toBe(true);
      expect(validateDachIdentifierCheckDigit(CH_AHV_SYSTEM, value)).toMatchObject({
        kind: 'ch-ahv',
        reason: 'ch-ahv-check-digit',
        fixHint: expect.stringContaining('EAN-13 modulo 10'),
      });
    });

    it.each([
      '755.1234.5678.97',
      '756.123.4567.89',
      '756-1234-5678-97',
      '756123456789',
      '75612345678970',
      '756.1234.5678.9A',
    ])('rejects malformed Swiss AHV %s with format violation and deterministic fixHint', value => {
      expect(hasInvalidChAhvFormat(value)).toBe(true);
      expect(validateDachIdentifierCheckDigit(CH_AHV_SYSTEM, value)).toMatchObject({
        kind: 'ch-ahv',
        reason: 'ch-ahv-format',
        fixHint: expect.stringContaining('756.xxxx.xxxx.xy'),
      });
    });
  });

  describe('Swiss GLN (urn:oid:2.51.1.3)', () => {
    it.each([
      '7601000201041',
      '7601000234438',
      '7601000050700',
    ])('accepts valid 13-digit GS1 Swiss GLN %s', value => {
      expect(hasInvalidChGlnFormat(value)).toBe(false);
      expect(hasInvalidChGlnCheckDigit(value)).toBe(false);
      expect(validateDachIdentifierCheckDigit(CH_GLN_SYSTEM, value)).toBeUndefined();
    });

    it.each([
      '7601000201042',
      '7601000234439',
      '7601000050701',
    ])('rejects Swiss GLN %s with invalid GS1 modulo 10 check digit', value => {
      expect(hasInvalidChGlnCheckDigit(value)).toBe(true);
      expect(validateDachIdentifierCheckDigit(CH_GLN_SYSTEM, value)).toMatchObject({
        kind: 'ch-gln',
        reason: 'ch-gln-check-digit',
        fixHint: expect.stringContaining('GS1 modulo 10'),
      });
    });

    it.each(['760100020104', '76010002010410', '7601-0002-01041', '760100020104X'])(
      'rejects malformed Swiss GLN %s with format violation',
      value => {
        expect(hasInvalidChGlnFormat(value)).toBe(true);
        expect(validateDachIdentifierCheckDigit(CH_GLN_SYSTEM, value)).toMatchObject({
          kind: 'ch-gln',
          reason: 'ch-gln-format',
          fixHint: expect.stringContaining('13-digit'),
        });
      },
    );
  });

  describe('Swiss ZSR (urn:oid:2.16.756.5.30.1.123.100.2.1.1 & https://www.sasis.ch/zsr)', () => {
    it.each([
      [CH_ZSR_SYSTEM, 'A000001'],
      [CH_ZSR_SYSTEM, 'C123456'],
      [CH_ZSR_URL_SYSTEM, 'Z999999'],
    ] as const)('accepts valid ZSR %s=%s', (system, value) => {
      expect(hasInvalidChZsrFormat(value)).toBe(false);
      expect(validateDachIdentifierCheckDigit(system, value)).toBeUndefined();
    });

    it.each([
      [CH_ZSR_SYSTEM, 'a000001'],
      [CH_ZSR_SYSTEM, '1234567'],
      [CH_ZSR_SYSTEM, 'AB12345'],
      [CH_ZSR_URL_SYSTEM, 'A12345'],
      [CH_ZSR_URL_SYSTEM, 'A1234567'],
    ] as const)('rejects malformed ZSR %s=%s', (system, value) => {
      expect(hasInvalidChZsrFormat(value)).toBe(true);
      expect(validateDachIdentifierCheckDigit(system, value)).toMatchObject({
        kind: 'ch-zsr',
        reason: 'ch-zsr-format',
        fixHint: expect.stringContaining('[A-Z][0-9]{6}'),
      });
    });
  });
});

describe('R1: US statutory & clinical identifiers (NPI, CMS MBI, DEA)', () => {
  describe('US NPI (http://hl7.org/fhir/sid/us-npi)', () => {
    it.each([
      '1234567893',
      '1245319599',
      '1003000126',
    ])('accepts valid 10-digit US NPI %s passing 80840-prefixed Luhn', value => {
      expect(hasInvalidUsNpiFormat(value)).toBe(false);
      expect(hasInvalidUsNpiCheckDigit(value)).toBe(false);
      expect(validateUsIdentifierCheckDigit(US_NPI_SYSTEM, value)).toBeUndefined();
      expect(validateUsIdentifier({ system: US_NPI_SYSTEM, value })).toEqual([]);
    });

    it('enforces the mandatory ISO 80840 prefix (+24 constant), rejecting plain-Luhn 1234567897', () => {
      // 1234567897 passes plain 10-digit Luhn (sum=50) but fails ISO 80840 NPI Luhn (sum+24=74).
      expect(hasInvalidUsNpiCheckDigit('1234567897')).toBe(true);
      expect(validateUsIdentifierCheckDigit(US_NPI_SYSTEM, '1234567897')).toMatchObject({
        kind: 'us-npi',
        reason: 'us-npi-check-digit',
        fixHint: expect.stringContaining('80840'),
      });
    });

    it.each(['1234567890', '1245319590', '1003000125'])('rejects invalid NPI check digit %s', value => {
      expect(hasInvalidUsNpiCheckDigit(value)).toBe(true);
      expect(validateUsIdentifierCheckDigit(US_NPI_SYSTEM, value)).toMatchObject({
        kind: 'us-npi',
        reason: 'us-npi-check-digit',
      });
    });

    it.each(['123456789', '12345678930', '12345-67893', '123456789A'])(
      'rejects malformed NPI format %s',
      value => {
        expect(hasInvalidUsNpiFormat(value)).toBe(true);
        expect(validateUsIdentifierCheckDigit(US_NPI_SYSTEM, value)).toMatchObject({
          kind: 'us-npi',
          reason: 'us-npi-format',
        });
      },
    );
  });

  describe('CMS Medicare MBI (http://hl7.org/fhir/sid/us-mbi)', () => {
    it.each([
      '1EG4TE5MK72',
      '2C94E02AA00',
      '9Y87H65CP43',
    ])('accepts valid canonical 11-character unhyphenated MBI %s', value => {
      expect(hasInvalidUsMbiFormat(value)).toBe(false);
      expect(validateUsIdentifierCheckDigit(US_MBI_SYSTEM, value)).toBeUndefined();
      expect(validateUsIdentifier({ system: US_MBI_SYSTEM, value })).toEqual([]);
    });

    it.each(['S', 'L', 'O', 'I', 'B', 'Z'])(
      'rejects forbidden letter %s at position 2 (A) with exact char and position',
      forbidden => {
        const value = `1${forbidden}G4TE5MK72`;
        expect(hasInvalidUsMbiFormat(value)).toBe(true);
        expect(validateUsIdentifierCheckDigit(US_MBI_SYSTEM, value)).toMatchObject({
          kind: 'us-mbi',
          reason: 'us-mbi-forbidden-char',
          message: expect.stringContaining(`'${forbidden}' at position 2`),
          fixHint: expect.stringContaining('S, L, O, I, B, and Z'),
        });
      },
    );

    it.each(['S', 'L', 'O', 'I', 'B', 'Z'])(
      'rejects forbidden letter %s at position 6 (AN) with exact char and position',
      forbidden => {
        const value = `1EG4T${forbidden}5MK72`;
        expect(validateUsIdentifierCheckDigit(US_MBI_SYSTEM, value)).toMatchObject({
          kind: 'us-mbi',
          reason: 'us-mbi-forbidden-char',
          message: expect.stringContaining(`'${forbidden}' at position 6`),
        });
      },
    );

    it('reports exact position violations for leading zero, wrong char classes, and hyphenated MBI', () => {
      expect(validateUsIdentifierCheckDigit(US_MBI_SYSTEM, '0EG4TE5MK72')).toMatchObject({
        kind: 'us-mbi',
        reason: 'us-mbi-position-invalid',
        message: expect.stringContaining("'0' at position 1"),
      });
      expect(validateUsIdentifierCheckDigit(US_MBI_SYSTEM, '1EGATE5MK72')).toMatchObject({
        kind: 'us-mbi',
        reason: 'us-mbi-position-invalid',
        message: expect.stringContaining("'A' at position 4"),
      });
      expect(validateUsIdentifierCheckDigit(US_MBI_SYSTEM, '1EG4TE5M772')).toMatchObject({
        kind: 'us-mbi',
        reason: 'us-mbi-position-invalid',
        message: expect.stringContaining("'7' at position 9"),
      });
      expect(validateUsIdentifierCheckDigit(US_MBI_SYSTEM, '1EG4-TE5-MK72')).toMatchObject({
        kind: 'us-mbi',
        reason: 'us-mbi-hyphenated',
        fixHint: expect.stringContaining('1EG4TE5MK72'),
      });
      expect(validateUsIdentifierCheckDigit(US_MBI_SYSTEM, '1EG4TE5MK7')).toMatchObject({
        kind: 'us-mbi',
        reason: 'us-mbi-format',
        message: expect.stringContaining('length 10'),
      });
    });
  });

  describe('US DEA Number (http://hl7.org/fhir/sid/us-dea)', () => {
    it.each([
      'AB1234563',
      'BJ1234563',
      'F91234563',
      'GM9876547',
      'MR4065125',
      'PA0000000',
      'RK1111119',
      'XJ1234563',
    ])('accepts valid US DEA number %s', value => {
      expect(hasInvalidUsDeaFormat(value)).toBe(false);
      expect(hasInvalidUsDeaCheckDigit(value)).toBe(false);
      expect(validateUsIdentifierCheckDigit(US_DEA_SYSTEM, value)).toBeUndefined();
      expect(validateUsIdentifierCheckDigit(US_DEA_OID_SYSTEM, value)).toBeUndefined();
      expect(validateUsIdentifier({ system: US_DEA_SYSTEM, value })).toEqual([]);
    });

    it.each(['AB1234564', 'F91234560', 'MR4065120'])('rejects invalid DEA check digit %s', value => {
      expect(hasInvalidUsDeaCheckDigit(value)).toBe(true);
      expect(validateUsIdentifierCheckDigit(US_DEA_SYSTEM, value)).toMatchObject({
        kind: 'us-dea',
        reason: 'us-dea-check-digit',
        fixHint: expect.stringContaining('(d1 + d3 + d5 + 2*(d2 + d4 + d6)) % 10'),
      });
    });

    it.each(['ZB1234563', 'QJ1234563', 'CA1234563'])('rejects invalid DEA registrant type prefix %s', value => {
      expect(validateUsIdentifierCheckDigit(US_DEA_SYSTEM, value)).toMatchObject({
        kind: 'us-dea',
        reason: 'us-dea-prefix',
      });
    });

    it.each(['ab1234563', 'A81234563', 'AB123456', 'AB12345630', '123456789'])(
      'rejects malformed DEA format %s',
      value => {
        expect(validateUsIdentifierCheckDigit(US_DEA_SYSTEM, value)).toMatchObject({
          kind: 'us-dea',
          reason: 'us-dea-format',
        });
      },
    );
  });
});

describe('R1: Pharma & clinical coding validator (DE PZN, US NDC, DE ICD-10-GM extensions)', () => {
  describe('DE PZN Modulo-11 (http://fhir.de/CodeSystem/ifa/pzn)', () => {
    it.each(['27580899', '03752864', '3752864', '01234562', '00651306'])(
      'accepts valid German PZN %s',
      code => {
        expect(hasInvalidDePznCheckDigit(code)).toBe(false);
        expect(validatePharmaCoding({ system: DE_PZN_SYSTEM, code })).toEqual([]);
      },
    );

    it.each([
      '27580898',
      '03752865',
      '10000060', // remainder 10 (1*1 + 6*7 = 43; 43 % 11 = 10 -> unassignable)
      '00000030', // remainder 10 (3*7 = 21; 21 % 11 = 10 -> unassignable)
    ])('rejects invalid PZN %s (including remainder-10 unassignable case)', code => {
      expect(hasInvalidDePznCheckDigit(code)).toBe(true);
      const violations = validatePharmaCoding({ system: DE_PZN_SYSTEM, code });
      expect(violations).toHaveLength(1);
      expect(violations[0]).toMatchObject({
        kind: 'de-pzn',
        reason: 'pzn-check-digit',
        severity: 'error',
        pathSuffix: 'code',
      });
      expect(violations[0]?.details).not.toHaveProperty('suggestedCode');
    });
  });

  describe('US NDC Format (http://hl7.org/fhir/sid/ndc)', () => {
    it.each([
      '0002-1433-80', // 4-4-2 (10-digit FDA)
      '00093-150-01', // 5-3-2 (10-digit FDA)
      '50242-0040-1', // 5-4-1 (10-digit FDA)
      '00093-0150-01', // 5-4-2 (11-digit CMS hyphenated)
      '00093015001', // 11-digit CMS unhyphenated
    ])('accepts valid US NDC %s', code => {
      expect(hasInvalidUsNdcFormat(code)).toBe(false);
      expect(validatePharmaCoding({ system: US_NDC_SYSTEM, code })).toEqual([]);
    });

    it('flags malformed hyphenated segmentations (4-4-1, 5-4-3) with observed segmentation & normalization fixHint', () => {
      const bad441 = validatePharmaCoding({ system: US_NDC_SYSTEM, code: '0002-1433-8' });
      expect(bad441).toHaveLength(1);
      expect(bad441[0]).toMatchObject({
        kind: 'us-ndc',
        reason: 'us-ndc-segmentation-invalid',
        severity: 'error',
        pathSuffix: 'code',
        message: expect.stringContaining('4-4-1'),
        fixHint: expect.stringContaining('4-4-1'),
        details: expect.objectContaining({ observedSegmentation: '4-4-1' }),
      });

      const bad543 = validatePharmaCoding({ system: US_NDC_SYSTEM, code: '00093-0150-001' });
      expect(bad543).toHaveLength(1);
      expect(bad543[0]).toMatchObject({
        kind: 'us-ndc',
        reason: 'us-ndc-segmentation-invalid',
        severity: 'error',
        message: expect.stringContaining('5-4-3'),
        details: expect.objectContaining({ observedSegmentation: '5-4-3' }),
      });
    });

    it('flags 10-digit unhyphenated ambiguous NDC with deterministic 11-digit zero-padding fixHint', () => {
      const violations = validatePharmaCoding({ system: US_NDC_SYSTEM, code: '0002143380' });
      expect(violations).toHaveLength(1);
      expect(violations[0]).toMatchObject({
        kind: 'us-ndc',
        reason: 'us-ndc-ambiguous-unhyphenated',
        severity: 'error',
        pathSuffix: 'code',
        fixHint: expect.stringContaining('0XXXX-XXXX-XX'),
      });
    });

    it.each(['ABC-1234-01', '000930150012', '00093', '00093/0150/01'])(
      'flags malformed non-standard NDC %s',
      code => {
        const violations = validatePharmaCoding({ system: US_NDC_SYSTEM, code });
        expect(violations).toHaveLength(1);
        expect(violations[0]).toMatchObject({
          kind: 'us-ndc',
          reason: 'us-ndc-format',
          severity: 'error',
        });
      },
    );
  });

  describe('DE ICD-10-GM Coding Extensions (bfarm & dimdi)', () => {
    it.each([DE_ICD10GM_BFARM_SYSTEM, DE_ICD10GM_DIMDI_SYSTEM])(
      'accepts valid Diagnosesicherheit {G,V,Z,A} and Seitenlokalisation {R,L,B} under %s',
      system => {
        for (const sicherheit of ['G', 'V', 'Z', 'A']) {
          for (const seite of ['R', 'L', 'B']) {
            expect(validatePharmaCoding({
              system,
              code: 'M17.0',
              extension: [
                {
                  url: DE_ICD10GM_DIAGNOSESICHERHEIT_EXT_URL,
                  valueCoding: { code: sicherheit },
                },
                {
                  url: DE_ICD10GM_SEITENLOKALISATION_EXT_URL,
                  valueCoding: { code: seite },
                },
              ],
            })).toEqual([]);
          }
        }
      },
    );

    it('flags invalid Diagnosesicherheit and Seitenlokalisation codes with distinct extension paths and fixHints', () => {
      const violations = validatePharmaCoding({
        system: DE_ICD10GM_BFARM_SYSTEM,
        code: 'M17.0',
        extension: [
          {
            url: DE_ICD10GM_DIAGNOSESICHERHEIT_EXT_URL,
            valueCoding: { code: 'X' },
          },
          {
            url: DE_ICD10GM_SEITENLOKALISATION_EXT_URL,
            valueCoding: { code: 'Q' },
          },
        ],
      });
      expect(violations).toHaveLength(2);
      expect(violations[0]).toMatchObject({
        kind: 'de-icd10gm-extension',
        reason: 'icd10gm-diagnosesicherheit-invalid',
        severity: 'error',
        pathSuffix: 'extension[0].valueCoding.code',
        fixHint: expect.stringContaining("'G'"),
      });
      expect(violations[1]).toMatchObject({
        kind: 'de-icd10gm-extension',
        reason: 'icd10gm-seitenlokalisation-invalid',
        severity: 'error',
        pathSuffix: 'extension[1].valueCoding.code',
        fixHint: expect.stringContaining("'R'"),
      });
    });

    it('does not trigger on unrelated CodeSystems carrying custom extensions', () => {
      expect(validatePharmaCoding({
        system: 'http://snomed.info/sct',
        code: '386661006',
        extension: [
          { url: DE_ICD10GM_DIAGNOSESICHERHEIT_EXT_URL, valueCoding: { code: 'X' } },
        ],
      })).toEqual([]);
    });
  });
});

describe('R1: Integration through validateCodingHygiene and RecordsValidator', () => {
  it('emits zero issues for valid Swiss, US, and German identifiers & pharma codings', async () => {
    const validPatient = {
      resourceType: 'Patient',
      identifier: [
        { system: CH_AHV_SYSTEM, value: '756.1234.5678.97' },
        { system: US_MBI_SYSTEM, value: '1EG4TE5MK72' },
      ],
    };
    const validPractitioner = {
      resourceType: 'Practitioner',
      identifier: [
        { system: CH_GLN_SYSTEM, value: '7601000201041' },
        { system: CH_ZSR_SYSTEM, value: 'A000001' },
        { system: US_NPI_SYSTEM, value: '1234567893' },
        { system: US_DEA_OID_SYSTEM, value: 'AB1234563' },
      ],
    };
    const validMedication = {
      resourceType: 'Medication',
      code: {
        coding: [
          { system: DE_PZN_SYSTEM, code: '27580899' },
          { system: US_NDC_SYSTEM, code: '00093-0150-01' },
        ],
      },
    };
    const validCondition = {
      resourceType: 'Condition',
      subject: { reference: 'Patient/1' },
      code: {
        coding: [{
          system: DE_ICD10GM_BFARM_SYSTEM,
          code: 'M17.0',
          extension: [
            {
              url: DE_ICD10GM_DIAGNOSESICHERHEIT_EXT_URL,
              valueCoding: {
                system: 'https://fhir.kbv.de/CodeSystem/KBV_CS_SFHIR_ICD_DIAGNOSESICHERHEIT',
                code: 'G',
              },
            },
            {
              url: DE_ICD10GM_SEITENLOKALISATION_EXT_URL,
              valueCoding: {
                system: 'https://fhir.kbv.de/CodeSystem/KBV_CS_SFHIR_ICD_SEITENLOKALISATION',
                code: 'L',
              },
            },
          ],
        }],
      },
    };

    expect(validateCodingHygiene(validPatient, [])).toEqual([]);
    expect(validateCodingHygiene(validPractitioner, [])).toEqual([]);
    expect(validateCodingHygiene({
      resourceType: 'Practitioner',
      identifier: [{ system: US_DEA_SYSTEM, value: 'AB1234563' }],
    }, [])).toEqual([]);
    expect(validateCodingHygiene(validMedication, [])).toEqual([]);
    expect(validateCodingHygiene(validCondition, [])).toEqual([]);

    const portableValidator = new RecordsValidator({
      enableCaching: true,
      autoDownload: false,
      preloadPackageInventory: false,
      prewarmProfileSource: false,
    });
    const fallbackDefinitions: StructureDefinition[] = [
      {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/Practitioner',
        version: '4.0.1',
        name: 'Practitioner',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Practitioner',
        snapshot: {
          element: [
            { id: 'Practitioner', path: 'Practitioner', min: 0, max: '*' },
            { id: 'Practitioner.identifier', path: 'Practitioner.identifier', min: 0, max: '*', type: [{ code: 'Identifier' }] },
          ],
        },
      },
      {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/Medication',
        version: '4.0.1',
        name: 'Medication',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Medication',
        snapshot: {
          element: [
            { id: 'Medication', path: 'Medication', min: 0, max: '*' },
            { id: 'Medication.code', path: 'Medication.code', min: 0, max: '1', type: [{ code: 'CodeableConcept' }] },
          ],
        },
      },
      {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/Condition',
        version: '4.0.1',
        name: 'Condition',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Condition',
        snapshot: {
          element: [
            { id: 'Condition', path: 'Condition', min: 0, max: '*' },
            { id: 'Condition.subject', path: 'Condition.subject', min: 1, max: '1', type: [{ code: 'Reference' }] },
            { id: 'Condition.code', path: 'Condition.code', min: 0, max: '1', type: [{ code: 'CodeableConcept' }] },
          ],
        },
      },
      {
        resourceType: 'StructureDefinition',
        url: DE_ICD10GM_DIAGNOSESICHERHEIT_EXT_URL,
        version: '1.5.4',
        name: 'ICD10GMDiagnosesicherheit',
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        type: 'Extension',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Extension',
        derivation: 'constraint',
        context: [{ type: 'element', expression: 'Coding' }],
        snapshot: {
          element: [
            { id: 'Extension', path: 'Extension', min: 0, max: '1' },
            { id: 'Extension.url', path: 'Extension.url', min: 1, max: '1', fixedUri: DE_ICD10GM_DIAGNOSESICHERHEIT_EXT_URL },
            { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 1, max: '1', type: [{ code: 'Coding' }] },
          ],
        },
      },
      {
        resourceType: 'StructureDefinition',
        url: DE_ICD10GM_SEITENLOKALISATION_EXT_URL,
        version: '1.5.4',
        name: 'Seitenlokalisation',
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        type: 'Extension',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Extension',
        derivation: 'constraint',
        context: [{ type: 'element', expression: 'Coding' }],
        snapshot: {
          element: [
            { id: 'Extension', path: 'Extension', min: 0, max: '1' },
            { id: 'Extension.url', path: 'Extension.url', min: 1, max: '1', fixedUri: DE_ICD10GM_SEITENLOKALISATION_EXT_URL },
            { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 1, max: '1', type: [{ code: 'Coding' }] },
          ],
        },
      },
    ];
    for (const sd of fallbackDefinitions) {
      portableValidator.getSdLoader().registerExternalProfile(sd, 'R4');
    }

    const patientIssues = await recordsValidator.validateRequest({ resource: validPatient, fhirVersion: 'R4' });
    expect(patientIssues.filter(i => i.severity === 'error')).toEqual([]);
    expect(patientIssues.filter(i => i.code === 'identifier-check-digit-invalid')).toEqual([]);

    for (const resource of [validPractitioner, validMedication, validCondition]) {
      const issues = await portableValidator.validate(resource, undefined, 'R4');
      expect(issues.filter(i => i.severity === 'error')).toEqual([]);
      expect(issues.filter(i => i.code === 'identifier-check-digit-invalid')).toEqual([]);
    }
  }, 30_000);

  it('surfaces invalid Swiss & US identifiers as information (escalating to warning under bestPracticeSeverity=warning) and pharma coding defects as errors', async () => {
    const invalidIdentifiersResource = {
      resourceType: 'Patient',
      identifier: [
        { system: CH_AHV_SYSTEM, value: '756.1234.5678.98' },
        { system: CH_GLN_SYSTEM, value: '7601000201042' },
        { system: CH_ZSR_URL_SYSTEM, value: 'bad-zsr' },
        { system: US_NPI_SYSTEM, value: '1234567897' },
        { system: US_MBI_SYSTEM, value: '1SG4TE5MK72' },
        { system: US_DEA_OID_SYSTEM, value: 'AB1234564' },
        { system: US_DEA_SYSTEM, value: 'MR4065120' },
      ],
    };

    const defaultIdIssues = await recordsValidator.validateRequest({
      resource: invalidIdentifiersResource,
      fhirVersion: 'R4',
    });
    const checkDigitIssues = defaultIdIssues.filter(i => i.code === 'identifier-check-digit-invalid');
    expect(checkDigitIssues).toHaveLength(7);
    expect(checkDigitIssues.every(i => i.severity === 'information')).toBe(true);
    expect(checkDigitIssues.map(i => (i.details as Record<string, unknown>)?.identifierKind)).toEqual([
      'ch-ahv',
      'ch-gln',
      'ch-zsr',
      'us-npi',
      'us-mbi',
      'us-dea',
      'us-dea',
    ]);
    expect(
      defaultIdIssues.filter(i => i.severity === 'error' && i.code !== 'structural-url-unresolved'),
    ).toEqual([]);

    const strictIdIssues = await recordsValidator.validateRequest({
      resource: invalidIdentifiersResource,
      fhirVersion: 'R4',
      settings: {
        ...getDefaultEngineValidationSettingsForVersion('R4'),
        bestPracticeSeverity: 'warning',
      },
    });
    const strictCheckDigitIssues = strictIdIssues.filter(i => i.code === 'identifier-check-digit-invalid');
    expect(strictCheckDigitIssues).toHaveLength(7);
    expect(strictCheckDigitIssues.every(i => i.severity === 'warning')).toBe(true);

    const invalidPharmaCondition = {
      resourceType: 'Condition',
      subject: { reference: 'Patient/1' },
      code: {
        coding: [
          { system: DE_PZN_SYSTEM, code: '10000060' },
          { system: US_NDC_SYSTEM, code: '0002143380' },
          {
            system: DE_ICD10GM_DIMDI_SYSTEM,
            code: 'J06.9',
            extension: [
              {
                url: DE_ICD10GM_DIAGNOSESICHERHEIT_EXT_URL,
                valueCoding: {
                  system: 'https://fhir.kbv.de/CodeSystem/KBV_CS_SFHIR_ICD_DIAGNOSESICHERHEIT',
                  code: 'X',
                },
              },
              {
                url: DE_ICD10GM_SEITENLOKALISATION_EXT_URL,
                valueCoding: {
                  system: 'https://fhir.kbv.de/CodeSystem/KBV_CS_SFHIR_ICD_SEITENLOKALISATION',
                  code: 'U',
                },
              },
            ],
          },
        ],
      },
    };
    const pharmaIssues = validateCodingHygiene(invalidPharmaCondition, []);
    expect(pharmaIssues).toHaveLength(4);
    expect(pharmaIssues.every(i => i.severity === 'error' && i.code === 'terminology-code-invalid')).toBe(true);
    expect(pharmaIssues.map(i => i.path)).toEqual([
      'Condition.code.coding[0].code',
      'Condition.code.coding[1].code',
      'Condition.code.coding[2].extension[0].valueCoding.code',
      'Condition.code.coding[2].extension[1].valueCoding.code',
    ]);
  }, 30_000);
});
