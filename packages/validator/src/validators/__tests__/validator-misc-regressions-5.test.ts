import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TerminologyResourceValidator } from '../codesystem-resource-validator';
import { loadConceptMapCodeSystems } from '../conceptmap-resource-validator';
import { registeredHl7Sids, validateHl7IdentifierSystem, validateHl7SidUri, validateUnresolvedHl7Url } from '../type-validator';
import { ValueSetCache } from '../valueset-cache';
import { ValueSetPackageResourceAccess } from '../valueset-package-resource-access';

describe("conceptmap-codes", () => {
  // Core example cm-administrative-gender-v3 maps 'unknown' to 'UNK', which
  // v3-AdministrativeGender does not define (F, M, UN).
  const V3_GENDER = 'http://terminology.hl7.org/CodeSystem/v3-AdministrativeGender';
  const FHIR_GENDER = 'http://hl7.org/fhir/administrative-gender';
  const codeSystem = (url: string, content: string, concepts: Array<[string, string]>) => ({
    resourceType: 'CodeSystem', url, version: '4.0.0', content,
    concept: concepts.map(([code, display]) => ({ code, display })),
  });
  const conceptMap = (group: Record<string, unknown>) => ({ resourceType: 'ConceptMap', status: 'active', group: [group] });
  const genderMap = conceptMap({
    source: FHIR_GENDER,
    target: V3_GENDER,
    element: [
      { code: 'male', display: 'Man', target: [{ code: 'M', equivalence: 'equal' }] },
      { code: 'unknown', target: [{ code: 'UNK', equivalence: 'equal' }] },
    ],
  });

  describe('ConceptMap codes', () => {
    const roots: string[] = [];
    afterEach(async () => {
      vi.restoreAllMocks();
      await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
    });

    function validatorWith(...codeSystems: Array<Record<string, unknown>>): TerminologyResourceValidator {
      const cache = new ValueSetCache();
      for (const cs of codeSystems) cache.setCodeSystem(String(cs.url), cs as never);
      return new TerminologyResourceValidator(cache);
    }

    it('fails a mapped code its complete CodeSystem does not define, and warns about a wrong display', () => {
      const issues = validatorWith(
        codeSystem(FHIR_GENDER, 'complete', [['male', 'Male'], ['unknown', 'Unknown']]),
        codeSystem(V3_GENDER, 'complete', [['F', 'Female'], ['M', 'Male'], ['UN', 'Undifferentiated']]),
      ).validate(genderMap);

      expect(issues).toEqual([
        expect.objectContaining({
          code: 'tx-conceptmap-source-display-invalid',
          severity: 'warning',
          path: 'ConceptMap.group[0].element[0].code',
        }),
        expect.objectContaining({
          code: 'tx-conceptmap-target-code-invalid',
          severity: 'error',
          path: 'ConceptMap.group[0].element[1].target[0].code',
          message: `The target code 'UNK' is not valid in the code system ${V3_GENDER}|4.0.0`,
        }),
      ]);
    });

    it('leaves codes of an incomplete CodeSystem unjudged and says why a side goes unchecked', () => {
      const fragment = validatorWith(codeSystem(V3_GENDER, 'fragment', [['M', 'Male']])).validate(genderMap);
      const unnamed = validatorWith().validate(conceptMap({ element: [{ code: 'a', target: [{ code: 'b' }] }] }));
      const snomed = validatorWith().validate(conceptMap({ source: FHIR_GENDER, target: 'http://snomed.info/sct', element: [] }));

      expect(fragment.map(issue => [issue.code, issue.severity])).toEqual([
        ['tx-conceptmap-target-incomplete', 'warning'],
      ]);
      expect(unnamed.map(issue => [issue.code, issue.severity])).toEqual([
        ['tx-conceptmap-source-missing', 'warning'],
        ['tx-conceptmap-target-missing', 'warning'],
      ]);
      expect(snomed.map(issue => [issue.code, issue.path])).toEqual([['tx-conceptmap-target-tx-only', 'ConceptMap.group[0].target']]);
    });

    it('reads the CodeSystems it maps between from the local packages', async () => {
      const root = await mkdtemp(join(tmpdir(), 'conceptmap-codes-'));
      roots.push(root);
      const packageDir = join(root, 'hl7.terminology.r4#9.9.9', 'package');
      await mkdir(packageDir, { recursive: true });
      await writeFile(join(packageDir, 'package.json'), JSON.stringify({ name: 'hl7.terminology.r4', version: '9.9.9', fhirVersions: ['4.0.1'] }));
      await writeFile(join(packageDir, 'CodeSystem-v3-AdministrativeGender.json'),
        JSON.stringify(codeSystem(V3_GENDER, 'complete', [['F', 'Female'], ['M', 'Male'], ['UN', 'Undifferentiated']])));
      vi.spyOn(ValueSetPackageResourceAccess.prototype, 'getPackageDirectories').mockReturnValue([root]);

      const codeSystems = await loadConceptMapCodeSystems(genderMap, 'R4');
      const issues = new TerminologyResourceValidator(new ValueSetCache()).validate(genderMap, 'R4', codeSystems);

      expect(issues.map(issue => issue.code)).toContain('tx-conceptmap-target-code-invalid');
    });
  });
});

describe("hl7-sid-registry", () => {
  describe('HL7 identifier system registry', () => {
    const roots: string[] = [];

    afterEach(async () => {
      await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
    });

    async function store(packages: Record<string, Array<Record<string, unknown>>>): Promise<string> {
      const root = await mkdtemp(path.join(tmpdir(), 'sid-registry-'));
      roots.push(root);
      for (const [name, resources] of Object.entries(packages)) {
        const packageDir = path.join(root, name, 'package');
        await mkdir(packageDir, { recursive: true });
        await writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ name }));
        const files = resources.map((resource, index) => ({
          filename: `${resource.resourceType}-${index}.json`,
          resourceType: resource.resourceType,
          ...(resource.url ? { url: resource.url } : {}),
        }));
        await writeFile(path.join(packageDir, '.index.json'), JSON.stringify({ files }));
        await Promise.all(resources.map((resource, index) =>
          writeFile(path.join(packageDir, files[index].filename), JSON.stringify(resource))));
      }
      return root;
    }

    const namingSystem = (...values: string[]) => ({
      resourceType: 'NamingSystem',
      uniqueId: values.map(value => ({ type: 'uri', value })),
    });

    it('reports an HL7 identifier system that no registrar defines', async () => {
      const root = await store({
        'hl7.terminology.r4#6.5.0': [
          namingSystem('http://hl7.org/fhir/sid/eui-48/bluetooth', 'urn:oid:1.2.3'),
          namingSystem('http://hl7.org/fhir/sid/us-npi'),
        ],
        'hl7.fhir.r4.core#4.0.1': [{ resourceType: 'CodeSystem', url: 'http://hl7.org/fhir/sid/ex-icd-10-procedures' }],
      });

      const check = (value: string) => validateHl7IdentifierSystem(value, 'Device.identifier[1].system', undefined, [root]);
      expect(await check('http://hl7.org/fhir/sid/eui-48')).toMatchObject({
        code: 'structural-url-unresolved',
        severity: 'error',
        message: "No definition could be found for URL value 'http://hl7.org/fhir/sid/eui-48'",
      });
      expect(await check('http://hl7.org/fhir/sid/eui-48/bluetooth')).toBeNull();
      expect(await check('http://hl7.org/fhir/sid/us-npi')).toBeNull();
      expect(await check('http://hl7.org/fhir/sid/ex-icd-10-procedures')).toBeNull();
      expect(await check('http://example.test/sid/eui-48')).toBeNull();
    });

    // Core ConceptMap/103 maps to 'sid/icd-10-us', which HL7 never registered.
    it('holds any other uri naming an HL7 identifier system to the registry', async () => {
      const root = await store({ 'hl7.terminology.r4#6.5.0': [namingSystem('http://hl7.org/fhir/sid/icd-10-cm')] });
      const check = (value: string, type: string, at: string) => validateHl7SidUri(value, type, at, undefined, [root]);

      expect(await check('http://hl7.org/fhir/sid/icd-10-us', 'uri', 'ConceptMap.group[0].target')).toMatchObject({
        code: 'structural-url-unresolved',
        path: 'ConceptMap.group[0].target',
      });
      expect(await check('http://hl7.org/fhir/sid/icd-10-cm', 'uri', 'ConceptMap.group[0].target')).toBeNull();
      expect(await check('http://hl7.org/fhir/sid/icd-10-us', 'uri', 'Condition.code.coding[0].system')).toBeNull();
      expect(await check('http://hl7.org/fhir/sid/icd-10-us', 'string', 'Condition.note[0].text')).toBeNull();
    });

    it('reads only the newest release of each registrar', async () => {
      const root = await store({
        'hl7.terminology.r4#6.5.0': [namingSystem('http://hl7.org/fhir/sid/old-only')],
        'hl7.terminology.r4#7.2.0': [namingSystem('http://hl7.org/fhir/sid/us-npi')],
      });

      expect([...await registeredHl7Sids([root]) ?? []]).toEqual(['http://hl7.org/fhir/sid/us-npi']);
    });

    // Without HL7 Terminology nothing is known about which systems exist.
    it('says nothing when no registrar is installed', async () => {
      const root = await store({ 'some.ig#1.0.0': [namingSystem('http://hl7.org/fhir/sid/us-npi')] });

      expect(await registeredHl7Sids([root])).toBeNull();
      expect(await validateHl7IdentifierSystem('http://hl7.org/fhir/sid/eui-48', 'Device.identifier[0].system', undefined, [root]))
        .toBeNull();
    });
  });
});

describe("hl7-url-resolution", () => {
  let store: string;

  type Definition = { resourceType: string; url?: string; version?: string; body?: Record<string, unknown> };

  async function writePackage(folder: string, canonical: string, definitions: Definition[], examples: Definition[] = []): Promise<void> {
    const packageRoot = path.join(store, folder, 'package');
    for (const [directory, entries] of [[packageRoot, definitions], [path.join(packageRoot, 'example'), examples]] as const) {
      await mkdir(directory, { recursive: true });
      const files = entries.map((definition, index) => ({ filename: `${definition.resourceType}-${index}.json`, ...definition }));
      for (const { filename, body, ...entry } of files) {
        await writeFile(path.join(directory, filename), JSON.stringify({ ...entry, ...body }));
      }
      await writeFile(path.join(directory, '.index.json'), JSON.stringify({ 'index-version': 2, files: files.map(({ body: _body, ...entry }) => entry) }));
    }
    await writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({ name: folder.split('#')[0], version: folder.split('#')[1], canonical }));
  }

  beforeAll(async () => {
    store = await mkdtemp(path.join(tmpdir(), 'hl7-url-resolution-'));
    await writePackage('hl7.fhir.r4.core#4.0.1', 'http://hl7.org/fhir', [
      { resourceType: 'CodeSystem', url: 'http://hl7.org/fhir/address-use', version: '4.0.1' },
      { resourceType: 'StructureDefinition', url: 'http://hl7.org/fhir/StructureDefinition/Patient', version: '4.0.1' },
    ]);
    await writePackage('hl7.fhir.uv.crmi#2.0.0', 'http://hl7.org/fhir/uv/crmi', [
      { resourceType: 'StructureDefinition', url: 'http://hl7.org/fhir/uv/crmi/StructureDefinition/crmi-shareablevalueset', version: '2.0.0' },
    ], [
      { resourceType: 'CodeSystem', url: 'http://hl7.org/fhir/uv/crmi/CodeSystem/publishable-example', version: '2.0.0' },
      { resourceType: 'Library', url: 'http://hl7.org/fhir/uv/crmi/Library/publishable-example', version: '2.0.0' },
      { resourceType: 'NamingSystem', body: {
        extension: [{ url: 'http://hl7.org/fhir/5.0/StructureDefinition/extension-NamingSystem.url', valueUri: 'http://hl7.org/fhir/uv/crmi/NamingSystem/shareable-example' }],
        uniqueId: [{ type: 'uri', value: 'http://hl7.org/fhir/uv/crmi/sid/shareable' }, { type: 'oid', value: '2.16.840.1.113883.6.96' }],
      } },
    ]);
    await writePackage('hl7.terminology.r4#6.0.0', 'http://terminology.hl7.org', [
      { resourceType: 'CodeSystem', url: 'http://terminology.hl7.org/CodeSystem/v2-0203', version: '3.0.0' },
    ]);
  });

  afterAll(async () => {
    await rm(store, { recursive: true, force: true });
  });

  const check = (value: string, path = 'Basic.implicitRules', type = 'uri') =>
    validateUnresolvedHl7Url(value, type, path, 'Basic', undefined, [store]);

  describe('URLs in HL7 space that no installed definition carries', () => {
    // US Core's example map names the IG itself as its mapping target.
    it('reports a URL the owning IG, the core specification or HL7 Terminology does not define', async () => {
      await expect(check('http://hl7.org/fhir/uv/crmi', 'StructureDefinition.mapping[3].uri')).resolves.toMatchObject({
        code: 'structural-url-unresolved',
        message: "No definition could be found for URL value 'http://hl7.org/fhir/uv/crmi'",
      });
      for (const url of [
        'http://hl7.org/fhir/uv/crmi/ValueSet/missing', 'http://hl7.org/fhir/no-such-system', 'http://terminology.hl7.org/nope',
        'http://hl7.org/fhir/R4/StructureDefinition/Patient', 'http://hl7.org/fhir/v3/ActCode',
        'http://hl7.org/fhir/StructureDefinition/Patient?x=1', 'http://hl7.org/fhirpath/nope',
      ]) {
        await expect(check(url)).resolves.toMatchObject({ code: 'structural-url-unresolved' });
      }
    });

    it('accepts definitions and examples of the loaded types, their releases and the reference validator\'s own names', async () => {
      for (const url of [
        'http://hl7.org/fhir/StructureDefinition/Patient', 'http://hl7.org/fhir/StructureDefinition/Patient#Patient.name',
        'http://hl7.org/fhir/StructureDefinition/Patient|4.0.1', 'http://hl7.org/fhir/StructureDefinition/Patient|4.0',
        'http://hl7.org/fhir/address-use', 'http://terminology.hl7.org/CodeSystem/v2-0203',
        'http://hl7.org/fhir/uv/crmi/CodeSystem/publishable-example|2.0.0',
        'http://hl7.org/fhir/uv/crmi/NamingSystem/shareable-example', 'http://hl7.org/fhir/uv/crmi/sid/shareable',
        'http://hl7.org/fhir/workflow', 'http://hl7.org/fhir/ConsentPolicy/opt-in', 'http://hl7.org/fhirpath/System.String',
        'http://hl7.org/fhir/5.0/StructureDefinition/extension-Patient.name',
      ]) {
        await expect(check(url)).resolves.toBeNull();
      }
    });

    // The reference validator loads a package's conformance resources, not its knowledge artifacts.
    it('holds releases and artifacts it does not load against the URL', async () => {
      for (const url of [
        'http://hl7.org/fhir/StructureDefinition/Patient|3.0.2', 'http://hl7.org/fhir/uv/crmi/CodeSystem/publishable-example|2',
        'http://hl7.org/fhir/uv/crmi/Library/publishable-example',
      ]) {
        await expect(check(url)).resolves.toMatchObject({ code: 'structural-url-unresolved' });
      }
    });

    it('checks references wherever they occur, but not defining URLs, systems or linking extensions', async () => {
      await expect(check('http://hl7.org/fhir/nope', 'DocumentReference.content[0].attachment.url', 'url')).resolves.not.toBeNull();
      await expect(check('http://hl7.org/fhir/nope', "Basic.extension[url='http://hl7.org/fhir/StructureDefinition/artifact-url'].valueUri"))
        .resolves.not.toBeNull();
      for (const [path, type] of [
        ['CodeSystem.url', 'uri'], ['Bundle.entry[0].fullUrl', 'uri'], ['Observation.code.coding[0].system', 'uri'],
        ["Basic.extension[url='http://hl7.org/fhir/StructureDefinition/web-source'].valueUrl", 'url'],
        ["Basic.extension[url='http://hl7.org/fhir/StructureDefinition/textLink'].extension[url='uri'].valueUri", 'uri'],
        ["NamingSystem.extension[url='http://hl7.org/fhir/5.0/StructureDefinition/extension-NamingSystem.url'].valueUri", 'uri'],
        ['Basic.extension[0].valueUri', 'uri'], ['Measure.library[0]', 'canonical'],
      ]) {
        await expect(check('http://hl7.org/fhir/nope', path, type)).resolves.toBeNull();
      }
    });

    it('leaves URLs whose owner is not installed to the reference validator\'s download', async () => {
      await expect(check('http://hl7.org/fhir/uv/other/StructureDefinition/x')).resolves.toBeNull();
      await expect(check('http://hl7.org/fhir/sid/nope')).resolves.toBeNull();
    });
  });
});
