import { describe, expect, it, vi } from 'vitest';
import { captureValidationDependency, captureValidationDependencyCacheHit, createValidationDependencySnapshot } from './validation-dependency-snapshot';
import { ComplexTypeDefinitionResolver } from './validators/complex-type-definition-resolver';
import type { StructureDefinitionLoader } from './core/structure-definition-loader';
import type { StructureDefinition } from './core/structure-definition-types';

const definition = (min = 0): StructureDefinition => ({ resourceType: 'StructureDefinition',
  name: 'Identifier', status: 'active', kind: 'complex-type', abstract: false,
  url: 'http://hl7.org/fhir/StructureDefinition/Identifier', version: '4.0.1', type: 'Identifier',
  snapshot: { element: [{ id: 'Identifier.value', path: 'Identifier.value', min }] } });

describe('consumed dependency fingerprints', () => {
  it('keeps cold materialization and warm direct reads comparable while retaining their distinct traces', async () => {
    const cold = createValidationDependencySnapshot(), warm = createValidationDependencySnapshot();
    await cold.run(() => captureValidationDependency('profile', 'loadProfileForValidation', 'Identifier', async () => {
      await captureValidationDependency('profile', 'load-profile', 'materialization-input', async () => ({ base: 'Element' }));
      return definition();
    }));
    await warm.run(() => captureValidationDependency('profile', 'loadProfileForValidation', 'Identifier', async () => definition()));
    expect(cold.evidence().hash).not.toEqual(warm.evidence().hash);
    expect(cold.comparisonEvidence()).toEqual(warm.comparisonEvidence());
    const changed = createValidationDependencySnapshot();
    await changed.run(() => captureValidationDependency('profile', 'loadProfileForValidation', 'Identifier', async () => definition(1)));
    expect(changed.comparisonEvidence().hash).not.toEqual(warm.comparisonEvidence().hash);
  });

  it('captures cached datatype definitions and effective constraints on every comparison', async () => {
    const loadProfile = vi.fn(async () => definition());
    const resolver = new ComplexTypeDefinitionResolver({ loadProfile } as unknown as StructureDefinitionLoader);
    const cold = createValidationDependencySnapshot(), warm = createValidationDependencySnapshot();
    const read = async () => {
      await resolver.loadTypeDefinition('Identifier');
      return resolver.buildEffectiveElements('Identifier', 'Patient.identifier');
    };
    const first = await cold.run(read), second = await warm.run(read);
    expect(first).toEqual(second);
    expect(loadProfile).toHaveBeenCalledOnce();
    expect(cold.comparisonEvidence()).toEqual(warm.comparisonEvidence());
    const changed = second?.get('Identifier.value');
    if (changed) changed.min = 99;
    expect((await resolver.buildEffectiveElements('Identifier', 'Patient.identifier'))?.get('Identifier.value')?.min).toBe(0);
  });

  it('normalizes a terminology lookup and a direct cache hit, and keeps incomplete evidence blocked', async () => {
    const resource = { resourceType: 'CodeSystem', url: 'https://example.invalid/system', concept: [{ code: 'one' }] };
    const cold = createValidationDependencySnapshot({ requireProfileLookup: false });
    const warm = createValidationDependencySnapshot({ requireProfileLookup: false });
    await cold.run(() => captureValidationDependency('terminology', 'loadCodeSystem', 'system', async () => ({ codeSystem: resource, blocked: false })));
    await warm.run(async () => captureValidationDependencyCacheHit('codesystem-file', 'system', () => resource));
    expect(cold.comparisonEvidence()).toEqual(warm.comparisonEvidence());
    warm.markUnattested('Remote dataset cannot be attested');
    expect(warm.comparisonEvidence()).toMatchObject({ status: 'unattested' });
  });
});
