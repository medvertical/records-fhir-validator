import { describe, expect, it } from 'vitest';
import { isResolvedContainedReferenceIssue } from '../../core/multi-aspect-aspect-execution';
import type { FhirResource } from '../../core/profile-loader-utils';
import type { ElementDefinition, StructureDefinition } from '../../core/structure-definition-types';
import { dedupeIssues } from '../../core/validation-utils';
import { validateBundleCrossEntryReferences } from '../bundle-cross-entry-references';
import { extractReferencesWithPaths } from '../bundle-entry-rules';
import { buildReferenceIndexes, resolveReferenceInBundle, validateBundleReachability } from '../bundle-reachability';
import { validateBundleNarrativeLinks } from '../bundle-validator';
import { ConstraintValidator } from '../constraint-validator';
import { ContainedResourceValidator } from '../contained-resource-validator';
import { ReferenceTargetValidator } from '../reference-target-validator';
import { SDFHIRPathExecutor } from '../sd-fhirpath-executor';

describe("bundle-closed-reference-rules", () => {
  const missing = (bundle: Record<string, unknown>) => validateBundleCrossEntryReferences(bundle, String(bundle.type))
    .filter(issue => issue.code === 'bundle-cross-entry-reference-missing')
    .map(issue => [issue.severity, issue.path]);

  describe('document and message reference rules', () => {
    // smart-r4 Bundle/2442505: the questionnaire response's fullUrl is no
    // RESTful URL, so its relative references resolve to nothing.
    it('fails a relative reference whose own entry has no RESTful fullUrl, though an entry has that type and id', () => {
      expect(missing({
        resourceType: 'Bundle',
        type: 'message',
        entry: [
          { fullUrl: 'urn:uuid:b23679b3-4345-40bf-866f-99c73d76e631', resource: { resourceType: 'MessageHeader', focus: [{ reference: 'ServiceRequest/1' }] } },
          { fullUrl: 'ServiceRequest/1', resource: { resourceType: 'ServiceRequest', id: '1', subject: { reference: 'Patient/1' } } },
          { fullUrl: 'Patient/1', resource: { resourceType: 'Patient', id: '1' } },
          { fullUrl: 'consent-1', resource: { resourceType: 'QuestionnaireResponse', id: 'consent-1', basedOn: [{ reference: 'ServiceRequest/1' }] } },
        ],
      })).toEqual([
        ['error', 'Bundle.entry[0].resource.focus[0]'],
        ['error', 'Bundle.entry[3].resource.basedOn[0]'],
      ]);
    });

    it('fails a relative reference from a fullUrl that names another resource', () => {
      expect(missing({
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          { fullUrl: 'http://example.org/fhir/Composition/c', resource: { resourceType: 'Composition', id: 'c', subject: { reference: 'Patient/p' } } },
          { fullUrl: 'http://example.org/fhir/Patient/p', resource: { resourceType: 'Patient', id: 'p' } },
          { fullUrl: 'http://example.org/fhir/Observation/x', resource: { resourceType: 'Observation', id: 'o', subject: { reference: 'Patient/p' } } },
        ],
      })).toEqual([['error', 'Bundle.entry[2].resource.subject']]);
    });

    it('notes a reference outside the Composition to a resource the document does not hold', () => {
      expect(missing({
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          { fullUrl: 'urn:uuid:845824ba-6a35-4bb2-9d3f-4150ae900eef', resource: { resourceType: 'Composition', subject: { reference: 'Patient/c0be00a6' } } },
          { fullUrl: 'urn:uuid:c0be00a6-3478-4b72-962a-575a430c15c0', resource: { resourceType: 'Patient' } },
          { fullUrl: 'urn:uuid:bbad968f-174b-4521-b499-991a9fd6fd2d', resource: { resourceType: 'Encounter', subject: { reference: 'Patient/c0be00a6' } } },
        ],
      })).toEqual([
        ['error', 'Bundle.entry[0].resource.subject'],
        ['information', 'Bundle.entry[2].resource.subject'],
      ]);
    });

    it('resolves a relative reference through the RESTful fullUrl of its own entry', () => {
      expect(missing({
        resourceType: 'Bundle',
        type: 'message',
        entry: [
          { fullUrl: 'http://example.org/fhir/MessageHeader/m', resource: { resourceType: 'MessageHeader', id: 'm', focus: [{ reference: 'Task/t' }] } },
          { fullUrl: 'http://example.org/fhir/Task/t', resource: { resourceType: 'Task', id: 't', for: { reference: 'Patient/p' } } },
          { fullUrl: 'http://example.org/fhir/Patient/p', resource: { resourceType: 'Patient', id: 'p' } },
        ],
      })).toEqual([]);
    });

    it.each(['document', 'collection'])('fails a urn reference two %s entries answer', (type) => {
      const shared = 'urn:uuid:9f240000-5c20-0000-0000-98a32e37edcd';
      expect(missing({
        resourceType: 'Bundle',
        type,
        entry: [
          { fullUrl: 'urn:uuid:845824ba-6a35-4bb2-9d3f-4150ae900eef', resource: { resourceType: 'Composition', encounter: { reference: shared } } },
          { fullUrl: shared, resource: { resourceType: 'Encounter' } },
          { fullUrl: shared, resource: { resourceType: 'DocumentReference' } },
        ],
      })).toEqual([['error', 'Bundle.entry[0].resource.encounter']]);
    });

    it('emits 3 ambiguous type/id warnings surviving dedupe when multiple mismatched fullUrl entries exist in open bundle', () => {
      const warnings = validateBundleCrossEntryReferences({
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          {
            fullUrl: 'http://example.org/base-path/Composition/1',
            resource: { resourceType: 'Composition', id: '1', author: [{ reference: 'Patient/1' }] },
          },
          { fullUrl: 'http://example.org/different-path-A/Patient/1', resource: { resourceType: 'Patient', id: '1' } },
          { fullUrl: 'http://example.org/different-path-B/Patient/1', resource: { resourceType: 'Patient', id: '1' } },
        ],
      }, 'collection');
      expect(warnings).toHaveLength(3);
      expect(warnings.every(w => w.code === 'required' && w.severity === 'warning')).toBe(true);
      expect(warnings[0].message).toContain('http://example.org/base-path/Patient/1');
      expect(warnings[1].message).toContain('different-path-A/Patient/1');
      expect(warnings[2].message).toContain('different-path-B/Patient/1');
      expect(dedupeIssues(warnings)).toHaveLength(3);
    });
  });
});

describe("bundle-cross-entry-reference-safety", () => {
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
});

describe("bundle-narrative-links", () => {
  describe('Bundle narrativeLink validation', () => {
    it('reports missing and ambiguous cross-entry narrative fragments', () => {
      const compositionUrl = 'urn:uuid:composition';
      const bundle = {
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          {
            fullUrl: compositionUrl,
            resource: {
              resourceType: 'Composition',
              text: {
                status: 'generated',
                div: '<div xmlns="http://www.w3.org/1999/xhtml"><span id="duplicate">one</span></div>',
              },
              section: [{
                text: {
                  status: 'generated',
                  div: '<div xmlns="http://www.w3.org/1999/xhtml"><span id="duplicate">two</span></div>',
                },
              }],
            },
          },
          {
            fullUrl: 'urn:uuid:allergy-1',
            resource: {
              resourceType: 'AllergyIntolerance',
              extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/narrativeLink', valueUri: `${compositionUrl}#missing` }],
            },
          },
          {
            fullUrl: 'urn:uuid:allergy-2',
            resource: {
              resourceType: 'AllergyIntolerance',
              extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/narrativeLink', valueUrl: `${compositionUrl}#duplicate` }],
            },
          },
        ],
      };

      expect(validateBundleNarrativeLinks(bundle)).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'bundle-narrative-link-target-not-found', path: 'Bundle' }),
        expect.objectContaining({
          code: 'bundle-narrative-link-target-ambiguous',
          path: 'Bundle',
          details: expect.objectContaining({ matchCount: 2 }),
        }),
      ]));
    });

    it('accepts a narrative fragment that occurs exactly once', () => {
      const compositionUrl = 'urn:uuid:composition';
      const bundle = {
        resourceType: 'Bundle',
        entry: [
          {
            fullUrl: compositionUrl,
            resource: {
              resourceType: 'Composition',
              text: { div: '<div xmlns="http://www.w3.org/1999/xhtml"><span id="only">one</span></div>' },
            },
          },
          {
            fullUrl: 'urn:uuid:allergy',
            resource: {
              resourceType: 'AllergyIntolerance',
              extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/narrativeLink', valueUrl: `${compositionUrl}#only` }],
            },
          },
        ],
      };

      expect(validateBundleNarrativeLinks(bundle)).toEqual([]);
    });
  });
});

describe("bundle-owned-resource-constraint-context", () => {
  const profileUrl = 'https://example.test/StructureDefinition/invoice-bundle';
  // This constraint is authored on Bundle.entry.resource. %context is the Invoice;
  // %resource remains the Bundle that owns that element (HL7 bundle-invariant).
  const expression = "lineItem.sequence.first() = 1 and lineItem.sequence.last() = lineItem.sequence.count() and lineItem.sequence.isDistinct() and lineItem.sequence.all($this <= %context.lineItem.sequence.count()) and %resource.type = 'collection'";
  const elements: ElementDefinition[] = [
    { id: 'Bundle', path: 'Bundle' },
    {
      id: 'Bundle.entry.resource', path: 'Bundle.entry.resource', type: [{ code: 'Resource' }],
      constraint: [{ key: 'line-item-seq', severity: 'error', human: 'Number line items consecutively from one', expression }],
    },
  ];
  const profile: StructureDefinition = {
    resourceType: 'StructureDefinition', url: profileUrl, name: 'InvoiceBundle', status: 'active',
    type: 'Bundle', kind: 'resource', abstract: false, snapshot: { element: elements },
  };
  const engines = [
    {
      name: 'ConstraintValidator',
      validate: (resource: FhirResource, rootResource?: FhirResource) =>
        new ConstraintValidator().validate(resource, elements, profileUrl, rootResource ? { rootResource, focusResource: resource } : {}),
    },
    {
      name: 'SDFHIRPathExecutor',
      validate: (resource: FhirResource, rootResource?: FhirResource) => new SDFHIRPathExecutor().execute({
        resource, resourceType: resource.resourceType, structureDef: profile, fhirVersion: 'R4',
        ...(rootResource ? { rootResource, focusResource: resource } : {}),
      }),
    },
  ];

  for (const engine of engines) {
    describe(`${engine.name} embedded-resource %resource`, () => {
      it('uses the Invoice context and Bundle owner for a resource-element constraint', async () => {
        const resource = {
          resourceType: 'Bundle', type: 'collection',
          entry: [{ resource: { resourceType: 'Invoice', status: 'issued', lineItem: [{ sequence: 1 }] } }],
        };

        expect(await engine.validate(resource)).toEqual([]);
      });

      it('keeps the inner Bundle owner when a type-profile check supplies an outer root', async () => {
        const resource = {
          resourceType: 'Bundle', type: 'collection',
          entry: [{ resource: { resourceType: 'Invoice', lineItem: [{ sequence: 1 }] } }],
        };
        const outer = { resourceType: 'Bundle', type: 'collection', entry: [{ resource }] };

        expect(await engine.validate(resource, outer)).toEqual([]);
      });

      it.each([{ sequence: [2] }, { sequence: [1, 1] }, { sequence: [1, 3] }])('rejects broken sequencing $sequence even when another entry is valid', async ({ sequence }) => {
        const resource = {
          resourceType: 'Bundle', type: 'collection',
          entry: [
            { resource: { resourceType: 'Invoice', lineItem: [{ sequence: 1 }] } },
            { resource: { resourceType: 'Invoice', lineItem: sequence.map(sequence => ({ sequence })) } },
          ],
        };

        expect(await engine.validate(resource)).toEqual([expect.objectContaining({
          ruleId: 'line-item-seq', severity: 'error', path: 'Bundle.entry[1].resource',
        })]);
      });
    });
  }
});

describe("bundle-reachability", () => {
  describe('validateBundleReachability', () => {
    it('reports document entries that cannot be reached from the Composition', () => {
      const issues = validateBundleReachability({
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          {
            fullUrl: 'urn:uuid:composition',
            resource: {
              resourceType: 'Composition',
              id: 'composition',
              subject: { reference: 'urn:uuid:patient' },
            },
          },
          {
            fullUrl: 'urn:uuid:patient',
            resource: { resourceType: 'Patient', id: 'patient' },
          },
          {
            fullUrl: 'urn:uuid:observation',
            resource: { resourceType: 'Observation', id: 'observation' },
          },
        ],
      }, 'document');

      expect(issues).toEqual([
        expect.objectContaining({
          code: 'bundle-entry-not-reachable',
          path: 'Bundle.entry[2]',
          severity: 'error',
        }),
      ]);
    });

    it('treats an absolute Attachment.url as a link to an in-bundle Binary', () => {
      // eu.imaging document bundles reference their Binary only via
      // DiagnosticReport.presentedForm[0].url — the HL7 validator counts that
      // as a link, so must we.
      const issues = validateBundleReachability({
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          {
            fullUrl: 'http://example.com/fhir/Composition/comp',
            resource: {
              resourceType: 'Composition',
              id: 'comp',
              section: [{ entry: [{ reference: 'DiagnosticReport/report' }] }],
            },
          },
          {
            fullUrl: 'http://example.com/fhir/DiagnosticReport/report',
            resource: {
              resourceType: 'DiagnosticReport',
              id: 'report',
              presentedForm: [{ contentType: 'application/pdf', url: 'http://example.com/fhir/Binary/pdf' }],
            },
          },
          {
            fullUrl: 'http://example.com/fhir/Binary/pdf',
            resource: { resourceType: 'Binary', id: 'pdf', contentType: 'application/pdf' },
          },
        ],
      }, 'document');

      expect(issues).toEqual([]);
    });

    it('resolves a relative Attachment.url against the entry fullUrl base', () => {
      const issues = validateBundleReachability({
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          {
            fullUrl: 'http://example.com/fhir/Composition/comp',
            resource: {
              resourceType: 'Composition',
              id: 'comp',
              section: [{ entry: [{ reference: 'DiagnosticReport/report' }] }],
            },
          },
          {
            fullUrl: 'http://example.com/fhir/DiagnosticReport/report',
            resource: {
              resourceType: 'DiagnosticReport',
              id: 'report',
              presentedForm: [{ contentType: 'application/pdf', url: 'Binary/pdf' }],
            },
          },
          {
            fullUrl: 'http://example.com/fhir/Binary/pdf',
            resource: { resourceType: 'Binary', id: 'pdf', contentType: 'application/pdf' },
          },
        ],
      }, 'document');

      expect(issues).toEqual([]);
    });

    it('does not treat extension canonical urls as bundle links', () => {
      const issues = validateBundleReachability({
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          {
            fullUrl: 'http://example.com/fhir/Composition/comp',
            resource: {
              resourceType: 'Composition',
              id: 'comp',
              extension: [{ url: 'http://example.com/fhir/Binary/orphan', valueBoolean: true }],
            },
          },
          {
            fullUrl: 'http://example.com/fhir/Binary/orphan',
            resource: { resourceType: 'Binary', id: 'orphan', contentType: 'application/pdf' },
          },
        ],
      }, 'document');

      expect(issues).toEqual([
        expect.objectContaining({
          code: 'bundle-entry-not-reachable',
          path: 'Bundle.entry[1]',
        }),
      ]);
    });

    it('handles malformed entry values safely in strict-reference mode', () => {
      expect(() => validateBundleReachability({
        entry: [null, 42, { resource: 'invalid' }],
      }, 'message', true)).not.toThrow();
    });

    it('ignores non-object bundle inputs', () => {
      expect(validateBundleReachability(null, 'document')).toEqual([]);
    });

    describe('entries reached only by pointing back at the document', () => {
      const document = {
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          { fullUrl: 'urn:uuid:composition', resource: { resourceType: 'Composition', subject: { reference: 'urn:uuid:patient' } } },
          { fullUrl: 'urn:uuid:patient', resource: { resourceType: 'Patient' } },
          { fullUrl: 'urn:uuid:observation', resource: { resourceType: 'Observation', subject: { reference: 'urn:uuid:patient' }, performer: [{ reference: 'urn:uuid:practitioner' }] } },
          { fullUrl: 'urn:uuid:practitioner', resource: { resourceType: 'Practitioner' } },
          { fullUrl: 'urn:uuid:provenance', resource: { resourceType: 'Provenance', target: [{ reference: 'urn:uuid:composition' }] } },
        ],
      };

      it('warns in R4 for the entry that points back, not for what it links onwards or for Provenance', () => {
        const issues = validateBundleReachability(document, 'document', false, 'R4');

        expect(issues.map(issue => [issue.code, issue.path, issue.severity])).toEqual([
          ['bundle-entry-reverse-link', 'Bundle.entry[2]', 'warning'],
        ]);
        expect(issues[0].message).toContain('Only Provenance is approved to be used this way');
      });

      it('only notes it from R5 on, where the rule was relaxed', () => {
        const issues = validateBundleReachability(document, 'document', false, 'R5');

        expect(issues.map(issue => [issue.code, issue.severity])).toEqual([
          ['bundle-entry-reverse-link', 'information'],
        ]);
      });
    });

    it('marks an in-bundle document stylesheet Binary reachable from Bundle.link', () => {
      const issues = validateBundleReachability({
        resourceType: 'Bundle',
        type: 'document',
        link: [
          { relation: 'stylesheet', url: 'Binary/css' },
        ],
        entry: [
          {
            fullUrl: 'http://hl7.org/fhir/test/Composition/test-css-document',
            resource: { resourceType: 'Composition', id: 'test-document-good' },
          },
          {
            fullUrl: 'http://hl7.org/fhir/test/Binary/css',
            resource: { resourceType: 'Binary', id: 'css' },
          },
          {
            fullUrl: 'http://hl7.org/fhir/test/Binary/orphan',
            resource: { resourceType: 'Binary', id: 'orphan' },
          },
        ],
      }, 'document');

      expect(issues).toEqual([
        expect.objectContaining({
          code: 'bundle-entry-not-reachable',
          path: 'Bundle.entry[2]',
          severity: 'error',
        }),
      ]);
    });

    it('does not treat relative references from an id-less entry with RESTful fullUrl as reaching target entries', () => {
      const issues = validateBundleReachability({
        resourceType: 'Bundle',
        type: 'document',
        entry: [
          {
            fullUrl: 'http://zrbj.eu/x/Composition/666',
            resource: { resourceType: 'Composition', author: [{ reference: 'Organization/666' }] },
          },
          {
            fullUrl: 'http://zrbj.eu/x/Organization/666',
            resource: { resourceType: 'Organization', id: '666' },
          },
        ],
      }, 'document');

      expect(issues).toEqual([
        expect.objectContaining({
          code: 'bundle-entry-not-reachable',
          path: 'Bundle.entry[1]',
          severity: 'error',
        }),
      ]);
    });
  });
});

describe("contained-canonical-references", () => {
  describe('ContainedResourceValidator internal canonicals', () => {
    const validator = new ContainedResourceValidator();

    it('reports a #id canonical with no contained target, as the reference validator does', () => {
      const issues = validator.validate({
        resourceType: 'PlanDefinition',
        action: [{ definitionCanonical: '#activitydefinition-1' }],
        library: ['#logic'],
      });

      expect(issues.map(issue => issue.path).sort()).toEqual([
        'PlanDefinition.action[0].definitionCanonical',
        'PlanDefinition.library[0]',
      ]);
      expect(issues).toContainEqual(expect.objectContaining({
        code: 'contained-unresolved-canonical',
        severity: 'error',
        message: "The URL value '#logic' is invalid because there is no matching target",
      }));
    });

    it('accepts a #id canonical that names a contained resource and ignores other # strings', () => {
      const issues = validator.validate({
        resourceType: 'Questionnaire',
        contained: [{ resourceType: 'ValueSet', id: 'answers' }],
        description: '# Heading in markdown',
        item: [{ linkId: '1', type: 'choice', answerValueSet: '#answers' }],
      });

      expect(issues.filter(issue => issue.code === 'contained-unresolved-canonical')).toEqual([]);
    });

    it('lets a contained resource name its sibling, which only the container lists', () => {
      const questionnaire = { resourceType: 'Questionnaire', id: 'q', item: [{ linkId: '1', answerValueSet: '#answers' }] };
      const container = { resourceType: 'QuestionnaireResponse', contained: [questionnaire, { resourceType: 'ValueSet', id: 'answers' }] };
      const [embeddedIssue] = validator.validate(questionnaire);

      expect(embeddedIssue).toMatchObject({ code: 'contained-unresolved-canonical' });
      expect(isResolvedContainedReferenceIssue(embeddedIssue, container)).toBe(true);
      expect(isResolvedContainedReferenceIssue(embeddedIssue, { resourceType: 'QuestionnaireResponse', contained: [questionnaire] }))
        .toBe(false);
    });

    // sqlonfhir-r4 Bundle/ussg-fht: the Questionnaire of the first entry
    // contains the value set its items name.
    it('leaves a #id canonical inside a Bundle entry to that entry\'s own contained resources', () => {
      expect(validator.validate({
        resourceType: 'Bundle',
        type: 'transaction',
        entry: [{ resource: {
          resourceType: 'Questionnaire',
          contained: [{ resourceType: 'ValueSet', id: 'length' }],
          item: [{ linkId: '1', item: [{ linkId: '1.1', type: 'choice', answerValueSet: '#length' }] }],
        } }],
      })).toEqual([]);
    });
  });
});

describe("contained-resource-validator-safety", () => {
  describe('ContainedResourceValidator safety', () => {
    it('reports malformed contained entries without throwing', () => {
      const issues = new ContainedResourceValidator().validate({
        resourceType: Symbol('Patient'),
        contained: [null, 42, { id: Symbol('bad'), resourceType: [] }],
      });

      expect(issues.filter(issue => issue.code === 'contained-missing-id')).toHaveLength(3);
      expect(issues.filter(issue => issue.code === 'contained-missing-resourcetype')).toHaveLength(3);
      expect(issues[0].path).toBe('Unknown.contained[0].id');
    });

    it('contains cyclic object graphs and preserves unresolved reference paths', () => {
      const resource: Record<string, unknown> = {
        resourceType: 'Patient',
        contained: [{
          resourceType: 'Organization',
          id: 'org',
        }],
        managingOrganization: {
          reference: '#missing',
        },
      };
      resource.loop = resource;

      const issues = new ContainedResourceValidator().validate(resource);

      expect(issues.filter(issue => issue.code === 'contained-unresolved-reference'))
        .toEqual([
          expect.objectContaining({
            path: 'Patient.managingOrganization.reference',
            details: expect.objectContaining({
              reference: '#missing',
              availableIds: ['org'],
            }),
          }),
        ]);
    });

    it('fails closed when the bounded contained-resource traversal is exhausted', () => {
      const resource = {
        resourceType: 'Patient',
        contained: [{ resourceType: 'Organization', id: 'org' }],
        extension: Array.from({ length: 20_001 }, () => ({})),
      };

      expect(() => new ContainedResourceValidator().validate(resource)).toThrow(
        expect.objectContaining({ code: 'FHIR_TRAVERSAL_LIMIT' }),
      );
    });

    it('counts references between contained siblings for dom-3 usage', () => {
      const issues = new ContainedResourceValidator().validate({
        resourceType: 'Observation',
        subject: { reference: '#a' },
        contained: [
          {
            resourceType: 'Patient',
            id: 'a',
            managingOrganization: { reference: '#b' },
          },
          {
            resourceType: 'Organization',
            id: 'b',
          },
        ],
      });

      expect(issues.filter(issue => issue.code === 'contained-unreferenced')).toEqual([]);
      expect(issues.filter(issue => issue.code === 'contained-unresolved-reference')).toEqual([]);
    });

    it('treats a bare hash in a contained resource as a reference to its container', () => {
      const issues = new ContainedResourceValidator().validate({
        resourceType: 'Observation',
        contained: [{
          resourceType: 'Provenance',
          id: 'provenance',
          target: [{ reference: '#' }],
        }],
      });

      expect(issues.filter(issue => issue.code === 'contained-unreferenced')).toEqual([]);
      expect(issues.filter(issue => issue.code === 'contained-unresolved-reference')).toEqual([]);
    });

    it('counts fragment-valued uri primitives as contained-resource usage', () => {
      const issues = new ContainedResourceValidator().validate({
        resourceType: 'ValueSet',
        contained: [{ resourceType: 'CodeSystem', id: 'local-codes' }],
        compose: { include: [{ system: '#local-codes' }] },
      });

      expect(issues.filter(issue => issue.code === 'contained-unreferenced')).toEqual([]);
      expect(issues.filter(issue => issue.code === 'contained-unresolved-reference')).toEqual([]);
    });

    it('keeps the first resource for duplicate ids across resolution and metadata', () => {
      const first = { resourceType: 'Patient', id: 'duplicate', active: true };
      const second = { resourceType: 'Patient', id: 'duplicate', active: false };
      const resource = {
        resourceType: 'Observation',
        subject: { reference: '#duplicate' },
        contained: [first, second],
      };
      const validator = new ContainedResourceValidator();
      const metadata = validator.validateWithMetadata(resource);

      expect(validator.resolveReference(resource, '#duplicate')).toBe(first);
      expect(metadata.containedMap.get('duplicate')).toBe(first);
      expect(metadata.issues.filter(issue => issue.code === 'contained-duplicate-id'))
        .toEqual([
          expect.objectContaining({ path: 'Observation.contained[1].id' }),
        ]);
    });

    it('returns empty metadata and null resolution for malformed roots', () => {
      const validator = new ContainedResourceValidator();

      expect(validator.resolveReference(null, '#x')).toBeNull();
      expect(validator.resolveReference({ contained: [] }, 'Patient/x')).toBeNull();
      expect(validator.validateWithMetadata({ contained: {} })).toMatchObject({
        issues: [],
        referencedIds: new Set(),
        unreferencedIds: new Set(),
      });
    });

    it('counts narrative <img src="#id"/> links as contained-resource usage while ignoring comments', () => {
      const validator = new ContainedResourceValidator();
      const ok = validator.validate({
        resourceType: 'Composition',
        contained: [{ resourceType: 'Binary', id: 'imageResource' }],
        section: [{ text: { status: 'additional', div: '<div xmlns="http://www.w3.org/1999/xhtml"><img src="#imageResource"/></div>' } }],
      });
      expect(ok.filter(issue => issue.code === 'contained-unreferenced')).toEqual([]);

      const commentedOnly = validator.validate({
        resourceType: 'Composition',
        contained: [{ resourceType: 'Binary', id: 'imageResource' }],
        section: [{ text: { status: 'additional', div: '<div xmlns="http://www.w3.org/1999/xhtml"><!-- <img src="#imageResource"/> --></div>' } }],
      });
      expect(commentedOnly.filter(issue => issue.code === 'contained-unreferenced')).toHaveLength(1);
    });
  });
});

describe("reference-target-eps-regression", () => {
  describe('ReferenceTargetValidator EPS target profiles', () => {
    it('recognizes a delimiter-qualified lowercase patient profile before it is cached', () => {
      const validator = new ReferenceTargetValidator();
      const profile = {
        resourceType: 'StructureDefinition',
        url: 'http://hl7.eu/fhir/eps/StructureDefinition/composition-eu-eps',
        type: 'Composition',
        snapshot: {
          element: [{
            id: 'Composition.subject',
            path: 'Composition.subject',
            type: [{
              code: 'Reference',
              targetProfile: [
                'http://hl7.eu/fhir/eps/StructureDefinition/patient-eu-eps|1.0.0-ballot',
              ],
            }],
          }],
        },
      } as StructureDefinition;

      const issues = validator.validate(
        { resourceType: 'Composition', subject: { reference: 'urn:uuid:organization' } },
        profile,
        () => ({ resourceType: 'Organization', id: 'organization' }),
      );

      expect(issues).toContainEqual(expect.objectContaining({
        code: 'reference-target-type-invalid',
        path: 'Composition.subject',
        details: expect.objectContaining({
          actualTarget: 'Organization',
          allowedTargets: ['Patient'],
        }),
      }));
    });

    it('prefers resolved profile metadata over a token in an unusual profile id', () => {
      const validator = new ReferenceTargetValidator();
      validator.setProfileTypeResolver(
        canonical => canonical.endsWith('/patient-observation') ? 'Patient' : null,
      );
      const profile = {
        resourceType: 'StructureDefinition',
        url: 'http://example.test/StructureDefinition/composition',
        type: 'Composition',
        snapshot: {
          element: [{
            id: 'Composition.subject',
            path: 'Composition.subject',
            type: [{
              code: 'Reference',
              targetProfile: ['http://example.test/StructureDefinition/patient-observation'],
            }],
          }],
        },
      } as StructureDefinition;

      const issues = validator.validate(
        { resourceType: 'Composition', subject: { reference: 'Patient/example' } },
        profile,
      );

      expect(issues).toEqual([]);
    });

    it('does not infer a target type from an interior profile-id token', () => {
      const validator = new ReferenceTargetValidator();
      const profile = {
        resourceType: 'StructureDefinition',
        url: 'https://example.test/StructureDefinition/pathology-list',
        type: 'List',
        snapshot: {
          element: [{
            id: 'List.entry.item',
            path: 'List.entry.item',
            type: [{
              code: 'Reference',
              targetProfile: [
                'https://www.medizininformatik-initiative.de/fhir/ext/modul-patho/StructureDefinition/mii-pr-patho-problem-list-item',
              ],
            }],
          }],
        },
      } as StructureDefinition;

      const issues = validator.validate(
        {
          resourceType: 'List',
          entry: [{ item: { reference: 'Condition/example' } }],
        },
        profile,
      );

      expect(issues).toEqual([]);
    });
  });
});
