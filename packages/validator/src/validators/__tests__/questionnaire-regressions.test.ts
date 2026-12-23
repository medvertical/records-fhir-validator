import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getProfileSource, setProfileSource, type ProfileSourceContext } from '../../persistence/profile-source.js';
import { collectQuestionnaireAnswerValueSets, prewarmQuestionnaireAnswerValueSets } from '../../questionnaire-valueset-prewarm';
import { withQuestionnaireLookup } from '../questionnaire-derivation-validator';
import { validateEnableWhenTargets } from '../questionnaire-enable-when';
import { validateQuestionnaireSdcConstraints } from '../questionnaire-sdc-validator';
import { QuestionnaireValidator } from '../questionnaire-validator.js';
import { validateQuestionnaireCodingAnswer, type QuestionnaireItem } from '../terminology-api-client.js';
import { ValueSetCache } from '../valueset-cache.js';
import { versionedCacheKey, type CodeSystem } from '../valueset-types.js';
import { ValueSetValidator } from '../valueset-validator.js';

describe("questionnaire-coding-context", () => {
  const system = 'https://example.test/CodeSystem/questionnaire-context';
  const valueSet = 'https://example.test/ValueSet/questionnaire-context';
  const question: QuestionnaireItem = { linkId: 'answer', type: 'choice', answerValueSet: valueSet };
  const definition = (version: string, display: string): CodeSystem => ({ resourceType: 'CodeSystem', url: system,
    version, content: 'complete', concept: [{ code: 'a', display }] });
  const codes = (cache: ValueSetCache, display: string, version?: string, codingSystem = system) =>
    validateQuestionnaireCodingAnswer({ valueCoding: { system: codingSystem, code: 'a', display, ...(version ? { version } : {}) } },
      question, 'QuestionnaireResponse.item[0].answer[0]', cache, false).map(issue => issue.code);
  const wrongDisplay = ['qr-display-mismatch', 'qr-code-not-in-valueset'];

  // Package fixtures are synthetic; no resource inputs from the public corpus are copied.
  function stores() {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'q-context-stores-'));
    const directories = [base];
    for (const release of ['R4', 'R5', 'R6'] as const) {
      const directory = path.join(base, `example.${release.toLowerCase()}.core#2026.1.0`, 'package'); fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: `example.${release}`, version: '2026.1.0',
        fhirVersions: [release === 'R4' ? '4.0.1' : release === 'R5' ? '5.0.0' : '6.0.0'] }));
      fs.writeFileSync(path.join(directory, 'CodeSystem-questionnaire-context.json'), JSON.stringify(definition('2.0.0', release)));
      fs.writeFileSync(path.join(directory, 'ValueSet-questionnaire-context.json'), JSON.stringify({ resourceType: 'ValueSet', url: valueSet,
        version: '2026.1.0', compose: { include: [{ system }] } }));
    }
    return { directories, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
  }

  describe('Questionnaire Coding cached definition context', () => {
    for (const release of ['R4', 'R5', 'R6'] as const) {
      for (const valid of [true, false]) it(`${release} encoded definition ${valid ? 'valid' : 'wrong display'}`, () => {
        const cache = new ValueSetCache(); cache.sourceContexts.run(release, () => {
          cache.setCodeSystemFile(versionedCacheKey(system, undefined, release), definition('2.0.0', release));
          expect(codes(cache, valid ? release : 'wrong')).toEqual(valid ? [] : wrongDisplay);
        });
      });
      for (const display of ['R4', 'R5', 'R6']) it(`registration selects ${release}, display ${display}`, () => {
        const cache = new ValueSetCache();
        for (const registered of ['R4', 'R5', 'R6'] as const) cache.registerResource('CodeSystem', system, '2.0.0', registered, definition('2.0.0', registered));
        cache.sourceContexts.run(release, () => expect(codes(cache, display)).toEqual(display === release ? [] : wrongDisplay));
      });
      it(`${release} cold/warm package prewarm uses explicit publication`, async () => {
        const fixture = stores(); const cache = new ValueSetCache(); const validator = new ValueSetValidator(cache, undefined, fixture.directories);
        validator.setResolutionConfig({ strategy: 'local-only' });
        try {
          for (let warm = 0; warm < 2; warm++) {
            await validator.prewarmValueSet(valueSet, release);
            cache.sourceContexts.run(release, () => {
              const selected = cache.getCodeSystemFile(versionedCacheKey(system, undefined, release));
              expect(selected?.concept?.[0].display).toBe(release);
              expect(codes(cache, release)).toEqual([]);
              expect(codes(cache, 'wrong')).toEqual(wrongDisplay);
            });
          }
        } finally { fixture.cleanup(); }
      });
    }
    for (const version of ['2.0.0', '2.0.1', '9.9.9']) {
      for (const display of ['First', 'Second']) it(`exact Coding.version ${version} display ${display}`, () => {
        const cache = new ValueSetCache();
        cache.registerResource('CodeSystem', system, '2.0.0', 'R4', definition('2.0.0', 'First'));
        cache.registerResource('CodeSystem', system, '2.0.1', 'R4', definition('2.0.1', 'Second'));
        cache.sourceContexts.run('R4', () => expect(codes(cache, display, version)).toEqual(
          version === '9.9.9' || display === (version === '2.0.0' ? 'First' : 'Second') ? [] : wrongDisplay));
      });
    }
    it('does not infer a FHIR family from a cache entry without request context', () => {
      const cache = new ValueSetCache(); cache.setCodeSystemFile(versionedCacheKey(system, undefined, 'R5'), definition('2.0.0', 'R5'));
      expect(codes(cache, 'wrong')).toEqual([]);
    });
    it('preserves intentional plain-cache display tests', () => {
      const cache = new ValueSetCache(); cache.setCodeSystem(system, definition('2.0.0', 'Plain'));
      expect(codes(cache, 'Plain')).toEqual([]); expect(codes(cache, 'wrong')).toEqual(wrongDisplay);
    });
    it('unknown code and unavailable definition do not become clinical invalidity', () => {
      const cache = new ValueSetCache();
      cache.sourceContexts.run('R4', () => {
        cache.setCodeSystemFile(versionedCacheKey(system, undefined, 'R4'), definition('2.0.0', 'First'));
        expect(codes(cache, 'wrong', undefined, 'https://example.test/unknown')).toEqual([]);
        expect(validateQuestionnaireCodingAnswer({ valueCoding: { system, code: 'not-in-local-content', display: 'unknown' } },
          question, 'answer', cache, false)).toEqual([]);
      });
    });
    it('tenant source identity isolates encoded definitions cold/warm', () => {
      const cache = new ValueSetCache(); const sourceA = { organizationId: 41, serverId: 4, fhirVersion: 'R4' as const };
      const sourceB = { organizationId: 42, serverId: 4, fhirVersion: 'R4' as const };
      for (const [context, display] of [[sourceA, 'A'], [sourceB, 'B']] as const) cache.sourceContexts.runWith(context, () =>
        cache.setCodeSystemFile(versionedCacheKey(system, undefined, 'R4'), definition('2.0.0', display)));
      for (let warm = 0; warm < 2; warm++) for (const [context, display] of [[sourceA, 'A'], [sourceB, 'B']] as const)
        cache.sourceContexts.runWith(context, () => {
          expect(codes(cache, display)).toEqual([]); expect(codes(cache, 'wrong')).toEqual(wrongDisplay);
        });
    });
    it('clear removes definition evidence', () => {
      const cache = new ValueSetCache(); cache.sourceContexts.run('R4', () => {
        cache.setCodeSystemFile(versionedCacheKey(system, undefined, 'R4'), definition('2.0.0', 'First'));
        expect(codes(cache, 'wrong')).toEqual(wrongDisplay);
      }); cache.clear(); cache.sourceContexts.run('R4', () => expect(codes(cache, 'wrong')).toEqual([]));
    });
    it('direct validateAnyResource honors its explicit FHIR context', () => {
      const cache = new ValueSetCache();
      for (const release of ['R4', 'R5'] as const) cache.registerResource('CodeSystem', system, '2.0.0', release, definition('2.0.0', release));
      const questionnaire = { resourceType: 'Questionnaire', status: 'active', item: [question] };
      const response = { resourceType: 'QuestionnaireResponse', status: 'completed', item: [{ linkId: 'answer', answer: [{ valueCoding: { system, code: 'a', display: 'R5' } }] }] };
      expect(new QuestionnaireValidator(cache).validateAnyResource(response, questionnaire, {}, 'R5')
        .filter(issue => wrongDisplay.includes(issue.code ?? '')).map(issue => issue.code)).toEqual([]);
    });
    for (const [version, display, expected] of [
      ['2.0.0', 'First', []],
      ['2.0.0', 'wrong', ['qr-display-mismatch']],
      ['2.0.1', 'Second', []],
      [undefined, 'wrong', ['qr-display-mismatch']],
    ] as const) it(`answerOption display version ${version ?? 'unspecified'} ${display}`, () => {
      const cache = new ValueSetCache();
      const optionQuestion: QuestionnaireItem = { linkId: 'choice', type: 'choice',
        answerOption: [{ valueCoding: { system, version: '2.0.0', code: 'a', display: 'First' } }] };
      expect(validateQuestionnaireCodingAnswer({ valueCoding: { system, version, code: 'a', display } },
        optionQuestion, 'answer', cache, true).map(issue => issue.code)).toEqual(expected);
    });

  });
});

describe("questionnaire-coding-hygiene-and-answers", () => {
  describe('QuestionnaireValidator — coding hygiene, itemControl, and QR answer checks', () => {
    it('warns on missing Coding.system in QR answer even when linkId is not in Questionnaire', () => {
      const validator = new QuestionnaireValidator(new ValueSetCache());
      const q = {
        resourceType: 'Questionnaire',
        status: 'active',
        item: [{ linkId: 'other', type: 'string' }],
      };
      const qr = {
        resourceType: 'QuestionnaireResponse',
        status: 'completed',
        item: [{
          linkId: '1.1',
          answer: [{ valueCoding: { code: 'LA6560-2', display: 'Confused' } }],
        }],
      };
      const issues = validator.validateQuestionnaireResponse(qr, q);
      expect(issues).toContainEqual(expect.objectContaining({
        severity: 'error',
        code: 'not-found',
        path: 'QuestionnaireResponse',
      }));
      expect(issues).toContainEqual(expect.objectContaining({
        severity: 'warning',
        code: 'terminology-coding-missing-system',
        path: 'QuestionnaireResponse.item[0].answer[0].valueCoding',
      }));
    });

    it('emits both Coding and answerValueSet missing-system warnings when answerValueSet is bound', () => {
      const validator = new QuestionnaireValidator(new ValueSetCache());
      const q = {
        resourceType: 'Questionnaire',
        status: 'active',
        item: [{ linkId: 'q1', type: 'choice', answerValueSet: '#VSPHQ9' }],
      };
      const qr = {
        resourceType: 'QuestionnaireResponse',
        status: 'completed',
        item: [{
          linkId: 'q1',
          answer: [{ valueCoding: { code: 'Not-at-all', display: 'Not at all' } }],
        }],
      };
      const issues = validator.validateQuestionnaireResponse(qr, q);
      expect(issues.filter(i => i.severity === 'warning')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'terminology-coding-missing-system',
            path: 'QuestionnaireResponse.item[0].answer[0].valueCoding',
          }),
          expect.objectContaining({
            code: 'qr-coding-missing-system',
            path: 'QuestionnaireResponse.item[0].answer[0]',
          }),
        ]),
      );
    });

    it('checks Questionnaire itemControl ValueSet, missing Coding systems, and open-choice string matching Coding', () => {
      const validator = new QuestionnaireValidator(new ValueSetCache());
      const qr = {
        resourceType: 'QuestionnaireResponse',
        status: 'in-progress',
        questionnaire: '#q1',
        contained: [{
          resourceType: 'Questionnaire',
          id: 'q1',
          status: 'active',
          item: [{
            linkId: 'specimen-source',
            type: 'open-choice',
            extension: [{
              url: 'http://hl7.org/fhir/StructureDefinition/questionnaire-itemControl',
              valueCodeableConcept: { coding: [{ code: 'editableDropdown' }] },
            }],
            code: [{ code: 'specimen-source' }],
            answerOption: [
              { valueCoding: { code: 'B', display: 'Blood' } },
            ],
          }],
        }],
        item: [{
          linkId: 'specimen-source',
          answer: [{ valueString: 'Blood' }],
        }],
      };

      const issues = validator.validateAnyResource(qr, undefined, {}, 'R4');
      expect(issues.filter(i => i.severity === 'error')).toEqual([]);
      expect(issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          severity: 'warning',
          code: 'terminology-coding-missing-system',
          path: 'QuestionnaireResponse.contained[0].item[0].extension[0].valueCodeableConcept.coding[0]',
        }),
        expect.objectContaining({
          severity: 'warning',
          code: 'terminology-binding-extensible',
          path: 'QuestionnaireResponse.contained[0].item[0].extension[0].valueCodeableConcept',
        }),
        expect.objectContaining({
          severity: 'warning',
          code: 'terminology-coding-missing-system',
          path: 'QuestionnaireResponse.contained[0].item[0].code[0]',
        }),
        expect.objectContaining({
          severity: 'warning',
          code: 'terminology-coding-missing-system',
          path: 'QuestionnaireResponse.contained[0].item[0].answerOption[0].valueCoding',
        }),
        expect.objectContaining({
          severity: 'warning',
          code: 'qr-open-choice-string-matches-coding',
          path: 'QuestionnaireResponse.item[0].answer[0]',
        }),
      ]));
    });

    it('accepts valid questionnaire-itemControl codes without binding warnings', () => {
      const validator = new QuestionnaireValidator(new ValueSetCache());
      const q = {
        resourceType: 'Questionnaire',
        status: 'active',
        item: [{
          linkId: 'q1',
          type: 'string',
          extension: [{
            url: 'http://hl7.org/fhir/StructureDefinition/questionnaire-itemControl',
            valueCodeableConcept: {
              coding: [{ system: 'http://hl7.org/fhir/questionnaire-item-control', code: 'drop-down' }],
            },
          }],
        }],
      };
      expect(validator.validateQuestionnaire(q)).toEqual([]);
    });

    it('warns when an external answerValueSet was confirmed missing during prewarm', async () => {
      const cache = new ValueSetCache();
      const validator = new QuestionnaireValidator(cache);
      const q = {
        resourceType: 'Questionnaire',
        status: 'active',
        item: [{ linkId: 'q1', type: 'choice', answerValueSet: 'http://example.org/missing-vs' }],
      };
      await prewarmQuestionnaireAnswerValueSets(q, async () => undefined, cache, 'R4');
      const qr = {
        resourceType: 'QuestionnaireResponse',
        status: 'completed',
        item: [{ linkId: 'q1', answer: [{ valueCoding: { system: 'urn:iso:std:iso:3166', code: 'AU' } }] }],
      };
      expect(validator.validateQuestionnaireResponse(qr, q)).toEqual([
        expect.objectContaining({
          severity: 'warning',
          code: 'qr-answer-valueset-not-found',
          path: 'QuestionnaireResponse.item[0].answer[0]',
        }),
      ]);
    });

    it('validates valueReference URL syntax, valid FHIR resource types, and questionnaire-referenceResource', () => {
      const validator = new QuestionnaireValidator(new ValueSetCache());
      const q = {
        resourceType: 'Questionnaire',
        status: 'active',
        item: [{
          linkId: 'q1',
          type: 'reference',
          repeats: true,
          extension: [
            { url: 'http://hl7.org/fhir/StructureDefinition/questionnaire-referenceResource', valueCode: 'Patient' },
            { url: 'http://hl7.org/fhir/StructureDefinition/questionnaire-referenceResource', valueCode: 'Practitioner' },
          ],
        }],
      };
      const qr = {
        resourceType: 'QuestionnaireResponse',
        status: 'completed',
        item: [{
          linkId: 'q1',
          answer: [
            { valueReference: { reference: 'Patient/1' } },
            { valueReference: { reference: 'Organization/1' } },
            { valueReference: { reference: 'https://example.org/Chicken/1' } },
            { valueReference: { reference: 'ht sdtps://example.org/Chicken/1' } },
          ],
        }],
      };
      const issues = validator.validateQuestionnaireResponse(qr, q);
      expect(issues.map(i => `${i.code}@${i.path}`)).toEqual([
        'qr-reference-disallowed-type@QuestionnaireResponse.item[0].answer[1].value.ofType(Reference)',
        'qr-reference-invalid-type@QuestionnaireResponse.item[0].answer[2].value.ofType(Reference)',
        'qr-reference-invalid-url@QuestionnaireResponse.item[0].answer[3].value.ofType(Reference)',
        'qr-reference-invalid-type@QuestionnaireResponse.item[0].answer[3].value.ofType(Reference)',
      ]);
    });

    it('validates valueUri urn:uuid lowercase RFC 4122 format', () => {
      const validator = new QuestionnaireValidator(new ValueSetCache());
      const q = {
        resourceType: 'Questionnaire',
        status: 'active',
        item: [{ linkId: 'q1', type: 'url', repeats: true }],
      };
      const qr = {
        resourceType: 'QuestionnaireResponse',
        status: 'completed',
        item: [{
          linkId: 'q1',
          answer: [
            { valueUri: 'https://example.org/Patient/1' },
            { valueUri: 'urn:uuid:c757873d-ec9a-4326-a141-556f43239520' },
            { valueUri: 'urn:uuid:c757873d-ec9a-4326-a141-556f43239520asdf' },
          ],
        }],
      };
      expect(validator.validateQuestionnaireResponse(qr, q)).toEqual([
        expect.objectContaining({
          severity: 'error',
          code: 'qr-uri-invalid-uuid',
          path: 'QuestionnaireResponse.item[0].answer[2].value.ofType(uri)',
        }),
      ]);
    });

    it('validates questionnaire-unitValueSet and prewarms its canonical URL', () => {
      const cache = new ValueSetCache();
      cache.setValueSetFile('http://hl7.org/fhir/ValueSet/jurisdiction', {
        resourceType: 'ValueSet',
        url: 'http://hl7.org/fhir/ValueSet/jurisdiction',
        compose: { include: [{ system: 'urn:iso:std:iso:3166' }] },
      });
      const validator = new QuestionnaireValidator(cache);
      const q = {
        resourceType: 'Questionnaire',
        status: 'active',
        item: [{
          linkId: 'q1',
          type: 'quantity',
          repeats: true,
          extension: [{
            url: 'http://hl7.org/fhir/StructureDefinition/questionnaire-unitValueSet',
            valueCanonical: 'http://hl7.org/fhir/ValueSet/jurisdiction',
          }],
        }],
      };
      expect(collectQuestionnaireAnswerValueSets(q)).toEqual(['http://hl7.org/fhir/ValueSet/jurisdiction']);

      const qr = {
        resourceType: 'QuestionnaireResponse',
        status: 'completed',
        item: [{
          linkId: 'q1',
          answer: [
            { valueQuantity: { value: 10, system: 'urn:iso:std:iso:3166', code: 'AU' } },
            { valueQuantity: { value: 10, unit: 'kilometer', system: 'http://unitsofmeasure.org' } },
            { valueQuantity: { value: 10, unit: 'kilometer', system: 'http://unitsofmeasure.org', code: 'km' } },
          ],
        }],
      };
      const issues = validator.validateQuestionnaireResponse(qr, q);
      expect(issues).toHaveLength(2);
      expect(issues.every(i => i.severity === 'error' && i.code === 'invariant')).toBe(true);
    });

    it('warns on nested Questionnaire item.enableWhen[].answerCoding without a system (Fix #74a)', () => {
      const validator = new QuestionnaireValidator(new ValueSetCache());
      const q = {
        resourceType: 'Questionnaire',
        status: 'active',
        item: [{
          linkId: 'outer',
          type: 'group',
          item: [{
            linkId: 'inner',
            type: 'boolean',
            enableWhen: [{
              question: 'gate',
              operator: '=',
              answerCoding: { code: 'yes' },
            }],
          }],
        }],
      };

      const issues = validator.validateAnyResource(q, undefined, {}, 'R4');
      expect(issues).toContainEqual(expect.objectContaining({
        severity: 'warning',
        code: 'terminology-coding-missing-system',
        path: 'Questionnaire.item[0].item[0].enableWhen[0].answerCoding',
      }));
    });
  });
});

describe("questionnaire-derivation-validator", () => {
  const BASE_URL = 'http://hl7.org/fhir/test/Questionnaire/q-base';

  const BASE_QUESTIONNAIRE = {
    resourceType: 'Questionnaire',
    url: BASE_URL,
    status: 'active',
    item: [
      { linkId: 'a1', type: 'string', required: false, repeats: false },
      { linkId: 'a2', type: 'display' },
      {
        linkId: 'a3',
        type: 'group',
        repeats: true,
        item: [
          {
            linkId: 'b1',
            type: 'coding',
            required: true,
            repeats: false,
            answerOption: [
              { valueCoding: { system: 'http://example.org/cs', code: 'c1' } },
              { valueCoding: { system: 'http://example.org/cs', code: 'c2' } },
            ],
          },
          { linkId: 'b2', type: 'date', required: false, repeats: true },
          { linkId: 'b3', type: 'boolean', required: true, repeats: true },
        ],
      },
      { linkId: 'a4', type: 'integer', required: false, repeats: false, maxLength: 10 },
      { linkId: 'a5-text', type: 'text', required: false, repeats: false },
    ],
  };

  function derivationExtension(code: string) {
    return [{
      extension: [{
        url: 'http://hl7.org/fhir/StructureDefinition/questionnaire-derivationType',
        valueCoding: { system: 'http://hl7.org/fhir/questionnaire-derivationType', code },
      }],
    }];
  }

  describe('QuestionnaireValidator — derivedFrom validation', () => {
    const validator = new QuestionnaireValidator(new ValueSetCache());
    const lookup = (url: string) => (url === BASE_URL ? BASE_QUESTIONNAIRE : null);

    it('warns when the derivedFrom Questionnaire cannot be resolved', () => {
      const q = {
        resourceType: 'Questionnaire',
        status: 'draft',
        derivedFrom: ['http://example.org/Questionnaire/missing'],
      };
      const issues = validator.validateQuestionnaire(q, 'Questionnaire', 'R4', lookup);
      expect(issues).toEqual([
        expect.objectContaining({
          severity: 'warning',
          code: 'questionnaire-derivation-not-found',
          path: 'Questionnaire.derivedFrom[0]',
        }),
      ]);
    });

    it('warns when derivedFrom resolves but has no questionnaire-derivationType extension', () => {
      const q = {
        resourceType: 'Questionnaire',
        status: 'draft',
        derivedFrom: [BASE_URL],
      };
      const issues = validator.validateQuestionnaire(q, 'Questionnaire', 'R4', lookup);
      expect(issues).toEqual([
        expect.objectContaining({
          severity: 'warning',
          code: 'questionnaire-derivation-type-missing',
          path: 'Questionnaire.derivedFrom[0]',
        }),
      ]);
    });

    it('enforces compliesWith rules including rejecting extra linkIds', () => {
      const q = {
        resourceType: 'Questionnaire',
        status: 'active',
        derivedFrom: [BASE_URL],
        _derivedFrom: derivationExtension('compliesWith'),
        item: [
          { linkId: 'a1', type: 'integer', required: false, repeats: true },
          { linkId: 'a2', type: 'string' },
          {
            linkId: 'a3',
            type: 'group',
            repeats: true,
            item: [
              {
                linkId: 'b1',
                type: 'coding',
                required: false,
                repeats: true,
                answerOption: [
                  { valueCoding: { system: 'http://example.org/cs', code: 'c1' } },
                  { valueCoding: { system: 'http://example.org/cs', code: 'c3' } },
                ],
              },
              { linkId: 'b2', type: 'dateTime', required: true, repeats: true },
              { linkId: 'b3', type: 'text', required: false, repeats: false },
            ],
          },
          { linkId: 'a4', type: 'decimal', maxLength: 20 },
          { linkId: 'extra', type: 'time' },
        ],
      };

      const issues = withQuestionnaireLookup(lookup, () =>
        validator.validateAnyResource(q, undefined, {}, 'R5'),
      );
      const errors = issues.filter(i => i.severity === 'error');
      expect(errors.map(e => `${e.code}@${e.path}`)).toEqual([
        'questionnaire-derivation-type-incompatible@Questionnaire.item[0].type',
        'questionnaire-derivation-repeats-incompatible@Questionnaire.item[0].repeats',
        'questionnaire-derivation-type-incompatible@Questionnaire.item[1].type',
        'questionnaire-derivation-repeats-incompatible@Questionnaire.item[2].item[0].repeats',
        'questionnaire-derivation-required-incompatible@Questionnaire.item[2].item[0].required',
        'questionnaire-derivation-answer-option-invalid@Questionnaire.item[2].item[0].answerOption[1]',
        'questionnaire-derivation-type-incompatible@Questionnaire.item[2].item[1].type',
        'questionnaire-derivation-type-incompatible@Questionnaire.item[2].item[2].type',
        'questionnaire-derivation-required-incompatible@Questionnaire.item[2].item[2].required',
        'questionnaire-derivation-type-incompatible@Questionnaire.item[3].type',
        'questionnaire-derivation-maxlength-incompatible@Questionnaire.item[3].maxLength',
        'questionnaire-derivation-item-not-found@Questionnaire.item[4]',
      ]);
    });

    it('allows extra items under extends while enforcing compatibility on inherited items', () => {
      const q = {
        resourceType: 'Questionnaire',
        status: 'active',
        derivedFrom: [BASE_URL],
        _derivedFrom: derivationExtension('extends'),
        item: [
          { linkId: 'a5-text', type: 'string', required: true, repeats: false },
          { linkId: 'extra', type: 'time' },
        ],
      };

      const issues = validator.validateQuestionnaire(q, 'Questionnaire', 'R5', lookup);
      expect(issues).toEqual([]);
    });

    it('skips compliance checks for inspiredBy derivation', () => {
      const q = {
        resourceType: 'Questionnaire',
        status: 'active',
        derivedFrom: [BASE_URL],
        _derivedFrom: derivationExtension('inspiredBy'),
        item: [{ linkId: 'a1', type: 'integer', repeats: true }],
      };

      expect(validator.validateQuestionnaire(q, 'Questionnaire', 'R5', lookup)).toEqual([]);
    });

    it('validates contained Questionnaire derivedFrom inside a QuestionnaireResponse', () => {
      const qr = {
        resourceType: 'QuestionnaireResponse',
        status: 'completed',
        questionnaire: '#q-contained',
        contained: [{
          resourceType: 'Questionnaire',
          id: 'q-contained',
          status: 'draft',
          derivedFrom: ['http://example.org/Questionnaire/unknown'],
        }],
      };
      const issues = validator.validateAnyResource(qr, undefined, {}, 'R4');
      expect(issues).toContainEqual(expect.objectContaining({
        severity: 'warning',
        code: 'questionnaire-derivation-not-found',
        path: 'QuestionnaireResponse.contained[0].derivedFrom[0]',
      }));
    });
  });
});

describe("questionnaire-enable-when-targets", () => {
  const when = (question?: string) => [{ ...(question === undefined ? {} : { question }), operator: 'exists', answerBoolean: true }];
  const check = (items: unknown[]) => validateEnableWhenTargets(items, 'Questionnaire.item')
    .map(issue => [issue.path, issue.severity, issue.message]);

  describe('where a Questionnaire item\'s enableWhen points', () => {
    it('accepts an earlier question, in its own group or an earlier one, and an enclosing group', () => {
      expect(check([
        { linkId: 'smoker', type: 'boolean' },
        { linkId: 'history', type: 'group', item: [
          { linkId: 'since', type: 'date', enableWhen: when('smoker') },
          { linkId: 'packs', type: 'integer', enableWhen: when('since') },
          { linkId: 'note', type: 'string', enableWhen: when('history') },
        ] },
      ])).toEqual([]);
    });

    // KBV's forms condition a question on one further down (MF_6).
    it('warns about a target further down', () => {
      expect(check([
        { linkId: 'MF_5', type: 'string', enableWhen: when('MF_6') },
        { linkId: 'MF_6', type: 'boolean' },
      ])).toEqual([['Questionnaire.item[0]', 'warning', 'The target of this enableWhen rule (MF_6) comes after the question itself']]);
    });

    it('rejects a missing, unknown, own or inner target', () => {
      expect(check([
        { linkId: 'a', type: 'boolean', enableWhen: when() },
        { linkId: 'b', type: 'boolean', enableWhen: when('nowhere') },
        { linkId: 'c', type: 'boolean', enableWhen: when('c') },
        { linkId: 'd', type: 'group', enableWhen: when('d1'), item: [{ linkId: 'd1', type: 'boolean' }] },
      ])).toEqual([
        ['Questionnaire.item[0]', 'error', 'Questions with an enableWhen must have a value for the question link'],
        ['Questionnaire.item[1]', 'error', "Unable to find an item with the linkId 'nowhere' which is referenced in the enableWhen for 'b'"],
        ['Questionnaire.item[2]', 'error', "Target for this question enableWhen can't reference itself"],
        ['Questionnaire.item[3]', 'error', 'Questions with an enableWhen cannot refer to an inner question for its enableWhen condition'],
      ]);
    });
  });
});

describe("questionnaire-enable-when-validation", () => {
  const validator = new QuestionnaireValidator(new ValueSetCache());

  describe('QuestionnaireValidator — enableWhen & scoping', () => {
    const simpleQuestionnaire = {
      resourceType: 'Questionnaire',
      url: 'http://example.org/Questionnaire/enable-when-simple',
      status: 'draft',
      item: [
        { linkId: 'condition', text: 'condition', type: 'boolean', required: true, repeats: false },
        {
          linkId: 'enable-when',
          text: 'enable when condition true',
          type: 'boolean',
          enableWhen: [{ question: 'condition', operator: '=', answerBoolean: true }],
          required: true,
          repeats: false,
        },
      ],
    };

    it('rejects answers on items disabled by enableWhen and allows them when enabled', () => {
      const disabledAnswered = {
        resourceType: 'QuestionnaireResponse',
        questionnaire: simpleQuestionnaire.url,
        status: 'completed',
        item: [
          { linkId: 'condition', answer: [{ valueBoolean: false }] },
          { linkId: 'enable-when', answer: [{ valueBoolean: false }] },
        ],
      };
      expect(validator.validateQuestionnaireResponse(disabledAnswered, simpleQuestionnaire)).toEqual([
        expect.objectContaining({
          code: 'qr-enablewhen-not-enabled',
          path: 'QuestionnaireResponse.item[1]',
          severity: 'error',
        }),
      ]);

      const enabledAnswered = {
        resourceType: 'QuestionnaireResponse',
        questionnaire: simpleQuestionnaire.url,
        status: 'completed',
        item: [
          { linkId: 'condition', answer: [{ valueBoolean: true }] },
          { linkId: 'enable-when', answer: [{ valueBoolean: false }] },
        ],
      };
      expect(validator.validateQuestionnaireResponse(enabledAnswered, simpleQuestionnaire)).toEqual([]);
    });

    it('scopes enableWhen and required child checks per repeating group instance', () => {
      const nestedQuestionnaire = {
        resourceType: 'Questionnaire',
        url: 'http://example.org/Questionnaire/enable-when-nested',
        status: 'draft',
        item: [{
          linkId: 'group',
          text: 'group',
          type: 'group',
          repeats: true,
          item: simpleQuestionnaire.item,
        }],
      };
      const response = {
        resourceType: 'QuestionnaireResponse',
        questionnaire: nestedQuestionnaire.url,
        status: 'completed',
        item: [
          // group[0]: enabled and answered -> valid
          { linkId: 'group', item: [{ linkId: 'condition', answer: [{ valueBoolean: true }] }, { linkId: 'enable-when', answer: [{ valueBoolean: false }] }] },
          // group[1]: disabled and answered -> qr-enablewhen-not-enabled at item[1].item[1]
          { linkId: 'group', item: [{ linkId: 'condition', answer: [{ valueBoolean: false }] }, { linkId: 'enable-when', answer: [{ valueBoolean: false }] }] },
          // group[2]: enabled and missing required child -> required at item[2]
          { linkId: 'group', item: [{ linkId: 'condition', answer: [{ valueBoolean: true }] }] },
          // group[3]: disabled and absent -> valid (not required when disabled)
          { linkId: 'group', item: [{ linkId: 'condition', answer: [{ valueBoolean: false }] }] },
        ],
      };

      const issues = validator.validateQuestionnaireResponse(response, nestedQuestionnaire);
      expect(issues.map(issue => [issue.code, issue.path, issue.severity])).toEqual([
        ['qr-enablewhen-not-enabled', 'QuestionnaireResponse.item[1].item[1]', 'error'],
        ['required', 'QuestionnaireResponse.item[2]', 'error'],
      ]);
    });

    it('evaluates fiphr-ext-questionnaire-enablewhen relative to QuestionnaireResponse', () => {
      const fiphrQuestionnaire = {
        resourceType: 'Questionnaire',
        url: 'http://example.org/Questionnaire/fiphr-enablewhen',
        status: 'draft',
        item: [
          { linkId: 'condition', text: 'condition', type: 'boolean', required: true },
          {
            linkId: 'enable-when',
            text: 'enable when condition true',
            type: 'boolean',
            required: true,
            extension: [{
              url: 'http://phr.kanta.fi/StructureDefinition/fiphr-ext-questionnaire-enablewhen',
              valueString: "QuestionnaireResponse.descendants().where(linkId='condition').answer.value.ofType(boolean)",
            }],
          },
        ],
      };

      const failResponse = {
        resourceType: 'QuestionnaireResponse',
        questionnaire: fiphrQuestionnaire.url,
        status: 'completed',
        item: [
          { linkId: 'condition', answer: [{ valueBoolean: false }] },
          { linkId: 'enable-when', answer: [{ valueBoolean: false }] },
        ],
      };
      expect(validator.validateQuestionnaireResponse(failResponse, fiphrQuestionnaire)).toEqual([
        expect.objectContaining({
          code: 'qr-enablewhen-not-enabled',
          path: 'QuestionnaireResponse.item[1]',
          severity: 'error',
        }),
      ]);

      const passResponse = {
        resourceType: 'QuestionnaireResponse',
        questionnaire: fiphrQuestionnaire.url,
        status: 'completed',
        item: [
          { linkId: 'condition', answer: [{ valueBoolean: true }] },
          { linkId: 'enable-when', answer: [{ valueBoolean: false }] },
        ],
      };
      expect(validator.validateQuestionnaireResponse(passResponse, fiphrQuestionnaire)).toEqual([]);
    });
  });
});

describe("questionnaire-prewarm-host-context", () => {
  const system = 'https://example.test/CodeSystem/host-questionnaire';
  const valueSet = 'https://example.test/ValueSet/host-questionnaire';
  const originalSource = getProfileSource();
  afterEach(() => setProfileSource(originalSource));
  const source = (calls: Array<{ type: string; version?: string; context?: ProfileSourceContext }>, delay?: (context?: ProfileSourceContext) => Promise<void>) => ({
    async findCanonicalResource(_canonical: string, type: string, version: string | undefined, context?: ProfileSourceContext) {
      calls.push({ type, version, context: context ? { ...context } : undefined });
      if (delay) await delay(context);
      return type === 'ValueSet'
        ? { resourceType: 'ValueSet', url: valueSet, version: '2.0.0', compose: { include: [{ system, version: '2.0.0' }] } }
        : { resourceType: 'CodeSystem', url: system, version: '2.0.0', content: 'complete',
            concept: [{ code: 'a', display: `${context?.organizationId}:${context?.fhirVersion}` }] };
    },
  });
  const issues = (cache: ValueSetCache, display: string) => validateQuestionnaireCodingAnswer(
    { valueCoding: { system, version: '2.0.0', code: 'a', display } },
    { linkId: 'choice', type: 'choice', answerValueSet: valueSet }, 'answer', cache, false).map(issue => issue.code);
  const wrongDisplay = ['qr-display-mismatch', 'qr-code-not-in-valueset'];

  describe('Questionnaire prewarm host source context', () => {
    for (const release of ['R4', 'R5', 'R6'] as const) it(`host ${release} explicit override retains tenant and version, cold/warm`, async () => {
      const calls: Array<{ type: string; version?: string; context?: ProfileSourceContext }> = [];
      setProfileSource(source(calls));
      const cache = new ValueSetCache(); const validator = new ValueSetValidator(cache, undefined, []);
      validator.setResolutionConfig({ strategy: 'local-only' });
      const context: ProfileSourceContext = { organizationId: 91, serverId: 9, fhirVersion: 'R4' };
      await validator.withSourceContext(context, async () => {
        for (let warm = 0; warm < 2; warm++) {
          await validator.prewarmValueSet(`${valueSet}|2.0.0`, release);
          cache.sourceContexts.run(release, () => {
            expect(cache.getCodeSystemFile(versionedCacheKey(system, '2.0.0', release))?.version).toBe('2.0.0');
            expect(issues(cache, `91:${release}`)).toEqual([]);
            expect(issues(cache, 'wrong')).toEqual(wrongDisplay);
          });
        }
      });
      expect(calls).toHaveLength(2);
      expect(calls.every(call => call.context?.organizationId === 91 && call.context?.serverId === 9 && call.context?.fhirVersion === release && call.version === '2.0.0')).toBe(true);
    });
    it('overlapping async host scopes retain request-entry identities after await', async () => {
      const calls: Array<{ type: string; version?: string; context?: ProfileSourceContext }> = [];
      let releaseA!: () => void; let sawA!: () => void;
      const waitingA = new Promise<void>(resolve => { releaseA = resolve; });
      const enteredA = new Promise<void>(resolve => { sawA = resolve; });
      setProfileSource(source(calls, async context => { if (context?.organizationId === 101) { sawA(); await waitingA; } }));
      const cache = new ValueSetCache(); const validator = new ValueSetValidator(cache, undefined, []);
      validator.setResolutionConfig({ strategy: 'local-only' });
      const contextA: ProfileSourceContext = { organizationId: 101, serverId: 1, fhirVersion: 'R4' };
      const contextB: ProfileSourceContext = { organizationId: 102, serverId: 2, fhirVersion: 'R5' };
      const requestA = validator.withSourceContext(contextA, () => validator.prewarmValueSet(`${valueSet}|2.0.0`, 'R4'));
      await enteredA;
      await validator.withSourceContext(contextB, () => validator.prewarmValueSet(`${valueSet}|2.0.0`, 'R5'));
      releaseA(); await requestA;
      for (const context of [contextA, contextB]) cache.sourceContexts.runWith(context, () => {
        expect(issues(cache, `${context.organizationId}:${context.fhirVersion}`)).toEqual([]);
        expect(issues(cache, 'wrong')).toEqual(wrongDisplay);
      });
      expect(calls.filter(call => call.context?.organizationId === 101)).toHaveLength(2);
      expect(calls.filter(call => call.context?.organizationId === 102)).toHaveLength(2);
    });
    it('host scoped lookup never consumes an intentional plain cache from another source', () => {
      setProfileSource(source([])); const cache = new ValueSetCache();
      cache.setCodeSystem(system, { resourceType: 'CodeSystem', url: system, version: '2.0.0', content: 'complete', concept: [{ code: 'a', display: 'Wrong source' }] });
      cache.sourceContexts.runWith({ organizationId: 303, serverId: 3, fhirVersion: 'R4' }, () => expect(issues(cache, 'elsewhere')).toEqual([]));
    });
    it('direct Coding consumer snapshots bound tenant before consulting cache', () => {
      setProfileSource(source([])); const cache = new ValueSetCache();
      const validator = new ValueSetValidator(cache, undefined, []);
      cache.setCodeSystem(system, { resourceType: 'CodeSystem', url: system, version: '2.0.0', content: 'complete', concept: [{ code: 'a', display: 'Wrong source' }] });
      validator.setSourceContext({ organizationId: 404, serverId: 4, fhirVersion: 'R4' });
      expect(issues(cache, 'elsewhere')).toEqual([]);
    });

  });
});

describe("questionnaire-response", () => {
  const valueSetCache = new ValueSetCache();
  const validator = new QuestionnaireValidator(valueSetCache);

  describe('QuestionnaireValidator — QuestionnaireResponse', () => {
    it('flags missing status as error', () => {
      const qr = {
        resourceType: 'QuestionnaireResponse',
        id: 'qr-1',
        questionnaire: 'http://example.org/Questionnaire/test',
        item: [{ linkId: 'q1', answer: [{ valueString: 'hello' }] }],
      };

      const issues = validator.validateQuestionnaireResponse(qr);
      const statusIssues = issues.filter(i => i.code === 'qr-missing-status');
      expect(statusIssues).toHaveLength(1);
      expect(statusIssues[0].severity).toBe('error');
    });

    it('flags missing linkId in response item', () => {
      const qr = {
        resourceType: 'QuestionnaireResponse',
        id: 'qr-2',
        status: 'completed',
        item: [{ answer: [{ valueString: 'hello' }] }],
      };

      const issues = validator.validateQuestionnaireResponse(qr);
      const linkIdIssues = issues.filter(i => i.code === 'qr-missing-linkid');
      expect(linkIdIssues).toHaveLength(1);
      expect(linkIdIssues[0].severity).toBe('error');
    });

    it('normalizes malformed response items instead of trusting their shape', () => {
      const issues = validator.validateQuestionnaireResponse({
        resourceType: 'QuestionnaireResponse',
        status: 'completed',
        item: [{ linkId: 42, answer: [null] }],
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'qr-missing-linkid',
        path: 'QuestionnaireResponse.item[0].linkId',
      }));
    });

    it('reports a malformed answer value without throwing', () => {
      const issues = validator.validateQuestionnaireResponse({
        resourceType: 'QuestionnaireResponse',
        status: 'completed',
        item: [{ linkId: 'choice', answer: [{ valueCoding: null }] }],
      }, {
        resourceType: 'Questionnaire',
        status: 'active',
        item: [{ linkId: 'choice', type: 'choice' }],
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'qr-type-mismatch',
        path: 'QuestionnaireResponse.item[0].answer[0].value',
      }));
    });

    // sIRB's populated responses answer a choice question with a Coding that
    // names only a display.
    it('types a Coding answer by its property whatever it carries', () => {
      const issues = validator.validateQuestionnaireResponse({
        resourceType: 'QuestionnaireResponse',
        status: 'completed',
        item: [{ linkId: 'site', answer: [{ valueCoding: { display: 'Central Campus Test University' } }] }],
      }, {
        resourceType: 'Questionnaire',
        status: 'active',
        item: [{ linkId: 'site', type: 'choice' }],
      });

      expect(issues.filter(issue => issue.code === 'qr-type-mismatch')).toEqual([]);
    });

    it('validates nested QuestionnaireResponse items below answers', () => {
      const issues = validator.validateQuestionnaireResponse({
        resourceType: 'QuestionnaireResponse',
        status: 'completed',
        item: [{
          linkId: 'parent',
          answer: [{ valueString: 'yes', item: [{}] }],
        }],
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'qr-missing-linkid',
        path: 'QuestionnaireResponse.item[0].answer[0].item[0].linkId',
      }));
    });

    it('validates deeply nested response trees without recursive stack growth', () => {
      const questionnaireRoot: Record<string, unknown> = {
        linkId: 'q-0',
        type: 'group',
      };
      const responseRoot: Record<string, unknown> = { linkId: 'q-0' };
      let questionnaireItem = questionnaireRoot;
      let responseItem = responseRoot;
      for (let index = 1; index < 5_000; index++) {
        const nextQuestion = { linkId: `q-${index}`, type: 'group' };
        const nextResponse = { linkId: `q-${index}` };
        questionnaireItem.item = [nextQuestion];
        responseItem.item = [nextResponse];
        questionnaireItem = nextQuestion;
        responseItem = nextResponse;
      }

      expect(() => validator.validateQuestionnaireResponse({
        resourceType: 'QuestionnaireResponse',
        status: 'completed',
        item: [responseRoot],
      }, {
        resourceType: 'Questionnaire',
        status: 'active',
        item: [questionnaireRoot],
      })).not.toThrow();
    });

    it('terminates safely for cyclic response and questionnaire item graphs', () => {
      const questionnaireItem: Record<string, unknown> = {
        linkId: 'group',
        type: 'group',
      };
      questionnaireItem.item = [questionnaireItem];
      const responseItem: Record<string, unknown> = { linkId: 'group' };
      responseItem.item = [responseItem];

      expect(() => validator.validateQuestionnaireResponse({
        resourceType: 'QuestionnaireResponse',
        status: 'completed',
        item: [responseItem],
      }, {
        resourceType: 'Questionnaire',
        status: 'active',
        item: [questionnaireItem],
      })).not.toThrow();
    });

    it('ignores malformed contained and response values without throwing', () => {
      expect(() => validator.validateAnyResource({
        resourceType: 'QuestionnaireResponse',
        status: 'completed',
        contained: [null, 42, 'invalid'],
        item: [{ linkId: 'question', answer: [null] }],
      })).not.toThrow();
    });

    it('returns no issues for valid QuestionnaireResponse', () => {
      const qr = {
        resourceType: 'QuestionnaireResponse',
        id: 'qr-3',
        status: 'completed',
        questionnaire: 'http://example.org/Questionnaire/test',
        item: [{ linkId: 'q1', answer: [{ valueString: 'hello' }] }],
      };

      const issues = validator.validateQuestionnaireResponse(qr);
      expect(issues).toHaveLength(0);
    });

    it('can warn when a QuestionnaireResponse questionnaire reference is not resolved by the engine', () => {
      const qr = {
        resourceType: 'QuestionnaireResponse',
        id: 'qr-unresolved-questionnaire',
        status: 'completed',
        questionnaire: 'Questionnaire/5497895',
        item: [{ linkId: 'q1', answer: [{ valueString: 'hello' }] }],
      };

      const issues = validator.validateQuestionnaireResponse(qr, undefined, {
        warnOnUnresolvedQuestionnaireReference: true,
      });

      expect(issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          code: 'questionnaire-reference-not-resolved',
          path: 'QuestionnaireResponse',
          severity: 'warning',
        }),
      ]));
    });

    it('reports a canonical that resolves to the wrong conformance resource type', () => {
      const canonical = 'http://example.org/ValueSet/not-a-questionnaire';
      valueSetCache.setValueSetFile(canonical, {
        resourceType: 'ValueSet',
        url: canonical,
        status: 'active',
      });

      const issues = validator.validateQuestionnaireResponse({
        resourceType: 'QuestionnaireResponse',
        status: 'completed',
        questionnaire: canonical,
      }, undefined, { warnOnUnresolvedQuestionnaireReference: true });
      valueSetCache.clear();

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'questionnaire-reference-wrong-type',
        severity: 'error',
        path: 'QuestionnaireResponse.questionnaire',
      }));
    });

    it('does not read wrong-type canonicals from another validator cache', () => {
      const canonical = 'http://example.org/canonical/shared-only';
      valueSetCache.setValueSetFile(canonical, {
        resourceType: 'ValueSet',
        url: canonical,
        status: 'active',
      });
      const isolatedValidator = new QuestionnaireValidator(new ValueSetCache());

      const issues = isolatedValidator.validateQuestionnaireResponse({
        resourceType: 'QuestionnaireResponse',
        status: 'completed',
        questionnaire: canonical,
      }, undefined, { warnOnUnresolvedQuestionnaireReference: true });
      valueSetCache.clear();

      expect(issues.some(issue => issue.code === 'questionnaire-reference-wrong-type')).toBe(false);
    });

    it('applies maxDecimalPlaces to decimal and quantity answers', () => {
      const questionnaire = {
        resourceType: 'Questionnaire',
        status: 'active',
        item: [
          {
            linkId: 'decimal',
            type: 'decimal',
            extension: [{
              url: 'http://hl7.org/fhir/StructureDefinition/maxDecimalPlaces',
              valueInteger: 2,
            }],
          },
          {
            linkId: 'quantity',
            type: 'quantity',
            extension: [{
              url: 'http://hl7.org/fhir/StructureDefinition/maxDecimalPlaces',
              valueInteger: 2,
            }],
          },
        ],
      };
      const qr = {
        resourceType: 'QuestionnaireResponse',
        status: 'completed',
        item: [
          { linkId: 'decimal', answer: [{ valueDecimal: 1.666 }] },
          { linkId: 'quantity', answer: [{ valueQuantity: { value: 1.666, unit: 'm' } }] },
        ],
      };

      const issues = validator.validateQuestionnaireResponse(qr, questionnaire);

      expect(issues.filter(i => i.code === 'questionnaire-sdc-maxdecimalplaces')).toHaveLength(2);
    });

    it('requires an echoed item text to be the question text', () => {
      const questionnaire = {
        resourceType: 'Questionnaire',
        status: 'active',
        item: [
          { linkId: 'sleep', type: 'string', text: 'Trouble falling or staying asleep' },
          { linkId: 'mood', type: 'string' },
        ],
      };
      const qr = {
        resourceType: 'QuestionnaireResponse',
        status: 'completed',
        item: [
          { linkId: 'sleep', text: 'Trouble falling or staying asleep', answer: [{ valueString: 'no' }] },
          { linkId: 'sleep', text: 'Trouble sleeping', answer: [{ valueString: 'no' }] },
          { linkId: 'mood', text: 'Mood', answer: [{ valueString: 'fine' }] },
          { linkId: 'mood', answer: [{ valueString: 'fine' }] },
        ],
      };

      const issues = validator.validateQuestionnaireResponse(qr, questionnaire)
        .filter(issue => issue.code === 'qr-item-text-mismatch');

      expect(issues.map(issue => [issue.path, issue.severity, issue.message])).toEqual([
        ['QuestionnaireResponse.item[1]', 'error', 'If text exists, it must match the questionnaire definition for linkId sleep'],
        ['QuestionnaireResponse.item[2]', 'error', 'If text exists, it must match the questionnaire definition for linkId mood'],
      ]);
    });

    it('skips non-QuestionnaireResponse resources', () => {
      const patient = { resourceType: 'Patient', id: 'p1' };
      const issues = validator.validateQuestionnaireResponse(patient);
      expect(issues).toHaveLength(0);
    });
  });

  describe('QuestionnaireValidator — Questionnaire', () => {
    it('flags missing status as error', () => {
      const q = {
        resourceType: 'Questionnaire',
        id: 'q-1',
        item: [{ linkId: 'q1', type: 'string' }],
      };

      const issues = validator.validateQuestionnaire(q);
      const statusIssues = issues.filter(i => i.code === 'questionnaire-missing-status');
      expect(statusIssues).toHaveLength(1);
      expect(statusIssues[0].severity).toBe('error');
    });

    it('flags duplicate linkIds', () => {
      const q = {
        resourceType: 'Questionnaire',
        id: 'q-2',
        status: 'active',
        item: [
          { linkId: 'q1', type: 'string' },
          { linkId: 'q1', type: 'boolean' },
        ],
      };

      const issues = validator.validateQuestionnaire(q);
      const dupIssues = issues.filter(i => i.code === 'questionnaire-invariant-que-2');
      expect(dupIssues).toHaveLength(1);
    });

    it('uses the R5 que-1b warning for an empty group', () => {
      const q = {
        resourceType: 'Questionnaire',
        id: 'q-r5-empty-group',
        status: 'active',
        item: [{ linkId: 'group', type: 'group' }],
      };

      const issues = validator.validateQuestionnaire(q, 'Questionnaire', 'R5');
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'constraint-violation-que-1b',
        severity: 'warning',
        path: 'Questionnaire.item[0]',
      }));
      expect(issues.some(issue => issue.code === 'questionnaire-invariant-que-1')).toBe(false);
    });

    it('returns no issues for valid Questionnaire', () => {
      const q = {
        resourceType: 'Questionnaire',
        id: 'q-3',
        status: 'active',
        item: [
          { linkId: 'q1', type: 'string' },
          { linkId: 'q2', type: 'boolean' },
        ],
      };

      const issues = validator.validateQuestionnaire(q);
      expect(issues).toHaveLength(0);
    });

    it('allows answerOption on FHIR answer-capable Questionnaire item types', () => {
      const q = {
        resourceType: 'Questionnaire',
        id: 'q-answer-options',
        status: 'active',
        item: [
          {
            linkId: 'coding-question',
            type: 'coding',
            answerOption: [
              { valueCoding: { system: 'http://loinc.org', code: 'LA32971-6', display: 'Met' } },
            ],
          },
          {
            linkId: 'string-question',
            type: 'string',
            answerOption: [
              { valueString: 'Free text option' },
            ],
          },
        ],
      };

      const issues = validator.validateQuestionnaire(q);
      expect(issues.filter(i => i.code === 'questionnaire-invariant-que-5')).toHaveLength(0);
    });

    it('rejects answerOption on non-answer Questionnaire item types', () => {
      const q = {
        resourceType: 'Questionnaire',
        id: 'q-invalid-answer-options',
        status: 'active',
        item: [
          {
            linkId: 'display-with-options',
            type: 'display',
            answerOption: [
              { valueString: 'Invalid' },
            ],
          },
        ],
      };

      const issues = validator.validateQuestionnaire(q);
      expect(issues.filter(i => i.code === 'questionnaire-invariant-que-5')).toHaveLength(1);
    });
  });
});

describe("questionnaire-response-placement", () => {
  const validator = new QuestionnaireValidator(new ValueSetCache());

  const questionnaire = {
    resourceType: 'Questionnaire',
    status: 'active',
    item: [
      { linkId: 'name', type: 'string' },
      { linkId: 'history', type: 'group', item: [{ linkId: 'smoker', type: 'boolean' }, { linkId: 'since', type: 'date' }] },
      { linkId: 'consent', type: 'boolean', item: [{ linkId: 'consent-date', type: 'date' }] },
    ],
  };

  const messages = (items: unknown[]) => validator
    .validateQuestionnaireResponse({ resourceType: 'QuestionnaireResponse', status: 'completed', item: items }, questionnaire)
    .filter(issue => issue.code === 'structure' || issue.code === 'not-found')
    .map(issue => [issue.path, issue.message]);

  describe('QuestionnaireResponse items against the questionnaire\'s levels', () => {
    it('accepts items in place and in order, below groups and answers', () => {
      expect(messages([
        { linkId: 'name', answer: [{ valueString: 'Ann' }] },
        { linkId: 'history', item: [{ linkId: 'smoker', answer: [{ valueBoolean: true }] }, { linkId: 'since', answer: [{ valueDate: '2001' }] }] },
        { linkId: 'consent', answer: [{ valueBoolean: true, item: [{ linkId: 'consent-date', answer: [{ valueDate: '2020' }] }] }] },
      ])).toEqual([]);
    });

    it('reports an item the questionnaire defines on another level, at the level holding it', () => {
      expect(messages([{ linkId: 'smoker', answer: [{ valueBoolean: true }] }])).toEqual([
        ['QuestionnaireResponse', 'Structural Error: item with linkid smoker is in the wrong place'],
      ]);
    });

    it('reports items out of the questionnaire\'s order', () => {
      expect(messages([
        { linkId: 'history', item: [{ linkId: 'since', answer: [{ valueDate: '2001' }] }, { linkId: 'smoker', answer: [{ valueBoolean: true }] }] },
        { linkId: 'name', answer: [{ valueString: 'Ann' }] },
      ])).toEqual([
        ['QuestionnaireResponse', 'Structural Error: items are out of order'],
        ['QuestionnaireResponse.item[0]', 'Structural Error: items are out of order'],
      ]);
    });

    it('reports a non-repeating item that occurs more than once', () => {
      expect(messages([
        { linkId: 'name', answer: [{ valueString: 'Ann' }] },
        { linkId: 'name', answer: [{ valueString: 'Bob' }] },
      ])).toEqual([['QuestionnaireResponse', 'Only one response item with the linkId name allowed - found 2 items']]);
    });

    it('reports an unknown linkId once, at the level holding it', () => {
      expect(messages([{ linkId: 'history', item: [{ linkId: 'unknown', answer: [{ valueString: 'x' }] }] }])).toEqual([
        ['QuestionnaireResponse.item[0]', "LinkId 'unknown' not found in questionnaire"],
      ]);
    });
  });

  describe('a response authored outside the questionnaire\'s effective period', () => {
    const authored = (date: string) => validator.validateQuestionnaireResponse(
      { resourceType: 'QuestionnaireResponse', status: 'completed', authored: date },
      { resourceType: 'Questionnaire', status: 'active', effectivePeriod: { start: '2024-01-01', end: '2024-12-31' } },
    ).filter(issue => issue.code === 'questionnaire-authored-outside-period').map(issue => [issue.severity, issue.message]);

    it('draws a warning before the start and after the end', () => {
      expect(authored('2024-06-01T10:00:00Z')).toEqual([]);
      expect(authored('2023-12-31')).toEqual([['warning',
        "The authored date '2023-12-31' is before the start of the permitted period defined in the Questionnaire ('2024-01-01')"]]);
      expect(authored('2025-01-02')).toEqual([['warning',
        "The authored date '2025-01-02' is after the end of the permitted period defined in the Questionnaire ('2024-12-31')"]]);
    });
  });
});

describe("questionnaire-sdc-regex", () => {
  const REGEX_EXTENSION = 'http://hl7.org/fhir/StructureDefinition/regex';

  function questionMap(regex: string): Map<string, QuestionnaireItem> {
    return new Map([['q1', {
      linkId: 'q1',
      type: 'string',
      extension: [{ url: REGEX_EXTENSION, valueString: regex }],
    } as QuestionnaireItem]]);
  }

  function answer(value: string): unknown[] {
    return [{ linkId: 'q1', answer: [{ valueString: value }] }];
  }

  describe('questionnaire regex constraints', () => {
    it('flags an answer that does not match a valid pattern', () => {
      const issues = validateQuestionnaireSdcConstraints(
        answer('abc'), questionMap('^[0-9]+$'), 'QuestionnaireResponse',
      );
      expect(issues.map(issue => issue.code)).toEqual(['questionnaire-sdc-regex']);
    });

    it('accepts an answer that matches', () => {
      expect(validateQuestionnaireSdcConstraints(
        answer('123'), questionMap('^[0-9]+$'), 'QuestionnaireResponse',
      )).toEqual([]);
    });

    it('reports a pattern that does not compile instead of passing the answer', () => {
      const issues = validateQuestionnaireSdcConstraints(
        answer('abc'), questionMap('^[0-9'), 'QuestionnaireResponse',
      );

      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'questionnaire-sdc-regex-unevaluable',
        severity: 'warning',
        path: expect.stringContaining('QuestionnaireResponse'),
      });
      expect(issues[0].message).toContain('^[0-9');
    });

    it('keeps the unevaluable answer out of the message', () => {
      const issues = validateQuestionnaireSdcConstraints(
        answer('0123456789'), questionMap('^[0-9'), 'QuestionnaireResponse',
      );
      expect(issues[0].message).not.toContain('0123456789');
    });
  });
});
