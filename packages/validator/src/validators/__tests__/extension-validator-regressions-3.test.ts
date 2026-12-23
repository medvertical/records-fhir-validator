import { describe, expect, it, vi } from 'vitest';
import { ProfileReferenceUnavailableError } from '../../core/profile-reference-package-inventory.js';
import type { StructureDefinition } from '../../core/structure-definition-types.js';
import { getValueAtPath } from '../../core/validation-utils.js';
import { shouldReportUnresolvableExtensionUrl, validateExtensionStructure } from '../extension-structure-rules';
import { ExtensionValidator } from '../extension-validator.js';

describe("extension-instance-authority", () => {
  const extensionUrl = 'https://example.test/StructureDefinition/independent-extension';
  const owner: StructureDefinition = { resourceType: 'StructureDefinition', url: 'https://example.test/Patient',
    version: '1', name: 'Patient', status: 'active', kind: 'resource', abstract: false, type: 'Patient',
    snapshot: { element: [{ id: 'Patient', path: 'Patient' }] } };
  const extension: StructureDefinition = { resourceType: 'StructureDefinition', url: extensionUrl,
    version: '2', name: 'IndependentExtension', status: 'active', kind: 'complex-type', abstract: false, type: 'Extension',
    context: [{ type: 'element', expression: 'Patient' }],
    snapshot: { element: [{ id: 'Extension', path: 'Extension', constraint: [{ key: 'independent-value',
      severity: 'error', human: 'The value must be ok', expression: "value.ofType(string) = 'ok'" }] },
    { id: 'Extension.url', path: 'Extension.url', fixedUri: extensionUrl },
    { id: 'Extension.value[x]', path: 'Extension.value[x]', type: [{ code: 'string' }] }] } };

  function fixture() {
    const loader = {
      loadProfile: vi.fn(async (url: string) => url === extensionUrl ? extension : null),
      loadReferencedProfile: vi.fn(async (url: string, source?: { url?: string } | null) => {
        if (source?.url === owner.url) throw new ProfileReferenceUnavailableError({ canonical: url,
          source: { name: 'example.patient', version: '1' }, cause: 'dependency-missing' });
        return url === extensionUrl ? extension : null;
      }),
    };
    const validator = new ExtensionValidator(loader as never,
      { validate: vi.fn().mockResolvedValue([]) } as never,
      { validateBinding: vi.fn().mockResolvedValue([]) } as never,
      { validate: vi.fn().mockReturnValue([]) } as never);
    return { loader, validator };
  }
  function validate(validator: ExtensionValidator, profile: StructureDefinition, valueString: string) {
    const resource = { resourceType: 'Patient', extension: [{ url: extensionUrl, valueString }] };
    return validator.validateExtensions(resource, profile, { resource, profileSD: profile, profileUrl: profile.url,
      fhirVersion: 'R4', strictMode: false, getValueAtPath });
  }

  describe('instance extension authority', () => {
    it.each(['ok', 'bad'])('checks independently declared extension invariants for %s, cold and warm', async value => {
      const { validator, loader } = fixture();
      for (let round = 0; round < 2; round++) {
        const issues = await validate(validator, owner, value);
        expect(issues.filter(issue => issue.ruleId === 'independent-value')).toHaveLength(value === 'bad' ? 1 : 0);
        expect(issues.some(issue => issue.code === 'profile-reference-unavailable')).toBe(false);
      }
      expect(loader.loadProfile).toHaveBeenCalledWith(extensionUrl, 'R4');
      expect(loader.loadReferencedProfile).not.toHaveBeenCalledWith(extensionUrl, owner, 'R4');
    });

    it('keeps an explicitly profiled extension bound to its declaring package', async () => {
      const { validator, loader } = fixture();
      const declared: StructureDefinition = { ...owner, snapshot: { element: [...owner.snapshot!.element,
        { id: 'Patient.extension:declared', path: 'Patient.extension', sliceName: 'declared',
          type: [{ code: 'Extension', profile: [extensionUrl] }] }] } };
      const issues = await validate(validator, declared, 'bad');
      expect(issues.some(issue => issue.code === 'profile-reference-unavailable')).toBe(true);
      expect(issues.some(issue => issue.ruleId === 'independent-value')).toBe(false);
      expect(loader.loadProfile).not.toHaveBeenCalled();
    });
  });
});

describe("extension-structure-rules", () => {
  describe('validateExtensionStructure', () => {
    it('counts primitive sidecar-only value[x] extensions as a value', () => {
      const issues = validateExtensionStructure(
        {
          url: 'http://hl7.org/fhir/StructureDefinition/codesystem-concept-comments',
          _valueString: {
            extension: [{
              url: 'http://hl7.org/fhir/StructureDefinition/translation',
              extension: [
                { url: 'lang', valueString: 'nl' },
                { url: 'content', valueString: 'Niet aanwezig' },
              ],
            }],
          },
        },
        'Extension',
        'CodeSystem.concept[0].extension[0]',
        'CodeSystem',
      );

      expect(issues.filter(issue => issue.code === 'profile-extension-no-value')).toHaveLength(0);
    });

    it('still reports extensions with neither value[x] nor nested extensions', () => {
      const issues = validateExtensionStructure(
        { url: 'http://example.org/StructureDefinition/empty' },
        'Extension',
        'Patient.extension[0]',
        'Patient',
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'profile-extension-no-value',
      }));
    });
  });

  describe('unresolvable extension policy', () => {
    it('accepts the definitions the reference validator builds in', () => {
      for (const url of [
        'http://hl7.org/fhir/StructureDefinition/instance-name',
        'http://hl7.org/fhir/StructureDefinition/instance-description',
        'http://hl7.org/fhir/StructureDefinition/elementdefinition-type-must-support',
        'http://hl7.org/fhir/build/StructureDefinition/binding-definition',
      ]) expect(shouldReportUnresolvableExtensionUrl(url)).toBe(false);
      expect(shouldReportUnresolvableExtensionUrl('http://hl7.org/fhir/StructureDefinition/instance-summary')).toBe(true);
    });
  });
});

describe("extension-value-slicing", () => {
  const url = 'https://example.test/StructureDefinition/evidence';
  function definition(constrained: boolean): StructureDefinition {
    return {
      resourceType: 'StructureDefinition', url, type: 'Extension', name: 'Evidence',
      status: 'active', kind: 'complex-type', abstract: false,
      snapshot: { element: [
        { id: 'Extension', path: 'Extension', min: 0, max: '*' },
        { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 1, max: '1', type: [{ code: 'CodeableConcept' }] },
        { id: 'Extension.value[x].coding', path: 'Extension.value[x].coding', min: 1, max: '*',
          slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'closed' } },
        ...['evidence', 'qualifier'].flatMap(slice => [
          { id: `Extension.value[x].coding:${slice}`, path: 'Extension.value[x].coding', sliceName: slice, min: 0, max: '1' },
          { id: `Extension.value[x].coding:${slice}.system`, path: 'Extension.value[x].coding.system', min: 0, max: '1',
            ...(constrained ? { fixedUri: `urn:${slice}` } : {}) },
        ]),
      ] },
    };
  }
  async function validate(constrained: boolean, coding: Record<string, string>[]) {
    const profile = definition(constrained);
    const patient: StructureDefinition = { ...profile, url: 'https://example.test/Patient', type: 'Patient',
      kind: 'resource', snapshot: { element: [{ id: 'Patient', path: 'Patient' }] } };
    const loader = { loadProfile: vi.fn(async (canonical: string) => canonical === url ? profile : null),
      loadReferencedProfile: vi.fn(async (canonical: string) => canonical === url ? profile : null) };
    const validator = new ExtensionValidator(loader as any,
      { validate: vi.fn().mockResolvedValue([]) } as any,
      { validateBinding: vi.fn().mockResolvedValue([]) } as any,
      { validate: vi.fn().mockReturnValue([]) } as any);
    const resource = { resourceType: 'Patient', extension: [{ url, valueCodeableConcept: { coding } }] };
    return validator.validateExtensions(resource, patient, {
      resource, profileSD: patient, strictMode: false, fhirVersion: 'R4', profileUrl: patient.url, getValueAtPath,
    });
  }

  describe('slicing inside an extension value', () => {
    it('reports malformed child discriminators on the concrete extension value', async () => {
      const issues = await validate(false, [{ code: '1A' }]);
      const errors = issues.filter(issue => ['profile-slice-validation-error', 'profile-slice-validation-incomplete'].includes(issue.code ?? ''));
      expect(errors).toHaveLength(2);
      expect(errors.every(issue => issue.severity === 'error' && issue.path === 'Patient.extension[0].valueCodeableConcept.coding[0]')).toBe(true);
      expect(errors.every(issue => issue.target?.path === issue.path)).toBe(true);
      expect(errors.map(issue => typeof issue.details === 'object' ? issue.details?.sliceName : undefined).sort()).toEqual(['evidence', 'qualifier']);
    });
    it('accepts a conformant value and rejects a coding outside a closed slice set', async () => {
      expect((await validate(true, [{ system: 'urn:evidence', code: '1A' }])).filter(issue => issue.severity === 'error')).toEqual([]);
      expect((await validate(true, [{ system: 'urn:other', code: '1A' }])).some(issue => issue.severity === 'error')).toBe(true);
    });
  });
});
