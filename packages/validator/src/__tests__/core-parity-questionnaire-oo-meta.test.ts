import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { toOperationOutcome } from '../core/operation-outcome-converter.js';
import { mapToHl7IssueType } from '../core/operation-outcome-issue-mapping.js';
import { resolveDefaultBundledProfilesPath } from '../core/sd-loader-bundled-path.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { RecordsValidator } from '../core/validator-engine.js';
import { ProfileValidator, SecurityValidator } from '../metadata/profile-validators.js';
import { QuestionnaireValidator } from '../validators/questionnaire-validator.js';

function loadInstalledR4CoreSd(typeName: string): StructureDefinition | null {
  const roots = process.env.FHIR_PACKAGE_CACHE_PATH
    ? [process.env.FHIR_PACKAGE_CACHE_PATH]
    : [
      resolveDefaultBundledProfilesPath(),
      path.join(homedir(), '.fhir', 'packages'),
    ].filter((dir): dir is string => Boolean(dir));
  const filename = `StructureDefinition-${typeName}.json`;
  for (const root of roots) {
    const candidate = path.join(root, 'hl7.fhir.r4.core#4.0.1', 'package', filename);
    if (existsSync(candidate)) {
      return JSON.parse(readFileSync(candidate, 'utf8')) as StructureDefinition;
    }
  }
  return null;
}

const PORTABLE_R4_QUESTIONNAIRE_RESPONSE_SD: StructureDefinition = {
  resourceType: 'StructureDefinition',
  id: 'QuestionnaireResponse',
  url: 'http://hl7.org/fhir/StructureDefinition/QuestionnaireResponse',
  version: '4.0.1',
  name: 'QuestionnaireResponse',
  status: 'active',
  fhirVersion: '4.0.1',
  kind: 'resource',
  abstract: false,
  type: 'QuestionnaireResponse',
  baseDefinition: 'http://hl7.org/fhir/StructureDefinition/DomainResource',
  derivation: 'specialization',
  snapshot: {
    element: [
      { id: 'QuestionnaireResponse', path: 'QuestionnaireResponse', min: 0, max: '*' },
      { id: 'QuestionnaireResponse.questionnaire', path: 'QuestionnaireResponse.questionnaire', min: 0, max: '1', type: [{ code: 'canonical' }] },
      { id: 'QuestionnaireResponse.status', path: 'QuestionnaireResponse.status', min: 1, max: '1', type: [{ code: 'code' }] },
      { id: 'QuestionnaireResponse.item', path: 'QuestionnaireResponse.item', min: 0, max: '*', type: [{ code: 'BackboneElement' }] },
      { id: 'QuestionnaireResponse.item.linkId', path: 'QuestionnaireResponse.item.linkId', min: 1, max: '1', type: [{ code: 'string' }] },
      { id: 'QuestionnaireResponse.item.text', path: 'QuestionnaireResponse.item.text', min: 0, max: '1', type: [{ code: 'string' }] },
      {
        id: 'QuestionnaireResponse.item.answer',
        path: 'QuestionnaireResponse.item.answer',
        min: 0,
        max: '*',
        type: [{ code: 'BackboneElement' }],
        constraint: [{
          key: 'ele-1',
          severity: 'error',
          human: 'All FHIR elements must have a @value or children',
          expression: 'hasValue() or (children().count() > id.count())',
        }],
      },
      {
        id: 'QuestionnaireResponse.item.answer.value[x]',
        path: 'QuestionnaireResponse.item.answer.value[x]',
        min: 0,
        max: '1',
        type: [
          { code: 'boolean' },
          { code: 'decimal' },
          { code: 'integer' },
          { code: 'date' },
          { code: 'dateTime' },
          { code: 'time' },
          { code: 'string' },
          { code: 'uri' },
          { code: 'Attachment' },
          { code: 'Coding' },
          { code: 'Quantity' },
          { code: 'Reference' },
        ],
      },
      { id: 'QuestionnaireResponse.item.item', path: 'QuestionnaireResponse.item.item', min: 0, max: '*', contentReference: '#QuestionnaireResponse.item' },
    ],
  },
};

describe('CORE-1 / CORE-2 / CORE-7 FHIR spec & reference validator parity', () => {
  describe('CORE-1: Questionnaire R4/R5 answerConstraint, contained #ValueSet, abstract question, and group/open-choice dedupe', () => {
    const questionnaireValidator = new QuestionnaireValidator();

    it('enforces contained #ValueSet membership under default answerConstraint while honoring optionsOrType and optionsOrString', () => {
      const questionnaire = {
        resourceType: 'Questionnaire',
        id: 'answerconstraint-example',
        status: 'active',
        contained: [
          {
            resourceType: 'ValueSet',
            id: 'test-medication-vs',
            status: 'active',
            compose: {
              include: [
                {
                  system: 'http://snomed.info/sct',
                  concept: [
                    { code: '387517004', display: 'Paracetamol' },
                    { code: '387458008', display: 'Aspirin' },
                  ],
                },
              ],
            },
          },
        ],
        item: [
          {
            linkId: 'med-open-default',
            type: 'open-choice',
            repeats: true,
            answerValueSet: '#test-medication-vs',
          },
          {
            linkId: 'med-options-or-type',
            type: 'open-choice',
            extension: [
              {
                url: 'http://hl7.org/fhir/5.0/StructureDefinition/extension-Questionnaire.item.answerConstraint',
                valueCode: 'optionsOrType',
              },
            ],
            answerValueSet: '#test-medication-vs',
          },
          {
            linkId: 'med-choice-options-or-string',
            type: 'choice',
            extension: [
              {
                url: 'http://hl7.org/fhir/5.0/StructureDefinition/extension-Questionnaire.item.answerConstraint',
                valueCode: 'optionsOrString',
              },
            ],
            answerValueSet: '#test-medication-vs',
          },
          {
            linkId: 'med-choice-default',
            type: 'choice',
            answerValueSet: '#test-medication-vs',
          },
        ],
      };

      const response = {
        resourceType: 'QuestionnaireResponse',
        status: 'completed',
        item: [
          {
            linkId: 'med-open-default',
            answer: [
              { valueCoding: { system: 'http://snomed.info/sct', code: '387517004', display: 'Paracetamol' } },
              { valueCoding: { system: 'http://snomed.info/sct', code: '387207008', display: 'Ibuprofen' } },
            ],
          },
          {
            linkId: 'med-options-or-type',
            answer: [
              { valueCoding: { system: 'http://snomed.info/sct', code: '387207008', display: 'Ibuprofen' } },
            ],
          },
          {
            linkId: 'med-choice-options-or-string',
            answer: [{ valueString: 'Ibuprofen 200mg as needed' }],
          },
          {
            linkId: 'med-choice-default',
            answer: [{ valueString: 'Ibuprofen 200mg as needed' }],
          },
        ],
      };

      const issues = questionnaireValidator.validateQuestionnaireResponse(response, questionnaire, {
        fhirVersion: 'R4',
      });
      const errors = issues.filter(i => i.severity === 'error');
      expect(errors.map(i => [i.code, i.path])).toEqual([
        ['qr-code-not-in-valueset', 'QuestionnaireResponse.item[0].answer[1]'],
        ['qr-type-mismatch', 'QuestionnaireResponse.item[3].answer[0].value'],
      ]);
    });

    it('supports R5 native item.type="coding" and native item.answerConstraint ("optionsOnly" | "optionsOrType" | "optionsOrString")', () => {
      const r5Questionnaire = {
        resourceType: 'Questionnaire',
        status: 'active',
        item: [
          {
            linkId: 'r5-coding-string',
            type: 'coding',
            answerConstraint: 'optionsOrString',
            answerOption: [
              { valueCoding: { system: 'http://example.org/cs', code: 'A', display: 'Option A' } },
            ],
          },
          {
            linkId: 'r5-coding-open-type',
            type: 'coding',
            answerConstraint: 'optionsOrType',
            answerOption: [
              { valueCoding: { system: 'http://example.org/cs', code: 'A', display: 'Option A' } },
            ],
          },
          {
            linkId: 'r5-coding-only',
            type: 'coding',
            answerConstraint: 'optionsOnly',
            answerOption: [
              { valueCoding: { system: 'http://example.org/cs', code: 'A', display: 'Option A' } },
            ],
          },
        ],
      };

      const r5Response = {
        resourceType: 'QuestionnaireResponse',
        status: 'completed',
        item: [
          { linkId: 'r5-coding-string', answer: [{ valueString: 'Custom free-text answer' }] },
          {
            linkId: 'r5-coding-open-type',
            answer: [{ valueCoding: { system: 'http://example.org/cs', code: 'UNLISTED' } }],
          },
          { linkId: 'r5-coding-only', answer: [{ valueString: 'Disallowed free text' }] },
        ],
      };

      const issues = questionnaireValidator.validateQuestionnaireResponse(r5Response, r5Questionnaire, {
        fhirVersion: 'R5',
      });
      const errors = issues.filter(i => i.severity === 'error');
      expect(errors.map(i => [i.code, i.path])).toEqual([
        ['qr-type-mismatch', 'QuestionnaireResponse.item[2].answer[0].value'],
      ]);
    });

    it('reports structure error (not linkId not-found or duplicate qr-type-mismatch) when abstract type "question" or "group" carries answers', () => {
      const questionnaire = {
        resourceType: 'Questionnaire',
        status: 'active',
        item: [
          { linkId: 'abstract-q', type: 'question' },
          {
            linkId: 'grp',
            type: 'group',
            item: [{ linkId: 'q1', type: 'string', required: true }],
          },
        ],
      };

      const response = {
        resourceType: 'QuestionnaireResponse',
        status: 'completed',
        item: [
          { linkId: 'abstract-q', answer: [{ valueString: 'not allowed' }] },
          { linkId: 'grp', answer: [{ valueString: 'not allowed on group' }] },
        ],
      };

      const issues = questionnaireValidator.validateQuestionnaireResponse(response, questionnaire, {
        fhirVersion: 'R4',
      });
      expect(issues.some(i => i.code === 'not-found')).toBe(false);
      expect(issues.some(i => i.code === 'qr-type-mismatch')).toBe(false);
      expect(issues.filter(i => i.code === 'structure').map(i => i.path)).toEqual([
        'QuestionnaireResponse.item[0]',
        'QuestionnaireResponse.item[1]',
      ]);
    });

    it('emits exactly 1 unknown-property error + 1 ele-1 invariant error on unrecognized answer value[x] choice in full validation', async () => {
      const questionnaire = {
        resourceType: 'Questionnaire',
        url: 'http://forms-lab.com/Questionnaire/CoreParityOpenChoiceInvalidTypeTest',
        status: 'active',
        item: [{ linkId: 'q1', type: 'open-choice', required: true }],
      };
      const response = {
        resourceType: 'QuestionnaireResponse',
        questionnaire: 'http://forms-lab.com/Questionnaire/CoreParityOpenChoiceInvalidTypeTest',
        status: 'completed',
        item: [
          {
            linkId: 'q1',
            answer: [{ valueCode: 'http://example.org' }],
          },
        ],
      };

      const emptyCacheDir = mkdtempSync(path.join(tmpdir(), 'records-qr-empty-'));
      try {
        const installedQrSd = loadInstalledR4CoreSd('QuestionnaireResponse');
        const sdCache = new Map<string, StructureDefinition | null>();
        const activeValidator = new RecordsValidator({
          packageCachePath: emptyCacheDir,
          bundledProfilesPath: null,
          terminologyPackageDirectories: [],
          autoDownload: false,
          preloadPackageInventory: false,
          prewarmProfileSource: false,
          profileSource: {
            async findByUrl(url: string) {
              const bare = url.split('|')[0];
              if (sdCache.has(bare)) return sdCache.get(bare) ?? null;
              if (!installedQrSd) {
                return bare === PORTABLE_R4_QUESTIONNAIRE_RESPONSE_SD.url
                  ? PORTABLE_R4_QUESTIONNAIRE_RESPONSE_SD
                  : null;
              }
              const prefix = 'http://hl7.org/fhir/StructureDefinition/';
              const loaded = bare.startsWith(prefix) ? loadInstalledR4CoreSd(bare.slice(prefix.length)) : null;
              sdCache.set(bare, loaded);
              return loaded;
            },
          },
        });
        activeValidator.registerQuestionnaire(questionnaire);
        const resultIssues = await activeValidator.validate(response, undefined, 'R4');
        const answerErrors = resultIssues.filter(i => i.severity === 'error');
        expect(answerErrors.filter(i => i.code === 'structural-unknown-element')).toHaveLength(1);
        expect(answerErrors.find(i => i.code === 'structural-unknown-element')?.path).toBe(
          'QuestionnaireResponse.item[0].answer[0].valueCode',
        );
        expect(answerErrors.filter(i => i.code === 'ele-1-violation')).toHaveLength(1);
        expect(answerErrors.find(i => i.code === 'ele-1-violation')?.path).toBe(
          'QuestionnaireResponse.item[0].answer[0]',
        );
        expect(answerErrors.filter(i => i.code === 'qr-type-mismatch')).toHaveLength(0);
      } finally {
        rmSync(emptyCacheDir, { recursive: true, force: true });
      }
    }, 30_000);
  });

  describe('CORE-2: OperationOutcome issue-type mapping alignment', () => {
    it('maps base64 format, constraint warnings, closed-slice unmatched, and profile-no-value to HL7 reference OperationOutcome codes', () => {
      expect(mapToHl7IssueType('structural-invalid-base64-format')).toBe('invalid');
      expect(mapToHl7IssueType('profile-constraint-warning')).toBe('invariant');
      expect(mapToHl7IssueType('profile-slice-closed-unmatched')).toBe('invalid');
      expect(mapToHl7IssueType('metadata-profile-no-value')).toBe('structure');
    });
  });

  describe('CORE-7: meta.profile null-with-extension sidecar and meta.security unknown external CodeSystem URI dedupe', () => {
    it('emits metadata-profile-no-value (mapped to structure) when meta.profile[i] is null with a _profile[i] extension sidecar', () => {
      const profileValidator = new ProfileValidator();
      const issues = profileValidator.validateUrls(
        ['http://hl7.org/fhir/StructureDefinition/Patient', null],
        'Patient',
        [null, { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }] }],
      );

      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'metadata-profile-no-value',
        severity: 'warning',
        path: 'Patient.meta.profile[1]',
      });
      expect(toOperationOutcome(issues).issue[0]?.code).toBe('structure');
    });

    it('avoids duplicate metadata-security-unknown-system on well-formed external CodeSystem URIs while keeping it for bare non-URI tokens', () => {
      const securityValidator = new SecurityValidator();

      const validUriIssues = securityValidator.validate(
        [{ system: 'https://hl7.fi/fhir/finnish-base-profiles/CodeSystem/SecurityLabelCS', code: 'TURVAKIELTO' }],
        'Patient',
      );
      expect(validUriIssues.map(i => [i.code, i.path])).toEqual([
        ['terminology-codesystem-unresolvable', 'meta.security[0].system'],
      ]);

      const bareTokenIssues = securityValidator.validate(
        [{ system: 'toString', code: 'R' }],
        'Patient',
      );
      expect(bareTokenIssues.some(i => i.code === 'metadata-security-unknown-system' && i.path === 'meta.security[0].code')).toBe(true);
    });
  });
});
