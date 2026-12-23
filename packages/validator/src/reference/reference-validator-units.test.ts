import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StructureDefinition } from '../core/structure-definition-types';
import { extractBundleEntries, extractReferencesFromBundle, extractReferencesFromResource, findReferencesInResource } from './bundle-reference-finder';
import { BundleReferenceResolver } from './bundle-reference-resolver';
import { CanonicalReferenceValidator } from './canonical-reference-validator';
import { CircularReferenceDetector } from './circular-reference-detector';
import { ContainedReferenceResolver } from './contained-reference-resolver';
import { extractReferences, normalizeReferenceValidationArgs, validateContainedReferenceIssues } from './reference-contained-validation';
import { findNodeByReference, type ReferenceNode } from './reference-graph-builder';
import { collectSliceDiscriminatorReferences, createReferenceResourceFetcher, fetchReferenceWithinDeadline, prefetchSliceReferenceTargets, ReferenceFetchTimeoutError, sliceReferencePrefetchLimits } from './reference-resource-fetcher';
import { getFieldValue, VersionSpecificReferenceValidator } from './reference-type-constraint-validator';
import { classifyReferenceRequestFailure } from './reference-type-extractor';
import { ReferenceValidator } from './reference-validator-refactored';
import { SlicingValidator } from '../validators/slicing-validator';

describe("bundle-reference-boundary", () => {
  describe('Bundle reference boundaries', () => {
    it('normalizes malformed entries without losing their positions', () => {
      const entries = extractBundleEntries({
        resourceType: 'Bundle',
        entry: [null, 'invalid', { fullUrl: 7 }, { resource: { resourceType: 'Patient', id: 'p1' } }],
      });

      expect(entries).toHaveLength(4);
      expect(entries.slice(0, 3)).toEqual([{}, {}, {}]);
      expect(entries[3]?.resource).toMatchObject({ resourceType: 'Patient', id: 'p1' });
    });

    it('walks cyclic resources without recursion failure', () => {
      const resource: Record<string, unknown> = {
        subject: { reference: 'Patient/p1' },
      };
      resource.self = resource;

      expect(findReferencesInResource(resource)).toEqual([
        { reference: 'Patient/p1', fieldPath: 'subject.reference' },
      ]);
    });

    it('fails closed instead of silently dropping references beyond the traversal bound', () => {
      const resource = {
        extension: Array.from({ length: 20_001 }, () => ({})),
        subject: { reference: 'Patient/after-boundary' },
      };

      expect(() => findReferencesInResource(resource)).toThrow(
        expect.objectContaining({ code: 'FHIR_TRAVERSAL_LIMIT' }),
      );
    });

    it('does not resolve an entry that has a matching fullUrl but no resource', () => {
      const bundle = {
        resourceType: 'Bundle',
        entry: [{ fullUrl: 'Patient/p1' }],
      };

      expect(new BundleReferenceResolver().resolveBundleReference('Patient/p1', bundle))
        .toMatchObject({ resolved: false });
    });

    it('handles malformed resource metadata during fullUrl validation', () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [{
          fullUrl: 'https://example.org/fhir/Patient/p1',
          resource: { resourceType: 'Patient', id: 'p1', meta: 'invalid' },
        }, null],
      };

      expect(new BundleReferenceResolver().validateBundleReferences(bundle))
        .toMatchObject({ totalEntries: 2 });
    });
  });
});

describe("canonical-reference-validator-boundary", () => {
  const CANONICAL = 'https://example.org/fhir/StructureDefinition/example';

  describe('CanonicalReferenceValidator boundaries', () => {
    it('rejects malformed canonical versions and URL credentials', () => {
      const validator = new CanonicalReferenceValidator();

      expect(validator.parseCanonicalUrl(`${CANONICAL}|1|2`).isValidFormat).toBe(false);
      expect(validator.parseCanonicalUrl(`${CANONICAL}|`).isValidFormat).toBe(false);
      expect(validator.parseCanonicalUrl('https://user:secret@example.org/fhir/ValueSet/x').isValidFormat)
        .toBe(false);
    });

    it('treats all non-star pattern characters literally', () => {
      const validator = new CanonicalReferenceValidator();

      expect(validator.matchesPattern(CANONICAL, 'https://example.org/*/example')).toBe(true);
      expect(validator.matchesPattern(CANONICAL, 'https://exampleXorg/*/example')).toBe(false);
      expect(validator.matchesPattern(CANONICAL, 'https://example.org/[fhir]/*')).toBe(false);
    });

    it('does not inspect fields on a non-object fetch response', async () => {
      const result = await new CanonicalReferenceValidator().resolveCanonical(
        CANONICAL,
        async () => 'opaque-result',
      );

      expect(result).toEqual({
        found: true,
        resource: 'opaque-result',
        source: 'remote',
      });
    });

    it('only compares string canonical metadata', async () => {
      const validator = new CanonicalReferenceValidator();

      const malformedMetadata = await validator.resolveCanonical(
        `${CANONICAL}|1`,
        async () => ({ url: 7, version: { value: '2' } }),
      );
      expect(malformedMetadata).toMatchObject({ found: true });
      expect(malformedMetadata).not.toHaveProperty('errorMessage');

      await expect(validator.resolveCanonical(
        CANONICAL,
        async () => ({ url: 'https://example.org/other' }),
      )).resolves.toMatchObject({
        found: true,
        errorMessage: expect.stringContaining('Canonical URL mismatch'),
      });
    });

    it('does not expose canonical fetch exception text', async () => {
      const result = await new CanonicalReferenceValidator().resolveCanonical(
        CANONICAL,
        async () => {
          throw new Error('https://user:secret@internal.example/private');
        },
      );

      expect(result).toMatchObject({
        found: false,
        errorMessage: 'Reference target request failed',
      });
      expect(JSON.stringify(result)).not.toContain('secret');
    });

    it('skips malformed bundle entries and still validates nested resources', () => {
      const result = new CanonicalReferenceValidator().validateBundleCanonicals({
        entry: [
          null,
          'invalid',
          { resource: { profile: CANONICAL } },
        ],
      });

      expect(result.results).toHaveLength(1);
    });
  });

  describe('getFieldValue', () => {
    it('stops safely at scalar and array boundaries', () => {
      expect(getFieldValue({ subject: 'Patient/1' }, 'subject.reference')).toBeUndefined();
      expect(getFieldValue({ subject: [{ reference: 'Patient/1' }] }, 'subject.reference')).toBeUndefined();
      expect(getFieldValue({ subject: { reference: 'Patient/1' } }, 'subject.reference'))
        .toBe('Patient/1');
    });
  });
});

describe("circular-reference-detector", () => {
  describe('CircularReferenceDetector boundaries', () => {
    it('detects a Bundle cycle and reports the reference count', () => {
      const result = new CircularReferenceDetector().detectCircularReferences({
        resourceType: 'Bundle',
        entry: [
          {
            fullUrl: 'Patient/1',
            resource: {
              resourceType: 'Patient',
              id: '1',
              link: [{ other: { reference: 'Patient/2' } }],
            },
          },
          {
            fullUrl: 'Patient/2',
            resource: {
              resourceType: 'Patient',
              id: '2',
              link: [{ other: { reference: 'Patient/1' } }],
            },
          },
        ],
      });

      expect(result.hasCircularReference).toBe(true);
      expect(result.totalReferences).toBe(2);
    });

    it('does not match resource IDs by substring', () => {
      const node: ReferenceNode = {
        id: 'https://example.org/fhir/Patient/12',
        resourceType: 'Patient',
        references: [],
        depth: 0,
      };
      const nodes = new Map([[node.id, node]]);

      expect(findNodeByReference('Patient/1', nodes)).toBeNull();
      expect(findNodeByReference('Patient/12', nodes)).toBe(node.id);
    });

    it('clamps invalid depth limits', () => {
      const detector = new CircularReferenceDetector(Number.POSITIVE_INFINITY);
      expect(detector.getMaxDepthLimit()).toBe(10);

      detector.setMaxDepthLimit(-5);
      expect(detector.getMaxDepthLimit()).toBe(1);

      detector.setMaxDepthLimit(500);
      expect(detector.getMaxDepthLimit()).toBe(100);
    });

    it('handles malformed and cyclic objects', () => {
      const resource: Record<string, unknown> = {
        resourceType: 'Patient',
        contained: [null, 'invalid'],
      };
      resource.self = resource;

      expect(new CircularReferenceDetector().detectCircularReferences(resource))
        .toMatchObject({ hasCircularReference: false, totalReferences: 0 });
    });
  });
});

describe("contained-reference-boundary", () => {
  describe('ContainedReferenceResolver boundaries', () => {
    it('keeps only contained resources with string identity fields', () => {
      const resources = new ContainedReferenceResolver().extractContainedResources({
        contained: [
          null,
          'invalid',
          { id: 7, resourceType: 'Patient' },
          { id: 'p1', resourceType: 'Patient' },
        ],
      });

      expect(resources).toEqual([{
        id: 'p1',
        resourceType: 'Patient',
        resource: { id: 'p1', resourceType: 'Patient' },
      }]);
    });

    it('finds contained references in cyclic resources without overflowing', () => {
      const resource: Record<string, unknown> = {
        subject: { reference: '#p1' },
        contained: [{ resourceType: 'Patient', id: 'p1' }],
      };
      resource.self = resource;

      expect(new ContainedReferenceResolver().findContainedReferences(resource))
        .toEqual(['#p1']);
    });

    it('reports unresolved references while ignoring malformed contained entries', () => {
      const issues = validateContainedReferenceIssues({
        resourceType: 'Observation',
        contained: [null, { id: 9 }],
        subject: { reference: '#missing' },
      });

      expect(issues.map(issue => issue.code)).toEqual([
        'reference-contained-unresolved',
        'reference-ref1-invariant',
      ]);
    });
  });
});

describe("reference-extraction-boundary", () => {
  describe('reference extraction boundaries', () => {
    it('handles cycles and includes references inside contained resources', () => {
      const resource: Record<string, unknown> = {
        subject: { reference: 'Patient/p1' },
        contained: [{
          resourceType: 'Practitioner',
          id: 'pr1',
          organization: { reference: 'Organization/o1' },
        }],
      };
      resource.self = resource;

      expect(extractReferencesFromResource(resource)).toEqual([
        'Patient/p1',
        'Organization/o1',
      ]);
    });

    it('does not treat FHIR Expression.reference as a resource reference', () => {
      expect(extractReferencesFromResource({
        expression: {
          language: 'text/cql',
          reference: 'Library/example|1',
        },
      })).toEqual([]);
    });

    it('normalizes malformed Bundle entries before extraction', () => {
      expect(extractReferencesFromBundle({
        resourceType: 'Bundle',
        entry: [
          null,
          { resource: { subject: { reference: 'Patient/p1' } } },
        ],
      })).toEqual(['Patient/p1']);
    });

    it('preserves the reference object path expected by format consumers', () => {
      expect(extractReferences({
        subject: { reference: 'Patient/p1' },
      }, 'Observation')).toEqual([{
        path: 'Observation.subject',
        reference: 'Patient/p1',
      }]);
    });
  });
});

describe("reference-request-failure", () => {
  describe('reference request failure classification', () => {
    it.each([
      ['ETIMEDOUT', 'Reference target request timed out'],
      ['ENOTFOUND', 'Reference target could not be resolved'],
      ['ECONNREFUSED', 'Reference target refused the connection'],
    ])('classifies %s without using exception text', (code, message) => {
      const failure = classifyReferenceRequestFailure(Object.assign(
        new Error('https://user:secret@internal.example/private'),
        { code },
      ));

      expect(failure).toEqual({
        message,
        metadata: { errorType: 'error', errorCode: code },
      });
      expect(JSON.stringify(failure)).not.toContain('secret');
    });

    it('drops unbounded custom error codes', () => {
      expect(classifyReferenceRequestFailure({
        code: 'secret-url:https://internal.example',
      })).toEqual({
        message: 'Reference target request failed',
        metadata: { errorType: 'non-error' },
      });
    });

    it('extracts bounded HTTP status without leaking exception text', () => {
      const failure = classifyReferenceRequestFailure(Object.assign(
        new Error('Request failed for https://secret.example/Patient/123'),
        { code: 'ERR_BAD_REQUEST', response: { status: 404 } },
      ));
      expect(failure).toEqual({
        message: 'Reference target request failed',
        metadata: { errorType: 'error', errorCode: 'ERR_BAD_REQUEST', status: 404 },
      });
    });
  });
});

describe("reference-resource-fetcher", () => {
  afterEach(() => vi.useRealTimers());

  describe('session reference reads', () => {
    it('shares in-flight reads and reuses successful reads only within the session', async () => {
      const patient = { resourceType: 'Patient', id: 'synthetic' };
      const client = { getResource: vi.fn(async () => patient) };
      const firstSession = createReferenceResourceFetcher(client)!;
      expect(await Promise.all([firstSession('Patient/synthetic'), firstSession('Patient/synthetic')]))
        .toEqual([patient, patient]);
      expect(await firstSession('Patient/synthetic')).toBe(patient);
      expect(client.getResource).toHaveBeenCalledTimes(1);
      await createReferenceResourceFetcher(client)!('Patient/synthetic');
      expect(client.getResource).toHaveBeenCalledTimes(2);
    });

    it('keeps another consumer alive when one deadline expires', async () => {
      vi.useFakeTimers();
      let signal: AbortSignal | undefined;
      const getResource = vi.fn(async (_type, _id, options) => {
        signal = options.signal;
        await new Promise(resolve => setTimeout(resolve, 50));
        return { resourceType: 'Patient', id: 'synthetic' };
      });
      const fetcher = createReferenceResourceFetcher({ getResource })!;
      const start = Date.now();
      const impatient = fetchReferenceWithinDeadline(fetcher, 'Patient/synthetic', start, 10);
      const patient = fetchReferenceWithinDeadline(fetcher, 'Patient/synthetic', start, 100);
      const timeout = expect(impatient).rejects.toBeInstanceOf(ReferenceFetchTimeoutError);
      await vi.advanceTimersByTimeAsync(10);
      await timeout;
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(40);
      await expect(patient).resolves.toMatchObject({ resourceType: 'Patient' });
      expect(getResource).toHaveBeenCalledTimes(1);
    });

    it('aborts the source read when all consumers expire and permits a later retry', async () => {
      vi.useFakeTimers();
      const signals: AbortSignal[] = [];
      const getResource = vi.fn((_type, _id, options) => new Promise((_resolve, reject) => {
        signals.push(options.signal);
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      }));
      const fetcher = createReferenceResourceFetcher({ getResource })!;
      for (let attempt = 0; attempt < 2; attempt++) {
        const pending = fetchReferenceWithinDeadline(fetcher, 'Patient/synthetic', Date.now(), 10);
        const timeout = expect(pending).rejects.toBeInstanceOf(ReferenceFetchTimeoutError);
        await vi.advanceTimersByTimeAsync(10);
        await timeout;
        expect(signals[attempt].aborted).toBe(true);
      }
      expect(getResource).toHaveBeenCalledTimes(2);
    });

    it('never caches a late response from an aborted read', async () => {
      vi.useFakeTimers();
      const getResource = vi.fn(async () => {
        await new Promise(resolve => setTimeout(resolve, 30));
        return { resourceType: 'Patient', id: 'synthetic' };
      });
      const fetcher = createReferenceResourceFetcher({ getResource })!;
      const timedOut = fetchReferenceWithinDeadline(fetcher, 'Patient/synthetic', Date.now(), 10);
      const timeout = expect(timedOut).rejects.toBeInstanceOf(ReferenceFetchTimeoutError);
      await vi.advanceTimersByTimeAsync(30);
      await timeout;
      const retry = fetcher('Patient/synthetic');
      await vi.advanceTimersByTimeAsync(30);
      await retry;
      expect(getResource).toHaveBeenCalledTimes(2);
    });

    it('does not retain failed or missing reads as successful reference evidence', async () => {
      const getResource = vi.fn().mockRejectedValueOnce(new Error('temporary')).mockResolvedValueOnce(null)
        .mockResolvedValue({ resourceType: 'Patient', id: 'synthetic' });
      const fetcher = createReferenceResourceFetcher({ getResource })!;
      await expect(fetcher('Patient/synthetic')).rejects.toThrow('temporary');
      expect(await fetcher('Patient/synthetic')).toBeNull();
      expect(await fetcher('Patient/synthetic')).toMatchObject({ resourceType: 'Patient' });
      expect(getResource).toHaveBeenCalledTimes(3);
    });

    it('negatively caches terminal HTTP 404/410 responses within the session without caching transient 500s', async () => {
      const notFoundError = Object.assign(new Error('Not Found'), { response: { status: 404 } });
      const serverError = Object.assign(new Error('Server Error'), { response: { status: 500 } });
      const getResource = vi.fn()
        .mockRejectedValueOnce(notFoundError)
        .mockRejectedValueOnce(serverError)
        .mockResolvedValueOnce({ resourceType: 'Organization', id: 'recovered' });
      const fetcher = createReferenceResourceFetcher({ getResource })!;

      expect(await fetcher('Organization/missing')).toBeNull();
      expect(await fetcher('Organization/missing')).toBeNull();
      expect(getResource).toHaveBeenCalledTimes(1);

      await expect(fetcher('Organization/recovered')).rejects.toThrow('Server Error');
      expect(await fetcher('Organization/recovered')).toMatchObject({ id: 'recovered' });
      expect(getResource).toHaveBeenCalledTimes(3);
    });

    it('bounds retained payloads and reloads evicted references', async () => {
      const getResource = vi.fn(async (_type: string, id: string) => ({ resourceType: 'Patient', id }));
      const fetcher = createReferenceResourceFetcher({ getResource })!;
      for (let index = 0; index <= 5_000; index++) await fetcher(`Patient/synthetic-${index}`);
      await fetcher('Patient/synthetic-5000');
      expect(getResource).toHaveBeenCalledTimes(5_001);
      await fetcher('Patient/synthetic-0');
      expect(getResource).toHaveBeenCalledTimes(5_002);
    });

    it('does not start an already-expired read and cleans timers after synchronous failure', async () => {
      vi.useFakeTimers();
      const fetcher = vi.fn(() => { throw new Error('sync failure'); });
      await expect(fetchReferenceWithinDeadline(fetcher, 'Patient/synthetic', Date.now() - 20, 10))
        .rejects.toBeInstanceOf(ReferenceFetchTimeoutError);
      expect(fetcher).not.toHaveBeenCalled();
      await expect(fetchReferenceWithinDeadline(fetcher, 'Patient/synthetic', Date.now(), 10))
        .rejects.toThrow('sync failure');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('refuses versioned _history references unless the client supports getResourceVersion', async () => {
      const getResource = vi.fn(async () => ({ resourceType: 'Patient', id: '123' }));
      const unversionedFetcher = createReferenceResourceFetcher({ getResource })!;
      expect(await unversionedFetcher('Patient/123/_history/1')).toBeNull();
      expect(getResource).not.toHaveBeenCalled();

      const getResourceVersion = vi.fn(async (_t: string, _id: string, version: string) => ({
        resourceType: 'Patient',
        id: '123',
        meta: { versionId: version },
      }));
      const versionedFetcher = createReferenceResourceFetcher({ getResource, getResourceVersion })!;
      expect(await versionedFetcher('Patient/123/_history/1')).toMatchObject({ meta: { versionId: '1' } });
      expect(await versionedFetcher('Patient/123/_history/1')).toMatchObject({ meta: { versionId: '1' } });
      expect(await versionedFetcher('Patient/123/_history/2')).toMatchObject({ meta: { versionId: '2' } });
      expect(getResourceVersion).toHaveBeenCalledTimes(2);
      expect(getResource).not.toHaveBeenCalled();
    });

    it('refuses external absolute and canonical URLs and normalizes same-server URLs to type/id', async () => {
      const patient = { resourceType: 'Patient', id: '123' };
      const getResource = vi.fn(async () => patient);

      const noBaseFetcher = createReferenceResourceFetcher({ getResource })!;
      expect(await noBaseFetcher('https://other-hospital.org/fhir/Patient/123')).toBeNull();
      expect(await noBaseFetcher('http://hl7.org/fhir/StructureDefinition/Patient|4.0.1')).toBeNull();
      expect(getResource).not.toHaveBeenCalled();

      const scopedFetcher = createReferenceResourceFetcher({
        getBaseUrl: () => 'https://my-hospital.org/baseR4/',
        getResource,
      })!;
      expect(await scopedFetcher('https://other-hospital.org/baseR4/Patient/123')).toBeNull();
      expect(await scopedFetcher('https://my-hospital.org/otherR4/Patient/123')).toBeNull();
      expect(await scopedFetcher('https://my-hospital.org/baseR4/Patient/123')).toBe(patient);
      expect(await scopedFetcher('Patient/123')).toBe(patient);
      expect(getResource).toHaveBeenCalledTimes(1);
    });

    it('evicts entries when the session byte budget is exceeded', async () => {
      const bigPayload = 'x'.repeat(2 * 1024 * 1024);
      const getResource = vi.fn(async (_type: string, id: string) => ({
        resourceType: 'DocumentReference',
        id,
        description: bigPayload,
      }));
      const fetcher = createReferenceResourceFetcher({ getResource })!;
      for (let i = 0; i < 18; i++) {
        await fetcher(`DocumentReference/doc-${i}`);
      }
      expect(getResource).toHaveBeenCalledTimes(18);
      // doc-0 should have been evicted once cumulative bytes exceeded 32 MiB
      await fetcher('DocumentReference/doc-0');
      expect(getResource).toHaveBeenCalledTimes(19);
    });
  });
});

describe("reference-sensitive-logging-boundary", () => {
  const paths = [
    'packages/validator/src/reference/batched-reference-checker.ts',
    'packages/validator/src/reference/reference-circuit-breaker.ts',
    'packages/validator/src/reference/circular-reference-detector.ts',
    'packages/validator/src/reference/recursive-reference-validator.ts',
    'packages/validator/src/reference/reference-validation-runtime.ts',
    'packages/validator/src/reference/reference-validator-refactored.ts',
  ];

  describe('reference validation sensitive logging boundary', () => {
    it.each(paths)('%s does not emit reference identities or raw errors', (path) => {
      const source = readFileSync(path, 'utf8');
      for (const call of collectLoggerCalls(path, source)) {
        const text = call.getText(call.getSourceFile());
        expect(text).not.toMatch(
          /\$\{(?:reference|refIdentifier|nodeId|host|canonical|resourceId)\b/,
        );
        expect(text).not.toMatch(
          /,\s*(?:error|err|reference|refIdentifier|nodeId|host|canonical|resourceId)\s*[},)]/,
        );
      }
    });
  });

  function collectLoggerCalls(path: string, source: string): ts.CallExpression[] {
    const sourceFile = ts.createSourceFile(
      path,
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const calls: ts.CallExpression[] = [];
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node)
        && ts.isPropertyAccessExpression(node.expression)
        && ts.isIdentifier(node.expression.expression)
        && node.expression.expression.text === 'logger'
        && ['debug', 'info', 'warn', 'error'].includes(node.expression.name.text)
      ) {
        calls.push(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return calls;
  }
});

describe("reference-validator-boundary", () => {
  describe('reference validation argument boundaries', () => {
    it('accepts only supported FHIR version strings', () => {
      expect(normalizeReferenceValidationArgs('R5')).toMatchObject({ fhirVersion: 'R5' });
      expect(normalizeReferenceValidationArgs('R7')).toMatchObject({ fhirVersion: 'R4' });
    });

    it('validates non-object input without reading identity fields', async () => {
      const issues = await new ReferenceValidator().validateInternal(42, 'Unknown', 'R4');

      expect(issues).toEqual([]);
    });
  });
});

describe("slice-reference-prefetch", () => {
  const PRIMAERTUMOR = 'https://example.org/StructureDefinition/diagnose-primaertumor';

  function medicationRequestProfile(discriminatorPath: string): StructureDefinition {
    return {
      resourceType: 'StructureDefinition',
      url: 'https://example.org/StructureDefinition/therapieempfehlung',
      name: 'Therapieempfehlung',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'MedicationRequest',
      snapshot: {
        element: [
          { path: 'MedicationRequest' },
          {
            path: 'MedicationRequest.reasonReference',
            min: 1,
            slicing: { discriminator: [{ type: 'profile', path: discriminatorPath }], rules: 'open' },
            type: [{ code: 'Reference', targetProfile: [PRIMAERTUMOR] }],
          },
          {
            path: 'MedicationRequest.reasonReference',
            sliceName: 'Primaertumor',
            min: 1,
            max: '1',
            type: [{ code: 'Reference', targetProfile: [PRIMAERTUMOR] }],
          },
          { path: 'MedicationRequest.subject', type: [{ code: 'Reference' }] },
        ],
      },
    };
  }

  const RESOURCE = {
    resourceType: 'MedicationRequest',
    reasonReference: [{ reference: 'Condition/primaertumor-example' }],
    subject: { reference: 'Patient/kim' },
  };

  const LIMITS = { maxReferences: 10, timeoutMs: 5_000, allowAbsolute: false };

  describe('collectSliceDiscriminatorReferences', () => {
    it('collects references only from target-dependent sliced elements', () => {
      expect(collectSliceDiscriminatorReferences(RESOURCE, medicationRequestProfile('$this.resolve()')))
        .toEqual(['Condition/primaertumor-example']);
    });

    it('ignores slicing whose discriminators never depend on the target', () => {
      const profile = medicationRequestProfile('$this.resolve()');
      profile.snapshot!.element[1].slicing = {
        discriminator: [{ type: 'value', path: 'reference' }],
        rules: 'open',
      };
      expect(collectSliceDiscriminatorReferences(RESOURCE, profile)).toEqual([]);
    });

    it('returns nothing when the profile carries no snapshot or differential', () => {
      const profile = medicationRequestProfile('$this.resolve()');
      delete profile.snapshot;
      expect(collectSliceDiscriminatorReferences(RESOURCE, profile)).toEqual([]);
    });
  });

  describe('prefetchSliceReferenceTargets', () => {
    const profile = medicationRequestProfile('$this.resolve()');

    it('resolves the fetched target for the slicing matcher', async () => {
      const target = { resourceType: 'Condition', id: 'primaertumor-example', meta: { profile: [PRIMAERTUMOR] } };
      const fetcher = vi.fn().mockResolvedValue(target);

      const resolver = await prefetchSliceReferenceTargets({
        resource: RESOURCE, structureDef: profile, fetcher, limits: LIMITS,
      });

      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(resolver?.('Condition/primaertumor-example')).toBe(target);
    });

    it('leaves the slice unverifiable when the target cannot be fetched', async () => {
      const fetcher = vi.fn().mockRejectedValue(new Error('404'));

      const resolver = await prefetchSliceReferenceTargets({
        resource: RESOURCE, structureDef: profile, fetcher, limits: LIMITS,
      });

      expect(resolver).toBeNull();
    });

    it('never fetches a reference the bundle already answers', async () => {
      const fetcher = vi.fn().mockResolvedValue({ resourceType: 'Condition' });

      const resolver = await prefetchSliceReferenceTargets({
        resource: RESOURCE,
        structureDef: profile,
        fetcher,
        limits: LIMITS,
        alreadyResolved: () => ({ resourceType: 'Condition', id: 'bundled' }),
      });

      expect(fetcher).not.toHaveBeenCalled();
      expect(resolver).toBeNull();
    });

    it('skips contained and absolute references unless external access is allowed', async () => {
      const fetcher = vi.fn().mockResolvedValue({ resourceType: 'Condition' });
      const resource = {
        resourceType: 'MedicationRequest',
        reasonReference: [
          { reference: '#local' },
          { reference: 'https://other.example.org/fhir/Condition/remote' },
        ],
      };

      expect(await prefetchSliceReferenceTargets({
        resource, structureDef: profile, fetcher, limits: LIMITS,
      })).toBeNull();
      expect(fetcher).not.toHaveBeenCalled();

      await prefetchSliceReferenceTargets({
        resource, structureDef: profile, fetcher, limits: { ...LIMITS, allowAbsolute: true },
      });
      expect(fetcher).toHaveBeenCalledWith(
        'https://other.example.org/fhir/Condition/remote',
        expect.anything(),
      );
    });

    it('caps the number of fetched references', async () => {
      const fetcher = vi.fn().mockResolvedValue({ resourceType: 'Condition' });
      const resource = {
        resourceType: 'MedicationRequest',
        reasonReference: Array.from({ length: 8 }, (_, index) => ({ reference: `Condition/c${index}` })),
      };

      await prefetchSliceReferenceTargets({
        resource, structureDef: profile, fetcher, limits: { ...LIMITS, maxReferences: 3 },
      });

      expect(fetcher).toHaveBeenCalledTimes(3);
    });
  });

  describe('sliceReferencePrefetchLimits', () => {
    it('stays off without recursive reference settings', () => {
      expect(sliceReferencePrefetchLimits(undefined)).toBeNull();
    });

    it('treats enabled recursive reference validation alone as no consent to fetch', () => {
      expect(sliceReferencePrefetchLimits({ enabled: true })).toBeNull();
    });

    it('stays off when recursive reference validation is disabled outright', () => {
      expect(sliceReferencePrefetchLimits({ enabled: false, validateTargetProfiles: true })).toBeNull();
    });

    it('clamps the configured bounds', () => {
      expect(sliceReferencePrefetchLimits({
        enabled: true,
        validateTargetProfiles: true,
        maxReferencesPerResource: 500,
        timeoutMs: 10_000_000,
        validateExternal: true,
      })).toEqual({ maxReferences: 20, timeoutMs: 60_000, allowAbsolute: true });
    });

    it('keeps absolute references out unless external validation is on', () => {
      expect(sliceReferencePrefetchLimits({ enabled: true, validateTargetProfiles: true })?.allowAbsolute)
        .toBe(false);
    });
  });

  describe('prefetched targets drive slice cardinality', () => {
    const profile = medicationRequestProfile('$this.resolve()');

    async function validateWithPrefetch(target: unknown) {
      const validator = new SlicingValidator();
      const resolver = await prefetchSliceReferenceTargets({
        resource: RESOURCE,
        structureDef: profile,
        fetcher: vi.fn().mockResolvedValue(target),
        limits: LIMITS,
      });
      return validator.validateSlicing(
        RESOURCE.reasonReference,
        'MedicationRequest.reasonReference',
        profile,
        resolver,
      );
    }

    it('reports the missing slice once the fetched target lacks the required profile', async () => {
      const issues = await validateWithPrefetch({
        resourceType: 'Condition',
        id: 'primaertumor-example',
        meta: { profile: ['https://example.org/StructureDefinition/some-other-condition'] },
      });

      expect(issues.filter(issue => issue.code === 'profile-slice-min-cardinality')).not.toHaveLength(0);
    });

    it('accepts the slice once the fetched target carries the required profile', async () => {
      const issues = await validateWithPrefetch({
        resourceType: 'Condition',
        id: 'primaertumor-example',
        meta: { profile: [PRIMAERTUMOR] },
      });

      expect(issues.filter(issue => issue.code === 'profile-slice-min-cardinality')).toHaveLength(0);
    });

    it('stays unverifiable when no target could be fetched', async () => {
      const validator = new SlicingValidator();

      const issues = await validator.validateSlicing(
        RESOURCE.reasonReference,
        'MedicationRequest.reasonReference',
        profile,
        null,
      );

      expect(issues.filter(issue => issue.code === 'profile-slice-min-cardinality')).toHaveLength(0);
    });
  });
});

describe("version-specific-reference-validator", () => {
  describe('VersionSpecificReferenceValidator boundaries', () => {
    const validator = new VersionSpecificReferenceValidator();

    it('rejects an empty pipe version', () => {
      expect(validator.validateVersionedReference(
        'https://example.org/fhir/StructureDefinition/example|',
      )).toMatchObject({
        isValid: false,
        severity: 'error',
      });
    });

    it('reads only string version metadata from HTTP responses', async () => {
      await expect(validator.checkVersionAvailability(
        'Patient/p1/_history/2',
        async () => ({ status: 200, data: { meta: { versionId: { value: '3' } } } }),
      )).resolves.toEqual({
        isAvailable: true,
        httpStatus: 200,
        actualVersion: undefined,
      });
    });

    it('extracts from cyclic and contained resources while skipping Expressions', () => {
      const resource: Record<string, unknown> = {
        subject: { reference: 'Patient/p1/_history/2' },
        expression: { language: 'text/cql', reference: 'Library/example|1' },
        contained: [{
          resourceType: 'Practitioner',
          id: 'pr1',
          organization: { reference: 'Organization/o1/_history/3' },
        }],
      };
      resource.self = resource;

      expect(validator.extractVersionedReferences(resource).map(item => item.reference))
        .toEqual(['Patient/p1/_history/2', 'Organization/o1/_history/3']);
    });

    it('does not parse partially numeric versions as integers for comparison', () => {
      expect(validator.compareVersions('12x', '2')).toBeLessThan(0);
      expect(validator.compareVersions('12', '2')).toBeGreaterThan(0);
    });

    it('preserves an absolute history URL when checking availability', async () => {
      const httpClient = vi.fn(async () => ({ status: 200 }));
      await validator.checkVersionAvailability(
        'https://example.org/fhir/Patient/p1/_history/2',
        httpClient,
      );
      expect(httpClient).toHaveBeenCalledWith('https://example.org/fhir/Patient/p1/_history/2');
    });

    it('preserves absolute and canonical bases when stripping versions', () => {
      expect(validator.stripVersion('https://example.org/fhir/Patient/p1/_history/2'))
        .toBe('https://example.org/fhir/Patient/p1');
      expect(validator.stripVersion('https://example.org/fhir/StructureDefinition/example|1.2'))
        .toBe('https://example.org/fhir/StructureDefinition/example');
    });

    it('compares numeric version ids without losing integer precision', () => {
      expect(validator.compareVersions('9007199254740993', '9007199254740992')).toBeGreaterThan(0);
    });

    it('rejects canonical references with multiple version separators', () => {
      expect(validator.validateVersionedReference(
        'https://example.org/fhir/StructureDefinition/example|1|2',
      ).isValid).toBe(false);
    });

    it('ignores malformed Bundle entries', () => {
      expect(validator.validateBundleVersionIntegrity({
        resourceType: 'Bundle',
        entry: [null, 'invalid'],
      })).toMatchObject({
        isValid: true,
        issues: [],
      });
    });
  });
});
