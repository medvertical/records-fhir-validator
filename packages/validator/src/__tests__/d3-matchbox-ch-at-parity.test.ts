import { describe, expect, it, vi } from 'vitest';
import { createProfileConformanceCycleTracker, runWithProfileConformanceCycle } from '../core/multi-aspect-profile-conformance.js';
import { ProfileConformanceReuse } from '../core/profile-conformance-reuse.js';
import type { ElementDefinition } from '../core/structure-definition-types.js';
import { detectKnownPackageForProfile } from '../package/package-profile-patterns.js';
import { createValidationDependencySnapshot } from '../validation-dependency-snapshot.js';
import {
  AT_SVNR_SYSTEM,
  CH_AHV_SYSTEM,
  CH_EPR_SPID_SYSTEM,
  CH_GLN_SYSTEM,
  CH_ZSR_SYSTEM,
  CH_ZSR_URL_SYSTEM,
  hasInvalidChEprSpidCheckDigit,
  hasInvalidChEprSpidFormat,
  validateDachIdentifier,
  validateDachIdentifierCheckDigit,
} from '../validators/dach-identifier-validator.js';
import {
  createConformsToFunction,
  precomputeProfileConformance,
  type ProfileConformanceCheck,
} from '../validators/fhirpath-as-operator-rewrite.js';
import { matchDiscriminator } from '../validators/slice-fhirpath-function.js';
import { declaredProfileAncestryContains, prepareDeclaredProfileAncestry } from '../validators/slice-info-inheritance.js';
import type { SliceDefinition } from '../validators/slice-preparation-scope.js';
import { codingMatchesBindingCodes, matchesPattern } from '../validators/slice-utils.js';
import { validateQuestionnaireCodingAnswer, type QuestionnaireItem } from '../validators/terminology-api-client.js';
import { ValueSetCache } from '../validators/valueset-cache.js';

describe('D3: Matchbox CH & AT parity regressions (offline portable)', () => {
  describe('1. CH & AT canonical package auto-routing', () => {
    it.each([
      ['http://fhir.ch/ig/ch-core/StructureDefinition/ch-core-patient', 'ch.fhir.ig.ch-core'],
      ['http://fhir.ch/ig/ch-ips/StructureDefinition/ch-ips-document-epr', 'ch.fhir.ig.ch-ips'],
      ['http://fhir.ch/ig/ch-emed/StructureDefinition/ch-emed-document-medicationtreatmentplan', 'ch.fhir.ig.ch-emed'],
      ['http://fhir.ch/ig/ch-epr-fhir/StructureDefinition/PpqmConsentTemplate201', 'ch.fhir.ig.ch-epr-fhir'],
      ['http://fhir.ch/ig/ch-lab-order/StructureDefinition/ch-lab-order-document-with-sr-and-form', 'ch.fhir.ig.ch-lab-order'],
      ['http://fhir.ch/ig/ch-orf/StructureDefinition/ch-orf-composition', 'ch.fhir.ig.ch-orf'],
      ['http://fhir.ch/ig/ch-term/ValueSet/DocumentEntry.classCode', 'ch.fhir.ig.ch-term'],
      ['http://hl7.at/fhir/HL7ATCoreProfiles/4.0.1/StructureDefinition/at-core-patient', 'hl7.at.fhir.core.r4'],
      ['https://www.hl7.at/fhir/core/StructureDefinition/at-core-organization', 'hl7.at.fhir.core.r4'],
      ['https://fhir.hl7.at/r4-core/StructureDefinition/at-core-patient', 'hl7.at.fhir.core.r4'],
      ['https://fhir.hl7.at/core/r4/StructureDefinition/at-core-patient', 'hl7.at.fhir.core.r4'],
      ['https://fhir.hl7.at/hl7.at.fhir.core.r4/StructureDefinition/at-core-patient', 'hl7.at.fhir.core.r4'],
      ['https://fhir.hl7.at/r5-core/StructureDefinition/at-core-patient', 'hl7.at.fhir.core.r5'],
      ['https://fhir.hl7.at/elga/eimpfpass/r4/StructureDefinition/elga-eimpfpass-composition', 'hl7.at.fhir.elga.eimpfpass.r4'],
      ['https://fhir.hl7.at/hl7.at.fhir.elga.emedikation.r4/StructureDefinition/elga-emed-bundle', 'hl7.at.fhir.elga.emedikation.r4'],
      ['http://hl7.at/fhir/ELGA/eBefund/StructureDefinition/at-elga-lab-bundle', 'hl7.at.fhir.elga.ebefund.r4'],
    ])('auto-routes %s -> %s', (canonicalUrl, expectedPackageId) => {
      const match = detectKnownPackageForProfile(canonicalUrl);
      expect(match?.packageId).toBe(expectedPackageId);
    });
  });

  describe('2. Swiss EPR-SPID and CH/AT statutory identifiers', () => {
    it.each([
      '761337615317835750',
      '761337611234567897',
      '761337610411353650',
      '761337610469261945',
      '761337610000000002',
    ])('accepts valid 18-digit Swiss EPR-SPID %s', value => {
      expect(hasInvalidChEprSpidFormat(value)).toBe(false);
      expect(hasInvalidChEprSpidCheckDigit(value)).toBe(false);
      expect(validateDachIdentifierCheckDigit(CH_EPR_SPID_SYSTEM, value)).toBeUndefined();
      expect(validateDachIdentifier({ system: CH_EPR_SPID_SYSTEM, value })).toEqual([]);
    });

    it('rejects Swiss EPR-SPID with wrong GS1 check digit or invalid format', () => {
      expect(validateDachIdentifierCheckDigit(CH_EPR_SPID_SYSTEM, '761337615317835751')).toMatchObject({
        kind: 'ch-epr-spid',
        reason: 'ch-epr-spid-check-digit',
      });
      expect(validateDachIdentifierCheckDigit(CH_EPR_SPID_SYSTEM, '761322222222222222')).toMatchObject({
        kind: 'ch-epr-spid',
        reason: 'ch-epr-spid-format',
      });
      expect(validateDachIdentifierCheckDigit(CH_EPR_SPID_SYSTEM, 'value of EPR-SPID')).toMatchObject({
        kind: 'ch-epr-spid',
        reason: 'ch-epr-spid-format',
      });
    });

    it('preserves CH AHV/GLN/ZSR and AT SVNR validation accuracy', () => {
      expect(validateDachIdentifierCheckDigit(CH_AHV_SYSTEM, '7562295883070')).toBeUndefined();
      expect(validateDachIdentifierCheckDigit(CH_AHV_SYSTEM, '756.1234.5678.97')).toBeUndefined();
      expect(validateDachIdentifierCheckDigit(CH_AHV_SYSTEM, '7561234567898')).toMatchObject({
        kind: 'ch-ahv',
        reason: 'ch-ahv-check-digit',
      });
      expect(validateDachIdentifierCheckDigit(CH_GLN_SYSTEM, '7601000201041')).toBeUndefined();
      expect(validateDachIdentifierCheckDigit(CH_GLN_SYSTEM, '7634567890333')).toMatchObject({
        kind: 'ch-gln',
        reason: 'ch-gln-check-digit',
      });
      expect(validateDachIdentifierCheckDigit(CH_ZSR_SYSTEM, 'Y604801')).toBeUndefined();
      expect(validateDachIdentifierCheckDigit(CH_ZSR_URL_SYSTEM, 'L248519')).toBeUndefined();
      expect(validateDachIdentifierCheckDigit(AT_SVNR_SYSTEM, '1237010180')).toBeUndefined();
      expect(validateDachIdentifierCheckDigit(AT_SVNR_SYSTEM, '1230010180')).toMatchObject({
        kind: 'at-svnr',
        reason: 'at-svnr-check-digit',
      });
    });
  });

  describe('3. Concurrent AB/BA ProfileConformanceReuse deadlock prevention (CH-EMED mutual references)', () => {
    it('breaks AB/BA wait-for cycles across concurrent Bundle entry workers without deadlocking', async () => {
      const reuse = new ProfileConformanceReuse();
      const owner = {};
      const bundle: Record<string, unknown> = { resourceType: 'Bundle', id: 'padv-cycle', type: 'document' };
      const obs: Record<string, unknown> = { resourceType: 'Observation', id: 'Obs-ChangeDosage' };
      const medStat: Record<string, unknown> = { resourceType: 'MedicationStatement', id: 'MedStat-ChangeDosage' };
      const settings = { offline: true };

      const makeQuestion = (resource: Record<string, unknown>, profileKey: string) =>
        reuse.question({
          profileKey,
          fhirVersion: 'R4',
          recursionDepth: 0,
          resource,
          enclosingBundle: bundle,
          settings,
          currentOwner: () => owner,
        });

      const outcome = await createValidationDependencySnapshot().run(async () => {
        let bothStartedResolve!: () => void;
        let startedCount = 0;
        const bothStarted = new Promise<void>(resolve => {
          bothStartedResolve = resolve;
        });
        const markStarted = () => {
          startedCount += 1;
          if (startedCount === 2) bothStartedResolve();
        };

        const workerA = async () => {
          const qA = makeQuestion(obs, 'obs-profile');
          expect(qA).toBeDefined();
          const observed = await qA!.observe(async () => {
            markStarted();
            await bothStarted;
            // Worker A (holding obs) now asks for medStat (held by Worker B).
            const qB = makeQuestion(medStat, 'medstat-profile');
            if (qB?.waitForPending) {
              const settled = await qB.waitForPending();
              return settled?.verdict ?? true;
            }
            return true;
          });
          observed.rememberOutcome({ verdict: true, failureIssues: [] });
          observed.finish?.();
          return observed.result;
        };

        const workerB = async () => {
          const qB = makeQuestion(medStat, 'medstat-profile');
          expect(qB).toBeDefined();
          const observed = await qB!.observe(async () => {
            markStarted();
            await bothStarted;
            // Yield one microtask so Worker A registers waitingOn[obs -> medStat] first.
            await Promise.resolve();
            // Worker B (holding medStat) asks for obs (held by Worker A -> wait-for cycle!).
            const qA = makeQuestion(obs, 'obs-profile');
            expect(qA?.waitForPending).toBeUndefined();
            return true;
          });
          observed.rememberOutcome({ verdict: true, failureIssues: [] });
          observed.finish?.();
          return observed.result;
        };

        return Promise.all([workerA(), workerB()]);
      });

      expect(outcome).toEqual([true, true]);
    });

    it('short-circuits same-stack re-entrant profile cycles cleanly via cycleTracker', async () => {
      const tracker = createProfileConformanceCycleTracker();
      const obs = { resourceType: 'Observation', id: 'Obs-1' };
      const med = { resourceType: 'MedicationStatement', id: 'Med-1' };
      const obsProfile = 'http://fhir.ch/ig/ch-emed/StructureDefinition/ch-emed-observation';
      const medProfile = 'http://fhir.ch/ig/ch-emed/StructureDefinition/ch-emed-medicationstatement-changed';

      const outer = await runWithProfileConformanceCycle(tracker, obs, obsProfile, async () => {
        const inner = await runWithProfileConformanceCycle(tracker, med, medProfile, async () => {
          const backEdge = await runWithProfileConformanceCycle(tracker, obs, obsProfile, async () => 'unreachable', true);
          expect(backEdge.shortCircuited).toBe(true);
          return 'inner-ok';
        }, true);
        expect(inner.shortCircuited).toBe(false);
        if (!inner.shortCircuited) expect(inner.cycleHitOccurred).toBe(true);
        return 'outer-ok';
      }, true);

      expect(outer.shortCircuited).toBe(false);
      if (!outer.shortCircuited) {
        expect(outer.result).toBe('outer-ok');
        expect(outer.cycleHitOccurred).toBe(true);
      }
    });
  });

  describe('4. Pure conformsTo() or-disjunction short-circuiting (CH-EPR PPQM 7-template invariant)', () => {
    const templateUrls = [
      'http://fhir.ch/ig/ch-epr-fhir/StructureDefinition/PpqmConsentTemplate201',
      'http://fhir.ch/ig/ch-epr-fhir/StructureDefinition/PpqmConsentTemplate202',
      'http://fhir.ch/ig/ch-epr-fhir/StructureDefinition/PpqmConsentTemplate203',
      'http://fhir.ch/ig/ch-epr-fhir/StructureDefinition/PpqmConsentTemplate301',
      'http://fhir.ch/ig/ch-epr-fhir/StructureDefinition/PpqmConsentTemplate302',
      'http://fhir.ch/ig/ch-epr-fhir/StructureDefinition/PpqmConsentTemplate303',
      'http://fhir.ch/ig/ch-epr-fhir/StructureDefinition/PpqmConsentTemplate304',
    ] as const;

    const ppqmElements: ElementDefinition[] = [{
      id: 'Consent',
      path: 'Consent',
      constraint: [{
        key: 'ch-epr-ppqm-template-structure',
        severity: 'error',
        human: 'Consent must conform to one PPQM template',
        expression: templateUrls.map(url => `conformsTo('${url}')`).join(' or\n  '),
      }],
    }];

    it('tries the active-in-cycle profile first and short-circuits remaining 6 templates', async () => {
      const consent = { resourceType: 'Consent', id: 'c-302' };
      const evaluated: string[] = [];
      const check: ProfileConformanceCheck = Object.assign(
        vi.fn(async (_resource: Record<string, unknown>, profileUrl: string) => {
          evaluated.push(profileUrl);
          return profileUrl === templateUrls[4];
        }),
        {
          isActiveInCycle: (_resource: Record<string, unknown>, profileUrl: string) =>
            profileUrl === templateUrls[4],
        },
      );

      const lookup = await precomputeProfileConformance(ppqmElements, consent, check);
      expect(lookup).toBeDefined();
      expect(evaluated).toEqual([templateUrls[4]]);
      const conformsFn = createConformsToFunction(lookup).fn;
      expect(conformsFn([consent], templateUrls[4])).toEqual([true]);
      for (const other of templateUrls.filter(url => url !== templateUrls[4])) {
        expect(conformsFn([consent], other)).toEqual([false]);
      }
    });

    it('tries declared meta.profile first and short-circuits without evaluating siblings', async () => {
      const consent = {
        resourceType: 'Consent',
        id: 'c-203',
        meta: { profile: [`${templateUrls[2]}|5.0.0`] },
      };
      const evaluated: string[] = [];
      const check: ProfileConformanceCheck = vi.fn(async (_resource, profileUrl) => {
        evaluated.push(profileUrl);
        return profileUrl === templateUrls[2];
      });

      const lookup = await precomputeProfileConformance(ppqmElements, consent, check);
      expect(lookup).toBeDefined();
      expect(evaluated).toEqual([templateUrls[2]]);
      expect(lookup!(consent, templateUrls[2])).toBe(true);
    });

    it('evaluates all 7 templates and preserves false verdicts when none conform', async () => {
      const consent = { resourceType: 'Consent', id: 'c-invalid' };
      const evaluated: string[] = [];
      const check: ProfileConformanceCheck = vi.fn(async (_resource, profileUrl) => {
        evaluated.push(profileUrl);
        return false;
      });

      const lookup = await precomputeProfileConformance(ppqmElements, consent, check);
      expect(evaluated).toHaveLength(7);
      for (const url of templateUrls) {
        expect(lookup!(consent, url)).toBe(false);
      }
    });

    it('does not short-circuit conjunction (and) constraints', async () => {
      const consent = { resourceType: 'Consent', id: 'c-and' };
      const andElements: ElementDefinition[] = [{
        id: 'Consent',
        path: 'Consent',
        constraint: [{
          key: 'both-required',
          severity: 'error',
          human: 'Must satisfy both',
          expression: `conformsTo('${templateUrls[0]}') and conformsTo('${templateUrls[1]}')`,
        }],
      }];
      const evaluated: string[] = [];
      const check: ProfileConformanceCheck = vi.fn(async (_resource, profileUrl) => {
        evaluated.push(profileUrl);
        return profileUrl === templateUrls[0];
      });

      const lookup = await precomputeProfileConformance(andElements, consent, check);
      expect(evaluated).toEqual([templateUrls[0], templateUrls[1]]);
      expect(lookup!(consent, templateUrls[0])).toBe(true);
      expect(lookup!(consent, templateUrls[1])).toBe(false);
    });
  });

  describe('5. resolve() profile discriminator declared-ancestry resolution (CH LAB-Order)', () => {
    const CH_ORF_SR = 'http://fhir.ch/ig/ch-orf/StructureDefinition/ch-orf-servicerequest';
    const CH_LAB_ORDER_SR = 'http://fhir.ch/ig/ch-lab-order/StructureDefinition/ch-lab-order-SR';
    const CH_LAB_ORDER_SR_CONTAINER = 'http://fhir.ch/ig/ch-lab-order/StructureDefinition/ch-lab-order-SR-container';

    const profileTree: Record<string, { url: string; baseDefinition?: string }> = {
      [CH_LAB_ORDER_SR_CONTAINER]: { url: CH_LAB_ORDER_SR_CONTAINER, baseDefinition: CH_LAB_ORDER_SR },
      [CH_LAB_ORDER_SR]: { url: CH_LAB_ORDER_SR, baseDefinition: CH_ORF_SR },
      [CH_ORF_SR]: { url: CH_ORF_SR, baseDefinition: 'http://hl7.org/fhir/StructureDefinition/ServiceRequest' },
    };

    const resolveProfile = async (url: string) => profileTree[url.split('|')[0]] ?? null;

    it('attaches declared profile ancestry across resolve() discriminator paths so derived ch-lab-order-SR matches ch-orf-servicerequest slice', async () => {
      const targetSr = {
        resourceType: 'ServiceRequest',
        id: '1-tvt-sr-0',
        meta: { profile: [CH_LAB_ORDER_SR_CONTAINER] },
      };
      const entryRef = { reference: 'ServiceRequest/1-tvt-sr-0' };
      const refResolver = (ref: string) => (ref === 'ServiceRequest/1-tvt-sr-0' ? targetSr : null);

      const slicing = {
        discriminator: [{ type: 'profile' as const, path: 'resolve()' }],
        rules: 'open' as const,
      };
      const serviceRequestSlice: SliceDefinition = {
        path: 'Composition.section.entry',
        sliceName: 'ServiceRequest',
        min: 1,
        max: '*',
        discriminator: slicing.discriminator,
        type: [{ code: 'Reference', targetProfile: [CH_ORF_SR] }],
      };

      await prepareDeclaredProfileAncestry([entryRef], slicing, resolveProfile, refResolver);

      expect(declaredProfileAncestryContains(targetSr, [CH_ORF_SR])).toBe(true);
      expect(declaredProfileAncestryContains(targetSr, [CH_LAB_ORDER_SR])).toBe(true);
      expect(matchDiscriminator(
        entryRef,
        serviceRequestSlice,
        { type: 'profile', path: 'resolve()' },
        refResolver,
        matchesPattern,
        codingMatchesBindingCodes,
        [serviceRequestSlice],
      )).toBe(true);
    });

    it('handles nested item.resolve() paths and skips gracefully when referenceResolver is absent or throws', async () => {
      const targetSr = {
        resourceType: 'ServiceRequest',
        id: 'sr-nested',
        meta: { profile: [CH_LAB_ORDER_SR] },
      };
      const wrapper = { entry: [{ reference: 'ServiceRequest/sr-nested' }] };
      const slicing = {
        discriminator: [{ type: 'profile' as const, path: 'entry.resolve()' }],
        rules: 'open' as const,
      };

      await prepareDeclaredProfileAncestry([wrapper], slicing, resolveProfile, null);
      expect(declaredProfileAncestryContains(targetSr, [CH_ORF_SR])).toBe(false);

      await prepareDeclaredProfileAncestry([wrapper], slicing, resolveProfile, () => {
        throw new Error('unresolved');
      });
      expect(declaredProfileAncestryContains(targetSr, [CH_ORF_SR])).toBe(false);

      await prepareDeclaredProfileAncestry(
        [wrapper],
        slicing,
        resolveProfile,
        ref => (ref === 'ServiceRequest/sr-nested' ? targetSr : null),
      );
      expect(declaredProfileAncestryContains(targetSr, [CH_ORF_SR])).toBe(true);
    });

    it('matches QuestionnaireResponse Coding displays case-insensitively (CH LAB-Order LOINC Mass/volume vs Mass/Volume)', () => {
      const cache = new ValueSetCache();
      const question: QuestionnaireItem = {
        linkId: 'crp',
        type: 'choice',
        answerOption: [{
          valueCoding: {
            system: 'http://loinc.org',
            code: '1988-5',
            display: 'C reactive protein [Mass/Volume] in Serum or Plasma',
          },
        }],
      };

      const caseVariant = validateQuestionnaireCodingAnswer(
        {
          valueCoding: {
            system: 'http://loinc.org',
            code: '1988-5',
            display: 'C reactive protein [Mass/volume] in Serum or Plasma',
          },
        },
        question,
        'QuestionnaireResponse.item[0].answer[0]',
        cache,
        true,
      );
      expect(caseVariant).toEqual([]);

      const wrongDisplay = validateQuestionnaireCodingAnswer(
        {
          valueCoding: {
            system: 'http://loinc.org',
            code: '1988-5',
            display: 'Totally wrong display',
          },
        },
        question,
        'QuestionnaireResponse.item[0].answer[0]',
        cache,
        true,
      );
      expect(wrongDisplay.map(issue => issue.code)).toEqual(['qr-display-mismatch']);
    });
  });
});
