import { describe, expect, it } from 'vitest';
import { SnapshotGenerator } from '../snapshot-generator.js';
import type { StructureDefinition } from '../structure-definition-types.js';
import type { StructureDefinitionLoader } from '../structure-definition-loader.js';

describe('SnapshotGenerator inherited local contentReference qualification', () => {
  it('qualifies inherited #Type.path contentReferences with baseProfile.url so top-level profile patterns do not leak into recursive children', async () => {
    const baseParameters: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://hl7.org/fhir/StructureDefinition/Parameters',
      name: 'Parameters',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Parameters',
      fhirVersion: '4.0.1',
      snapshot: {
        element: [
          { id: 'Parameters', path: 'Parameters', min: 0, max: '*' },
          { id: 'Parameters.parameter', path: 'Parameters.parameter', min: 0, max: '*', type: [{ code: 'BackboneElement' }] },
          { id: 'Parameters.parameter.name', path: 'Parameters.parameter.name', min: 1, max: '1', type: [{ code: 'string' }] },
          { id: 'Parameters.parameter.part', path: 'Parameters.parameter.part', min: 0, max: '*', contentReference: '#Parameters.parameter' },
        ],
      },
    };

    const derivedProfile: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/member-match-parameters',
      name: 'MemberMatchParameters',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Parameters',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Parameters',
      derivation: 'constraint',
      fhirVersion: '4.0.1',
      differential: {
        element: [
          { id: 'Parameters.parameter.name', path: 'Parameters.parameter.name', patternString: 'MemberBundle' },
        ],
      },
    };

    const fakeLoader = {
      loadReferencedProfile: async (url: string) =>
        url === baseParameters.url ? baseParameters : null,
      getDependencyCaptureScope: () => undefined,
    } as unknown as StructureDefinitionLoader;

    const generator = new SnapshotGenerator(fakeLoader);
    const snapshot = await generator.generateSnapshot(derivedProfile, { fhirVersion: 'R4' });
    const partEl = snapshot.find(el => el.path === 'Parameters.parameter.part');
    expect(partEl?.contentReference).toBe('http://hl7.org/fhir/StructureDefinition/Parameters#Parameters.parameter');
  });
});
