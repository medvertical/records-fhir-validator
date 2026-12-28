import * as os from 'node:os';
import { describe, expect, it } from 'vitest';
import { SnapshotGenerator } from '../core/snapshot-generator.js';
import { StructureDefinitionLoader } from '../core/structure-definition-loader.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { parseFhirXml } from '../input/index.js';
import { validateNarrativeDiv } from '../validators/narrative-xhtml-rules.js';
import { findXmlSpaceAttributes } from '../validators/narrative-xhtml-scanner.js';
import { SlicingValidator } from '../validators/slicing-validator.js';

const DOCUMENT_SECTION_LIBRARY_XML = `
<StructureDefinition xmlns="http://hl7.org/fhir">
  <id value="document-section-library"/>
  <url value="http://hl7.org/fhir/test/StructureDefinition/document-section-library"/>
  <name value="DocumentSectionLibrary"/>
  <status value="active"/>
  <kind value="complex-type"/>
  <abstract value="true"/>
  <type value="Composition"/>
  <baseDefinition value="http://hl7.org/fhir/StructureDefinition/Composition"/>
  <derivation value="constraint"/>
  <differential>
    <element><path value="Composition"/></element>
    <element>
      <path value="Composition.section"/>
      <slicing>
        <discriminator><type value="pattern"/><path value="code"/></discriminator>
        <ordered value="true"/>
        <rules value="closed"/>
      </slicing>
    </element>
    <element><path value="Composition.section"/><sliceName value="codeB"/></element>
    <element><path value="Composition.section.title"/><min value="1"/></element>
    <element>
      <path value="Composition.section.code"/>
      <min value="1"/>
      <patternCodeableConcept>
        <coding>
          <system value="http://hl7.org/fhir/test/CodeSystem/imaginary"/>
          <code value="code-b"/>
        </coding>
      </patternCodeableConcept>
    </element>
    <element><path value="Composition.section"/><sliceName value="codeA"/></element>
    <element>
      <path value="Composition.section.code"/>
      <min value="1"/>
      <patternCodeableConcept>
        <coding>
          <system value="http://hl7.org/fhir/test/CodeSystem/imaginary"/>
          <code value="code-a"/>
        </coding>
      </patternCodeableConcept>
    </element>
    <element><path value="Composition.section.focus"/><min value="1"/></element>
    <element><path value="Composition.section"/><sliceName value="codeC"/></element>
    <element>
      <path value="Composition.section.code"/>
      <min value="1"/>
      <patternCodeableConcept>
        <coding>
          <system value="http://hl7.org/fhir/test/CodeSystem/imaginary"/>
          <code value="code-c"/>
        </coding>
      </patternCodeableConcept>
    </element>
    <element><path value="Composition.section.mode"/><min value="1"/></element>
  </differential>
</StructureDefinition>`;

const DOCUMENT_STRUCTURE_XML = `
<StructureDefinition xmlns="http://hl7.org/fhir">
  <id value="document-structure"/>
  <url value="http://hl7.org/fhir/test/StructureDefinition/document-structure"/>
  <name value="DocumentStructure"/>
  <status value="active"/>
  <kind value="complex-type"/>
  <abstract value="false"/>
  <type value="Composition"/>
  <baseDefinition value="http://hl7.org/fhir/StructureDefinition/Composition"/>
  <derivation value="constraint"/>
  <differential>
    <element><path value="Composition"/></element>
    <element>
      <path value="Composition.section"/>
      <slicing>
        <discriminator><type value="pattern"/><path value="code"/></discriminator>
        <ordered value="true"/>
        <rules value="closed"/>
      </slicing>
    </element>
    <element>
      <path value="Composition.section"/>
      <sliceName value="code-A"/>
      <min value="1"/>
      <type>
        <code value="BackboneElement"/>
        <profile value="http://hl7.org/fhir/test/StructureDefinition/document-section-library">
          <extension url="http://hl7.org/fhir/StructureDefinition/elementdefinition-profile-element">
            <valueString value="Composition.section:codeA"/>
          </extension>
        </profile>
      </type>
    </element>
    <element>
      <path value="Composition.section"/>
      <sliceName value="code-B"/>
      <min value="1"/>
      <type>
        <code value="BackboneElement"/>
        <profile value="http://hl7.org/fhir/test/StructureDefinition/document-section-library">
          <extension url="http://hl7.org/fhir/StructureDefinition/elementdefinition-profile-element">
            <valueString value="Composition.section:codeB"/>
          </extension>
        </profile>
      </type>
    </element>
    <element>
      <path value="Composition.section"/>
      <sliceName value="code-C"/>
      <min value="0"/>
      <type>
        <code value="BackboneElement"/>
        <profile value="http://hl7.org/fhir/test/StructureDefinition/document-section-library">
          <extension url="http://hl7.org/fhir/StructureDefinition/elementdefinition-profile-element">
            <valueString value="Composition.section:codeC"/>
          </extension>
        </profile>
      </type>
    </element>
  </differential>
</StructureDefinition>`;

const R5_BP_PROFILE_WITH_DUP_SLICE_ID_XML = `
<StructureDefinition xmlns="http://hl7.org/fhir">
  <id value="observation-bp-profile"/>
  <url value="http://hl7.org/fhir/StructureDefinition/observation-bp-profile"/>
  <name value="ObservationBpProfile"/>
  <status value="active"/>
  <fhirVersion value="5.0.0"/>
  <kind value="resource"/>
  <abstract value="false"/>
  <type value="Observation"/>
  <baseDefinition value="http://hl7.org/fhir/StructureDefinition/Observation"/>
  <derivation value="constraint"/>
  <differential>
    <element id="Observation.component">
      <path value="Observation.component"/>
      <slicing>
        <discriminator><type value="pattern"/><path value="code"/></discriminator>
        <rules value="open"/>
      </slicing>
      <min value="2"/>
    </element>
    <element id="Observation.component:SystolicBP">
      <path value="Observation.component"/>
      <sliceName value="SystolicBP"/>
      <min value="1"/>
      <max value="1"/>
    </element>
    <element id="Observation.component:SystolicBP.code">
      <path value="Observation.component.code"/>
      <min value="1"/>
      <patternCodeableConcept>
        <coding><system value="http://loinc.org"/><code value="8480-6"/></coding>
      </patternCodeableConcept>
    </element>
    <element id="Observation.component:DiastolicBP">
      <path value="Observation.component"/>
      <sliceName value="DiastolicBP"/>
      <min value="1"/>
      <max value="1"/>
    </element>
    <element id="Observation.component:DiastolicBP">
      <path value="Observation.component.code"/>
      <min value="1"/>
      <patternCodeableConcept>
        <coding><system value="http://loinc.org"/><code value="8462-4"/></coding>
      </patternCodeableConcept>
    </element>
  </differential>
</StructureDefinition>`;

const BASE_COMPOSITION_SD: StructureDefinition = {
  resourceType: 'StructureDefinition',
  id: 'Composition',
  url: 'http://hl7.org/fhir/StructureDefinition/Composition',
  name: 'Composition',
  status: 'active',
  kind: 'resource',
  abstract: false,
  type: 'Composition',
  derivation: 'specialization',
  snapshot: {
    element: [
      { id: 'Composition', path: 'Composition', min: 0, max: '*' },
      { id: 'Composition.section', path: 'Composition.section', min: 0, max: '*', type: [{ code: 'BackboneElement' }] },
      { id: 'Composition.section.title', path: 'Composition.section.title', min: 0, max: '1', type: [{ code: 'string' }] },
      { id: 'Composition.section.code', path: 'Composition.section.code', min: 0, max: '1', type: [{ code: 'CodeableConcept' }] },
      { id: 'Composition.section.focus', path: 'Composition.section.focus', min: 0, max: '1', type: [{ code: 'Reference' }] },
      { id: 'Composition.section.mode', path: 'Composition.section.mode', min: 0, max: '1', type: [{ code: 'code' }] },
    ],
  },
};

const BASE_OBSERVATION_SD: StructureDefinition = {
  resourceType: 'StructureDefinition',
  id: 'Observation',
  url: 'http://hl7.org/fhir/StructureDefinition/Observation',
  name: 'Observation',
  status: 'active',
  fhirVersion: '5.0.0',
  kind: 'resource',
  abstract: false,
  type: 'Observation',
  derivation: 'specialization',
  snapshot: {
    element: [
      { id: 'Observation', path: 'Observation', min: 0, max: '*' },
      { id: 'Observation.component', path: 'Observation.component', min: 0, max: '*', type: [{ code: 'BackboneElement' }] },
      { id: 'Observation.component.code', path: 'Observation.component.code', min: 1, max: '1', type: [{ code: 'CodeableConcept' }] },
      { id: 'Observation.component.value[x]', path: 'Observation.component.value[x]', min: 0, max: '1', type: [{ code: 'Quantity' }] },
    ],
  },
};

describe('XML R4/R5 conformance parity regressions', () => {
  describe('snapshot _profile elementdefinition-profile-element preservation (R4 document-bad-bad-sections)', () => {
    it('preserves XML type._profile extensions through snapshot generation and enforces section slice child cardinalities', async () => {
      const sdLoader = new StructureDefinitionLoader(
        os.tmpdir(),
        null,
        { autoDownload: false, prewarmProfileSource: false },
      );
      const librarySd = parseFhirXml(DOCUMENT_SECTION_LIBRARY_XML, {}, { fhirVersion: 'R4' })
        .resources[0] as unknown as StructureDefinition;
      const structureSd = parseFhirXml(DOCUMENT_STRUCTURE_XML, {}, { fhirVersion: 'R4' })
        .resources[0] as unknown as StructureDefinition;

      sdLoader.registerExternalProfile(BASE_COMPOSITION_SD);
      sdLoader.registerExternalProfile(librarySd);
      sdLoader.registerExternalProfile(structureSd);

      const snapshotGenerator = new SnapshotGenerator(sdLoader);
      const snapshotElements = await snapshotGenerator.generateSnapshot(structureSd, { fhirVersion: 'R4' });
      const withSnapshot: StructureDefinition = {
        ...structureSd,
        snapshot: { element: snapshotElements },
      };

      const codeASlice = snapshotElements.find(el => el.id === 'Composition.section:code-A');
      expect(codeASlice?.type?.[0]?._profile).toEqual([
        {
          extension: [
            {
              url: 'http://hl7.org/fhir/StructureDefinition/elementdefinition-profile-element',
              valueString: 'Composition.section:codeA',
            },
          ],
        },
      ]);

      const badComposition = parseFhirXml(`
        <Composition xmlns="http://hl7.org/fhir">
          <status value="final"/>
          <type><text value="test"/></type>
          <date value="2018-11-06T07:14:00+11:00"/>
          <author><display value="author"/></author>
          <title value="Test"/>
          <section>
            <code><coding><system value="http://hl7.org/fhir/test/CodeSystem/imaginary"/><code value="code-a"/></coding></code>
          </section>
          <section>
            <code><coding><system value="http://hl7.org/fhir/test/CodeSystem/imaginary"/><code value="code-b"/></coding></code>
          </section>
          <section>
            <code><coding><system value="http://hl7.org/fhir/test/CodeSystem/imaginary"/><code value="code-c"/></coding></code>
          </section>
        </Composition>`, {}, { fhirVersion: 'R4' }).resources[0];

      const slicingValidator = new SlicingValidator();
      slicingValidator.setTypeProfileResolver(async (url: string) => sdLoader.loadReferencedProfile(url, withSnapshot, 'R4'));
      const badIssues = await slicingValidator.validateSlicing(
        badComposition.section as unknown[],
        'Composition.section',
        withSnapshot,
        undefined,
        undefined,
        'R4',
      );

      expect(badIssues.some(issue => issue.code === 'profile-slice-validation-incomplete')).toBe(false);
      const minErrors = badIssues.filter(issue => issue.severity === 'error');
      expect(minErrors.map(issue => issue.path)).toEqual([
        'Composition.section[0].focus',
        'Composition.section[1].title',
        'Composition.section[2].mode',
      ]);

      const goodComposition = parseFhirXml(`
        <Composition xmlns="http://hl7.org/fhir">
          <status value="final"/>
          <type><text value="test"/></type>
          <date value="2018-11-06T07:14:00+11:00"/>
          <author><display value="author"/></author>
          <title value="Test"/>
          <section>
            <code><coding><system value="http://hl7.org/fhir/test/CodeSystem/imaginary"/><code value="code-a"/></coding></code>
            <focus><display value="focus"/></focus>
          </section>
          <section>
            <title value="Code B"/>
            <code><coding><system value="http://hl7.org/fhir/test/CodeSystem/imaginary"/><code value="code-b"/></coding></code>
          </section>
          <section>
            <code><coding><system value="http://hl7.org/fhir/test/CodeSystem/imaginary"/><code value="code-c"/></coding></code>
            <mode value="working"/>
          </section>
        </Composition>`, {}, { fhirVersion: 'R4' }).resources[0];

      const goodIssues = await slicingValidator.validateSlicing(
        goodComposition.section as unknown[],
        'Composition.section',
        withSnapshot,
        undefined,
        undefined,
        'R4',
      );
      expect(goodIssues.filter(issue => issue.severity === 'error')).toEqual([]);
      expect(goodIssues.some(issue => issue.code === 'profile-slice-validation-incomplete')).toBe(false);
    });
  });

  describe('differential duplicate parent slice id normalization (R5 observation-bp)', () => {
    it('normalizes a slice child element whose id duplicates its parent slice id', async () => {
      const sdLoader = new StructureDefinitionLoader(
        os.tmpdir(),
        null,
        { autoDownload: false, prewarmProfileSource: false },
      );
      const bpProfile = parseFhirXml(R5_BP_PROFILE_WITH_DUP_SLICE_ID_XML, {}, { fhirVersion: 'R5' })
        .resources[0] as unknown as StructureDefinition;
      sdLoader.registerExternalProfile(BASE_OBSERVATION_SD);
      sdLoader.registerExternalProfile(bpProfile);

      const snapshotGenerator = new SnapshotGenerator(sdLoader);
      const snapshotElements = await snapshotGenerator.generateSnapshot(bpProfile, { fhirVersion: 'R5' });
      const withSnapshot: StructureDefinition = {
        ...bpProfile,
        snapshot: { element: snapshotElements },
      };

      const diastolicCode = snapshotElements.find(el => el.id === 'Observation.component:DiastolicBP.code');
      expect(diastolicCode).toBeDefined();
      expect(diastolicCode?.patternCodeableConcept).toEqual({
        coding: [{ system: 'http://loinc.org', code: '8462-4' }],
      });

      const obs = parseFhirXml(`
        <Observation xmlns="http://hl7.org/fhir">
          <status value="final"/>
          <code><coding><system value="http://loinc.org"/><code value="85354-9"/></coding></code>
          <component>
            <code><coding><system value="http://loinc.org"/><code value="8480-6"/></coding></code>
            <valueQuantity><value value="120"/><unit value="mmHg"/></valueQuantity>
          </component>
          <component>
            <code><coding><system value="http://loinc.org"/><code value="8462-4"/></coding></code>
            <valueQuantity><value value="80"/><unit value="mmHg"/></valueQuantity>
          </component>
        </Observation>`, {}, { fhirVersion: 'R5' }).resources[0];

      const slicingValidator = new SlicingValidator();
      const issues = await slicingValidator.validateSlicing(
        obs.component as unknown[],
        'Observation.component',
        withSnapshot,
        undefined,
        undefined,
        'R5',
      );

      expect(issues.filter(issue => issue.severity === 'error')).toEqual([]);
      expect(issues.some(issue => issue.code === 'profile-slice-validation-incomplete')).toBe(false);
      expect(issues.some(issue => issue.code === 'profile-slice-open-unmatched')).toBe(false);
    });
  });

  describe('narrative XHTML xml:space diagnostics (R4 fmt::dr-xml-space)', () => {
    it('emits an informational finding for discouraged xml:space="preserve" without errors', () => {
      const div = '<div xmlns="http://www.w3.org/1999/xhtml"><pre xml:space="preserve">CBC report</pre></div>';
      expect(findXmlSpaceAttributes(div)).toEqual([{ element: 'pre', value: 'preserve' }]);

      const issues = validateNarrativeDiv(div, 'DiagnosticReport.text', 'DiagnosticReport');
      expect(issues.filter(issue => issue.severity === 'error')).toEqual([]);
      expect(issues).toContainEqual(expect.objectContaining({
        severity: 'information',
        path: 'DiagnosticReport.text.div',
        message: "The attribute 'xml:space' is legal but has a fixed value of 'preserve'. Its use is discouraged",
      }));
    });

    it('emits an error when xml:space has any value other than preserve', () => {
      const div = '<div xmlns="http://www.w3.org/1999/xhtml"><pre xml:space="default">CBC report</pre></div>';
      const issues = validateNarrativeDiv(div, 'DiagnosticReport.text', 'DiagnosticReport');
      expect(issues).toContainEqual(expect.objectContaining({
        severity: 'error',
        path: 'DiagnosticReport.text.div',
        message: "The attribute 'xml:space' has a fixed value of 'preserve' (found 'default')",
      }));
    });

    it('ignores xml:space inside XHTML comments', () => {
      const div = '<div xmlns="http://www.w3.org/1999/xhtml"><!-- <pre xml:space="preserve"/> --><p>Clean</p></div>';
      expect(findXmlSpaceAttributes(div)).toEqual([]);
      expect(validateNarrativeDiv(div, 'Patient.text', 'Patient')).toEqual([]);
    });

    it('scans adversarial unclosed tags containing xml:space in linear time', () => {
      const adversarialLongTag = `<${'a'.repeat(20_000)} xml:space="preserve"`;
      const adversarialRepeated = `${'<a '.repeat(20_000)}<pre xml:space="preserve">ok</pre>`;
      const started = performance.now();
      expect(findXmlSpaceAttributes(adversarialLongTag)).toEqual([]);
      expect(findXmlSpaceAttributes(adversarialRepeated)).toEqual([{ element: 'pre', value: 'preserve' }]);
      expect(performance.now() - started).toBeLessThan(250);
    });
  });

  describe('FHIR XML serialization attribute, primitive child, and PI rules', () => {
    it('rejects @url on non-Extension elements while permitting @url on extension and modifierExtension', () => {
      const bad = parseFhirXml(`
        <Patient xmlns="http://hl7.org/fhir" url="http://example.test/bad-root">
          <id value="p1" url="http://example.test/bad-primitive"/>
          <name url="http://example.test/bad-complex">
            <family value="Smith"/>
          </name>
          <extension url="http://example.test/ext">
            <valueString value="ok"/>
          </extension>
          <modifierExtension url="http://example.test/mod-ext">
            <valueBoolean value="true"/>
          </modifierExtension>
        </Patient>`, {}, { fhirVersion: 'R4' });

      const attrErrors = (bad.diagnostics ?? []).filter(d => d.code === 'xml-attribute-undefined');
      expect(attrErrors.map(d => d.path)).toEqual(['Patient', 'Patient.id', 'Patient.name[0]']);
      expect(bad.resources[0].url).toBeUndefined();
      expect((bad.resources[0].name as Array<Record<string, unknown>>)[0].url).toBeUndefined();
      expect(bad.resources[0].extension).toEqual([{ url: 'http://example.test/ext', valueString: 'ok' }]);
      expect(bad.resources[0].modifierExtension).toEqual([{ url: 'http://example.test/mod-ext', valueBoolean: true }]);
    });

    it('rejects @id attribute on known root and contained Resource elements while keeping Element @id valid', () => {
      const parsed = parseFhirXml(`
        <Patient xmlns="http://hl7.org/fhir" id="wrong-root-attr">
          <contained>
            <Organization id="wrong-contained-attr">
              <name value="Org"/>
            </Organization>
          </contained>
          <active id="valid-elem-id" value="true"/>
        </Patient>`, {}, { fhirVersion: 'R4' });

      const attrErrors = (parsed.diagnostics ?? []).filter(d => d.code === 'xml-attribute-undefined');
      expect(attrErrors.map(d => d.path)).toEqual(['Patient', 'Patient.contained[0]']);
      expect(parsed.resources[0].id).toBeUndefined();
      expect((parsed.resources[0].contained as Array<Record<string, unknown>>)[0].id).toBeUndefined();
      expect(parsed.resources[0]._active).toEqual({ id: 'valid-elem-id' });
    });

    it('rejects <id> child element inside primitive elements (Element.id is an XML attribute)', () => {
      const parsed = parseFhirXml(`
        <Observation xmlns="http://hl7.org/fhir">
          <status value="final">
            <id value="illegal-child-id"/>
          </status>
        </Observation>`, {}, { fhirVersion: 'R4' });

      expect(parsed.diagnostics).toContainEqual(expect.objectContaining({
        code: 'xml-element-undefined',
        path: 'Observation.status',
        message: "Undefined element 'id' at Observation.status",
      }));
    });

    it('rejects non-XML processing instructions while allowing standard XML declarations', () => {
      expect(() => parseFhirXml(
        '<?xml version="1.0" encoding="UTF-8"?><?custom-pi foo="bar"?><Patient xmlns="http://hl7.org/fhir"/>',
      )).toThrow('FHIR XML processing instructions are not allowed');

      const ok = parseFhirXml(
        '<?xml version="1.0" encoding="UTF-8"?><!-- comment --><Patient xmlns="http://hl7.org/fhir"><active value="true"/></Patient>',
      );
      expect(ok.resources[0]).toEqual({ resourceType: 'Patient', active: true });
      expect(ok.diagnostics).toBeUndefined();
    });
  });
});
