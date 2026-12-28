import { logger } from '../../logger';
import { applyAdvisorRules, CANONICAL_URL_SANITY_RULES, convertGematikRules, normalizeCanonicalUrl, resetAdvisorRuleDiagnostics, type AdvisorRule } from '../advisor-rules';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe("advisor-rule-invalid-regex", () => {
  const issue = (message: string): ValidationIssue => ({
    aspect: 'structural',
    severity: 'error',
    code: 'test-code',
    message,
    path: 'Patient.name',
  });

  const rule = (messageRegex: string): AdvisorRule => ({
    id: 'broken-pattern',
    action: 'suppress',
    match: { messageRegex },
    enabled: true,
  });

  describe('advisor rules with an uncompilable messageRegex', () => {
    beforeEach(() => {
      resetAdvisorRuleDiagnostics();
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('does not apply the rule and leaves the issue untouched', () => {
      const result = applyAdvisorRules([issue('Test message')], [rule('^[0-9')]);
      expect(result.resultIssues).toHaveLength(1);
      expect(result.suppressedCount).toBe(0);
    });

    it('reports the pattern instead of failing silently', () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);

      applyAdvisorRules([issue('Test message')], [rule('^[0-9')]);

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('not a valid regular expression'),
        { messageRegex: '^[0-9' },
      );
    });

    it('reports each broken pattern once, not once per issue', () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);

      applyAdvisorRules(
        [issue('one'), issue('two'), issue('three')],
        [rule('^[0-9')],
      );

      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('still applies a rule whose pattern compiles', () => {
      const result = applyAdvisorRules([issue('Test message')], [rule('^Test')]);
      expect(result.resultIssues).toHaveLength(0);
      expect(result.suppressedCount).toBe(1);
    });
  });
});

describe("advisor-rules", () => {
  const issue = (overrides: Partial<ValidationIssue> = {}): ValidationIssue => ({
    aspect: 'structural',
    severity: 'error',
    code: 'test-code',
    message: 'Test message',
    path: 'Patient.name',
    ...overrides,
  });

  describe('applyAdvisorRules', () => {
    it('keeps canonical profile, element and invariant scopes separate from similarly named rules', () => {
      const rule: AdvisorRule = { id: 'local', action: 'suppress', match: { profile: 'https://example.test/patient', path: 'Patient.name', ruleId: 'local-1' } };
      const matching = issue({ profile: 'https://example.test/patient|2026', path: 'Patient.name[0].family', ruleId: 'local-1' });
      for (const other of [{ profile: 'https://example.test/patient-extra' }, { path: 'Patient.nameText' }, { ruleId: 'local-10' }]) {
        expect(applyAdvisorRules([{ ...matching, ...other }], [rule]).suppressedCount).toBe(0);
      }
      expect(applyAdvisorRules([matching], [rule]).suppressedCount).toBe(1);
    });
    it('matches resource-qualified roots and exact resource types without name collisions', () => {
      const rule: AdvisorRule = { id: 'root', action: 'suppress', match: { path: 'Patient', resourceType: 'Patient' } };
      expect(applyAdvisorRules([issue({ path: 'Patient.name[0]', resourceType: 'Patient' })], [rule]).suppressedCount).toBe(1);
      expect(applyAdvisorRules([issue({ path: 'PatientRecord.name' })], [rule]).suppressedCount).toBe(0);
      expect(applyAdvisorRules([issue({ resourceType: 'Observation' })], [rule]).suppressedCount).toBe(0);
    });
    it('matches explicitly declared profile namespaces at a path boundary', () => {
      const rule: AdvisorRule = { id: 'family', action: 'suppress', match: { profile: 'https://example.test/modul-person/' } };
      expect(applyAdvisorRules([issue({ profile: 'https://example.test/modul-person/StructureDefinition/Patient|2026' })], [rule]).suppressedCount).toBe(1);
      expect(applyAdvisorRules([issue({ profile: 'https://example.test/modul-person-extra/StructureDefinition/Patient' })], [rule]).suppressedCount).toBe(0);
      expect(applyAdvisorRules([issue({ profile: 'https://different.test/modul-person/StructureDefinition/Patient' })], [rule]).suppressedCount).toBe(0);
    });
    it('suppresses issues matching by code', () => {
      const rules: AdvisorRule[] = [{
        id: 'r1',
        action: 'suppress',
        match: { code: 'test-code' },
        enabled: true,
      }];
      const result = applyAdvisorRules([issue()], rules);
      expect(result.resultIssues).toHaveLength(0);
      expect(result.evidenceIssues[0]).toMatchObject({
        rawSeverity: 'error',
        rawMessage: 'Test message',
        severity: 'error',
        disposition: 'suppressed',
        advisoryApplications: [{ ruleId: 'r1', action: 'suppress' }],
      });
      expect(result.suppressedCount).toBe(1);
      expect(result.appliedRules[0].action).toBe('suppress');
    });

    it('overrides severity with override-severity action', () => {
      const rules: AdvisorRule[] = [{
        id: 'r1',
        action: 'override-severity',
        match: { code: 'test-code' },
        transform: { severity: 'warning' },
        enabled: true,
      }];
      const result = applyAdvisorRules([issue({ severity: 'error' })], rules);
      expect(result.resultIssues).toHaveLength(1);
      expect(result.resultIssues[0].severity).toBe('warning');
      expect(result.evidenceIssues[0]).toMatchObject({
        rawSeverity: 'error',
        severity: 'warning',
        disposition: 'active',
        advisoryApplications: [{
          ruleId: 'r1',
          action: 'override-severity',
          before: 'error',
          after: 'warning',
        }],
      });
      expect(result.overriddenCount).toBe(1);
    });

    it('skips disabled rules', () => {
      const rules: AdvisorRule[] = [{
        id: 'r1',
        action: 'suppress',
        match: { code: 'test-code' },
        enabled: false,
      }];
      const result = applyAdvisorRules([issue()], rules);
      expect(result.resultIssues).toHaveLength(1);
      expect(result.suppressedCount).toBe(0);
      expect(result.appliedRules).toHaveLength(0);
    });

    it('passes issues through unchanged when no rules match', () => {
      const rules: AdvisorRule[] = [{
        id: 'r1',
        action: 'suppress',
        match: { code: 'nonexistent-code' },
        enabled: true,
      }];
      const issues = [issue({ code: 'other-code' })];
      const result = applyAdvisorRules(issues, rules);
      expect(result.resultIssues).toHaveLength(1);
      expect(result.resultIssues[0]).toEqual(issues[0]);
      expect(result.suppressedCount).toBe(0);
      expect(result.overriddenCount).toBe(0);
    });

    it('matches messages by regex when configured', () => {
      const rules: AdvisorRule[] = [{
        id: 'r1',
        action: 'override-message',
        match: { messageRegex: 'http://example\\.org/fhir/($|\\s)' },
        transform: { message: 'Canonical URL has trailing slash' },
        enabled: true,
      }];

      const result = applyAdvisorRules([
        issue({ message: 'Unknown system http://example.org/fhir/ for code 123' }),
        issue({ message: 'Code is bound to http://example.org/fhir/ValueSet/foo' }),
      ], rules);

      expect(result.resultIssues[0].message).toBe('Canonical URL has trailing slash');
      expect(result.resultIssues[1].message).toBe('Code is bound to http://example.org/fhir/ValueSet/foo');
    });

    it('applies multiple rules in order', () => {
      const rules: AdvisorRule[] = [
        {
          id: 'r1',
          action: 'override-severity',
          match: { code: 'keep-me' },
          transform: { severity: 'information' },
          enabled: true,
        },
        {
          id: 'r2',
          action: 'suppress',
          match: { code: 'remove-me' },
          enabled: true,
        },
      ];
      const issues = [
        issue({ code: 'keep-me', severity: 'error' }),
        issue({ code: 'remove-me' }),
      ];
      const result = applyAdvisorRules(issues, rules);
      expect(result.resultIssues).toHaveLength(1);
      expect(result.resultIssues[0].severity).toBe('information');
      expect(result.suppressedCount).toBe(1);
      expect(result.overriddenCount).toBe(1);
      expect(result.appliedRules).toHaveLength(2);
    });

    it('breaks equal-priority override ties by stable rule ID', () => {
      const result = applyAdvisorRules([issue()], [{
        id: 'z-last',
        action: 'override-message',
        match: { code: 'test-code' },
        transform: { message: 'Selected by input order' },
        priority: 100,
        enabled: true,
      }, {
        id: 'a-first',
        action: 'override-message',
        match: { code: 'test-code' },
        transform: { message: 'Selected by stable ID' },
        priority: 100,
        enabled: true,
      }]);

      expect(result.resultIssues[0].message).toBe('Selected by stable ID');
      expect(result.appliedRules).toEqual([{
        ruleId: 'a-first',
        issueCode: 'test-code',
        action: 'message-override',
      }]);
    });

    it('normalizes info and information severity aliases during rule matching', () => {
      const infoRule: AdvisorRule = {
        id: 'match-information',
        action: 'suppress',
        match: { severity: 'information', code: 'test-code' },
        enabled: true,
      };
      const shortRule: AdvisorRule = {
        id: 'match-info',
        action: 'suppress',
        match: { severity: 'info', code: 'test-code' },
        enabled: true,
      };

      expect(applyAdvisorRules([issue({ severity: 'info' })], [infoRule]).suppressedCount).toBe(1);
      expect(applyAdvisorRules([issue({ severity: 'information' })], [shortRule]).suppressedCount).toBe(1);
      expect(applyAdvisorRules([issue({ severity: 'warning' })], [infoRule]).suppressedCount).toBe(0);
    });

    it('matches issue paths via pathRegex', () => {
      const regexRule: AdvisorRule = {
        id: 'path-regex',
        action: 'suppress',
        match: { pathRegex: '^DocumentReference\\.content\\[\\d+\\]\\.format$' },
        enabled: true,
      };

      const result = applyAdvisorRules([
        issue({ path: 'DocumentReference.content[0].format' }),
        issue({ path: 'DocumentReference.content[12].format' }),
        issue({ path: 'DocumentReference.content[0].attachment' }),
      ], [regexRule]);

      expect(result.suppressedCount).toBe(2);
      expect(result.resultIssues).toHaveLength(1);
      expect(result.resultIssues[0].path).toBe('DocumentReference.content[0].attachment');
    });
  });

  describe('convertGematikRules', () => {
    it('converts gematik RefV v3.x validationOptions.messageTransformations including Unknown_Code_in_Version', () => {
      const rules = convertGematikRules({
        configSpecVersion: '3.0',
        validationOptions: {
          validationMessagesFilterStrategy: 'KEEP_ALL',
          profileValidityPeriodCheckStrategy: 'VALIDATE',
          messageTransformations: [
            {
              severityLevelFrom: 'error',
              severityLevelTo: 'info',
              locatorString: 'http://hl7.org/fhir/encounter-status#finished',
              messageId: 'Unknown_Code_in_Version',
            },
            {
              severityLevelFrom: 'warning',
              severityLevelTo: 'ignore',
              locatorString: 'http://TA1.abda.de',
            },
          ],
        },
      });

      expect(rules).toHaveLength(2);
      expect(rules[0]).toMatchObject({
        id: 'gematik-1',
        action: 'override-severity',
        origin: 'pack',
        match: {
          severity: 'error',
          message: 'http://hl7.org/fhir/encounter-status#finished',
        },
        transform: { severity: 'information' },
      });
      expect(rules[0].match.code).toEqual(expect.arrayContaining([
        'Unknown_Code_in_Version',
        'terminology-code-invalid',
        'terminology-code-not-in-valueset',
      ]));
      expect(rules[1]).toMatchObject({
        id: 'gematik-2',
        action: 'suppress',
        match: {
          severity: 'warning',
          message: 'http://TA1.abda.de',
        },
      });
    });

    it('retains v2.0 validationMessageTransformations compatibility', () => {
      const rules = convertGematikRules({
        configSpecVersion: '2.0',
        validationMessageTransformations: [{
          severityLevelFrom: 'ERROR',
          severityLevelTo: 'WARNING',
          locatorString: 'sample locator',
          messageId: 'Terminology_TX_Confirm_4a',
        }],
      });

      expect(rules).toHaveLength(1);
      expect(rules[0]).toMatchObject({
        action: 'override-severity',
        match: { severity: 'error', message: 'sample locator' },
        transform: { severity: 'warning' },
      });
    });

    it('maps messageLocationRegex to pathRegex and matches info/information equivalently', () => {
      const rules = convertGematikRules({
        configSpecVersion: '3.0',
        validationOptions: {
          messageTransformations: [{
            severityLevelFrom: 'info',
            severityLevelTo: 'ignore',
            messageLocationRegex: '^Patient\\.identifier\\[\\d+\\]\\.system$',
          }],
        },
      });

      expect(rules[0].match.path).toBeUndefined();
      expect(rules[0].match.pathRegex).toBe('^Patient\\.identifier\\[\\d+\\]\\.system$');

      const result = applyAdvisorRules([
        issue({ severity: 'info', path: 'Patient.identifier[0].system' }),
        issue({ severity: 'information', path: 'Patient.identifier[2].system' }),
        issue({ severity: 'info', path: 'Patient.name[0].family' }),
      ], rules);

      expect(result.suppressedCount).toBe(2);
      expect(result.resultIssues).toHaveLength(1);
      expect(result.resultIssues[0].path).toBe('Patient.name[0].family');
    });
  });

  describe('CANONICAL_URL_SANITY_RULES and normalizeCanonicalUrl (#30)', () => {
    it('flags https:// protocols, ValueSet URLs in Coding.system, and embedded |version suffixes', () => {
      const result = applyAdvisorRules([
        issue({ message: 'Unknown code system https://snomed.info/sct' }),
        issue({ message: 'Unknown code system https://terminology.hl7.org/CodeSystem/observation-category' }),
        issue({ message: 'Unknown code system https://hl7.org/fhir/administrative-gender' }),
        issue({ message: 'Unknown code system https://unitsofmeasure.org' }),
        issue({ message: 'Unknown code system http://hl7.org/fhir/ValueSet/observation-category' }),
        issue({ message: 'Unknown code system http://loinc.org|2.83' }),
      ], CANONICAL_URL_SANITY_RULES);

      expect(result.resultIssues.map(item => item.message)).toEqual([
        'Wrong protocol: https://snomed.info/sct should be http://snomed.info/sct (SNOMED CT uses http)',
        'Wrong protocol: HL7 Terminology canonical URIs use http://terminology.hl7.org/ rather than https://',
        'Wrong protocol: HL7 FHIR canonical URIs use http://hl7.org/fhir/ rather than https://',
        'Wrong protocol: https://unitsofmeasure.org should be http://unitsofmeasure.org (UCUM uses http)',
        'ValueSet canonical URL used as Coding.system — replace it with the underlying CodeSystem URI (for example http://terminology.hl7.org/CodeSystem/...)',
        'CodeSystem URI in Coding.system contains an embedded "|version" suffix — place the version in Coding.version instead',
      ]);
    });

    it('does not rewrite legitimate ValueSet binding messages or versioned profile canonicals', () => {
      const bindingMessage = 'Code is not in ValueSet http://hl7.org/fhir/ValueSet/observation-category';
      const profileMessage = 'Unable to resolve profile http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient|6.1.0';
      const result = applyAdvisorRules([
        issue({ message: bindingMessage }),
        issue({ message: profileMessage }),
      ], CANONICAL_URL_SANITY_RULES);

      expect(result.overriddenCount).toBe(0);
      expect(result.resultIssues.map(item => item.message)).toEqual([bindingMessage, profileMessage]);
    });

    it('normalizes https:// SNOMED CT and HL7 canonical URIs to http://', () => {
      expect(normalizeCanonicalUrl('https://snomed.info/sct')).toMatchObject({
        normalized: 'http://snomed.info/sct',
        wasNormalized: true,
      });
      expect(normalizeCanonicalUrl('https://terminology.hl7.org/CodeSystem/observation-category')).toMatchObject({
        normalized: 'http://terminology.hl7.org/CodeSystem/observation-category',
        wasNormalized: true,
      });
      expect(normalizeCanonicalUrl('https://hl7.org/fhir/administrative-gender')).toMatchObject({
        normalized: 'http://hl7.org/fhir/administrative-gender',
        wasNormalized: true,
      });
      expect(normalizeCanonicalUrl('http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient|6.1.0')).toEqual({
        normalized: 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient|6.1.0',
        wasNormalized: false,
      });
    });

    it('flags and normalizes DACH (DE, CH, AT) protocol mismatches and trailing slashes without altering ig.fhir.de', () => {
      const dachResult = applyAdvisorRules([
        issue({ message: 'Unknown code system https://fhir.de/CodeSystem/bfarm/icd-10-gm' }),
        issue({ message: 'Unknown profile http://fhir.kbv.de/StructureDefinition/KBV_PR_ERP_Bundle' }),
        issue({ message: 'Unknown profile http://gematik.de/fhir/isik/StructureDefinition/ISiKPatient' }),
        issue({ message: 'Unknown profile https://fhir.ch/ig/ch-core/StructureDefinition/ch-core-patient' }),
        issue({ message: 'Unknown code system http://termgit.elga.gv.at/CodeSystem/hl7-at-medikationartanwendung' }),
        issue({ message: 'Unresolved profile https://ig.fhir.de/igs/medication/StructureDefinition/DosageDgMP' }),
      ], CANONICAL_URL_SANITY_RULES);

      expect(dachResult.resultIssues.map(item => item.message)).toEqual([
        'Wrong protocol: HL7 Germany fhir.de canonical URIs use http://fhir.de/ rather than https://',
        'Wrong protocol: KBV canonical URIs use https://fhir.kbv.de/ rather than http://',
        'Wrong protocol: gematik canonical URIs use https://gematik.de/fhir/ rather than http://',
        'Wrong protocol: HL7 Switzerland canonical URIs use http://fhir.ch/ig/ rather than https://',
        'Wrong protocol: Austrian ELGA TerminoloGit canonical URIs use https://termgit.elga.gv.at/ rather than http://',
        'Unresolved profile https://ig.fhir.de/igs/medication/StructureDefinition/DosageDgMP',
      ]);

      expect(normalizeCanonicalUrl('https://fhir.de/CodeSystem/bfarm/icd-10-gm/')).toMatchObject({
        normalized: 'http://fhir.de/CodeSystem/bfarm/icd-10-gm',
        wasNormalized: true,
      });
      expect(normalizeCanonicalUrl('http://fhir.de/CodeSystem/ifa/pzn/')).toMatchObject({
        normalized: 'http://fhir.de/CodeSystem/ifa/pzn',
        wasNormalized: true,
      });
      expect(normalizeCanonicalUrl('http://fhir.de/sid/gkv/kvid-10/')).toMatchObject({
        normalized: 'http://fhir.de/sid/gkv/kvid-10',
        wasNormalized: true,
      });
      expect(normalizeCanonicalUrl('http://fhir.kbv.de/StructureDefinition/KBV_PR_ERP_Bundle/')).toMatchObject({
        normalized: 'https://fhir.kbv.de/StructureDefinition/KBV_PR_ERP_Bundle',
        wasNormalized: true,
      });
      expect(normalizeCanonicalUrl('http://gematik.de/fhir/isik/StructureDefinition/ISiKPatient/')).toMatchObject({
        normalized: 'https://gematik.de/fhir/isik/StructureDefinition/ISiKPatient',
        wasNormalized: true,
      });
      expect(normalizeCanonicalUrl('https://fhir.ch/ig/ch-core/StructureDefinition/ch-core-patient/')).toMatchObject({
        normalized: 'http://fhir.ch/ig/ch-core/StructureDefinition/ch-core-patient',
        wasNormalized: true,
      });
      expect(normalizeCanonicalUrl('http://termgit.elga.gv.at/CodeSystem/hl7-at-medikationartanwendung/')).toMatchObject({
        normalized: 'https://termgit.elga.gv.at/CodeSystem/hl7-at-medikationartanwendung',
        wasNormalized: true,
      });
      expect(normalizeCanonicalUrl('http://ig.fhir.de/igs/medication/StructureDefinition/DosageDgMP')).toEqual({
        normalized: 'http://ig.fhir.de/igs/medication/StructureDefinition/DosageDgMP',
        wasNormalized: false,
      });
    });
  });
});
