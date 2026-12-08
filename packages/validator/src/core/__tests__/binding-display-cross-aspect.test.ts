import { getTerminologyHttpTransport, TerminologyHttpError } from '../../validators/terminology-http-transport.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_ENGINE_VALIDATION_SETTINGS_R4 as DEFAULT_VALIDATION_SETTINGS_R4 } from '@records-fhir/validation-types';
import { getProfileSource, setProfileSource } from '../../persistence/index.js';
import { RecordsValidator } from '../validator-engine.js';
import type { ElementDefinition, StructureDefinition } from '../structure-definition-types.js';
import { ValueSetValidator } from '../../validators/valueset-validator.js';
import { parseCodeSystemValidationParameters } from '../../validators/terminology-code-system-result.js';
import { displayUnverifiedIssue } from '../../validators/valueset-display-authority.js';
import { createResourceDisplayReconciler, createTerminologyEvidencePort } from '../executors/terminology-validation-evidence-port.js';

const system = 'http://loinc.org', code = '11369-6';
const valueSet = 'https://records.test/ValueSet/child-display';
const profileUrl = 'https://records.test/StructureDefinition/child-display';
const source = getProfileSource(), roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks(); setProfileSource(source);
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture(bindingVersion = '2.82') {
  const root = await mkdtemp(join(tmpdir(), 'records-child-display-')); roots.push(root);
  setProfileSource({ findCanonicalResource: async () => null, hasCodeSystem: async () => false });
  const validator = new RecordsValidator({ packageCachePath: root, bundledProfilesPath: null,
    terminologyPackageDirectories: [], autoDownload: false, prewarmProfileSource: false, enableCaching: false });
  await validator.waitForInitialization();
  const definition = (type: string, elements: ElementDefinition[], url = `http://hl7.org/fhir/StructureDefinition/${type}`): StructureDefinition => ({
    resourceType: 'StructureDefinition', url, version: '4.0.1', name: type, type, status: 'active',
    kind: type === 'Observation' ? 'resource' : 'complex-type', abstract: false, fhirVersion: '4.0.1',
    snapshot: { element: [{ id: type, path: type, min: 0, max: '*' }, ...elements] },
  });
  for (const profile of [
    definition('CodeableConcept', [{ id: 'CodeableConcept.coding', path: 'CodeableConcept.coding', min: 0, max: '*', type: [{ code: 'Coding' }] }]),
    definition('Coding', ['system', 'code', 'version', 'display'].map(name => ({ id: `Coding.${name}`, path: `Coding.${name}`,
      min: 0, max: '1', type: [{ code: name === 'system' ? 'uri' : name === 'code' ? 'code' : 'string' }] }))),
    definition('Observation', [
      { id: 'Observation.code', path: 'Observation.code', min: 0, max: '1', type: [{ code: 'CodeableConcept' }] },
      { id: 'Observation.code.coding', path: 'Observation.code.coding', min: 0, max: '*', type: [{ code: 'Coding' }],
        binding: { strength: 'required', valueSet } },
    ], profileUrl),
  ]) expect(validator.getSdLoader().registerExternalProfile(profile, 'R4')).toBe(true);
  expect(validator.registerTerminologyResource({ resourceType: 'ValueSet', url: valueSet,
    compose: { include: [{ system, version: bindingVersion, concept: [{ code }] }] } }, 'R4')).toBe(true);
  const settings = structuredClone(DEFAULT_VALIDATION_SETTINGS_R4);
  for (const aspect of Object.values(settings.aspects)) aspect.enabled = false;
  settings.aspects.structural.enabled = true; settings.aspects.terminology.enabled = true;
  settings.advisorRules = []; settings.profileSources = { simplifier: false, packageRegistry: false };
  if (settings.packageDownload) settings.packageDownload.autoDownload = false;
  settings.terminologyServers = [{ id: 'exact-display', name: 'Exact display', url: 'https://tx.example.test/r4',
    enabled: true, fhirVersions: ['R4'], preferredSystems: [system] }];
  settings.terminologyResolution = { ...settings.terminologyResolution, strategy: 'server-first',
    serverDelegation: { ...settings.terminologyResolution?.serverDelegation, validateCodes: true, expandValueSets: false } };
  return { validator, settings };
}

for (const api of ['single', 'multi'] as const) it.each([
  'positive', 'display-negative', 'code-negative', 'wrong-version', 'timeout', 'delegation-disabled', 'different-binding-version',
])(`${api} keeps cross-aspect display evidence precise: %s`, async mode => {
  const get = vi.spyOn(getTerminologyHttpTransport(), 'get').mockImplementation(async () => {
    if (mode === 'timeout') throw new TerminologyHttpError('Timeout', { code: 'ECONNABORTED' });
    return { status: 200, statusText: 'OK', headers: {}, data: { resourceType: 'Parameters', parameter: [
      { name: 'result', valueBoolean: !['display-negative', 'code-negative'].includes(mode) },
      { name: 'version', valueString: mode === 'wrong-version' ? '2.81' : '2.82' },
      ...(mode === 'display-negative' ? [{ name: 'issues', resource: { resourceType: 'OperationOutcome', issue: [
        { severity: 'error', code: 'invalid', details: { text: 'Exact edition rejected the display',
          coding: [{ system: 'http://hl7.org/fhir/tools/CodeSystem/tx-issue-type', code: 'invalid-display' }] } },
      ] } }] : []),
    ] } };
  });
  const { validator, settings } = await fixture(mode === 'different-binding-version' ? '2.83' : '2.82');
  if (mode === 'delegation-disabled') settings.terminologyResolution!.serverDelegation!.validateCodes = false;
  const resource = { resourceType: 'Observation', code: { coding: [{ system, code, version: '2.82', display: 'Supplied' }] } };
  const result = api === 'single' ? await validator.validate(resource, profileUrl, 'R4', settings)
    : await validator.validateAspects(resource, { profileUrl, fhirVersion: 'R4', aspects: ['structural', 'terminology'], settings });
  const issues = Array.isArray(result) ? result : result.aspects.flatMap(aspect => aspect.issues);
  const evidence = Array.isArray(result) ? result : result.aspects.flatMap(aspect => aspect.evidenceIssues ?? aspect.issues);
  if (mode === 'delegation-disabled') expect(get).not.toHaveBeenCalled(); else expect(get).toHaveBeenCalled();
  const resolved = ['positive', 'display-negative', 'code-negative', 'different-binding-version'].includes(mode);
  expect(issues.some(issue => issue.code === 'terminology-display-unverified')).toBe(!resolved);
  expect(evidence.some(issue => issue.code === 'terminology-display-unverified')).toBe(!resolved);
  expect(issues.filter(issue => issue.code === 'terminology-display-mismatch')).toHaveLength(mode === 'display-negative' ? 1 : 0);
  expect(issues.filter(issue => issue.code === 'terminology-code-invalid')).toHaveLength(mode === 'code-negative' ? 1 : 0);
  if (mode === 'different-binding-version') expect(issues).toContainEqual(expect.objectContaining({ code: 'terminology-code-system-version-mismatch' }));
  if (mode === 'positive' && !Array.isArray(result)) expect(result.aspects.find(aspect => aspect.aspect === 'terminology')?.isValid).toBe(true);
});

it('limits reconciliation to exact root-owned paths, versions, language and absent local authority', async () => {
  const coding = { system, code, version: '2.82', display: 'Supplied' };
  const values = new ValueSetValidator();
  vi.spyOn(values, 'validateCodeInCodeSystem').mockResolvedValue(parseCodeSystemValidationParameters({ resourceType: 'Parameters',
    parameter: [{ name: 'result', valueBoolean: true }] }, code, system));
  const port = createTerminologyEvidencePort(values);
  await port.validateCodeInCodeSystem(code, system, coding.display, 'R4', coding.version, 'en-NZ');
  const resource = { resourceType: 'Observation', language: 'en-NZ', code: { coding: [coding] },
    contained: [{ resourceType: 'Observation', language: 'en-NZ', code: { coding: [coding] } }] };
  const issue = displayUnverifiedIssue(coding, 'Observation.code.coding[0].display', 'Unknown', 'warning', 'en-NZ', profileUrl,
    { localDisplayAuthority: false, requestedCodeSystemVersions: ['2.82'] });
  const reconcile = createResourceDisplayReconciler(port, resource, 'R4');
  expect(reconcile([issue])).toEqual([]);
  for (const changed of [
    { ...issue, path: 'Observation.contained[0].code.coding[0].display' },
    { ...issue, path: 'Observation.code.coding[1].display' },
    ...[{ display: 'Different' }, { code: 'other' }, { system: 'http://other.test' }, { displayLanguage: 'de-DE' },
      { codeSystemVersion: '2.83' }, { requestedCodeSystemVersions: ['2.83'] }, { localDisplayAuthority: true }]
      .map(details => ({ ...issue, details: { ...issue.details, ...details } })),
  ]) expect(reconcile([changed])).toEqual([changed]);
  expect(createResourceDisplayReconciler(createTerminologyEvidencePort(values), resource, 'R4')([issue])).toEqual([issue]);
  expect(createResourceDisplayReconciler(port, resource, 'R5')([issue])).toEqual([issue]);
  vi.spyOn(values, 'validateCodeInCodeSystem').mockResolvedValue(parseCodeSystemValidationParameters({ resourceType: 'Parameters',
    parameter: [{ name: 'result', valueBoolean: false }] }, code, system));
  const rejectedCode = createTerminologyEvidencePort(values);
  await rejectedCode.validateCodeInCodeSystem(code, system, coding.display, 'R4', coding.version, 'en-NZ');
  expect(createResourceDisplayReconciler(rejectedCode, resource, 'R4')([issue])).toEqual([issue]);
});
