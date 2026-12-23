import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateObservationValueRange, validatePatientAge } from '../../business-rules/validators/observation-validators.js';
import { CustomRuleExecutor } from '../executors/custom-rule-executor.js';
import { buildInvalidUcumIssueDetails } from '../executors/terminology-binding-selection.js';
import { createProfileConformanceCycleTracker, runWithProfileConformanceCycle } from '../multi-aspect-profile-conformance.js';
import { SnapshotElementMerger } from '../snapshot-element-merger.js';
import type { ElementDefinition } from '../structure-definition-types.js';
import { parseFhirXml } from '../../input/fhir-xml-node-converter.js';
import { generateLockFile, lockFileHash } from '../../package-resolver/canonical-pinner.js';
import { setCustomRulesSource } from '../../persistence/index.js';
import { validateBundleFullUrls } from '../../reference/bundle-fullurl-validation.js';
import { BundleReferenceResolver } from '../../reference/bundle-reference-resolver.js';
import { governValidationIssues } from '../../strictness/strictness-filter.js';
import type { CompiledValidationPack } from '../../validation-pack/compiled-validation-pack-schema.js';
import { materializePackPackageView, storePackageArchive } from '../../validation-pack/content-addressed-package-store.js';
import { matchSupportedProfileVersion, resolveCandidateDependencyLists } from '../../validation-pack/validation-pack-routing.js';
import { matchesPattern } from '../../validators/complies-with-slicing.js';
import { checkExtensionContextUsage } from '../../validators/extension-context-matching.js';
import { validateExtensionValueType } from '../../validators/extension-structure-rules.js';
import { checkFhirpathSandbox } from '../../validators/fhirpath-sandbox.js';
import { findXhtmlNestingViolations } from '../../validators/narrative-xhtml-rules.js';
import { findDisallowedNarrativeElements, findForbiddenNarrativePatterns, findInvalidNarrativeAttributes, isNarrativeXhtmlWellformed } from '../../validators/narrative-xhtml-scanner.js';
import { validatePrimitiveStringFormat } from '../../validators/primitive-string-format-validator.js';
import { typeCodeMatchesValue } from '../../validators/slice-type-discriminator.js';
import { setTerminologyHttpTransport, TerminologyHttpError, type TerminologyHttpResponse } from '../../validators/terminology-http-transport.js';
import { lookupSideCode } from '../../validators/terminology-knowledge/snomed-clinical-rules.js';
import { TxKnowledgeLookupClient } from '../../validators/terminology-knowledge/tx-knowledge-lookup.js';
import { matchesComplexType } from '../../validators/type-matching-helpers.js';
import { convertUcumValue, resetUcumConversionCache } from '../../validators/ucum-quantity-conversion.js';
import { validateUriFormat } from '../../validators/uri-format-validator.js';

describe("loop12-validator-regressions", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    setTerminologyHttpTransport(null);
    resetUcumConversionCache();
    setCustomRulesSource(null);
    await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
  });

  describe('Loop 12 validator regressions', () => {
    it('12B-1: ignores Object.prototype keys in matchSupportedProfileVersion', () => {
      const supportedProfiles: CompiledValidationPack['supportedProfiles'] = {
        'https://example.org/StructureDefinition/demo': {
          profileVersions: { '1.0.0': { dependencyLists: ['dep-1'] } },
        },
      };
      expect(matchSupportedProfileVersion('constructor', supportedProfiles)).toBeNull();
      expect(matchSupportedProfileVersion('toString|1.0.0', supportedProfiles)).toBeNull();
      expect(matchSupportedProfileVersion('__proto__', supportedProfiles)).toBeNull();
    });

    it('12B-2: blocks sandbox-rejected FHIRPath expressions in creationDateLocator', () => {
      const pack = {
        id: 'test.pack',
        version: '1.0.0',
        fhirVersion: 'R4' as const,
        timeZone: 'Europe/Berlin',
        sourceFormat: 'gematik-refv-plugin' as const,
        policy: { requireDeclaredProfile: false, unknownProfilePolicy: 'unsupported' as const },
        dependencyLists: [{ id: 'd1', validFrom: '2025-01-01', validTill: '2025-12-31', packages: [] }],
        supportedProfiles: {
          'https://example.org/SD/Test': {
            profileVersions: {
              '1.0.0': {
                dependencyLists: ['d1'],
                creationDateLocator: `id.matches('(a+)+$')`,
              },
            },
          },
        },
      } as unknown as CompiledValidationPack;

      const result = resolveCandidateDependencyLists(pack, {
        resourceType: 'Patient',
        id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaa!',
        meta: { profile: ['https://example.org/SD/Test|1.0.0'] },
      });
      expect(result.status).toBe('matched');
      expect(result.businessDate).toBeNull();
    });

    it('12B-3: does not emit unhandledRejection when CustomRuleExecutor rule loader rejects after timeout', async () => {
      vi.useFakeTimers();
      let rejectLoader!: (err: Error) => void;
      setCustomRulesSource({
        getRulesByResourceType: () => new Promise((_, reject) => {
          rejectLoader = reject;
        }),
      });

      const unhandled: unknown[] = [];
      const listener = (reason: unknown) => { unhandled.push(reason); };
      process.on('unhandledRejection', listener);
      try {
        const executor = new CustomRuleExecutor();
        const validationPromise = executor.validate({
          resource: { resourceType: 'Patient', id: 'p1' },
          organizationId: 1,
        });
        await vi.advanceTimersByTimeAsync(2_100);
        const issues = await validationPromise;
        expect(issues.some(i => i.code === 'custom-rule-source-unavailable')).toBe(true);

        rejectLoader(new Error('late DB failure'));
        await vi.advanceTimersByTimeAsync(10);
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', listener);
      }
    });

    it('12B-4 & 12B-5: inherits base properties on new slices and preserves nested slice scoping & ordering', () => {
      const merger = new SnapshotElementMerger();
      const base: ElementDefinition[] = [
        { id: 'Observation', path: 'Observation', min: 0, max: '*' },
        {
          id: 'Observation.component',
          path: 'Observation.component',
          min: 1,
          max: '*',
          type: [{ code: 'BackboneElement' }],
          slicing: { discriminator: [{ type: 'value', path: 'code' }], rules: 'open' },
        },
        {
          id: 'Observation.component.code',
          path: 'Observation.component.code',
          min: 1,
          max: '1',
          type: [{ code: 'CodeableConcept' }],
          binding: { strength: 'example', valueSet: 'http://hl7.org/fhir/ValueSet/observation-codes' },
        },
        {
          id: 'Observation.component.extension',
          path: 'Observation.component.extension',
          min: 0,
          max: '*',
          type: [{ code: 'Extension' }],
        },
        { id: 'Observation.note', path: 'Observation.note', min: 0, max: '*' },
      ];

      const diff: ElementDefinition[] = [
        { path: 'Observation.component', sliceName: 'systolic', max: '1' },
        { path: 'Observation.component.code', mustSupport: true },
        { path: 'Observation.component.extension', sliceName: 'bodyPosition', max: '1' },
        { path: 'Observation.component', sliceName: 'diastolic', min: 1 },
      ];

      const snapshot = merger.merge(base, diff, false);
      const systolic = snapshot.find(e => e.id === 'Observation.component:systolic');
      const systolicCode = snapshot.find(e => e.id === 'Observation.component:systolic.code');
      const nestedExt = snapshot.find(e => e.id === 'Observation.component:systolic.extension:bodyPosition');
      const diastolic = snapshot.find(e => e.id === 'Observation.component:diastolic');

      expect(systolic?.type).toEqual([{ code: 'BackboneElement' }]);
      expect(systolic?.slicing).toBeUndefined();
      expect(systolic?.min).toBe(0);
      expect(systolic?.max).toBe('1');
      expect(systolicCode?.type).toEqual([{ code: 'CodeableConcept' }]);
      expect(systolicCode?.min).toBe(1);
      expect(systolicCode?.binding?.valueSet).toBe('http://hl7.org/fhir/ValueSet/observation-codes');
      expect(nestedExt?.type).toEqual([{ code: 'Extension' }]);
      expect(diastolic?.min).toBe(1);

      const ids = snapshot.map(e => e.id);
      expect(ids.indexOf('Observation.component:systolic.extension:bodyPosition'))
        .toBeGreaterThan(ids.indexOf('Observation.component:systolic.code'));
      expect(ids.indexOf('Observation.component:systolic.extension:bodyPosition'))
        .toBeLessThan(ids.indexOf('Observation.component:diastolic'));
      expect(ids.indexOf('Observation.component:diastolic'))
        .toBeLessThan(ids.indexOf('Observation.note'));
    });

    it('12B-6: converts non-linear UCUM special units (B[SPL] <-> Pa) accurately without affine distortion', () => {
      const paAt2 = convertUcumValue(2, 'B[SPL]', 'Pa');
      const paAt3 = convertUcumValue(3, 'B[SPL]', 'Pa');
      expect(paAt2).not.toBeNull();
      expect(paAt3).not.toBeNull();
      // 2 B[SPL] = 20 dB SPL = 2e-4 Pa; 3 B[SPL] = 30 dB SPL = ~6.324555e-4 Pa
      expect(paAt2!).toBeCloseTo(2e-4, 7);
      expect(paAt3!).toBeCloseTo(6.324555e-4, 7);

      const splFromPa = convertUcumValue(2e-4, 'Pa', 'B[SPL]');
      expect(splFromPa).not.toBeNull();
      expect(splFromPa!).toBeCloseTo(2, 4);
    });

    it('12B-7: does not permanently negative-cache transient 5xx/network errors in TxKnowledgeLookupClient', async () => {
      const client = new TxKnowledgeLookupClient();
      const config = { strategy: 'server-first' as const, serverUrl: 'https://tx.loop12.test/r4' };
      let attempts = 0;

      setTerminologyHttpTransport({
        async get<T = unknown>(): Promise<TerminologyHttpResponse<T>> {
          attempts += 1;
          if (attempts === 1) {
            throw new TerminologyHttpError('Gateway Timeout', { response: { status: 504, data: {} } });
          }
          return {
            status: 200,
            statusText: 'OK',
            headers: {},
            data: {
              resourceType: 'Parameters',
              parameter: [{ name: 'display', valueString: 'Recovered concept' }],
            } as T,
          };
        },
        async post<T = unknown>(): Promise<TerminologyHttpResponse<T>> {
          throw new Error('unexpected POST');
        },
      });

      const first = await client.lookupSnomed('55822004', config, 'R4');
      expect(first).toBeNull();
      const second = await client.lookupSnomed('55822004', config, 'R4');
      expect(second?.display).toBe('Recovered concept');
      expect(attempts).toBe(2);
    });

    it('12B-9: isolates materializePackPackageView viewKey across fhirVersion and includeBundledCorePackage', async () => {
      const storeRoot = await fs.mkdtemp(join(tmpdir(), 'records-pack-view-'));
      tempDirs.push(storeRoot);
      // Create a minimal stored package directory directly under by-sha256
      const fakeSha = 'a'.repeat(64);
      const pkgDir = join(storeRoot, 'by-sha256', fakeSha, 'package');
      await fs.mkdir(pkgDir, { recursive: true });
      await fs.writeFile(join(pkgDir, 'package.json'), JSON.stringify({ name: 'test.ig', version: '1.0.0' }));
      expect(typeof storePackageArchive).toBe('function');

      const r4WithCore = await materializePackPackageView({
        storeRoot,
        packId: 'demo',
        packages: [{ id: 'test.ig', version: '1.0.0', sha256: fakeSha }],
        fhirVersion: 'R4',
        includeBundledCorePackage: true,
      });
      const r5WithCore = await materializePackPackageView({
        storeRoot,
        packId: 'demo',
        packages: [{ id: 'test.ig', version: '1.0.0', sha256: fakeSha }],
        fhirVersion: 'R5',
        includeBundledCorePackage: true,
      });
      const r4WithoutCore = await materializePackPackageView({
        storeRoot,
        packId: 'demo',
        packages: [{ id: 'test.ig', version: '1.0.0', sha256: fakeSha }],
        fhirVersion: 'R4',
        includeBundledCorePackage: false,
      });

      expect(r4WithCore.viewKey).not.toBe(r5WithCore.viewKey);
      expect(r4WithCore.viewKey).not.toBe(r4WithoutCore.viewKey);
      expect(r4WithCore.viewDir).not.toBe(r4WithoutCore.viewDir);
    });

    it('12B-10: ignores Object.prototype keys in SIDE_CODES and COMMON_UCUM_CORRECTIONS', () => {
      expect(lookupSideCode('constructor')).toBeUndefined();
      expect(lookupSideCode('toString')).toBeUndefined();
      expect(lookupSideCode('7771000')).toBe('Left');

      const details = buildInvalidUcumIssueDetails('toString', 'Observation.valueQuantity.code', 'invalid');
      expect(details.suggestedCode).toBeUndefined();
    });
  });
});

describe("loop2-regressions", () => {
  describe('Loop 2 validator core regressions', () => {
    it('matches primitive patterns against repeating array discriminator values', () => {
      expect(matchesPattern(['8480-6', '271649006'], '8480-6')).toBe(true);
      expect(matchesPattern(['271649006'], '8480-6')).toBe(false);
    });

    it('isolates profile conformance cycle tracking across concurrent workers while detecting real cycles', async () => {
      const tracker = createProfileConformanceCycleTracker();
      const patient = { resourceType: 'Patient', id: 'p1' };
      const profile = 'http://example.org/StructureDefinition/my-patient';

      let releaseWorker1!: () => void;
      const worker1Paused = new Promise<void>(resolve => { releaseWorker1 = resolve; });
      let worker1Entered!: () => void;
      const worker1Active = new Promise<void>(resolve => { worker1Entered = resolve; });

      const worker1 = runWithProfileConformanceCycle(tracker, patient, profile, async () => {
        worker1Entered();
        await worker1Paused;
        const nested = await runWithProfileConformanceCycle(tracker, patient, profile, async () => 'inner');
        return nested;
      });

      await worker1Active;
      // Sibling concurrent worker checking the same resource/profile must NOT short-circuit as a cycle.
      const worker2 = await runWithProfileConformanceCycle(tracker, patient, profile, async () => 'checked-independently');
      expect(worker2).toEqual({ shortCircuited: false, result: 'checked-independently', cycleHitOccurred: false });

      releaseWorker1();
      const worker1Outcome = await worker1;
      expect(worker1Outcome).toEqual({
        shortCircuited: false,
        result: { shortCircuited: true },
        cycleHitOccurred: true,
      });
    });

    it('computes lockFileHash cleanly in ESM without require()', () => {
      const lock = generateLockFile(new Map(), ['hl7.fhir.r4.core#4.0.1'], [], 1, '0.18.1');
      const hash = lockFileHash(lock);
      expect(hash).toMatch(/^[0-9a-f]{16}$/);
    });

    it('applies explicit strictness override even when aspectSeverityFor is omitted', () => {
      const governed = governValidationIssues([
        {
          id: '1',
          aspect: 'profile',
          severity: 'error',
          code: 'profile-violation',
          message: 'Profile violation',
        },
      ], { strictness: 'compatibility' });
      expect(governed.resultIssues[0]?.severity).toBe('warning');
    });

    it('flags future Patient.birthDate less than 1 full year in the future', async () => {
      const tomorrow = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const issues = await validatePatientAge({ resourceType: 'Patient', birthDate: tomorrow }, 'Patient');
      expect(issues.map(issue => issue.code)).toContain('business-future-birth-date');
    });

    it('fails custom rules when a multi-element boolean FHIRPath result contains false', async () => {
      const executor = new CustomRuleExecutor();
      const checkResult = (executor as unknown as { checkResult: (value: unknown) => boolean }).checkResult.bind(executor);
      expect(checkResult([false, false])).toBe(false);
      expect(checkResult([true, false])).toBe(false);
      expect(checkResult([true, true])).toBe(true);
    });
  });
});

describe("loop7-validator-regressions", () => {
  describe('Loop 7C validator core & parser regressions', () => {
    it('7C-2: bounds deeply nested XHTML narratives without OOM or stack overflow', () => {
      const deepBold = `<div xmlns="http://www.w3.org/1999/xhtml">${'<b>'.repeat(2500)}x${'</b>'.repeat(2500)}</div>`;
      const deepDiv = `<div xmlns="http://www.w3.org/1999/xhtml">${'<div>'.repeat(5000)}x${'</div>'.repeat(5000)}</div>`;

      const boldViolations = findXhtmlNestingViolations(deepBold);
      const divViolations = findXhtmlNestingViolations(deepDiv);

      expect(boldViolations.some(v => v.includes('nesting depth'))).toBe(true);
      expect(divViolations.some(v => v.includes('nesting depth'))).toBe(true);
    });

    it('7C-3: blocks ReDoS bypasses in FHIRPath sandbox (matchesFull, concat, parens, dynamic, comments, backticks)', () => {
      expect(checkFhirpathSandbox("id.matchesFull('(a+)+$')").ok).toBe(false);
      expect(checkFhirpathSandbox("id.matches('' + '(a+)+$')").ok).toBe(false);
      expect(checkFhirpathSandbox("id.matches(('(a+)+$'))").ok).toBe(false);
      expect(checkFhirpathSandbox('id.matches(someField)').ok).toBe(false);
      expect(checkFhirpathSandbox("id.matches/* */('(a+)+$')").ok).toBe(false);
      expect(checkFhirpathSandbox("id.`matches`('(a+)+$')").ok).toBe(false);
      expect(checkFhirpathSandbox("/* ' */ id.matches('(a+)+$')").ok).toBe(false);
      expect(checkFhirpathSandbox("id.matchesFull('^[A-Za-z0-9-]+$')").ok).toBe(true);
    });

    it('7C-4: XML converter preserves non-Resource elements named resource and unwraps Bundle.entry.response.outcome', () => {
      const linkage = parseFhirXml(
        `<Linkage xmlns="http://hl7.org/fhir">
          <item>
            <type value="source"/>
            <resource><reference value="Patient/1"/></resource>
          </item>
        </Linkage>`,
        undefined,
        { fhirVersion: 'R4' },
      );
      const linkageRes = linkage.resources[0] as { item: Array<{ resource: unknown }> };
      expect(linkageRes.item[0].resource).toEqual({ reference: 'Patient/1' });

      const bundle = parseFhirXml(
        `<Bundle xmlns="http://hl7.org/fhir">
          <type value="transaction-response"/>
          <entry>
            <response>
              <status value="200 OK"/>
              <outcome><OperationOutcome><issue><severity value="information"/><code value="informational"/></issue></OperationOutcome></outcome>
            </response>
          </entry>
        </Bundle>`,
        undefined,
        { fhirVersion: 'R4' },
      );
      const bundleRes = bundle.resources[0] as { entry: Array<{ response: { outcome: { resourceType?: string } } }> };
      expect(bundleRes.entry[0].response.outcome?.resourceType).toBe('OperationOutcome');
      expect((bundle.diagnostics ?? []).filter(d => d.code === 'xml-element-undefined')).toEqual([]);
    });

    it('7C-5: omits raw clinical PHI values from business rule issues and XML text diagnostics', async () => {
      const patientIssues = await validatePatientAge({ resourceType: 'Patient', birthDate: '2099-05-14' }, 'Patient');
      expect(patientIssues[0]?.code).toBe('business-future-birth-date');
      expect(patientIssues[0]?.message).not.toContain('2099-05-14');
      expect(JSON.stringify(patientIssues[0]?.details ?? {})).not.toContain('2099-05-14');

      const obsIssues = await validateObservationValueRange({
        resourceType: 'Observation',
        code: { coding: [{ code: '8867-4' }] },
        valueQuantity: { value: 412, unit: '/min' },
      }, 'Observation');
      expect(obsIssues[0]?.code).toBe('business-value-out-of-range');
      expect(obsIssues[0]?.message).not.toContain('412');
      expect(JSON.stringify(obsIssues[0]?.details ?? {})).not.toContain('412');

      const xml = parseFhirXml('<Patient xmlns="http://hl7.org/fhir"><name><family>Jane Doe</family></name></Patient>');
      expect(xml.diagnostics?.some(d => d.message.includes('Jane Doe'))).toBe(false);
    });

    it('7C-6: enforces uuid format, rejects whitespace in relative uri/url, and rejects arrays as complex types', () => {
      expect(validatePrimitiveStringFormat('not-a-uuid', 'uuid', 'Extension.valueUuid')).not.toBeNull();
      expect(validatePrimitiveStringFormat('urn:uuid:c757873d-ec9a-4326-a141-556f43239520', 'uuid', 'Extension.valueUuid')).toBeNull();
      expect(validateUriFormat('#bad id', 'Patient.link.other', 'Patient', undefined, 'uri')).not.toBeNull();
      expect(validateUriFormat('https://example.org/my file.pdf', 'Attachment.url', 'Attachment', undefined, 'url')).not.toBeNull();
      expect(matchesComplexType([], 'Extension')).toBe(false);
      expect(matchesComplexType([], 'BackboneElement')).toBe(false);
    });

    it('7C-7 & 7C-8: handles malformed percent-encoding without URIError and requires slash boundary on fullUrl', () => {
      expect(() => validateBundleFullUrls([
        { fullUrl: 'http://example.org/fhir/Patient/100%bad', resource: { resourceType: 'Patient', id: '1' } },
      ])).not.toThrow();

      const resolver = new BundleReferenceResolver();
      const result = resolver.resolveBundleReference('Patient/1', {
        resourceType: 'Bundle',
        entry: [{ fullUrl: 'http://example.org/fhir/RelatedPatient/1', resource: { resourceType: 'RelatedPerson', id: '1' } }],
      });
      expect(result.resolved).toBe(false);
    });

    it('7C-9: supports integer64/base64Binary slicing, lowercase extension allowedTypes, and pipes inside FHIRPath literals', () => {
      expect(typeCodeMatchesValue('integer64', 'string', '9223372036854775807')).toBe(true);
      expect(typeCodeMatchesValue('base64Binary', 'string', 'SGVsbG8=')).toBe(true);
      expect(validateExtensionValueType({ url: 'http://example.org/ext', valueString: 'ok' }, ['string'], 'Patient.extension')).toEqual([]);

      const received: string[] = [];
      checkExtensionContextUsage(
        [{ type: 'fhirpath', expression: "Bundle.entry.resource.where(meta.profile.contains('http://ex.org/P|1.0'))" }],
        { elementPath: 'Bundle.entry.resource', attachment: 'element', resourceType: 'Bundle' },
        expr => { received.push(expr); return 'match'; },
      );
      expect(received).toEqual(["Bundle.entry.resource.where(meta.profile.contains('http://ex.org/P|1.0'))"]);
    });

    it('7C-10: ignores XML comments/CDATA in narrative checks and handles > inside quoted attributes', () => {
      const withComment = '<div xmlns="http://www.w3.org/1999/xhtml"><!-- <script> <font color="red"> --><p>Safe</p></div>';
      expect(findForbiddenNarrativePatterns(withComment)).toEqual([]);
      expect(findDisallowedNarrativeElements(withComment)).toEqual([]);
      expect(findInvalidNarrativeAttributes(withComment)).toEqual([]);

      const withGtAttr = '<div xmlns="http://www.w3.org/1999/xhtml"><img src="https://example.org/a.png" alt="x > y"/></div>';
      expect(isNarrativeXhtmlWellformed(withGtAttr)).toBe(true);
    });
  });
});
