import type { ValidationIssue } from '@records-fhir/validation-types';
import { describe, expect, it, vi } from 'vitest';
import { withPackageCatalogPreparation } from '../../core/package-catalog-preparation';
import type { StructureDefinitionLoader } from '../../core/structure-definition-loader.js';
import type { ElementDefinition, StructureDefinition } from '../../core/structure-definition-types.js';
import { getValueAtPath } from '../../core/validation-utils.js';
import { logger } from '../../logger';
import { checkExtensionContextUsage, checkExtensionVersionRestriction, expectedCrossVersionPackage, extractExtensionContexts, isKnownCrossVersionExtensionUrl, isKnownCrossVersionModifierExtensionUrl, namesElement, resolveLogicalPaths, unsupportedCrossVersionRelease, validateExtensionContextUsage, type ExtensionUsageSite, type NormalizedExtensionContext } from '../extension-context-matching';
import { getExtensionGroupsByParent } from '../extension-group-resolver';
import { validateExtensionInstanceRules, type ExtensionDefinitionContext } from '../extension-profile-validation';
import { checkSliceScopedExtensionCardinality, getParentSliceAncestors, walkResourceExtensions } from '../extension-resource-walk';
import { validateUniversalExtensionRules, type ExtensionDefinition, type ExtensionValidationContext } from '../extension-universal-rules.js';
import { ExtensionUrlResolver, ExtensionValidationRuntime, ExtensionValidator, validateProfileScopedExtensionInstances } from '../extension-validator';

describe("extension-context-fhirpath", () => {
  const EXT_URL = 'http://hl7.org/fhir/test/StructureDefinition/ext-ctxt-defn';
  const INTERPRETER_REQUIRED = 'http://hl7.org/fhir/StructureDefinition/patient-interpreterRequired';
  const CADAVERIC_DONOR = 'http://hl7.org/fhir/StructureDefinition/patient-cadavericDonor';

  const DECLARED_CONTEXTS: NormalizedExtensionContext[] = [
    { type: 'element', expression: 'Patient' },
    { type: 'element', expression: 'Patient.name' },
    { type: 'extension', expression: INTERPRETER_REQUIRED },
    { type: 'fhirpath', expression: "Patient.address.where(use = 'home')" },
  ];

  const patientSd = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/Patient',
    name: 'Patient',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
  } as StructureDefinition;

  const LOGICAL_PATHS: Record<string, readonly string[]> = {
    'Patient.address': ['Patient.address', 'Address'],
    'Patient.active': ['Patient.active', 'boolean'],
    'Extension.valueBoolean': ['Extension.valueBoolean', 'Extension.value[x]', 'Extension.value.ofType(boolean)', 'boolean'],
  };

  async function runWalk(resource: Record<string, unknown>): Promise<ValidationIssue[]> {
    const issues: ValidationIssue[] = [];
    await walkResourceExtensions(
      resource,
      resource.resourceType as string,
      { resource, fhirVersion: 'R4', profileSD: patientSd },
      new Set(),
      new Set(),
      issues,
      {
        maxNestedExtensionDepth: 5,
        resolveExtensionUrl: async () => 'resolvable',
        getDeclaredContexts: async url => (url === EXT_URL ? DECLARED_CONTEXTS : null),
        resolveLogicalPaths: async site => LOGICAL_PATHS[site.elementPath] ?? null,
      },
    );
    return issues;
  }

  describe('extension context FHIRPath & value-child parentExtensionUrl', () => {
    it('allows Patient.address.where(use = \'home\') on home address and rejects work address, Patient._active, and Organization', async () => {
      const goodAddress = await runWalk({
        resourceType: 'Patient',
        id: 'good-address',
        address: [{ use: 'home', extension: [{ url: EXT_URL, valueBoolean: true }] }],
      });
      expect(goodAddress.filter(issue => issue.code === 'profile-extension-context-wrong')).toEqual([]);

      const badAddress = await runWalk({
        resourceType: 'Patient',
        id: 'bad-address',
        address: [{ use: 'work', extension: [{ url: EXT_URL, valueBoolean: true }] }],
      });
      expect(badAddress).toEqual([expect.objectContaining({
        code: 'profile-extension-context-wrong',
        severity: 'error',
        path: 'Patient.address[0].extension[0]',
      })]);

      const badActive = await runWalk({
        resourceType: 'Patient',
        id: 'bad-active',
        active: true,
        _active: { extension: [{ url: EXT_URL, valueBoolean: true }] },
      });
      expect(badActive).toEqual([expect.objectContaining({
        code: 'profile-extension-context-wrong',
        severity: 'error',
        path: 'Patient.active.extension[0]',
      })]);

      const badOrg = await runWalk({
        resourceType: 'Organization',
        id: 'bad-org',
        extension: [{ url: EXT_URL, valueBoolean: true }],
      });
      expect(badOrg).toEqual([expect.objectContaining({
        code: 'profile-extension-context-wrong',
        severity: 'error',
        path: 'Organization.extension[0]',
      })]);
    });

    it('propagates parentExtensionUrl onto Extension.value[x] primitive sidecars and enforces extension context rules', async () => {
      const goodNestedValue = await runWalk({
        resourceType: 'Patient',
        id: 'good-ext-value',
        extension: [{
          url: INTERPRETER_REQUIRED,
          valueBoolean: true,
          _valueBoolean: { extension: [{ url: EXT_URL, valueBoolean: true }] },
        }],
      });
      expect(goodNestedValue.filter(issue => issue.code === 'profile-extension-context-wrong')).toEqual([]);

      const badNestedValue = await runWalk({
        resourceType: 'Patient',
        id: 'bad-ext-value',
        extension: [{
          url: CADAVERIC_DONOR,
          valueBoolean: true,
          _valueBoolean: { extension: [{ url: EXT_URL, valueBoolean: true }] },
        }],
      });
      expect(badNestedValue).toEqual([expect.objectContaining({
        code: 'profile-extension-context-wrong',
        severity: 'error',
        path: 'Patient.extension[0].valueBoolean.extension[0]',
      })]);
    });

    it('keeps FHIRPath contexts with resolve() indeterminate', async () => {
      const resource = { resourceType: 'Patient', id: 'p1', active: true };
      const issues = await validateExtensionContextUsage({
        url: EXT_URL,
        path: 'Patient.extension[0]',
        site: { resourceType: 'Patient', elementPath: 'Patient', attachment: 'resource-root' },
        resourceType: 'Patient',
        fhirVersion: 'R4',
        parentElement: resource,
        resource,
        getDeclaredContexts: async () => [
          { type: 'fhirpath', expression: 'Patient.managingOrganization.resolve()' },
        ],
      });
      expect(issues).toEqual([]);
    });

    it('rejects element-only extension contexts used as a nested sub-extension when parent differs', async () => {
      const bodySiteUrl = 'http://hl7.org/fhir/StructureDefinition/bodySite';
      const patientAnimalUrl = 'http://hl7.org/fhir/StructureDefinition/patient-animal';
      const bodySiteContexts: NormalizedExtensionContext[] = [
        { type: 'element', expression: 'Condition.bodySite' },
        { type: 'element', expression: 'Observation.bodySite' },
      ];
      const nestedIssues: ValidationIssue[] = [];
      await walkResourceExtensions(
        {
          resourceType: 'Patient',
          id: 'nested-bad',
          extension: [{
            url: patientAnimalUrl,
            extension: [{ url: bodySiteUrl, valueReference: { display: 'nothing' } }],
          }],
        },
        'Patient',
        { resource: { resourceType: 'Patient', id: 'nested-bad' }, fhirVersion: 'R4', profileSD: patientSd },
        new Set(),
        new Set(),
        nestedIssues,
        {
          maxNestedExtensionDepth: 5,
          resolveExtensionUrl: async () => 'resolvable',
          getDeclaredContexts: async url => (url === bodySiteUrl ? bodySiteContexts : null),
        },
      );

      expect(nestedIssues).toContainEqual(expect.objectContaining({
        code: 'profile-extension-context-wrong',
        severity: 'error',
        path: 'Patient.extension[0].extension[0]',
      }));
    });
  });
});

describe("extension-context-matching", () => {
  const rootSite = (resourceType: string): ExtensionUsageSite => ({
    resourceType,
    elementPath: resourceType,
    attachment: 'resource-root',
  });

  const elementSite = (resourceType: string, elementPath: string): ExtensionUsageSite => ({
    resourceType,
    elementPath,
    attachment: 'element',
  });

  const element = (expression: string): NormalizedExtensionContext =>
    ({ type: 'element', expression });

  describe('extractExtensionContexts', () => {
    const baseSd = {
      resourceType: 'StructureDefinition',
      url: 'https://acme.test/StructureDefinition/x',
      name: 'X',
      status: 'active',
      kind: 'complex-type',
      abstract: false,
      type: 'Extension',
    } as StructureDefinition;

    it('reads the R4/R5 shape', () => {
      const contexts = extractExtensionContexts({
        ...baseSd,
        context: [{ type: 'element', expression: 'Patient' }],
      } as StructureDefinition);
      expect(contexts).toEqual([{ type: 'element', expression: 'Patient' }]);
    });

    it('reads the legacy DSTU3 shape', () => {
      const contexts = extractExtensionContexts({
        ...baseSd,
        contextType: 'resource',
        context: ['Patient', 'RelatedPerson'],
      } as StructureDefinition);
      expect(contexts).toEqual([
        { type: 'element', expression: 'Patient' },
        { type: 'element', expression: 'RelatedPerson' },
      ]);
    });

    it('returns null when no contexts are declared', () => {
      expect(extractExtensionContexts(baseSd)).toBeNull();
      expect(extractExtensionContexts({ ...baseSd, context: [] } as StructureDefinition)).toBeNull();
    });

    it('marks malformed entries as unknown instead of dropping them', () => {
      const contexts = extractExtensionContexts({
        ...baseSd,
        context: [{ type: 'element' }],
      } as StructureDefinition);
      expect(contexts).toEqual([{ type: 'unknown', expression: '' }]);
    });
  });

  describe('checkExtensionContextUsage — element contexts', () => {
    it('flags a resource root that no declared resource-type context covers', () => {
      const verdict = checkExtensionContextUsage(
        [element('CapabilityStatement'), element('CodeSystem'), element('Citation.citedArtifact')],
        rootSite('ArtifactAssessment'),
      );
      expect(verdict).toBe('violation');
    });

    it('allows a matching resource-type context', () => {
      expect(checkExtensionContextUsage([element('Patient')], rootSite('Patient'))).toBe('allowed');
    });

    it('allows Element and DomainResource wildcards', () => {
      expect(checkExtensionContextUsage([element('Element')], elementSite('Patient', 'Patient.name')))
        .toBe('allowed');
      expect(checkExtensionContextUsage([element('DomainResource')], rootSite('Observation')))
        .toBe('allowed');
    });

    it('rejects DomainResource for non-domain resource roots', () => {
      expect(checkExtensionContextUsage([element('DomainResource')], rootSite('Bundle')))
        .toBe('violation');
    });

    it('matches exact element paths but never claims a violation below the root', () => {
      expect(checkExtensionContextUsage(
        [element('Patient.name')],
        elementSite('Patient', 'Patient.name'),
      )).toBe('allowed');
      // contentReference re-entries rewrite the definition path (for example
      // Questionnaire.item.item), so a literal mismatch is not proof of misuse.
      expect(checkExtensionContextUsage(
        [element('Patient.address')],
        elementSite('Patient', 'Patient.name'),
      )).toBe('indeterminate');
      expect(checkExtensionContextUsage(
        [element('Questionnaire.item.answerOption')],
        elementSite('Questionnaire', 'Questionnaire.item.item.answerOption'),
      )).toBe('indeterminate');
    });

    it('matches choice elements through the [x] marker', () => {
      expect(checkExtensionContextUsage(
        [element('Observation.value[x]')],
        elementSite('Observation', 'Observation.valueQuantity'),
      )).toBe('allowed');
    });

    it('stays indeterminate when a choice stem lacks the [x] marker', () => {
      expect(checkExtensionContextUsage(
        [element('Observation.value')],
        elementSite('Observation', 'Observation.valueQuantity'),
      )).toBe('indeterminate');
    });

    it('stays indeterminate for possible datatype contexts at non-root sites', () => {
      // HumanName may be the element's datatype; v1 has no type resolution.
      expect(checkExtensionContextUsage(
        [element('HumanName')],
        elementSite('Patient', 'Patient.name'),
      )).toBe('indeterminate');
      expect(checkExtensionContextUsage(
        [element('Timing.repeat')],
        elementSite('MedicationRequest', 'MedicationRequest.dosageInstruction.timing.repeat'),
      )).toBe('indeterminate');
    });

    it('decides element contexts below the root once the element\'s logical paths are known', () => {
      const documentSite: ExtensionUsageSite = {
        ...elementSite('PlanDefinition', 'PlanDefinition.action.documentation.document'),
        logicalPaths: ['Attachment', 'Element', 'PlanDefinition.action.documentation.document', 'RelatedArtifact.document'],
      };
      const nestedActionSite: ExtensionUsageSite = {
        ...elementSite('PlanDefinition', 'PlanDefinition.action.action'),
        logicalPaths: ['BackboneElement', 'Element', 'PlanDefinition.action', 'PlanDefinition.action.action'],
      };

      expect(checkExtensionContextUsage([element('PlanDefinition.action')], documentSite)).toBe('violation');
      expect(checkExtensionContextUsage([element('Attachment')], documentSite)).toBe('allowed');
      expect(checkExtensionContextUsage([element('RelatedArtifact.document')], documentSite)).toBe('allowed');
      expect(checkExtensionContextUsage([element('PlanDefinition.action')], nestedActionSite)).toBe('allowed');
      // FHIRPath contexts may name a choice without [x]; they keep the literal comparison.
      expect(checkExtensionContextUsage([{ type: 'fhirpath', expression: 'PlanDefinition.action' }], documentSite))
        .toBe('indeterminate');
    });

    it('stays indeterminate for abstract canonical bases and logical models', () => {
      expect(checkExtensionContextUsage([element('CanonicalResource')], rootSite('ValueSet')))
        .toBe('indeterminate');
      expect(checkExtensionContextUsage(
        [element('http://hl7.org/fhir/StructureDefinition/Definition')],
        rootSite('PlanDefinition'),
      )).toBe('indeterminate');
    });
  });

  describe('checkExtensionContextUsage — fhirpath and extension contexts', () => {
    it('evaluates plain-path fhirpath contexts', () => {
      expect(checkExtensionContextUsage(
        [{ type: 'fhirpath', expression: 'Patient.name | Patient.address' }],
        elementSite('Patient', 'Patient.address'),
      )).toBe('allowed');
      expect(checkExtensionContextUsage(
        [{ type: 'fhirpath', expression: 'Patient.name' }],
        elementSite('Patient', 'Patient.telecom'),
      )).toBe('indeterminate');
    });

    it('skips fhirpath contexts with functions or filters', () => {
      expect(checkExtensionContextUsage(
        [{ type: 'fhirpath', expression: "Patient.address.where(use = 'home')" }],
        elementSite('Patient', 'Patient.telecom'),
      )).toBe('indeterminate');
    });

    it('matches extension contexts against the wrapping extension url', () => {
      const contexts: NormalizedExtensionContext[] = [
        { type: 'extension', expression: 'https://acme.test/StructureDefinition/parent' },
      ];
      expect(checkExtensionContextUsage(contexts, {
        resourceType: 'Patient',
        elementPath: 'Patient.extension',
        attachment: 'nested-extension',
        parentExtensionUrl: 'https://acme.test/StructureDefinition/parent',
      })).toBe('allowed');
      expect(checkExtensionContextUsage(contexts, rootSite('Patient'))).toBe('violation');
    });

    it('stays indeterminate for element contexts at nested-extension sites', () => {
      expect(checkExtensionContextUsage(
        [element('Condition.bodySite')],
        {
          resourceType: 'Patient',
          elementPath: 'Patient.extension',
          attachment: 'nested-extension',
          parentExtensionUrl: 'https://acme.test/StructureDefinition/parent',
        },
      )).toBe('indeterminate');
    });

    it('treats unknown-shaped contexts as indeterminate', () => {
      expect(checkExtensionContextUsage(
        [element('CodeSystem'), { type: 'unknown', expression: '' }],
        rootSite('Patient'),
      )).toBe('indeterminate');
    });

    it('filters context entries and checks root-level version-specific-use ranges', () => {
      const versionSpecificExt = {
        url: 'http://hl7.org/fhir/StructureDefinition/version-specific-use',
        extension: [
          { url: 'startFhirVersion', valueCode: '4.0' },
          { url: 'endFhirVersion', valueCode: '4.3' },
        ],
      };
      const baseDef = {
        resourceType: 'StructureDefinition',
        url: 'https://acme.test/StructureDefinition/version-range',
      };
      const rootRestrictedSd = {
        ...baseDef,
        extension: [versionSpecificExt],
        context: [{ type: 'element', expression: 'Patient' }],
      } as unknown as StructureDefinition;

      expect(checkExtensionVersionRestriction(rootRestrictedSd, 'R4')).toBeNull();
      expect(checkExtensionVersionRestriction(rootRestrictedSd, 'R4B')).toBeNull();
      expect(checkExtensionVersionRestriction(rootRestrictedSd, 'R5')).toEqual({
        kind: 'too-late',
        bound: 'R4B (v4.3)',
        current: 'R5 (v5.0.0)',
      });

      const contextRestrictedSd = {
        ...baseDef,
        context: [
          { type: 'element', expression: 'Patient', extension: [versionSpecificExt] },
          { type: 'element', expression: 'CodeSystem.property' },
        ],
      } as unknown as StructureDefinition;

      expect(extractExtensionContexts(contextRestrictedSd, 'R4')).toEqual([
        { type: 'element', expression: 'Patient' },
        { type: 'element', expression: 'CodeSystem.property' },
      ]);
      expect(extractExtensionContexts(contextRestrictedSd, 'R5')).toEqual([
        { type: 'element', expression: 'CodeSystem.property' },
      ]);
    });
  });
});

describe("extension-context-usage", () => {
  const site = {
    resourceType: 'ArtifactAssessment',
    elementPath: 'ArtifactAssessment',
    attachment: 'resource-root' as const,
  };

  function runCheck(
    contexts: NormalizedExtensionContext[] | null,
    url = 'http://hl7.org/fhir/StructureDefinition/artifact-author',
  ) {
    return validateExtensionContextUsage({
      url,
      path: 'ArtifactAssessment.extension[0]',
      site,
      resourceType: 'ArtifactAssessment',
      fhirVersion: 'R5',
      getDeclaredContexts: async () => contexts,
    });
  }

  describe('validateExtensionContextUsage', () => {
    it('emits an error when no declared context covers the usage site', async () => {
      const issues = await runCheck([
        { type: 'element', expression: 'CapabilityStatement' },
        { type: 'element', expression: 'CodeSystem' },
      ]);
      expect(issues).toEqual([expect.objectContaining({
        code: 'profile-extension-context-wrong',
        severity: 'error',
        aspect: 'profile',
        path: 'ArtifactAssessment.extension[0]',
      })]);
      expect(issues[0].message).toContain('artifact-author');
      expect(issues[0].message).toContain('e:CapabilityStatement');
    });

    it('stays silent when a context matches or cannot be evaluated', async () => {
      expect(await runCheck([{ type: 'element', expression: 'ArtifactAssessment' }])).toEqual([]);
      expect(await runCheck([
        { type: 'element', expression: 'CodeSystem' },
        { type: 'fhirpath', expression: 'ArtifactAssessment.content.where(type.exists())' },
      ])).toEqual([]);
    });

    it('stays silent for unresolvable extensions and context-free definitions', async () => {
      expect(await runCheck(null)).toEqual([]);
      expect(await runCheck([])).toEqual([]);
    });

    it('does not resolve relative or versioned urls', async () => {
      const getDeclaredContexts = vi.fn(async () => null);
      await validateExtensionContextUsage({
        url: 'period',
        path: 'Patient.extension[0].extension[1]',
        site,
        resourceType: 'Patient',
        fhirVersion: 'R4',
        getDeclaredContexts,
      });
      await validateExtensionContextUsage({
        url: 'http://hl7.org/fhir/StructureDefinition/artifact-author|5.3.0',
        path: 'Patient.extension[0]',
        site,
        resourceType: 'Patient',
        fhirVersion: 'R4',
        getDeclaredContexts,
      });
      expect(getDeclaredContexts).not.toHaveBeenCalled();
    });

    it('derives an undefined cross-version extension\'s context from its url, and only warns', async () => {
      const url = 'http://hl7.org/fhir/4.0/StructureDefinition/extension-AuditEvent.agent.network.type';
      const check = (elementPath: string) => validateExtensionContextUsage({
        url,
        path: `${elementPath}.extension[0]`,
        site: { resourceType: 'AuditEvent', elementPath, attachment: 'element' },
        resourceType: 'AuditEvent',
        fhirVersion: 'R5',
        getDeclaredContexts: async () => null,
        resolveLogicalPaths: async usage => [usage.elementPath],
      });

      expect(await check('AuditEvent.agent')).toEqual([expect.objectContaining({
        code: 'profile-extension-context-wrong',
        severity: 'warning',
        message: expect.stringContaining('allowed for this version = e:AuditEvent.agent.network'),
      })]);
      expect(await check('AuditEvent.agent.network')).toEqual([]);
    });

    it('reports root-level version-specific-use restriction violations', async () => {
      const issues = await validateExtensionContextUsage({
        url: 'http://hl7.org/fhir/test/StructureDefinition/version-range',
        path: 'Patient.extension[0]',
        site: { resourceType: 'Patient', elementPath: 'Patient', attachment: 'resource-root' },
        resourceType: 'Patient',
        fhirVersion: 'R5',
        getDeclaredContexts: async () => [{ type: 'element', expression: 'Patient' }],
        getVersionRestriction: async () => ({
          kind: 'too-late',
          bound: 'R4B (v4.3)',
          current: 'R5 (v5.0.0)',
        }),
      });

      expect(issues).toEqual([expect.objectContaining({
        code: 'business-rule-violation',
        severity: 'error',
        message: expect.stringContaining('latest version it can be used with is R4B (v4.3), but this context of use is version R5 (v5.0.0)'),
      })]);
    });
  });
});

describe("extension-differential-validation", () => {
  const url = 'https://example.test/StructureDefinition/episode';
  const baseUrl = 'https://example.test/StructureDefinition/base-episode';
  const base: StructureDefinition = {
    resourceType: 'StructureDefinition', url: baseUrl, type: 'Extension', name: 'BaseEpisode',
    status: 'active', kind: 'complex-type', abstract: false,
    snapshot: { element: [
      { id: 'Extension', path: 'Extension' },
      { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 1, max: '1', type: [{ code: 'code' }] },
    ] },
  };

  async function validate(inherited: boolean, value: Record<string, unknown>, fhirVersion: 'R4' | 'R5' | 'R6') {
    const profile: StructureDefinition = { ...base, url, snapshot: undefined,
      baseDefinition: baseUrl, differential: { element: inherited
        ? [{ id: 'Extension', path: 'Extension' }]
        : [{ id: 'Extension.value[x]', path: 'Extension.value[x]', min: 1, max: '1', type: [{ code: 'code' }] }],
      } };
    const patient: StructureDefinition = { ...base, url: 'https://example.test/Patient', type: 'Patient',
      kind: 'resource', snapshot: { element: [{ id: 'Patient', path: 'Patient' }] } };
    const loader = { loadProfile: vi.fn(async (canonical: string) => canonical === url ? profile : null),
      loadReferencedProfile: vi.fn(async (canonical: string) => canonical === baseUrl ? base : canonical === url ? profile : null) };
    const validator = new ExtensionValidator(loader as any,
      { validate: vi.fn().mockResolvedValue([]) } as any,
      { validateBinding: vi.fn().mockResolvedValue([]) } as any,
      { validate: vi.fn().mockReturnValue([]) } as any);
    const resource = { resourceType: 'Patient', extension: [{ url, ...value }] };
    const issues = await validator.validateExtensions(resource, patient, {
      resource, profileSD: patient, strictMode: false, fhirVersion, profileUrl: patient.url, getValueAtPath,
    });
    return { issues, loader, profile };
  }

  describe('extension definitions supplied as differentials', () => {
    it('rejects a concrete value type excluded by the differential', async () => {
      const { issues, profile } = await validate(false, { valueCodeableConcept: { coding: [{ code: 'new' }] } }, 'R4');
      expect(issues).toEqual(expect.arrayContaining([expect.objectContaining({
        code: 'profile-extension-wrong-value-type', severity: 'error', path: 'Patient.extension[0]',
      })]));
      expect(profile.snapshot).toBeUndefined();
    });
    it.each(['R4', 'R5', 'R6'] as const)('validates inherited value types with the %s base definition', async fhirVersion => {
      const { issues, loader } = await validate(true, { valueString: 'new' }, fhirVersion);
      expect(issues.some(issue => issue.code === 'profile-extension-wrong-value-type')).toBe(true);
      expect(loader.loadReferencedProfile).toHaveBeenCalledWith(baseUrl, expect.objectContaining({ url }), fhirVersion);
    });
    it('accepts an allowed concrete value and checks an inherited required value', async () => {
      expect((await validate(true, { valueCode: 'new' }, 'R4')).issues.filter(issue => issue.severity === 'error')).toEqual([]);
      expect((await validate(true, {}, 'R4')).issues.some(issue => issue.code === 'profile-extension-missing-value')).toBe(true);
    });

    it('reuses cached snapshots across warm validations with zero regenerations and invalidates when base changes', async () => {
      const complexUrl = 'https://example.test/StructureDefinition/complex-diff-ext';
      let baseTypeCode = 'string';
      let scope = {};
      const makeBase = (): StructureDefinition => ({
        ...base,
        snapshot: {
          element: [
            { id: 'Extension', path: 'Extension', min: 0, max: '*' },
            { id: 'Extension.extension', path: 'Extension.extension', min: 0, max: '*', slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' } },
            { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 0, max: '1', type: [{ code: 'string' }, { code: 'code' }] },
          ],
        },
      });
      const complexProfile: StructureDefinition = {
        ...base,
        url: complexUrl,
        snapshot: undefined,
        baseDefinition: baseUrl,
        differential: {
          element: [
            { id: 'Extension.extension:part', path: 'Extension.extension', sliceName: 'part', min: 0, max: '1', type: [{ code: 'Extension' }] },
            { id: 'Extension.extension:part.url', path: 'Extension.extension.url', min: 1, max: '1', fixedUri: 'part' },
            { id: 'Extension.extension:part.value[x]', path: 'Extension.extension.value[x]', min: 1, max: '1', type: [{ code: 'string' }] },
            { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 0, max: '0' },
          ],
        },
      };
      const leafProfile = (): StructureDefinition => ({
        ...base,
        url,
        snapshot: undefined,
        baseDefinition: baseUrl,
        differential: {
          element: [{ id: 'Extension.value[x]', path: 'Extension.value[x]', min: 1, max: '1', type: [{ code: baseTypeCode }] }],
        },
      });
      const patient: StructureDefinition = {
        ...base,
        url: 'https://example.test/Patient',
        type: 'Patient',
        kind: 'resource',
        snapshot: { element: [{ id: 'Patient', path: 'Patient' }] },
      };
      const loader = {
        getDependencyCaptureScope: () => scope,
        loadProfile: vi.fn(async (canonical: string) =>
          canonical === url ? leafProfile() : canonical === complexUrl ? complexProfile : null),
        loadReferencedProfile: vi.fn(async (canonical: string) =>
          canonical === baseUrl ? makeBase() : canonical === url ? leafProfile() : canonical === complexUrl ? complexProfile : null),
      };
      const validator = new ExtensionValidator(
        loader as never,
        { validate: vi.fn().mockResolvedValue([]) } as never,
        { validateBinding: vi.fn().mockResolvedValue([]) } as never,
        { validate: vi.fn().mockReturnValue([]) } as never,
      );
      const resource = {
        resourceType: 'Patient',
        extension: [
          { url, valueString: 'ok' },
          { url: complexUrl, extension: [{ url: 'part', valueString: 'sub' }] },
        ],
      };

      const infoSpy = vi.spyOn(logger, 'info');
      try {
        const generatingCount = () => infoSpy.mock.calls.filter(([msg]) => msg === '[SnapshotGenerator] Generating snapshot').length;
        for (let run = 0; run < 3; run++) {
          const issues = await withPackageCatalogPreparation(() => validator.validateExtensions(resource, patient, {
            resource, profileSD: patient, strictMode: false, fhirVersion: 'R4', profileUrl: patient.url, getValueAtPath,
          }));
          expect(issues.filter(issue => issue.severity === 'error')).toEqual([]);
        }
        // 1 for leafProfile + 1 for complexProfile on cold run, 0 warm regenerations across runs 2 and 3.
        expect(generatingCount()).toBe(2);

        // Changing the differential definition or capture scope regenerates cleanly.
        baseTypeCode = 'code';
        scope = {};
        const updatedIssues = await withPackageCatalogPreparation(() => validator.validateExtensions(resource, patient, {
          resource, profileSD: patient, strictMode: false, fhirVersion: 'R4', profileUrl: patient.url, getValueAtPath,
        }));
        expect(updatedIssues.some(issue => issue.code === 'profile-extension-wrong-value-type')).toBe(true);
        expect(generatingCount()).toBe(4);
      } finally {
        infoSpy.mockRestore();
      }
    });
  });
});

describe("extension-embedded-resource-owner", () => {
  const childUrl = 'https://acme.test/fhir/StructureDefinition/child';
  const extensionUrl = 'https://acme.test/fhir/StructureDefinition/owned-extension';
  const unknownUrl = 'https://acme.test/fhir/StructureDefinition/unknown-extension';

  function profile(type: string, url: string, elements: ElementDefinition[] = []): StructureDefinition {
    return { resourceType: 'StructureDefinition', url, name: type, status: 'active', kind: 'resource',
      abstract: false, type, version: '1.0.0', fhirVersion: '4.0.1',
      snapshot: { element: [{ id: type, path: type }, ...elements] } };
  }

  function declaration(type: string, key: 'extension' | 'modifierExtension', url = extensionUrl): ElementDefinition {
    return { id: `${type}.${key}:owned`, path: `${type}.${key}`, sliceName: 'owned',
      min: 0, max: '*', isModifier: key === 'modifierExtension', type: [{ code: 'Extension', profile: [url] }] };
  }

  function bundleProfile(rootDeclarations: ElementDefinition[] = [], slotType = 'Resource'): StructureDefinition {
    return profile('Bundle', 'https://acme.test/fhir/StructureDefinition/bundle', [
      { id: 'Bundle.entry', path: 'Bundle.entry', type: [{ code: 'BackboneElement' }] },
      { id: 'Bundle.entry.resource', path: 'Bundle.entry.resource', type: [{ code: slotType }] },
      ...rootDeclarations,
    ]);
  }

  function context(resource: unknown, sd: StructureDefinition): ExtensionValidationContext {
    return { resource, profileSD: sd, strictMode: false, fhirVersion: 'R4', profileUrl: sd.url, getValueAtPath };
  }

  function harness(definitions: Map<string, StructureDefinition | null> = new Map()) {
    const loadProfile = vi.fn(async (url: string, _family: string) => definitions.get(url) ?? null);
    const loadReferencedProfile = vi.fn(async (url: string, _source: unknown, _family: string) => definitions.get(url) ?? null);
    const execute = vi.fn(async (_options: unknown) => []);
    const validator = new ExtensionValidator(
      { loadProfile, loadReferencedProfile } as any,
      { validate: vi.fn(async () => []) } as any,
      { validate: vi.fn(async () => []), validateBinding: vi.fn(async () => []) } as any,
      { validate: vi.fn(() => []) } as any,
      { execute } as any,
    );
    async function validate(child: Record<string, unknown>, sd = bundleProfile()) {
      const resource = { resourceType: 'Bundle', entry: [{ resource: child }] };
      return { issues: await validator.validateExtensions(resource, sd, context(resource, sd)), resource };
    }
    return { validate, loadProfile, loadReferencedProfile, execute };
  }

  function unknownErrors(issues: ValidationIssue[]) {
    return issues.filter(issue => issue.code === 'profile-extension-not-found');
  }

  function unavailable(issues: ValidationIssue[]) {
    return issues.filter(issue => issue.code === 'profile-reference-unavailable');
  }

  describe('embedded resource extension ownership', () => {

    it.each(['declared-owner', 'missing-slot', 'cyclic'] as const)('does not demand extension authority for an extension-free %s child', async mode => {
      const h = harness();
      const sd = bundleProfile();
      if (mode === 'missing-slot') sd.snapshot!.element = sd.snapshot!.element.filter(element => element.path !== 'Bundle.entry.resource');
      const child: Record<string, unknown> = { resourceType: 'Patient', meta: { profile: [childUrl] },
        name: [{ given: ['sample'] }], extension: [], modifierExtension: [] };
      if (mode === 'cyclic') child.self = child;
      const { issues } = await h.validate(child, sd);
      expect(issues).toEqual([]);
      expect(h.loadProfile).not.toHaveBeenCalled();
      expect(h.loadReferencedProfile).not.toHaveBeenCalled();
    });

    it.each(['extension', 'modifierExtension'] as const)('uses the child declaration for %s without requiring its external definition', async key => {
      const sd = profile('Patient', childUrl, [declaration('Patient', key)]);
      const h = harness(new Map([[childUrl, sd]]));
      const { issues } = await h.validate({ resourceType: 'Patient', meta: { profile: [childUrl] },
        [key]: [{ url: extensionUrl, valueString: 'owned' }] });
      expect(unknownErrors(issues)).toEqual([]);
      expect(unavailable(issues)).toEqual([]);
      expect(h.loadProfile).toHaveBeenCalledWith(childUrl, 'R4');
      expect(h.loadReferencedProfile.mock.calls.every(([, source]) => source === sd)).toBe(true);
    });

    it.each(['extension', 'modifierExtension'] as const)('does not borrow a Bundle-known URL for an unclaimed child %s', async key => {
      const h = harness();
      const { issues } = await h.validate({ resourceType: 'Patient', [key]: [{ url: extensionUrl, valueString: 'unknown' }] },
        bundleProfile([declaration('Bundle', key)]));
      expect(unknownErrors(issues)).toEqual([expect.objectContaining({ severity: 'error',
        path: `Bundle.entry[0].resource.${key}[0]`, resourceType: 'Patient' })]);
      expect(unavailable(issues)).toEqual([]);
      expect(h.loadReferencedProfile.mock.calls.every(([, source]) => source === undefined || (source as StructureDefinition).type === 'Patient')).toBe(true);
    });

    it.each(['extension', 'modifierExtension'] as const)('still rejects a truly unknown child %s under its available own profile', async key => {
      const sd = profile('Patient', childUrl);
      const h = harness(new Map([[childUrl, sd]]));
      const { issues } = await h.validate({ resourceType: 'Patient', meta: { profile: [childUrl] },
        [key]: [{ url: unknownUrl, valueString: 'unknown' }] });
      expect(unknownErrors(issues)).toEqual([expect.objectContaining({ severity: 'error', resourceType: 'Patient' })]);
      expect(unavailable(issues)).toEqual([]);
    });

    it.each([
      ['missing', null],
      ['foreign canonical', profile('Patient', `${childUrl}-foreign`, [declaration('Patient', 'modifierExtension')])],
      ['wrong version', { ...profile('Patient', childUrl), version: '2.0.0' }],
      ['foreign family', { ...profile('Patient', childUrl), fhirVersion: '5.0.0' }],
      ['wrong resource type', profile('Observation', childUrl)],
      ['datatype kind', { ...profile('Patient', childUrl), kind: 'complex-type' }],
      ['abstract profile', { ...profile('Patient', childUrl), abstract: true }],
    ])('preserves unknown authority for a %s child profile and still checks URL shape', async (_reason, definition) => {
      const canonical = `${childUrl}|1.0.0`;
      const h = harness(new Map([[canonical, definition as StructureDefinition | null]]));
      const { issues } = await h.validate({ resourceType: 'Patient', meta: { profile: [canonical] },
        modifierExtension: [{ url: extensionUrl, valueString: 'unknown' }, { valueString: 'missing-url' }] },
      bundleProfile([declaration('Bundle', 'modifierExtension')]));
      expect(unknownErrors(issues)).toEqual([]);
      expect(unavailable(issues)).toEqual([expect.objectContaining({ path: 'Bundle.entry[0].resource.meta.profile',
        details: expect.objectContaining({ validationComplete: false }) })]);
      expect(issues).toContainEqual(expect.objectContaining({ code: 'profile-extension-url-missing', severity: 'error',
        path: 'Bundle.entry[0].resource.modifierExtension[1]', resourceType: 'Patient' }));
      expect(h.loadReferencedProfile).not.toHaveBeenCalled();
    });

    it('preserves a failed child profile load as incomplete authority', async () => {
      const h = harness();
      h.loadProfile.mockRejectedValue(new Error('offline'));
      const { issues } = await h.validate({ resourceType: 'Patient', meta: { profile: [childUrl] },
        modifierExtension: [{ url: unknownUrl, valueString: 'unknown' }] });
      expect(unknownErrors(issues)).toEqual([]);
      expect(unavailable(issues)[0]?.details).toMatchObject({ validationComplete: false });
    });

    it('retains declarations from all verified child profiles and unavailable sibling evidence', async () => {
      const otherUrl = `${childUrl}-other`;
      const sd = profile('Patient', otherUrl, [declaration('Patient', 'extension')]);
      const h = harness(new Map([[otherUrl, sd]]));
      const { issues } = await h.validate({ resourceType: 'Patient', meta: { profile: [childUrl, otherUrl] },
        extension: [{ url: extensionUrl, valueString: 'owned' }] });
      expect(unknownErrors(issues)).toEqual([]);
      expect(unavailable(issues)).toHaveLength(1);
    });

    it('uses the original root and child focus for a globally resolved unclaimed extension', async () => {
      const sd = { ...profile('Extension', extensionUrl), kind: 'complex-type' };
      const h = harness(new Map([[extensionUrl, sd]]));
      const child = { resourceType: 'Patient', extension: [{ url: extensionUrl, valueString: 'resolved' }] };
      const { issues, resource } = await h.validate(child);
      expect(unknownErrors(issues)).toEqual([]);
      expect(h.execute).toHaveBeenCalledWith(expect.objectContaining({ rootResource: resource, focusResource: child,
        resourceType: 'Extension', structureDef: sd, fhirVersion: 'R4' }));
      expect(h.loadProfile).toHaveBeenCalledWith(extensionUrl, 'R4');
      expect(h.loadReferencedProfile).not.toHaveBeenCalled();
    });

    it.each(['Patient', 'Bundle'])('checks the global %s context for an independent extension across child profiles', async expression => {
      const otherUrl = `${childUrl}-other`;
      const first = profile('Patient', childUrl);
      const second = profile('Patient', otherUrl);
      const selected = { ...profile('Extension', extensionUrl), kind: 'complex-type',
        context: [{ type: 'element', expression }] };
      const conflicting = { ...selected, version: '2.0.0', context: [{ type: 'element', expression: 'Bundle' }] };
      const h = harness(new Map([[childUrl, first], [otherUrl, second], [extensionUrl, selected]]));
      h.loadReferencedProfile.mockImplementation(async (_url, source) => source === first ? selected : conflicting);
      const { issues } = await h.validate({ resourceType: 'Patient', meta: { profile: [childUrl, otherUrl] },
        extension: [{ url: extensionUrl, valueString: 'resolved' }] });
      expect(issues.some(issue => issue.code === 'profile-extension-context-wrong')).toBe(expression === 'Bundle');
      expect(h.loadProfile).toHaveBeenCalledWith(extensionUrl, 'R4');
      expect(h.loadReferencedProfile).not.toHaveBeenCalled();
      expect(h.execute).toHaveBeenCalledWith(expect.objectContaining({ structureDef: selected }));
    });

    it('does not start resource ownership at ExampleScenario.instance.resourceType', async () => {
      const h = harness();
      const sd = profile('ExampleScenario', 'https://acme.test/fhir/StructureDefinition/scenario', [
        { id: 'ExampleScenario.instance', path: 'ExampleScenario.instance', type: [{ code: 'BackboneElement' }] },
        declaration('ExampleScenario', 'extension'),
      ]);
      const resource = { resourceType: 'ExampleScenario', instance: [{ resourceType: 'Patient',
        meta: { profile: [childUrl] }, extension: [{ url: extensionUrl, valueString: 'scenario' }] }] };
      const validator = new ExtensionValidator({ loadProfile: h.loadProfile, loadReferencedProfile: h.loadReferencedProfile } as any,
        {} as any, {} as any, {} as any);
      const issues = await validator.validateExtensions(resource, sd, context(resource, sd));
      expect(unknownErrors(issues)).toEqual([]);
      expect(unavailable(issues)).toEqual([]);
      expect(h.loadProfile).not.toHaveBeenCalledWith(childUrl, 'R4');
      expect(h.loadReferencedProfile.mock.calls.every(([, source]) => source === sd)).toBe(true);
    });

    it.each(['missing', 'mixed', 'fallback'] as const)('retains U for %s slot authority without borrowing owner callbacks', async mode => {
      const sd = bundleProfile();
      if (mode === 'missing') sd.snapshot!.element = sd.snapshot!.element.filter(element => element.path !== 'Bundle.entry.resource');
      if (mode === 'mixed') sd.snapshot!.element[2].type!.push({ code: 'BackboneElement' });
      const child = { resourceType: 'Patient', modifierExtension: [
        { url: extensionUrl, valueString: 'root-known' }, { valueString: 'missing-url' },
      ] };
      const resource = { resourceType: 'Bundle', entry: [{ resource: child }] };
      const resolveExtensionUrl = vi.fn(async () => 'resolvable' as const);
      const getDeclaredContexts = vi.fn(async () => [{ type: 'element' as const, expression: 'Bundle' }]);
      const validateAgainstDefinition = vi.fn(async () => []);
      const resolveResourceScope = vi.fn();
      const issues: ValidationIssue[] = [];
      await walkResourceExtensions(resource, 'Bundle', context(resource, sd), new Set([extensionUrl]), new Set(), issues, {
        maxNestedExtensionDepth: 5, resolveExtensionUrl, getDeclaredContexts, validateAgainstDefinition,
        ...(mode !== 'fallback' ? { resolveResourceScope } : {}),
      });
      expect(unavailable(issues)).toEqual([expect.objectContaining({ path: 'Bundle.entry[0].resource',
        details: expect.objectContaining({ validationComplete: false }) })]);
      expect(unknownErrors(issues)).toEqual([]);
      expect(issues).toContainEqual(expect.objectContaining({ code: 'profile-extension-url-missing', resourceType: 'Patient' }));
      expect(resolveExtensionUrl).not.toHaveBeenCalled();
      expect(getDeclaredContexts).not.toHaveBeenCalled();
      expect(validateAgainstDefinition).not.toHaveBeenCalled();
      expect(resolveResourceScope).not.toHaveBeenCalled();
    });
  });
});

describe("extension-group-resolver", () => {
  describe('getExtensionGroupsByParent', () => {
    it('uses complex repeating parent extensions instead of primitive sidecars', () => {
      const resource = {
        resourceType: 'Specimen',
        processing: [
          {
            extension: [
              { url: 'http://example.org/fhir/StructureDefinition/processing-ext' },
            ],
          },
        ],
      };

      const groups = getExtensionGroupsByParent(
        resource,
        'Specimen.processing.extension',
        getValueAtPath,
      );

      expect(groups).toEqual([
        [{ url: 'http://example.org/fhir/StructureDefinition/processing-ext' }],
      ]);
    });

    it('still resolves primitive array sidecar extensions', () => {
      const resource = {
        resourceType: 'Patient',
        name: [
          {
            given: ['Ada'],
            _given: [
              {
                extension: [
                  { url: 'http://example.org/fhir/StructureDefinition/given-ext' },
                ],
              },
            ],
          },
        ],
      };

      const groups = getExtensionGroupsByParent(
        resource,
        'Patient.name.given.extension',
        getValueAtPath,
      );

      expect(groups).toEqual([
        [{ url: 'http://example.org/fhir/StructureDefinition/given-ext' }],
      ]);
    });

    it('resolves extension-only primitive sidecars without a primitive value', () => {
      const extension = {
        url: 'http://example.org/fhir/StructureDefinition/birth-date-ext',
      };
      const resource = {
        resourceType: 'Patient',
        _birthDate: { extension: [extension] },
      };

      expect(getExtensionGroupsByParent(
        resource,
        'Patient.birthDate.extension',
        getValueAtPath,
      )).toEqual([[extension]]);
    });

    it('keeps primitive choice extensions grouped by repeated parent', () => {
      const firstExtension = {
        url: 'http://example.org/fhir/StructureDefinition/first',
      };
      const secondExtension = {
        url: 'http://example.org/fhir/StructureDefinition/second',
      };
      const resource = {
        resourceType: 'Observation',
        component: [
          {
            valueSet: 'must-not-be-treated-as-value-choice',
            valueString: 'first',
            _valueString: { extension: [firstExtension] },
          },
          {
            _valueString: { extension: [secondExtension] },
          },
        ],
      };

      expect(getExtensionGroupsByParent(
        resource,
        'Observation.component.value[x].extension',
        getValueAtPath,
      )).toEqual([
        [firstExtension],
        [secondExtension],
      ]);
    });

    it('contains failures from a caller-provided path reader', () => {
      expect(getExtensionGroupsByParent(
        { resourceType: 'Patient' },
        'Patient.extension',
        () => {
          throw new Error('malformed path');
        },
      )).toEqual([]);
    });
  });
});

describe("extension-instance-rule-validation", () => {
  const URL = 'http://example.org/StructureDefinition/test-extension';
  const PATH = `Patient.extension[url='${URL}']`;

  function createContext(strictMode: boolean): ExtensionValidationContext {
    const resource = { resourceType: 'Patient' };
    return {
      resource,
      profileSD: {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/test-patient',
        type: 'Patient',
      },
      strictMode,
      fhirVersion: 'R4',
      profileUrl: 'http://example.org/StructureDefinition/test-patient',
      getValueAtPath: () => undefined,
    };
  }

  async function validate(
    extension: Record<string, unknown>,
    definition: ExtensionDefinition | undefined,
    options: {
      extensionType?: 'extension' | 'modifierExtension';
      skipUniversalChecks?: boolean;
      strictMode?: boolean;
    } = {},
  ) {
    return validateExtensionInstanceRules({} as never, {
      context: createContext(options.strictMode ?? false),
      definition,
      extension,
      extensionPath: PATH,
      extensionType: options.extensionType ?? 'extension',
      skipUniversalChecks: options.skipUniversalChecks ?? false,
      url: URL,
    });
  }

  describe('extension instance rule validation', () => {
    it('keeps strict-profile diagnostics before universal structure diagnostics', async () => {
      const issues = await validate({ url: URL }, undefined, { strictMode: true });

      expect(issues.map(issue => issue.code)).toEqual([
        'profile-extension-not-in-profile',
        'profile-extension-no-value',
      ]);
    });

    it('skips universal checks during the profile-scoped second pass', async () => {
      const issues = await validate(
        { url: URL },
        undefined,
        { skipUniversalChecks: true, strictMode: true },
      );

      expect(issues.map(issue => issue.code)).toEqual([
        'profile-extension-not-in-profile',
      ]);
    });

    it('reports modifier and declared value-type mismatches in stable order', async () => {
      const issues = await validate(
        { url: URL, valueString: 'not a Coding' },
        {
          url: URL,
          path: 'Patient.modifierExtension',
          min: 0,
          max: '1',
          typeCodes: ['Coding'],
        },
        { extensionType: 'modifierExtension', skipUniversalChecks: true },
      );

      expect(issues.map(issue => issue.code)).toEqual([
        'profile-extension-modifier-mismatch',
        'profile-extension-invalid-value-type',
      ]);
    });
  });
});

describe("extension-logical-paths", () => {
  const CORE = 'http://hl7.org/fhir/StructureDefinition/';

  function sd(type: string, base: string | null, elements: Array<Partial<ElementDefinition> & { path: string }>): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url: `${CORE}${type}`,
      type,
      ...(base ? { baseDefinition: `${CORE}${base}` } : {}),
      snapshot: { element: [{ id: type, path: type }, ...elements.map(element => ({ id: element.path, ...element }))] },
    } as StructureDefinition;
  }

  const definitions: Record<string, StructureDefinition> = {
    PlanDefinition: sd('PlanDefinition', 'DomainResource', [
      { path: 'PlanDefinition.action', type: [{ code: 'BackboneElement' }] },
      { path: 'PlanDefinition.action.documentation', type: [{ code: 'RelatedArtifact' }] },
      { path: 'PlanDefinition.action.action', contentReference: '#PlanDefinition.action' },
    ]),
    Observation: sd('Observation', 'DomainResource', [
      { path: 'Observation.value[x]', type: [{ code: 'Quantity' }, { code: 'string' }] },
    ]),
    DomainResource: sd('DomainResource', 'Resource', []),
    Resource: sd('Resource', null, []),
    RelatedArtifact: sd('RelatedArtifact', 'Element', [{ path: 'RelatedArtifact.document', type: [{ code: 'Attachment' }] }]),
    Attachment: sd('Attachment', 'Element', []),
    Quantity: sd('Quantity', 'Element', []),
    BackboneElement: sd('BackboneElement', 'Element', []),
    Element: sd('Element', null, []),
  };
  const lookup = async (type: string) => definitions[type] ?? null;

  describe('resolveLogicalPaths', () => {
    it('names an element by its instance path, its datatype and the datatype-rooted path', async () => {
      const paths = await resolveLogicalPaths('PlanDefinition', 'PlanDefinition.action.documentation.document', lookup);

      expect(paths).toEqual(expect.arrayContaining([
        'PlanDefinition.action.documentation.document',
        'RelatedArtifact.document',
        'Attachment',
        'Element',
      ]));
      expect(paths).not.toContain('PlanDefinition.action');
    });

    it('names a re-entered backbone element by its contentReference target', async () => {
      const paths = await resolveLogicalPaths('PlanDefinition', 'PlanDefinition.action.action', lookup);

      expect(paths).toEqual(expect.arrayContaining(['PlanDefinition.action.action', 'PlanDefinition.action']));
    });

    it('names a choice element by [x], ofType and its concrete name', async () => {
      const paths = await resolveLogicalPaths('Observation', 'Observation.valueQuantity', lookup) ?? [];

      expect(namesElement(paths, 'Observation.value[x]')).toBe(true);
      expect(namesElement(paths, 'Observation.valueQuantity')).toBe(true);
      expect(namesElement(paths, 'Quantity')).toBe(true);
      expect(namesElement(paths, 'Observation.code')).toBe(false);
      // NZ Base allows its information-source extension on `Patient.deceased`.
      expect(namesElement(paths, 'Observation.value')).toBe(true);
    });

    it('gives up on an element it cannot resolve', async () => {
      await expect(resolveLogicalPaths('PlanDefinition', 'PlanDefinition.unknown.child', lookup)).resolves.toBeNull();
      await expect(resolveLogicalPaths('Unknown', 'Unknown.child', lookup)).resolves.toBeNull();
    });
  });
});

describe("extension-nested-reference-pins", () => {
  const PARENT = 'http://example.org/ext/parent';
  const CHILD = 'http://example.org/ext/child';
  const OPEN_URL_SLICING = { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' };

  function extensionDefinition(url: string, version: string, elements: unknown[]): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url,
      version,
      name: 'Example',
      status: 'active',
      kind: 'complex-type',
      abstract: false,
      type: 'Extension',
      snapshot: { element: elements as ElementDefinition[] },
    } as StructureDefinition;
  }

  const parentDefinition = extensionDefinition(PARENT, '2.0.0', [
    { id: 'Extension', path: 'Extension', min: 0, max: '*' },
    { id: 'Extension.extension', path: 'Extension.extension', min: 0, max: '*', slicing: OPEN_URL_SLICING },
    {
      id: 'Extension.extension:child',
      path: 'Extension.extension',
      sliceName: 'child',
      min: 0,
      max: '1',
      type: [{ code: 'Extension', profile: [CHILD] }],
    },
    { id: 'Extension.url', path: 'Extension.url', min: 1, max: '1', fixedUri: PARENT },
    { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 0, max: '0' },
  ]);

  // The release the parent's package depends on still defines `detail`.
  const childRelease1 = extensionDefinition(CHILD, '1.0.0', [
    { id: 'Extension', path: 'Extension', min: 0, max: '*' },
    { id: 'Extension.extension', path: 'Extension.extension', min: 0, max: '*', slicing: OPEN_URL_SLICING },
    {
      id: 'Extension.extension:detail',
      path: 'Extension.extension',
      sliceName: 'detail',
      min: 0,
      max: '1',
      type: [{ code: 'Extension' }],
    },
    { id: 'Extension.extension:detail.url', path: 'Extension.extension.url', min: 1, max: '1', fixedUri: 'detail' },
    {
      id: 'Extension.extension:detail.value[x]',
      path: 'Extension.extension.value[x]',
      min: 1,
      max: '1',
      type: [{ code: 'string' }],
    },
    { id: 'Extension.url', path: 'Extension.url', min: 1, max: '1', fixedUri: CHILD },
    { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 0, max: '0' },
  ]);

  // The newest release dropped it.
  const childRelease2 = extensionDefinition(CHILD, '2.0.0', [
    { id: 'Extension', path: 'Extension', min: 0, max: '*' },
    { id: 'Extension.extension', path: 'Extension.extension', min: 0, max: '*', slicing: OPEN_URL_SLICING },
    { id: 'Extension.url', path: 'Extension.url', min: 1, max: '1', fixedUri: CHILD },
    { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 0, max: '0' },
  ]);

  const patientProfile = {
    resourceType: 'StructureDefinition',
    url: 'http://example.org/profile/patient',
    version: '1.0.0',
    name: 'PlainPatient',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    snapshot: { element: [{ id: 'Patient', path: 'Patient', min: 0, max: '*' } as ElementDefinition] },
  } as StructureDefinition;

  describe('nested extension dependency pins', () => {
    it('resolve a sub-extension profile at the release its declaring extension depends on', async () => {
      const definitions: Record<string, StructureDefinition> = {
        [PARENT]: parentDefinition,
        [`${CHILD}|1.0.0`]: childRelease1,
        [CHILD]: childRelease2,
      };
      const loader = {
        loadProfile: vi.fn(async (url: string) => definitions[url] ?? null),
        pinProfileReference: vi.fn(async (url: string, source?: { url?: string; version?: string }) =>
          url === CHILD && source?.url === PARENT && source.version === '2.0.0' ? `${CHILD}|1.0.0` : url),
      };
      const resource = {
        resourceType: 'Patient',
        id: 'p1',
        extension: [{
          url: PARENT,
          extension: [{ url: CHILD, extension: [{ url: 'detail', valueString: 'left knee' }] }],
        }],
      };
      const validator = new ExtensionValidator(
        loader as never,
        { validate: vi.fn().mockResolvedValue([]) } as never,
        { validate: vi.fn().mockResolvedValue([]), validateBinding: vi.fn().mockResolvedValue([]) } as never,
        { validate: vi.fn().mockReturnValue([]) } as never,
      );

      const issues = await validator.validateExtensions(resource, patientProfile, {
        resource,
        profileSD: patientProfile,
        strictMode: false,
        fhirVersion: 'R4',
        profileUrl: patientProfile.url,
        getValueAtPath: (value: unknown, path: string) => getValueAtPath(value, path),
      });

      expect(loader.pinProfileReference).toHaveBeenCalledWith(CHILD, parentDefinition, 'R4');
      expect(issues.filter(issue => issue.code === 'profile-extension-subextension-invalid')).toEqual([]);
    });
  });
});

describe("extension-profile-scope-validation", () => {
  describe('validateProfileScopedExtensionInstances', () => {
    // Da Vinci PAS ClaimResponse: item.adjudication.extension:reviewAction.
    it('hands each extension its place in the instance', async () => {
      const url = 'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/extension-reviewAction';
      const definition: ExtensionDefinition = { url, path: 'ClaimResponse.item.adjudication.extension', min: 0, max: '1' };
      const definitionContext: ExtensionDefinitionContext = {
        byUrl: new Map([[url, definition]]),
        byPath: new Map([['ClaimResponse.item.adjudication.extension', new Map([[url, [definition]]])]]),
        elements: [],
      };
      const reviewAction = { url, extension: [{ url: 'number', valueString: '1' }] };
      const resource = {
        resourceType: 'ClaimResponse',
        item: [
          { adjudication: [{ category: { text: 'submitted' } }] },
          { adjudication: [{ category: { text: 'submitted' } }, { extension: [{ url: 'http://example.org/other' }, reviewAction] }] },
        ],
      };
      const validateInstance = vi.fn(async () => []);

      await validateProfileScopedExtensionInstances({
        resource,
        definitionContext,
        context: {
          resource,
          profileUrl: 'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/profile-claimresponse',
          getValueAtPath: (target: unknown, path: string) => path === 'ClaimResponse.item.adjudication'
            ? resource.item.flatMap(item => item.adjudication)
            : undefined,
        } as unknown as ExtensionValidationContext,
        validateInstance,
      });

      expect(validateInstance).toHaveBeenCalledWith(reviewAction, definition, 'extension', 'ClaimResponse.item[1].adjudication[1].extension');
    });
  });
});

describe("extension-r4b-release-context", () => {
  function makeRuntime(definitions: Record<string, StructureDefinition>, selectedCorePackage?: string) {
    const sdLoader = {
      loadProfile: vi.fn(async (url: string) => definitions[url] ?? null),
      getSelectedCorePackage: vi.fn(() => selectedCorePackage),
    } as any;
    const runtime = new ExtensionValidationRuntime({
      sdLoader,
      typeValidator: { validate: vi.fn(() => []) } as any,
      valueSetValidator: { validateBinding: vi.fn(async () => []) } as any,
      elementRulesValidator: { validate: vi.fn(() => []) } as any,
      sdFHIRPathExecutor: { execute: vi.fn(async () => []) } as any,
    });
    return { runtime, sdLoader };
  }

  const patientProfile: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/Patient',
    name: 'Patient',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    snapshot: { element: [{ id: 'Patient', path: 'Patient', min: 0, max: '*' }] },
  };

  describe('ExtensionValidationRuntime R4B release context', () => {
    it('enforces root version-specific-use bounds using R4B (4.3) instead of R4 (4.0)', async () => {
      const r4OnlyExt: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/fhir/StructureDefinition/r4-only-ext',
        name: 'R4OnlyExt',
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        type: 'Extension',
        extension: [{
          url: 'http://hl7.org/fhir/StructureDefinition/version-specific-use',
          extension: [{ url: 'endFhirVersion', valueCode: '4.0' }],
        }] as any,
        context: [{ type: 'element', expression: 'Patient' }],
      };
      const r4bMinExt: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/fhir/StructureDefinition/r4b-min-ext',
        name: 'R4BMinExt',
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        type: 'Extension',
        extension: [{
          url: 'http://hl7.org/fhir/StructureDefinition/version-specific-use',
          extension: [{ url: 'startFhirVersion', valueCode: '4.3' }],
        }] as any,
        context: [{ type: 'element', expression: 'Patient' }],
      };
      const defs = {
        [r4OnlyExt.url]: r4OnlyExt,
        [r4bMinExt.url]: r4bMinExt,
      };

      const patient = {
        resourceType: 'Patient',
        extension: [
          { url: r4OnlyExt.url, valueString: 'a' },
          { url: r4bMinExt.url, valueString: 'b' },
        ],
      };

      const r4b = makeRuntime(defs, 'hl7.fhir.r4b.core');
      const r4bResult = await r4b.runtime.validate(patient, patientProfile, {
        resource: patient,
        profileSD: patientProfile,
        strictMode: false,
        fhirVersion: 'R4',
        profileUrl: patientProfile.url,
        getValueAtPath: () => undefined,
      });
      expect(r4bResult.status).toBe('completed');
      const r4bVersionIssues = r4bResult.issues.filter(i => i.code === 'business-rule-violation');
      expect(r4bVersionIssues).toHaveLength(1);
      expect(r4bVersionIssues[0].message).toContain('r4-only-ext');
      expect(r4bVersionIssues[0].message).toContain('R4B (v4.3)');

      const r4 = makeRuntime(defs, undefined);
      const r4Result = await r4.runtime.validate(patient, patientProfile, {
        resource: patient,
        profileSD: patientProfile,
        strictMode: false,
        fhirVersion: 'R4',
        profileUrl: patientProfile.url,
        getValueAtPath: () => undefined,
      });
      expect(r4Result.status).toBe('completed');
      const r4VersionIssues = r4Result.issues.filter(i => i.code === 'business-rule-violation');
      expect(r4VersionIssues).toHaveLength(1);
      expect(r4VersionIssues[0].message).toContain('r4b-min-ext');
      expect(r4VersionIssues[0].message).toContain('R4 (v4.0)');
    });

    it('filters context[] version-specific-use entries using R4B (4.3)', async () => {
      const ext: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/fhir/StructureDefinition/r4b-ctx-ext',
        name: 'R4BCtxExt',
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        type: 'Extension',
        context: [
          {
            type: 'element',
            expression: 'Patient',
            extension: [{
              url: 'http://hl7.org/fhir/StructureDefinition/version-specific-use',
              extension: [{ url: 'endFhirVersion', valueCode: '4.0' }],
            }],
          } as any,
          {
            type: 'element',
            expression: 'Observation',
          },
        ],
      };
      const patient = {
        resourceType: 'Patient',
        extension: [{ url: ext.url, valueString: 'x' }],
      };

      const r4b = makeRuntime({ [ext.url]: ext }, 'hl7.fhir.r4b.core');
      const result = await r4b.runtime.validate(patient, patientProfile, {
        resource: patient,
        profileSD: patientProfile,
        strictMode: false,
        fhirVersion: 'R4',
        profileUrl: patientProfile.url,
        getValueAtPath: () => undefined,
      });
      expect(result.status).toBe('completed');
      expect(result.issues.some(i => i.code === 'profile-extension-context-wrong')).toBe(true);
    });
  });
});

describe("extension-resource-walk", () => {
  describe('walkResourceExtensions', () => {
    it('finds extensions beyond arbitrary object depth without confusing it with extension depth', async () => {
      const resource: Record<string, unknown> = { resourceType: 'Patient' };
      let current = resource;
      for (let depth = 0; depth < 40; depth++) {
        const child: Record<string, unknown> = {};
        current.child = child;
        current = child;
      }
      current.extension = [{
        url: 'https://acme.test/fhir/StructureDefinition/deep',
        valueString: 'found',
      }];
      const resolveExtensionUrl = vi.fn(async () => 'resolvable' as const);
      const visited = new Set<string>();

      await walkResourceExtensions(
        resource,
        'Patient',
        {
          resource,
          profileSD: { resourceType: 'StructureDefinition' },
          strictMode: false,
          fhirVersion: 'R4',
          profileUrl: 'https://acme.test/fhir/StructureDefinition/patient',
          getValueAtPath: () => undefined,
        },
        new Set(),
        visited,
        [],
        {
          maxNestedExtensionDepth: 5,
          resolveExtensionUrl,
          getDeclaredContexts: async () => null,
        },
      );

      expect(resolveExtensionUrl).toHaveBeenCalledWith(
        'https://acme.test/fhir/StructureDefinition/deep',
        'R4',
      );
      expect([...visited].some((path) => /\.extension\[0\]$/.test(path))).toBe(true);
    });

    it('terminates on cyclic resource graphs', async () => {
      const resource: Record<string, unknown> = { resourceType: 'Patient' };
      resource.self = resource;
      const visited = new Set<string>();
      await walkResourceExtensions(
        resource,
        'Patient',
        {
          resource,
          profileSD: { resourceType: 'StructureDefinition' },
          strictMode: false,
          fhirVersion: 'R4',
          profileUrl: 'test',
          getValueAtPath: () => undefined,
        },
        new Set(),
        visited,
        [],
        {
          maxNestedExtensionDepth: 5,
          resolveExtensionUrl: async () => 'resolvable' as const,
          getDeclaredContexts: async () => null,
        },
      );
      expect(visited.size).toBe(0);
    });
  });
});

describe("extension-root-max-cardinality", () => {
  const TRANSLATABLE_URL = 'http://hl7.org/fhir/StructureDefinition/elementdefinition-translatable';
  const SINGLETON_URL = 'http://example.org/fhir/StructureDefinition/singleton-ext';

  const baseSdProfile: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/StructureDefinition',
    name: 'StructureDefinition',
    status: 'active',
    kind: 'resource',
    type: 'StructureDefinition',
    snapshot: {
      element: [
        { id: 'StructureDefinition', path: 'StructureDefinition', min: 0, max: '*' },
        { id: 'StructureDefinition.snapshot', path: 'StructureDefinition.snapshot', min: 0, max: '1' },
        { id: 'StructureDefinition.snapshot.element', path: 'StructureDefinition.snapshot.element', min: 1, max: '*' },
        { id: 'StructureDefinition.snapshot.element.extension', path: 'StructureDefinition.snapshot.element.extension', min: 0, max: '*' },
      ],
    },
  };

  function makeExtDef(url: string, valueType: string): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url,
      name: url.split('/').pop() ?? 'ext',
      status: 'active',
      kind: 'complex-type',
      type: 'Extension',
      context: [{ type: 'element', expression: 'ElementDefinition' }],
      snapshot: {
        element: [
          { id: 'Extension', path: 'Extension', min: 0, max: '1', isModifier: false },
          { id: 'Extension.url', path: 'Extension.url', min: 1, max: '1', fixedUri: url, type: [{ code: 'uri' }] },
          { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 1, max: '1', type: [{ code: valueType }] },
        ],
      },
    };
  }

  function createValidator(profiles: Record<string, StructureDefinition>): ExtensionValidator {
    const loadProfile = vi.fn(async (url: string) => profiles[url.split('|')[0]] ?? null);
    const sdLoader = {
      loadProfile,
      loadReferencedProfile: loadProfile,
    } as unknown as StructureDefinitionLoader;
    return new ExtensionValidator(
      sdLoader,
      { validate: vi.fn().mockResolvedValue([]) } as never,
      { validate: vi.fn().mockResolvedValue([]), validateBinding: vi.fn().mockResolvedValue([]) } as never,
      { validate: vi.fn().mockReturnValue([]) } as never,
    );
  }

  describe('unsliced Extension.max root cardinality exemption for R5 core elementdefinition-translatable', () => {
    it('allows repeated elementdefinition-translatable extensions inherited from R5 core snapshots while still enforcing max=1 on other extensions', async () => {
      const validator = createValidator({
        [TRANSLATABLE_URL]: makeExtDef(TRANSLATABLE_URL, 'boolean'),
        [SINGLETON_URL]: makeExtDef(SINGLETON_URL, 'string'),
      });
      const sdResource = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/test',
        snapshot: {
          element: [
            {
              id: 'Questionnaire.title',
              path: 'Questionnaire.title',
              extension: [
                { url: TRANSLATABLE_URL, valueBoolean: true },
                { url: TRANSLATABLE_URL, valueBoolean: true },
                { url: SINGLETON_URL, valueString: 'a' },
                { url: SINGLETON_URL, valueString: 'b' },
              ],
            },
          ],
        },
      };
      const context: ExtensionValidationContext = {
        resource: sdResource,
        profileUrl: baseSdProfile.url,
        fhirVersion: 'R5',
      };
      const issues = await validator.validateExtensions(sdResource, baseSdProfile, context);
      const maxIssues = issues.filter(i => i.code === 'profile-extension-max-cardinality');
      expect(maxIssues).toHaveLength(1);
      expect(maxIssues[0].details?.url).toBe(SINGLETON_URL);
    });
  });
});

describe("extension-sliced-cardinality", () => {
  // Da Vinci PAS profile-task: paLineNumber is required (min 1) ONLY inside the
  // AttachmentsNeeded slice of Task.input. Enforcing it per raw Task.input
  // repeat produced a false positive on the PayerURL slice's repeat.
  const PA_LINE_NUMBER = 'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/extension-paLineNumber';

  const elements: ElementDefinition[] = [
    {
      id: 'Task.input',
      path: 'Task.input',
      slicing: { discriminator: [{ type: 'value', path: 'type' }], rules: 'open' },
    },
    { id: 'Task.input:PayerURL', path: 'Task.input', sliceName: 'PayerURL' },
    {
      id: 'Task.input:PayerURL.type',
      path: 'Task.input.type',
      patternCodeableConcept: {
        coding: [{ system: 'http://hl7.org/fhir/us/davinci-pas/CodeSystem/PASTempCodes', code: 'payer-url' }],
      },
    } as ElementDefinition,
    { id: 'Task.input:AttachmentsNeeded', path: 'Task.input', sliceName: 'AttachmentsNeeded' },
    {
      id: 'Task.input:AttachmentsNeeded.type',
      path: 'Task.input.type',
      patternCodeableConcept: {
        coding: [{ system: 'http://hl7.org/fhir/us/davinci-pas/CodeSystem/PASTempCodes', code: 'attachments-needed' }],
      },
    } as ElementDefinition,
    {
      id: 'Task.input:AttachmentsNeeded.extension:paLineNumber',
      path: 'Task.input.extension',
      sliceName: 'paLineNumber',
      min: 1,
      max: '1',
      type: [{ code: 'Extension', profile: [PA_LINE_NUMBER] }],
    },
  ];

  const paLineNumberDefinition: ExtensionDefinition = {
    url: PA_LINE_NUMBER,
    path: 'Task.input.extension',
    elementId: 'Task.input:AttachmentsNeeded.extension:paLineNumber',
    min: 1,
    max: '1',
    profileUrl: PA_LINE_NUMBER,
    sliceName: 'paLineNumber',
  };

  const payerUrlInput = {
    type: { coding: [{ system: 'http://hl7.org/fhir/us/davinci-pas/CodeSystem/PASTempCodes', code: 'payer-url' }] },
    valueUrl: 'https://example.org/pas',
  };

  function attachmentsInput(extensions: unknown[]): Record<string, unknown> {
    return {
      extension: extensions,
      type: { coding: [{ system: 'http://hl7.org/fhir/us/davinci-pas/CodeSystem/PASTempCodes', code: 'attachments-needed' }] },
      valueCodeableConcept: { coding: [{ system: 'http://loinc.org', code: '18842-5' }] },
    };
  }

  describe('getParentSliceAncestors', () => {
    it('finds the parent slice above the extension element', () => {
      const ancestors = getParentSliceAncestors(paLineNumberDefinition, elements);
      expect(ancestors.map(ancestor => ancestor.id)).toEqual(['Task.input:AttachmentsNeeded']);
    });

    it('returns no ancestors for a top-level extension slice', () => {
      const definition: ExtensionDefinition = {
        url: 'http://example.org/fhir/StructureDefinition/plain',
        path: 'Patient.extension',
        elementId: 'Patient.extension:plain',
        min: 1,
        max: '1',
        sliceName: 'plain',
      };
      expect(getParentSliceAncestors(definition, elements)).toEqual([]);
    });
  });

  describe('checkSliceScopedExtensionCardinality', () => {
    it('does not require the extension on repeats outside the parent slice', () => {
      const resource = {
        resourceType: 'Task',
        input: [payerUrlInput, attachmentsInput([{ url: PA_LINE_NUMBER, valueInteger: 1 }])],
      };
      const issues = checkSliceScopedExtensionCardinality({
        elementPath: 'Task.input.extension',
        definitions: [[PA_LINE_NUMBER, paLineNumberDefinition]],
        elements,
        resource,
        profileUrl: 'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/profile-task',
      });
      expect(issues).toEqual([]);
    });

    it('still reports a matching repeat that misses the required extension', () => {
      const resource = {
        resourceType: 'Task',
        input: [payerUrlInput, attachmentsInput([])],
      };
      const issues = checkSliceScopedExtensionCardinality({
        elementPath: 'Task.input.extension',
        definitions: [[PA_LINE_NUMBER, paLineNumberDefinition]],
        elements,
        resource,
        profileUrl: 'http://hl7.org/fhir/us/davinci-pas/StructureDefinition/profile-task',
      });
      expect(issues.map(issue => issue.code)).toEqual(['profile-extension-min-cardinality']);
    });
  });
});

describe("extension-subextension-url-rule", () => {
  const SIMPLE_URL = 'http://example.org/ext/simple-reference';

  // A cross-version style extension: Extension.extension is left open and
  // unsliced, the value is a plain Reference.
  const simpleProfile = {
    resourceType: 'StructureDefinition',
    url: SIMPLE_URL,
    name: 'SimpleReference',
    status: 'active',
    kind: 'complex-type',
    abstract: false,
    type: 'Extension',
    snapshot: {
      element: [
        { id: 'Extension', path: 'Extension', min: 0, max: '*' },
        { id: 'Extension.extension', path: 'Extension.extension', min: 0, max: '*', type: [{ code: 'Extension' }] },
        { id: 'Extension.url', path: 'Extension.url', min: 1, max: '1', fixedUri: SIMPLE_URL },
        { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 0, max: '1', type: [{ code: 'Reference' }] },
      ] as unknown as ElementDefinition[],
    },
  } as StructureDefinition;

  const patientProfile = {
    resourceType: 'StructureDefinition',
    url: 'http://example.org/profile/patient',
    name: 'PlainPatient',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    snapshot: { element: [{ id: 'Patient', path: 'Patient', min: 0, max: '*' } as ElementDefinition] },
  } as StructureDefinition;

  describe('sub-extensions of an extension the profile does not slice', () => {
    it('report a relative url under an extension that defines none, not under one that cannot be loaded', async () => {
      const resource = {
        resourceType: 'Patient',
        id: 'p1',
        extension: [
          { url: SIMPLE_URL, extension: [{ url: 'concept', valueCodeableConcept: { text: 'left knee' } }] },
          { url: 'http://example.org/ext/unavailable', extension: [{ url: 'concept', valueString: 'x' }] },
        ],
      };
      const validator = new ExtensionValidator(
        { loadProfile: vi.fn(async (url: string) => (url === SIMPLE_URL ? simpleProfile : null)) } as never,
        { validate: vi.fn().mockResolvedValue([]) } as never,
        { validate: vi.fn().mockResolvedValue([]), validateBinding: vi.fn().mockResolvedValue([]) } as never,
        { validate: vi.fn().mockReturnValue([]) } as never,
      );

      const issues = await validator.validateExtensions(resource, patientProfile, {
        resource,
        profileSD: patientProfile,
        strictMode: false,
        fhirVersion: 'R4',
        profileUrl: patientProfile.url,
        getValueAtPath: (value: unknown, path: string) => getValueAtPath(value, path),
      });

      expect(issues.filter(issue => issue.code === 'profile-extension-subextension-invalid')).toEqual([
        expect.objectContaining({
          path: "Patient.extension[0].extension[url='concept']",
          message: `Sub-extension url 'concept' is not defined by the Extension ${SIMPLE_URL}`,
        }),
      ]);
    });

    it('are held to the value type their slice declares', async () => {
      const launchUrl = 'http://example.org/ext/launch-context';
      const launchProfile = {
        ...simpleProfile,
        url: launchUrl,
        name: 'LaunchContext',
        snapshot: {
          element: [
            { id: 'Extension', path: 'Extension', min: 0, max: '*' },
            { id: 'Extension.extension', path: 'Extension.extension', min: 1, max: '*', slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' } },
            { id: 'Extension.extension:name', path: 'Extension.extension', sliceName: 'name', min: 1, max: '1', type: [{ code: 'Extension' }] },
            { id: 'Extension.extension:name.url', path: 'Extension.extension.url', min: 1, max: '1', fixedUri: 'name' },
            { id: 'Extension.extension:name.value[x]', path: 'Extension.extension.value[x]', min: 1, max: '1', type: [{ code: 'Coding' }] },
            { id: 'Extension.url', path: 'Extension.url', min: 1, max: '1', fixedUri: launchUrl },
            { id: 'Extension.value[x]', path: 'Extension.value[x]', min: 0, max: '0' },
          ] as unknown as ElementDefinition[],
        },
      } as StructureDefinition;
      const resource = {
        resourceType: 'Patient',
        id: 'p1',
        extension: [{ url: launchUrl, extension: [{ url: 'name', valueId: 'LaunchPatient' }] }],
      };
      const validator = new ExtensionValidator(
        { loadProfile: vi.fn(async (url: string) => (url === launchUrl ? launchProfile : null)) } as never,
        { validate: vi.fn().mockResolvedValue([]) } as never,
        { validate: vi.fn().mockResolvedValue([]), validateBinding: vi.fn().mockResolvedValue([]) } as never,
        { validate: vi.fn().mockReturnValue([]) } as never,
      );

      const issues = await validator.validateExtensions(resource, patientProfile, {
        resource,
        profileSD: patientProfile,
        strictMode: false,
        fhirVersion: 'R4',
        profileUrl: patientProfile.url,
        getValueAtPath: (value: unknown, path: string) => getValueAtPath(value, path),
      });

      expect(issues.filter(issue => issue.code === 'profile-extension-wrong-value-type')).toEqual([
        expect.objectContaining({
          path: "Patient.extension[0].extension[url='name']",
          message: "The Extension 'name' definition allows for the types [Coding] but found type id",
        }),
      ]);
    });
  });
});

describe("extension-universal-rules", () => {
  const context: ExtensionValidationContext = {
    resource: { resourceType: 'Patient', id: 'p1' },
    profileSD: { resourceType: 'StructureDefinition' } as ExtensionValidationContext['profileSD'],
    strictMode: false,
    fhirVersion: 'R4',
    profileUrl: 'https://acme.test/fhir/StructureDefinition/patient',
    getValueAtPath: () => undefined,
  };

  async function runRules(
    extensionType: 'extension' | 'modifierExtension',
    resolvable: boolean,
    url = 'https://private.acme.test/fhir/StructureDefinition/internal-flag',
  ) {
    return validateUniversalExtensionRules({
      extension: {
        url,
        valueString: 'x',
      },
      extensionType,
      path: `Patient.${extensionType}[0]`,
      knownUrls: new Set<string>(),
      context,
      visited: new Set<string>(),
      depth: 0,
      maxNestedExtensionDepth: 5,
      resolveExtensionUrl: async () => (resolvable ? 'resolvable' as const : 'unresolvable' as const),
      getDeclaredContexts: async () => null,
      site: {
        resourceType: 'Patient',
        elementPath: 'Patient',
        attachment: 'resource-root' as const,
      },
    });
  }

  describe('validateUniversalExtensionRules — unresolved URL severity', () => {
    // sqlonfhir-r4 Bundle/26b55f5c: the reference validator has cross-version
    // paths only for the releases of hl7.fhir.xver-extensions#0.1.0.
    it.each(['6.0', '4.3'])('rejects a cross-version extension URL for release %s', async (release) => {
      const url = `http://hl7.org/fhir/${release}/StructureDefinition/extension-Person.deceased[x]`;
      const issues = await runRules('extension', false, url);
      expect(issues.map(issue => [issue.code, issue.severity, issue.message])).toEqual([[
        'profile-extension-url-version-invalid',
        'error',
        `Extension url '${url}' is not valid (invalid Version '${release}')`,
      ]]);
    });

    it('warns when a cross-version extension URL for a covered release has no loaded package', async () => {
      const url = 'http://hl7.org/fhir/5.0/StructureDefinition/extension-Patient.gender';
      const issues = await runRules('extension', false, url);
      expect(issues).toEqual([expect.objectContaining({
        code: 'profile-extension-definition-unavailable',
        severity: 'warning',
        path: 'Patient.extension[0]',
        message: expect.stringContaining('hl7.fhir.uv.xver-r5.r4'),
        details: expect.objectContaining({
          checkOutcome: 'unverified',
          validationComplete: false,
          reason: 'extension-package-not-loaded',
          expectedPackage: 'hl7.fhir.uv.xver-r5.r4',
          url,
        }),
      })]);
    });

    it('stays silent when a cross-version extension URL resolves from a loaded package', async () => {
      const issues = await runRules('extension', true, 'http://hl7.org/fhir/5.0/StructureDefinition/extension-Patient.gender');
      expect(issues).toEqual([]);
    });

    it('reports modifier mismatch and unloaded-package warning when a cross-version modifier is used as a plain extension', async () => {
      const url = 'http://hl7.org/fhir/5.0/StructureDefinition/extension-Patient.active';
      const issues = await runRules('extension', false, url);
      expect(issues.map(issue => [issue.code, issue.severity])).toEqual([
        ['profile-extension-modifier-mismatch', 'error'],
        ['profile-extension-definition-unavailable', 'warning'],
      ]);
      expect(issues[0].message).toContain("must not be used as an extension (it's a modifierExtension)");
    });

    it('retains the error while marking an unavailable private extension definition as unverified', async () => {
      const issues = await runRules('extension', false);
      const notFound = issues.filter((i) => i.code === 'profile-extension-not-found');
      expect(notFound).toHaveLength(1);
      expect(notFound[0].severity).toBe('error');
      expect(notFound[0].message).toContain('conformance could not be determined');
      expect(notFound[0].details).toMatchObject({ checkOutcome: 'unverified', validationComplete: false });
    });

    it('rejects an unresolvable registry-domain plain extension URL', async () => {
      const issues = await runRules(
        'extension',
        false,
        'http://hl7.org/fhir/us/cqfmeasures/StructureDefinition/cqfm-populationBasis',
      );
      const notFound = issues.filter((i) => i.code === 'profile-extension-not-found');
      expect(notFound).toHaveLength(1);
      expect(notFound[0].severity).toBe('error');
    });

    it('accepts undefined extensions the reference validator allows', async () => {
      for (const url of [
        'http://dicom.nema.org/resources/ontology/DCM/extension',
        'http://hl7.org/fhir/StructureDefinition/structuredefinition-expression',
      ]) {
        const issues = await runRules('extension', false, url);
        expect(issues.filter((i) => i.code === 'profile-extension-not-found')).toEqual([]);
      }
    });

    it('reports an unknown modifierExtension URL as error', async () => {
      const issues = await runRules('modifierExtension', false);
      const notFound = issues.filter((i) => i.code === 'profile-extension-not-found');
      expect(notFound).toHaveLength(1);
      expect(notFound[0].severity).toBe('error');
      expect(notFound[0].message).toContain('modifier extension');
    });

    it('stays silent for a resolvable extension URL', async () => {
      const issues = await runRules('extension', true);
      expect(
        issues.filter((i) => i.code === 'profile-extension-not-found'),
      ).toHaveLength(0);
    });

    it('accepts a bound Aidbox created-at Meta extension while rejecting unknown Bundle.meta extensions', async () => {
      const aidboxUrl = 'https://fhir.aidbox.app/fhir/StructureDefinition/created-at';
      const unknownUrl = 'https://synderai.example.org/fhir/StructureDefinition/unknown-generator-meta';
      const bundleContext: ExtensionValidationContext = {
        ...context,
        resource: { resourceType: 'Bundle', id: 'b1', type: 'document' },
        profileUrl: 'http://hl7.eu/fhir/eps/StructureDefinition/bundle-eu-eps',
      };
      const metaSite = { resourceType: 'Bundle', elementPath: 'Bundle.meta', attachment: 'element' as const };

      const boundIssues = await validateUniversalExtensionRules({
        extension: { url: aidboxUrl, valueInstant: '2026-01-01T00:00:00Z' },
        extensionType: 'extension',
        path: 'Bundle.meta.extension[0]',
        knownUrls: new Set<string>(),
        context: bundleContext,
        visited: new Set<string>(),
        depth: 0,
        maxNestedExtensionDepth: 5,
        resolveExtensionUrl: async (url) => (url === aidboxUrl ? 'resolvable' : 'unresolvable'),
        getDeclaredContexts: async (url) => (url === aidboxUrl ? [{ type: 'element', expression: 'Meta' }] : null),
        site: metaSite,
      });
      expect(boundIssues).toEqual([]);

      const unknownIssues = await validateUniversalExtensionRules({
        extension: { url: unknownUrl, valueString: 'synderai' },
        extensionType: 'extension',
        path: 'Bundle.meta.extension[0]',
        knownUrls: new Set<string>(),
        context: bundleContext,
        visited: new Set<string>(),
        depth: 0,
        maxNestedExtensionDepth: 5,
        resolveExtensionUrl: async (url) => (url === aidboxUrl ? 'resolvable' : 'unresolvable'),
        getDeclaredContexts: async (url) => (url === aidboxUrl ? [{ type: 'element', expression: 'Meta' }] : null),
        site: metaSite,
      });
      expect(unknownIssues.filter((i) => i.code === 'profile-extension-not-found')).toHaveLength(1);
      expect(unknownIssues[0]).toMatchObject({
        code: 'profile-extension-not-found',
        severity: 'error',
        path: 'Bundle.meta.extension[0]',
      });
    });
  });

  describe('validateUniversalExtensionRules — definition of an unsliced extension', () => {
    const site = { resourceType: 'Patient', elementPath: 'Patient', attachment: 'resource-root' as const };

    async function run(url: string, knownUrls: Set<string>) {
      const validateAgainstDefinition = vi.fn(async () => []);
      await validateUniversalExtensionRules({
        extension: { url, valueString: 'x' },
        extensionType: 'extension',
        path: 'Patient.extension[0]',
        knownUrls,
        context,
        visited: new Set<string>(),
        depth: 0,
        maxNestedExtensionDepth: 5,
        resolveExtensionUrl: async () => 'resolvable' as const,
        getDeclaredContexts: async () => null,
        validateAgainstDefinition,
        site,
      });
      return validateAgainstDefinition;
    }

    it('checks an extension the profile does not slice against its own definition', async () => {
      const url = 'http://example.org/fhir/StructureDefinition/ext';

      expect(await run(url, new Set())).toHaveBeenCalledWith(expect.objectContaining({ url }), url, 'Patient.extension[0]', 'extension');
    });

    it('leaves extensions the profile slices, and versioned URLs, to the other checks', async () => {
      const url = 'http://example.org/fhir/StructureDefinition/ext';

      expect(await run(url, new Set([url]))).not.toHaveBeenCalled();
      expect(await run(`${url}|1.0.0`, new Set())).not.toHaveBeenCalled();
    });
  });
});

describe("extension-url-resolver-caching", () => {
  const EMPTY_EXT_URL = 'http://example.org/fhir/StructureDefinition/empty-ext';

  const patientProfile: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/StructureDefinition/Patient',
    name: 'Patient',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    snapshot: {
      element: [{ id: 'Patient', path: 'Patient', min: 0, max: '*' }],
    },
  };

  function createRuntime(loadProfile: ReturnType<typeof vi.fn>) {
    return new ExtensionValidationRuntime({
      sdLoader: { loadProfile } as never,
      typeValidator: { validate: vi.fn().mockResolvedValue([]) } as never,
      valueSetValidator: {
        validate: vi.fn().mockResolvedValue([]),
        validateBinding: vi.fn().mockResolvedValue([]),
      } as never,
      elementRulesValidator: { validate: vi.fn().mockReturnValue([]) } as never,
      sdFHIRPathExecutor: { execute: vi.fn().mockResolvedValue([]) } as never,
    });
  }

  describe('ExtensionUrlResolver and ExtensionValidationRuntime lookup deduplication', () => {
    it('coalesces concurrent ExtensionUrlResolver loads onto one in-flight sdLoader call', async () => {
      let finish!: (value: StructureDefinition | null) => void;
      const loadProfile = vi.fn(() => new Promise<StructureDefinition | null>(resolve => { finish = resolve; }));
      const resolver = new ExtensionUrlResolver({ loadProfile } as never);

      const knownCall = resolver.resolveKnown(EMPTY_EXT_URL, 'R4');
      const contextCall = resolver.getDeclaredContexts(EMPTY_EXT_URL, 'R4');

      expect(loadProfile).toHaveBeenCalledTimes(1);
      finish(null);

      await expect(knownCall).resolves.toBe('unresolvable');
      await expect(contextCall).resolves.toBeNull();
    });

    it('invokes sdLoader.loadProfile only once per unresolvable extension across an entire validate() run', async () => {
      const loadProfile = vi.fn().mockResolvedValue(null);
      const runtime = createRuntime(loadProfile);
      const resource = {
        resourceType: 'Patient',
        id: 'gen-pat-ext1-violation',
        extension: [
          { url: EMPTY_EXT_URL },
          { url: EMPTY_EXT_URL, valueString: 'repeated' },
        ],
      };

      const result = await runtime.validate(resource, patientProfile, {
        resource,
        profileSD: patientProfile,
        strictMode: false,
        fhirVersion: 'R4',
        profileUrl: patientProfile.url,
        getValueAtPath,
      });

      expect(result.status).toBe('completed');
      expect(loadProfile).toHaveBeenCalledTimes(1);
      expect(loadProfile).toHaveBeenCalledWith(EMPTY_EXT_URL, 'R4');
      expect(result.issues.filter(i => i.code === 'profile-extension-not-found')).toHaveLength(2);
    });

    it('does not cache transient sdLoader errors inside a validation run or across runs', async () => {
      const loadProfile = vi.fn()
        .mockRejectedValueOnce(new Error('transient loader failure'))
        .mockResolvedValue(null);
      const runtime = createRuntime(loadProfile);
      const resource = {
        resourceType: 'Patient',
        id: 'transient-test',
        extension: [{ url: EMPTY_EXT_URL, valueString: 'v' }],
      };

      const result = await runtime.validate(resource, patientProfile, {
        resource,
        profileSD: patientProfile,
        strictMode: false,
        fhirVersion: 'R4',
        profileUrl: patientProfile.url,
        getValueAtPath,
      });

      expect(result.status).toBe('completed');
      // First call failed transiently (undetermined), so subsequent step was allowed to retry
      // and then memoized the definitive null miss (avoiding 3rd/4th redundant loads).
      expect(loadProfile).toHaveBeenCalledTimes(2);
      expect(result.issues.some(i => i.code === 'profile-extension-validation-error')).toBe(true);
    });
  });
});

describe("extension-validator-invariants", () => {
  function makeContext(resource: any, profileSD: StructureDefinition) {
    return {
      resource,
      profileSD,
      strictMode: false,
      fhirVersion: "R4" as const,
      profileUrl: profileSD.url,
      getValueAtPath: (res: any, path: string) => getValueAtPath(res, path),
    };
  }

  describe("ExtensionValidator invariants", () => {
    it("evaluates root invariants declared by an extension profile", async () => {
      const extensionUrl =
        "http://hl7.org/fhir/us/davinci-pdex-plan-net/StructureDefinition/newpatients";
      const extensionProfile: StructureDefinition = {
        resourceType: "StructureDefinition",
        url: extensionUrl,
        name: "NewPatients",
        status: "active",
        kind: "complex-type",
        abstract: false,
        type: "Extension",
        snapshot: {
          element: [
            {
              id: "Extension",
              path: "Extension",
              min: 0,
              max: "*",
              constraint: [
                {
                  key: "new-patients-characteristics",
                  severity: "error",
                  human:
                    "If no new patients are accepted, no characteristics are allowed",
                  expression:
                    "extension.where(url='acceptingPatients').value.ofType(CodeableConcept).coding.where(code = 'no') implies extension.where(url='characteristics').empty()",
                },
              ],
            } as ElementDefinition,
          ],
        },
      };
      const patientProfile: StructureDefinition = {
        resourceType: "StructureDefinition",
        url: "http://example.org/StructureDefinition/patient-with-new-patients",
        name: "PatientWithNewPatients",
        status: "active",
        kind: "resource",
        abstract: false,
        type: "Patient",
        snapshot: {
          element: [
            {
              id: "Patient",
              path: "Patient",
              min: 0,
              max: "*",
            } as ElementDefinition,
            {
              id: "Patient.extension:newPatients",
              path: "Patient.extension",
              sliceName: "newPatients",
              min: 0,
              max: "*",
              type: [{ code: "Extension", profile: [extensionUrl] }],
            } as ElementDefinition,
          ],
        },
      };
      const sdLoader = {
        loadProfile: vi.fn(async (url: string) =>
          url === extensionUrl ? extensionProfile : null,
        ),
      } as any;
      const extensionValidator = new ExtensionValidator(
        sdLoader,
        { validate: vi.fn().mockResolvedValue([]) } as any,
        { validateBinding: vi.fn().mockResolvedValue([]) } as any,
        { validate: vi.fn().mockReturnValue([]) } as any,
      );
      const resource = {
        resourceType: "Patient",
        extension: [
          {
            url: extensionUrl,
            extension: [
              {
                url: "acceptingPatients",
                valueCodeableConcept: { coding: [{ code: "no" }] },
              },
              {
                url: "characteristics",
                valueCodeableConcept: { text: "pediatric patients" },
              },
            ],
          },
        ],
      };

      const issues = await extensionValidator.validateExtensions(
        resource,
        patientProfile,
        makeContext(resource, patientProfile),
      );

      expect(issues).toContainEqual(
        expect.objectContaining({
          code: "constraint-violation-new-patients-characteristics",
          severity: "error",
          resourceType: "Patient",
          path: `Patient.extension[url='${extensionUrl}']`,
          ruleId: "new-patients-characteristics",
        }),
      );

      // FHIRPath's three-valued implication produces an empty collection
      // when the antecedent is empty and the consequent is false. Invariant
      // evaluation requires an explicit true, so this is also a violation
      // (and matches the Java reference validator used for parity checks).
      const emptyImplicationResource = {
        resourceType: "Patient",
        extension: [
          {
            url: extensionUrl,
            extension: [
              {
                url: "acceptingPatients",
                valueCodeableConcept: { coding: [{ code: "newpt" }] },
              },
              { url: "characteristics", valueString: "Non-smoker" },
            ],
          },
        ],
      };
      const emptyImplicationIssues = await extensionValidator.validateExtensions(
        emptyImplicationResource,
        patientProfile,
        makeContext(emptyImplicationResource, patientProfile),
      );
      expect(emptyImplicationIssues).toContainEqual(
        expect.objectContaining({
          code: "constraint-violation-new-patients-characteristics",
          severity: "error",
        }),
      );
    });

    it("evaluates extension invariants with %resource bound to the containing resource", async () => {
      const extensionUrl = "http://fhir.de/StructureDefinition/gender-amtlich-de";
      const extensionProfile: StructureDefinition = {
        resourceType: "StructureDefinition",
        url: extensionUrl,
        name: "GenderAmtlichDe",
        status: "active",
        kind: "complex-type",
        abstract: false,
        type: "Extension",
        snapshot: {
          element: [
            {
              id: "Extension",
              path: "Extension",
              min: 0,
              max: "*",
            } as ElementDefinition,
            {
              id: "Extension.value[x]",
              path: "Extension.value[x]",
              min: 1,
              max: "1",
              type: [{ code: "Coding" }],
              constraint: [
                {
                  key: "gender-amtlich-1",
                  severity: "error",
                  human: "The extension is only allowed when gender is 'other'",
                  expression: "%resource.where(gender='other').exists()",
                },
              ],
            } as ElementDefinition,
          ],
        },
      };
      const patientProfile: StructureDefinition = {
        resourceType: "StructureDefinition",
        url: "http://example.org/StructureDefinition/patient-with-gender-amtlich",
        name: "PatientWithGenderAmtlich",
        status: "active",
        kind: "resource",
        abstract: false,
        type: "Patient",
        snapshot: {
          element: [
            {
              id: "Patient",
              path: "Patient",
              min: 0,
              max: "*",
            } as ElementDefinition,
            {
              id: "Patient.gender.extension:other-amtlich",
              path: "Patient.gender.extension",
              sliceName: "other-amtlich",
              min: 0,
              max: "1",
              type: [{ code: "Extension", profile: [extensionUrl] }],
            } as ElementDefinition,
          ],
        },
      };
      const sdLoader = {
        loadProfile: vi.fn(async (url: string) =>
          url === extensionUrl ? extensionProfile : null,
        ),
      } as any;
      const extensionValidator = new ExtensionValidator(
        sdLoader,
        { validate: vi.fn().mockResolvedValue([]) } as any,
        { validateBinding: vi.fn().mockResolvedValue([]) } as any,
        { validate: vi.fn().mockReturnValue([]) } as any,
      );
      const validResource = {
        resourceType: "Patient",
        gender: "other",
        _gender: {
          extension: [
            {
              url: extensionUrl,
              valueCoding: {
                system: "http://fhir.de/CodeSystem/gender-amtlich-de",
                code: "D",
              },
            },
          ],
        },
      };

      const validIssues = await extensionValidator.validateExtensions(
        validResource,
        patientProfile,
        makeContext(validResource, patientProfile),
      );
      expect(
        validIssues.filter((i) => i.ruleId === "gender-amtlich-1"),
      ).toHaveLength(0);

      const invalidResource = { ...validResource, gender: "female" };
      const invalidIssues = await extensionValidator.validateExtensions(
        invalidResource,
        patientProfile,
        makeContext(invalidResource, patientProfile),
      );
      expect(invalidIssues).toContainEqual(
        expect.objectContaining({
          code: "constraint-violation-gender-amtlich-1",
          severity: "error",
          resourceType: "Patient",
          ruleId: "gender-amtlich-1",
        }),
      );
    });
  });
});

describe("extension-xver-urls", () => {
  describe('cross-version extension URLs', () => {
    it('accepts a plain cross-version extension for any covered version', () => {
      expect(isKnownCrossVersionExtensionUrl(
        'http://hl7.org/fhir/5.0/StructureDefinition/extension-DiagnosticReport.composition',
        'extension',
      )).toBe(true);
      expect(isKnownCrossVersionExtensionUrl(
        'http://hl7.org/fhir/3.0/StructureDefinition/extension-Patient.animal.species',
        'extension',
      )).toBe(true);
    });

    it('accepts a modifier cross-version extension whose element is a modifier', () => {
      // QI-Core negation: DeviceRequest.doNotPerform is flagged modifier in
      // xver-paths-5.0; the Java validator resolves it without any finding.
      expect(isKnownCrossVersionExtensionUrl(
        'http://hl7.org/fhir/5.0/StructureDefinition/extension-DeviceRequest.doNotPerform',
        'modifierExtension',
      )).toBe(true);
    });

    it('normalises choice markers when checking modifier elements', () => {
      expect(isKnownCrossVersionExtensionUrl(
        'http://hl7.org/fhir/3.0/StructureDefinition/extension-Patient.deceased',
        'modifierExtension',
      )).toBe(true);
    });

    it('rejects a modifier cross-version extension for a non-modifier element', () => {
      expect(isKnownCrossVersionExtensionUrl(
        'http://hl7.org/fhir/5.0/StructureDefinition/extension-Patient.maritalStatus',
        'modifierExtension',
      )).toBe(false);
    });

    it('ignores URLs outside the cross-version pattern', () => {
      expect(isKnownCrossVersionExtensionUrl(
        'http://hl7.org/fhir/StructureDefinition/patient-birthPlace',
        'extension',
      )).toBe(false);
      expect(isKnownCrossVersionExtensionUrl(
        'http://hl7.org/fhir/9.9/StructureDefinition/extension-Patient.gender',
        'extension',
      )).toBe(false);
    });

    it('names the release of a cross-version URL the dataset does not cover', () => {
      expect(unsupportedCrossVersionRelease('http://hl7.org/fhir/6.0/StructureDefinition/extension-Person.deceased[x]')).toBe('6.0');
      expect(unsupportedCrossVersionRelease('http://hl7.org/fhir/4.3/StructureDefinition/extension-Patient.gender')).toBe('4.3');
      expect(unsupportedCrossVersionRelease('http://hl7.org/fhir/5.0/StructureDefinition/extension-Patient.gender')).toBeUndefined();
      expect(unsupportedCrossVersionRelease('https://hl7.org/fhir/6.0/StructureDefinition/extension-Patient.gender')).toBeUndefined();
      expect(unsupportedCrossVersionRelease('http://hl7.org/fhir/6.0/StructureDefinition/patient-birthPlace')).toBeUndefined();
    });

    it('identifies cross-version modifier elements independently of placement', () => {
      expect(isKnownCrossVersionModifierExtensionUrl(
        'http://hl7.org/fhir/5.0/StructureDefinition/extension-DeviceRequest.doNotPerform',
      )).toBe(true);
      expect(isKnownCrossVersionModifierExtensionUrl(
        'http://hl7.org/fhir/5.0/StructureDefinition/extension-Observation.bodyStructure',
      )).toBe(false);
      expect(isKnownCrossVersionModifierExtensionUrl(
        'http://hl7.org/fhir/StructureDefinition/bodySite',
      )).toBe(false);
    });

    it('computes the expected cross-version extension package for a target release', () => {
      expect(expectedCrossVersionPackage(
        'http://hl7.org/fhir/5.0/StructureDefinition/extension-Observation.bodyStructure',
        'R4',
      )).toBe('hl7.fhir.uv.xver-r5.r4');
      expect(expectedCrossVersionPackage(
        'http://hl7.org/fhir/4.0/StructureDefinition/extension-AuditEvent.entity.type',
        'R5',
      )).toBe('hl7.fhir.uv.xver-r4.r5');
      expect(expectedCrossVersionPackage(
        'http://hl7.org/fhir/3.0/StructureDefinition/extension-Patient.animal.species',
        'R4',
      )).toBe('hl7.fhir.uv.xver-r3.r4');
      expect(expectedCrossVersionPackage(
        'http://hl7.org/fhir/5.0/StructureDefinition/extension-Observation.bodyStructure',
        'R5',
      )).toBeUndefined();
    });
  });
});
