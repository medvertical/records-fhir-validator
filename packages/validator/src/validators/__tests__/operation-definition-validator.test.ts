import { describe, expect, it } from 'vitest';
import type { StructureDefinitionLoader } from '../../core/structure-definition-loader';
import type { StructureDefinition } from '../../core/structure-definition-types';
import { validateOperationDefinition } from '../operation-definition-validator';

function makeLoader(profiles: Record<string, StructureDefinition>): StructureDefinitionLoader {
  return {
    loadProfile: async (url: string) => profiles[url] ?? null,
  } as unknown as StructureDefinitionLoader;
}

describe('validateOperationDefinition', () => {
  it('cross-checks parameter presence, min/max, allowed types, and targetProfiles against inputProfile/outputProfile', async () => {
    const inUrl = 'http://example.org/StructureDefinition/in-params';
    const outUrl = 'http://example.org/StructureDefinition/out-params';

    const loader = makeLoader({
      [inUrl]: {
        resourceType: 'StructureDefinition',
        url: inUrl,
        version: '1.0.0',
        name: 'InParams',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Parameters',
        differential: {
          element: [
            { id: 'Parameters.parameter:extra', path: 'Parameters.parameter', sliceName: 'extra', min: 1, max: '1' },
            { id: 'Parameters.parameter:extra.name', path: 'Parameters.parameter.name', fixedString: 'in-only' },
            { id: 'Parameters.parameter:q', path: 'Parameters.parameter', sliceName: 'q', min: 1, max: '1' },
            { id: 'Parameters.parameter:q.name', path: 'Parameters.parameter.name', fixedString: 'questionnaire' },
            { id: 'Parameters.parameter:q.value[x]', path: 'Parameters.parameter.value[x]', max: '0' },
            {
              id: 'Parameters.parameter:q.resource',
              path: 'Parameters.parameter.resource',
              type: [{ code: 'QuestionnaireResponse' }],
            },
          ],
        },
      },
      [outUrl]: {
        resourceType: 'StructureDefinition',
        url: outUrl,
        version: '1.0.0',
        name: 'OutParams',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Parameters',
        differential: {
          element: [
            { id: 'Parameters.parameter:q', path: 'Parameters.parameter', sliceName: 'q', min: 1, max: '1' },
            { id: 'Parameters.parameter:q.name', path: 'Parameters.parameter.name', fixedString: 'questionnaire' },
            { id: 'Parameters.parameter:q.value[x]', path: 'Parameters.parameter.value[x]', max: '0' },
            {
              id: 'Parameters.parameter:q.resource',
              path: 'Parameters.parameter.resource',
              type: [{ code: 'QuestionnaireResponse' }],
            },
            { id: 'Parameters.parameter:test', path: 'Parameters.parameter', sliceName: 'test', min: 0, max: '1' },
            { id: 'Parameters.parameter:test.name', path: 'Parameters.parameter.name', fixedString: 'test' },
            {
              id: 'Parameters.parameter:test.value[x]',
              path: 'Parameters.parameter.value[x]',
              type: [{ code: 'Reference', targetProfile: ['http://example.org/StructureDefinition/target'] }],
            },
            { id: 'Parameters.parameter:test.resource', path: 'Parameters.parameter.resource', max: '0' },
          ],
        },
      },
    });

    const opDef = {
      resourceType: 'OperationDefinition',
      inputProfile: inUrl,
      outputProfile: outUrl,
      parameter: [
        { name: 'missing-in-profile', use: 'in', min: 1, max: '1', type: 'Resource' },
        {
          name: 'questionnaire',
          use: 'in',
          min: 0,
          max: '*',
          type: 'QuestionnaireResponse',
          targetProfile: ['http://example.org/StructureDefinition/target'],
        },
        { name: 'questionnaire', use: 'out', min: 1, max: '1', type: 'Questionnaire' },
        { name: 'test', use: 'out', min: 0, max: '1', type: 'Reference' },
      ],
    };

    const issues = await validateOperationDefinition(opDef, 'R4', loader);

    const errors = issues.filter(i => i.severity === 'error');
    const warnings = issues.filter(i => i.severity === 'warning');
    expect(errors).toHaveLength(6);
    expect(warnings).toHaveLength(2);
    expect(warnings.map(w => w.path)).toEqual([
      'OperationDefinition.inputProfile',
      'OperationDefinition.inputProfile.parameter[0]',
    ]);
    expect(errors.map(e => e.path)).toEqual([
      'OperationDefinition.inputProfile.parameter[1]',
      'OperationDefinition.inputProfile.parameter[1]',
      'OperationDefinition.inputProfile.parameter[1]',
      'OperationDefinition.outputProfile.parameter[2]',
      'OperationDefinition.outputProfile.parameter[2]',
      'OperationDefinition.outputProfile.parameter[3]',
    ]);
  });

  it('supports polymorphic parameters using operationdefinition-allowed-type extensions without false positives', async () => {
    const inUrl = 'http://example.org/StructureDefinition/poly-in';
    const loader = makeLoader({
      [inUrl]: {
        resourceType: 'StructureDefinition',
        url: inUrl,
        name: 'PolyIn',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Parameters',
        differential: {
          element: [
            { id: 'Parameters.parameter:q', path: 'Parameters.parameter', sliceName: 'q', min: 0, max: '1' },
            { id: 'Parameters.parameter:q.name', path: 'Parameters.parameter.name', fixedString: 'questionnaire' },
            {
              id: 'Parameters.parameter:q.value[x]',
              path: 'Parameters.parameter.value[x]',
              type: [
                { code: 'uri' },
                { code: 'Reference', targetProfile: ['http://hl7.org/fhir/StructureDefinition/Questionnaire'] },
              ],
            },
            {
              id: 'Parameters.parameter:q.resource',
              path: 'Parameters.parameter.resource',
              type: [{ code: 'Questionnaire' }],
            },
          ],
        },
      },
    });

    const opDef = {
      resourceType: 'OperationDefinition',
      inputProfile: inUrl,
      parameter: [
        {
          name: 'questionnaire',
          use: 'in',
          min: 0,
          max: '1',
          type: 'Element',
          extension: [
            { url: 'http://hl7.org/fhir/StructureDefinition/operationdefinition-allowed-type', valueUri: 'uri' },
            { url: 'http://hl7.org/fhir/StructureDefinition/operationdefinition-allowed-type', valueUri: 'Reference' },
            { url: 'http://hl7.org/fhir/StructureDefinition/operationdefinition-allowed-type', valueUri: 'Questionnaire' },
          ],
        },
      ],
    };

    const issues = await validateOperationDefinition(opDef, 'R4', loader);
    expect(issues).toEqual([]);
  });
});
