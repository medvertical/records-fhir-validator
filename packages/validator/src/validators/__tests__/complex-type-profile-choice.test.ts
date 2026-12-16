import { describe, expect, it } from 'vitest';
import type { StructureDefinition } from '../../core/structure-definition-types.js';
import type { StructureDefinitionLoader } from '../../core/structure-definition-loader.js';
import { ProfileReferenceUnavailableError } from '../../core/profile-reference-authority.js';
import { mapToHl7IssueType } from '../../core/operation-outcome-issue-mapping.js';
import { ComplexTypeValidator } from '../complex-type-validator.js';

function makeSd(url: string, type: string, snapshotElements: StructureDefinition['snapshot']): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url,
    version: '1.0.0',
    name: url.split('/').pop() || type,
    status: 'draft',
    kind: 'complex-type',
    abstract: false,
    type,
    snapshot: snapshotElements,
  };
}

function makeStubLoader(profiles: Record<string, StructureDefinition>): StructureDefinitionLoader {
  return {
    loadProfile: async (url: string) => profiles[url.split('|')[0]] ?? null,
    loadReferencedProfile: async (url: string) => profiles[url.split('|')[0]] ?? null,
  } as unknown as StructureDefinitionLoader;
}

describe('ComplexTypeValidator multi-type.profile choice validation', () => {
  const addressBase = makeSd('http://hl7.org/fhir/StructureDefinition/Address', 'Address', {
    element: [
      { id: 'Address', path: 'Address' },
      { id: 'Address.use', path: 'Address.use', min: 0, max: '1', type: [{ code: 'code' }] },
      { id: 'Address.type', path: 'Address.type', min: 0, max: '1', type: [{ code: 'code' }] },
      { id: 'Address.text', path: 'Address.text', min: 0, max: '1', type: [{ code: 'string' }] },
      { id: 'Address.extension', path: 'Address.extension', min: 0, max: '*', type: [{ code: 'Extension' }] },
    ],
  });

  const addressUseRequired = makeSd('http://example.org/StructureDefinition/addr-use', 'Address', {
    element: [
      { id: 'Address', path: 'Address' },
      { id: 'Address.use', path: 'Address.use', min: 1, max: '1', type: [{ code: 'code' }] },
      { id: 'Address.type', path: 'Address.type', min: 0, max: '1', type: [{ code: 'code' }] },
    ],
  });

  const addressTypeRequired = makeSd('http://example.org/StructureDefinition/addr-type', 'Address', {
    element: [
      { id: 'Address', path: 'Address' },
      { id: 'Address.use', path: 'Address.use', min: 0, max: '1', type: [{ code: 'code' }] },
      { id: 'Address.type', path: 'Address.type', min: 1, max: '1', type: [{ code: 'code' }] },
    ],
  });

  const elementDef = {
    id: 'Patient.address',
    path: 'Patient.address',
    type: [{
      code: 'Address',
      profile: [addressUseRequired.url, addressTypeRequired.url],
    }],
  };

  it('passes when value conforms to either alternative profile', async () => {
    const loader = makeStubLoader({
      [addressBase.url]: addressBase,
      [addressUseRequired.url]: addressUseRequired,
      [addressTypeRequired.url]: addressTypeRequired,
    });
    const validator = new ComplexTypeValidator(loader);

    expect(await validator.validateComplexTypeSubElements({ use: 'home' }, elementDef, 'Patient.address[0]', 'http://example.org/p', undefined, 'R4')).toEqual([]);
    expect(await validator.validateComplexTypeSubElements({ type: 'both' }, elementDef, 'Patient.address[0]', 'http://example.org/p', undefined, 'R4')).toEqual([]);
  });

  it('reports choice summary plus candidate errors when neither cardinality choice matches', async () => {
    const loader = makeStubLoader({
      [addressBase.url]: addressBase,
      [addressUseRequired.url]: addressUseRequired,
      [addressTypeRequired.url]: addressTypeRequired,
    });
    const validator = new ComplexTypeValidator(loader);

    const issues = await validator.validateComplexTypeSubElements({ text: 'No use or type' }, elementDef, 'Patient.address[0]', 'http://example.org/p', undefined, 'R4');
    const errors = issues.filter(i => i.severity === 'error');
    expect(errors).toHaveLength(3);
    expect(errors[0].code).toBe('profile-type-profile-choice-unmatched');
    expect(errors[0].path).toBe('Patient.address[0]');
    expect(mapToHl7IssueType(errors[0].code)).toBe('structure');
    expect(errors[1].message).toContain('Address.use: minimum required = 1');
    expect(errors[2].message).toContain('Address.type: minimum required = 1');
  });

  it('evaluates datatype slicing constraints across alternative profiles', async () => {
    const extProfile = makeSd('http://example.org/StructureDefinition/simple-ext', 'Extension', {
      element: [
        { id: 'Extension', path: 'Extension' },
        { id: 'Extension.url', path: 'Extension.url', fixedUri: 'http://example.org/StructureDefinition/simple-ext' },
      ],
    });
    const makeSlicedAddress = (url: string) => makeSd(url, 'Address', {
      element: [
        { id: 'Address', path: 'Address' },
        {
          id: 'Address.extension',
          path: 'Address.extension',
          slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
        },
        {
          id: 'Address.extension:simpleExtension',
          path: 'Address.extension',
          sliceName: 'simpleExtension',
          min: 0,
          max: '1',
          type: [{ code: 'Extension', profile: [extProfile.url] }],
        },
      ],
    });

    const p1 = makeSlicedAddress('http://example.org/StructureDefinition/addr-slice-1');
    const p2 = makeSlicedAddress('http://example.org/StructureDefinition/addr-slice-2');
    const loader = makeStubLoader({
      [addressBase.url]: addressBase,
      [extProfile.url]: extProfile,
      [p1.url]: p1,
      [p2.url]: p2,
    });
    const validator = new ComplexTypeValidator(loader);

    const badAddress = {
      extension: [
        { url: extProfile.url, valueString: 'a' },
        { url: extProfile.url, valueString: 'b' },
      ],
    };
    const issues = await validator.validateComplexTypeSubElements(
      badAddress,
      { id: 'Person.address', path: 'Person.address', type: [{ code: 'Address', profile: [p1.url, p2.url] }] },
      'Person.address[0]',
      'http://example.org/person',
      undefined,
      'R4',
    );
    const errors = issues.filter(i => i.severity === 'error');
    expect(errors.length).toBeGreaterThanOrEqual(3);
    expect(errors[0].code).toBe('profile-type-profile-choice-unmatched');
    expect(errors[0].path).toBe('Person.address[0]');
    expect(errors.slice(1).every(e => e.path === 'Person.address[0]')).toBe(true);
  });

  it('evaluates datatype invariants across alternative profiles at child path', async () => {
    const humanNameBase = makeSd('http://hl7.org/fhir/StructureDefinition/HumanName', 'HumanName', {
      element: [
        { id: 'HumanName', path: 'HumanName' },
        { id: 'HumanName.given', path: 'HumanName.given', min: 0, max: '*', type: [{ code: 'string' }] },
      ],
    });
    const name1 = makeSd('http://example.org/StructureDefinition/inv-name1', 'HumanName', {
      element: [
        { id: 'HumanName', path: 'HumanName' },
        {
          id: 'HumanName.given',
          path: 'HumanName.given',
          constraint: [
            { key: 'test1', severity: 'error', human: 'Always fail', expression: 'false' },
          ],
        },
      ],
    });
    const name2 = makeSd('http://example.org/StructureDefinition/inv-name2', 'HumanName', {
      element: [
        { id: 'HumanName', path: 'HumanName' },
        {
          id: 'HumanName.given',
          path: 'HumanName.given',
          constraint: [
            { key: 'test2', severity: 'error', human: 'Always fail', expression: 'false or false' },
          ],
        },
      ],
    });
    const loader = makeStubLoader({
      [humanNameBase.url]: humanNameBase,
      [name1.url]: name1,
      [name2.url]: name2,
    });
    const validator = new ComplexTypeValidator(loader);

    const issues = await validator.validateComplexTypeSubElements(
      { family: 'Doe', given: ['Jane'] },
      { id: 'Patient.name', path: 'Patient.name', type: [{ code: 'HumanName', profile: [name1.url, name2.url] }] },
      'Patient.name[0]',
      'http://example.org/patient',
      undefined,
      'R4',
    );
    const errors = issues.filter(i => i.severity === 'error');
    expect(errors).toHaveLength(3);
    expect(errors[0].code).toBe('profile-type-profile-choice-unmatched');
    expect(errors[0].path).toBe('Patient.name[0]');
    expect(errors[1].path).toBe('Patient.name[0].given[0]');
    expect(errors[2].path).toBe('Patient.name[0].given[0]');
  });

  it('fails open when any alternative profile cannot be loaded', async () => {
    const loader = makeStubLoader({
      [addressBase.url]: addressBase,
      [addressUseRequired.url]: addressUseRequired,
    });
    const validator = new ComplexTypeValidator(loader);

    const issues = await validator.validateComplexTypeSubElements(
      { text: 'Missing use and missing second profile' },
      elementDef,
      'Patient.address[0]',
      'http://example.org/p',
      undefined,
      'R4',
    );
    expect(issues.filter(i => i.severity === 'error')).toEqual([]);
  });

  it('generates snapshots for differential-only alternative profiles and warns on multiple matches', async () => {
    const diffUse: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/diff-addr-use',
      version: '1.0.0',
      name: 'DiffAddrUse',
      status: 'draft',
      kind: 'complex-type',
      abstract: false,
      type: 'Address',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Address',
      derivation: 'constraint',
      differential: { element: [{ id: 'Address.use', path: 'Address.use', min: 1 }] },
    };
    const diffType: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/diff-addr-type',
      version: '1.0.0',
      name: 'DiffAddrType',
      status: 'draft',
      kind: 'complex-type',
      abstract: false,
      type: 'Address',
      baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Address',
      derivation: 'constraint',
      differential: { element: [{ id: 'Address.type', path: 'Address.type', min: 1 }] },
    };
    const loader = makeStubLoader({
      [addressBase.url]: addressBase,
      [diffUse.url]: diffUse,
      [diffType.url]: diffType,
    });
    const validator = new ComplexTypeValidator(loader);
    const diffElementDef = {
      id: 'Patient.address',
      path: 'Patient.address',
      type: [{ code: 'Address', profile: [diffUse.url, diffType.url] }],
    };

    const neitherIssues = await validator.validateComplexTypeSubElements(
      { text: 'Neither' },
      diffElementDef,
      'Patient.address[0]',
      'http://example.org/p',
      undefined,
      'R4',
    );
    const neitherErrors = neitherIssues.filter(i => i.severity === 'error');
    expect(neitherErrors).toHaveLength(3);
    expect(neitherErrors[0].code).toBe('profile-type-profile-choice-unmatched');

    const bothIssues = await validator.validateComplexTypeSubElements(
      { use: 'home', type: 'postal' },
      diffElementDef,
      'Patient.address[0]',
      'http://example.org/p',
      undefined,
      'R4',
    );
    expect(bothIssues.filter(i => i.severity === 'error')).toEqual([]);
    const warnings = bothIssues.filter(i => i.severity === 'warning');
    expect(warnings).toHaveLength(1);
    expect(warnings[0].code).toBe('profile-type-profile-choice-multiple');
    expect(warnings[0].path).toBe('Patient.address[0]');
    expect(mapToHl7IssueType(warnings[0].code)).toBe('structure');
  });

  it('reports Unknown profile for an unresolved non-core single type.profile on a complex element (Fix #58)', async () => {
    const loader = makeStubLoader({
      'http://hl7.org/fhir/StructureDefinition/Meta': makeSd(
        'http://hl7.org/fhir/StructureDefinition/Meta', 'Meta', { element: [{ id: 'Meta', path: 'Meta' }] },
      ),
      'http://example.org/StructureDefinition/known-meta': makeSd(
        'http://example.org/StructureDefinition/known-meta', 'Meta', { element: [{ id: 'Meta', path: 'Meta' }] },
      ),
    });
    const validator = new ComplexTypeValidator(loader);

    const unresolvedIssues = await validator.validateComplexTypeSubElements(
      { profile: ['http://example.org/StructureDefinition/missing-meta'] },
      { id: 'Organization.meta', path: 'Organization.meta', type: [{ code: 'Meta', profile: ['http://example.org/StructureDefinition/missing-meta'] }] },
      'Organization.meta',
      'http://example.org/org',
      undefined,
      'R4',
    );
    const errors = unresolvedIssues.filter(i => i.severity === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].code).toBe('profile-type-profile-not-found');
    expect(errors[0].path).toBe('Organization.meta');
    expect(mapToHl7IssueType(errors[0].code)).toBe('structure');

    const resolvedIssues = await validator.validateComplexTypeSubElements(
      { profile: ['http://example.org/StructureDefinition/known-meta'] },
      { id: 'Organization.meta', path: 'Organization.meta', type: [{ code: 'Meta', profile: ['http://example.org/StructureDefinition/known-meta'] }] },
      'Organization.meta',
      'http://example.org/org',
      undefined,
      'R4',
    );
    expect(resolvedIssues.filter(i => i.code === 'profile-type-profile-not-found')).toEqual([]);
  });

  it('resolves single type.profile through the owning parent StructureDefinition and skips HL7 base profiles', async () => {
    const parentSd = makeSd('http://example.org/StructureDefinition/parent-org', 'Organization', {
      element: [{ id: 'Organization', path: 'Organization' }],
    });
    const loadProfileCalls: string[] = [];
    const loadReferencedCalls: Array<{ url: string; parentUrl?: string }> = [];
    const loader = {
      loadProfile: async (url: string) => {
        loadProfileCalls.push(url);
        return null;
      },
      loadReferencedProfile: async (url: string, parent: StructureDefinition) => {
        loadReferencedCalls.push({ url, parentUrl: parent.url });
        if (url === 'http://example.org/StructureDefinition/scoped-meta|2.0.0') {
          return makeSd('http://example.org/StructureDefinition/scoped-meta', 'Meta', {
            element: [{ id: 'Meta', path: 'Meta' }],
          });
        }
        return null;
      },
    } as unknown as StructureDefinitionLoader;

    const validator = new ComplexTypeValidator(loader);

    const parentScopedIssues = await validator.validateComplexTypeSubElements(
      { profile: ['http://example.org/StructureDefinition/scoped-meta'] },
      {
        id: 'Organization.meta',
        path: 'Organization.meta',
        type: [{ code: 'Meta', profile: ['http://example.org/StructureDefinition/scoped-meta|2.0.0'] }],
      },
      'Organization.meta',
      parentSd.url,
      parentSd,
      'R4',
    );
    expect(parentScopedIssues.filter(i => i.code === 'profile-type-profile-not-found')).toEqual([]);
    expect(loadReferencedCalls).toEqual([{
      url: 'http://example.org/StructureDefinition/scoped-meta|2.0.0',
      parentUrl: parentSd.url,
    }]);

    const missingParentScopedIssues = await validator.validateComplexTypeSubElements(
      { profile: ['http://example.org/StructureDefinition/unknown-scoped-meta'] },
      {
        id: 'Organization.meta',
        path: 'Organization.meta',
        type: [{ code: 'Meta', profile: ['http://example.org/StructureDefinition/unknown-scoped-meta|2.0.0'] }],
      },
      'Organization.meta',
      parentSd.url,
      parentSd,
      'R4',
    );
    expect(missingParentScopedIssues).toEqual([
      expect.objectContaining({
        code: 'profile-type-profile-not-found',
        path: 'Organization.meta',
        resourceType: 'Organization',
        severity: 'error',
        message: 'Unknown profile http://example.org/StructureDefinition/unknown-scoped-meta|2.0.0',
      }),
    ]);

    loadProfileCalls.length = 0;
    loadReferencedCalls.length = 0;
    const baseIssues = await validator.validateComplexTypeSubElements(
      {},
      {
        id: 'Organization.meta',
        path: 'Organization.meta',
        type: [{ code: 'Meta', profile: ['http://hl7.org/fhir/StructureDefinition/Meta'] }],
      },
      'Organization.meta',
      parentSd.url,
      parentSd,
      'R4',
    );
    expect(baseIssues.filter(i => i.code === 'profile-type-profile-not-found')).toEqual([]);
    expect(loadReferencedCalls).toEqual([]);
  });

  it('preserves profile-reference-unavailable when single type.profile fails due to a missing dependency', async () => {
    const parentSd = makeSd('http://example.org/StructureDefinition/parent-org', 'Organization', {
      element: [{ id: 'Organization', path: 'Organization' }],
    });
    const loader = {
      loadProfile: async () => null,
      loadReferencedProfile: async (url: string) => {
        throw new ProfileReferenceUnavailableError({
          canonical: url,
          source: { name: 'example.parent', version: '1.0.0' },
          dependency: { name: 'example.missing-dep', version: '1.0.0' },
          cause: 'dependency-missing',
        });
      },
    } as unknown as StructureDefinitionLoader;

    const validator = new ComplexTypeValidator(loader);
    const issues = await validator.validateComplexTypeSubElements(
      { profile: ['http://example.org/StructureDefinition/dep-meta'] },
      {
        id: 'Organization.meta',
        path: 'Organization.meta',
        type: [{ code: 'Meta', profile: ['http://example.org/StructureDefinition/dep-meta'] }],
      },
      'Organization.meta',
      parentSd.url,
      parentSd,
      'R4',
    );

    expect(issues.filter(i => i.code === 'profile-type-profile-not-found')).toEqual([]);
    expect(issues).toEqual([
      expect.objectContaining({
        code: 'profile-reference-unavailable',
        severity: 'information',
        path: 'Organization.meta',
        details: expect.objectContaining({
          validationComplete: false,
          validationStatus: 'incomplete',
          cause: 'dependency-missing',
        }),
      }),
    ]);
  });
});
