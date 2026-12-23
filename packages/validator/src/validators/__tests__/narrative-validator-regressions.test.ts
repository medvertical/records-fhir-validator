import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { mapToHl7IssueType } from '../../core/operation-outcome-issue-mapping.js';
import type { StructureDefinition } from '../../core/structure-definition-types.js';
import { dedupeIssues } from '../../core/validation-utils.js';
import { evaluateHtmlChecksConstraint } from '../invariant-registry';
import { NarrativeValidator } from '../narrative-validator.js';
import { findXhtmlNestingViolations, validateNarrativeDiv, validateNarrativeProfileControls } from '../narrative-xhtml-rules.js';

describe("narrative-control-rules", () => {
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
      expect(issues[0].message).toContain('text node #1');
      expect(issues[1].message).toContain('text node #2');
      expect(issues[0].message).not.toContain('Text without container');
      expect(issues[1].message).not.toContain('More text without a source');
      expect(mapToHl7IssueType(issues[0].code)).toBe('business-rule');
      expect(dedupeIssues(issues)).toHaveLength(2);
    });
  });
});

describe("narrative-image-sources", () => {
  const validator = new NarrativeValidator();
  const narrative = (img: string) => ({
    status: 'generated',
    div: `<div xmlns="http://www.w3.org/1999/xhtml">Recording:<br/>${img}</div>`,
  });
  const imageFindings = (resource: Record<string, unknown>) => validator
    .validateNarrative(resource, String(resource.resourceType))
    .filter(issue => issue.code === 'narrative-image-target-not-found');

  describe('narrative image sources', () => {
    // Core example Media/sound draws '#11', which nothing in it carries.
    it('flags an image whose fragment names no id of the resource', () => {
      const media = { resourceType: 'Media', id: 'sound', text: narrative('<img src="#11" alt="diagram"/>') };

      expect(imageFindings(media)).toEqual([expect.objectContaining({
        severity: 'error',
        path: 'Media.text.div',
        message: "Image source '#11' does not resolve",
      })]);
    });

    // Spark's List/prognosis draws its family-history diagram from a contained Binary.
    it('resolves a fragment to a contained resource, an element id or an xhtml id', () => {
      const contained = { resourceType: 'List', id: 'prognosis', text: narrative('<img src="#image"/>'),
        contained: [{ resourceType: 'Binary', id: 'image', contentType: 'image/png' }] };
      const element = { resourceType: 'Media', id: 'm', text: narrative("<img src='#photo'/>"),
        content: { id: 'photo', contentType: 'image/png' } };
      const xhtml = { resourceType: 'Media', id: 'm', text: narrative('<img src="#fig"/><p id="fig">figure</p>') };

      expect([contained, element, xhtml].flatMap(imageFindings)).toEqual([]);
    });
  });
});

describe("narrative-language", () => {
  describe('NarrativeValidator language attributes', () => {
    it('does not treat xml:lang as the separate HTML lang attribute', () => {
      const issues = new NarrativeValidator().validateNarrative({
        resourceType: 'Patient',
        language: 'en-AU',
        text: {
          status: 'generated',
          div: '<div xmlns="http://www.w3.org/1999/xhtml" xml:lang="en-AU">text</div>',
        },
      }, 'Patient');

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'narrative-missing-htmllang',
        severity: 'warning',
        path: 'Patient',
      }));
    });

    it('reports xml:lang mismatches even when lang matches the resource', () => {
      const issues = new NarrativeValidator().validateNarrative({
        resourceType: 'Patient',
        language: 'en-AU',
        text: {
          status: 'generated',
          div: '<div xmlns="http://www.w3.org/1999/xhtml" lang="en-AU" xml:lang="de">text</div>',
        },
      }, 'Patient');

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'narrative-lang-mismatch',
        severity: 'warning',
        path: 'Patient',
      }));
    });

    it('compares BCP-47 language tags case-insensitively', () => {
      const issues = new NarrativeValidator().validateNarrative({
        resourceType: 'Patient',
        language: 'en-US',
        text: {
          status: 'generated',
          div: '<div xmlns="http://www.w3.org/1999/xhtml" lang="EN-us" xml:lang="en-us">text</div>',
        },
      }, 'Patient');

      expect(issues.find(issue => issue.code === 'narrative-lang-mismatch')).toBeUndefined();
    });
  });
});

describe("narrative-textlink", () => {
  const validator = new NarrativeValidator();

  const COMPOSITION_BASE = {
    resourceType: 'Composition',
    id: 'c0',
    status: 'final',
    type: { text: 'X' },
    date: '2024-01-01',
    title: 'T',
  };

  describe('NarrativeValidator textLink extension', () => {
    it('flags a local hyperlink whose XHTML target does not exist', () => {
      const resource = {
        ...COMPOSITION_BASE,
        text: {
          status: 'generated',
          div: '<div xmlns="http://www.w3.org/1999/xhtml"><a href="#missing">missing</a></div>',
        },
      };

      const issues = validator.validateNarrative(resource, 'Composition');

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'narrative-hyperlink-target-not-found',
        path: 'Composition.text.div',
        severity: 'error',
      }));
    });

    it('accepts a local hyperlink whose XHTML target exists', () => {
      const resource = {
        ...COMPOSITION_BASE,
        text: {
          status: 'generated',
          div: '<div xmlns="http://www.w3.org/1999/xhtml"><a href="#present">present</a><span id="present">x</span></div>',
        },
      };

      const issues = validator.validateNarrative(resource, 'Composition');

      expect(issues.filter(issue => issue.code === 'narrative-hyperlink-target-not-found')).toEqual([]);
    });

    it('resolves the IG-publisher contained-resource anchor idiom via <a name>', () => {
      const resource = {
        ...COMPOSITION_BASE,
        text: {
          status: 'generated',
          div:
            '<div xmlns="http://www.w3.org/1999/xhtml">' +
            '<a name="hcc0/med2"> </a>' +
            '<a href="#hcc0/med2">Nizatidine 15 MG/ML Oral Solution</a>' +
            '</div>',
        },
      };

      const issues = validator.validateNarrative(resource, 'Composition');

      expect(issues.filter(issue => issue.code === 'narrative-hyperlink-target-not-found')).toEqual([]);
    });

    it('resolves the questionnaire option-list anchor idiom via <a name>', () => {
      const resource = {
        ...COMPOSITION_BASE,
        text: {
          status: 'generated',
          div:
            '<div xmlns="http://www.w3.org/1999/xhtml">' +
            '<a href="#opt-item./68519-8">5 options</a>' +
            '<a name="opt-item./68519-8"> </a>' +
            '</div>',
        },
      };

      const issues = validator.validateNarrative(resource, 'Composition');

      expect(issues.filter(issue => issue.code === 'narrative-hyperlink-target-not-found')).toEqual([]);
    });

    it('does not treat name attributes on non-anchor elements as link targets', () => {
      const resource = {
        ...COMPOSITION_BASE,
        text: {
          status: 'generated',
          div:
            '<div xmlns="http://www.w3.org/1999/xhtml">' +
            '<span name="target">x</span>' +
            '<a href="#target">broken</a>' +
            '</div>',
        },
      };

      const issues = validator.validateNarrative(resource, 'Composition');

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'narrative-hyperlink-target-not-found',
        severity: 'error',
      }));
    });

    it('does not treat data-name on an anchor element as a link target', () => {
      const resource = {
        ...COMPOSITION_BASE,
        text: {
          status: 'generated',
          div:
            '<div xmlns="http://www.w3.org/1999/xhtml">' +
            '<a data-name="target">x</a>' +
            '<a href="#target">broken</a>' +
            '</div>',
        },
      };

      const issues = validator.validateNarrative(resource, 'Composition');

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'narrative-hyperlink-target-not-found',
        severity: 'error',
      }));
    });

    it('keeps one finding for every distinct unresolved target in the same div', () => {
      const resource = {
        ...COMPOSITION_BASE,
        text: {
          status: 'generated',
          div:
            '<div xmlns="http://www.w3.org/1999/xhtml">' +
            '<a href="#Patient_missing">Patient</a>' +
            '<a href="#Organization_missing">Organization</a>' +
            '</div>',
        },
      };

      const issues = dedupeIssues(validator.validateNarrative(resource, 'Composition'));

      expect(issues.filter(issue => issue.code === 'narrative-hyperlink-target-not-found'))
        .toHaveLength(2);
    });

    it('flags an htmlid that is not present in the rendered xhtml', () => {
      const resource = {
        ...COMPOSITION_BASE,
        contained: [{ resourceType: 'Patient', id: 'pat-1' }],
        text: {
          status: 'generated',
          div: '<div xmlns="http://www.w3.org/1999/xhtml"><span id="anchor-A">x</span></div>',
          extension: [
            {
              url: 'http://hl7.org/fhir/StructureDefinition/textLink',
              extension: [
                { url: 'htmlid', valueString: 'anchor-MISSING' },
                { url: 'data', valueUri: '#pat-1' },
              ],
            },
          ],
        },
      };

      const issues = validator.validateNarrative(resource, 'Composition');
      const htmlidIssue = issues.find(i => i.code === 'narrative-textlink-htmlid-not-found');
      expect(htmlidIssue).toBeDefined();
      expect(htmlidIssue!.severity).toBe('error');
      expect(htmlidIssue!.message).toContain("'anchor-MISSING'");
    });

    it('flags a data target absent from the structured resource without a duplicate URI error', () => {
      const resource = {
        ...COMPOSITION_BASE,
        contained: [{ resourceType: 'Patient', id: 'pat-1' }],
        text: {
          status: 'generated',
          div: '<div xmlns="http://www.w3.org/1999/xhtml"><span id="anchor-A">x</span></div>',
          extension: [
            {
              url: 'http://hl7.org/fhir/StructureDefinition/textLink',
              extension: [
                { url: 'htmlid', valueString: 'anchor-A' },
                { url: 'data', valueUri: '#unknown-target' },
              ],
            },
          ],
        },
      };

      const issues = validator.validateNarrative(resource, 'Composition');
      const targetIssue = issues.find(i => i.code === 'narrative-textlink-target-not-found');
      const uriIssue = issues.find(i => i.code === 'narrative-textlink-uri-no-target');
      expect(targetIssue).toBeDefined();
      expect(targetIssue!.severity).toBe('error');
      expect(targetIssue!.message).toContain("'#unknown-target'");
      expect(uriIssue).toBeUndefined();
    });

    it('does not accept a textLink data target supplied only by the rendered xhtml', () => {
      const resource = {
        ...COMPOSITION_BASE,
        text: {
          status: 'generated',
          div: `<div xmlns="http://www.w3.org/1999/xhtml"><span id='anchor-A'>x</span></div>`,
          extension: [
            {
              url: 'http://hl7.org/fhir/StructureDefinition/textLink',
              extension: [
                { url: 'htmlid', valueString: 'anchor-A' },
                { url: 'data', valueUri: '#anchor-A' },
              ],
            },
          ],
        },
      };

      const issues = validator.validateNarrative(resource, 'Composition');
      expect(issues.filter(i => i.code?.startsWith('narrative-textlink-')).map(i => i.code)).toEqual(['narrative-textlink-target-not-found']);
    });

    it('ignores extensions that are not the textLink URL', () => {
      const resource = {
        ...COMPOSITION_BASE,
        text: {
          status: 'generated',
          div: '<div xmlns="http://www.w3.org/1999/xhtml">x</div>',
          extension: [
            {
              url: 'http://example.org/some-other-extension',
              extension: [{ url: 'htmlid', valueString: 'anything' }],
            },
          ],
        },
      };

      const issues = validator.validateNarrative(resource, 'Composition');
      expect(issues.filter(i => i.code?.startsWith('narrative-textlink-'))).toHaveLength(0);
    });

    it('preserves incompleteness when an external data target cannot be checked', () => {
      const resource = {
        ...COMPOSITION_BASE,
        text: {
          status: 'generated',
          div: '<div xmlns="http://www.w3.org/1999/xhtml"><span id="anchor-A">x</span></div>',
          extension: [
            {
              url: 'http://hl7.org/fhir/StructureDefinition/textLink',
              extension: [
                { url: 'htmlid', valueString: 'anchor-A' },
                { url: 'data', valueUri: 'http://example.org/Patient/abc' },
              ],
            },
          ],
        },
      };

      const issues = validator.validateNarrative(resource, 'Composition');
      expect(issues).toContainEqual(expect.objectContaining({ code: 'narrative-textlink-target-unverified', severity: 'information', details: expect.objectContaining({ validationComplete: false }) }));
    });

    it('does not resolve htmlids that only occur inside XHTML comments', () => {
      const resource = {
        ...COMPOSITION_BASE,
        contained: [{ resourceType: 'Patient', id: 'pat-1' }],
        text: {
          status: 'generated',
          div: '<div xmlns="http://www.w3.org/1999/xhtml"><!-- <span id="hidden">x</span> --></div>',
          extension: [{
            url: 'http://hl7.org/fhir/StructureDefinition/textLink',
            extension: [
              { url: 'htmlid', valueString: 'hidden' },
              { url: 'data', valueUri: '#pat-1' },
            ],
          }],
        },
      };

      const issues = validator.validateNarrative(resource, 'Composition');
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'narrative-textlink-htmlid-not-found',
      }));
    });
  });
});

describe("narrative-textlink-data-targets", () => {
  interface TargetControl {
    id: string;
    resource: Record<string, unknown>;
    select?: 'root' | 'contained' | 'entry';
    boundBundle?: boolean;
    cloneSelected?: boolean;
    expectedCodes: string[];
    expectedComplete: boolean;
  }
  const controls = JSON.parse(readFileSync(new URL('./fixtures/narrative-textlink-data-targets.json', import.meta.url), 'utf8')) as TargetControl[];

  function selectedResource(control: TargetControl): Record<string, unknown> {
    let selected: unknown = control.resource;
    if (control.select === 'contained' && Array.isArray(control.resource.contained)) selected = control.resource.contained[0];
    if (control.select === 'entry' && Array.isArray(control.resource.entry)) selected = control.resource.entry[0].resource;
    if (typeof selected !== 'object' || selected === null || Array.isArray(selected)) throw new Error('Malformed controlled fixture');
    return control.cloneSelected ? structuredClone(selected) as Record<string, unknown> : selected as Record<string, unknown>;
  }

  describe('Narrative textLink target identity and unavailable context', () => {
    for (const control of controls) {
      it(control.id, () => {
        const resource = selectedResource(control);
        const issues = new NarrativeValidator().validateNarrative(resource, String(resource.resourceType),
          control.boundBundle ? control.resource : undefined).filter(issue => issue.code?.startsWith('narrative-textlink-'));
        expect(issues.map(issue => issue.code)).toEqual(control.expectedCodes);
        expect(issues.some(issue => typeof issue.details === 'object' && issue.details !== null && issue.details.validationComplete === false)).toBe(!control.expectedComplete);
        expect(issues.some(issue => issue.code === 'narrative-textlink-uri-no-target')).toBe(false);
        for (const issue of issues) {
          expect(issue.severity).toBe(issue.code === 'narrative-textlink-target-unverified' ? 'information' : 'error');
        }
      });
    }

    it('reports duplicate textLink targets across Bundle.entry.id and resource elements, plus invalid selector root types', () => {
      const composition = {
        resourceType: 'Composition',
        id: 'comp-1',
        text: {
          status: 'generated',
          div: '<div xmlns="http://www.w3.org/1999/xhtml"><span id="AAA">James</span><span id="AAAX">Judge</span></div>',
          extension: [
            {
              url: 'http://hl7.org/fhir/StructureDefinition/textLink',
              extension: [
                { url: 'htmlid', valueString: 'AAA' },
                { url: 'data', valueUri: 'Patient/AAA#AAA' },
              ],
            },
            {
              url: 'http://hl7.org/fhir/StructureDefinition/textLink',
              extension: [
                { url: 'htmlid', valueString: 'AAAX' },
                { url: 'data', valueUri: 'https://example.org/fhir/Patient/AAA' },
                { url: 'selector', valueString: 'Practitioner.name.given' },
              ],
            },
          ],
        },
      };
      const bundle = {
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          { fullUrl: 'https://example.org/fhir/Composition/comp-1', resource: composition },
          {
            id: 'AAA',
            fullUrl: 'https://example.org/fhir/Patient/AAA',
            resource: { resourceType: 'Patient', id: 'AAA' },
          },
        ],
      };

      const issues = new NarrativeValidator()
        .validateNarrative(composition, 'Composition', bundle)
        .filter(issue => issue.code?.startsWith('narrative-textlink-'));

      expect(issues.map(issue => ({ code: issue.code, severity: issue.severity }))).toEqual([
        { code: 'narrative-textlink-target-multiple', severity: 'error' },
        { code: 'narrative-textlink-selector-invalid', severity: 'error' },
      ]);
    });

    it('also emits structural-internal-uri-unresolved at the child valueUri path when a #fragment target is missing', () => {
      const composition = {
        resourceType: 'Composition',
        id: 'comp-missing-fragment',
        text: {
          status: 'generated',
          div: '<div xmlns="http://www.w3.org/1999/xhtml"><span id="h1">Text</span></div>',
          extension: [
            {
              url: 'http://hl7.org/fhir/StructureDefinition/textLink',
              extension: [
                { url: 'htmlid', valueString: 'h1' },
                { url: 'data', valueUri: '#AAA1234XJ' },
              ],
            },
          ],
        },
      };

      const issues = new NarrativeValidator().validateNarrative(composition, 'Composition');
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'narrative-textlink-target-not-found',
        severity: 'error',
        path: 'Composition.text',
      }));
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'structural-internal-uri-unresolved',
        severity: 'error',
        path: 'Composition.text.extension[0].extension[1].valueUri',
      }));
    });
  });
});

describe("narrative-txt2", () => {
  const XHTML_NS = 'http://www.w3.org/1999/xhtml';

  function txt2Issues(div: string, basePath = 'Patient.text', resourceType = 'Patient') {
    return validateNarrativeDiv(div, basePath, resourceType)
      .filter(issue => issue.code === 'narrative-txt2-violation');
  }

  describe('Narrative txt-2 (non-whitespace content) validation', () => {
    it('reports txt-2 for an empty generated table (hapi.fhir.org empty-Patient shape)', () => {
      const div =
        `<div xmlns="${XHTML_NS}"><table class="hapiPropertyTable"><tbody/></table></div>`;

      const issues = txt2Issues(div);

      expect(issues).toHaveLength(1);
      expect(issues[0]).toEqual(expect.objectContaining({
        severity: 'error',
        path: 'Patient.text.div',
        message:
          `Constraint failed: txt-2: 'The narrative SHALL have some non-whitespace content' ` +
          `(defined in http://hl7.org/fhir/StructureDefinition/Narrative)`,
      }));
    });

    it('reports txt-2 for a whitespace-only div', () => {
      const div = `<div xmlns="${XHTML_NS}">  \n\t  </div>`;

      expect(txt2Issues(div)).toHaveLength(1);
    });

    it('reports txt-2 when the only text is inside comments or CDATA', () => {
      const div = `<div xmlns="${XHTML_NS}"><!-- hidden --><![CDATA[also hidden]]></div>`;

      expect(txt2Issues(div)).toHaveLength(1);
    });

    it('reports txt-2 when entities decode to whitespace only', () => {
      const div = `<div xmlns="${XHTML_NS}"><p>&#32;&#x20;&#10;</p></div>`;

      expect(txt2Issues(div)).toHaveLength(1);
    });

    it('does NOT report txt-2 for an image-only narrative', () => {
      const div = `<div xmlns="${XHTML_NS}"><img src="pic.png" alt=""/></div>`;

      expect(txt2Issues(div)).toHaveLength(0);
    });

    it.each(['<img alt="placeholder"/>', '<img alt="src=placeholder"/>', '<img data-src="pic.png"/>'])('reports txt-2 for an image without a src attribute: %s', image => {
        expect(txt2Issues(`<div xmlns="${XHTML_NS}">${image}</div>`)).toHaveLength(1);
      });

    it('does NOT report txt-2 for a normal narrative', () => {
      const div = `<div xmlns="${XHTML_NS}"><p>Patient summary</p></div>`;

      expect(validateNarrativeDiv(div, 'Patient.text', 'Patient')).toHaveLength(0);
    });

    it('does NOT report txt-2 when an entity decodes to visible text', () => {
      const div = `<div xmlns="${XHTML_NS}"><p>&amp;</p></div>`;

      expect(txt2Issues(div)).toHaveLength(0);
    });

    it('counts &nbsp; as content, matching the Java reference validator', () => {
      const div = `<div xmlns="${XHTML_NS}"><p>&nbsp;</p></div>`;

      expect(txt2Issues(div)).toHaveLength(0);
    });

    it('flags empty Composition.section narratives while keeping a valid root narrative clean', () => {
      const validator = new NarrativeValidator();
      const composition = {
        resourceType: 'Composition',
        text: {
          status: 'generated',
          div: `<div xmlns="${XHTML_NS}"><p>Discharge summary</p></div>`,
        },
        section: [{
          title: 'Empty section',
          text: {
            status: 'generated',
            div: `<div xmlns="${XHTML_NS}"><table><tbody/></table></div>`,
          },
        }],
      };

      const issues = validator.validateNarrative(composition, 'Composition');
      const violations = issues.filter(issue => issue.code === 'narrative-txt2-violation');

      expect(violations).toHaveLength(1);
      expect(violations[0].path).toBe('Composition.section[0].text.div');
    });
  });
});

describe("narrative-validator-input-safety", () => {
  describe('NarrativeValidator input safety', () => {
    const validator = new NarrativeValidator();

    it('ignores resources without a Narrative object', () => {
      expect(validator.validateNarrative(null, 'Patient')).toEqual([]);
      expect(validator.validateNarrative(42, 'Patient')).toEqual([]);
      expect(validator.validateNarrative({ text: 'not-an-object' }, 'Patient')).toEqual([]);
    });

    it('delegates a malformed div value to primitive type validation', () => {
      const issues = validator.validateNarrative({
        resourceType: 'Patient',
        text: {
          status: 'generated',
          div: { nested: true },
        },
      }, 'Patient');

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'structural-primitive-type-mismatch',
        path: 'Patient.text.div',
      }));
    });

    it('contains cyclic Composition section graphs', () => {
      const section: Record<string, unknown> = {
        text: {
          div: '<div xmlns="http://www.w3.org/1999/xhtml">ok</div>',
        },
      };
      section.section = [section];

      expect(() => validator.validateNarrative({
        resourceType: 'Composition',
        text: {
          status: 'generated',
          div: '<div xmlns="http://www.w3.org/1999/xhtml">ok</div>',
        },
        section: [section],
      }, 'Composition')).not.toThrow();
    });

    it('reports malformed nested section divs at their concrete path', () => {
      const issues = validator.validateNarrative({
        resourceType: 'Composition',
        text: {
          status: 'generated',
          div: '<div xmlns="http://www.w3.org/1999/xhtml">ok</div>',
        },
        section: [{
          text: {
            div: ['not-xhtml'],
            extension: [null, 42, {}],
          },
        }],
      }, 'Composition');

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'structural-primitive-type-mismatch',
        path: 'Composition.section[0].text.div',
      }));
    });
  });
});

describe("narrative-xhtml-rules", () => {
  describe('Narrative XHTML attribute validation', () => {
    it('reports a non-string div as a primitive type mismatch without throwing', () => {
      const issues = validateNarrativeDiv(
        { invalidType: true },
        'Composition.text',
        'Composition',
      );

      expect(issues).toContainEqual(expect.objectContaining({
        severity: 'error',
        code: 'structural-primitive-type-mismatch',
        path: 'Composition.text.div',
      }));
    });

    it('rejects the deprecated and change-mark elements the reference validator rejects', () => {
      const div =
        '<div xmlns="http://www.w3.org/1999/xhtml">' +
        '<p><s>retired</s> <strike>old</strike> <u>underlined</u> <ins>added</ins> <del>removed</del></p>' +
        '<address>Main St</address><bdo dir="rtl">x</bdo>' +
        '</div>';

      const issues = validateNarrativeDiv(div, 'DeviceDefinition.text', 'DeviceDefinition');

      expect(issues.filter(issue => issue.code === 'narrative-invalid-element').map(issue => issue.details?.element))
        .toEqual(['s', 'strike', 'u', 'ins', 'del']);
    });

    it('attributes findings on an xhtml fragment to the htmlChecks() constraint', () => {
      const issues = evaluateHtmlChecksConstraint(
        'htmlChecks()', "<img src='#okImage'>", 'Extension.valueString', 'Extension', undefined, 'xhtml-ext-1',
      );

      expect(issues).toEqual([expect.objectContaining({ code: 'narrative-malformed-xhtml', ruleId: 'xhtml-ext-1' })]);
    });

    it('requires empty elements to close themselves, as XHTML does', () => {
      const open = '<div xmlns="http://www.w3.org/1999/xhtml"><p>a<br>b</p></div>';
      const closed = '<div xmlns="http://www.w3.org/1999/xhtml"><p>a<br/>b</p><img src="#i"/></div>';

      expect(validateNarrativeDiv(open, 'Patient.text', 'Patient'))
        .toContainEqual(expect.objectContaining({ code: 'narrative-malformed-xhtml' }));
      expect(validateNarrativeDiv(closed, 'Patient.text', 'Patient')
        .filter(issue => issue.code === 'narrative-malformed-xhtml')).toEqual([]);
    });

    it('does not treat base64 data URI fragments inside style values as attributes', () => {
      const div =
        '<div xmlns="http://www.w3.org/1999/xhtml">' +
        '<table><tr><td style="background-image: url(data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAyAAAAACCAYAAACg/LjIAAAAL0lEQVR42u3XsQ0AQAgCQHdl/xn8jxvYWB3JlTR0VJLa+OltBwAAYP6EEQAAgCsPVYVAgIJrA/sAAAAASUVORK5CYII=)" class="hierarchy">x</td></tr></table>' +
        '</div>';

      const issues = validateNarrativeDiv(div, 'StructureDefinition.text', 'StructureDefinition');

      expect(issues.filter(issue => issue.code === 'narrative-invalid-attribute')).toHaveLength(0);
      expect(issues.filter(issue => issue.code === 'narrative-txt1-violation')).toHaveLength(0);
    });

    it('still reports real disallowed attributes', () => {
      const div =
        '<div xmlns="http://www.w3.org/1999/xhtml">' +
        '<table><tr><td saaaaasuvork5cyii="x">x</td></tr></table>' +
        '</div>';

      const issues = validateNarrativeDiv(div, 'StructureDefinition.text', 'StructureDefinition');

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'narrative-invalid-attribute',
        details: expect.objectContaining({
          element: 'td',
          attribute: 'saaaaasuvork5cyii',
        }),
      }));
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'narrative-txt1-violation',
      }));
    });

    it('warns once for node ids and anchor names used by more than one node', () => {
      const div =
        '<div xmlns="http://www.w3.org/1999/xhtml" id="root">' +
        '<a name="med2"> </a><p id="med2">Medication</p><a name="med2"/>' +
        '<a name="self" id="self">x</a><p id="root">y</p>' +
        '<a name="hc-author"> </a><a name="hc-author"> </a><!-- <a name="self"/> -->' +
        '</div>';

      const issues = validateNarrativeDiv(div, 'MedicationRequest.text', 'MedicationRequest')
        .filter(issue => issue.code === 'narrative-duplicate-ids');

      expect(issues).toEqual([expect.objectContaining({
        severity: 'warning',
        path: 'MedicationRequest.text.div',
        message: expect.stringMatching(/anchor names: hc-author \(2x\), med2 \(3x\)$/),
        details: expect.objectContaining({
          duplicateIds: [{ id: 'hc-author', count: 2 }, { id: 'med2', count: 3 }],
        }),
      })]);
    });
  });

  describe('htmlChecks() on non-narrative xhtml fragments', () => {
    it('accepts a bare element fragment without demanding a narrative root div', () => {
      const issues = evaluateHtmlChecksConstraint(
        'htmlChecks()',
        "<img src='data:image/png;base64,AAAA'/>",
        'Questionnaire.item.answerOption.value[x].display.extension[0].valueString',
        'Questionnaire',
      );

      expect(issues).toEqual([]);
    });

    it('still applies the full narrative contract to Narrative.div contexts', () => {
      const issues = evaluateHtmlChecksConstraint(
        'htmlChecks()',
        '<p>no root div</p>',
        'Questionnaire.text.div',
        'Questionnaire',
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'narrative-invalid-root',
      }));
    });

    it('keeps the content policy for fragments', () => {
      const issues = evaluateHtmlChecksConstraint(
        'htmlChecks()',
        '<script>alert(1)</script>',
        'Questionnaire.item.text.extension[0].valueString',
        'Questionnaire',
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'narrative-forbidden-content',
        path: 'Questionnaire.item.text.extension[0].valueString',
      }));
    });
  });

  describe('Narrative link and image URLs', () => {
    const urlIssues = (div: string) => validateNarrativeDiv(div, 'Observation.text', 'Observation')
      .filter(issue => issue.code === 'narrative-url-invalid')
      .map(issue => [issue.severity, issue.message]);

    it('rejects a URL with a space or an empty one, as the reference validator does', () => {
      expect(urlIssues('<div xmlns="http://www.w3.org/1999/xhtml"><a href="http://hl7.org/fhir/us/bser/CodeSystem/bser x">x</a><img src="" alt="y"/></div>')).toEqual([
        ['error', "The URL is not valid because '(URL contains Invalid Character: ' ')': http://hl7.org/fhir/us/bser/CodeSystem/bser x"],
        ['error', "The URL is not valid because '(URL is empty)': "],
      ]);
    });

    it('accepts URL punctuation, non-ASCII letters, entity-encoded ampersands and data URLs', () => {
      expect(urlIssues('<div xmlns="http://www.w3.org/1999/xhtml"><a href="https://example.org/a?b=1&amp;c=(2)*|#frag">x</a>'
        + '<a href="https://exämple.org/größe">y</a><img src="data:image/png;base64,iVBORw0KGgo=" alt="z"/><a name="n">w</a></div>')).toEqual([]);
    });

    // SANER's CDC measure writes &trade; and xml-bad-entities writes &reg; in narrative;
    // FHIR parses the div as XML, which knows only the five predefined entities.
    it('reports HTML named entities, which XML without the XHTML DTD does not define', () => {
      const div = '<div xmlns="http://www.w3.org/1999/xhtml"><p>CDC&trade; &amp; CPT&reg; &#8482; &lt;b&gt;</p></div>';
      expect(validateNarrativeDiv(div, 'Measure.text', 'Measure')).toEqual([
        expect.objectContaining({ code: 'narrative-invalid-entity', severity: 'error', message: "Invalid entity in the XHTML ('&trade;')", path: 'Measure.text.div' }),
        expect.objectContaining({ code: 'narrative-invalid-entity', severity: 'error', message: "Invalid entity in the XHTML ('&reg;')", path: 'Measure.text.div' }),
      ]);
    });

    it('rejects non-hyperlinkable schemes such as urn: on links while keeping mailto:, tel:, and image data: URLs', () => {
      const div = '<div xmlns="http://www.w3.org/1999/xhtml">'
        + '<a href="urn:uuid:11111111-1111-4111-8111-111111111111">one</a>'
        + '<a href="urn:uuid:22222222-2222-4222-8222-222222222222">two</a>'
        + '<a href="mailto:test@example.org">mail</a>'
        + '<a href="tel:+15551234567">call</a>'
        + '<a href="#section-1">anchor</a>'
        + '<img src="data:image/png;base64,iVBORw0KGgo=" alt="img"/>'
        + '</div>';
      expect(validateNarrativeDiv(div, 'MessageHeader.text', 'MessageHeader')).toEqual([
        expect.objectContaining({
          code: 'narrative-forbidden-content',
          severity: 'error',
          path: 'MessageHeader.text.div',
          message: "Hyperlink scheme 'urn' in 'urn:uuid:11111111-1111-4111-8111-111111111111' is not a valid hyperlinkable scheme",
        }),
        expect.objectContaining({
          code: 'narrative-forbidden-content',
          severity: 'error',
          path: 'MessageHeader.text.div',
          message: "Hyperlink scheme 'urn' in 'urn:uuid:22222222-2222-4222-8222-222222222222' is not a valid hyperlinkable scheme",
        }),
      ]);
    });
  });
});

describe("narrative-xhtml-structure", () => {
  const div = (inner: string) => `<div xmlns="http://www.w3.org/1999/xhtml">${inner}</div>`;

  describe('XHTML element placement in narrative', () => {
    // CQF Measures' EXM108 narrative lists its criteria straight into a cell.
    it('reports list items and rows outside the containers they belong to', () => {
      expect(findXhtmlNestingViolations(div('<div><table><tr><td><li>criterion</li></td></tr></table></div>'))).toEqual([
        'Elements of type li must be in a ul|ol, not a td at div/div/table/tr/td/li',
      ]);
      expect(findXhtmlNestingViolations(div('<table><tr><td>x</td><tr><td>y</td></tr></tr></table>'))).toEqual([
        'Elements of type tr at div/table/tr cannot have the following children: tr',
        'Elements of type tr must be in a table|thead|tfoot|tbody, not a tr at div/table/tr/tr',
      ]);
    });

    it('reports blocks inside paragraphs, nested phrases and children of empty elements', () => {
      expect(findXhtmlNestingViolations(div('<p>intro<ul><li>x</li></ul></p>'))).toEqual([
        'Found block structures inside a paragraph/text element p at div/p: p/ul',
      ]);
      expect(findXhtmlNestingViolations(div('<p>This is some narrative<p>nested Paragraph</p></p>'))).toEqual([
        'Found block structures inside a paragraph/text element p at div/p: p/p',
      ]);
      expect(findXhtmlNestingViolations(div('<p><blockquote>quote</blockquote></p>'))).toEqual([
        'Found block structures inside a paragraph/text element p at div/p: p/blockquote',
      ]);
      expect(findXhtmlNestingViolations(div('<h1><p>inner</p></h1>'))).toEqual([
        'Found block structures inside a paragraph/text element h1 at div/h1: h1/p',
      ]);
      expect(findXhtmlNestingViolations(div('<b>bold <b>again</b></b>'))).toEqual([
        'Elements of type b at div/b cannot contain nested b at b/b',
      ]);
      expect(findXhtmlNestingViolations(div('<br>text</br>'))).toEqual(['Elements of type br cannot have children']);
    });

    it('accepts well-placed tables, lists and definition lists', () => {
      expect(findXhtmlNestingViolations(div(
        '<table><thead><tr><th>h</th></tr></thead><tbody><tr><td><ul><li><b>x</b></li></ul></td></tr></tbody></table>'
        + '<dl><dt>term</dt><dd><p>definition paragraph</p></dd></dl><p>text<br/><img src="#a"/></p><!-- <li>comment</li> -->'
        + '<ol>\n&#9;&#9;<li>indented with character references</li>&#x9;</ol>',
      ))).toEqual([]);
    });
  });
});
