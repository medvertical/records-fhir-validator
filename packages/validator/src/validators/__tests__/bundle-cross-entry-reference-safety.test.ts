import { describe, expect, it } from 'vitest';

import {
  buildReferenceIndexes,
  resolveReferenceInBundle,
} from '../bundle-cross-entry-reference-resolution';
import { validateBundleCrossEntryReferences } from '../bundle-cross-entry-references';
import { extractReferencesWithPaths } from '../bundle-reference-utils';

describe('bundle cross-entry reference safety', () => {
  it('contains cyclic resources and skips malformed entries', () => {
    const resource: Record<string, unknown> = {
      resourceType: 'Patient',
      id: 'source',
      managingOrganization: {
        reference: 'Organization/missing',
      },
    };
    resource.loop = resource;

    const issues = validateBundleCrossEntryReferences({
      resourceType: 'Bundle',
      type: 'document',
      entry: [
        null,
        42,
        { fullUrl: 99, resource },
      ],
    }, 'document');

    expect(issues).toEqual([
      expect.objectContaining({
        code: 'bundle-cross-entry-reference-missing',
        path: 'Bundle.entry[2].resource.managingOrganization',
      }),
    ]);
  });

  it('extracts a shared reference at each concrete path without following cycles', () => {
    const shared = { reference: 'Patient/p1' };
    const resource: Record<string, unknown> = {
      subject: shared,
      performer: [shared],
    };
    resource.loop = resource;
    const hits: Array<{ reference: string; path: string }> = [];

    extractReferencesWithPaths(resource, '', hits);

    expect(hits).toEqual([
      { reference: 'Patient/p1', path: 'subject' },
      { reference: 'Patient/p1', path: 'performer[0]' },
    ]);
  });

  it('indexes only usable entry fields and preserves type/id match diagnostics', () => {
    const entries = [
      null,
      { fullUrl: 42, resource: { resourceType: 'Patient', id: 'p1' } },
      { resource: { resourceType: 'Patient', id: 'p1' } },
      { request: { url: 42 } },
    ];
    const indexes = buildReferenceIndexes(entries);
    const resolved = resolveReferenceInBundle(
      'Patient/p1',
      'Patient/p1',
      undefined,
      indexes,
    );

    expect(indexes.fullUrlIndex.size).toBe(0);
    expect(resolved).toMatchObject({
      resolvable: false,
      hasTypeIdMatch: true,
      multipleMatches: true,
      matchCount: 2,
    });
  });

  it('returns no issues for malformed bundle roots', () => {
    expect(validateBundleCrossEntryReferences(null, null)).toEqual([]);
    expect(validateBundleCrossEntryReferences({ entry: {} }, null)).toEqual([]);
  });
});

describe('closed bundle anchors', () => {
  const messageBundle = {
    resourceType: 'Bundle',
    type: 'message',
    entry: [
      {
        fullUrl: 'urn:uuid:118ee8fd-5e69-49b9-bc55-1826217ab907',
        resource: {
          resourceType: 'MessageHeader',
          sender: { reference: 'https://server.example.test/Organization/PRV-123' },
          focus: [{ reference: 'https://server.example.test/Claim/c1' }],
        },
      },
      {
        fullUrl: 'urn:uuid:f8bb1e7f-0ade-4230-b6f9-303784edad02',
        resource: {
          resourceType: 'Claim',
          id: 'f8bb1e7f-0ade-4230-b6f9-303784edad02',
          patient: { reference: 'https://server.example.test/Patient/1002003004' },
          insurer: { reference: 'urn:uuid:00000000-0000-0000-0000-000000000001' },
        },
      },
    ],
  };

  it('requires MessageHeader.focus in the bundle but lets other entries point at a server', () => {
    const issues = validateBundleCrossEntryReferences(messageBundle, 'message');
    const errors = issues.filter(issue => issue.severity === 'error');

    expect(errors.map(issue => issue.path)).toEqual(['Bundle.entry[0].resource.focus[0]']);
  });

  it('reports an unresolved urn outside the anchors as a warning', () => {
    const issues = validateBundleCrossEntryReferences(messageBundle, 'message');

    expect(issues).toContainEqual(expect.objectContaining({
      severity: 'warning',
      path: 'Bundle.entry[1].resource.insurer',
    }));
  });
});

describe('open bundle reference policy warnings', () => {
  it('warns when a relative reference matches an entry by type/id but source fullUrl is non-RESTful', () => {
    const collectionBundle = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [
        {
          fullUrl: 'urn:uuid:9ce2a97b-5cab-4986-814f-4734016e6084',
          resource: {
            resourceType: 'List',
            id: 'list-1',
            subject: { reference: 'Patient/example' },
            source: { reference: 'Practitioner/pract-1' },
          },
        },
        {
          fullUrl: 'http://hl7.org/fhir/test/Patient/example',
          resource: {
            resourceType: 'Patient',
            id: 'example',
            generalPractitioner: [{ reference: 'Practitioner/pract-1' }],
          },
        },
        {
          fullUrl: 'uin:uuid:cd7f9309-2530-4adf-9b94-e44548361e8a',
          resource: {
            resourceType: 'Patient',
            id: 'example1',
            generalPractitioner: [{ reference: 'Practitioner/pract-1' }],
          },
        },
        {
          fullUrl: 'urn:uuid:4e5aa5f2-dd58-47b0-83c8-6bea38669e67',
          resource: {
            resourceType: 'Practitioner',
            id: 'pract-1',
          },
        },
      ],
    };

    const issues = validateBundleCrossEntryReferences(collectionBundle, 'collection');
    const mismatches = issues.filter(i => i.code === 'bundle-cross-entry-fullurl-mismatch');

    expect(mismatches.map(i => [i.severity, i.path])).toEqual([
      ['warning', 'Bundle.entry[0].resource.subject'],
      ['warning', 'Bundle.entry[0].resource.source'],
      ['warning', 'Bundle.entry[1].resource.generalPractitioner[0]'],
      ['warning', 'Bundle.entry[2].resource.generalPractitioner[0]'],
    ]);
    expect(mismatches[0].message).toContain('is not a RESTful URL');
    expect(mismatches[3].message).toContain("('uin:uuid:cd7f9309-2530-4adf-9b94-e44548361e8a') is not a RESTful URL");
  });
});
