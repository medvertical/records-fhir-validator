import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StructuralValidationPipeline } from '../../core/executors/structural-executor.js';
import { createStructuralValidatorComponents } from '../../core/executors/structural-validator-components.js';
import { mapToHl7IssueType } from '../../core/operation-outcome-issue-mapping.js';
import { SnapshotElementMerger } from '../../core/snapshot-element-merger.js';
import type { StructureDefinitionLoader } from '../../core/structure-definition-loader.js';
import type { StructureDefinition } from '../../core/structure-definition-types.js';
import { dedupeIssues } from '../../core/validation-utils';
import { logger } from '../../logger';
import { bundleHasDuplicateEntryIds, detectDuplicateBundleEntries, validateBundleEntryIdConsistency, validateBundleFullUrls, validateBundleLinkRelations } from '../bundle-entry-rules';
import { BundleValidator, validateBundleFullUrlPresence } from '../bundle-validator';
import { ReferenceFormatValidator } from '../reference-format-validator';
import { ReferenceTargetValidator } from '../reference-target-validator.js';

describe("bundle-entry-rules-safety", () => {
  describe('bundle entry rules safety', () => {
    it('ignores malformed collection shapes without throwing', () => {
      expect(validateBundleFullUrls(null, null)).toEqual([]);
      expect(validateBundleFullUrls({ entry: {} }, null)).toEqual([]);
      expect(validateBundleEntryIdConsistency({ entry: [null, 42] })).toEqual([]);
      expect(validateBundleLinkRelations({ link: [null, { relation: Symbol('next') }] })).toEqual([]);
      expect(detectDuplicateBundleEntries({ entry: [null, 'entry'] })).toEqual([]);
      expect(bundleHasDuplicateEntryIds({ entry: {} })).toBe(false);
    });

    it('uses collision-free fullUrl and version identity keys', () => {
      const issues = validateBundleFullUrls({
        entry: [
          {
            fullUrl: 'urn:example:x|v',
            resource: { meta: { versionId: 'z' } },
          },
          {
            fullUrl: 'urn:example:x',
            resource: { meta: { versionId: 'v|z' } },
          },
        ],
      }, 'collection');

      expect(issues).toEqual([]);
    });

    it('reports actual duplicate fullUrl/version pairs at the concrete field', () => {
      const issues = validateBundleFullUrls({
        entry: [
          {
            fullUrl: 'https://example.test/fhir/Patient/p1',
            resource: { meta: { versionId: '2' } },
          },
          {
            fullUrl: 'https://example.test/fhir/Patient/p1',
            resource: { meta: { versionId: '2' } },
          },
        ],
      }, 'collection');

      expect(issues).toEqual([
        expect.objectContaining({
          code: 'structural-bundle-fullurl-duplicate',
          path: 'Bundle.entry[1].fullUrl',
        }),
      ]);
    });

    it('limits the REST identity check to known-type/valid-id fullUrls (Java parity)', () => {
      // Percent-encoded segments are outside the FHIR id grammar, so the URL
      // does not "look RESTful" and the Java validator never compares it.
      expect(validateBundleEntryIdConsistency({
        entry: [{
          fullUrl: 'https://example.test/fhir/Patient/p%31',
          resource: { resourceType: 'Patient', id: 'p1' },
        }],
      })).toEqual([]);

      expect(validateBundleEntryIdConsistency({
        entry: [{
          fullUrl: 'https://example.test/fhir/Patient/%invalid',
          resource: { resourceType: 'Patient', id: 'p1' },
        }],
      })).toEqual([]);

      // IG page links end with Type-id.html under a non-resource-type segment
      // (ihe.iti.pdqm examples); the HL7 validator accepts them unflagged.
      expect(validateBundleEntryIdConsistency({
        entry: [{
          fullUrl: 'https://profiles.ihe.net/ITI/PDQm/Patient-ex-patient.html',
          resource: { resourceType: 'Patient', id: 'ex-patient' },
        }],
      })).toEqual([]);

      // RESTful fullUrl on a resource without id fails ID consistency, while urn/non-RESTful fullUrls do not.
      expect(validateBundleEntryIdConsistency({
        entry: [{
          fullUrl: 'http://zrbj.eu/x/Organization/666',
          resource: { resourceType: 'Composition', status: 'final' },
        }],
      })).toEqual([
        expect.objectContaining({
          code: 'bundle-entry-fullurl-id-mismatch',
          path: 'Bundle.entry[0]',
          severity: 'error',
        }),
      ]);
      expect(validateBundleEntryIdConsistency({
        entry: [
          { fullUrl: 'urn:uuid:11111111-1111-1111-1111-111111111111', resource: { resourceType: 'Patient' } },
          { fullUrl: 'https://profiles.ihe.net/ITI/PDQm/Patient-ex-patient.html', resource: { resourceType: 'Patient' } },
        ],
      })).toEqual([]);

      // Genuine RESTful mismatches stay errors (hl7.fhir.us.core
      // Bundle-66c8856b, confirmed against the HL7 validator).
      expect(validateBundleEntryIdConsistency({
        entry: [{
          fullUrl: 'http://52.90.126.238:8080/fhir/baseDstu3/Endpoint/Endpoint-71',
          resource: { resourceType: 'Endpoint', id: '71' },
        }],
      })).toEqual([
        expect.objectContaining({
          code: 'bundle-entry-fullurl-id-mismatch',
          path: 'Bundle.entry[0].fullUrl',
          severity: 'error',
        }),
      ]);
    });

    it('reports duplicate link relations at relation fields and ignores non-strings', () => {
      const issues = validateBundleLinkRelations({
        link: [
          { relation: { malformed: true } },
          { relation: 'next' },
          { relation: 'next' },
        ],
      });

      expect(issues).toEqual([
        expect.objectContaining({
          code: 'bundle-link-relation-duplicate',
          path: 'Bundle.link[2].relation',
          message: expect.stringContaining('Bundle.link[1].relation'),
        }),
      ]);
    });

    it('rejects a paging link relation outside a paged bundle type', () => {
      const issues = validateBundleLinkRelations({
        type: 'document',
        link: [{ relation: 'self' }, { relation: 'first' }],
      });

      expect(issues).toEqual([
        expect.objectContaining({
          code: 'bundle-link-relation-prohibited',
          path: 'Bundle.link[1].relation',
          message: expect.stringContaining("'first'"),
        }),
      ]);
    });

    it('allows paging link relations in searchset and history bundles', () => {
      for (const type of ['searchset', 'history']) {
        const issues = validateBundleLinkRelations({
          type,
          link: [{ relation: 'self' }, { relation: 'next' }, { relation: 'last' }],
        });
        expect(issues).toEqual([]);
      }
    });

    it('stays quiet about paging relations when the bundle declares no type', () => {
      const issues = validateBundleLinkRelations({
        link: [{ relation: 'next' }],
      });

      expect(issues).toEqual([]);
    });

    it('allows repeated non-singleton relations such as stylesheet and validates document stylesheets', () => {
      const issues = validateBundleLinkRelations({
        type: 'document',
        link: [
          { relation: 'stylesheet', url: 'Binary/css' },
          { relation: 'stylesheet', url: 'Binary/missing' },
          { relation: 'stylesheet', url: 'https://hl7.org/fhir/fhir.css' },
          { relation: 'stylesheet', url: 'http://example.org/fhir/fhir.css' },
          { relation: 'stylesheet', url: 'https://example.org/fhir/fhir.css' },
          { relation: 'alternate', url: 'https://example.org/alt1' },
          { relation: 'alternate', url: 'https://example.org/alt2' },
        ],
        entry: [
          { fullUrl: 'http://hl7.org/fhir/test/Composition/comp', resource: { resourceType: 'Composition', id: 'comp' } },
          { fullUrl: 'http://hl7.org/fhir/test/Binary/css', resource: { resourceType: 'Binary', id: 'css' } },
        ],
      });

      expect(issues.filter(issue => issue.code === 'bundle-link-relation-duplicate')).toEqual([]);
      expect(issues.map(issue => [issue.code, issue.path, issue.severity])).toEqual([
        ['bundle-stylesheet-not-found', 'Bundle.link[1].url', 'error'],
        ['bundle-stylesheet-external', 'Bundle.link[3].url', 'warning'],
        ['bundle-stylesheet-insecure', 'Bundle.link[3].url', 'warning'],
        ['bundle-stylesheet-external', 'Bundle.link[4].url', 'warning'],
      ]);
    });

    it('uses collision-free logical resource/version keys', () => {
      const issues = detectDuplicateBundleEntries({
        entry: [
          {
            resource: {
              resourceType: 'Patient',
              id: 'p1|v',
              meta: { versionId: 'z' },
            },
          },
          {
            resource: {
              resourceType: 'Patient',
              id: 'p1',
              meta: { versionId: 'v|z' },
            },
          },
        ],
      });

      expect(issues).toEqual([]);
    });

    it('scopes duplicate-entry detection by fullUrl while catching true duplicate entries', () => {
      expect(detectDuplicateBundleEntries({
        entry: [
          { fullUrl: 'http://zrbj.example/different-path-A/Patient/1', resource: { resourceType: 'Patient', id: '1' } },
          { fullUrl: 'http://zrbj.example/different-path-B/Patient/1', resource: { resourceType: 'Patient', id: '1' } },
        ],
      })).toEqual([]);

      expect(detectDuplicateBundleEntries({
        entry: [
          { fullUrl: 'http://zrbj.example/base/Patient/1', resource: { resourceType: 'Patient', id: '1', meta: { versionId: '1' } } },
          { fullUrl: 'http://zrbj.example/base/Patient/1', resource: { resourceType: 'Patient', id: '1', meta: { versionId: '2' } } },
        ],
      })).toEqual([]);

      expect(detectDuplicateBundleEntries({
        entry: [
          { fullUrl: 'http://zrbj.example/base/Patient/1', resource: { resourceType: 'Patient', id: '1' } },
          { fullUrl: 'http://zrbj.example/base/Patient/1', resource: { resourceType: 'Patient', id: '1' } },
        ],
      })).toEqual([expect.objectContaining({ code: 'bundle-duplicate-entry', path: 'Bundle.entry[1]' })]);

      expect(detectDuplicateBundleEntries({
        entry: [
          { resource: { resourceType: 'Patient', id: '1' } },
          { resource: { resourceType: 'Patient', id: '1' } },
        ],
      })).toEqual([expect.objectContaining({ code: 'bundle-duplicate-entry', path: 'Bundle.entry[1]' })]);
    });
  });
});

describe("bundle-fullurl", () => {
  const validator = new BundleValidator();

  describe('BundleValidator fullUrl enforcement', () => {
    it('leaves a non-string fullUrl to structural type validation without throwing', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [{
          fullUrl: { invalidType: true },
          resource: { resourceType: 'Patient', id: 'p1' },
        }],
      };

      await expect(validator.validateBundle(bundle)).resolves.toBeDefined();
      expect(validateBundleEntryIdConsistency(bundle)).toEqual([]);
    });

    it('flags missing fullUrl as error in document Bundle', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          { resource: { resourceType: 'Composition', id: 'comp-1', status: 'final', type: {}, date: '2024-01-01', title: 'T', subject: { reference: 'Patient/p1' }, author: [{ reference: 'Practitioner/pr1' }] } },
          { resource: { resourceType: 'Patient', id: 'p1' } },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      const fullUrlIssues = issues.filter(i => i.code === 'bundle-entry-missing-fullurl');
      expect(fullUrlIssues.length).toBe(2);
      expect(fullUrlIssues[0].severity).toBe('error');
    });

    it('keeps the concrete reference path when source fullUrl is missing', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          {
            resource: {
              resourceType: 'Composition',
              id: 'comp-1',
              status: 'final',
              type: {},
              date: '2024-01-01',
              title: 'T',
              author: [{ reference: 'Practitioner/pr1' }],
            },
          },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      const crossEntryIssue = issues.find(i => i.code === 'bundle-cross-entry-reference-missing');

      expect(crossEntryIssue).toBeDefined();
      expect(crossEntryIssue?.path).toBe('Bundle.entry[0].resource.author[0]');
    });

    it('flags missing fullUrl as error in transaction Bundle', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'transaction',
        entry: [
          {
            resource: { resourceType: 'Patient', id: 'p1' },
            request: { method: 'PUT', url: 'Patient/p1' },
          },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      const fullUrlIssues = issues.filter(i => i.code === 'bundle-entry-missing-fullurl');
      expect(fullUrlIssues.length).toBe(1);
      expect(fullUrlIssues[0].severity).toBe('error');
    });

    // Bundle.entry.fullUrl: "The fullUrl element SHALL have a value except that:
    // fullUrl can be empty on a POST (although it does not need to when
    // specifying a temporary id for reference in the bundle)."
    it('leaves a POST entry without a fullUrl alone', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'transaction',
        entry: [
          {
            resource: { resourceType: 'Patient', id: 'p1' },
            request: { method: 'POST', url: 'Patient' },
          },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      expect(issues.filter(i => i.code === 'bundle-entry-missing-fullurl')).toEqual([]);
    });

    it('reports each missing transaction request.url at the concrete entry path', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'transaction',
        entry: [
          {
            resource: { resourceType: 'Patient', id: 'p1' },
            request: { method: 'PUT' },
          },
          {
            resource: { resourceType: 'Patient', id: 'p2' },
            request: { method: 'PUT' },
          },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      const requestUrlIssues = issues.filter(i => i.code === 'reference-bundle-request-missing-url');

      expect(requestUrlIssues.map(i => i.path)).toEqual([
        'Bundle.entry[0].request.url',
        'Bundle.entry[1].request.url',
      ]);
    });

    it('flags missing fullUrl as error in collection Bundle', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          { resource: { resourceType: 'Patient', id: 'p1' } },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      const fullUrlIssues = issues.filter(i => i.code === 'bundle-entry-missing-fullurl');
      expect(fullUrlIssues.length).toBe(1);
      expect(fullUrlIssues[0].severity).toBe('error');
    });

    // R5 exempts "the results of a search or history operation".
    it.each(['searchset', 'history'])('only warns about a missing fullUrl in a %s Bundle', async (type) => {
      const issues = await validator.validateBundle({
        resourceType: 'Bundle',
        type,
        entry: [{ resource: { resourceType: 'Patient', id: 'p1' } }],
      });

      expect(issues.filter(i => i.code === 'bundle-entry-missing-fullurl').map(i => i.severity)).toEqual(['warning']);
    });

    it.each(['batch-response', 'transaction-response'])('requires no fullUrl in a %s Bundle', async (type) => {
      const issues = await validator.validateBundle({
        resourceType: 'Bundle',
        type,
        entry: [{ resource: { resourceType: 'Patient', id: 'p1' }, response: { status: '200 OK' } }],
      });

      expect(issues.filter(i => i.code === 'bundle-entry-missing-fullurl')).toEqual([]);
    });

    it('does not flag an empty searchset Bundle without entries', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'searchset',
        total: 0,
        link: [{ relation: 'self', url: 'https://example.org/fhir/Patient?name=none' }],
      };

      const issues = await validator.validateBundle(bundle);
      expect(issues.filter(i => i.code === 'reference-bundle-missing-entries')).toHaveLength(0);
      expect(issues.filter(i => i.code === 'bundle-missing-entries')).toHaveLength(0);
    });

    it('does not flag entries that have fullUrl', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          {
            fullUrl: 'urn:uuid:comp-1',
            resource: { resourceType: 'Composition', id: 'comp-1', status: 'final', type: {}, date: '2024-01-01', title: 'T', subject: { reference: 'Patient/p1' }, author: [{ reference: 'Practitioner/pr1' }] },
          },
          {
            fullUrl: 'urn:uuid:p1',
            resource: { resourceType: 'Patient', id: 'p1' },
          },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      const fullUrlIssues = issues.filter(i => i.code === 'bundle-entry-missing-fullurl');
      expect(fullUrlIssues).toHaveLength(0);
    });

    it('explains absolute reference mismatches when the same type/id exists under another fullUrl', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'document',
        identifier: { system: 'http://example.org/documents', value: 'doc-1' },
        timestamp: '2024-01-01T00:00:00Z',
        entry: [
          {
            fullUrl: 'http://local.example/fhir/Composition/comp-1',
            resource: {
              resourceType: 'Composition',
              id: 'comp-1',
              status: 'final',
              type: {},
              date: '2024-01-01',
              title: 'T',
              subject: { reference: 'https://server.fire.ly/Patient/p1' },
              author: [{ reference: 'http://local.example/fhir/Practitioner/pr1' }],
            },
          },
          {
            fullUrl: 'http://local.example/fhir/Patient/p1',
            resource: { resourceType: 'Patient', id: 'p1' },
          },
          {
            fullUrl: 'http://local.example/fhir/Practitioner/pr1',
            resource: { resourceType: 'Practitioner', id: 'pr1' },
          },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      const crossEntryIssue = issues.find(i =>
        i.code === 'bundle-cross-entry-reference-missing' &&
        i.path === 'Bundle.entry[0].resource.subject');

      expect(crossEntryIssue).toBeDefined();
      expect(crossEntryIssue?.severity).toBe('error');
      expect(crossEntryIssue?.message).toContain('same type and id');
      expect(crossEntryIssue?.message).toContain('different absolute URL');
      expect(crossEntryIssue?.details).toEqual(expect.objectContaining({
        reference: 'https://server.fire.ly/Patient/p1',
        logicalReference: 'Patient/p1',
        hasTypeIdMatch: true,
        matchedFullUrls: ['http://local.example/fhir/Patient/p1'],
      }));
    });

    it('explains document bundle references that only match entry request.url', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'document',
        identifier: { system: 'http://example.org/documents', value: 'doc-1' },
        timestamp: '2024-01-01T00:00:00Z',
        entry: [
          {
            fullUrl: 'urn:uuid:comp-1',
            resource: {
              resourceType: 'Composition',
              status: 'final',
              type: {},
              date: '2024-01-01',
              title: 'T',
              author: [{ reference: 'Practitioner/pr1' }],
            },
          },
          {
            fullUrl: 'urn:uuid:pr1',
            resource: { resourceType: 'Practitioner' },
            request: { method: 'PUT', url: 'Practitioner/pr1' },
          },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      const crossEntryIssue = issues.find(i =>
        i.code === 'bundle-cross-entry-reference-missing' &&
        i.path === 'Bundle.entry[0].resource.author[0]');

      expect(crossEntryIssue).toBeDefined();
      expect(crossEntryIssue?.severity).toBe('error');
      expect(crossEntryIssue?.message).toContain('entry.request.url matches');
      expect(crossEntryIssue?.details).toEqual(expect.objectContaining({
        reference: 'Practitioner/pr1',
        hasTypeIdMatch: false,
        matchedRequestUrls: [{ entryIndex: 1, requestUrl: 'Practitioner/pr1' }],
        fixHint: expect.stringContaining('Do not rely on entry.request.url'),
      }));
    });

    it('does not resolve relative message references from an inconsistent REST fullUrl', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'message',
        entry: [
          {
            fullUrl: 'http://example.org/MessageHeader/wrong-id',
            resource: {
              resourceType: 'MessageHeader',
              id: 'actual-id',
              eventCoding: { system: 'http://example.org/events', code: 'event' },
              source: { endpoint: 'http://example.org/source' },
              focus: [{ reference: 'Organization/org' }],
            },
          },
          {
            fullUrl: 'http://example.org/Organization/org',
            resource: { resourceType: 'Organization', id: 'org' },
          },
        ],
      };

      const issues = await validator.validateBundle(bundle);

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'bundle-cross-entry-reference-missing',
        path: 'Bundle.entry[0].resource.focus[0]',
      }));
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'bundle-entry-not-reachable',
        path: 'Bundle.entry[1]',
        severity: 'warning',
      }));
    });

    it('skips entries without a resource', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'transaction',
        entry: [
          { request: { method: 'DELETE', url: 'Patient/p1' } },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      const fullUrlIssues = issues.filter(i => i.code === 'bundle-entry-missing-fullurl');
      expect(fullUrlIssues).toHaveLength(0);
    });

    it('does not apply bdl-7 duplicate fullUrl uniqueness to history bundles', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'history',
        entry: [
          { fullUrl: 'http://example.org/fhir/Patient/p1', resource: { resourceType: 'Patient', id: 'p1' } },
          { fullUrl: 'http://example.org/fhir/Patient/p1', resource: { resourceType: 'Patient', id: 'p1' } },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      expect(issues.filter(i => i.code === 'structural-bundle-fullurl-duplicate')).toHaveLength(0);
    });

    it('flags version-specific fullUrl values as bdl-8 violations', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          {
            fullUrl: 'http://example.org/fhir/Patient/p1/_history/2',
            resource: { resourceType: 'Patient', id: 'p1' },
          },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      const bdl8 = issues.filter(i => i.code === 'bdl-8-violation');
      expect(bdl8).toHaveLength(1);
      expect(bdl8[0].path).toBe('Bundle.entry[0].fullUrl');
    });

    it('flags document bundles missing identifier system/value or timestamp', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'document',
        identifier: { system: 'http://example.org/documents' },
        entry: [
          {
            fullUrl: 'urn:uuid:comp-1',
            resource: { resourceType: 'Composition', id: 'comp-1', status: 'final', type: {}, date: '2024-01-01', title: 'T' },
          },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      expect(issues.filter(i => i.code === 'bdl-9-violation')).toHaveLength(1);
      expect(issues.filter(i => i.code === 'bdl-10-violation')).toHaveLength(1);
    });

    it('flags empty document and message bundles for first-entry invariants', async () => {
      const documentIssues = await validator.validateBundle({
        resourceType: 'Bundle',
        type: 'document',
        identifier: { system: 'http://example.org/documents', value: 'doc-1' },
        timestamp: '2024-01-01T00:00:00Z',
        entry: [],
      });
      const messageIssues = await validator.validateBundle({
        resourceType: 'Bundle',
        type: 'message',
        entry: [],
      });

      expect(documentIssues.filter(i => i.code === 'bundle-document-first-entry-not-composition')).toHaveLength(1);
      expect(messageIssues.filter(i => i.code === 'bundle-message-first-entry-not-messageheader')).toHaveLength(1);
    });
  });
});

describe("bundle-fullurl-path", () => {
  // The defect corpus (quality-corpus/r4/generated/bundle-entry-missing-fullurl)
  // matches this exact path — a drift here silently costs recall instead of
  // failing this suite.
  describe('validateBundleFullUrlPresence path contract', () => {
    it('reports Bundle.entry[i].fullUrl for a collection entry with a resource but no fullUrl', () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [{ resource: { resourceType: 'Patient', id: 'p1' } }],
      };

      const issues = validateBundleFullUrlPresence(bundle, 'collection');

      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'bundle-entry-missing-fullurl',
        severity: 'error',
        path: 'Bundle.entry[0].fullUrl',
      });
    });

    it('emits nothing when the collection entry carries a fullUrl', () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [{
          fullUrl: 'urn:uuid:0c3151bd-1cbf-4d64-b04d-cd9187a4c6e0',
          resource: { resourceType: 'Patient', id: 'p1' },
        }],
      };

      expect(validateBundleFullUrlPresence(bundle, 'collection')).toEqual([]);
    });

    it('reports a relative reference on the Bundle itself, outside any entry, but not in its signature', () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'transaction',
        identifier: { system: 'urn:ietf:rfc:3986', value: 'urn:uuid:1', assigner: { reference: 'Organization/1' } },
        signature: [{ who: { reference: 'Practitioner/1' } }],
        entry: [{ fullUrl: 'urn:uuid:2', resource: { resourceType: 'Patient', id: 'p1' }, request: { method: 'PUT', url: 'Patient/p1' } }],
      };

      expect(validateBundleFullUrlPresence(bundle, 'transaction')).toEqual([
        expect.objectContaining({
          code: 'bundle-entry-missing-fullurl-relative-ref',
          severity: 'error',
          path: 'Bundle.identifier.assigner',
        }),
      ]);
      expect(validateBundleFullUrlPresence({ ...bundle, type: 'transaction-response' }, 'transaction-response')).toEqual([]);
    });

    it('reports a relative reference in a collection entry without fullUrl, as the reference validator does', () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [{ resource: { resourceType: 'Condition', id: 'c1', subject: { reference: 'Patient/1' } } }],
      };

      expect(validateBundleFullUrlPresence(bundle, 'collection').map(issue => [issue.code, issue.path])).toEqual([
        ['bundle-entry-missing-fullurl', 'Bundle.entry[0].fullUrl'],
        ['bundle-entry-missing-fullurl-relative-ref', 'Bundle.entry[0].resource.subject'],
      ]);
    });
  });
});

describe("bundle-searchset", () => {
  const validator = new BundleValidator();

  describe('BundleValidator document/message reachability', () => {
    it('flags entries unreachable from the Composition in a urn:-addressed document', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          {
            fullUrl: 'urn:uuid:c0',
            resource: {
              resourceType: 'Composition',
              id: 'c0',
              status: 'final',
              type: { text: 'X' },
              date: '2024-01-01',
              title: 'T',
              author: [{ reference: 'urn:uuid:p0' }],
            },
          },
          { fullUrl: 'urn:uuid:p0', resource: { resourceType: 'Practitioner', id: 'p0' } },
          // Orphan: not reachable from the Composition.
          { fullUrl: 'urn:uuid:orphan', resource: { resourceType: 'Patient', id: 'orphan' } },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      const orphans = issues.filter(i => i.code === 'bundle-entry-not-reachable');
      expect(orphans).toHaveLength(1);
      expect(orphans[0].path).toBe('Bundle.entry[2]');
      expect(orphans[0].message).toContain("Entry 'urn:uuid:orphan' isn't reachable");
      expect(orphans[0].message).toContain('Composition');
    });

    it('treats urn:-source relative refs as unresolvable for reachability', async () => {
      // Composition uses a `Patient/p0` relative ref but its own fullUrl is
      // urn:, so per FHIR R4 §2.1.0.5.2 the relative ref cannot resolve and
      // the Patient entry is reported as unreachable.
      const bundle = {
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          {
            fullUrl: 'urn:uuid:c0',
            resource: {
              resourceType: 'Composition',
              id: 'c0',
              status: 'final',
              type: { text: 'X' },
              date: '2024-01-01',
              title: 'T',
              subject: { reference: 'Patient/p0' },
            },
          },
          { fullUrl: 'urn:uuid:p0', resource: { resourceType: 'Patient', id: 'p0' } },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      const orphans = issues.filter(i => i.code === 'bundle-entry-not-reachable');
      expect(orphans).toHaveLength(1);
      expect(orphans[0].path).toBe('Bundle.entry[1]');
    });

    it('uses MessageHeader as the root label for message bundles', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'message',
        entry: [
          {
            fullUrl: 'urn:uuid:m0',
            resource: { resourceType: 'MessageHeader', id: 'm0' },
          },
          { fullUrl: 'urn:uuid:orphan', resource: { resourceType: 'Patient', id: 'orphan' } },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      const orphans = issues.filter(i => i.code === 'bundle-entry-not-reachable');
      expect(orphans).toHaveLength(1);
      expect(orphans[0].message).toContain('MessageHeader');
    });

    it('skips reachability when fullUrls are malformed (e.g. relative)', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          // Relative fullUrls — the absolute-fullUrl rule already flags
          // these; reachability would over-emit on top of that.
          {
            fullUrl: 'Composition/1',
            resource: { resourceType: 'Composition', id: '1', status: 'final', type: { text: 'X' }, date: '2024-01-01', title: 'T' },
          },
          { fullUrl: 'Patient/1', resource: { resourceType: 'Patient', id: '1' } },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      expect(issues.filter(i => i.code === 'bundle-entry-not-reachable')).toHaveLength(0);
    });

    it('does not run reachability on collection / searchset bundles', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          { fullUrl: 'urn:uuid:a', resource: { resourceType: 'Patient', id: 'a' } },
          { fullUrl: 'urn:uuid:b', resource: { resourceType: 'Patient', id: 'b' } },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      expect(issues.filter(i => i.code === 'bundle-entry-not-reachable')).toHaveLength(0);
    });
  });

  describe('BundleValidator searchset rules', () => {
    it('warns when a searchset bundle has no self link', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'searchset',
        total: 0,
        entry: [],
      };

      const issues = await validator.validateBundle(bundle);
      const selfLink = issues.filter(i => i.code === 'bundle-searchset-missing-self-link');
      expect(selfLink).toHaveLength(1);
      expect(selfLink[0].severity).toBe('warning');
    });

    it('does not warn about self link when one is present', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'searchset',
        total: 0,
        link: [{ relation: 'self', url: 'http://example.org/Patient?_id=1' }],
        entry: [],
      };

      const issues = await validator.validateBundle(bundle);
      const selfLink = issues.filter(i => i.code === 'bundle-searchset-missing-self-link');
      expect(selfLink).toHaveLength(0);
    });

    it('warns about missing search modes only when the self link is also missing', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'searchset',
        total: 1,
        entry: [
          { fullUrl: 'http://nothing/1', resource: { resourceType: 'Patient', id: 'p1' } },
          { fullUrl: 'http://nothing/2', resource: { resourceType: 'Patient', id: 'p2' } },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      const modeWarnings = issues.filter(i => i.code === 'bundle-searchset-missing-search-mode');
      expect(modeWarnings).toHaveLength(1);
      expect(modeWarnings[0].severity).toBe('warning');
      expect(modeWarnings[0].path).toBe('Bundle');
    });

    it('suppresses the search-mode warning when the bundle has a self link (Java parity)', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'searchset',
        total: 1,
        link: [{ relation: 'self', url: 'http://example.org/Patient' }],
        entry: [
          { fullUrl: 'http://nothing/1', resource: { resourceType: 'Patient', id: 'p1' } },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      expect(issues.filter(i => i.code === 'bundle-searchset-missing-search-mode')).toHaveLength(0);
    });

    it('does not warn when every entry has search.mode', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'searchset',
        total: 1,
        entry: [
          {
            fullUrl: 'http://nothing/1',
            resource: { resourceType: 'Patient', id: 'p1' },
            search: { mode: 'match' },
          },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      const modeWarnings = issues.filter(i => i.code === 'bundle-searchset-missing-search-mode');
      expect(modeWarnings).toHaveLength(0);
    });

    it('errors when a search match entry has no resource id', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'searchset',
        total: 1,
        link: [{ relation: 'self', url: 'http://example.org/Patient' }],
        entry: [
          {
            fullUrl: 'http://nothing/1',
            resource: { resourceType: 'Immunization', status: 'completed' },
            search: { mode: 'match' },
          },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      const idIssues = issues.filter(i => i.code === 'bundle-searchset-entry-missing-id');
      expect(idIssues).toHaveLength(1);
      expect(idIssues[0].severity).toBe('error');
      expect(idIssues[0].path).toBe('Bundle.entry[0].resource');
      expect(idIssues[0].message).toContain('Search results must have ids');
    });

    it('errors when a mode=outcome entry is not an OperationOutcome', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'searchset',
        total: 1,
        link: [{ relation: 'self', url: 'http://example.org/Patient' }],
        entry: [
          {
            fullUrl: 'http://nothing/1',
            resource: { resourceType: 'Immunization', status: 'completed' },
            search: { mode: 'outcome' },
          },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      const wrongType = issues.filter(i => i.code === 'bundle-searchset-outcome-wrong-type');
      expect(wrongType).toHaveLength(1);
      expect(wrongType[0].severity).toBe('error');
      expect(wrongType[0].message).toBe('This is not an OperationOutcome (Immunization)');
    });

    it('does not require an id when search.mode is missing (collection-style entry)', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'searchset',
        total: 1,
        link: [{ relation: 'self', url: 'http://example.org/OperationOutcome' }],
        entry: [
          {
            fullUrl: 'http://nothing/1',
            resource: { resourceType: 'OperationOutcome', issue: [] },
          },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      const idIssues = issues.filter(i => i.code === 'bundle-searchset-entry-missing-id');
      expect(idIssues).toHaveLength(0);
    });

    it('does not flag id rule on an OperationOutcome with mode=outcome', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'searchset',
        total: 0,
        link: [{ relation: 'self', url: 'http://example.org/Patient' }],
        entry: [
          {
            fullUrl: 'http://nothing/1',
            resource: { resourceType: 'OperationOutcome', issue: [] },
            search: { mode: 'outcome' },
          },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      expect(issues.filter(i => i.code === 'bundle-searchset-entry-missing-id')).toHaveLength(0);
      expect(issues.filter(i => i.code === 'bundle-searchset-outcome-wrong-type')).toHaveLength(0);
    });

    it('does not apply searchset rules to collection bundles', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          {
            fullUrl: 'http://nothing/1',
            resource: { resourceType: 'Immunization', status: 'completed' },
          },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      expect(issues.filter(i => i.code === 'bundle-searchset-missing-self-link')).toHaveLength(0);
      expect(issues.filter(i => i.code === 'bundle-searchset-missing-search-mode')).toHaveLength(0);
      expect(issues.filter(i => i.code === 'bundle-searchset-entry-missing-id')).toHaveLength(0);
    });

    it('errors when an entry resource type does not match the self link path type', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'searchset',
        total: 1,
        link: [{ relation: 'self', url: 'base/Patient?name=test' }],
        entry: [
          {
            fullUrl: 'http://nothing/1',
            resource: { resourceType: 'Immunization', id: 'imm1', status: 'completed' },
            search: { mode: 'match' },
          },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      const wrong = issues.filter(i => i.code === 'bundle-searchset-entry-wrong-type');
      expect(wrong).toHaveLength(1);
      expect(wrong[0].severity).toBe('error');
      expect(wrong[0].message).toBe(
        'This is not a matching resource type for the specified search (Immunization expecting [Patient])',
      );
    });

    it('reads no searched type from a self link that does not end in a resource type', async () => {
      // Identity Matching's $match response names itself Bundle/MATCHOperationResponse.
      const bundle = {
        resourceType: 'Bundle',
        type: 'searchset',
        total: 1,
        link: [{ relation: 'self', url: 'http://example.org/Bundle/MATCHOperationResponse' }],
        entry: [
          { fullUrl: 'https://example.com/base/Organization/OrgExample', resource: { resourceType: 'Organization', id: 'OrgExample' }, search: { mode: 'match' } },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      expect(issues.filter(i => i.code === 'bundle-searchset-entry-wrong-type')).toHaveLength(0);
    });

    it('honours _type query parameter when matching expected types', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'searchset',
        total: 1,
        link: [{ relation: 'self', url: 'base?name=test&_type=Observation,DocumentReference' }],
        entry: [
          {
            fullUrl: 'http://nothing/1',
            resource: { resourceType: 'OperationOutcome', issue: [] },
            search: { mode: 'match' },
          },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      const wrong = issues.filter(i => i.code === 'bundle-searchset-entry-wrong-type');
      expect(wrong).toHaveLength(1);
      expect(wrong[0].message).toContain('OperationOutcome expecting [Observation, DocumentReference]');
    });

    it('does not flag the type mismatch on outcome-mode entries', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'searchset',
        total: 1,
        link: [{ relation: 'self', url: 'base/Patient?name=test' }],
        entry: [
          {
            fullUrl: 'http://nothing/1',
            resource: { resourceType: 'OperationOutcome', issue: [] },
            search: { mode: 'outcome' },
          },
          {
            fullUrl: 'http://nothing/2',
            resource: { resourceType: 'Patient', id: 'p1' },
            search: { mode: 'match' },
          },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      expect(issues.filter(i => i.code === 'bundle-searchset-entry-wrong-type')).toHaveLength(0);
    });

    it('does not flag include-mode entries whose type differs from the searched type', async () => {
      // _include/_revinclude results may be ANY resource type (us-core ships
      // searchset examples like AllergyIntolerance + Provenance via _revinclude).
      const bundle = {
        resourceType: 'Bundle',
        type: 'searchset',
        total: 1,
        link: [{
          relation: 'self',
          url: 'http://example.org/fhir/AllergyIntolerance?patient=Patient/example&_revinclude=Provenance:target',
        }],
        entry: [
          {
            fullUrl: 'http://example.org/fhir/AllergyIntolerance/a1',
            resource: { resourceType: 'AllergyIntolerance', id: 'a1' },
            search: { mode: 'match' },
          },
          {
            fullUrl: 'http://example.org/fhir/Provenance/p1',
            resource: { resourceType: 'Provenance', id: 'p1' },
            search: { mode: 'include' },
          },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      expect(issues.filter(i => i.code === 'bundle-searchset-entry-wrong-type')).toHaveLength(0);
    });

    it('warns instead of erroring on a type mismatch when the entry has no search mode', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'searchset',
        total: 1,
        link: [{ relation: 'self', url: 'base/Patient?name=test' }],
        entry: [
          {
            fullUrl: 'http://nothing/1',
            resource: { resourceType: 'Immunization', id: 'imm1', status: 'completed' },
          },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      const wrong = issues.filter(i => i.code === 'bundle-searchset-entry-wrong-type');
      expect(wrong).toHaveLength(1);
      expect(wrong[0].severity).toBe('warning');
      expect(wrong[0].message).toContain('(is a search mode needed?)');
    });

    it('does not flag the type mismatch when self link does not constrain a type', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'searchset',
        total: 1,
        link: [{ relation: 'self', url: 'http://example.org/?_count=10' }],
        entry: [
          {
            fullUrl: 'http://nothing/1',
            resource: { resourceType: 'Patient', id: 'p1' },
            search: { mode: 'match' },
          },
        ],
      };

      const issues = await validator.validateBundle(bundle);
      expect(issues.filter(i => i.code === 'bundle-searchset-entry-wrong-type')).toHaveLength(0);
    });
  });
});

describe("bundle-validator-ownership", () => {
  describe('BundleValidator rule ownership', () => {
    it('returns no issues for malformed or non-Bundle roots', async () => {
      const validator = new BundleValidator();

      await expect(validator.validateBundle(null)).resolves.toEqual([]);
      await expect(validator.validateBundle([])).resolves.toEqual([]);
      await expect(validator.validateBundle({ resourceType: Symbol('Bundle') }))
        .resolves.toEqual([]);
    });

    it('reports duplicate fullUrls only through the entry rule owner', async () => {
      const issues = await new BundleValidator().validateBundle({
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          {
            fullUrl: 'https://example.test/fhir/Patient/p1',
            resource: { resourceType: 'Patient', id: 'p1' },
          },
          {
            fullUrl: 'https://example.test/fhir/Patient/p1',
            resource: { resourceType: 'Patient', id: 'p1' },
          },
        ],
      });

      expect(issues.filter(issue => issue.code === 'structural-bundle-fullurl-duplicate'))
        .toHaveLength(1);
      expect(issues.filter(issue => issue.code === 'duplicate-bundle-fullurl'))
        .toHaveLength(0);
    });

    it('reports unresolved document references only through the cross-entry owner', async () => {
      const issues = await new BundleValidator().validateBundle({
        resourceType: 'Bundle',
        type: 'document',
        identifier: { system: 'https://example.test/doc', value: '1' },
        timestamp: '2026-07-26T00:00:00Z',
        entry: [{
          fullUrl: 'urn:uuid:composition',
          resource: {
            resourceType: 'Composition',
            id: 'composition',
            author: [{ reference: 'Practitioner/missing' }],
          },
        }],
      });

      expect(issues.filter(issue => issue.code === 'bundle-cross-entry-reference-missing'))
        .toEqual([
          expect.objectContaining({
            path: 'Bundle.entry[0].resource.author[0]',
            severity: 'error',
          }),
        ]);
      expect(issues.filter(issue => issue.code === 'unresolved-bundle-reference'))
        .toHaveLength(0);
    });

    it('keeps unresolved URN diagnostics for open Bundles without duplicating them', async () => {
      const issues = await new BundleValidator().validateBundle({
        resourceType: 'Bundle',
        type: 'collection',
        entry: [{
          fullUrl: 'urn:uuid:patient',
          resource: {
            resourceType: 'Patient',
            id: 'patient',
            managingOrganization: { reference: 'urn:uuid:missing' },
          },
        }],
      });

      expect(issues.filter(issue => issue.code === 'bundle-cross-entry-reference-missing'))
        .toEqual([
          expect.objectContaining({
            path: 'Bundle.entry[0].resource.managingOrganization',
            severity: 'warning',
          }),
        ]);
      expect(issues.filter(issue => issue.code === 'unresolved-bundle-reference'))
        .toHaveLength(0);
    });

    it('skips malformed entries before invoking the entry validator', async () => {
      const entryValidator = vi.fn().mockResolvedValue([]);
      const issues = await new BundleValidator().validateBundle({
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          null,
          { resource: 42 },
          { resource: { resourceType: Symbol('Patient') } },
        ],
      }, entryValidator);

      expect(entryValidator).not.toHaveBeenCalled();
      expect(issues.some(issue => issue.code === 'bundle-validation-error')).toBe(false);
    });

    it('does not classify a present but invalid empty fullUrl as missing', async () => {
      const issues = await new BundleValidator().validateBundle({
        resourceType: 'Bundle',
        type: 'document',
        identifier: { system: 'https://example.test/doc', value: '1' },
        timestamp: '2026-07-26T00:00:00Z',
        entry: [{
          fullUrl: '',
          resource: { resourceType: 'Composition', id: 'composition' },
        }],
      });

      expect(issues.filter(issue => issue.code === 'structural-bundle-fullurl-invalid'))
        .toHaveLength(1);
      expect(issues.filter(issue => issue.code === 'bundle-entry-missing-fullurl'))
        .toHaveLength(0);
      expect(issues.filter(issue => issue.code === 'ele-1-violation'))
        .toHaveLength(1);
    });

    it('surfaces one entry-validator failure and continues with later entries', async () => {
      const hostileThrowValue = {
        toString() {
          throw new Error('must not escape');
        },
      };
      const entryValidator = vi.fn(async (
        _resource: Record<string, unknown>,
        index: number,
      ) => {
        if (index === 0) throw hostileThrowValue;
        return [{
          aspect: 'structural',
          severity: 'error' as const,
          code: 'later-entry-issue',
          message: 'Later entry was still validated',
          path: 'Patient.name',
        }];
      });
      const bundle = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          { resource: { resourceType: 'Patient', id: 'p1' } },
          { resource: { resourceType: 'Patient', id: 'p2' } },
        ],
      };

      const first = await new BundleValidator().validateBundle(bundle, entryValidator);
      const second = await new BundleValidator().validateBundle(bundle, entryValidator);

      expect(first).toContainEqual(expect.objectContaining({
        aspect: 'profile',
        severity: 'error',
        code: 'bundle-entry-validation-error',
        message:
          'Bundle entry[0] validation could not be completed because the validator encountered an operational error.',
        path: 'Bundle.entry[0].resource',
      }));
      expect(first).toContainEqual(expect.objectContaining({
        code: 'later-entry-issue',
        path: 'Bundle.entry[1].resource.Patient.name',
      }));
      const firstFailure = first.find(issue => issue.code === 'bundle-entry-validation-error');
      const secondFailure = second.find(issue => issue.code === 'bundle-entry-validation-error');
      expect(firstFailure?.id).toBe(secondFailure?.id);
    });

    it('treats a malformed entry-validator result as visible incomplete validation', async () => {
      const entryValidator = vi.fn().mockResolvedValue({ issues: [] });

      const issues = await new BundleValidator().validateBundle({
        resourceType: 'Bundle',
        type: 'collection',
        entry: [{
          resource: { resourceType: 'Patient', id: 'p1' },
        }],
      }, entryValidator as never);

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'bundle-entry-validation-error',
        message:
          'Bundle entry[0] validation could not be completed because the validator encountered an operational error.',
        path: 'Bundle.entry[0].resource',
      }));
    });

    it('does not expose entry-validator exception details in issues or logs', async () => {
      const sensitiveDetail =
        'https://user:secret@internal.example/fhir/Patient/p1?token=private';
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

      const issues = await new BundleValidator().validateBundle({
        resourceType: 'Bundle',
        type: 'collection',
        entry: [{
          resource: { resourceType: 'Patient', id: 'p1' },
        }],
      }, async () => {
        throw new Error(sensitiveDetail);
      });

      expect(JSON.stringify(issues)).not.toContain(sensitiveDetail);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(sensitiveDetail);
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'bundle-entry-validation-error',
        details: expect.objectContaining({
          entryIndex: 0,
          entryResourceType: 'Patient',
        }),
      }));

      warn.mockRestore();
    });

    it('does not expose outer Bundle-validator exception details', async () => {
      const sensitiveDetail = 'Authorization: Bearer private-token';
      const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
      const validator = new BundleValidator({
        getBundleType: () => 'collection',
        validateBundleStructure() {
          throw new Error(sensitiveDetail);
        },
      });

      const issues = await validator.validateBundle({
        resourceType: 'Bundle',
        type: 'collection',
      });

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'bundle-validation-error',
        message:
          'Bundle validation could not be completed because the validator encountered an operational error.',
      }));
      expect(JSON.stringify(issues)).not.toContain(sensitiveDetail);
      expect(JSON.stringify(error.mock.calls)).not.toContain(sensitiveDetail);

      error.mockRestore();
    });
  });
});

describe("reference-aggregation", () => {
  function makeEncounterProfile(aggregation?: string[]): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url: 'http://example.org/StructureDefinition/test-encounter',
      name: 'TestEncounter',
      status: 'draft',
      kind: 'resource',
      abstract: false,
      type: 'Encounter',
      snapshot: {
        element: [
          { id: 'Encounter', path: 'Encounter' },
          {
            id: 'Encounter.subject',
            path: 'Encounter.subject',
            type: [{
              code: 'Reference',
              targetProfile: ['http://hl7.org/fhir/StructureDefinition/Patient'],
              ...(aggregation ? { aggregation } : {}),
            }],
          },
        ],
      },
    };
  }

  describe('Reference aggregation mode enforcement', () => {
    const validator = new ReferenceTargetValidator();

    it('rejects external, contained, and missing-entry references when aggregation is bundled', () => {
      const profile = makeEncounterProfile(['bundled']);
      const standalone = {
        resourceType: 'Encounter',
        status: 'planned',
        subject: { reference: 'Patient/p1' },
      };
      const standaloneIssues = validator.validate(standalone, profile);
      expect(standaloneIssues).toHaveLength(1);
      expect(standaloneIssues[0]).toMatchObject({
        code: 'reference-aggregation-invalid',
        severity: 'error',
        path: 'Encounter.subject',
      });
      expect(mapToHl7IssueType(standaloneIssues[0].code)).toBe('structure');

      const bundleWithoutTarget = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [{ fullUrl: 'http://example.org/Encounter/1', resource: standalone }],
      };
      expect(validator.validate(standalone, profile, undefined, undefined, bundleWithoutTarget)).toHaveLength(1);

      const containedEncounter = {
        resourceType: 'Encounter',
        status: 'planned',
        subject: { reference: '#p1' },
      };
      const containedIssues = validator.validate(containedEncounter, profile);
      expect(containedIssues).toHaveLength(1);
      expect(containedIssues[0].code).toBe('reference-aggregation-invalid');
    });

    it('accepts bundled relative and urn:uuid references when target entry exists in enclosingBundle', () => {
      const profile = makeEncounterProfile(['bundled']);
      const encounterRel = { resourceType: 'Encounter', status: 'planned', subject: { reference: 'Patient/p1' } };
      const bundleRel = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          { fullUrl: 'http://example.org/Encounter/1', resource: encounterRel },
          { fullUrl: 'http://example.org/Patient/p1', resource: { resourceType: 'Patient', id: 'p1' } },
        ],
      };
      expect(validator.validate(encounterRel, profile, undefined, undefined, bundleRel)).toHaveLength(0);

      const encounterUuid = { resourceType: 'Encounter', status: 'planned', subject: { reference: 'urn:uuid:11111111-1111-1111-1111-111111111111' } };
      const bundleUuid = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          { fullUrl: 'http://example.org/Encounter/1', resource: encounterUuid },
          { fullUrl: 'urn:uuid:11111111-1111-1111-1111-111111111111', resource: { resourceType: 'Patient', id: 'p1' } },
        ],
      };
      expect(validator.validate(encounterUuid, profile, undefined, undefined, bundleUuid)).toHaveLength(0);
    });

    it('enforces contained-only aggregation', () => {
      const profile = makeEncounterProfile(['contained']);
      const validContained = {
        resourceType: 'Encounter',
        status: 'planned',
        contained: [{ resourceType: 'Patient', id: 'p1' }],
        subject: { reference: '#p1' },
      };
      expect(validator.validate(validContained, profile)).toHaveLength(0);

      const external = { resourceType: 'Encounter', status: 'planned', subject: { reference: 'Patient/p1' } };
      expect(validator.validate(external, profile).map(i => i.code)).toContain('reference-aggregation-invalid');

      const bundled = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          { fullUrl: 'http://example.org/Encounter/1', resource: external },
          { fullUrl: 'http://example.org/Patient/p1', resource: { resourceType: 'Patient', id: 'p1' } },
        ],
      };
      expect(validator.validate(external, profile, undefined, undefined, bundled).map(i => i.code)).toContain('reference-aggregation-invalid');
    });

    it('allows both external and bundled references for referenced mode, while rejecting contained', () => {
      const profile = makeEncounterProfile(['referenced']);
      const external = { resourceType: 'Encounter', status: 'planned', subject: { reference: 'Patient/p1' } };
      const bundled = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          { fullUrl: 'http://example.org/Encounter/1', resource: external },
          { fullUrl: 'http://example.org/Patient/p1', resource: { resourceType: 'Patient', id: 'p1' } },
        ],
      };
      expect(validator.validate(external, profile)).toHaveLength(0);
      expect(validator.validate(external, profile, undefined, undefined, bundled)).toHaveLength(0);

      const contained = {
        resourceType: 'Encounter',
        status: 'planned',
        contained: [{ resourceType: 'Patient', id: 'p1' }],
        subject: { reference: '#p1' },
      };
      expect(validator.validate(contained, profile).map(i => i.code)).toContain('reference-aggregation-invalid');
    });

    it('allows multiple aggregation modes and ignores unrestricted or identifier-only references', () => {
      const multiProfile = makeEncounterProfile(['contained', 'bundled']);
      const contained = {
        resourceType: 'Encounter',
        status: 'planned',
        contained: [{ resourceType: 'Patient', id: 'p1' }],
        subject: { reference: '#p1' },
      };
      const external = { resourceType: 'Encounter', status: 'planned', subject: { reference: 'Patient/p1' } };
      const bundled = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          { fullUrl: 'http://example.org/Encounter/1', resource: external },
          { fullUrl: 'http://example.org/Patient/p1', resource: { resourceType: 'Patient', id: 'p1' } },
        ],
      };
      expect(validator.validate(contained, multiProfile)).toHaveLength(0);
      expect(validator.validate(external, multiProfile, undefined, undefined, bundled)).toHaveLength(0);
      expect(validator.validate(external, multiProfile).map(i => i.code)).toContain('reference-aggregation-invalid');

      const logicalOnly = { resourceType: 'Encounter', status: 'planned', subject: { identifier: { system: 'urn:oid:1.2.3', value: '42' } } };
      expect(validator.validate(logicalOnly, multiProfile)).toHaveLength(0);
      expect(validator.validate(external, makeEncounterProfile(undefined))).toHaveLength(0);
    });

    it('preserves diffType.aggregation when SnapshotElementMerger merges constrained Reference types', () => {
      const merger = new SnapshotElementMerger();
      const baseElements = [
        { id: 'Encounter', path: 'Encounter' },
        {
          id: 'Encounter.subject',
          path: 'Encounter.subject',
          type: [{ code: 'Reference', targetProfile: ['http://hl7.org/fhir/StructureDefinition/Patient'] }],
        },
      ];
      const diffElements = [{
        id: 'Encounter.subject',
        path: 'Encounter.subject',
        type: [{
          code: 'Reference',
          targetProfile: ['http://hl7.org/fhir/StructureDefinition/Patient'],
          aggregation: ['bundled'],
        }],
      }];
      const merged = merger.merge(baseElements, diffElements);
      const subject = merged.find(el => el.path === 'Encounter.subject');
      expect(subject?.type?.[0]?.aggregation).toEqual(['bundled']);
    });

    it('respects enforceAggregationOutsideBundles = false for standalone bundled references while still enforcing inside a Bundle', () => {
      const profile = makeEncounterProfile(['bundled']);
      const encounter = { resourceType: 'Encounter', status: 'planned', subject: { reference: 'Patient/p1' } };
      expect(validator.validate(encounter, profile, undefined, undefined, undefined, false)).toEqual([]);

      const bundleWithoutTarget = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [{ fullUrl: 'http://example.org/Encounter/1', resource: encounter }],
      };
      expect(validator.validate(encounter, profile, undefined, undefined, bundleWithoutTarget, false).map(i => i.code))
        .toContain('reference-aggregation-invalid');
    });

    it('enforces bundled outside bundles by default in R4, relaxes in R5, and respects explicit overrides', async () => {
      const profile = makeEncounterProfile(['bundled']);
      profile.snapshot!.element.push({ id: 'Encounter.status', path: 'Encounter.status', type: [{ code: 'code' }] });
      const encounter = { resourceType: 'Encounter', status: 'planned', subject: { reference: 'Patient/aggregated' } };
      const sdLoader = {
        loadProfile: vi.fn(async () => profile),
        getBaseResourceType: vi.fn(() => undefined),
      } as unknown as StructureDefinitionLoader;
      const pipeline = new StructuralValidationPipeline(sdLoader, createStructuralValidatorComponents(sdLoader, {}));

      const r4Default = await pipeline.validate({ resource: encounter, resourceType: 'Encounter', profileUrl: profile.url, fhirVersion: 'R4' });
      expect(r4Default.map(i => i.code)).toContain('reference-aggregation-invalid');

      const r5Default = await pipeline.validate({ resource: encounter, resourceType: 'Encounter', profileUrl: profile.url, fhirVersion: 'R5' });
      expect(r5Default.map(i => i.code)).not.toContain('reference-aggregation-invalid');

      const r5Strict = await pipeline.validate({
        resource: encounter,
        resourceType: 'Encounter',
        profileUrl: profile.url,
        fhirVersion: 'R5',
        settings: { enforceAggregationOutsideBundles: true },
      });
      expect(r5Strict.map(i => i.code)).toContain('reference-aggregation-invalid');

      const r4Relaxed = await pipeline.validate({
        resource: encounter,
        resourceType: 'Encounter',
        profileUrl: profile.url,
        fhirVersion: 'R4',
        settings: { enforceAggregationOutsideBundles: false },
      });
      expect(r4Relaxed.map(i => i.code)).not.toContain('reference-aggregation-invalid');
    });
  });
});

describe("reference-format-validator", () => {
  describe('ReferenceFormatValidator', () => {
      let validator: ReferenceFormatValidator;

      beforeEach(() => {
          validator = new ReferenceFormatValidator();
      });

      describe('validateReferenceString', () => {
          describe('valid reference formats', () => {
              it('should accept relative references (ResourceType/id)', () => {
                  const issues = validator.validateReferenceString('Patient/123', 'subject', 'Observation');
                  expect(issues).toHaveLength(0);
              });

              it('should accept relative references with hyphens', () => {
                  const issues = validator.validateReferenceString('Patient/abc-123-def', 'subject', 'Observation');
                  expect(issues).toHaveLength(0);
              });

              it('should accept relative references with dots', () => {
                  const issues = validator.validateReferenceString('Patient/abc.123.def', 'subject', 'Observation');
                  expect(issues).toHaveLength(0);
              });

              it('should accept contained references (#localId)', () => {
                  const issues = validator.validateReferenceString('#patient1', 'subject', 'Observation');
                  expect(issues).toHaveLength(0);
              });

              it('should accept URN UUID references', () => {
                  const issues = validator.validateReferenceString(
                      'urn:uuid:12345678-1234-1234-1234-123456789abc',
                      'subject',
                      'Observation'
                  );
                  expect(issues).toHaveLength(0);
              });

              it('should accept URN OID references', () => {
                  const issues = validator.validateReferenceString('urn:oid:2.16.840.1.113883', 'subject', 'Observation');
                  expect(issues).toHaveLength(0);
              });

              it('should accept absolute URL references', () => {
                  const issues = validator.validateReferenceString(
                      'https://example.com/fhir/Patient/123',
                      'subject',
                      'Observation'
                  );
                  expect(issues).toHaveLength(0);
              });

              it('should accept absolute URL references with history', () => {
                  const issues = validator.validateReferenceString(
                      'https://example.com/fhir/Patient/123/_history/1',
                      'subject',
                      'Observation'
                  );
                  expect(issues).toHaveLength(0);
              });
          });

          describe('invalid reference formats', () => {
              it('accepts opaque single-segment tokens as relative references', () => {
                  // RFC 3986 relative URLs; the HL7 validator accepts them
                  // (UK Core examples reference plain ids like
                  // 'UKCore-Observation-Group-FullBloodCount-Example').
                  const issues = validator.validateReferenceString(
                      'UKCore-Observation-Group-FullBloodCount-Example',
                      'result',
                      'DiagnosticReport'
                  );
                  expect(issues).toHaveLength(0);
              });

              it('accepts bare numeric ids as opaque relative references', () => {
                  const issues = validator.validateReferenceString('123', 'subject', 'Observation');
                  expect(issues).toHaveLength(0);
              });

              it('rejects bare tokens inside a Bundle entry resource (Java parity)', () => {
                  // Inside a bundle a relative reference must be
                  // [ResourceName]/[id] to resolve against entry fullUrls —
                  // the HL7 validator errors here (bundle-ea-testcase baseline).
                  const issues = validator.validateReferenceString(
                      'denom-EXM104',
                      'Bundle.entry[0].resource.entry[0].item',
                      'Bundle'
                  );
                  expect(issues).toHaveLength(1);
                  expect(issues[0]).toEqual(expect.objectContaining({
                      code: 'reference-invalid-bundle-relative',
                      severity: 'error',
                      path: 'Bundle.entry[0].resource.entry[0].item.reference',
                  }));
                  expect(issues[0].message).toContain('Relative URLs must be of the format [ResourceName]/[id]');
              });

              it('rejects bare tokens in a bundle nested through contained resources', () => {
                  const issues = validator.validateReferenceString(
                      'denom-EXM104',
                      'Bundle.entry[1].resource.contained[0].entry[0].resource.entry[0].item',
                      'Bundle'
                  );
                  expect(issues).toHaveLength(1);
                  expect(issues[0].code).toBe('reference-invalid-bundle-relative');
              });

              it('still accepts Type/id references inside a Bundle entry resource', () => {
                  const issues = validator.validateReferenceString(
                      'Patient/denom-EXM104',
                      'Bundle.entry[0].resource.entry[0].item',
                      'Bundle'
                  );
                  expect(issues).toHaveLength(0);
              });

              it('should reject tokens containing characters invalid in a URL segment', () => {
                  const issues = validator.validateReferenceString('not a valid reference', 'subject', 'Observation');
                  expect(issues).toHaveLength(1);
                  expect(issues[0].code).toBe('reference-invalid-format');
              });

              it('should reject references with lowercase resource type', () => {
                  const issues = validator.validateReferenceString('patient/123', 'subject', 'Observation');
                  expect(issues).toHaveLength(1);
                  expect(issues[0].code).toBe('reference-invalid-format');
              });

              it('should reject malformed URLs', () => {
                  const issues = validator.validateReferenceString('http:/bad-url/Patient/123', 'subject', 'Observation');
                  expect(issues).toHaveLength(1);
                  expect(issues[0].code).toBe('reference-invalid-format');
              });

              it('accepts bare `#` as a self-reference to the containing resource', () => {
                  // FHIR allows `reference: "#"` to point at the resource that
                  // contains this Reference — e.g. a contained
                  // OrganizationAffiliation referring back to its parent
                  // Organization. See fhir-test-cases `bundle-with-contained`.
                  const issues = validator.validateReferenceString('#', 'subject', 'Observation');
                  expect(issues).toHaveLength(0);
              });

              it('should reject malformed URN UUIDs', () => {
                  const issues = validator.validateReferenceString('urn:uuid:not-a-uuid', 'subject', 'Observation');
                  expect(issues).toHaveLength(1);
                  expect(issues[0].code).toBe('reference-invalid-format');
              });

              it('downgrades labelled urn:uuid placeholders to warnings', () => {
                  const issues = validator.validateReferenceString('urn:uuid:patient-fbc-001', 'subject', 'Observation');
                  expect(issues).toHaveLength(1);
                  expect(issues[0]).toMatchObject({
                      code: 'reference-invalid-format',
                      severity: 'warning',
                  });
              });
          });

          describe('unknown resource types', () => {
              it('accepts Substance relative references', () => {
                  const issues = validator.validateReferenceString('Substance/additive-1', 'container.additive', 'Specimen');
                  expect(issues.some(i => i.code === 'reference-type-unknown')).toBe(false);
              });

              it('accepts PlanDefinition relative references', () => {
                  const issues = validator.validateReferenceString(
                      'PlanDefinition/pd-od-sty-008-8-icm9',
                      'ResearchStudy.protocol[0]',
                      'ResearchStudy',
                  );

                  expect(issues.some(i => i.code === 'reference-type-unknown')).toBe(false);
              });

              it('accepts the FHIR R4 RequestGroup resource type', () => {
                  const issues = validator.validateReferenceString(
                      'RequestGroup/request-group-1',
                      'CarePlan.activity[0].reference',
                      'CarePlan',
                  );

                  expect(issues.some(i => i.code === 'reference-type-unknown')).toBe(false);
              });

              it('accepts R5 relative references used by medication and definition resources', () => {
                  const references = [
                      'MedicinalProductDefinition/mp-1',
                      'AdministrableProductDefinition/apd-1',
                      'ManufacturedItemDefinition/mid-1',
                      'PackagedProductDefinition/ppd-1',
                      'RegulatedAuthorization/ra-1',
                      'ClinicalUseDefinition/cud-1',
                  ];

                  for (const reference of references) {
                      const issues = validator.validateReferenceString(
                          reference,
                          'ClinicalUseDefinition.subject[0]',
                          'ClinicalUseDefinition',
                      );

                      expect(issues.some(i => i.code === 'reference-type-unknown')).toBe(false);
                  }
              });

              it('should warn about unknown resource types in relative references', () => {
                  const issues = validator.validateReferenceString('UnknownResourceType/123', 'subject', 'Observation');
                  expect(issues.some(i => i.code === 'reference-type-unknown')).toBe(true);
              });
          });

          describe('edge cases', () => {
              it('should handle empty string', () => {
                  const issues = validator.validateReferenceString('', 'subject', 'Observation');
                  expect(issues).toHaveLength(0); // Empty is not validated as a format issue
              });

              it('should handle null/undefined', () => {
                  const issues1 = validator.validateReferenceString(null as any, 'subject', 'Observation');
                  const issues2 = validator.validateReferenceString(undefined, 'subject', 'Observation');
                  expect(issues1).toHaveLength(0);
                  expect(issues2).toHaveLength(0);
              });

              it('should trim whitespace', () => {
                  const issues = validator.validateReferenceString('  Patient/123  ', 'subject', 'Observation');
                  expect(issues).toHaveLength(0);
              });
          });
      });

      describe('validateAllReferences', () => {
          it('should find all references in a resource', () => {
              const resource = {
                  resourceType: 'Observation',
                  id: 'test-1',
                  subject: { reference: 'not a valid reference' },
                  encounter: { reference: 'Encounter/123' },
                  performer: [
                      { reference: 'practitioner/456/extra' },
                      { reference: 'Practitioner/456' }
                  ]
              };

              const issues = validator.validateAllReferences(resource);

              // Should find 2 invalid references: subject and performer[0]
              const invalidFormatIssues = issues.filter(i => i.code === 'reference-invalid-format');
              expect(invalidFormatIssues).toHaveLength(2);
          });

          it('should handle deeply nested references', () => {
              const resource = {
                  resourceType: 'Condition',
                  id: 'test-2',
                  stage: [{
                      assessment: [
                          { reference: 'invalid ref' }
                      ]
                  }]
              };

              const issues = validator.validateAllReferences(resource);
              expect(issues.some(i => i.code === 'reference-invalid-format')).toBe(true);
          });

          it('does not treat Expression.reference as a FHIR Reference.reference', () => {
              const resource = {
                  resourceType: 'PlanDefinition',
                  id: 'test-plan',
                  action: [{
                      condition: [{
                          kind: 'applicability',
                          expression: {
                              language: 'text/cql',
                              reference: 'cql/QuestionnaireLogicLibrary|1.0',
                          },
                      }],
                      participant: [{
                          actorCanonical: 'http://example.org/fhir/ActorDefinition/clinician',
                      }],
                  }],
                  subjectReference: {
                      reference: 'not valid',
                  },
              };

              const issues = validator.validateAllReferences(resource);

              expect(issues.some(i =>
                  i.code === 'reference-invalid-format'
                  && i.path === 'PlanDefinition.action[0].condition[0].expression.reference'
              )).toBe(false);
              expect(issues.some(i =>
                  i.code === 'reference-invalid-format'
                  && i.path === 'PlanDefinition.subjectReference.reference'
              )).toBe(true);
          });

          it('should return empty array for resources without references', () => {
              const resource = {
                  resourceType: 'Patient',
                  id: 'test-3',
                  name: [{ family: 'Test', given: ['John'] }]
              };

              const issues = validator.validateAllReferences(resource);
              expect(issues).toHaveLength(0);
          });

          it('does not recurse forever on cyclic in-memory resources', () => {
              const resource: Record<string, unknown> = {
                  resourceType: 'Patient',
                  managingOrganization: { reference: 'Organization/1' },
              };
              resource.self = resource;

              expect(validator.validateAllReferences(resource)).toEqual([]);
          });
      });

      describe('references with a path before ResourceType/id', () => {
          it.each(['/fhir/Patient/5e5534f221f44a589ce64f6feb830b35/_history/1', 'fhir/Patient/1'])(
              'only warns about %s',
              (reference) => {
                  expect(validator.validateReferenceString(reference, 'subject', 'Observation')).toEqual([
                      expect.objectContaining({ code: 'reference-path-prefixed', severity: 'warning' }),
                  ]);
              },
          );

          it.each(['patient/1', 'Practitioner/{{fhir_practitioner_id}}', '/fhir/Unknownthing/1', 'Patient:123'])(
              'still rejects %s',
              (reference) => {
                  expect(validator.validateReferenceString(reference, 'subject', 'Observation')).toEqual([
                      expect.objectContaining({ code: 'reference-invalid-format', severity: 'error' }),
                  ]);
              },
          );

          // SMART Health Cards name Bundle entries `resource:0` and reference them so.
          it('accepts any absolute URI the reference validator accepts', () => {
              expect(validator.validateReferenceString('resource:0', 'Bundle.entry[1].resource.patient', 'Bundle')).toEqual([]);
          });

          it('flags missing-type _history relative references such as XXX/_history/1 as suspicious syntax warnings', () => {
              expect(validator.validateReferenceString('XXX/_history/1', 'List.entry[0].item', 'List')).toEqual([
                  expect.objectContaining({
                      code: 'reference-syntax-suspicious',
                      severity: 'warning',
                      path: 'List.entry[0].item.reference',
                      message: "The syntax of the reference 'XXX/_history/1' looks incorrect, and it should be checked",
                  }),
              ]);
          });
      });
  });
});

describe("reference-target-validator", () => {
  // Profile restricting Observation.subject to Reference(Patient).
  const observationSubjectPatientProfile: StructureDefinition = {
    resourceType: 'StructureDefinition',
    url: 'http://example.org/StructureDefinition/obs-subject-patient',
    name: 'ObsSubjectPatient',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Observation',
    snapshot: {
      element: [
        { id: 'Observation', path: 'Observation' },
        {
          id: 'Observation.subject',
          path: 'Observation.subject',
          type: [{
            code: 'Reference',
            targetProfile: ['http://hl7.org/fhir/StructureDefinition/Patient'],
          }],
        } as any,
      ],
    },
  };

  describe('ReferenceTargetValidator', () => {
    it('flags a relative reference of a disallowed target type', () => {
      const validator = new ReferenceTargetValidator();
      const issues = validator.validate(
        { resourceType: 'Observation', subject: { reference: 'Organization/o1' } },
        observationSubjectPatientProfile,
      );
      expect(issues).toContainEqual(expect.objectContaining({
        aspect: 'reference',
        code: 'reference-target-type-invalid',
        path: 'Observation.subject',
      }));
    });

    it('accepts a relative reference of an allowed target type', () => {
      const validator = new ReferenceTargetValidator();
      const issues = validator.validate(
        { resourceType: 'Observation', subject: { reference: 'Patient/p1' } },
        observationSubjectPatientProfile,
      );
      expect(issues).toHaveLength(0);
    });

    it('treats an absolute URL whose tail is not a resource type as opaque (fail open)', () => {
      // hrex PractitionerRole-full: "EndPoint" is not a FHIR type, so the URL
      // is an identity URL, not a typed RESTful reference.
      const validator = new ReferenceTargetValidator();
      const issues = validator.validate(
        { resourceType: 'Observation', subject: { reference: 'http://example.org/some-clinic/EndPoint/1' } },
        observationSubjectPatientProfile,
      );
      expect(issues).toHaveLength(0);
    });

    it('still flags an absolute RESTful URL of a disallowed target type', () => {
      const validator = new ReferenceTargetValidator();
      const issues = validator.validate(
        { resourceType: 'Observation', subject: { reference: 'http://example.org/fhir/Organization/o1' } },
        observationSubjectPatientProfile,
      );
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'reference-target-type-invalid',
        path: 'Observation.subject',
      }));
    });

    it('flags a disallowed target behind a Reference choice element', () => {
      const validator = new ReferenceTargetValidator();
      const profile: StructureDefinition = {
        ...observationSubjectPatientProfile,
        snapshot: {
          element: [
            { id: 'Observation', path: 'Observation' },
            {
              id: 'Observation.note.author[x]',
              path: 'Observation.note.author[x]',
              type: [{
                code: 'Reference',
                targetProfile: ['http://hl7.org/fhir/StructureDefinition/Patient'],
              }],
            } as any,
          ],
        },
      };
      const issues = validator.validate(
        {
          resourceType: 'Observation',
          note: [{ authorReference: { reference: 'Organization/o1' } }],
        },
        profile,
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'reference-target-type-invalid',
        path: 'Observation.note[0].authorReference',
      }));
    });

    it('flags a contained reference whose target type is disallowed', () => {
      const validator = new ReferenceTargetValidator();
      const issues = validator.validate(
        {
          resourceType: 'Observation',
          contained: [{ resourceType: 'Organization', id: 'org1' }],
          subject: { reference: '#org1' },
        },
        observationSubjectPatientProfile,
      );
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'reference-target-type-invalid',
        path: 'Observation.subject',
        details: expect.objectContaining({ actualTarget: 'Organization' }),
      }));
    });

    it('accepts a contained reference whose target type is allowed', () => {
      const validator = new ReferenceTargetValidator();
      const issues = validator.validate(
        {
          resourceType: 'Observation',
          contained: [{ resourceType: 'Patient', id: 'pat1' }],
          subject: { reference: '#pat1' },
        },
        observationSubjectPatientProfile,
      );
      expect(issues).toHaveLength(0);
    });

    it('flags a urn:uuid reference resolved via the bundle resolver to a disallowed type', () => {
      const validator = new ReferenceTargetValidator();
      const resolve = (ref: string) =>
        ref === 'urn:uuid:org-1' ? { resourceType: 'Organization', id: 'org-1' } : null;
      const issues = validator.validate(
        { resourceType: 'Observation', subject: { reference: 'urn:uuid:org-1' } },
        observationSubjectPatientProfile,
        resolve,
      );
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'reference-target-type-invalid',
        details: expect.objectContaining({ actualTarget: 'Organization' }),
      }));
    });

    it('accepts a urn:uuid reference resolved to an allowed type', () => {
      const validator = new ReferenceTargetValidator();
      const resolve = (ref: string) =>
        ref === 'urn:uuid:pat-1' ? { resourceType: 'Patient', id: 'pat-1' } : null;
      const issues = validator.validate(
        { resourceType: 'Observation', subject: { reference: 'urn:uuid:pat-1' } },
        observationSubjectPatientProfile,
        resolve,
      );
      expect(issues).toHaveLength(0);
    });

    it('rejects a case-mismatched Reference.type even when the reference resolves to an allowed target', () => {
      const validator = new ReferenceTargetValidator();
      const issues = validator.validate(
        {
          resourceType: 'Observation',
          subject: {
            reference: 'urn:uuid:pat-1',
            type: 'patient',
          },
        },
        observationSubjectPatientProfile,
        () => ({ resourceType: 'Patient', id: 'pat-1' }),
      );

      expect(issues).toContainEqual(expect.objectContaining({
        severity: 'error',
        code: 'reference-target-type-invalid',
        path: 'Observation.subject',
        details: expect.objectContaining({
          actualTarget: 'Patient',
          declaredTargetType: 'patient',
        }),
      }));
      expect(dedupeIssues(issues)).toHaveLength(2);
      expect(issues).toContainEqual(expect.objectContaining({
        severity: 'error',
        code: 'reference-target-type-invalid',
        path: 'Observation.subject',
        details: expect.objectContaining({
          actualTarget: 'patient',
          allowedTargets: ['Patient'],
          reason: 'declared-type-not-allowed',
        }),
      }));
    });

    it('does not flag a urn:uuid reference that the resolver cannot resolve (fail open)', () => {
      const validator = new ReferenceTargetValidator();
      const issues = validator.validate(
        { resourceType: 'Observation', subject: { reference: 'urn:uuid:unknown' } },
        observationSubjectPatientProfile,
        () => null,
      );
      expect(issues).toHaveLength(0);
    });

    it('does not flag an unresolvable contained reference (fail open)', () => {
      const validator = new ReferenceTargetValidator();
      const issues = validator.validate(
        {
          resourceType: 'Observation',
          contained: [{ resourceType: 'Patient', id: 'other' }],
          subject: { reference: '#missing' },
        },
        observationSubjectPatientProfile,
      );
      expect(issues).toHaveLength(0);
    });

    it('does not infer the target type of a bare hash from the contained resource itself', () => {
      const validator = new ReferenceTargetValidator();
      const issues = validator.validate(
        { resourceType: 'Observation', subject: { reference: '#' } },
        observationSubjectPatientProfile,
      );

      expect(issues).toHaveLength(0);
    });

    it('validates a bare hash against the containing resource supplied by the resolver', () => {
      const validator = new ReferenceTargetValidator();
      const issues = validator.validate(
        { resourceType: 'Observation', subject: { reference: '#' } },
        observationSubjectPatientProfile,
        reference => reference === '#' ? { resourceType: 'Organization', id: 'owner' } : null,
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'reference-target-type-invalid',
        details: expect.objectContaining({ actualTarget: 'Organization' }),
      }));
    });

    it('does not apply sliced targetProfiles to every reference at the base path', () => {
      const validator = new ReferenceTargetValidator();
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/obs-derived-from-sliced',
        name: 'ObsDerivedFromSliced',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Observation',
        snapshot: {
          element: [
            { id: 'Observation', path: 'Observation' },
            {
              id: 'Observation.derivedFrom',
              path: 'Observation.derivedFrom',
              type: [{
                code: 'Reference',
                targetProfile: [
                  'http://hl7.org/fhir/StructureDefinition/Observation',
                  'http://hl7.org/fhir/StructureDefinition/MolecularSequence',
                ],
              }],
            } as any,
            {
              id: 'Observation.derivedFrom:molecular-sequence',
              path: 'Observation.derivedFrom',
              sliceName: 'molecular-sequence',
              type: [{
                code: 'Reference',
                targetProfile: ['http://hl7.org/fhir/StructureDefinition/MolecularSequence'],
              }],
            } as any,
          ],
        },
      };

      const issues = validator.validate(
        {
          resourceType: 'Observation',
          derivedFrom: [{ reference: 'Observation/source-observation' }],
        },
        profile,
      );

      expect(issues).toHaveLength(0);
    });

    it('treats versioned Resource target canonicals as unrestricted', () => {
      const validator = new ReferenceTargetValidator();
      const profile: StructureDefinition = {
        ...observationSubjectPatientProfile,
        snapshot: {
          element: [
            { id: 'Observation', path: 'Observation' },
            {
              id: 'Observation.subject',
              path: 'Observation.subject',
              type: [{
                code: 'Reference',
                targetProfile: ['http://hl7.org/fhir/StructureDefinition/Resource|4.0.1'],
              }],
            },
          ],
        },
      };

      expect(validator.validate(
        { resourceType: 'Observation', subject: { reference: 'Organization/o1' } },
        profile,
      )).toEqual([]);
    });

    it('propagates resolver failures instead of treating an unverified target as valid', () => {
      const validator = new ReferenceTargetValidator();

      expect(() => validator.validate(
        { resourceType: 'Observation', subject: { reference: 'urn:uuid:target' } },
        observationSubjectPatientProfile,
        () => {
          throw new Error('resolver unavailable');
        },
      )).toThrow('resolver unavailable');
    });

    it('propagates profile type resolver failures instead of dropping all target rules', () => {
      const validator = new ReferenceTargetValidator();
      validator.setProfileTypeResolver(() => {
        throw new Error('profile resolver unavailable');
      });
      const profile = {
        ...observationSubjectPatientProfile,
        snapshot: {
          element: [
            { id: 'Observation', path: 'Observation' },
            {
              id: 'Observation.subject',
              path: 'Observation.subject',
              type: [{
                code: 'Reference',
                targetProfile: ['https://example.org/StructureDefinition/CustomPatient'],
              }],
            },
          ],
        },
      } as StructureDefinition;

      expect(() => validator.validate(
        { resourceType: 'Observation', subject: { reference: 'Patient/p1' } },
        profile,
      )).toThrow('profile resolver unavailable');
    });

    it('applies a sliced target rule only to references matching its child discriminator', () => {
      const validator = new ReferenceTargetValidator();
      const profile: StructureDefinition = {
        resourceType: 'StructureDefinition',
        url: 'http://example.org/StructureDefinition/obs-performer-sliced',
        name: 'ObsPerformerSliced',
        status: 'active',
        kind: 'resource',
        abstract: false,
        type: 'Observation',
        snapshot: {
          element: [
            { id: 'Observation', path: 'Observation' },
            {
              id: 'Observation.performer',
              path: 'Observation.performer',
              type: [{
                code: 'Reference',
                targetProfile: ['http://hl7.org/fhir/StructureDefinition/Resource'],
              }],
            },
            {
              id: 'Observation.performer:practitioner',
              path: 'Observation.performer',
              sliceName: 'practitioner',
              type: [{
                code: 'Reference',
                targetProfile: ['http://hl7.org/fhir/StructureDefinition/Practitioner'],
              }],
            },
            {
              id: 'Observation.performer:practitioner.type',
              path: 'Observation.performer.type',
              fixedUri: 'Practitioner',
            },
          ],
        },
      };

      const issues = validator.validate(
        {
          resourceType: 'Observation',
          performer: [
            { type: 'Practitioner', reference: 'Organization/wrong' },
            { type: 'Patient', reference: 'Organization/not-this-slice' },
          ],
        },
        profile,
      );

      expect(issues).toHaveLength(2);
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'reference-target-type-invalid',
        path: 'Observation.performer[0]',
        details: expect.objectContaining({ declaredTargetType: 'Practitioner' }),
      }));
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'reference-target-type-invalid',
        path: 'Observation.performer[0]',
        details: expect.objectContaining({ allowedTargets: ['Practitioner'] }),
      }));
      expect(dedupeIssues(issues)).toHaveLength(2);
    });

    it('skips malformed snapshot entries while retaining valid target rules', () => {
      const validator = new ReferenceTargetValidator();
      const profile = {
        ...observationSubjectPatientProfile,
        snapshot: {
          element: [
            null,
            {},
            { path: 42 },
            observationSubjectPatientProfile.snapshot?.element[1],
          ],
        },
      } as unknown as StructureDefinition;

      const issues = validator.validate(
        { resourceType: 'Observation', subject: { reference: 'Organization/o1' } },
        profile,
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'reference-target-type-invalid',
        path: 'Observation.subject',
      }));
    });

    it('does not enumerate an unidentifiable profiled reference slice for every base item', () => {
      const validator = new ReferenceTargetValidator();
      const profile: StructureDefinition = {
        ...observationSubjectPatientProfile,
        snapshot: {
          element: [
            { id: 'Observation', path: 'Observation' },
            {
              id: 'Observation.derivedFrom:profiled',
              path: 'Observation.derivedFrom',
              sliceName: 'profiled',
              type: [{
                code: 'Reference',
                targetProfile: ['http://example.org/StructureDefinition/special-observation'],
              }],
            },
          ],
        },
      };

      expect(validator.collectProfiledTargetHits(
        {
          resourceType: 'Observation',
          derivedFrom: [{ reference: 'Observation/source' }],
        },
        profile,
      )).toEqual([]);
    });

    it('retains unsliced profiled reference hits when an empty selectedSlices map is passed', () => {
      const validator = new ReferenceTargetValidator();
      const targetProfile = 'http://example.org/StructureDefinition/special-patient';
      const profile: StructureDefinition = {
        ...observationSubjectPatientProfile,
        snapshot: {
          element: [
            { id: 'Observation', path: 'Observation' },
            {
              id: 'Observation.subject',
              path: 'Observation.subject',
              type: [{
                code: 'Reference',
                targetProfile: [targetProfile],
              }],
            },
          ],
        },
      };

      expect(validator.collectProfiledTargetHits(
        {
          resourceType: 'Observation',
          subject: { reference: 'Patient/p1' },
        },
        profile,
        new Map(),
      )).toEqual([
        expect.objectContaining({
          path: 'Observation.subject',
          reference: 'Patient/p1',
          profiles: [targetProfile],
        }),
      ]);
    });
  });

  // CH eMed profiles the Medication a dispense names as
  // ch-emed-medication-medicationdispense: its id ends in another resource type.
  describe('target profiles whose ids mislead', () => {
    const MEDICATION = 'http://fhir.ch/ig/ch-emed/StructureDefinition/ch-emed-medication-medicationdispense';
    const dispenseProfile = {
      resourceType: 'StructureDefinition',
      url: 'http://fhir.ch/ig/ch-emed/StructureDefinition/ch-emed-medicationdispense',
      type: 'MedicationDispense',
      snapshot: { element: [
        { id: 'MedicationDispense', path: 'MedicationDispense' },
        { id: 'MedicationDispense.medication[x]', path: 'MedicationDispense.medication[x]', type: [{ code: 'Reference', targetProfile: [MEDICATION] }] },
      ] },
    } as unknown as StructureDefinition;
    const dispense = { resourceType: 'MedicationDispense', medicationReference: { reference: 'Medication/m1' } };

    it('are named for loading until their type is known, then type the target', () => {
      const known = new Map<string, string>();
      const validator = new ReferenceTargetValidator();
      validator.setProfileTypeResolver(url => known.get(url) ?? null);

      expect(validator.untypedTargetProfiles(dispenseProfile)).toEqual([MEDICATION]);
      known.set(MEDICATION, 'Medication');
      expect(validator.untypedTargetProfiles(dispenseProfile)).toEqual([]);
      expect(validator.validate(dispense, dispenseProfile).filter(issue => issue.code === 'reference-target-type-invalid')).toEqual([]);
    });
  });
});
