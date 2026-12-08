import { describe, expect, it, vi } from 'vitest';
import type { StructureDefinition } from '../../core/structure-definition-types.js';
import type { StructureDefinitionLoader } from '../../core/structure-definition-loader.js';
import type { ExtensionValidationContext } from '../extension-types.js';
import { ExtensionValidator } from '../extension-validator.js';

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
