import { describe, expect, it } from 'vitest';
import { dedupeIssues } from '../../core/validation-utils.js';
import { mapToHl7IssueType } from '../../core/operation-outcome-issue-mapping.js';
import type { StructureDefinition } from '../../core/structure-definition-types.js';
import { NarrativeValidator } from '../narrative-validator.js';
import { validateNarrativeProfileControls } from '../narrative-control-rules.js';

function makeNarrativeControlSd(url: string, valueCode: string): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url: 'http://example.org/StructureDefinition/narrative-ctrl',
    name: 'NarrativeCtrl',
    status: 'draft',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    snapshot: {
      element: [
        { id: 'Patient', path: 'Patient' },
        {
          id: 'Patient.text',
          path: 'Patient.text',
          extension: [{ url, valueCode }],
        },
      ],
    },
  };
}

describe('Narrative language and source controls', () => {
  const narrativeValidator = new NarrativeValidator();

  it('warns when narrative mixes language sections with unsectioned content', () => {
    const issues = narrativeValidator.validateNarrative({
      resourceType: 'Patient',
      text: {
        status: 'extensions',
        div: '<div xmlns="http://www.w3.org/1999/xhtml">Unsectioned<div xml:lang="en">English</div></div>',
      },
    }, 'Patient');
    const mixed = issues.filter(i => i.code === 'narrative-mixed-language-sections');
    expect(mixed).toHaveLength(1);
    expect(mixed[0].severity).toBe('warning');
    expect(mixed[0].path).toBe('Patient.text.div');
    expect(mapToHl7IssueType(mixed[0].code)).toBe('business-rule');
  });

  it('enforces _yes, _no, and _resource narrative-language-control rules', () => {
    const yesSd = makeNarrativeControlSd('http://hl7.org/fhir/StructureDefinition/narrative-language-control', '_yes');
    const noSd = makeNarrativeControlSd('http://hl7.org/fhir/StructureDefinition/narrative-language-control', '_no');
    const resSd = makeNarrativeControlSd('http://hl7.org/fhir/StructureDefinition/narrative-language-control', '_resource');

    const none = {
      resourceType: 'Patient',
      text: { status: 'extensions', div: '<div xmlns="http://www.w3.org/1999/xhtml">Plain text</div>' },
    };
    const yesFail = validateNarrativeProfileControls(none, yesSd, 'Patient');
    expect(yesFail).toHaveLength(1);
    expect(yesFail[0].code).toBe('narrative-language-sections-required');
    expect(mapToHl7IssueType(yesFail[0].code)).toBe('business-rule');
    expect(validateNarrativeProfileControls(none, noSd, 'Patient')).toEqual([]);

    const twoLang = {
      resourceType: 'Patient',
      language: 'en',
      text: {
        status: 'extensions',
        div: '<div xmlns="http://www.w3.org/1999/xhtml"><div xml:lang="pt" lang="pt">Pt</div><div xml:lang="de" lang="de">De</div></div>',
      },
    };
    expect(validateNarrativeProfileControls(twoLang, yesSd, 'Patient')).toEqual([]);
    const noFail = validateNarrativeProfileControls(twoLang, noSd, 'Patient');
    expect(noFail).toHaveLength(1);
    expect(noFail[0].code).toBe('narrative-language-sections-prohibited');
    expect(mapToHl7IssueType(noFail[0].code)).toBe('business-rule');

    const resFail = validateNarrativeProfileControls(twoLang, resSd, 'Patient');
    expect(resFail).toHaveLength(1);
    expect(resFail[0].code).toBe('narrative-language-section-missing');
    expect(mapToHl7IssueType(resFail[0].code)).toBe('business-rule');

    const twoLangOk = {
      resourceType: 'Patient',
      language: 'en',
      text: {
        status: 'extensions',
        div: '<div xmlns="http://www.w3.org/1999/xhtml"><div xml:lang="en" lang="en">En</div><div xml:lang="de" lang="de">De</div></div>',
      },
    };
    expect(validateNarrativeProfileControls(twoLangOk, resSd, 'Patient')).toEqual([]);
  });

  it('flags each unclassed text node for narrative-source-control and survives dedupe', () => {
    const sourceSd = makeNarrativeControlSd('http://hl7.org/fhir/StructureDefinition/narrative-source-control', 'warning');
    const patient = {
      resourceType: 'Patient',
      text: {
        status: 'extensions',
        div: '<div xmlns="http://www.w3.org/1999/xhtml">Text without container<h1 class="boilerplate">Heading</h1><p>More text without a source</p><p class="generated">Generated text</p></div>',
      },
    };

    const issues = validateNarrativeProfileControls(patient, sourceSd, 'Patient');
    expect(issues).toHaveLength(2);
    expect(issues.every(i => i.code === 'narrative-source-class-missing' && i.severity === 'error')).toBe(true);
    expect(issues[0].message).toContain('Text without container');
    expect(issues[1].message).toContain('More text without a source');
    expect(mapToHl7IssueType(issues[0].code)).toBe('business-rule');
    expect(dedupeIssues(issues)).toHaveLength(2);
  });
});
