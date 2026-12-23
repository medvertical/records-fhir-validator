import declaration from '../__fixtures__/slicing-profile-resolver-contracts.json';
import { describe, expect, it } from 'vitest';
import { resolveFhirSegmentElement, resolveFhirSegmentValue } from '../../core/fhir-primitive-sidecar.js';
import { getFhirPathModel } from '../../core/fhirpath-context.js';
import type { ElementDefinition, StructureDefinition } from '../../core/structure-definition-types.js';
import { exerciseResolverContract, type ResolverContract } from '../__fixtures__/slicing-profile-resolver-contract.js';
import { ConstraintValidator } from '../constraint-validator.js';
import { hasDirectDiscriminatorEvidence } from '../slice-discriminator-constraints';
import { matchPatternDiscriminator } from '../slice-discriminator-value-matchers';
import { matchDiscriminator } from '../slice-fhirpath-function';
import { mergeAncestorTypeProfileSliceMetadata } from '../slice-info-inheritance';
import type { SliceDefinition } from '../slice-preparation-scope.js';
import { matchTypeDiscriminator, typeCodeMatchesValue } from '../slice-type-discriminator.js';
import { codingMatchesBindingCodes, inferType, matchesPattern } from '../slice-utils';
import { validateSliceTypeProfileConstraints } from '../slicing-content-rules.js';
import { assessSlicingVerifiability } from '../slicing-resolved-validation';
import { SlicingValidator } from '../slicing-validator.js';

describe("slice-ancestor-identity", () => {
  const url = 'http://example.org/StructureDefinition/attributes';
  const elements: ElementDefinition[] = [
    { id: 'Extension', path: 'Extension' },
    { id: 'Extension.extension:market', path: 'Extension.extension', sliceName: 'market' },
    { id: 'Extension.extension:market.extension:key', path: 'Extension.extension.extension', sliceName: 'key' },
    { id: 'Extension.extension:market.extension:key.value[x].coding', path: 'Extension.extension.extension.value[x].coding', min: 1 },
    { id: 'Extension.extension:autidem', path: 'Extension.extension', sliceName: 'autidem' },
    { id: 'Extension.extension:autidem.extension:key', path: 'Extension.extension.extension', sliceName: 'key',
      type: [{ code: 'Extension' }] },
  ];
  const definition: StructureDefinition = { resourceType: 'StructureDefinition', url, name: 'Attributes',
    status: 'active', kind: 'complex-type', abstract: false, type: 'Extension', snapshot: { element: elements } };

  async function inherited(branch: string) {
    const root: ElementDefinition = { id: 'Invoice.lineItem.extension:attributes', path: 'Invoice.lineItem.extension',
      type: [{ code: 'Extension', profile: [url] }] };
    const element: ElementDefinition = { id: `${root.id}.extension:${branch}.extension:key`,
      path: 'Invoice.lineItem.extension.extension.extension', sliceName: 'key' };
    const input = { element, elements: [root, element], elementPath: element.path,
      sliceDef: { path: element.path, sliceName: 'key', min: 1, max: '1' },
      childPatterns: new Map<string, unknown>(), childFixed: new Map<string, unknown>(),
      childMin: new Map<string, number>(), childTypes: new Map<string, Array<{ code: string }>>(),
      resolver: async () => definition };
    await mergeAncestorTypeProfileSliceMetadata(input);return input;
  }
  describe('ancestor slice identity', () => {
    it('does not inherit a sibling branch coding minimum just because its leaf slice has the same name', async () => {
      expect((await inherited('autidem')).childMin.has('value[x].coding')).toBe(false);
    });
    it('retains the coding requirement for the actual CodeableConcept branch', async () => {
      expect((await inherited('market')).childMin.get('value[x].coding')).toBe(1);
    });
  });
});

describe("slice-binding-primitive-code", () => {
  // MHD ProvideDocumentBundle slices Bundle.entry with a value discriminator on
  // request.method (a primitive `code`); slices like Folders/Patient carry no
  // fixed/pattern there, only a required binding, which per the discriminator
  // rules decides the match.
  function provideBundleSlice(
    sliceName: string,
    bindingCodes: Set<string>,
  ): SliceDefinition {
    return {
      sliceName,
      path: 'Bundle.entry',
      min: 0,
      max: '*',
      discriminator: [{ type: 'value', path: 'request.method' }],
      childBindingValueSets: new Map([
        ['request.method', 'https://profiles.ihe.net/ITI/MHD/ValueSet/MHDprovideFolderActions'],
      ]),
      childBindingCodes: new Map([['request.method', bindingCodes]]),
    };
  }

  describe('value discriminator on primitive code via required binding', () => {
    const discriminator = { type: 'value', path: 'request.method' } as const;

    it('matches when the primitive code is in the binding expansion', () => {
      const slice = provideBundleSlice('Folders', new Set([
        'http://hl7.org/fhir/http-verb|POST', 'POST',
        'http://hl7.org/fhir/http-verb|PUT', 'PUT',
      ]));

      expect(matchDiscriminator(
        { resource: { resourceType: 'List' }, request: { method: 'POST', url: 'List' } },
        slice,
        discriminator,
        null,
        matchesPattern,
        codingMatchesBindingCodes,
      )).toBe(true);
    });

    it('does not match a primitive code outside the binding expansion', () => {
      const slice = provideBundleSlice('Folders', new Set([
        'http://hl7.org/fhir/http-verb|POST', 'POST',
        'http://hl7.org/fhir/http-verb|PUT', 'PUT',
      ]));

      expect(matchDiscriminator(
        { resource: { resourceType: 'List' }, request: { method: 'DELETE', url: 'List/1' } },
        slice,
        discriminator,
        null,
        matchesPattern,
        codingMatchesBindingCodes,
      )).toBe(false);
    });

    it('matches system-qualified expansion entries on their code part', () => {
      const slice = provideBundleSlice('Patient', new Set([
        'http://hl7.org/fhir/http-verb|PUT',
      ]));

      expect(matchDiscriminator(
        { resource: { resourceType: 'Patient' }, request: { method: 'PUT', url: 'Patient/1' } },
        slice,
        discriminator,
        null,
        matchesPattern,
        codingMatchesBindingCodes,
      )).toBe(true);
    });
  });
});

describe("slice-choice-value-type", () => {
  describe('the type of a choice value found below repeating parents', () => {
    // Da Vinci PCT slices ExplanationOfBenefit.benefitBalance.financial.allowed[x]
    // by type; a Money carries no shape of its own to tell it by.
    it('is the one its property names, on the caller\'s own object', () => {
      const financial = { allowedMoney: { value: 1, currency: 'USD' }, usedUnsignedInt: 2 };
      const allowed = resolveFhirSegmentValue(financial, 'allowed[x]');

      expect(allowed).toBe(financial.allowedMoney);
      expect(inferType(allowed)).toBe('Money');
      expect(typeCodeMatchesValue('Money', inferType(allowed), allowed)).toBe(true);
      expect(typeCodeMatchesValue('string', inferType(allowed), allowed)).toBe(false);
      expect(inferType(resolveFhirSegmentValue(financial, 'used[x]'))).toBe('integer');
    });

    // KBV's Impfpass slices doseNumber[x] by type and requires a
    // data-absent-reason on doseNumberString, carried beside the value.
    it('is read with the primitive\'s sidecar where the element\'s children come next', () => {
      const extension = [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }];
      const applied = { doseNumberString: 'unknown', _doseNumberString: { extension } };
      const node = resolveFhirSegmentElement(applied, 'doseNumber[x]');

      expect(resolveFhirSegmentValue(node, 'extension')).toEqual(extension);
      expect(inferType(node)).toBe('string');
      expect(resolveFhirSegmentElement({ doseNumberString: 'unknown' }, 'doseNumber[x]')).toBe('unknown');
    });
  });
});

describe("slice-domain-resource-type-inheritance", () => {
  const domainSlice: SliceDefinition = {
    sliceName: 'admitted', path: 'Bundle.entry', min: 1, max: '*', type: [{ code: 'BackboneElement' }],
    childTypes: new Map([['resource', [{ code: 'DomainResource' }]]]),
  };

  // These model witnesses classify resource kinds; they do not attest a selected release/profile.
  describe('DomainResource type discriminator inheritance', () => {
    it.each(['R4', 'R5'] as const)('admits concrete domain kinds corroborated by %s ancestry', family => {
      const parents = getFhirPathModel(family).type2Parent as Record<string, string | undefined>;
      for (const resourceType of ['Patient', 'CodeSystem', 'ValueSet']) {
        const ancestry: string[] = [];
        for (let parent = parents[resourceType]; parent; parent = parents[parent]) ancestry.push(parent);
        expect(ancestry).toContain('DomainResource');
        const value = { resourceType };
        expect(typeCodeMatchesValue('DomainResource', inferType(value), value)).toBe(true);
        expect(matchTypeDiscriminator({ resource: value }, domainSlice, 'resource')).toBe(true);
      }
    });

    it.each(['Bundle', 'Parameters', 'Binary', 'Resource', 'DomainResource', 'CanonicalResource', 'MetadataResource', 'UnknownSyntheticType', 'Identifier', 'Signature'])('does not attest %s as a concrete DomainResource', resourceType => {
      const value = { resourceType };
      expect(typeCodeMatchesValue('DomainResource', inferType(value), value)).toBe(false);
      expect(matchTypeDiscriminator({ resource: value }, domainSlice, 'resource')).toBe(false);
    });

    it.each([{}, { id: 'synthetic', extension: [{ url: 'http://example.test/ext', valueString: 'synthetic' }] }])('does not attest markerless element %j', value => {
      expect(typeCodeMatchesValue('DomainResource', inferType(value), value)).toBe(false);
    });

    it('retains explicit conflicting inference', () => {
      expect(typeCodeMatchesValue('DomainResource', 'Coding', { resourceType: 'Patient' })).toBe(false);
    });

    it('retains stronger choice evidence against a resource marker', () => {
      const value = resolveFhirSegmentValue({ valueCoding: { resourceType: 'Patient' } }, 'value[x]');
      expect(inferType(value)).toBe('Coding');
      expect(typeCodeMatchesValue('DomainResource', inferType(value), value)).toBe(false);
      expect(matchTypeDiscriminator({ resource: value }, domainSlice, 'resource')).toBe(false);
    });
  });
});

describe("slicing-direct-profile-resource-applicability", () => {
  const canonical=(name:string)=>`https://example.org/StructureDefinition/direct-applicability-${name}`;
  async function run(kind:'datatype'|'resource',sequence:string[]) {
    const type=kind==='datatype'?'Organization':'Patient';
    const path=type+(kind==='datatype'?'.identifier':'.contained');
    const targetType=kind==='datatype'?'Identifier':'Patient';
    const names=kind==='datatype'?['A','B']:['A'];
    const profile:StructureDefinition={resourceType:'StructureDefinition',url:canonical('host'),name:'ApplicabilityHost',status:'active',kind:'resource',abstract:false,type,fhirVersion:'4.0.1',snapshot:{element:[
      {id:type,path:type,min:0,max:'*'},
      {id:path,path,min:0,max:'*',type:[{code:kind==='datatype'?'Identifier':'Resource'}],slicing:{discriminator:[{type:'profile',path:'$this'}],rules:'closed'}},
      ...names.map(name=>({id:path+':'+name,path,sliceName:name,min:name==='A'?1:0,max:'1',type:[{code:kind==='datatype'?'Identifier':'Resource',profile:[canonical(name)]}]})),
    ]}};
    const definitions=new Map<string,StructureDefinition>(names.map(name=>[canonical(name),{resourceType:'StructureDefinition',url:canonical(name),name:'ApplicabilityTarget'+name,status:'active',kind:kind==='datatype'?'complex-type':'resource',abstract:false,type:targetType,fhirVersion:'4.0.1',snapshot:{element:[{id:targetType,path:targetType,min:0,max:'*'},...(kind==='datatype'?[{id:'Identifier.system',path:'Identifier.system',min:1,max:'1',fixedUri:'urn:direct:'+name}]:[])]}}]));
    const values=sequence.map(name=>kind==='datatype'?{system:'urn:direct:'+name,value:'normative'}:{resourceType:name});
    const resource={resourceType:type,[kind==='datatype'?'identifier':'contained']:values};
    let callbackCalls=0;
    const validator=new SlicingValidator({valueSetLoader:{loadValueSet:async()=>null}});
    validator.setTypeProfileResolver(async requested=>definitions.get(requested)??null);
    const issues=await validator.validateSlicing(values,path,profile,null,path,'R4',resource,path,async()=>{callbackCalls++;return undefined;});
    return {callbackCalls,incomplete:issues.some(issue=>typeof issue.details==='object'&&issue.details?.validationComplete===false),min:issues.some(issue=>issue.code==='profile-slice-min-cardinality'),closed:issues.some(issue=>issue.code==='profile-slice-closed-unmatched'),max:issues.some(issue=>issue.code==='profile-slice-max-cardinality')};
  }
  it('preserves Identifier fixed-system datatype membership with a resource-only callback',async()=>{expect(await run('datatype',['A'])).toEqual({callbackCalls:0,incomplete:false,min:false,closed:false,max:false});});
  it('preserves a complete mixed Identifier datatype group',async()=>{expect(await run('datatype',['A','B'])).toEqual({callbackCalls:0,incomplete:false,min:false,closed:false,max:false});});
  it('retains Resource $this uncertainty beside a known negative Resource',async()=>{expect(await run('resource',['Patient','Observation'])).toEqual({callbackCalls:1,incomplete:true,min:false,closed:true,max:false});});
});

describe("slicing-missing-discriminator-path", () => {
  const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
  const slice = (constraint: Partial<SliceDefinition>): SliceDefinition => ({
    sliceName: 'loinc', path: 'Observation.code.coding', min: 1, max: '1', ...constraint,
  });

  describe('missing pattern discriminator paths', () => {
    it.each(['pattern', 'fixed'] as const)('does not treat an absent child of %s as discriminator evidence', kind => {
      const definition = slice({ [kind]: { system: 'http://loinc.org', code: '96825-5' } });
      expect(hasDirectDiscriminatorEvidence(definition, 'coding')).toBe(false);
      expect(hasDirectDiscriminatorEvidence(definition, 'system')).toBe(true);
    });

    it('does not assign a Coding to every slice when the discriminator names a missing coding child', () => {
      const definition = slice({ pattern: { system: 'http://loinc.org', code: '96825-5' } });
      expect(matchPatternDiscriminator({ system: 'http://loinc.org', code: '96825-5' },
        definition, 'coding', same, () => false)).toBe(false);
      expect(matchPatternDiscriminator({ system: 'http://loinc.org', code: '96825-5' },
        definition, '$this', same, () => false)).toBe(true);
    });

    it('keeps missing child metadata incomplete instead of proving ambiguous matches or cardinality failures', () => {
      const assessment = assessSlicingVerifiability({
        slices: [slice({ pattern: { system: 'http://loinc.org' } }),
          { ...slice({ pattern: { system: 'http://snomed.info/sct' } }), sliceName: 'sct' }],
        slicing: { rules: 'closed', discriminator: [{ type: 'pattern', path: 'coding' }] },
        elementPath: 'Observation.code.coding',
      });
      expect(assessment.blockingIssues).toEqual([expect.objectContaining({
        code: 'profile-slice-validation-incomplete', severity: 'information',
        details: expect.objectContaining({ validationComplete: false }),
      })]);
    });

    it.each([false, 0] as const)('retains the valid primitive constraint %s without matching other values', value => {
      const definition = slice({ pattern: value });
      expect(hasDirectDiscriminatorEvidence(definition, '$this')).toBe(true);
      expect(matchPatternDiscriminator(value, definition, '$this', same, () => false)).toBe(true);
      expect(matchPatternDiscriminator('different', definition, '$this', same, () => false)).toBe(false);
      expect(hasDirectDiscriminatorEvidence(slice({ fixed: value }), '$this')).toBe(true);
    });
  });
});

describe("slicing-profile-resolver-identity", () => {
  describe('Invocation-local post-resolve PROFILE identity', () => {
    it.each(declaration.cases as ResolverContract[])('$id', async contract => {
      const result = await exerciseResolverContract(contract);
      for (const [index, row] of result.rows.entries()) {
        expect(row.observed).toMatchObject(index === 0
          ? contract.expected ?? contract.expectedFirst ?? {} : contract.expectedSecond ?? {});
        expect(result.lookups.filter(([, family]) => family === row.family)
          .every(([canonical, , source]) => canonical === 'https://example.test/StructureDefinition/G4Target|2'
            && source === 'https://example.test/StructureDefinition/G4Target-host')).toBe(true);
      }
    });
  });
});

describe("slicing-type-profile-constraint-scope", () => {
  const profile: StructureDefinition = {
    resourceType: 'StructureDefinition', url: 'https://example.org/benefit', name: 'Benefit',
    status: 'active', kind: 'complex-type', abstract: false, type: 'Extension',
    snapshot: { element: [
      { id: 'Extension', path: 'Extension' },
      { id: 'Extension.extension', path: 'Extension.extension', slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' } },
      { id: 'Extension.extension:quote', path: 'Extension.extension', sliceName: 'quote', type: [{ code: 'Extension' }] },
      { id: 'Extension.extension:quote.url', path: 'Extension.extension.url', fixedUri: 'quote' },
      { id: 'Extension.extension:quote.value[x]', path: 'Extension.extension.value[x]', type: [{ code: 'unsignedInt' }], constraint: [{
        key: 'unsignedInt-percentage-1', severity: 'error', human: 'Percentage must be between 0 and 100',
        expression: '($this >= 0) and ($this <= 100)',
      }] },
      { id: 'Extension.extension:eligible', path: 'Extension.extension', sliceName: 'eligible', type: [{ code: 'Extension' }] },
      { id: 'Extension.extension:eligible.url', path: 'Extension.extension.url', fixedUri: 'eligible' },
      { id: 'Extension.extension:eligible.value[x]', path: 'Extension.extension.value[x]', type: [{ code: 'boolean' }] },
    ] },
  };

  describe('invariants in a profiled extension slice', () => {
    it.each([50, 101])('applies percentage constraints only to the quote slice (%s)', async percentage => {
      const issues = await validateSliceTypeProfileConstraints({ url: profile.url, extension: [
        { url: 'eligible', valueBoolean: false }, { url: 'quote', valueUnsignedInt: percentage },
      ] }, {
        sliceName: 'benefit', path: 'Coverage.extension', min: 0, max: '1',
        type: [{ code: 'Extension', profile: [profile.url] }],
      }, 'Coverage.extension[0]', 'R4', async () => profile, new ConstraintValidator());
      expect(issues).toHaveLength(percentage <= 100 ? 0 : 1);
      if (percentage > 100) expect(issues[0]).toMatchObject({ severity: 'error', path: 'Coverage.extension[0].extension[1].valueUnsignedInt' });
    });
  });
});
