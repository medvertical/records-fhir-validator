import fixture from '../__fixtures__/slicing-mii-2027-sofa-ballot3-metadata.json';
import core from './fixtures/core-contact-codesystem.json';
import hl7 from './fixtures/hl7-format-valueset.json';
import ihe from './fixtures/ihe-property-codesystem.json';
import published from './fixtures/ips-contact-codesystem.json';
import publishedValueSet from './fixtures/ips-contact-valueset.json';
import participation from './fixtures/participation-property-codesystem.json';
import collision from './fixtures/uk-property-filter-collision.json';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateNoNullValues, validatePrimitiveSidecarArrayAlignment } from '../../core/executors/structural-primitive-sanity-rules';
import { buildCodeSystemResultIssues } from '../../core/executors/terminology-code-system-result-issues.js';
import type { StructureDefinition } from '../../core/structure-definition-types';
import { getProfileSource, setProfileSource } from '../../persistence/profile-source.js';
import { AttachmentValidator, checkAttachmentHasContent } from '../attachment-validator';
import { validateBundleFullUrls } from '../bundle-entry-rules';
import { validateChoiceTypeProperties } from '../choice-type-property-validator';
import { ConstraintValidator } from '../constraint-validator';
import { assessSelectedNamedMembership, canAssertNamedCodeRejection, findImportedInventoryConcept, importedNamedCodeRejection, isImportedNamedCodeRejection, parseMixedNamedInventory, type ActualSelectedScope } from '../imported-terminology-inventory.js';
import { resourceSpecificConstraintsValidator } from '../resource-specific-constraints-validator';
import { SecurityValidator } from '../../validators/security-validator';
import { extractSlicingInfo } from '../slice-info-extractor';
import { SlicingValidator } from '../slicing-validator';
import { TerminologyApiClient } from '../terminology-api-client.js';
import { validateDecimalRange } from '../terminology-server-capabilities-probe';
import { TypeValidator } from '../type-validator';
import { universalConstraintsValidator } from '../universal-constraints-validator';
import { ValueSetCache } from '../valueset-cache.js';
import { createEmptyTerminologyDiagnostics, resolveVersionedLocalBinding } from '../valueset-code-binding-subresolvers.js';
import { resolveValueSetCodeBinding } from '../valueset-compose-filter-validator.js';
import { ValueSetPackageResourceAccess } from '../valueset-package-resource-access.js';
import { conceptFilterMembership } from '../valueset-package-search.js';
import type { CodeBindingOutcome, CodeSystem, CodeSystemConcept, ValueSet, ValueSetComposeInclude } from '../valueset-types.js';
import { ValueSetValidator } from '../valueset-validator.js';

describe("attachment-validator", () => {
  describe('AttachmentValidator', () => {
    const validator = new AttachmentValidator();

    it('reports mismatched decoded size and SHA-1 hash', () => {
      const data = Buffer.from('attachment bytes').toString('base64');
      const resource = {
        resourceType: 'DocumentReference',
        content: [{
          attachment: {
            contentType: 'text/plain',
            data,
            size: 999,
            hash: Buffer.alloc(20, 1).toString('base64'),
          },
        }],
      };

      const issues = validator.validate(resource);

      expect(issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          code: 'structural-attachment-size-mismatch',
          severity: 'error',
          path: 'DocumentReference.content[0].attachment',
        }),
        expect.objectContaining({
          code: 'structural-attachment-hash-mismatch',
          severity: 'error',
          path: 'DocumentReference.content[0].attachment',
          details: expect.objectContaining({ hashAlgorithm: 'SHA-1' }),
        }),
      ]));
    });

    it('accepts matching size and SHA-1 hash', () => {
      const bytes = Buffer.from('attachment bytes');
      const resource = {
        resourceType: 'DocumentReference',
        content: [{
          attachment: {
            contentType: 'text/plain',
            data: bytes.toString('base64'),
            size: bytes.length,
            hash: createHash('sha1').update(bytes).digest('base64'),
          },
        }],
      };

      expect(validator.validate(resource)).toHaveLength(0);
    });

    // Whitespace-wrapped base64 in Attachment.data is warned by the base64Binary
    // primitive check rather than rejected as invalid base64 by Attachment decoding.
    it('accepts whitespace-wrapped valid base64 in attachment data and validates R5 string size', () => {
      const bytes = Buffer.from('Hello wrapped attachment!', 'utf8');
      const wrapped = `${bytes.toString('base64').slice(0, 12)}\r\n${bytes.toString('base64').slice(12)}`;
      const hash = createHash('sha1').update(bytes).digest('base64');
      const media = {
        resourceType: 'Media',
        content: { contentType: 'text/plain', data: wrapped, size: String(bytes.length), hash },
      };
      const badSize = {
        resourceType: 'Media',
        content: { contentType: 'text/plain', data: wrapped, size: '999', hash },
      };

      expect(validator.validate(media)).toEqual([]);
      expect(validator.validate(badSize)).toEqual([expect.objectContaining({
        code: 'structural-attachment-size-mismatch',
        severity: 'error',
        path: 'Media.content',
      })]);
    });

    it('terminates safely for cyclic object graphs', () => {
      const resource: Record<string, unknown> = { resourceType: 'DocumentReference' };
      resource.self = resource;

      expect(validator.validate(resource)).toEqual([]);
    });

    it('warns for a presentedForm attachment with neither data nor url', () => {
      const resource = {
        resourceType: 'DiagnosticReport',
        presentedForm: [{ title: 'Befundbericht' }],
      };

      const issues = validator.validate(resource);

      expect(issues).toEqual([
        expect.objectContaining({
          code: 'attachment-no-content',
          severity: 'warning',
          path: 'DiagnosticReport.presentedForm[0]',
        }),
      ]);
    });

    it('does not warn when a content-less attachment carries contentType or language', () => {
      const resource = {
        resourceType: 'DiagnosticReport',
        presentedForm: [
          { contentType: 'application/pdf', title: 'x' },
          { language: 'de', title: 'y' },
        ],
      };

      expect(validator.validate(resource)).toHaveLength(0);
    });

    it('does not warn for empty attachments or ones stating why their content is absent', () => {
      const resource = {
        resourceType: 'DiagnosticReport',
        presentedForm: [{
          extension: [{
            url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason',
            valueCode: 'masked',
          }],
        }, {}],
      };

      expect(validator.validate(resource)).toHaveLength(0);
    });

    it('warns for an attachment that carries only other extensions', () => {
      const resource = {
        resourceType: 'DiagnosticReport',
        presentedForm: [{
          extension: [{ url: 'http://example.org/fhir/StructureDefinition/rendering', valueCode: 'print' }],
        }],
      };

      expect(validator.validate(resource)).toEqual([
        expect.objectContaining({ code: 'attachment-no-content', path: 'DiagnosticReport.presentedForm[0]' }),
      ]);
    });

    it('counts a content element carried only by its extensions as present', () => {
      const attachment = {
        title: 'Scanned report',
        _contentType: { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }] },
      };

      expect(checkAttachmentHasContent(attachment, 'DiagnosticReport.presentedForm[0]')).toBeNull();
      expect(checkAttachmentHasContent({ title: 'Scanned report' }, 'DiagnosticReport.presentedForm[0]'))
        .toEqual(expect.objectContaining({ code: 'attachment-no-content', severity: 'warning' }));
    });

    it('reports att-1 when data is present without contentType', () => {
      const resource = {
        resourceType: 'DiagnosticReport',
        presentedForm: [{ data: 'aGk=' }],
      };

      const issues = validator.validate(resource);

      expect(issues).toEqual([
        expect.objectContaining({
          code: 'attachment-att1-violation',
          severity: 'error',
          path: 'DiagnosticReport.presentedForm[0]',
          details: expect.objectContaining({ constraintKey: 'att-1' }),
        }),
      ]);
    });

    it('reports att-1 for choice-typed attachment elements', () => {
      const resource = {
        resourceType: 'Communication',
        payload: [{ contentAttachment: { data: 'aGk=', title: 'note' } }],
      };

      const issues = validator.validate(resource);

      expect(issues).toEqual([
        expect.objectContaining({
          code: 'attachment-att1-violation',
          path: 'Communication.payload[0].contentAttachment',
        }),
      ]);
    });

    it('accepts an attachment with url and contentType', () => {
      const resource = {
        resourceType: 'DiagnosticReport',
        presentedForm: [{
          contentType: 'application/pdf',
          url: 'https://example.org/report.pdf',
        }],
      };

      expect(validator.validate(resource)).toHaveLength(0);
    });

    it('does not misread backbone elements named like attachment containers', () => {
      const resource = {
        resourceType: 'DocumentReference',
        content: [{
          attachment: {
            contentType: 'text/plain',
            url: 'https://example.org/doc.txt',
          },
        }],
      };

      expect(validator.validate(resource)).toHaveLength(0);
    });
  });
});

describe("concept-filter-binding-authority", () => {
  const system = published.url;
  const url = publishedValueSet.url;
  const filter = { property: 'concept', op: 'is-not-a', value: 'O' };
  const unknown = { property: 'opaque', op: '=', value: 'x' };
  function harness(cs: CodeSystem = published as CodeSystem, entries: ValueSetComposeInclude[] = [{ system, filter: [filter] }], excludes?: ValueSetComposeInclude[]) {
    const vs: ValueSet = { ...publishedValueSet, compose: { include: entries, exclude: excludes } };
    const loader = { loadCodeSystem: vi.fn(async (): Promise<CodeSystem | null> => cs),
      loadCodeSystemForValueSet: vi.fn(async (_vs?: ValueSet, _system?: string, _fhir?: string, _version?: string): Promise<CodeSystem | null> => cs),
      loadValueSetResource: vi.fn(async (): Promise<ValueSet | null> => vs),
      getIncludeConceptFilters: vi.fn(async () => [{ system, filter: [filter] }]),
      getUnenumerableSystemIncludes: vi.fn(async () => []), hasIncompleteExpansion: vi.fn(async () => false),
      getComposeSystems: vi.fn(async () => [system]), hasHostPackageScope: () => false };
    const finish = vi.fn((_lookup: unknown, result: boolean) => result);
    const deps: Parameters<typeof resolveValueSetCodeBinding>[0] = {
      packageLoader: loader as never, resolutionConfig: { strategy: 'local-only', serverDelegation: { expandValueSets: false, validateCodes: false, cacheResults: false, cacheTTLSeconds: 0 } },
      getExpandedValueSet: vi.fn(async () => new Set<string>()), hasTerminologyServer: () => false,
      resolveServerForSystem: () => undefined, terminologyDiagnostics: createEmptyTerminologyDiagnostics(),
      twoPhaseShadow: { lookup: vi.fn(async () => undefined), getEnforcedResult: () => undefined, finish } as never,
      validateViaServer: vi.fn(async (): Promise<CodeBindingOutcome> => 'unverified'), recordUnverifiedBinding: vi.fn(),
    };
    return { cs, vs, loader, deps, finish, exact: (code = 'N', version = cs.version ?? 'missing') =>
      resolveVersionedLocalBinding(loader, code, system, version, url, 'R4'),
      unversioned: (code = 'N') => resolveValueSetCodeBinding(deps, code, system, url, 'required', 'R4') };
  }
  function graph(overrides: Record<string, unknown> = {}): CodeSystem {
    return { ...published, concept: [{ code: 'O', concept: [{ code: 'child' }] }, { code: 'N' }, { code: 'C' }], ...overrides } as CodeSystem;
  }
  afterEach(() => vi.restoreAllMocks());
  describe('selected genuine concept-filter membership', () => {
    it.each([['N', 'valid', 'exact'], ['C', 'valid', 'exact'], ['O', 'invalid', 'exact'], ['N', 'valid', 'unversioned'], ['C', 'valid', 'unversioned'], ['O', 'invalid', 'unversioned']] as const)('%s -> %s in %s cold/warm calls', async (code, outcome, owner) => {
      const check = harness();
      for (let round = 0; round < 2; round++) {
        await expect(owner === 'exact' ? check.exact(code) : check.unversioned(code)).resolves.toBe(outcome);
      }
      expect(check.deps.getExpandedValueSet).not.toHaveBeenCalled();
      if (owner === 'unversioned') expect(check.loader.loadCodeSystemForValueSet).toHaveBeenCalledWith(check.vs, system, 'R4', undefined);
    });
    it('does not borrow explicit hierarchy authority from THO for core2.9', async () => {
      const check = harness(core as CodeSystem);
      await expect(check.exact()).resolves.toBe('unverified');
      await expect(check.unversioned()).resolves.toBe('unverified');
    });
    it.each(['not-present', 'supplement', 'example', undefined] as const)('cannot close a %s complement', async content => {
      await expect(harness(graph({ content })).exact()).resolves.toBe('unverified');
    });
    it.each(['part-of', 'grouped-by', undefined])('cannot close %s hierarchy', async hierarchyMeaning => {
      await expect(harness(graph({ hierarchyMeaning })).exact()).resolves.toBe('unverified');
    });
    it('keeps an unknown filter root unverified', async () => {
      const check = harness(graph(), [{ system, filter: [{ ...filter, value: 'absent' }] }]);
      await expect(check.exact('N')).resolves.toBe('unverified');
    });
    it.each(['complete', 'fragment'] as const)('separates code absence from hierarchy absence in %s content', async content => {
      const check = harness(graph({ content }), [{ system, filter: [filter] }]);
      await expect(check.exact('absent')).resolves.toBe(content === 'complete' ? 'invalid' : 'unverified');
    });
    it.each(['complete', 'fragment'] as const)('observed descendant N survives %s content; missing path only closes complete', async content => {
      const check = harness(graph({ content }));
      await expect(check.exact('child')).resolves.toBe('invalid');
      await expect(check.exact('N')).resolves.toBe(content === 'complete' ? 'valid' : 'unverified');
    });
    it.each(['=', 'is-a', 'descendent-of', 'is-not-a'])('known identity has normative %s semantics without inferred edges', async op => {
      const check = harness(graph({ content: 'fragment', hierarchyMeaning: undefined }), [{ system, filter: [{ ...filter, op }] }]);
      await expect(check.exact('O')).resolves.toBe(op === '=' || op === 'is-a' ? 'valid' : 'invalid');
    });
  });
  describe('filter and compose authority owners', () => {
    it.each([true, false])('unknown entry modifier blocks authoritative %s include/exclude decisions', async excluding => {
      const altered = { system, version: 'other', concept: [{ code: 'O' }], modifierExtension: [{ url: 'https://unknown.test', valueBoolean: true }] };
      const check = harness(graph(), excluding ? [{ system, filter: [filter] }] : [altered], excluding ? [altered] : undefined);
      await expect(check.exact()).resolves.toBe('unverified');
      await expect(check.unversioned()).resolves.toBe('unverified');
    });
    it('conflicting literal and piped edition pins stay unknown', async () => {
      const check = harness(graph(), [{ system: `${system}|other`, version: published.version, filter: [filter] }]);
      await expect(check.exact()).resolves.toBe('unverified');
      await expect(check.unversioned()).resolves.toBe('unverified');
    });
    it('whole-system alternatives cannot use a CodeSystem with unknown modifiers', async () => {
      const check = harness(graph({ modifierExtension: [{ url: 'https://unknown.test', valueBoolean: true }] }), [{ system }, { system, filter: [filter] }]);
      await expect(check.exact()).resolves.toBe('unverified');
      await expect(check.unversioned()).resolves.toBe('unverified');
    });
    it('system-less concept filter cannot borrow Coding.system', async () => {
      const check = harness(graph(), [{ filter: [filter] }]);
      await expect(check.exact()).resolves.toBe('unverified');
      await expect(check.unversioned()).resolves.toBe('unverified');
    });
    it.each(['filter', 'entry', 'compose', 'valueset'])('%s unknown modifier cannot fabricate P', async owner => {
      const modifierExtension = [{ url: 'https://unknown.test/meaning', valueBoolean: true }];
      const altered = owner === 'filter' ? { ...filter, modifierExtension } : filter;
      const check = harness(graph(), [{ system, filter: [altered], ...(owner === 'entry' ? { modifierExtension } : {}) }]);
      if (owner === 'compose') Object.assign(check.vs.compose!, { modifierExtension });
      if (owner === 'valueset') Object.assign(check.vs, { modifierExtension });
      await expect(check.exact()).resolves.toBe('unverified');
      await expect(check.unversioned()).resolves.toBe('unverified');
    });
  });
  describe('relationship representation guards', () => {
    const parentUri = 'http://hl7.org/fhir/concept-properties#parent';
    const mutations: Array<[string, Record<string, unknown>]> = [
      ['foreign parent', { property: [{ code: 'parent', uri: parentUri, type: 'Coding' }], concept: [{ code: 'O' }, { code: 'N', property: [{ code: 'parent', valueCoding: { system: 'https://other.test', code: 'O' } }] }] }],
      ['wrong parent edition', { property: [{ code: 'parent', uri: parentUri, type: 'Coding' }], concept: [{ code: 'O' }, { code: 'N', property: [{ code: 'parent', valueCoding: { system, version: 'other', code: 'O' } }] }] }],
      ['conflicting parent URI', { property: [{ code: 'parent', uri: 'https://other.test/relation', type: 'code' }], concept: [{ code: 'O' }, { code: 'N', property: [{ code: 'parent', valueCode: 'O' }] }] }],
      ['dangling parent', { property: [{ code: 'parent', uri: parentUri, type: 'code' }], concept: [{ code: 'O' }, { code: 'N', property: [{ code: 'parent', valueCode: 'absent' }] }] }],
      ['ambiguous value', { property: [{ code: 'parent', uri: parentUri, type: 'code' }], concept: [{ code: 'O' }, { code: 'N', property: [{ code: 'parent', valueCode: 'O', valueString: 'O' }] }] }],
      ['duplicate concept', { concept: [{ code: 'O' }, { code: 'N' }, { code: 'N' }] }],
      ['unknown hierarchy extension', { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/codesystem-subsumes', valueCode: 'O' }] }],
      ['modifier', { modifierExtension: [{ url: 'https://unknown.test', valueBoolean: true }] }],
      ['cycle', { property: [{ code: 'parent', uri: parentUri, type: 'code' }], concept: [{ code: 'O' }, { code: 'N', property: [{ code: 'parent', valueCode: 'C' }] }, { code: 'C', property: [{ code: 'parent', valueCode: 'N' }] }] }],
    ];
    it.each(mutations)('%s prevents absence-based P', async (_name, mutation) => {
      await expect(harness(graph(mutation)).exact()).resolves.toBe('unverified');
    });
    it('unknown relation-definition modifiers cannot create an observed edge', async () => {
      const check = harness(graph({ property: [{ code: 'p', uri: parentUri, type: 'code', modifierExtension: [{ url: 'https://unknown.test', valueBoolean: true }] }],
        concept: [{ code: 'O' }, { code: 'N', property: [{ code: 'p', valueCode: 'O' }] }] }));
      await expect(check.exact()).resolves.toBe('unverified');
    });
    it('an undeclared relationship representation blocks a complement without guessing an edge', async () => {
      const check = harness(graph({ concept: [{ code: 'O' }, { code: 'N', property: [{ code: 'subsumedBy', valueCode: 'O' }] }] }));
      await expect(check.exact()).resolves.toBe('unverified');
    });
    it.each(['code', 'Coding'] as const)('recognizes a declared %s parent in the actual edition', async type => {
      const property = type === 'code' ? { code: 'p', valueCode: 'O' } : { code: 'p', valueCoding: { system, version: published.version, code: 'O' } };
      const check = harness(graph({ property: [{ code: 'p', uri: parentUri, type }], concept: [{ code: 'O' }, { code: 'N', property: [property] }] }));
      await expect(check.exact()).resolves.toBe('invalid');
    });
    it('recognizes declared child edges, without making fragment absence authoritative', async () => {
      const check = harness(graph({ content: 'fragment', property: [{ code: 'c', uri: 'http://hl7.org/fhir/concept-properties#child', type: 'code' }],
        concept: [{ code: 'O', property: [{ code: 'c', valueCode: 'N' }] }, { code: 'N' }, { code: 'C' }] }));
      await expect(check.exact('N')).resolves.toBe('invalid');
      await expect(check.exact('C')).resolves.toBe('unverified');
    });
  });
  describe('compose algebra, actual editions and provider ordering', () => {
    it('a complete descendent-of leaf has known empty selection N', async () => {
      const check = harness(graph(), [{ system, filter: [{ ...filter, op: 'descendent-of', value: 'N' }] }]);
      await expect(check.unversioned('C')).resolves.toBe('invalid');
    });
    it.each([['false AND U', [{ system, concept: [{ code: 'O' }], filter: [unknown] }], 'invalid'],
      ['P OR U', [{ system, filter: [filter] }, { system, filter: [unknown] }], 'valid'],
      ['N OR U', [{ system, concept: [{ code: 'O' }], filter: [filter] }, { system, filter: [unknown] }], 'unverified']] as const)('%s', async (_name, entries, outcome) => {
      const check = harness(published as CodeSystem, structuredClone(entries) as ValueSetComposeInclude[]);
      await expect(check.exact()).resolves.toBe(outcome);
      await expect(check.unversioned()).resolves.toBe(outcome);
    });
    it.each([true, false])('exclusion known=%s is not ignored by a legacy expansion hit', async known => {
      const check = harness(published as CodeSystem, [{ system, filter: [filter] }], [{ system, filter: known ? [{ ...filter, op: '=', value: 'N' }] : [unknown] }]);
      vi.mocked(check.deps.getExpandedValueSet).mockResolvedValue(new Set([`${system}|N`]));
      await expect(check.unversioned()).resolves.toBe(known ? 'invalid' : 'unverified');
    });
    it('does not erase included edition A with an exclusion pinned to edition B', async () => {
      const a = graph({ version: 'A' }); const b = graph({ version: 'B' });
      const check = harness(a, [{ system, version: 'A', filter: [filter] }], [{ system, version: 'B', concept: [{ code: 'N' }] }]);
      check.loader.loadCodeSystemForValueSet.mockImplementation(async (_vs?: ValueSet, _system?: string, _fhir?: string, version?: string) => version === 'B' ? b : a);
      await expect(check.unversioned()).resolves.toBe('valid');
      check.vs.compose!.exclude = [{ system, filter: [{ ...filter, op: '=', value: 'N' }] }];
      await expect(check.unversioned()).resolves.toBe('invalid');
    });
    it('does not borrow an alternative edition, or reuse a warmed graph after the selected source changes', async () => {
      const a = graph({ version: 'A' }); const b = graph({ version: 'B', concept: [{ code: 'O', concept: [{ code: 'N' }] }] });
      const check = harness(a, [{ system, version: 'A', filter: [filter] }, { system, version: 'B', filter: [filter] }]);
      check.loader.loadCodeSystemForValueSet.mockImplementation(async (_vs?: ValueSet, _system?: string, _fhir?: string, version?: string) => version === 'A' ? a : b);
      await expect(check.unversioned()).resolves.toBe('valid');
      check.vs.compose!.include = [{ system, version: 'B', filter: [filter] }, { system, version: 'missing', filter: [filter] }];
      check.loader.loadCodeSystemForValueSet.mockImplementation(async (_vs?: ValueSet, _system?: string, _fhir?: string, version?: string) => version === 'B' ? b : null);
      await expect(check.unversioned()).resolves.toBe('unverified');
      check.vs.compose!.include = [{ system, version: '*', filter: [filter] }];
      check.loader.loadCodeSystemForValueSet.mockResolvedValue(a);
      await expect(check.unversioned()).resolves.toBe('valid');
      check.loader.loadCodeSystemForValueSet.mockResolvedValue({ ...a, concept: b.concept });
      await expect(check.unversioned()).resolves.toBe('invalid');
    });
    it.each(['local-first', 'local-only', 'server-first'] as const)('known N under %s with remote U', async strategy => {
      const check = harness(); check.deps.resolutionConfig = { strategy, serverDelegation: { expandValueSets: false, validateCodes: true, cacheResults: false, cacheTTLSeconds: 0 } };
      check.deps.hasTerminologyServer = () => true;
      await expect(check.unversioned('O')).resolves.toBe('invalid');
      expect(check.deps.validateViaServer).toHaveBeenCalledTimes(strategy === 'server-first' ? 1 : 0);
      expect(check.finish).toHaveBeenCalledTimes(1);
    });
    it.each(['valid', 'invalid'] as const)('genuine server-first %s precedes local opposite evidence', async remote => {
      const check = harness(); check.deps.resolutionConfig = { strategy: 'server-first', serverDelegation: { expandValueSets: false, validateCodes: true, cacheResults: false, cacheTTLSeconds: 0 } };
      check.deps.hasTerminologyServer = () => true;
      vi.mocked(check.deps.validateViaServer).mockResolvedValue(remote);
      await expect(check.unversioned(remote === 'valid' ? 'O' : 'N')).resolves.toBe(remote);
      expect(check.finish).toHaveBeenCalledTimes(1);
    });
    it('unfiltered literal expansion P requires no new CodeSystem lookup', async () => {
      const check = harness(published as CodeSystem, [{ system, concept: [{ code: 'N' }] }]);
      check.loader.loadCodeSystemForValueSet.mockRejectedValue(new Error('must not load'));
      vi.mocked(check.deps.getExpandedValueSet).mockResolvedValue(new Set([`${system}|N`]));
      await expect(check.unversioned()).resolves.toBe('valid');
      expect(check.loader.loadCodeSystemForValueSet).not.toHaveBeenCalled();
    });
    it.each(['valid', 'invalid', 'unverified'] as const)('local definition failure preserves remote %s', async remote => {
      const check = harness(); check.loader.loadCodeSystemForValueSet.mockRejectedValue(new Error('definition unavailable'));
      check.deps.resolutionConfig = { strategy: 'server-first', serverDelegation: { expandValueSets: false, validateCodes: true, cacheResults: false, cacheTTLSeconds: 0 } };
      check.deps.hasTerminologyServer = () => true;
      vi.mocked(check.deps.validateViaServer).mockResolvedValue(remote);
      await expect(check.unversioned()).resolves.toBe(remote);
      expect(check.deps.validateViaServer).toHaveBeenCalledTimes(1);
    });
    it.each([undefined, 'other'])('unqualified literal membership with exclusion edition=%s is coherent', async version => {
      const check = harness(published as CodeSystem, [{ system, concept: [{ code: 'N' }] }], [{ system, version, concept: [{ code: 'N' }], filter: [{ property: 'concept', op: '=', value: 'N' }] }]);
      check.loader.loadCodeSystemForValueSet.mockResolvedValue(null);
      await expect(check.unversioned()).resolves.toBe('unverified');
    });
    it('unpinned explicit exclusion can reject an unqualified literal without a CS', async () => {
      const check = harness(published as CodeSystem, [{ system, concept: [{ code: 'N' }] }, { system, concept: [{ code: 'O' }], filter: [filter] }], [{ system, concept: [{ code: 'N' }] }]);
      check.loader.loadCodeSystemForValueSet.mockResolvedValue(null);
      await expect(check.unversioned()).resolves.toBe('invalid');
    });
    it('known unpinned exclusion survives a missing imported include', async () => {
      const check = harness(published as CodeSystem, [{ valueSet: ['https://missing.test/vs'] }, { system, concept: [{ code: 'O' }], filter: [filter] }], [{ system, concept: [{ code: 'N' }] }]);
      check.loader.loadValueSetResource.mockImplementation(async () => check.vs);
      await expect(check.unversioned()).resolves.toBe('invalid');
    });
    it('retains complete explicit two-phase enforcement precedence', async () => {
      const check = harness(); check.deps.twoPhaseShadow.getEnforcedResult = () => true;
      await expect(check.unversioned('O')).resolves.toBe('valid');
      expect(check.loader.loadValueSetResource).not.toHaveBeenCalled();
      expect(check.finish).toHaveBeenCalledTimes(1);
    });
  });
  describe('public direct membership and binding ownership', () => {
    it.each(['valid', 'invalid', 'unverified'] as const)('boolean membership preserves genuine remote %s before local N', async remote => {
      vi.spyOn(ValueSetPackageResourceAccess.prototype, 'getPackageDirectories').mockReturnValue([]);
      const values = new ValueSetValidator(new ValueSetCache(), undefined, []);
      const attempt = vi.spyOn(TerminologyApiClient.prototype, 'validateCodeAttempt').mockResolvedValue({ outcome: remote, accepted: remote !== 'invalid' });
      values.setResolutionConfig({ strategy: 'server-first', serverUrl: 'https://terminology.test/fhir', serverDelegation: { validateCodes: true, expandValueSets: false, cacheResults: false } });
      values.registerExternalTerminologyResource(published, 'R4'); values.registerExternalTerminologyResource(publishedValueSet, 'R4');
      await expect(values.isCodeInValueSet('O', system, url, 'R4')).resolves.toBe(remote === 'valid');
      expect(attempt).toHaveBeenCalled();
    });
    it('display selection respects a piped edition despite warmer bare labels', async () => {
      vi.spyOn(ValueSetPackageResourceAccess.prototype, 'getPackageDirectories').mockReturnValue([]);
      const values = new ValueSetValidator(new ValueSetCache(), undefined, []);
      values.setResolutionConfig({ strategy: 'local-only', servers: [], serverDelegation: { validateCodes: false, expandValueSets: false } });
      values.registerExternalTerminologyResource(graph({ version: 'A', concept: [{ code: 'O' }, { code: 'N', display: 'Label A' }] }), 'R4');
      values.registerExternalTerminologyResource(graph({ version: 'B', concept: [{ code: 'O' }, { code: 'N', display: 'Label B' }] }), 'R4');
      values.registerExternalTerminologyResource({ ...publishedValueSet, compose: { include: [{ system: `${system}|A`, filter: [filter] }] } }, 'R4');
      for (let round = 0; round < 2; round++) for (const display of ['Label A', 'Label B']) {
        const issues = await values.validateBinding({ system, code: 'N', display }, { strength: 'required', valueSet: url }, 'Patient.contact.relationship', { fhirVersion: 'R4', displayLanguage: 'en' });
        expect(issues.filter(issue => issue.code === 'terminology-display-mismatch')).toHaveLength(display === 'Label B' ? 1 : 0);
        expect(issues.some(issue => issue.code === 'terminology-binding-unverified' || issue.code === 'terminology-display-unverified')).toBe(false);
      }
    });
    it('both owners retain N and expose U instead of accepting an unsupported exclusion silently', async () => {
      vi.spyOn(ValueSetPackageResourceAccess.prototype, 'getPackageDirectories').mockReturnValue([]);
      const cache = new ValueSetCache();
      const values = new ValueSetValidator(cache, undefined, []);
      values.setResolutionConfig({ strategy: 'local-only', servers: [], serverDelegation: { validateCodes: false, expandValueSets: false }, reportUnverifiedBindings: true });
      values.registerExternalTerminologyResource(published, 'R4'); values.registerExternalTerminologyResource(publishedValueSet, 'R4');
      await expect(values.isCodeInValueSet('N', system, url, 'R4')).resolves.toBe(true);
      await expect(values.isCodeInValueSet('O', system, url, 'R4')).resolves.toBe(false);
      const issues = await values.validateBinding({ system, code: 'O', display: 'Other' }, { strength: 'required', valueSet: url }, 'Patient.contact.relationship', { fhirVersion: 'R4' });
      expect(issues.some(issue => issue.severity === 'error')).toBe(true);
      values.registerExternalTerminologyResource({ ...publishedValueSet, compose: { include: [{ system, filter: [filter] }], exclude: [{ system, filter: [unknown] }] } }, 'R4');
      await expect(values.isCodeInValueSet('N', system, url, 'R4')).resolves.toBe(true);
      const stats = values.getCacheStats();
      expect(stats.terminologyDiagnostics.failOpenMembershipChecks.total).toBeGreaterThan(0);
      expect(stats.codeSystemCount).toBe(1);
      expect(cache.getStats().fileCount).toBe(2);
    });
  });

  describe('filtered compose unknown diagnostics', () => {
    it.each([
      ['missing definition', null, filter, 'unenumerable-system-include', 'none'],
      ['partial hierarchy', graph({ content: 'fragment' }), filter, 'unenumerable-system-include', 'incomplete'],
      ['unsupported filter', published, unknown, 'unsupported-filter', 'incomplete'],
    ] as const)('%s describes compose authority rather than a stored expansion', async (_name, cs, selectedFilter, cause, localExpansion) => {
      const check = harness(published as CodeSystem, [{ system, filter: [selectedFilter] }]);
      check.loader.loadCodeSystemForValueSet.mockResolvedValue(cs as CodeSystem | null);
      await expect(check.unversioned()).resolves.toBe('unverified');
      expect(check.deps.recordUnverifiedBinding).toHaveBeenCalledWith(expect.objectContaining({ cause, localExpansion }));
      expect(check.deps.getExpandedValueSet).not.toHaveBeenCalled();
    });
    it('records a failed definition lookup separately from unavailable authority', async () => {
      const check = harness();
      check.loader.loadCodeSystemForValueSet.mockRejectedValue(new Error('definition lookup failed'));
      await expect(check.unversioned()).resolves.toBe('unverified');
      expect(check.deps.recordUnverifiedBinding).toHaveBeenCalledWith(expect.objectContaining({ cause: 'validation-error', localExpansion: 'none' }));
    });
  });
});

describe("decimal-range-validator", () => {
  const PATH = 'Observation.valueQuantity.value';

  describe('validateDecimalRange (HL7 Utilities.checkDecimal parity)', () => {
    it('warns on a value whose plain rendering needs more than 18 digits (obs-decimal parity)', () => {
      // 1000000000000000000 renders as 19 positional digits; the Java
      // validator warns on the same lexeme in fhir-test-cases obs-decimal.
      const issue = validateDecimalRange(1e18, PATH);

      expect(issue).toMatchObject({
        code: 'decimal-value-out-of-range',
        severity: 'warning',
        path: PATH,
      });
    });

    it('warns on huge magnitudes that JS renders in e-notation', () => {
      expect(validateDecimalRange(1e300, PATH)).toMatchObject({
        code: 'decimal-value-out-of-range',
        severity: 'warning',
      });
    });

    it('warns symmetrically on huge negative values', () => {
      expect(validateDecimalRange(-1e245, PATH)).toMatchObject({
        code: 'decimal-value-out-of-range',
      });
    });

    it('warns on exponent overflow that parses to Infinity (1E+30000)', () => {
      expect(validateDecimalRange(Number.POSITIVE_INFINITY, PATH)).toMatchObject({
        code: 'decimal-value-out-of-range',
      });
    });

    it('warns on long fractional positions like Java does on the plain lexeme', () => {
      // 0.0000012345678901234567 -> 22 digits after the point.
      expect(validateDecimalRange(0.0000012345678901234567, PATH)).toMatchObject({
        code: 'decimal-value-out-of-range',
      });
    });

    it('accepts common clinical magnitudes', () => {
      expect(validateDecimalRange(1.0, PATH)).toBeNull();
      expect(validateDecimalRange(-37.5, PATH)).toBeNull();
      expect(validateDecimalRange(0, PATH)).toBeNull();
      expect(validateDecimalRange(123456789012345.67, PATH)).toBeNull();
      // 17 nines round to 1e17, which still renders with 18 digits.
      expect(validateDecimalRange(Number('99999999999999999'), PATH)).toBeNull();
    });

    it('flags the double-rounding boundary at 1e18 (documented lexeme-loss edge)', () => {
      // 18 nines are a Java-acceptable 18-digit lexeme, but the nearest double
      // is exactly 1e18, which renders with 19 digits. The original digits are
      // unrecoverable after JSON.parse.
      expect(validateDecimalRange(Number('999999999999999999'), PATH)).not.toBeNull();
    });

    it('accepts small e-notation magnitudes Java accepts (obs-decimal 1E-22)', () => {
      expect(validateDecimalRange(1e-22, PATH)).toBeNull();
      expect(validateDecimalRange(1e-300, PATH)).toBeNull();
    });

    it('accepts a 4-digit-exponent boundary value the way Java accepts 1E+3000', () => {
      // 1E+3000 overflows a double, so the closest reachable behaviour is the
      // largest finite double; it renders as e-notation and is therefore
      // range-warned. The Java-accepted lexeme itself is unreachable after
      // JSON.parse, which is the documented deviation.
      expect(validateDecimalRange(Number.MAX_VALUE, PATH)).not.toBeNull();
    });
  });
});

describe("imported-terminology-display", () => {
  type Extension = { url: string; extension?: Extension[]; valueCode?: string; valueString?: string;
    valueBoolean?: boolean; valueInteger?: number; valueDecimal?: number };
  type Label = readonly [id: string, language: string, kind: string, value: string, accepted: boolean];
  type Anchor = { code: string; display: string; labels: readonly Label[] };
  type ImportedConcept = CodeSystemConcept & { extension: Extension[];
    designation: Array<{ language: string; value: string; extension: Extension[] }> };
  type ImportedSystem = CodeSystem & { extension: Extension[]; concept: ImportedConcept[] };
  type Route = 'coding' | 'binding';
  const prefix = 'https://records-fhir.dev/StructureDefinition/imported-terminology-';
  const valueSetUrl = 'https://records.test/ValueSet/imported-display-controls';
  const loincSha = '5a599e970ea966f195b6e71374767464e43e2624e4e6506e38b44069377f090f';
  const snomedSha = 'd2418d4599c5b7a899bd8bcb51076a753d5514d4bbe24be333fb439a911edd2e';
  // Complete own description rows for these four concepts are retained from the pinned Loop85 metadata.
  const loincAnchors: readonly Anchor[] = [
    { code: "18776-5", display: "Plan of care note", labels: [
      ["537313", "de-DE", "LONG_COMMON_NAME", "Behandlungsplan - Dokumentation", true],
      ["583959", "el-GR", "RELATEDNAMES2", "{Ρόλος} {Ρυθμίσεις} Doc DOC.ONTOLOGY Pt Εύρεση Σημείωμα σχεδίου φροντίδας Σημείωση", false],
      ["135674", "en-US", "LONG_COMMON_NAME", "Plan of care note", true],
      ["135675", "en-US", "RELATEDNAMES2", "Care plan; DOC.ONT; Document; Encounter; Evaluation and management; Evaluation and management note; Finding; Findings; notes; Point in time; Random; Treatment plan; Visit note", false],
      ["135676", "en-US", "SHORTNAME", "Plan of care note", true],
      ["658808", "es-AR", "SHORTNAME", "plan de tratamiento:hallazgo:punto en el tiempo:plan de tratamiento:Narrativo:", true],
      ["746837", "es-MX", "LONG_COMMON_NAME", "Nota del plan de cuidados:{Configuración} :Punto temporal:Tipo:Documento:{Role}", true],
      ["937069", "it-IT", "RELATEDNAMES2", "Documentazione dell''ontologia Osservazione Piano di cura Punto nel tempo (episodio) Ruolo non specificato", false],
      ["1023422", "nl-NL", "LONG_COMMON_NAME", "Behandelplan [bevinding] in {instelling} d.m.v. {rol} (document)", true],
      ["1023423", "nl-NL", "RELATEDNAMES2", "zorgplan", false],
      ["1362267", "zh-CN", "RELATEDNAMES2", "临床文档型;临床文档;文档;文书;医疗文书;临床医疗文书 事件发生的地方;场景;环境;背景 医疗服务（照护服务、护理服务、护理、照护、医疗照护、诊疗、诊疗服务、照顾、看护）计划（方案）记录 发现是一个原子型临床观察指标，并不是作为印象的概括陈述。体格检查、病史、系统检查及其他此类观察指标的属性均为发现。它们的标尺对于编码型发现可能是名义型，而对于叙述型文本之中所报告的发现，则可能是叙述型。;发现物;所见;结果;结论 文档本体;临床文档本体;文档本体;文书本体;医疗文书本体;临床医疗文书本体 时刻;随机;随意;瞬间 未加明确说明的角色 笔记;按语;注释;说明;票据;单据;证明书", false],
    ] },
    { code: "59284-0", display: "Consent Document", labels: [
      ["548064", "de-DE", "LONG_COMMON_NAME", "Einwilligung - Dokument", true],
      ["616873", "el-GR", "RELATEDNAMES2", "{Ρυθμίσεις} Doc DOC.ONTOLOGY Pt Ασθενής Εύρεση Συγκατάθεση", false],
      ["265605", "en-US", "LONG_COMMON_NAME", "Consent Document", true],
      ["265606", "en-US", "RELATEDNAMES2", "DOC.ONT; Document; Finding; Findings; Form; Point in time; Random", false],
      ["265607", "en-US", "SHORTNAME", "Consent", true],
      ["778506", "es-MX", "LONG_COMMON_NAME", "Consentimiento:{Configuración} :Punto temporal:Tipo:Documento:Patient", true],
      ["972232", "it-IT", "RELATEDNAMES2", "Documentazione dell''ontologia Osservazione Punto nel tempo (episodio)", false],
      ["1022488", "nl-NL", "LONG_COMMON_NAME", "Toestemming [bevinding] in {instelling} d.m.v. patiënt (document)", true],
      ["1400598", "zh-CN", "RELATEDNAMES2", "临床文档型;临床文档;文档;文书;医疗文书;临床医疗文书 事件发生的地方;场景;环境;背景 医疗服务对象;客户;病人;超系统 - 病人 发现是一个原子型临床观察指标，并不是作为印象的概括陈述。体格检查、病史、系统检查及其他此类观察指标的属性均为发现。它们的标尺对于编码型发现可能是名义型，而对于叙述型文本之中所报告的发现，则可能是叙述型。;发现物;所见;结果;结论 同意书;知情同意;知情同意书 文档本体;临床文档本体;文档本体;文书本体;医疗文书本体;临床医疗文书本体 时刻;随机;随意;瞬间", false],
    ] },
  ];
  const snomedAnchors: readonly Anchor[] = [
    { code: "721912009", display: "Medication summary document (record artifact)", labels: [
      ["3327742011", "en", "900000000000003001", "Medication summary document (record artifact)", true],
      ["3327743018", "en", "900000000000013009", "Medication summary document", true],
    ] },
    { code: "72098002", display: "Entire left upper arm", labels: [
      ["119808013", "en", "900000000000013009", "Left arm", false],
      ["200254012", "en", "900000000000013009", "Left upper arm", false],
      ["502035018", "en", "900000000000013009", "Entire left upper arm", true],
      ["812337013", "en", "900000000000003001", "Entire left upper arm (body structure)", true],
      ["3329932013", "en", "900000000000013009", "Entire left arm", true],
    ] },
  ];

  function projection(format: 'loinc' | 'snomed'): ImportedSystem {
    const anchors = format === 'loinc' ? loincAnchors : snomedAnchors;
    return { resourceType: 'CodeSystem', url: format === 'loinc' ? 'http://loinc.org' : 'http://snomed.info/sct',
      version: format === 'loinc' ? '2.82' : 'http://snomed.info/sct/900000000000207008/version/20250201',
      language: format === 'loinc' ? 'en-US' : 'en', content: 'fragment', caseSensitive: true,
      extension: [{ url: `${prefix}source`, extension: [
        { url: 'contract', valueCode: 'records.fhirsmith.terminology-projection.v1' },
        { url: 'format', valueCode: format }, { url: 'sha256', valueString: format === 'loinc' ? loincSha : snomedSha },
        { url: 'businessVersion', valueString: format === 'loinc' ? '2.82' : 'http://snomed.info/sct/900000000000207008/version/20250201' },
        { url: 'displayLanguageMatch', valueCode: 'base-language' },
      ] }],
      concept: anchors.map(anchor => {
        const designation: ImportedConcept['designation'] = [];
        const extension: Extension[] = [{ url: `${prefix}label-coverage`, extension: [
          { url: 'completeSourceDescriptions', valueBoolean: true },
          { url: 'sourceDescriptionCount', valueInteger: anchor.labels.length },
        ] }];
        for (const [id, language, kind, value, accepted] of anchor.labels) {
          const metadata = { url: `${prefix}description`, extension: [
            { url: 'id', valueString: id }, { url: 'language', valueCode: language },
            { url: 'kind', valueCode: kind }, { url: 'value', valueString: value },
            format === 'loinc' ? { url: 'acceptedLabel', valueBoolean: accepted } : { url: 'active', valueBoolean: accepted },
          ] };
          if (accepted) designation.push({ language, value, extension: [metadata] });
          else extension.push(metadata);
        }
        return { code: anchor.code, display: anchor.display, extension, designation };
      }),
    };
  }

  afterEach(() => vi.restoreAllMocks());
  function validator(codeSystem: ImportedSystem) {
    vi.spyOn(ValueSetPackageResourceAccess.prototype, 'getPackageDirectories').mockReturnValue([]);
    const values = new ValueSetValidator(new ValueSetCache(), undefined, []);
    values.setResolutionConfig({ strategy: 'local-only', servers: [], reportUnverifiedBindings: true,
      serverDelegation: { validateCodes: false, expandValueSets: false } });
    expect(values.registerExternalTerminologyResource(codeSystem, 'R4')).toBe(true);
    expect(values.registerExternalTerminologyResource({ resourceType: 'ValueSet', url: valueSetUrl,
      compose: { include: [{ system: codeSystem.url }] } }, 'R4')).toBe(true);
    return values;
  }
  async function owner(values: ValueSetValidator, route: Route, cs: ImportedSystem, code: string,
    display: string, language?: string, version?: string) {
    const coding = { system: cs.url, code, display, ...(version ? { version } : {}) };
    if (route === 'binding') return values.validateBinding(coding,
      { strength: 'required', valueSet: valueSetUrl }, 'Observation.code', { fhirVersion: 'R4', displayLanguage: language });
    const result = await values.validateCodeInCodeSystem(code, cs.url, display, 'R4', version, language);
    return buildCodeSystemResultIssues(coding, result, 'Observation.code', 0, false);
  }
  function verify(issues: ValidationIssue[], verdict: 'P' | 'N' | 'U') {
    expect(issues.filter(issue => issue.code === 'terminology-display-mismatch')).toHaveLength(verdict === 'N' ? 1 : 0);
    expect(issues.some(issue => issue.details?.validationComplete === false)).toBe(verdict === 'U');
    if (verdict === 'N') expect(issues).toContainEqual(expect.objectContaining({
      severity: 'error', path: 'Observation.code.display', code: 'terminology-display-mismatch',
    }));
    if (verdict === 'U') expect(issues).toContainEqual(expect.objectContaining({
      details: expect.objectContaining({ validationStatus: 'incomplete' }),
    }));
  }
  function replaceField(extension: Extension, name: string, replacement: Extension) {
    extension.extension = extension.extension!.map(field => field.url === name ? replacement : field);
  }
  const displayCases = [
    ['loinc', '18776-5', 'Plan of care note', 'en-US', 'P'],
    ['loinc', '18776-5', 'Plan of care note', 'en-NZ', 'P'],
    ['loinc', '18776-5', 'Behandlungsplan - Dokumentation', 'de-DE', 'P'],
    ['loinc', '18776-5', 'Behandlungsplan - Dokumentation', 'en-NZ', 'N'],
    ['loinc', '18776-5', 'Plan of care note', 'fr-FR', 'U'],
    ['loinc', '18776-5', 'Plan of care', undefined, 'N'],
    ['loinc', '59284-0', 'CONSENT', undefined, 'P'],
    ['loinc', '59284-0', 'DOC.ONT; Document; Finding; Findings; Form; Point in time; Random', undefined, 'N'],
    ['snomed', '721912009', 'Medication summary document', 'en-NZ', 'P'],
    ['snomed', '72098002', 'Entire left arm', 'en-US', 'P'],
    ['snomed', '72098002', 'Left arm', 'en-US', 'N'],
    ['snomed', '72098002', 'Entire left arm', 'fr-FR', 'U'],
  ] as const;
  const malformed: Array<[string, (cs: ImportedSystem) => void]> = [
    ['non-array source extensions', cs => Reflect.set(cs, 'extension', cs.extension[0])],
    ['non-array designation', cs => Reflect.set(cs.concept[0], 'designation', cs.concept[0].designation[0])],
    ['unknown contract', cs => replaceField(cs.extension[0], 'contract', { url: 'contract', valueCode: 'unknown-projection.v1' })],
    ['wrong contract datatype', cs => replaceField(cs.extension[0], 'contract', { url: 'contract', valueString: 'records.fhirsmith.terminology-projection.v1' })],
    ['duplicate source contract', cs => cs.extension.push(structuredClone(cs.extension[0]))],
    ['source edition mismatch', cs => replaceField(cs.extension[0], 'businessVersion', { url: 'businessVersion', valueString: '2.77' })],
    ['malformed source hash', cs => replaceField(cs.extension[0], 'sha256', { url: 'sha256', valueString: 'unattested' })],
    ['missing complete coverage', cs => replaceField(cs.concept[0].extension[0], 'completeSourceDescriptions', { url: 'completeSourceDescriptions', valueBoolean: false })],
    ['duplicate coverage', cs => cs.concept[0].extension.push(structuredClone(cs.concept[0].extension[0]))],
    ['missing description count', cs => cs.concept[0].extension[0].extension!.pop()],
    ['wrong description count', cs => replaceField(cs.concept[0].extension[0], 'sourceDescriptionCount', { url: 'sourceDescriptionCount', valueInteger: 1 })],
    ['wrong count datatype', cs => replaceField(cs.concept[0].extension[0], 'sourceDescriptionCount', { url: 'sourceDescriptionCount', valueDecimal: cs.concept[0].designation.length + cs.concept[0].extension.length - 1 })],
    ['duplicate description identity', cs => {
      const first = cs.concept[0].designation[0].extension[0].extension!.find(field => field.url === 'id')!;
      replaceField(cs.concept[0].designation[1].extension[0], 'id', structuredClone(first));
    }],
    ['unannotated ordinary label', cs => cs.concept[0].designation.push({ language: 'en-US', value: 'Injected alias', extension: [] })],
  ];
  for (const route of ['coding', 'binding'] as const) {
    describe(`${route} imported own labels through public registration`, () => {
      it.each(displayCases)('%s %s label=%s language=%s => %s first/repeated', async (format, code, display, language, verdict) => {
        const cs = projection(format); const before = structuredClone(cs); const values = validator(cs);
        for (let round = 0; round < 2; round++) verify(await owner(values, route, cs, code, display, language), verdict);
        expect(cs).toEqual(before);
      });
      it.each(malformed)('%s retains Unknown first/repeated', async (_name, mutate) => {
        const cs = projection('loinc'); mutate(cs); const values = validator(cs);
        for (let round = 0; round < 2; round++) verify(await owner(values, route, cs, '18776-5', 'Plan of care note', 'en-NZ'), 'U');
      });
      it('retains the generic language guard when no imported contract is present', async () => {
        const cs = projection('loinc'); cs.extension = []; const values = validator(cs);
        for (let round = 0; round < 2; round++) verify(await owner(values, route, cs, '18776-5', 'Plan of care note', 'en-NZ'), 'U');
      });
      it('does not borrow a source edition for an unavailable requested edition', async () => {
        const cs = projection('loinc'); const values = validator(cs);
        for (let round = 0; round < 2; round++) verify(await owner(values, route, cs, '18776-5', 'Plan of care note', 'en-NZ', '2.77'), 'U');
      });
      it('keeps unlisted fragment membership Unknown', async () => {
        const cs = projection('loinc'); const values = validator(cs);
        for (let round = 0; round < 2; round++) {
          const issues = await owner(values, route, cs, 'unlisted', 'Plan of care note', 'en-NZ');
          expect(issues.some(issue => issue.details?.validationComplete === false)).toBe(true);
          expect(issues.some(issue => issue.severity === 'error')).toBe(false);
        }
        expect(cs.content).toBe('fragment');
      });
      it('keeps unknown SCT description activity Unknown', async () => {
        const cs = projection('snomed');
        const concept = cs.concept.find(entry => entry.code === '72098002')!;
        const description = concept.extension.find(extension => extension.url === `${prefix}description`)!;
        description.extension = description.extension!.filter(field => field.url !== 'active');
        const values = validator(cs);
        for (let round = 0; round < 2; round++) verify(await owner(values, route, cs, '72098002', 'Left arm', 'en-US'), 'U');
      });
      it('preserves inactive-label semantics separately from ordinary wrong-label rejection', async () => {
        const cs = projection('snomed'); const values = validator(cs);
        for (let round = 0; round < 2; round++) {
          const issues = await owner(values, route, cs, '72098002', 'Left arm', 'en-US'); verify(issues, 'N');
          expect(issues.find(issue => issue.code === 'terminology-display-mismatch')?.message).toMatch(/^Inactive Display Name/);
          expect(await owner(values, route, cs, '72098002', 'Entire left arm', 'en-US')).toEqual([]);
        }
      });
    });
  }
});

describe("imported-terminology-inventory-mutation", () => {
  const prefix = 'https://records-fhir.dev/StructureDefinition/imported-terminology-';
  const edition = 'http://snomed.info/sct/900000000000207008/version/20250201';
  const firstCode = '22298006';
  const secondCode = '386661006';
  const detailCode = '271649006';
  const scalar = (url: string, value: unknown, key = 'valueString') => Object.freeze({ url, [key]: value });
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const scope: ActualSelectedScope = Object.freeze({ sourceScopeKey: 'explicit-metadata-fixture-source', fhirFamily: 'R4',
    selectedCanonical: 'http://snomed.info/sct', selectedBusinessVersion: edition,
    requestedCanonical: 'http://snomed.info/sct', requestedBusinessVersion: edition, defaultSelection: 'not-established' });
  function concept(code: string, detailed = false) {
    return Object.freeze({ code, property: Object.freeze([Object.freeze({ code: 'inactive', valueBoolean: false })]),
      ...(detailed ? { extension: Object.freeze([Object.freeze({ url: prefix + 'label-coverage', extension: Object.freeze([
        scalar('completeSourceDescriptions', true, 'valueBoolean'), scalar('sourceDescriptionCount', 0, 'valueInteger'),
      ]) })]) } : {}) });
  }
  function declaration(contract = 'records.fhirsmith.terminology-projection.v2') {
    return Object.freeze({ url: prefix + 'source', extension: Object.freeze([
      scalar('contract', contract, 'valueCode'), scalar('format', 'snomed', 'valueCode'),
      scalar('displayLanguageMatch', 'base-language', 'valueCode'), scalar('sha256', 'a'.repeat(64)), scalar('businessVersion', edition),
      scalar('selection', 'all-named-codes', 'valueCode'), scalar('completeNamedCodeInventory', true, 'valueBoolean'),
      scalar('datasetNamedCodeCount', 2, 'valueInteger'), scalar('projectedNamedCodeCount', 2, 'valueInteger'),
      scalar('descriptionsCompleteForIncludedCodes', false, 'valueBoolean'), scalar('propertiesCompleteForIncludedCodes', false, 'valueBoolean'),
      scalar('relationshipsCompleteForIncludedCodes', false, 'valueBoolean'), scalar('detailSelection', 'code-list', 'valueCode'),
      scalar('detailCodeCount', 1, 'valueInteger'), scalar('detailCodesSha256', hash(JSON.stringify([detailCode]))),
      scalar('detailDescriptionsComplete', true, 'valueBoolean'), scalar('detailPropertiesComplete', false, 'valueBoolean'),
      scalar('detailRelationshipsComplete', false, 'valueBoolean'),
    ]) });
  }
  function resource(concepts: unknown[], extensions: unknown[] = Object.freeze([declaration()]) as unknown as unknown[]) {
    return Object.freeze({ resourceType: 'CodeSystem', url: scope.selectedCanonical, version: edition,
      content: 'fragment', count: 2, caseSensitive: true, compositional: true, concept: concepts, extension: extensions });
  }
  function requireNoFalseMiss(raw: unknown, code: string) {
    const parsed = parseMixedNamedInventory(raw);
    if (parsed.kind === 'unverified') {
      expect(parsed.kind).toBe('unverified');
      return;
    }
    expect(parsed.kind).toBe('named-inventory');
    if (parsed.kind !== 'named-inventory') throw new Error('A recognized V2 input must not fall through to V1');
    const membership = assessSelectedNamedMembership(parsed.definition, scope, code);
    expect(membership.kind).toBe('present');
    expect(importedNamedCodeRejection(membership, code)).toBeUndefined();
  }

  describe('named inventory intrinsic index data stability', () => {
    // Metadata-only mutation controls; these are not primary dataset or original clinical acceptance receipts.
    it('cannot reject a newly exposed present ID through a stale frozen concept-index getter', () => {
      let selected = concept(firstCode);
      const concepts = [selected, concept(detailCode, true)];
      Object.defineProperty(concepts, '0', { get: () => selected, enumerable: true, configurable: false });
      Object.freeze(concepts);
      const raw = resource(concepts);
      parseMixedNamedInventory(raw);
      selected = concept(secondCode);
      requireNoFalseMiss(raw, secondCode);
    });

    it('cannot reject a newly exposed present ID through a frozen own Symbol.iterator closure', () => {
      let selected = concept(firstCode);
      const detailed = concept(detailCode, true);
      const concepts = [selected, detailed];
      Object.defineProperty(concepts, Symbol.iterator, { value: function* () { yield selected; yield detailed; } });
      Object.freeze(concepts);
      const raw = resource(concepts);
      parseMixedNamedInventory(raw);
      selected = concept(secondCode);
      requireNoFalseMiss(raw, secondCode);
    });

    it('cannot retain verified authority after a frozen own source iterator exposes an unknown contract', () => {
      let selected = declaration();
      const extensions: unknown[] = [selected];
      Object.defineProperty(extensions, Symbol.iterator, { value: function* () { yield selected; } });
      Object.freeze(extensions);
      const raw = resource(Object.freeze([concept(firstCode), concept(detailCode, true)]) as unknown as unknown[], extensions);
      parseMixedNamedInventory(raw);
      selected = declaration('records.fhirsmith.terminology-projection.unknown');
      expect(parseMixedNamedInventory(raw).kind).toBe('unverified');
    });

    it('reparses changed ordinary data arrays rather than caching occurrence verdicts', () => {
      const concepts = [concept(firstCode), concept(detailCode, true)];
      const raw = resource(concepts);
      const before = parseMixedNamedInventory(raw);
      expect(before.kind).toBe('named-inventory');
      concepts[0] = concept(secondCode);
      const after = parseMixedNamedInventory(raw);
      expect(after.kind).toBe('named-inventory');
      if (after.kind !== 'named-inventory') throw new Error('Ordinary data mutation must be reinterpreted');
      const membership = assessSelectedNamedMembership(after.definition, scope, secondCode);
      expect(membership.kind).toBe('present');
      expect(importedNamedCodeRejection(membership, secondCode)).toBeUndefined();
    });

    it('retains reusable immutable data membership without turning an existing ID into a miss', () => {
      const raw = resource(Object.freeze([concept(firstCode), concept(detailCode, true)]) as unknown as unknown[]);
      const first = parseMixedNamedInventory(raw);
      const second = parseMixedNamedInventory(raw);
      expect(first.kind).toBe('named-inventory');
      expect(second.kind).toBe('named-inventory');
      requireNoFalseMiss(raw, firstCode);
    });

    it('cannot retain detail authority through a frozen own map-method closure', () => {
      let complete = true;
      const fields = [scalar('completeSourceDescriptions', true, 'valueBoolean'), scalar('sourceDescriptionCount', 0, 'valueInteger')];
      Object.defineProperty(fields, 'map', { value: () => [scalar('completeSourceDescriptions', complete, 'valueBoolean'),
        scalar('sourceDescriptionCount', 0, 'valueInteger')] });
      Object.freeze(fields);
      const detailed = Object.freeze({ code: detailCode, extension: Object.freeze([Object.freeze({ url: prefix + 'label-coverage', extension: fields })]) });
      const raw = resource(Object.freeze([concept(firstCode), detailed]) as unknown as unknown[]);
      parseMixedNamedInventory(raw);
      complete = false;
      expect(parseMixedNamedInventory(raw).kind).toBe('unverified');
    });

    it('cannot mark a present code using the real absence assessment of another code', () => {
      const raw = resource(Object.freeze([concept(firstCode), concept(detailCode, true)]) as unknown as unknown[]);
      const parsed = parseMixedNamedInventory(raw);
      if (parsed.kind !== 'named-inventory') throw new Error('Expected owned metadata definition');
      const absent = assessSelectedNamedMembership(parsed.definition, scope, '721912009');
      expect(absent.kind).toBe('absent-named-concept');
      expect(canAssertNamedCodeRejection(absent, firstCode)).toBe(false);
      expect(importedNamedCodeRejection(absent, firstCode)).toBeUndefined();
      const actual = importedNamedCodeRejection(absent, '721912009');
      expect(actual).toMatchObject({ valid: false, reason: 'code-unknown', incompleteCodeSystem: false });
      if (!actual) throw new Error('Exact same-episode named absence must still be enforceable');
      expect(isImportedNamedCodeRejection(actual, '721912009', scope.selectedCanonical, 'R4', edition)).toBe(true);
      expect(isImportedNamedCodeRejection({ ...actual }, '721912009', scope.selectedCanonical, 'R4', edition)).toBe(false);
    });

    it('cannot manufacture an opaque rejection witness from a copied public assessment', () => {
      const raw = resource(Object.freeze([concept(firstCode), concept(detailCode, true)]) as unknown as unknown[]);
      const parsed = parseMixedNamedInventory(raw);
      if (parsed.kind !== 'named-inventory') throw new Error('Expected owned metadata definition');
      const actual = assessSelectedNamedMembership(parsed.definition, scope, '721912009');
      expect(actual.kind).toBe('absent-named-concept');
      const fabricated = { ...actual };
      expect(canAssertNamedCodeRejection(fabricated, '721912009')).toBe(false);
      expect(importedNamedCodeRejection(fabricated, '721912009')).toBeUndefined();
    });

    it('binds the actual absence and returned witness to a frozen snapshot before caller scope mutation', () => {
      const raw = resource(Object.freeze([concept(firstCode), concept(detailCode, true)]) as unknown as unknown[]);
      const parsed = parseMixedNamedInventory(raw);
      if (parsed.kind !== 'named-inventory') throw new Error('Expected owned metadata definition');
      const caller = { ...scope };
      const actual = assessSelectedNamedMembership(parsed.definition, caller, '721912009');
      expect(actual.kind).toBe('absent-named-concept');
      if (actual.kind !== 'absent-named-concept') throw new Error('Expected exact scoped absence');
      const otherEdition = 'http://snomed.info/sct/999000041000000102/version/20250701';
      caller.sourceScopeKey = 'different-source-after-call';
      caller.selectedBusinessVersion = otherEdition;
      caller.requestedBusinessVersion = otherEdition;
      caller.fhirFamily = 'R5';
      expect(Object.isFrozen(actual)).toBe(true);
      expect(Object.isFrozen(actual.scope)).toBe(true);
      expect(actual.scope).toEqual(scope);
      const result = importedNamedCodeRejection(actual, '721912009');
      expect(result).toMatchObject({ valid: false, reason: 'code-unknown' });
      if (!result) throw new Error('Caller mutation must not change the completed exact scope proof');
      expect(isImportedNamedCodeRejection(result, '721912009', scope.selectedCanonical, 'R4', edition)).toBe(true);
      expect(isImportedNamedCodeRejection(result, '721912009', scope.selectedCanonical, 'R5', otherEdition)).toBe(false);
      expect(result.message).toContain(edition);
      expect(result.message).not.toContain(otherEdition);
    });

    it('never binds a selected edition that differs between accessor validation and scope capture', () => {
      const raw = resource(Object.freeze([concept(firstCode), concept(detailCode, true)]) as unknown as unknown[]);
      const parsed = parseMixedNamedInventory(raw);
      if (parsed.kind !== 'named-inventory') throw new Error('Expected owned metadata definition');
      let reads = 0;
      const caller = { ...scope };
      Object.defineProperty(caller, 'selectedBusinessVersion', { enumerable: true, get: () => ++reads === 1
        ? edition : 'http://snomed.info/sct/999000041000000102/version/20250701' });
      const assessment = assessSelectedNamedMembership(parsed.definition, caller, '721912009');
      if (assessment.kind === 'unverified') {
        expect(assessment.kind).toBe('unverified');
        return;
      }
      expect(assessment.kind).toBe('absent-named-concept');
      if (assessment.kind !== 'absent-named-concept') throw new Error('Expected absent metadata ID or unsafe-scope U');
      expect(assessment.scope.selectedBusinessVersion).toBe(parsed.definition.businessVersion);
      expect(assessment.scope.selectedBusinessVersion).toBe(assessment.scope.requestedBusinessVersion);
    });

    it('cannot substitute a foreign intrinsic index by mutating the returned cached parse envelope', () => {
      const original = resource(Object.freeze([concept(firstCode), concept(detailCode, true)]) as unknown as unknown[]);
      const other = resource(Object.freeze([concept(secondCode), concept(detailCode, true)]) as unknown as unknown[]);
      const parsed = parseMixedNamedInventory(original);
      const foreign = parseMixedNamedInventory(other);
      if (parsed.kind !== 'named-inventory' || foreign.kind !== 'named-inventory') throw new Error('Expected two owned metadata definitions');
      expect(Object.isFrozen(parsed)).toBe(true);
      expect(Reflect.set(parsed, 'definition', foreign.definition)).toBe(false);
      const again = parseMixedNamedInventory(original);
      if (again.kind !== 'named-inventory') throw new Error('Original immutable definition must remain selected');
      expect(again.definition.resource).toBe(original);
      const membership = assessSelectedNamedMembership(again.definition, scope, firstCode);
      expect(membership.kind).toBe('present');
      expect(importedNamedCodeRejection(membership, firstCode)).toBeUndefined();
    });
  });


  describe('owned named inventory equality and display presence', () => {
    it('reuses its immutable named index for equality without borrowing relationship coverage', () => {
      const raw = resource(Object.freeze([concept(firstCode), concept(detailCode, true)]) as unknown as unknown[]) as unknown as CodeSystem;
      const parsed = parseMixedNamedInventory(raw);
      for (let round = 0; round < 3; round++) {
        expect(findImportedInventoryConcept(raw, firstCode)?.code).toBe(firstCode);
        expect(findImportedInventoryConcept(raw, secondCode)).toBeNull();
        expect(conceptFilterMembership(raw, firstCode, { property: 'concept', op: '=', value: firstCode })).toBe(true);
        expect(conceptFilterMembership(raw, firstCode, { property: 'concept', op: '=', value: detailCode })).toBe(false);
        expect(conceptFilterMembership(raw, firstCode, { property: 'concept', op: '=', value: secondCode })).toBeNull();
        expect(conceptFilterMembership(raw, firstCode, { property: 'concept', op: 'is-not-a', value: detailCode })).toBeNull();
        expect(parseMixedNamedInventory(raw)).toBe(parsed);
      }
    });

    it.each(['resource', 'concept'] as const)('cannot retain equality through a mutable %s modifier array beneath a frozen capture', location => {
      const modifiers: unknown[] = [];
      const first = location === 'concept' ? Object.freeze({ ...concept(firstCode), modifierExtension: modifiers }) : concept(firstCode);
      const base = resource(Object.freeze([first, concept(detailCode, true)]) as unknown as unknown[]);
      const raw = (location === 'resource' ? Object.freeze({ ...base, modifierExtension: modifiers }) : base) as unknown as CodeSystem;
      expect(conceptFilterMembership(raw, firstCode, { property: 'concept', op: '=', value: firstCode })).toBe(true);
      modifiers.push({ url: 'http://example.test/modifier' });
      expect(findImportedInventoryConcept(raw, firstCode)).toBeNull();
      expect(conceptFilterMembership(raw, firstCode, { property: 'concept', op: '=', value: firstCode })).toBeNull();
    });
  });
});

describe("mii-2027-sofa-ballot3", () => {
  interface SofaMetadataFixture {
    originalProfile: StructureDefinition;
    patchedProfile: StructureDefinition;
  }

  const sofaFixture = fixture as unknown as SofaMetadataFixture;

  const SOFA_COMPONENT_SPECS = [
    { sliceName: 'respiratory', loinc: '96823-0', loincDisplay: 'Respiration [Score] SOFA', sct: 'xxxx', sctDisplay: 'SOFA Subscore - Respiratory', score: 2 },
    { sliceName: 'cardiovascular', loinc: '96826-3', loincDisplay: 'Cardiovascular [Score] SOFA', sct: 'xxx', sctDisplay: 'SOFA Subscore - Cardiovascular', score: 3 },
    { sliceName: 'hepatic', loinc: '96825-5', loincDisplay: 'Liver [Score] SOFA', sct: 'xxx', sctDisplay: 'SOFA Subscore - Hepatic', score: 1 },
    { sliceName: 'coagulation', loinc: '96824-8', loincDisplay: 'Coagulation [Score] SOFA', sct: 'xxx', sctDisplay: 'SOFA Subscore - Coagulation', score: 1 },
    { sliceName: 'renal', loinc: '96828-9', loincDisplay: 'Renal [Score] SOFA', sct: 'xxx', sctDisplay: 'SOFA Subscore - Renal', score: 2 },
    { sliceName: 'neurological', loinc: '96827-1', loincDisplay: 'Central nervous system [Score] SOFA', sct: 'xxxx', sctDisplay: 'SOFA Subscore - Neurological', score: 1 },
  ] as const;

  function createSofaComponent(
    spec: (typeof SOFA_COMPONENT_SPECS)[number],
    scoreOverride?: number,
  ) {
    return {
      code: {
        coding: [
          { system: 'http://loinc.org', code: spec.loinc, display: spec.loincDisplay },
          { system: 'http://snomed.info/sct', code: spec.sct, display: spec.sctDisplay },
        ],
      },
      valueInteger: scoreOverride ?? spec.score,
    };
  }

  function createSofaObservation(options: {
    totalScore?: number;
    codingCount?: 1 | 2;
    components?: Array<ReturnType<typeof createSofaComponent>>;
  } = {}) {
    const codings = [
      { system: 'http://loinc.org', code: '96789-3', display: 'Sequential Organ Failure Assessment SOFA' },
      ...(options.codingCount === 2
        ? [{
          system: 'http://snomed.info/sct',
          code: '1187491009',
          display: 'Sequential Organ Failure Assessment score (observable entity)',
        }]
        : []),
    ];
    return {
      resourceType: 'Observation',
      id: 'sofa-2027-synthetic',
      meta: {
        profile: [
          'https://www.medizininformatik-initiative.de/fhir/ext/modul-icu/StructureDefinition/mii-pr-icu-score-sofa|2027.0.0-ballot.3',
        ],
      },
      status: 'final',
      code: { coding: codings },
      subject: { reference: 'Patient/synthetic' },
      valueInteger: options.totalScore ?? 10,
      component: options.components ?? SOFA_COMPONENT_SPECS.map(spec => createSofaComponent(spec)),
    };
  }

  function countByCode(issues: ValidationIssue[], code: string): number {
    return issues.filter(issue => issue.code === code).length;
  }

  describe('MII 2027.0.0-ballot.3 SOFA slicing and range constraints', () => {
    const slicingValidator = new SlicingValidator({ valueSetLoader: null });
    const constraintValidator = new ConstraintValidator();

    it('flags undiscriminated slices and invalid nested discriminator in published ballot.3', async () => {
      const codeSlicing = await extractSlicingInfo(
        'Observation.code.coding',
        sofaFixture.originalProfile,
        async () => null,
        null,
      );
      const ieeeSlice = codeSlicing.slices.find(slice => slice.sliceName === 'ieee11073');
      expect(ieeeSlice?.undiscriminated).toBe(true);

      const componentSlicing = await extractSlicingInfo(
        'Observation.component',
        sofaFixture.originalProfile,
        async () => null,
        null,
      );
      expect(componentSlicing.slices).toHaveLength(6);
      expect(componentSlicing.slices.every(slice => slice.undiscriminated === true)).toBe(true);

      const nestedSlicing = await extractSlicingInfo(
        'Observation.component.code.coding',
        sofaFixture.originalProfile,
        async () => null,
        null,
        'Observation.component:respiratory.code.coding',
      );
      expect(nestedSlicing.slicing.discriminator).toEqual([{ path: 'coding', type: 'pattern' }]);

      const observation = createSofaObservation({ codingCount: 1 });
      const codeIssues = await slicingValidator.validateSlicing(
        observation.code.coding,
        'Observation.code.coding',
        sofaFixture.originalProfile,
        undefined,
        undefined,
        'R4',
        observation,
        'Observation.code.coding',
      );
      const componentIssues = await slicingValidator.validateSlicing(
        observation.component,
        'Observation.component',
        sofaFixture.originalProfile,
        undefined,
        undefined,
        'R4',
        observation,
        'Observation.component',
      );

      // Mirrors the R09 finding: 1 ieee11073 error + 6*6 component slice errors = 37 errors
      expect(countByCode(codeIssues, 'profile-slice-validation-error')).toBe(1);
      expect(countByCode(componentIssues, 'profile-slice-validation-error')).toBe(36);
      expect(countByCode(componentIssues, 'profile-slice-open-unmatched')).toBe(6);

      const nestedIssues = await slicingValidator.validateSlicing(
        observation.component[0].code.coding,
        'Observation.component.code.coding',
        sofaFixture.originalProfile,
        undefined,
        'Observation.component:respiratory.code.coding',
        'R4',
        observation,
        'Observation.component[0].code.coding',
      );
      expect(countByCode(nestedIssues, 'profile-slice-validation-incomplete')).toBe(1);
    });

    it('reproduces upstream valueInteger constraint failure and verifies $this draft fix bounds', async () => {
      const validObservation = createSofaObservation({ totalScore: 10 });
      const upstreamIssues = await constraintValidator.validate(
        validObservation,
        sofaFixture.originalProfile.snapshot?.element ?? [],
        sofaFixture.originalProfile.url,
      );
      expect(
        upstreamIssues.some(issue => issue.ruleId === 'sofa-score-range' && issue.severity === 'error'),
      ).toBe(true);

      const patchedValidIssues = await constraintValidator.validate(
        validObservation,
        sofaFixture.patchedProfile.snapshot?.element ?? [],
        sofaFixture.patchedProfile.url,
      );
      expect(
        patchedValidIssues.filter(issue => issue.ruleId === 'sofa-score-range' || issue.ruleId === 'sofa-component-range'),
      ).toEqual([]);

      const outOfRangeObservation = createSofaObservation({
        totalScore: 25,
        components: [
          createSofaComponent(SOFA_COMPONENT_SPECS[0], 5),
          ...SOFA_COMPONENT_SPECS.slice(1).map(spec => createSofaComponent(spec)),
        ],
      });
      const outOfRangeIssues = await constraintValidator.validate(
        outOfRangeObservation,
        sofaFixture.patchedProfile.snapshot?.element ?? [],
        sofaFixture.patchedProfile.url,
      );
      expect(outOfRangeIssues.some(issue => issue.ruleId === 'sofa-score-range')).toBe(true);
      expect(outOfRangeIssues.some(issue => issue.ruleId === 'sofa-component-range')).toBe(true);
    });

    it('validates all 6 SOFA component slices cleanly after pattern and $this fixes', async () => {
      const observation = createSofaObservation({ codingCount: 2 });

      const codeIssues = await slicingValidator.validateSlicing(
        observation.code.coding,
        'Observation.code.coding',
        sofaFixture.patchedProfile,
        undefined,
        undefined,
        'R4',
        observation,
        'Observation.code.coding',
      );
      expect(codeIssues).toEqual([]);

      const componentIssues = await slicingValidator.validateSlicing(
        observation.component,
        'Observation.component',
        sofaFixture.patchedProfile,
        undefined,
        undefined,
        'R4',
        observation,
        'Observation.component',
      );
      expect(componentIssues).toEqual([]);

      const nestedIssues = await slicingValidator.validateSlicing(
        observation.component[0].code.coding,
        'Observation.component.code.coding',
        sofaFixture.patchedProfile,
        undefined,
        'Observation.component:respiratory.code.coding',
        'R4',
        observation,
        'Observation.component[0].code.coding',
      );
      expect(nestedIssues).toEqual([]);

      const duplicateComponent = [
        ...SOFA_COMPONENT_SPECS.slice(0, 5).map(spec => createSofaComponent(spec)),
        createSofaComponent(SOFA_COMPONENT_SPECS[0]),
      ];
      const duplicateIssues = await slicingValidator.validateSlicing(
        duplicateComponent,
        'Observation.component',
        sofaFixture.patchedProfile,
        undefined,
        undefined,
        'R4',
        observation,
        'Observation.component',
      );
      expect(duplicateIssues.some(issue => issue.code === 'profile-slice-max-cardinality')).toBe(true);
    });
  });
});

describe("property-filter-binding-authority", () => {
  type Filter = NonNullable<ValueSetComposeInclude['filter']>[number];
  const system = ihe.url;
  const active = 'urn:ihe:pcc:xphr:2007';
  const status: Filter = { property: 'status', op: '=', value: 'active' };
  const opaque: Filter = { property: 'opaque', op: '=', value: 'x' };
  const modifierExtension = [{ url: 'https://example.test/unknown-meaning', valueBoolean: true }];
  function changed(overrides: Record<string, unknown> = {}): CodeSystem {
    return { ...structuredClone(ihe), ...overrides } as CodeSystem;
  }
  function factSystem(facts: unknown[], definitions: unknown[] = [{ code: 'status', type: 'code' }]): CodeSystem {
    return changed({ property: definitions, concept: [{ code: active, property: facts }] });
  }
  function harness(cs: CodeSystem = changed(), include?: ValueSetComposeInclude[], exclude?: ValueSetComposeInclude[]) {
    const vs: ValueSet = include ? { ...hl7, compose: { include, exclude } } : structuredClone(hl7);
    const loader = {
      loadCodeSystem: vi.fn(async (): Promise<CodeSystem | null> => cs),
      loadCodeSystemForValueSet: vi.fn(async (_vs?: ValueSet, _system?: string, _fhir?: string, _version?: string): Promise<CodeSystem | null> => cs),
      loadValueSetResource: vi.fn(async (): Promise<ValueSet | null> => vs),
      getIncludeConceptFilters: vi.fn(async () => [{ system, filter: [status] }]),
      getUnenumerableSystemIncludes: vi.fn(async () => []), hasIncompleteExpansion: vi.fn(async () => false),
      getComposeSystems: vi.fn(async () => [system]), hasHostPackageScope: () => false,
    };
    const deps: Parameters<typeof resolveValueSetCodeBinding>[0] = {
      packageLoader: loader as never,
      resolutionConfig: { strategy: 'local-only', serverDelegation: { expandValueSets: false, validateCodes: false, cacheResults: false, cacheTTLSeconds: 0 } },
      getExpandedValueSet: vi.fn(async () => new Set<string>()), hasTerminologyServer: () => false,
      resolveServerForSystem: () => undefined, terminologyDiagnostics: createEmptyTerminologyDiagnostics(),
      twoPhaseShadow: { lookup: vi.fn(async () => undefined), getEnforcedResult: () => undefined, finish: (_lookup: unknown, result: boolean) => result } as never,
      validateViaServer: vi.fn(async (): Promise<CodeBindingOutcome> => 'unverified'), recordUnverifiedBinding: vi.fn(),
    };
    return { cs, vs, loader, deps, exact: (code = active, version = cs.version!) => resolveVersionedLocalBinding(loader, code, system, version, hl7.url, 'R4'),
      unversioned: (code = active) => resolveValueSetCodeBinding(deps, code, system, hl7.url, 'required', 'R4') };
  }
  afterEach(() => vi.restoreAllMocks());
  describe('genuine selected scalar property facts', () => {
    it('IHE status=active is witnessed without an is-a hierarchy or an active concept', () => {
      expect(ihe.hierarchyMeaning).toBe('grouped-by');
      expect(conceptFilterMembership(changed(), active, status)).toBe(true);
    });
    it.each(['1.3.6.1.4.1.19376.1.5.3.1.1.5', '1.3.6.1.4.1.19376.1.5.3.1.1.6'])('repeated genuine comment %s is existential', value => {
      for (const reverse of [false, true]) {
        const cs = changed();
        const concept = cs.concept?.find(entry => entry.code === active);
        if (reverse) concept?.property?.reverse();
        expect(conceptFilterMembership(cs, active, { property: 'comment', op: '=', value })).toBe(true);
      }
    });
    it('genuine explicit Boolean false is not a string truthiness test', () => {
      expect(conceptFilterMembership(participation as CodeSystem, 'ADM', { property: 'conductible', op: '=', value: 'false' })).toBe(true);
      expect(conceptFilterMembership(participation as CodeSystem, 'ADM', { property: 'conductible', op: '=', value: 'true' })).toBeNull();
    });
    it.each(['exact', 'unversioned'] as const)('%s owner selects genuine HL7/IHE cold/warm without expansion', async owner => {
      const check = harness();
      for (let round = 0; round < 2; round++) await expect(owner === 'exact' ? check.exact() : check.unversioned()).resolves.toBe('valid');
      expect(check.deps.getExpandedValueSet).not.toHaveBeenCalled();
      if (owner === 'unversioned') expect(check.loader.loadCodeSystemForValueSet).toHaveBeenCalledWith(check.vs, system, 'R4', undefined);
    });
    it.each(['code', 'string'] as const)('in selects an exact %s fact from a comma-separated list', type => {
      const cs = factSystem([{ code: 'status', [type === 'code' ? 'valueCode' : 'valueString']: 'active' }], [{ code: 'status', type }]);
      for (const value of ['active', 'retired,active', 'active,retired', 'active,active']) {
        expect(conceptFilterMembership(cs, active, { ...status, op: 'in', value })).toBe(true);
      }
      for (const value of ['retired', 'Active,retired', ' active,retired', 'active ,retired', ',active', 'active,', '']) {
        expect(conceptFilterMembership(cs, active, { ...status, op: 'in', value })).toBeNull();
      }
    });
    it('in preserves edition, exclusions, property types and custom-filter boundaries', async () => {
      const filter: Filter = { ...status, op: 'in', value: 'retired,active' };
      const check = harness(changed(), [{ system, filter: [filter] }]);
      await expect(check.exact()).resolves.toBe('valid');
      await expect(check.unversioned()).resolves.toBe('valid');
      await expect(check.exact(active, 'missing')).resolves.toBe('unverified');
      const excluded = harness(changed(), [{ system, filter: [filter] }], [{ system, concept: [{ code: active }] }]);
      await expect(excluded.exact()).resolves.toBe('invalid');
      await expect(excluded.unversioned()).resolves.toBe('invalid');
      expect(conceptFilterMembership(participation as CodeSystem, 'ADM', { property: 'conductible', op: 'in', value: 'false,true' })).toBeNull();
      expect(conceptFilterMembership(changed({ filter: [{ code: 'status', operator: ['in'], value: 'Custom' }] }), active, filter)).toBeNull();
      expect(conceptFilterMembership(factSystem([{ code: 'status', valueString: 'active' }]), active, filter)).toBeNull();
    });
  });
  describe('property authority guards', () => {
    it.each(['complete', 'fragment'] as const)('%s does not certify absence or all repeated values', content => {
      const cs = factSystem([{ code: 'status', valueCode: 'deprecated' }]); cs.content = content;
      expect(conceptFilterMembership(cs, active, status)).toBeNull();
      expect(conceptFilterMembership(cs, 'missing', status)).toBeNull();
      Object.assign(cs, { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/codesystem-properties-mode', valueCode: 'complete' }] });
      expect(conceptFilterMembership(cs, active, status)).toBeNull();
    });
    const cases: Array<[string, CodeSystem, Filter?]> = [
      ['missing property', factSystem([])],
      ['undeclared property', factSystem([{ code: 'status', valueCode: 'active' }], [])],
      ['duplicate definition', factSystem([{ code: 'status', valueCode: 'active' }], [{ code: 'status', type: 'code' }, { code: 'status', type: 'code' }])],
      ['definition modifier', factSystem([{ code: 'status', valueCode: 'active' }], [{ code: 'status', type: 'code', modifierExtension }])],
      ['object type cannot coerce', factSystem([{ code: 'status', valueCode: 'active' }], [{ code: 'status', type: { toString: 'code' } }])],
      ['empty URI', factSystem([{ code: 'status', valueCode: 'active' }], [{ code: 'status', type: 'code', uri: '' }])],
      ['ambiguous value[x]', factSystem([{ code: 'status', valueCode: 'active', valueString: 'active' }])],
      ['wrong typed value', factSystem([{ code: 'status', valueString: 'active' }])],
      ['CodeSystem modifier', changed({ modifierExtension })],
      ['concept modifier', changed({ concept: [{ code: active, modifierExtension, property: [{ code: 'status', valueCode: 'active' }] }] })],
      ['fact modifier', factSystem([{ code: 'status', valueCode: 'active', modifierExtension }])],
      ['duplicate concept', changed({ concept: [{ code: active, property: [{ code: 'status', valueCode: 'active' }] }, { code: active }] })],
      ['case collision', changed({ caseSensitive: false, concept: [{ code: active, property: [{ code: 'status', valueCode: 'active' }] }, { code: active.toUpperCase() }] })],
      ['not-present', changed({ content: 'not-present' })], ['supplement', changed({ content: 'supplement' })], ['example', changed({ content: 'example' })],
      ['malformed filter container', changed({ filter: {} })], ['malformed custom filter', changed({ filter: [null] })],
      ['same-code custom filter', changed({ filter: [{ code: 'status', operator: ['='], value: 'Custom semantics' }] })],
      ['unsupported operator', changed(), { ...status, op: 'not-in' }],
      ['filter modifier', changed(), { ...status, modifierExtension } as Filter],
    ];
    it.each(cases)('%s remains U', (_name, cs, filter) => expect(conceptFilterMembership(cs, active, filter ?? status)).toBeNull());
    it.each([false, true])('duplicate concept stays U with shared-reference=%s', shared => {
      const concept = { code: active, property: [{ code: 'status', valueCode: 'active' }] };
      expect(conceptFilterMembership(changed({ concept: [concept, shared ? concept : structuredClone(concept)] }), active, status)).toBeNull();
    });
    it('a repeated shared subtree cannot hide duplicate child concepts', () => {
      const parent = { code: 'parent', concept: [{ code: active, property: [{ code: 'status', valueCode: 'active' }] }] };
      expect(conceptFilterMembership(changed({ concept: [parent, parent] }), active, status)).toBeNull();
    });
    it.each([false, true])('a shared child under a modified parent remains U with modified-first=%s', modifiedFirst => {
      const concept = { code: active, property: [{ code: 'status', valueCode: 'active' }] };
      const modifiedParent = { code: 'parent', modifierExtension, concept: [concept] };
      expect(conceptFilterMembership(changed({ concept: modifiedFirst ? [modifiedParent, concept] : [concept, modifiedParent] }), active, status)).toBeNull();
    });
    it.each([false, true])('a parent modifier taints its descendants with sibling-first=%s', siblingFirst => {
      const target = { code: active, property: [{ code: 'status', valueCode: 'active' }] };
      const parent = { code: 'parent', modifierExtension, concept: [{ code: 'middle', concept: [target] }] };
      const sibling = { code: 'sibling', property: [{ code: 'status', valueCode: 'active' }] };
      const cs = changed({ concept: siblingFirst ? [sibling, parent] : [parent, sibling] });
      expect(conceptFilterMembership(cs, active, status)).toBeNull();
      expect(conceptFilterMembership(cs, 'sibling', status)).toBe(true);
    });
    it('genuine UK custom filter collision remains U', () => {
      expect(conceptFilterMembership(collision as CodeSystem, 'married-or-civil-partner', { property: 'ApplicableCountry', op: '=', value: 'England' })).toBeNull();
    });
    it('an unrelated declared custom filter does not erase a trusted fact', () => {
      expect(conceptFilterMembership(changed({ filter: [{ code: 'unrelated', operator: ['='], value: 'Other semantics' }] }), active, status)).toBe(true);
    });
    it.each([null, { code: 'status', valueString: 'active' }, { code: 'status', valueCode: 'active', modifierExtension }])('trusted matching sibling survives an unknown row %j in both orders', unknown => {
      const trusted = { code: 'status', valueCode: 'active' };
      for (const facts of [[unknown, trusted], [trusted, unknown]]) expect(conceptFilterMembership(factSystem(facts), active, status)).toBe(true);
    });
    it.each(['code', 'string'] as const)('%s equality keeps case and whitespace', type => {
      const cs = factSystem([{ code: 'status', [type === 'code' ? 'valueCode' : 'valueString']: 'active' }], [{ code: 'status', type }]);
      expect(conceptFilterMembership(cs, active, status)).toBe(true);
      for (const value of ['Active', ' active', 'active ']) expect(conceptFilterMembership(cs, active, { ...status, value })).toBeNull();
    });
    it.each(['false', 'true'])('Boolean literal %s needs the actual Boolean type', value => {
      const cs = factSystem([{ code: 'status', valueBoolean: value === 'true' }], [{ code: 'status', type: 'boolean' }]);
      expect(conceptFilterMembership(cs, active, { ...status, value })).toBe(true);
      cs.concept![0].property = [{ code: 'status', valueBoolean: value } as never];
      expect(conceptFilterMembership(cs, active, { ...status, value })).toBeNull();
    });
    it.each(['FALSE', '0', ' true ', ''])('invalid Boolean literal %j stays U', value => {
      expect(conceptFilterMembership(factSystem([{ code: 'status', valueBoolean: false }], [{ code: 'status', type: 'boolean' }]), active, { ...status, value })).toBeNull();
    });
    it.each([
      ['Coding', { valueCoding: { system: 'https://foreign.test', version: 'other', code: 'active' } }, 'active'],
      ['integer', { valueInteger: 1 }, '1'], ['decimal', { valueDecimal: 1.5 }, '1.5'],
      ['dateTime', { valueDateTime: '2020-01-01' }, '2020-01-01'],
    ])('%s is not coerced to a code-only fact', (type, fact, value) => {
      expect(conceptFilterMembership(factSystem([{ code: 'status', ...fact as object }], [{ code: 'status', type }]), active, { ...status, value: value as string })).toBeNull();
    });
  });
  describe('property compose algebra and selected editions', () => {
    it.each([
      ['P AND known concept N', [{ system, filter: [status, { property: 'concept', op: '=', value: 'urn:ihe:qrph:mch:2009' }] }], 'invalid'],
      ['P AND U', [{ system, filter: [status, opaque] }], 'unverified'],
      ['false AND U', [{ system, concept: [{ code: 'other' }], filter: [opaque] }], 'invalid'],
      ['P OR U', [{ system, filter: [status] }, { system, filter: [opaque] }], 'valid'],
      ['N OR U', [{ system, concept: [{ code: 'other' }], filter: [status] }, { system, filter: [opaque] }], 'unverified'],
      ['systemless property', [{ filter: [status] }], 'unverified'],
    ] as const)('%s under exact/unversioned', async (_name, entries, outcome) => {
      const check = harness(changed(), structuredClone(entries) as ValueSetComposeInclude[]);
      await expect(check.exact()).resolves.toBe(outcome); await expect(check.unversioned()).resolves.toBe(outcome);
    });
    it.each([true, false])('known exclusion=%s cannot be bypassed by a legacy expansion hit', async known => {
      const check = harness(changed(), [{ system, filter: [status] }], [{ system, ...(known ? { concept: [{ code: active }] } : { filter: [opaque] }) }]);
      vi.mocked(check.deps.getExpandedValueSet).mockResolvedValue(new Set([`${system}|${active}`]));
      await expect(check.exact()).resolves.toBe(known ? 'invalid' : 'unverified');
      await expect(check.unversioned()).resolves.toBe(known ? 'invalid' : 'unverified');
    });
    it('a foreign-edition exclusion cannot erase included edition A', async () => {
      const a = changed({ version: 'A' }); const b = changed({ version: 'B' });
      const check = harness(a, [{ system, version: 'A', filter: [status] }], [{ system, version: 'B', concept: [{ code: active }] }]);
      check.loader.loadCodeSystemForValueSet.mockImplementation(async (_vs, _system, _fhir, version) => version === 'B' ? b : a);
      await expect(check.unversioned()).resolves.toBe('valid');
    });
    it('missing exact edition cannot borrow a bare selected source', async () => {
      await expect(harness().exact(active, 'missing')).resolves.toBe('unverified');
    });
    it('a new unversioned invocation cannot reuse an earlier source fact', async () => {
      const check = harness(); await expect(check.unversioned()).resolves.toBe('valid');
      check.loader.loadCodeSystemForValueSet.mockResolvedValue(factSystem([{ code: 'status', valueCode: 'deprecated' }]));
      await expect(check.unversioned()).resolves.toBe('unverified');
    });
  });
});

describe("resource-specific-constraints-validator", () => {
  const MII_MEDICATION_STATEMENT_PROFILE =
    'https://www.medizininformatik-initiative.de/fhir/core/modul-medikation/StructureDefinition/MedicationStatement|2026.0.1';

  describe('ResourceSpecificConstraintsValidator Condition constraints', () => {
    it('does not report con-3 for encounter-diagnosis Conditions without clinicalStatus', () => {
      const issues = resourceSpecificConstraintsValidator.validate({
        resourceType: 'Condition',
        category: [{
          coding: [{
            system: 'http://terminology.hl7.org/CodeSystem/condition-category',
            code: 'encounter-diagnosis',
          }],
        }],
      });

      expect(issues.find(issue => issue.ruleId === 'con-3')).toBeUndefined();
    });

    it('reports con-3 for problem-list Conditions without clinicalStatus', () => {
      const issues = resourceSpecificConstraintsValidator.validate({
        resourceType: 'Condition',
        verificationStatus: {
          coding: [{
            system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status',
            code: 'confirmed',
          }],
        },
        category: [{
          coding: [{
            system: 'http://terminology.hl7.org/CodeSystem/condition-category',
            code: 'problem-list-item',
          }],
        }],
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'profile-constraint-warning',
        severity: 'warning',
        path: 'Condition.clinicalStatus',
        ruleId: 'con-3',
      }));
    });

    it('does not report con-3 when verificationStatus is entered-in-error', () => {
      const issues = resourceSpecificConstraintsValidator.validate({
        resourceType: 'Condition',
        verificationStatus: {
          coding: [{
            system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status',
            code: 'entered-in-error',
          }],
        },
        category: [{
          coding: [{
            system: 'http://terminology.hl7.org/CodeSystem/condition-category',
            code: 'problem-list-item',
          }],
        }],
      });

      expect(issues.find(issue => issue.ruleId === 'con-3')).toBeUndefined();
    });

    it('does not report con-5 for confirmed encounter-diagnosis Conditions without clinicalStatus', () => {
      const issues = resourceSpecificConstraintsValidator.validate({
        resourceType: 'Condition',
        verificationStatus: {
          coding: [{
            system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status',
            code: 'confirmed',
          }],
        },
        category: [{
          coding: [{
            system: 'http://terminology.hl7.org/CodeSystem/condition-category',
            code: 'encounter-diagnosis',
          }],
        }],
      });

      expect(issues.find(issue => issue.code === 'con-5-violation')).toBeUndefined();
    });

    it('reports con-5 when entered-in-error Conditions include clinicalStatus', () => {
      const issues = resourceSpecificConstraintsValidator.validate({
        resourceType: 'Condition',
        clinicalStatus: {
          coding: [{
            system: 'http://terminology.hl7.org/CodeSystem/condition-clinical',
            code: 'active',
          }],
        },
        verificationStatus: {
          coding: [{
            system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status',
            code: 'entered-in-error',
          }],
        },
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'con-5-violation',
        severity: 'error',
        path: 'Condition.clinicalStatus',
      }));
    });

    it('uses the status-system coding even when another coding appears first', () => {
      const issues = resourceSpecificConstraintsValidator.validate({
        resourceType: 'Condition',
        clinicalStatus: {
          coding: [
            { system: 'http://example.org/status', code: 'custom' },
            {
              system: 'http://terminology.hl7.org/CodeSystem/condition-clinical',
              code: 'active',
            },
          ],
        },
        verificationStatus: {
          coding: [
            null,
            { system: 'http://example.org/status', code: 'custom' },
            {
              system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status',
              code: 'entered-in-error',
            },
          ],
        },
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'con-5-violation',
      }));
    });

    it('does not treat a colliding category code from another system as problem-list-item', () => {
      const issues = resourceSpecificConstraintsValidator.validate({
        resourceType: 'Condition',
        category: [{
          coding: [{
            system: 'http://example.org/custom-category',
            code: 'problem-list-item',
          }],
        }],
      });

      expect(issues.find(issue => issue.ruleId === 'con-3')).toBeUndefined();
    });
  });

  describe('ResourceSpecificConstraintsValidator malformed and repeated structures', () => {
    it('ignores malformed Patient contacts and rejects null-only telecom arrays', () => {
      const issues = resourceSpecificConstraintsValidator.validate({
        resourceType: 'Patient',
        contact: [
          null,
          42,
          {},
          { telecom: [null] },
          { telecom: [{ system: 'phone', value: '123' }] },
        ],
      });

      expect(issues.filter(issue => issue.code === 'pat-1-violation').map(issue => issue.path)).toEqual([
        'Patient.contact[2]',
        'Patient.contact[3]',
      ]);
    });

    it('checks Bundle entry rules without crashing on malformed siblings', () => {
      const issues = resourceSpecificConstraintsValidator.validate({
        resourceType: 'Bundle',
        type: 'collection',
        total: null,
        entry: [
          null,
          42,
          { request: {} },
          { response: {} },
        ],
      });

      expect(issues.map(issue => issue.code)).toEqual([
        'bdl-3-violation',
        'bdl-4-violation',
      ]);
      expect(issues.map(issue => issue.path)).toEqual([
        'Bundle.entry[2].request',
        'Bundle.entry[3].response',
      ]);
    });

    it('reports nested empty Composition sections at their concrete path', () => {
      const issues = resourceSpecificConstraintsValidator.validate({
        resourceType: 'Composition',
        section: [{
          section: [{}],
        }],
      });

      expect(issues).toEqual([
        expect.objectContaining({
          code: 'cmp-1-violation',
          path: 'Composition.section[0].section[0]',
        }),
      ]);
    });

    it('counts a section Narrative without its div as present text for cmp-1, as FHIRPath does', () => {
      const issues = resourceSpecificConstraintsValidator.validate({
        resourceType: 'Composition',
        section: [{ title: 'History', text: { status: 'generated' } }],
      });

      expect(issues.filter(issue => issue.code === 'cmp-1-violation')).toEqual([]);
    });

    it('contains cyclic Composition sections', () => {
      const section: Record<string, unknown> = {};
      section.section = [section];

      expect(() => resourceSpecificConstraintsValidator.validate({
        resourceType: 'Composition',
        section: [section],
      })).not.toThrow();
    });

    it('ignores resources without a usable resourceType', () => {
      expect(resourceSpecificConstraintsValidator.validate(null)).toEqual([]);
      expect(resourceSpecificConstraintsValidator.validate({ resourceType: 42 })).toEqual([]);
    });
  });

  it('does not impose German medication policy in the generic FHIR constraints', () => {
    expect(resourceSpecificConstraintsValidator.validate({ resourceType: 'MedicationStatement',
      dosage: [{ timing: { repeat: { frequency: 1, period: 1, periodUnit: 'd' } } }],
    }, [], MII_MEDICATION_STATEMENT_PROFILE)).toEqual([]);
  });
});

describe("security-validator-pii-locale", () => {
  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  function makeResource(overrides: Record<string, any> = {}) {
      return { resourceType: 'Patient', ...overrides };
  }

  function narrativeResource(text: string) {
      return makeResource({ text: { div: `<div>${text}</div>` } });
  }

  function identifierResource(value: string) {
      return makeResource({ identifier: [{ value }] });
  }

  // ---------------------------------------------------------------------------
  // DE-locale narrative detection
  // ---------------------------------------------------------------------------

  describe('SecurityValidator — DE locale narrative detection', () => {
      const validator = new SecurityValidator({ piiLocale: 'de' });

      it('detects KVNR in narrative', () => {
          const issues = validator.validate(narrativeResource('Patient KVNR: A123456789'));
          expect(issues.some(i => i.code === 'security-phi-kvnr-detected')).toBe(true);
      });

      it('detects bare KVNR pattern (letter + 9 digits)', () => {
          const issues = validator.validate(narrativeResource('ID ist B987654321 laut Karte'));
          expect(issues.some(i => i.code === 'security-phi-kvnr-detected')).toBe(true);
      });

      it('detects Versichertennummer label', () => {
          const issues = validator.validate(narrativeResource('Versichertennummer: C111222333'));
          expect(issues.some(i => i.code === 'security-phi-kvnr-detected')).toBe(true);
      });

      it('detects Steuer-ID in narrative', () => {
          const issues = validator.validate(narrativeResource('Steuer-ID: 12345678901'));
          expect(issues.some(i => i.code === 'security-phi-steuerid-detected')).toBe(true);
      });

      it('detects IdNr variant', () => {
          const issues = validator.validate(narrativeResource('IdNr: 12345678901'));
          expect(issues.some(i => i.code === 'security-phi-steuerid-detected')).toBe(true);
      });

      it('detects German phone number (+49)', () => {
          const issues = validator.validate(narrativeResource('Telefon: +49 30 12345678'));
          expect(issues.some(i => i.code === 'security-phi-de-phone-in-narrative')).toBe(true);
      });

      it('detects German phone number (0-prefix)', () => {
          const issues = validator.validate(narrativeResource('Anruf: 030/12345678'));
          expect(issues.some(i => i.code === 'security-phi-de-phone-in-narrative')).toBe(true);
      });

      it('detects German address', () => {
          const issues = validator.validate(narrativeResource('Wohnt in Hauptstraße 42'));
          expect(issues.some(i => i.code === 'security-phi-de-address-in-narrative')).toBe(true);
      });

      it('detects DE IBAN in narrative', () => {
          const issues = validator.validate(narrativeResource('IBAN: DE89 3704 0044 0532 0130 00'));
          expect(issues.some(i => i.code === 'security-phi-iban-in-narrative')).toBe(true);
      });

      it('does NOT fire US SSN pattern when locale is de', () => {
          const issues = validator.validate(narrativeResource('SSN: 123-45-6789'));
          expect(issues.some(i => i.code === 'security-phi-ssn-detected')).toBe(false);
      });

      it('does NOT fire US phone pattern when locale is de', () => {
          const issues = validator.validate(narrativeResource('Call (212) 555-0100'));
          expect(issues.some(i => i.code === 'security-phi-phone-in-narrative')).toBe(false);
      });
  });

  // ---------------------------------------------------------------------------
  // DE-locale identifier detection
  // ---------------------------------------------------------------------------

  describe('SecurityValidator — DE locale identifier detection', () => {
      const validator = new SecurityValidator({ piiLocale: 'de' });

      it('detects KVNR in identifier value', () => {
          const issues = validator.validate(identifierResource('A123456789'));
          expect(issues.some(i => i.code === 'security-sensitive-kvnr-identifier')).toBe(true);
      });

      it('detects Steuer-ID in identifier value', () => {
          const issues = validator.validate(identifierResource('Steuer-ID: 12345678901'));
          expect(issues.some(i => i.code === 'security-sensitive-steuerid-identifier')).toBe(true);
      });

      it('detects IKNR in identifier value', () => {
          const issues = validator.validate(identifierResource('IKNR: 123456789'));
          expect(issues.some(i => i.code === 'security-sensitive-iknr-identifier')).toBe(true);
      });

      it('detects IBAN in identifier value', () => {
          const issues = validator.validate(identifierResource('DE89370400440532013000'));
          expect(issues.some(i => i.code === 'security-sensitive-iban-identifier')).toBe(true);
      });

      it('does NOT fire SSN pattern when locale is de', () => {
          const issues = validator.validate(identifierResource('123-45-6789'));
          expect(issues.some(i => i.code === 'security-sensitive-ssn-identifier')).toBe(false);
      });
  });

  // ---------------------------------------------------------------------------
  // US-locale isolation
  // ---------------------------------------------------------------------------

  describe('SecurityValidator — US locale isolation', () => {
      const validator = new SecurityValidator({ piiLocale: 'us' });

      it('fires SSN detection in narrative', () => {
          const issues = validator.validate(narrativeResource('SSN: 123-45-6789'));
          expect(issues.some(i => i.code === 'security-phi-ssn-detected')).toBe(true);
      });

      it('does NOT fire KVNR detection in narrative', () => {
          const issues = validator.validate(narrativeResource('KVNR: A123456789'));
          expect(issues.some(i => i.code === 'security-phi-kvnr-detected')).toBe(false);
      });

      it('does NOT fire DE IBAN detection in narrative', () => {
          const issues = validator.validate(narrativeResource('IBAN: DE89 3704 0044 0532 0130 00'));
          expect(issues.some(i => i.code === 'security-phi-iban-in-narrative')).toBe(false);
      });
  });

  // ---------------------------------------------------------------------------
  // 'all' locale — both US and DE
  // ---------------------------------------------------------------------------

  describe('SecurityValidator — all locale fires both', () => {
      const validator = new SecurityValidator({ piiLocale: 'all' });

      it('fires SSN detection', () => {
          const issues = validator.validate(narrativeResource('SSN: 123-45-6789'));
          expect(issues.some(i => i.code === 'security-phi-ssn-detected')).toBe(true);
      });

      it('fires KVNR detection', () => {
          const issues = validator.validate(narrativeResource('KVNR: A123456789'));
          expect(issues.some(i => i.code === 'security-phi-kvnr-detected')).toBe(true);
      });

      it('fires both US phone and DE phone detection', () => {
          const resource = narrativeResource('Call 212-555-0100 or +49 30 12345678');
          const issues = validator.validate(resource);
          expect(issues.some(i => i.code === 'security-phi-phone-in-narrative')).toBe(true);
          expect(issues.some(i => i.code === 'security-phi-de-phone-in-narrative')).toBe(true);
      });

      it('fires DE IBAN detection', () => {
          const issues = validator.validate(narrativeResource('IBAN: DE89 3704 0044 0532 0130 00'));
          expect(issues.some(i => i.code === 'security-phi-iban-in-narrative')).toBe(true);
      });
  });

  // ---------------------------------------------------------------------------
  // Default locale is 'us'
  // ---------------------------------------------------------------------------

  describe('SecurityValidator — default locale', () => {
      const validator = new SecurityValidator();

      it('defaults to US locale (detects SSN)', () => {
          const issues = validator.validate(narrativeResource('SSN: 123-45-6789'));
          expect(issues.some(i => i.code === 'security-phi-ssn-detected')).toBe(true);
      });

      it('defaults to US locale (no KVNR)', () => {
          const issues = validator.validate(narrativeResource('KVNR: A123456789'));
          expect(issues.some(i => i.code === 'security-phi-kvnr-detected')).toBe(false);
      });
  });

  // ---------------------------------------------------------------------------
  // Locale-independent patterns still fire regardless
  // ---------------------------------------------------------------------------

  describe('SecurityValidator — locale-independent patterns', () => {
      it('detects email regardless of locale', () => {
          for (const locale of ['us', 'de', 'all'] as const) {
              const v = new SecurityValidator({ piiLocale: locale });
              const issues = v.validate(narrativeResource('Contact: patient@example.com'));
              expect(issues.some(i => i.code === 'security-phi-email-in-narrative')).toBe(true);
          }
      });

      it('detects DOB regardless of locale', () => {
          for (const locale of ['us', 'de', 'all'] as const) {
              const v = new SecurityValidator({ piiLocale: locale });
              const issues = v.validate(narrativeResource('DOB: 01/15/1990'));
              expect(issues.some(i => i.code === 'security-phi-dob-in-narrative')).toBe(true);
          }
      });
  });
});

describe("universal-constraints-validator", () => {
  describe('universalConstraintsValidator', () => {
    it('reports ele-1 for a primitive written as an empty string', () => {
      const issues = universalConstraintsValidator.validateElementConstraints({
        resourceType: 'Patient',
        name: [{ text: '', given: ['', 'Anna'], _given: [{ extension: [{ url: 'http://example.org/reason', valueCode: 'masked' }] }, null] }],
        gender: '',
        _gender: { id: 'g' },
      });

      expect(issues.filter(issue => issue.code === 'ele-1-violation').map(issue => issue.path).sort())
        .toEqual(['Patient.gender', 'Patient.name[0].text']);
    });

    it('does not report ele-1 when a primitive sidecar-only child has extensions', () => {
      const issues = universalConstraintsValidator.validate({
        resourceType: 'Observation',
        id: 'obs-heart-rate',
        subject: {
          _reference: {
            extension: [{
              url: 'http://hl7.org/fhir/uv/sdc/StructureDefinition/sdc-questionnaire-templateExtractValue',
              valueString: "'Patient/' + %resource.item.where(linkId='patient-id').answer.valueString",
            }],
          },
        },
      });

      expect(issues.some(issue => issue.code === 'ele-1-violation')).toBe(false);
    });

    it('does not report ele-1 when a repeating primitive sidecar array has extensions', () => {
      const issues = universalConstraintsValidator.validate({
        resourceType: 'ActivityDefinition',
        id: 'administer-zika-virus-exposure-assessment',
        timingTiming: {
          _event: [{
            extension: [{
              url: 'http://hl7.org/fhir/StructureDefinition/cqf-expression',
              valueExpression: {
                language: 'text/cql',
                expression: 'Now()',
              },
            }],
          }],
        },
      });

      expect(issues.some(issue =>
        issue.code === 'ele-1-violation' &&
        issue.path === 'ActivityDefinition.timingTiming'
      )).toBe(false);
    });

    it('still reports ele-1 when a primitive sidecar-only child is empty', () => {
      const issues = universalConstraintsValidator.validate({
        resourceType: 'Observation',
        id: 'obs-heart-rate',
        subject: {
          _reference: {},
        },
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'ele-1-violation',
        path: 'Observation.subject',
      }));
    });

    it('reports ele-1 when a primitive sidecar contains only an element id', () => {
      const issues = universalConstraintsValidator.validate({
        resourceType: 'Patient',
        id: 'patient-id-only',
        _implicitRules: { id: 'metadata-only' },
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'ele-1-violation',
        path: 'Patient.implicitRules',
      }));
    });

    it('counts a complex element\'s id as content, as the reference validator does', () => {
      const issues = universalConstraintsValidator.validate({
        resourceType: 'Patient',
        name: [{ id: 'metadata-only' }, {}],
        maritalStatus: { id: 'm1' },
        contact: [{ id: 'c1' }],
      });

      expect(issues.filter(issue => issue.code === 'ele-1-violation').map(issue => issue.path))
        .toEqual(['Patient.name[1]']);
    });

    it('still reports ele-1 when a repeating primitive sidecar array has no meaningful items', () => {
      const issues = universalConstraintsValidator.validate({
        resourceType: 'ActivityDefinition',
        id: 'empty-timing',
        timingTiming: {
          _event: [{}],
        },
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'ele-1-violation',
        path: 'ActivityDefinition.timingTiming',
      }));
    });

    it('accepts conditional relative references for ref-1', () => {
      const issues = universalConstraintsValidator.validate({
        resourceType: 'Encounter',
        id: 'enc-1',
        subject: {
          reference: 'Patient?identifier=9000951',
        },
      });

      expect(issues.some(issue => issue.code === 'ref-1-violation')).toBe(false);
    });

    it('still rejects bare non-url reference values for ref-1', () => {
      const issues = universalConstraintsValidator.validate({
        resourceType: 'Encounter',
        id: 'enc-1',
        subject: {
          reference: 'not-a-reference',
        },
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'ref-1-violation',
        path: 'Encounter.subject.reference',
      }));
    });

    it('reports ele-1 for a primitive whose only child is its id', () => {
      // <implicitRules id="i1"/> — no value, and the expression discounts id:
      // `hasValue() or (children().count() > id.count())`.
      const issues = universalConstraintsValidator.validate({
        resourceType: 'Patient',
        id: 'pat-good',
        _implicitRules: { id: 'i1' },
        language: 'en-AU',
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'ele-1-violation',
        path: 'Patient.implicitRules',
      }));
    });

    it('accepts a primitive whose sidecar carries an extension', () => {
      const issues = universalConstraintsValidator.validate({
        resourceType: 'Patient',
        _active: {
          extension: [{
            url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason',
            valueCode: 'unknown',
          }],
        },
      });

      expect(issues.filter(issue => issue.code === 'ele-1-violation')).toEqual([]);
    });

    it('does not report ele-1 when the primitive carries a value', () => {
      const issues = universalConstraintsValidator.validate({
        resourceType: 'Patient',
        implicitRules: 'http://example.org/rules',
        _implicitRules: { id: 'i1' },
      });

      expect(issues.filter(issue => issue.code === 'ele-1-violation')).toEqual([]);
    });

    it('leaves extensions to ext-1', () => {
      const issues = universalConstraintsValidator.validate({
        resourceType: 'Patient',
        extension: [{ url: 'http://example.org/x', _valueString: { id: 'e1' } }],
      });

      expect(issues.filter(issue => issue.code === 'ele-1-violation')).toEqual([]);
    });

    it('does not walk into narrative markup', () => {
      // A narrative whose namespace is wrong reaches the validator as a walked
      // tree rather than a string. It is XHTML, not FHIR elements.
      const issues = universalConstraintsValidator.validate({
        resourceType: 'List',
        text: { status: 'generated', div: { p: {} } },
      });

      expect(issues.filter(issue => issue.code === 'ele-1-violation')).toEqual([]);
    });

    it('terminates safely for cyclic object graphs', () => {
      const resource: Record<string, unknown> = {
        resourceType: 'Patient',
        id: 'patient-1',
      };
      resource.self = resource;

      expect(universalConstraintsValidator.validate(resource)).toEqual([]);
    });
  });
});

describe("v2-0136-valueset-binding", () => {
  const V2_0136_VS = 'http://terminology.hl7.org/ValueSet/v2-0136';
  const V2_0136_CS = 'http://terminology.hl7.org/CodeSystem/v2-0136';
  const V2_0532_CS = 'http://terminology.hl7.org/CodeSystem/v2-0532';
  const YES_NO_DONT_KNOW_VS = 'http://hl7.org/fhir/ValueSet/yesnodontknow';

  /** Exact HL7 THO ValueSet/v2-0136 v3.0.0 compose (hl7.terminology.r4#7.1.0–7.4.0). */
  const thoValueSetV20136: ValueSet = {
    resourceType: 'ValueSet',
    url: V2_0136_VS,
    version: '3.0.0',
    status: 'active',
    compose: {
      include: [
        {
          system: V2_0532_CS,
          concept: [{ code: 'Y' }, { code: 'N' }],
        },
      ],
    },
  };

  /** Exact HL7 FHIR R4 core CodeSystem/v2-0136 v2.9 (hl7.fhir.r4.core#4.0.1). */
  const r4CodeSystemV20136: CodeSystem = {
    resourceType: 'CodeSystem',
    url: V2_0136_CS,
    version: '2.9',
    status: 'active',
    content: 'complete',
    concept: [
      {
        code: 'N',
        display: 'No',
        designation: [{ language: 'de', value: 'Nein' }],
      },
      {
        code: 'Y',
        display: 'Yes',
        designation: [{ language: 'de', value: 'Ja' }],
      },
    ],
  };

  /** Exact HL7 THO CodeSystem/v2-0532 v3.0.0 (subset relevant for tests). */
  const thoCodeSystemV20532: CodeSystem = {
    resourceType: 'CodeSystem',
    url: V2_0532_CS,
    version: '3.0.0',
    status: 'active',
    caseSensitive: true,
    content: 'complete',
    concept: [
      { code: 'Y', display: 'Yes' },
      { code: 'N', display: 'No' },
      { code: 'NI', display: 'No Information' },
    ],
  };

  /** Exact HL7 FHIR R4 core ValueSet/yesnodontknow v4.0.1. */
  const r4YesNoDontKnowVs: ValueSet = {
    resourceType: 'ValueSet',
    url: YES_NO_DONT_KNOW_VS,
    version: '4.0.1',
    status: 'draft',
    compose: {
      include: [
        { valueSet: [V2_0136_VS] },
        {
          system: 'http://terminology.hl7.org/CodeSystem/data-absent-reason',
          concept: [{ code: 'asked-unknown', display: "Don't know" }],
        },
      ],
    },
  };

  const originalProfileSource = getProfileSource();

  function createLocalValidator() {
    const validator = new ValueSetValidator(undefined, undefined, []);
    validator.setResolutionConfig({
      strategy: 'local-only',
      servers: [],
      serverDelegation: { validateCodes: false, expandValueSets: false },
    });
    return validator;
  }

  function installHostTerminology(resources: Array<ValueSet | CodeSystem>) {
    setProfileSource({
      packageDirectories: [],
      findCanonicalResource: async (canonical, resourceType, requestedVersion) => {
        const matches = resources.filter(
          resource => resource.resourceType === resourceType && resource.url === canonical,
        );
        if (requestedVersion) {
          return matches.find(resource => resource.version === requestedVersion) ?? null;
        }
        return matches[0] ?? null;
      },
    });
  }

  afterEach(() => {
    setProfileSource(originalProfileSource);
  });

  describe('ValueSet/v2-0136 (THO 3.0.0) with R4 CodeSystem/v2-0136 (2.9)', () => {
    it('accepts Y and N from CodeSystem/v2-0136 against THO ValueSet/v2-0136 (3.0.0) in R4', async () => {
      installHostTerminology([thoValueSetV20136, r4CodeSystemV20136, thoCodeSystemV20532]);
      const validator = createLocalValidator();
      const binding = { strength: 'required' as const, valueSet: V2_0136_VS };

      await validator.withSourceContext({ organizationId: 4, serverId: 521, fhirVersion: 'R4' }, async () => {
        const yesIssues = await validator.validateBinding(
          { coding: [{ system: V2_0136_CS, code: 'Y', display: 'Yes' }] },
          binding,
          'Observation.valueCodeableConcept',
          { fhirVersion: 'R4' },
        );
        const noIssues = await validator.validateBinding(
          { coding: [{ system: V2_0136_CS, code: 'N', display: 'No' }] },
          binding,
          'Observation.valueCodeableConcept',
          { fhirVersion: 'R4' },
        );
        const v20532Issues = await validator.validateBinding(
          { coding: [{ system: V2_0532_CS, code: 'Y', display: 'Yes' }] },
          binding,
          'Observation.valueCodeableConcept',
          { fhirVersion: 'R4' },
        );

        expect(yesIssues).toEqual([]);
        expect(noIssues).toEqual([]);
        expect(v20532Issues).toEqual([]);
      });
    });

    it('also accepts versioned Coding (CodeSystem/v2-0136 version 2.9) against THO ValueSet/v2-0136', async () => {
      installHostTerminology([thoValueSetV20136, r4CodeSystemV20136, thoCodeSystemV20532]);
      const validator = createLocalValidator();
      const binding = { strength: 'required' as const, valueSet: V2_0136_VS };

      await validator.withSourceContext({ organizationId: 4, serverId: 521, fhirVersion: 'R4' }, async () => {
        const validVersioned = await validator.validateBinding(
          { coding: [{ system: V2_0136_CS, version: '2.9', code: 'Y' }] },
          binding,
          'Observation.valueCodeableConcept',
          { fhirVersion: 'R4' },
        );
        const invalidVersioned = await validator.validateBinding(
          { coding: [{ system: V2_0136_CS, version: '2.9', code: 'X' }] },
          binding,
          'Observation.valueCodeableConcept',
          { fhirVersion: 'R4' },
        );

        expect(validVersioned).toEqual([]);
        expect(invalidVersioned.map(issue => issue.code)).toContain('terminology-binding-required');
      });
    });

    it('still rejects invalid codes, v2-0532-only codes (NI), and unrelated systems', async () => {
      installHostTerminology([thoValueSetV20136, r4CodeSystemV20136, thoCodeSystemV20532]);
      const validator = createLocalValidator();
      const binding = { strength: 'required' as const, valueSet: V2_0136_VS };

      await validator.withSourceContext({ organizationId: 4, serverId: 521, fhirVersion: 'R4' }, async () => {
        const invalidCode = await validator.validateBinding(
          { coding: [{ system: V2_0136_CS, code: 'X' }] },
          binding,
          'Observation.valueCodeableConcept',
          { fhirVersion: 'R4' },
        );
        const niInV20136 = await validator.validateBinding(
          { coding: [{ system: V2_0136_CS, code: 'NI' }] },
          binding,
          'Observation.valueCodeableConcept',
          { fhirVersion: 'R4' },
        );
        const niInV20532 = await validator.validateBinding(
          { coding: [{ system: V2_0532_CS, code: 'NI' }] },
          binding,
          'Observation.valueCodeableConcept',
          { fhirVersion: 'R4' },
        );
        const wrongSystem = await validator.validateBinding(
          { coding: [{ system: 'http://example.org/other', code: 'Y' }] },
          binding,
          'Observation.valueCodeableConcept',
          { fhirVersion: 'R4' },
        );
        const standaloneNiInV20136 = await validator.validateCodeInLocalCodeSystemOnly(
          'NI',
          V2_0136_CS,
          undefined,
          'R4',
        );

        expect(invalidCode.map(issue => issue.code)).toContain('terminology-binding-required');
        expect(niInV20136.map(issue => issue.code)).toContain('terminology-binding-required');
        expect(niInV20532.map(issue => issue.code)).toContain('terminology-binding-required');
        expect(wrongSystem.map(issue => issue.code)).toContain('terminology-binding-required');
        expect(standaloneNiInV20136).toMatchObject({ valid: false, reason: 'code-unknown' });
      });
    });

    it('propagates R4 v2-0136 Y/N compatibility through ValueSets that include ValueSet/v2-0136', async () => {
      installHostTerminology([thoValueSetV20136, r4YesNoDontKnowVs, r4CodeSystemV20136, thoCodeSystemV20532]);
      const validator = createLocalValidator();
      const binding = { strength: 'required' as const, valueSet: YES_NO_DONT_KNOW_VS };

      await validator.withSourceContext({ organizationId: 4, serverId: 521, fhirVersion: 'R4' }, async () => {
        const issues = await validator.validateBinding(
          { coding: [{ system: V2_0136_CS, code: 'N' }] },
          binding,
          'Observation.valueCodeableConcept',
          { fhirVersion: 'R4' },
        );
        expect(issues).toEqual([]);
      });
    });
  });
});

describe("validator-core-spec-guards", () => {
  describe('core FHIR validator spec guards', () => {
    describe('integer / unsignedInt / positiveInt / integer64 range bounds', () => {
      const typeValidator = new TypeValidator();

      it('enforces 32-bit signed range for integer', async () => {
        expect(await typeValidator.validate(-2147483648, [{ code: 'integer' }], 'Observation.valueInteger')).toEqual([]);
        expect(await typeValidator.validate(2147483647, [{ code: 'integer' }], 'Observation.valueInteger')).toEqual([]);

        const overflow = await typeValidator.validate(9999999999, [{ code: 'integer' }], 'Observation.valueInteger');
        expect(overflow).toEqual([expect.objectContaining({
          code: 'structural-invalid-format',
          severity: 'error',
          path: 'Observation.valueInteger',
        })]);

        const underflow = await typeValidator.validate(-2147483649, [{ code: 'integer' }], 'Observation.valueInteger');
        expect(underflow).toEqual([expect.objectContaining({
          code: 'structural-invalid-format',
          severity: 'error',
          path: 'Observation.valueInteger',
        })]);
      });

      it('enforces [0, 2147483647] for unsignedInt and [1, 2147483647] for positiveInt', async () => {
        expect(await typeValidator.validate(0, [{ code: 'unsignedInt' }], 'Bundle.total')).toEqual([]);
        expect(await typeValidator.validate(-1, [{ code: 'unsignedInt' }], 'Bundle.total')).toEqual([
          expect.objectContaining({ code: 'structural-invalid-format', severity: 'error', path: 'Bundle.total' }),
        ]);

        expect(await typeValidator.validate(1, [{ code: 'positiveInt' }], 'Timing.repeat.count')).toEqual([]);
        expect(await typeValidator.validate(0, [{ code: 'positiveInt' }], 'Timing.repeat.count')).toEqual([
          expect.objectContaining({ code: 'structural-invalid-format', severity: 'error', path: 'Timing.repeat.count' }),
        ]);
        expect(await typeValidator.validate(-5, [{ code: 'positiveInt' }], 'Timing.repeat.count')).toEqual([
          expect.objectContaining({ code: 'structural-invalid-format', severity: 'error', path: 'Timing.repeat.count' }),
        ]);
      });

      it('enforces 64-bit signed range for integer64', async () => {
        expect(await typeValidator.validate('9223372036854775807', [{ code: 'integer64' }], 'Observation.valueInteger64')).toEqual([]);
        expect(await typeValidator.validate('-9223372036854775808', [{ code: 'integer64' }], 'Observation.valueInteger64')).toEqual([]);
        expect(await typeValidator.validate(42, [{ code: 'integer64' }], 'Observation.valueInteger64')).toEqual([]);

        expect(await typeValidator.validate('9223372036854775808', [{ code: 'integer64' }], 'Observation.valueInteger64')).toEqual([
          expect.objectContaining({ code: 'structural-invalid-format', severity: 'error', path: 'Observation.valueInteger64' }),
        ]);
        expect(await typeValidator.validate('-9223372036854775809', [{ code: 'integer64' }], 'Observation.valueInteger64')).toEqual([
          expect.objectContaining({ code: 'structural-invalid-format', severity: 'error', path: 'Observation.valueInteger64' }),
        ]);
        expect(await typeValidator.validate(1e25, [{ code: 'integer64' }], 'Observation.valueInteger64')).toEqual([
          expect.objectContaining({ code: 'structural-invalid-format', severity: 'error', path: 'Observation.valueInteger64' }),
        ]);
      });
    });

    describe('JSON null value prohibition', () => {
      it('rejects null property values and unpaired null array entries', () => {
        const issues = validateNoNullValues(
          {
            resourceType: 'Patient',
            id: 'p1',
            active: null,
            name: [null, { given: [null] }],
          },
          'Patient',
        );

        expect(issues.map(i => [i.code, i.severity, i.path])).toEqual([
          ['structural-empty-value', 'error', 'Patient.active'],
          ['structural-empty-value', 'error', 'Patient.name[0]'],
          ['structural-empty-value', 'error', 'Patient.name[1].given[0]'],
        ]);
      });

      it('allows null placeholders paired with a non-null primitive or sidecar array counterpart', () => {
        const issues = validateNoNullValues(
          {
            resourceType: 'Patient',
            id: 'p1',
            name: [
              {
                given: [null, 'Anna'],
                _given: [{ extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'masked' }] }, null],
              },
            ],
          },
          'Patient',
        );

        expect(issues).toEqual([]);
      });

      it('defers excess sidecar null entries to alignment validation (patient-hs-1)', () => {
        const patient = {
          resourceType: 'Patient',
          name: [{ given: ['a'], _given: [{ id: 'test' }, null] }],
        };
        expect(validateNoNullValues(patient, 'Patient')).toEqual([]);
        expect(validatePrimitiveSidecarArrayAlignment(patient, 'Patient')).toEqual([
          expect.objectContaining({
            code: 'structural-primitive-array-alignment',
            severity: 'error',
            path: 'Patient.name[0].given',
          }),
        ]);
      });
    });

    describe('multiple choice[x] variants inside complex datatypes', () => {
      const dosageSD: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/Dosage',
        name: 'Dosage',
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        type: 'Dosage',
        snapshot: {
          element: [
            { id: 'Dosage', path: 'Dosage', min: 0, max: '*' },
            {
              id: 'Dosage.asNeeded[x]',
              path: 'Dosage.asNeeded[x]',
              min: 0,
              max: '1',
              type: [{ code: 'boolean' }, { code: 'CodeableConcept' }],
            },
          ],
        },
      };

      const timingSD: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.org/fhir/StructureDefinition/Timing',
        name: 'Timing',
        status: 'active',
        kind: 'complex-type',
        abstract: false,
        type: 'Timing',
        snapshot: {
          element: [
            { id: 'Timing', path: 'Timing', min: 0, max: '*' },
            { id: 'Timing.repeat', path: 'Timing.repeat', min: 0, max: '1', type: [{ code: 'Element' }] },
            {
              id: 'Timing.repeat.bounds[x]',
              path: 'Timing.repeat.bounds[x]',
              min: 0,
              max: '1',
              type: [{ code: 'Duration' }, { code: 'Range' }, { code: 'Period' }],
            },
          ],
        },
      };

      it('reports multiple choice variants on Dosage.asNeeded[x] and Timing.repeat.bounds[x] at rebased paths', () => {
        const dosageIssues = validateChoiceTypeProperties(
          { asNeededBoolean: true, asNeededCodeableConcept: { text: 'pain' } },
          dosageSD,
          { basePath: 'MedicationRequest.dosageInstruction[0]', resourceType: 'MedicationRequest', multipleOnly: true },
        );
        expect(dosageIssues).toEqual([expect.objectContaining({
          code: 'structural-choice-type-multiple',
          severity: 'error',
          path: 'MedicationRequest.dosageInstruction[0].asNeeded[x]',
        })]);

        const timingIssues = validateChoiceTypeProperties(
          { repeat: { boundsDuration: { value: 5 }, boundsPeriod: { start: '2025-01-01' } } },
          timingSD,
          { basePath: 'MedicationRequest.dosageInstruction[0].timing', resourceType: 'MedicationRequest', multipleOnly: true },
        );
        expect(timingIssues).toEqual([expect.objectContaining({
          code: 'structural-choice-type-multiple',
          severity: 'error',
          path: 'MedicationRequest.dosageInstruction[0].timing.repeat.bounds[x]',
        })]);
      });
    });

    describe('Bundle.entry.fullUrl fragment prohibition', () => {
      it('rejects fullUrl containing a # fragment', () => {
        const issues = validateBundleFullUrls(
          {
            resourceType: 'Bundle',
            type: 'collection',
            entry: [{ fullUrl: 'https://example.org/fhir/Patient/1#frag', resource: { resourceType: 'Patient', id: '1' } }],
          },
          'collection',
        );

        expect(issues).toEqual([expect.objectContaining({
          code: 'structural-bundle-fullurl-invalid',
          severity: 'error',
          path: 'Bundle.entry[0].fullUrl',
        })]);
      });
    });
  });
});
