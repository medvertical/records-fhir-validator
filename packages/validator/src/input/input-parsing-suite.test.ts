import fhirpath from 'fhirpath';
import { describe, expect, it } from 'vitest';
import { getFhirPathModel } from '../core/fhirpath-context.js';
import { buildJsonSourceMap } from '../core/json-source-map.js';
import { getValueAtPath } from '../core/validation-utils';
import { numberSource, parseFhirXml } from './fhir-xml-node-converter.js';
import { attachSourceLocationsToIssues, fhirPathToJsonPointer, parseFhirJson, parseFhirNdjson, resolveIssueSourceLocation } from './issue-source-location.js';
import { FhirPathDecimalInput } from '../validators/fhirpath-as-operator-rewrite.js';
import { TypeValidator } from '../validators/type-validator';

describe("fhir-input", () => {
  describe('secure FHIR XML input adapter', () => {
    it('normalizes primitives, primitive extensions, arrays, contained resources, and XHTML', () => {
      const parsed = parseFhirXml(`<?xml version="1.0"?>
  <Patient xmlns="http://hl7.org/fhir">
    <id value="patient-1"/>
    <active value="true"/>
    <name>
      <family value="Muster"/>
      <given value="Ada"/>
      <given value="Lovelace"/>
    </name>
    <birthDate value="1815-12-10">
      <extension url="http://hl7.org/fhir/StructureDefinition/patient-birthTime">
        <valueDateTime value="1815-12-10T12:00:00Z"/>
      </extension>
    </birthDate>
    <text>
      <status value="generated"/>
      <div xmlns="http://www.w3.org/1999/xhtml"><p>Ada <b>safe</b> &amp; cared for</p></div>
    </text>
    <contained>
      <Organization>
        <id value="org-1"/>
        <name value="Analytical Engine"/>
      </Organization>
    </contained>
  </Patient>`);

      expect(parsed.format).toBe('xml');
      expect(parsed.resources[0]).toMatchObject({
        resourceType: 'Patient',
        id: 'patient-1',
        active: true,
        name: [{
          family: 'Muster',
          given: ['Ada', 'Lovelace'],
        }],
        birthDate: '1815-12-10',
        _birthDate: {
          extension: [{
            url: 'http://hl7.org/fhir/StructureDefinition/patient-birthTime',
            valueDateTime: '1815-12-10T12:00:00Z',
          }],
        },
        contained: [{
          resourceType: 'Organization',
          id: 'org-1',
          name: 'Analytical Engine',
        }],
      });
      expect((parsed.resources[0].text as { div: string }).div)
        .toContain(
          '<div xmlns="http://www.w3.org/1999/xhtml"><p>Ada <b>safe</b> &amp; cared for</p></div>',
        );
      expect(parsed.sourceMap['Patient.birthDate']).toEqual(expect.objectContaining({
        line: expect.any(Number),
        column: expect.any(Number),
      }));
    });

    it('normalizes Bundle entry resource wrappers', () => {
      const parsed = parseFhirXml(`<Bundle xmlns="http://hl7.org/fhir">
    <type value="collection"/>
    <entry>
      <fullUrl value="urn:uuid:patient-1"/>
      <resource><Patient><id value="patient-1"/></Patient></resource>
    </entry>
  </Bundle>`);
      expect(parsed.resources[0]).toMatchObject({
        resourceType: 'Bundle',
        type: 'collection',
        entry: [{
          fullUrl: 'urn:uuid:patient-1',
          resource: { resourceType: 'Patient', id: 'patient-1' },
        }],
      });
    });

    it('aligns primitive-extension sidecars in repeating primitive arrays', () => {
      const parsed = parseFhirXml(`<Patient xmlns="http://hl7.org/fhir">
    <name>
      <given value="Ada"/>
      <given value="Lovelace">
        <extension url="https://example.test/fhir/StructureDefinition/demo">
          <valueString value="preferred"/>
        </extension>
      </given>
    </name>
  </Patient>`);

      expect(parsed.resources[0]).toMatchObject({
        name: [{
          given: ['Ada', 'Lovelace'],
          _given: [
            null,
            {
              extension: [{
                url: 'https://example.test/fhir/StructureDefinition/demo',
                valueString: 'preferred',
              }],
            },
          ],
        }],
      });
    });

    it('maps missing primitive choice values to JSON sidecars', () => {
      const parsed = parseFhirXml(`<Parameters xmlns="http://hl7.org/fhir">
    <parameter>
      <name value="missing"/>
      <valueBoolean>
        <extension url="http://hl7.org/fhir/StructureDefinition/data-absent-reason">
          <valueCode value="unknown"/>
        </extension>
      </valueBoolean>
    </parameter>
  </Parameters>`);

      const expectedSidecar = {
        extension: [{
          url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason',
          valueCode: 'unknown',
        }],
      };

      expect(parsed.resources[0]).toEqual({
        resourceType: 'Parameters',
        parameter: [{
          name: 'missing',
          _valueBoolean: expectedSidecar,
        }],
      });
      const parameter = (parsed.resources[0].parameter as Array<Record<string, unknown>>)[0];
      expect(parameter).not.toHaveProperty('valueBoolean');
      expect(getValueAtPath(parameter, 'value[x]')).toEqual(expectedSidecar);
    });

    it('normalizes exponent-form XML decimals as numbers', () => {
      const parsed = parseFhirXml(`<Parameters xmlns="http://hl7.org/fhir">
    <parameter><name value="decimal"/><valueDecimal value="1.0e-1"/></parameter>
  </Parameters>`);

      expect(parsed.resources[0]).toMatchObject({
        parameter: [{ valueDecimal: 0.1 }],
      });
    });

    it('preserves exponent-form XML integers so structural validation rejects them', async () => {
      const parsed = parseFhirXml(`<Parameters xmlns="http://hl7.org/fhir">
    <parameter><name value="integer"/><valueInteger value="1e2"/></parameter>
  </Parameters>`);
      const parameter = (parsed.resources[0].parameter as Array<Record<string, unknown>>)[0];

      expect(parameter.valueInteger).toBe('1e2');
      await expect(new TypeValidator().validate(
        parameter.valueInteger,
        [{ code: 'integer' }],
        'Parameters.parameter[0].valueInteger',
      )).resolves.toContainEqual(expect.objectContaining({
        code: 'structural-primitive-type-mismatch',
        path: 'Parameters.parameter[0].valueInteger',
      }));
    });

    it('preserves leading-plus numeric primitives so structural validation rejects them', async () => {
      const parsed = parseFhirXml(`<Parameters xmlns="http://hl7.org/fhir">
    <parameter><name value="integer"/><valueInteger value="+1"/></parameter>
    <parameter><name value="decimal"/><valueDecimal value="+1.0"/></parameter>
  </Parameters>`);
      const parameters = parsed.resources[0].parameter as Array<Record<string, unknown>>;

      for (const [index, property, type] of [
        [0, 'valueInteger', 'integer'],
        [1, 'valueDecimal', 'decimal'],
      ] as const) {
        expect(parameters[index]?.[property]).toMatch(/^\+/);
        await expect(new TypeValidator().validate(
          parameters[index]?.[property],
          [{ code: type }],
          `Parameters.parameter[${index}].${property}`,
        )).resolves.toContainEqual(expect.objectContaining({
          code: 'structural-primitive-type-mismatch',
          path: `Parameters.parameter[${index}].${property}`,
        }));
      }
    });

    it('preserves empty primitive choices as invalid values without empty sidecars', async () => {
      const parsed = parseFhirXml(`<Parameters xmlns="http://hl7.org/fhir">
    <parameter><name value="empty"/><valueBoolean/></parameter>
  </Parameters>`);
      const parameter = (parsed.resources[0].parameter as Array<Record<string, unknown>>)[0];

      expect(parameter).toEqual({ name: 'empty', valueBoolean: {} });
      expect(parameter).not.toHaveProperty('_valueBoolean');
      await expect(new TypeValidator().validate(
        parameter.valueBoolean,
        [{ code: 'boolean' }],
        'Parameters.parameter[0].valueBoolean',
      )).resolves.toContainEqual(expect.objectContaining({
        code: 'structural-primitive-type-mismatch',
        path: 'Parameters.parameter[0].valueBoolean',
      }));
    });

    it('keeps singleton StructureDefinition collections as arrays', () => {
      const parsed = parseFhirXml(`<StructureDefinition xmlns="http://hl7.org/fhir">
    <url value="https://example.test/StructureDefinition/example"/>
    <snapshot><element><path value="Patient"/><constraint><key value="one"/></constraint></element></snapshot>
  </StructureDefinition>`);

      expect(parsed.resources[0]).toMatchObject({
        snapshot: {
          element: [{ constraint: [{ key: 'one' }] }],
        },
      });
    });

    it('preserves integer64 values without JavaScript number precision loss', () => {
      const parsed = parseFhirXml(`<TestResource xmlns="http://hl7.org/fhir">
    <valueInteger64 value="9007199254740993"/>
  </TestResource>`);

      expect(parsed.resources[0].valueInteger64).toBe('9007199254740993');
    });

    it('rejects non-string runtime input with a stable boundary error', () => {
      expect(() => parseFhirXml(null as unknown as string)).toThrow('must be a string');
    });

    it('rejects DTD/entity input, foreign namespaces, depth bombs, and oversized input', () => {
      expect(() => parseFhirXml(
        '<!DOCTYPE Patient [<!ENTITY x SYSTEM "file:///etc/passwd">]><Patient xmlns="http://hl7.org/fhir"/>',
      )).toThrow('DTD and entity');
      expect(() => parseFhirXml('<Patient xmlns="urn:not-fhir"/>')).toThrow('unsupported namespace');
      expect(() => parseFhirXml(
        '<Patient xmlns="http://hl7.org/fhir"><x:constructor xmlns:x="urn:evil"/></Patient>',
      )).toThrow('unsupported namespace');
      expect(() => parseFhirXml(
        '<Patient xmlns="http://hl7.org/fhir" xmlns:x="urn:evil"><id x:value="forged"/></Patient>',
      )).toThrow('unsupported attribute namespace');
      expect(() => parseFhirXml(
        '<Patient xmlns="http://hl7.org/fhir"><contact><name/></contact></Patient>',
        { maxDepth: 2 },
      )).toThrow('depth limit');
      expect(() => parseFhirXml('<Patient xmlns="http://hl7.org/fhir"/>', { maxBytes: 4 }))
        .toThrow('byte limit');
    });
  });

  describe('bounded FHIR NDJSON input adapter', () => {
    it('parses one resource per line and records line locations', () => {
      const parsed = parseFhirNdjson([
        '{"resourceType":"Patient","id":"p1"}',
        '{"resourceType":"Observation","id":"o1"}',
        '',
      ].join('\n'));
      expect(parsed.resources).toHaveLength(2);
      expect(parsed.sourceMap).toEqual({
        'resources[0]': { line: 1, column: 1 },
        'resources[1]': { line: 2, column: 1 },
      });
    });

    it('rejects blank records, missing resourceType, record bombs, and long lines', () => {
      expect(() => parseFhirNdjson(
        '{"resourceType":"Patient"}\n\n{"resourceType":"Observation"}',
      )).toThrow('line 2 is empty');
      expect(() => parseFhirNdjson('{"id":"p1"}')).toThrow('missing resourceType');
      expect(() => parseFhirNdjson(
        '{"resourceType":"Patient"}\n{"resourceType":"Observation"}',
        { maxRecords: 1 },
      )).toThrow('record limit');
      expect(() => parseFhirNdjson('{"resourceType":"Patient"}', { maxLineBytes: 4 }))
        .toThrow('line 1 exceeded byte limit');
    });
  });

  describe('schema-driven XML conversion', () => {
    it('types primitives from the definitions, not the element name', () => {
      const parsed = parseFhirXml(`<Observation xmlns="http://hl7.org/fhir">
        <valueQuantity><value value="185.5"/><unit value="cm"/></valueQuantity>
      </Observation>`);
      const resource = parsed.resources[0] as Record<string, any>;
      // Quantity.value is a decimal, but the XML element is only called "value"
      // and its parent is spelled valueQuantity — no name heuristic reaches it.
      expect(resource.valueQuantity.value).toBe(185.5);
      expect(resource.valueQuantity.unit).toBe('cm');
    });

    it('arrays single-occurrence repeating elements', () => {
      const parsed = parseFhirXml(`<StructureDefinition xmlns="http://hl7.org/fhir">
        <differential><element id="Address.country"><min value="1"/></element></differential>
      </StructureDefinition>`);
      const resource = parsed.resources[0] as Record<string, any>;
      expect(Array.isArray(resource.differential.element)).toBe(true);
      expect(resource.differential.element[0].min).toBe(1);
    });

    it('honours the release, which R4 and R5 disagree about', () => {
      const xml = `<Appointment xmlns="http://hl7.org/fhir">
        <participant><required value="true"/></participant>
      </Appointment>`;
      // Appointment.participant.required is a code in R4 and a boolean in R5.
      const r4 = parseFhirXml(xml, {}, { fhirVersion: 'R4' }).resources[0] as Record<string, any>;
      const r5 = parseFhirXml(xml, {}, { fhirVersion: 'R5' }).resources[0] as Record<string, any>;
      expect(r4.participant[0].required).toBe('true');
      expect(r5.participant[0].required).toBe(true);
    });

    it('converts decimals written with an exponent', () => {
      // FHIR decimal admits an exponent. Without it these stayed strings and the
      // validator reported a mismatch against the element's own decimal type.
      const parsed = parseFhirXml(`<Parameters xmlns="http://hl7.org/fhir">
        <parameter><name value="a"/><valueDecimal value="1e1"/></parameter>
        <parameter><name value="b"/><valueDecimal value="1.0e-1"/></parameter>
        <parameter><name value="c"/><valueInteger value="1e1"/></parameter>
      </Parameters>`);
      const resource = parsed.resources[0] as Record<string, any>;
      expect(resource.parameter[0].valueDecimal).toBe(10);
      expect(resource.parameter[1].valueDecimal).toBe(0.1);
      // integer does not admit an exponent, so this stays as written
      expect(resource.parameter[2].valueInteger).toBe('1e1');
    });

    it('gives R4B its own definitions rather than reusing R4', () => {
      // EvidenceVariable.characteristic.timeFromStart is a Duration in R4, so
      // its `value` is a decimal, and a BackboneElement in R4B, where it is not.
      // Reusing the R4 table for R4B was wrong for every element the two
      // releases do not share.
      const xml = `<EvidenceVariable xmlns="http://hl7.org/fhir">
        <characteristic><timeFromStart><value value="5"/></timeFromStart></characteristic>
      </EvidenceVariable>`;
      const r4 = parseFhirXml(xml, {}, { fhirVersion: 'R4' }).resources[0] as Record<string, any>;
      const r4b = parseFhirXml(xml, {}, { fhirVersion: 'R4B' }).resources[0] as Record<string, any>;
      expect(r4.characteristic[0].timeFromStart.value).toBe(5);
      expect(r4b.characteristic[0].timeFromStart.value).toBe('5');
    });

    it('falls back to heuristics for types the definitions do not describe', () => {
      const parsed = parseFhirXml(`<NotAFhirResource xmlns="http://hl7.org/fhir">
        <active value="true"/><extension url="http://example.org/x"/>
      </NotAFhirResource>`);
      const resource = parsed.resources[0] as Record<string, any>;
      expect(resource.active).toBe(true);
      expect(Array.isArray(resource.extension)).toBe(true);
    });
  });

  describe('XML serialisation diagnostics', () => {
    it('reports text where the element allows none', () => {
      // The text is dropped by the conversion, so an object-based validator
      // cannot see it afterwards — the adapter has to report it while parsing.
      const parsed = parseFhirXml(`<List xmlns="http://hl7.org/fhir">
        <id value="val1">some text</id>
      </List>`);
      expect(parsed.diagnostics).toEqual([
        expect.objectContaining({
          code: 'xml-text-not-allowed',
          message: 'Text should not be present (9 characters)',
        }),
      ]);
    });

    it('reports an attribute FHIR XML does not define', () => {
      const parsed = parseFhirXml(`<List xmlns="http://hl7.org/fhir">
        <id value="val1" other="x"/>
      </List>`);
      expect(parsed.diagnostics?.[0]).toMatchObject({ code: 'xml-attribute-undefined' });
      expect(parsed.diagnostics?.[0].message).toContain("'@other'");
    });

    it('rejects @value on complex elements in FHIR XML while preserving primitives (Fix #90)', () => {
      const parsed = parseFhirXml(
        `<SpecimenDefinition xmlns="http://hl7.org/fhir"><identifier value="12345"/><title value="Test"/></SpecimenDefinition>`,
        {},
        { fhirVersion: 'R5' },
      );
      const resource = parsed.resources[0] as Record<string, any>;
      expect(resource.identifier).toEqual({});
      expect(resource.title).toBe('Test');
      expect(parsed.diagnostics).toEqual([
        expect.objectContaining({
          code: 'xml-attribute-undefined',
          path: 'SpecimenDefinition.identifier',
          message: "Undefined attribute '@value' on identifier for type Identifier",
        }),
      ]);

      const choiceParsed = parseFhirXml(
        `<Group xmlns="http://hl7.org/fhir"><characteristic><value value="true"/></characteristic></Group>`,
        {},
        { fhirVersion: 'R5' },
      );
      expect(choiceParsed.diagnostics ?? []).toEqual([]);
    });

    it('reports an attribute written with an empty value', () => {
      // `url=""` is dropped by the conversion, after which it is
      // indistinguishable from an attribute that was never written.
      const parsed = parseFhirXml(`<Patient xmlns="http://hl7.org/fhir">
        <extension url=""><valueString value="x"/></extension>
      </Patient>`);
      expect(parsed.diagnostics?.[0]).toMatchObject({
        code: 'xml-attribute-empty',
        message: 'value cannot be empty',
      });
    });

    it('stays silent on a well-formed resource', () => {
      const parsed = parseFhirXml(`<List xmlns="http://hl7.org/fhir">
        <id value="val1"/><status value="current"/>
      </List>`);
      expect(parsed.diagnostics).toBeUndefined();
    });

    it('leaves a mis-namespaced narrative to the namespace check', () => {
      // The div is missing the XHTML namespace, so it is walked as FHIR. Its
      // markup must not be reported element by element as stray text; the
      // namespace is the defect.
      const parsed = parseFhirXml(`<List xmlns="http://hl7.org/fhir">
        <text><status value="generated"/><div><p>narrative</p></div></text>
      </List>`);
      expect(parsed.diagnostics ?? []).toEqual([]);
    });

    it('reports stray text chunks inside known elements that also have child elements', () => {
      const parsed = parseFhirXml(`<Bundle xmlns="http://hl7.org/fhir">
        <type value="collection"/> [%loop count=70%]
        <entry><fullUrl value="urn:uuid:1"/></entry> [%endloop%]
      </Bundle>`);
      expect(parsed.diagnostics).toEqual([
        expect.objectContaining({
          code: 'xml-text-not-allowed',
          path: 'Bundle',
          message: 'Text should not be present (17 characters)',
        }),
        expect.objectContaining({
          code: 'xml-text-not-allowed',
          path: 'Bundle',
          message: 'Text should not be present (11 characters)',
        }),
      ]);
    });

    it('reports xsi:schemaLocation as xml-attribute-undefined while still rejecting arbitrary foreign attribute namespaces', () => {
      const parsed = parseFhirXml(
        '<Bundle xmlns="http://hl7.org/fhir" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://hl7.org/fhir bundle.xsd"><type value="collection"/></Bundle>',
      );
      expect(parsed.diagnostics).toEqual([
        expect.objectContaining({
          code: 'xml-attribute-undefined',
          path: 'Bundle',
          message: "Undefined attribute '@xsi:schemaLocation' on Bundle for type Bundle",
        }),
      ]);
    });

    it('reports undefined child elements on primitives and omits them from the primitive sidecar', () => {
      const parsed = parseFhirXml(`<Observation xmlns="http://hl7.org/fhir">
        <status value="final"/>
        <valueInteger><value value="0"/></valueInteger>
      </Observation>`);
      const obs = parsed.resources[0] as Record<string, unknown>;
      expect(obs._valueInteger).toEqual({});
      expect(obs.valueInteger).toBeUndefined();
      expect(parsed.diagnostics).toEqual([
        expect.objectContaining({
          code: 'xml-element-undefined',
          path: 'Observation.valueInteger',
          message: "Undefined element 'value' at Observation.valueInteger",
        }),
      ]);
    });

    it('reports undefined child elements inside known FHIR XML complex types (Fix #69)', () => {
      const parsed = parseFhirXml(`<Endpoint xmlns="http://hl7.org/fhir">
        <connectionType><coding><code value="x"/></coding></connectionType>
      </Endpoint>`);
      const endpoint = parsed.resources[0] as Record<string, unknown>;
      expect(endpoint.connectionType).toEqual({});
      expect(parsed.diagnostics).toEqual([
        expect.objectContaining({
          code: 'xml-element-undefined',
          path: 'Endpoint.connectionType',
          message: "Undefined element 'coding' at Endpoint.connectionType",
        }),
      ]);
    });

    it('flags non-XML Unicode whitespace while permitting ASCII XML 1.0 whitespace (Fix #71)', () => {
      const withUnicodeWs = parseFhirXml(
        `<Patient xmlns="http://hl7.org/fhir">\u3000<active value="true"/>\u00A0</Patient>`,
      );
      expect(withUnicodeWs.diagnostics).toEqual([
        expect.objectContaining({
          code: 'xml-text-not-allowed',
          path: 'Patient',
          message: 'Text should not be present (1 character)',
        }),
        expect.objectContaining({
          code: 'xml-text-not-allowed',
          path: 'Patient',
          message: 'Text should not be present (1 character)',
        }),
      ]);

      const withAsciiWs = parseFhirXml(
        `<Patient xmlns="http://hl7.org/fhir"> \t\r\n<active value="true"/> \n</Patient>`,
      );
      expect(withAsciiWs.diagnostics ?? []).toEqual([]);
    });

    it('recursively resolves #contentReference targets when converting nested XML elements (Fix #73)', () => {
      const questionnaire = parseFhirXml(`
        <Questionnaire xmlns="http://hl7.org/fhir">
          <status value="active"/>
          <item>
            <linkId value="g1"/>
            <type value="group"/>
            <item>
              <linkId value="q1"/>
              <type value="boolean"/>
              <enableWhen>
                <question value="gate"/>
                <operator value="="/>
                <answerBoolean value="true"/>
              </enableWhen>
              <required value="false"/>
              <repeats value="true"/>
              <answerOption>
                <valueInteger value="42"/>
              </answerOption>
              <item>
                <linkId value="sub1"/>
                <type value="integer"/>
                <repeats value="false"/>
              </item>
            </item>
          </item>
        </Questionnaire>
      `);
      expect(questionnaire.diagnostics ?? []).toEqual([]);
      const q = questionnaire.resources[0] as {
        item: Array<{
          item: Array<{
            repeats: boolean;
            required: boolean;
            enableWhen: Array<{ answerBoolean: boolean }>;
            answerOption: Array<{ valueInteger: number }>;
            item: Array<{ repeats: boolean }>;
          }>;
        }>;
      };
      const nestedQ1 = q.item[0].item[0];
      expect(nestedQ1.repeats).toBe(true);
      expect(nestedQ1.required).toBe(false);
      expect(nestedQ1.enableWhen).toEqual([{ question: 'gate', operator: '=', answerBoolean: true }]);
      expect(nestedQ1.answerOption).toEqual([{ valueInteger: 42 }]);
      expect(nestedQ1.item[0].repeats).toBe(false);

      const composition = parseFhirXml(`
        <Composition xmlns="http://hl7.org/fhir">
          <status value="final"/>
          <section>
            <title value="Parent"/>
            <section>
              <title value="Child"/>
              <entry>
                <reference value="Observation/1"/>
              </entry>
            </section>
          </section>
        </Composition>
      `);
      expect(composition.diagnostics ?? []).toEqual([]);
      const comp = composition.resources[0] as {
        section: Array<{ section: Array<{ entry: Array<{ reference: string }> }> }>;
      };
      expect(comp.section[0].section[0].entry).toEqual([{ reference: 'Observation/1' }]);

      const parameters = parseFhirXml(`
        <Parameters xmlns="http://hl7.org/fhir">
          <parameter>
            <name value="outer"/>
            <part>
              <name value="flag"/>
              <valueBoolean value="true"/>
            </part>
            <part>
              <name value="count"/>
              <valueInteger value="7"/>
            </part>
          </parameter>
        </Parameters>
      `);
      expect(parameters.diagnostics ?? []).toEqual([]);
      const params = parameters.resources[0] as {
        parameter: Array<{ part: Array<{ name: string; valueBoolean?: boolean; valueInteger?: number }> }>;
      };
      expect(params.parameter[0].part).toEqual([
        { name: 'flag', valueBoolean: true },
        { name: 'count', valueInteger: 7 },
      ]);

      const response = parseFhirXml(`
        <QuestionnaireResponse xmlns="http://hl7.org/fhir">
          <status value="completed"/>
          <item>
            <linkId value="g1"/>
            <answer>
              <valueString value="yes"/>
              <item>
                <linkId value="nested"/>
                <answer>
                  <valueBoolean value="true"/>
                </answer>
              </item>
            </answer>
          </item>
        </QuestionnaireResponse>
      `);
      expect(response.diagnostics ?? []).toEqual([]);
      const qr = response.resources[0] as {
        item: Array<{ answer: Array<{ item: Array<{ answer: Array<{ valueBoolean: boolean }> }> }> }>;
      };
      expect(qr.item[0].answer[0].item[0].answer).toEqual([{ valueBoolean: true }]);
    });

    it('reports out-of-order XML elements across R4, R5, repeating, Bundle entry, and #contentReference subtrees while preserving parsed values (Fix #78)', () => {
      const patient = parseFhirXml(`
        <Patient xmlns="http://hl7.org/fhir">
          <address><city value="Berlin"/></address>
          <telecom><system value="phone"/><value value="123"/></telecom>
        </Patient>
      `);
      expect(patient.diagnostics).toEqual([
        expect.objectContaining({
          code: 'xml-element-out-of-order',
          path: 'Patient.telecom[0]',
          message: "Element 'telecom' is out of order (found after address)",
          location: expect.objectContaining({ line: 4 }),
        }),
      ]);
      expect((patient.resources[0] as { telecom?: unknown }).telecom).toEqual([{ system: 'phone', value: '123' }]);

      const nonContiguous = parseFhirXml(`
        <Patient xmlns="http://hl7.org/fhir">
          <name><family value="First"/></name>
          <telecom><system value="email"/><value value="a@b.test"/></telecom>
          <name><family value="Second"/></name>
        </Patient>
      `);
      expect(nonContiguous.diagnostics).toEqual([
        expect.objectContaining({
          code: 'xml-element-out-of-order',
          path: 'Patient.name[1]',
        }),
      ]);

      const contiguous = parseFhirXml(`
        <Patient xmlns="http://hl7.org/fhir">
          <name><family value="First"/></name>
          <name><family value="Second"/></name>
          <birthDate value="1990-01-01"/>
          <deceasedBoolean value="false"/>
          <address><city value="Berlin"/></address>
        </Patient>
      `);
      expect(contiguous.diagnostics ?? []).toEqual([]);

      const bundleWithOutOfOrder = parseFhirXml(`
        <Bundle xmlns="http://hl7.org/fhir">
          <type value="document"/>
          <entry>
            <resource>
              <Composition>
                <status value="final"/>
                <title value="Note"/>
                <type><text value="Consult"/></type>
              </Composition>
            </resource>
          </entry>
        </Bundle>
      `);
      expect(bundleWithOutOfOrder.diagnostics).toEqual([
        expect.objectContaining({
          code: 'xml-element-out-of-order',
          path: 'Bundle.entry[0].resource.type',
          message: "Element 'type' is out of order (found after title)",
        }),
      ]);

      const r5List = parseFhirXml(
        `<List xmlns="http://hl7.org/fhir"><mode value="working"/><status value="current"/></List>`,
        {},
        { fhirVersion: 'R5' },
      );
      expect(r5List.diagnostics).toEqual([
        expect.objectContaining({
          code: 'xml-element-out-of-order',
          path: 'List.status',
          message: "Element 'status' is out of order (found after mode)",
        }),
      ]);

      const nestedQuestionnaire = parseFhirXml(`
        <Questionnaire xmlns="http://hl7.org/fhir">
          <status value="active"/>
          <item>
            <linkId value="g1"/>
            <type value="group"/>
            <item>
              <type value="string"/>
              <linkId value="q1"/>
            </item>
          </item>
        </Questionnaire>
      `);
      expect(nestedQuestionnaire.diagnostics).toEqual([
        expect.objectContaining({
          code: 'xml-element-out-of-order',
          path: 'Questionnaire.item[0].item[0].linkId',
          message: "Element 'linkId' is out of order (found after type)",
        }),
      ]);
    });

    it('rejects non-UTF-8 encoding declarations in XML prolog while accepting UTF-8 and omitted encoding', () => {
      expect(() =>
        parseFhirXml('<?xml version="1.0" encoding="UTF-16"?><CodeSystem xmlns="http://hl7.org/fhir"><status value="active"/></CodeSystem>'),
      ).toThrow("The XML encoding is invalid (must be UTF-8, not 'UTF-16')");

      expect(() =>
        parseFhirXml('\uFEFF<?xml version=\'1.0\' encoding=\'ISO-8859-1\'?><Patient xmlns="http://hl7.org/fhir"/>'),
      ).toThrow("The XML encoding is invalid (must be UTF-8, not 'ISO-8859-1')");

      expect(parseFhirXml('<?xml version="1.0" encoding="UTF-8"?><Patient xmlns="http://hl7.org/fhir"/>').resources[0])
        .toMatchObject({ resourceType: 'Patient' });
      expect(parseFhirXml("\uFEFF<?xml version='1.0' encoding='utf-8'?><Patient xmlns=\"http://hl7.org/fhir\"/>").resources[0])
        .toMatchObject({ resourceType: 'Patient' });
      expect(parseFhirXml('<?xml version="1.0"?><Patient xmlns="http://hl7.org/fhir"/>').resources[0])
        .toMatchObject({ resourceType: 'Patient' });
    });

    it('reports xml-element-empty for empty or whitespace-only known elements without flagging valued elements or xhtml divs', () => {
      const emptyGroup = parseFhirXml(
        `<Group xmlns="http://hl7.org/fhir"><type value="person"/><membership value="definitional"/><characteristic><code>\n  </code><valueBoolean value="true"/><exclude value="false"/></characteristic></Group>`,
        {},
        { fhirVersion: 'R5' },
      );
      expect(emptyGroup.diagnostics).toEqual([
        expect.objectContaining({
          code: 'xml-element-empty',
          path: 'Group.characteristic[0].code',
          message: 'Element must have some content',
        }),
      ]);

      const selfClosingCode = parseFhirXml(
        `<Patient xmlns="http://hl7.org/fhir"><text><status value="generated"/><div xmlns="http://www.w3.org/1999/xhtml"/></text><extension url=""/><gender/></Patient>`,
      );
      expect(selfClosingCode.diagnostics?.map(d => ({ code: d.code, path: d.path }))).toEqual([
        { code: 'xml-attribute-empty', path: 'Patient.extension[0]' },
        { code: 'xml-element-empty', path: 'Patient.gender' },
      ]);
    });
  });
});

describe("fhir-json-input", () => {
  describe('raw JSON decimal input', () => {
    it('retains original tokens outside the serializable FHIR payload', () => {
      const parsed = parseFhirJson('{"resourceType":"Observation","valueQuantity":{"value":19.00}}');
      const resource = parsed.resources[0];
      expect(JSON.stringify(resource)).toBe('{"resourceType":"Observation","valueQuantity":{"value":19}}');
      const projection = new FhirPathDecimalInput('R4').project(resource);
      expect(fhirpath.evaluate(projection, 'value.value.toString()', {}, getFhirPathModel())).toEqual(['19.00']);
    });

    it('keeps unsafe-looking JSON keys as own data without changing prototypes', () => {
      const resource = parseFhirJson('{"resourceType":"Observation","__proto__":{"value":19.00}}').resources[0];
      const projection = new FhirPathDecimalInput('R4').project(resource);
      expect(Object.getPrototypeOf(resource)).toBe(Object.prototype);
      expect(Object.getPrototypeOf(projection)).toBe(Object.prototype);
      expect(Object.hasOwn(projection, '__proto__')).toBe(true);
      expect(Object.hasOwn(Object.prototype, 'value')).toBe(false);
    });

    it('retains the last duplicate property token and each array occurrence', () => {
      const parsed = parseFhirJson('{"resourceType":"Observation","value":5.0,"\\u0076alue":5.00,'
        + '"list":[5.0,5.00,"5.00"],"quantity":{"value":5.0},"quantity":{"value":5.000}}');
      const resource = parsed.resources[0];
      const list = resource.list as number[];
      expect(numberSource(resource, 'value', 5)).toBe('5.00');
      expect(numberSource(list, '0', 5)).toBe('5.0');
      expect(numberSource(list, '1', 5)).toBe('5.00');
      expect(numberSource(list, '2', 5)).toBeUndefined();
      expect(numberSource(resource.quantity as object, 'value', 5)).toBe('5.000');
    });

    it.each(['{}', '[]', 'null', '{"resourceType":false}', '{"resourceType":""}'])('rejects a non-resource %s', value => {
      expect(() => parseFhirJson(value)).toThrow('resourceType');
    });

    it('enforces byte, depth and node limits', () => {
      const source = '{"resourceType":"Observation","valueQuantity":{"value":19.00}}';
      expect(() => parseFhirJson(source, { maxBytes: 5 })).toThrow('byte limit');
      expect(() => parseFhirJson(source, { maxDepth: 1 })).toThrow('depth limit');
      expect(() => parseFhirJson(source, { maxNodes: 1 })).toThrow('node limit');
    });
  });
});

describe("issue-source-location", () => {
  describe('issue source location resolution', () => {
    it('converts FHIR paths with array indices and slice names into JSON pointers', () => {
      expect(fhirPathToJsonPointer('Patient', 'Patient')).toBe('');
      expect(fhirPathToJsonPointer('Patient.name[0].given[1]', 'Patient')).toBe('name/0/given/1');
      expect(fhirPathToJsonPointer('Observation.component:systolic[0].valueQuantity', 'Observation'))
        .toBe('component/0/valueQuantity');
      expect(fhirPathToJsonPointer('Bundle.entry[2].resource.birthDate', 'Bundle'))
        .toBe('entry/2/resource/birthDate');
    });

    it('resolves 1-based JSON source spans from JsonSourceMap with ancestor fallback', () => {
      const json = [
        '{',
        '  "resourceType": "Patient",',
        '  "name": [',
        '    {',
        '      "family": "Mustermann",',
        '      "given": ["Max", "Erika"]',
        '    }',
        '  ],',
        '  "birthDate": "not-a-date"',
        '}',
      ].join('\n');
      const sourceMap = buildJsonSourceMap(json);

      expect(resolveIssueSourceLocation('Patient.birthDate', 'Patient', sourceMap)).toEqual({
        line: 9,
        column: 16,
        endLine: 9,
        endColumn: 28,
      });
      expect(resolveIssueSourceLocation('Patient.name[0].given[1]', 'Patient', sourceMap)).toEqual({
        line: 6,
        column: 24,
        endLine: 6,
        endColumn: 31,
      });
      // Synthetic sub-path falls back to closest ancestor
      expect(resolveIssueSourceLocation('Patient.name[0].nonExistent', 'Patient', sourceMap)?.line).toBe(4);
    });

    it('populates real sourceMap entries in parseFhirJson', () => {
      const json = '{\n  "resourceType": "Patient",\n  "birthDate": "1990-01-01"\n}';
      const parsed = parseFhirJson(json);
      expect(parsed.sourceMap['resources[0]']).toEqual({ line: 1, column: 1 });
      expect(parsed.sourceMap['Patient.birthDate']).toEqual({ line: 3, column: 16 });
    });

    it('resolves 1-based XML source locations from parseFhirXml sourceMap', () => {
      const xml = [
        '<Patient xmlns="http://hl7.org/fhir">',
        '  <birthDate value="invalid"/>',
        '</Patient>',
      ].join('\n');
      const parsed = parseFhirXml(xml);
      const attached = attachSourceLocationsToIssues<{ path: string; severity: string; message: string; sourceLocation?: { line: number; column: number } }>(
        [{ path: 'Patient.birthDate', severity: 'error', message: 'Invalid date' }],
        'Patient',
        parsed.sourceMap,
      );
      expect(attached[0].sourceLocation).toEqual({ line: 2, column: expect.any(Number) });
    });
  });
});
