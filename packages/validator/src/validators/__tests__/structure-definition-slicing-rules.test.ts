import { describe, expect, it, vi } from 'vitest';
import { validateSdSlicingRules } from '../structure-definition-slicing-rules';
import { validateSdDifferentialElementOrder } from '../structure-definition-element-path-rules';
import { mapToHl7IssueType } from '../../core/operation-outcome-issue-mapping';

const auditEventSd = {
  resourceType: 'StructureDefinition',
  url: 'http://hl7.org/fhir/StructureDefinition/AuditEvent',
  type: 'AuditEvent',
  snapshot: {
    element: [
      { id: 'AuditEvent', path: 'AuditEvent' },
      { id: 'AuditEvent.agent', path: 'AuditEvent.agent', type: [{ code: 'BackboneElement' }] },
      { id: 'AuditEvent.agent.extension', path: 'AuditEvent.agent.extension', type: [{ code: 'Extension' }] },
      { id: 'AuditEvent.agent.type', path: 'AuditEvent.agent.type', type: [{ code: 'CodeableConcept' }] },
      { id: 'AuditEvent.agent.who', path: 'AuditEvent.agent.who', type: [{ code: 'Reference' }] },
    ],
  },
};

const extensionSd = {
  resourceType: 'StructureDefinition',
  url: 'http://hl7.org/fhir/StructureDefinition/Extension',
  type: 'Extension',
  snapshot: {
    element: [
      { id: 'Extension', path: 'Extension' },
      { id: 'Extension.id', path: 'Extension.id', type: [{ code: 'string' }] },
      { id: 'Extension.extension', path: 'Extension.extension', type: [{ code: 'Extension' }] },
      { id: 'Extension.url', path: 'Extension.url', type: [{ code: 'uri' }] },
      { id: 'Extension.value[x]', path: 'Extension.value[x]', type: [{ code: 'Identifier' }] },
    ],
  },
};

const codeableConceptSd = {
  resourceType: 'StructureDefinition',
  url: 'http://hl7.org/fhir/StructureDefinition/CodeableConcept',
  type: 'CodeableConcept',
  snapshot: {
    element: [
      { id: 'CodeableConcept', path: 'CodeableConcept' },
      { id: 'CodeableConcept.coding', path: 'CodeableConcept.coding', type: [{ code: 'Coding' }] },
      { id: 'CodeableConcept.text', path: 'CodeableConcept.text', type: [{ code: 'string' }] },
    ],
  },
};

const sdMap = new Map<string, unknown>([
  [auditEventSd.url, auditEventSd],
  [extensionSd.url, extensionSd],
  [codeableConceptSd.url, codeableConceptSd],
]);

const sdLoader = {
  loadProfile: vi.fn(async (url: string) => sdMap.get(url) ?? null),
} as never;

describe('validateSdSlicingRules', () => {
  it('flags redefined slicing on a slice and invalid discriminator paths on Extension slices', async () => {
    const sd = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/Slice23',
      type: 'AuditEvent',
      baseDefinition: auditEventSd.url,
      derivation: 'constraint',
      differential: {
        element: [
          {
            id: 'AuditEvent.agent',
            path: 'AuditEvent.agent',
            slicing: { discriminator: [{ type: 'pattern', path: 'type' }], rules: 'open' },
          },
          {
            id: 'AuditEvent.agent.extension',
            path: 'AuditEvent.agent.extension',
            slicing: { discriminator: [{ type: 'value', path: 'url' }], ordered: false, rules: 'open' },
          },
          {
            id: 'AuditEvent.agent.extension:extOtherId',
            path: 'AuditEvent.agent.extension',
            sliceName: 'extOtherId',
            slicing: { discriminator: [{ type: 'value', path: 'type' }], rules: 'open' },
            type: [{ code: 'Extension' }],
          },
          {
            id: 'AuditEvent.agent:userorg.extension:extOtherId',
            path: 'AuditEvent.agent.extension',
            sliceName: 'extOtherId',
            slicing: { discriminator: [{ type: 'value', path: 'type' }], rules: 'open' },
            type: [{ code: 'Extension' }],
          },
        ],
      },
    };

    const issues = await validateSdSlicingRules(sd as never, 'R4', sdLoader);

    expect(issues).toHaveLength(3);
    expect(issues[0]).toMatchObject({
      code: 'sd-slicing-redefined',
      severity: 'error',
      path: 'StructureDefinition',
    });
    expect(mapToHl7IssueType(issues[0].code)).toBe('business-rule');
    expect(issues[1]).toMatchObject({
      code: 'sd-slicing-discriminator-invalid-path',
      severity: 'error',
      path: 'StructureDefinition.differential.element[2].slicing.discriminator[0]',
    });
    expect(mapToHl7IssueType(issues[1].code)).toBe('invalid');
    expect(issues[2]).toMatchObject({
      code: 'sd-slicing-discriminator-invalid-path',
      severity: 'error',
      path: 'StructureDefinition.differential.element[3].slicing.discriminator[0]',
    });
  });

  it('accepts valid direct, nested, and $this discriminator paths', async () => {
    const sd = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/GoodSlices',
      type: 'AuditEvent',
      baseDefinition: auditEventSd.url,
      derivation: 'constraint',
      differential: {
        element: [
          {
            id: 'AuditEvent.agent',
            path: 'AuditEvent.agent',
            slicing: {
              discriminator: [
                { type: 'value', path: '$this' },
                { type: 'value', path: 'type.text' },
              ],
              rules: 'open',
            },
          },
          {
            id: 'AuditEvent.agent.extension',
            path: 'AuditEvent.agent.extension',
            slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
          },
        ],
      },
    };

    expect(await validateSdSlicingRules(sd as never, 'R4', sdLoader)).toEqual([]);
  });

  it('accepts sibling slices in differential element order checks', async () => {
    const sd = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/SliceOrder',
      type: 'AuditEvent',
      baseDefinition: auditEventSd.url,
      derivation: 'constraint',
      differential: {
        element: [
          { id: 'AuditEvent.agent', path: 'AuditEvent.agent' },
          { id: 'AuditEvent.agent.extension', path: 'AuditEvent.agent.extension' },
          { id: 'AuditEvent.agent:user', path: 'AuditEvent.agent', sliceName: 'user' },
          { id: 'AuditEvent.agent:user.type', path: 'AuditEvent.agent.type' },
          { id: 'AuditEvent.agent:user.who', path: 'AuditEvent.agent.who' },
          { id: 'AuditEvent.agent:userorg', path: 'AuditEvent.agent', sliceName: 'userorg' },
          { id: 'AuditEvent.agent:userorg.type', path: 'AuditEvent.agent.type' },
          { id: 'AuditEvent.agent:userorg.who', path: 'AuditEvent.agent.who' },
        ],
      },
    };

    expect(await validateSdDifferentialElementOrder(sd as never, 'R4', sdLoader)).toEqual([]);
  });
});
