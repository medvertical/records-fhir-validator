import { describe, expect, it } from 'vitest';
import { TerminologyResourceValidator } from '../terminology-resource-validator';
import { ValueSetCache } from '../valueset-cache';
import { versionedCacheKey } from '../valueset-package-utils';

describe('TerminologyResourceValidator — ValueSet.expansion best-practice', () => {
  const validator = new TerminologyResourceValidator();

  function vsWithExpansion(expansion: any, compose?: any) {
    return {
      resourceType: 'ValueSet',
      url: 'http://example.org/vs',
      status: 'active',
      ...(compose ? { compose } : {}),
      expansion,
    };
  }

  it('flags missing expansion.parameter as a warning', () => {
    const issues = validator.validate(vsWithExpansion({
      timestamp: '2024-01-01',
      identifier: 'urn:uuid:abc',
      contains: [{ system: 'http://example.org/cs|1.0', code: 'a' }],
    }));
    const noParams = issues.filter(i => i.code === 'tx-valueset-expansion-no-parameters');
    expect(noParams).toHaveLength(1);
    expect(noParams[0].severity).toBe('warning');
    expect(noParams[0].path).toBe('ValueSet.expansion');
  });

  it('flags missing expansion.identifier as information', () => {
    const issues = validator.validate(vsWithExpansion({
      parameter: [{ name: 'used-codesystem', valueUri: 'http://example.org/cs|1.0' }],
      contains: [{ system: 'http://example.org/cs|1.0', code: 'a' }],
    }));
    const noIdent = issues.filter(i => i.code === 'tx-valueset-expansion-no-identifier');
    expect(noIdent).toHaveLength(1);
    expect(noIdent[0].severity).toBe('information');
  });

  it('flags an unversioned system without used-codesystem parameter', () => {
    const issues = validator.validate(vsWithExpansion({
      parameter: [{ name: 'profile', valueUri: 'http://hl7.org/fhir/ValueSet/expansion-profile' }],
      identifier: 'urn:uuid:abc',
      contains: [{ system: 'http://loinc.org', code: '80764-4' }],
    }));
    const noVer = issues.filter(i => i.code === 'tx-valueset-expansion-system-no-version');
    expect(noVer).toHaveLength(1);
    expect(noVer[0].severity).toBe('warning');
    expect(noVer[0].message).toContain("'http://loinc.org'");
    expect(noVer[0].message).toContain("'used-codesystem'");
  });

  it('does not flag an unversioned system when used-codesystem declares it', () => {
    const issues = validator.validate(vsWithExpansion({
      parameter: [
        { name: 'used-codesystem', valueUri: 'http://loinc.org|2.78' },
      ],
      identifier: 'urn:uuid:abc',
      contains: [{ system: 'http://loinc.org', code: '80764-4' }],
    }));
    expect(issues.some(i => i.code === 'tx-valueset-expansion-system-no-version')).toBe(false);
  });

  it('does not flag a system that already pins a version inline', () => {
    const issues = validator.validate(vsWithExpansion({
      parameter: [{ name: 'profile', valueUri: 'http://example.org/p' }],
      identifier: 'urn:uuid:abc',
      contains: [{ system: 'http://loinc.org|2.78', code: '80764-4' }],
    }));
    expect(issues.some(i => i.code === 'tx-valueset-expansion-system-no-version')).toBe(false);
  });

  it('reports a system only once even when many contains entries share it', () => {
    const issues = validator.validate(vsWithExpansion({
      parameter: [{ name: 'profile', valueUri: 'http://example.org/p' }],
      identifier: 'urn:uuid:abc',
      contains: [
        { system: 'http://loinc.org', code: 'a' },
        { system: 'http://loinc.org', code: 'b' },
        { system: 'http://loinc.org', code: 'c' },
      ],
    }));
    const noVer = issues.filter(i => i.code === 'tx-valueset-expansion-system-no-version');
    expect(noVer).toHaveLength(1);
  });

  it('does not run when ValueSet has no expansion', () => {
    const issues = validator.validate({
      resourceType: 'ValueSet',
      url: 'http://example.org/vs',
      status: 'active',
    });
    expect(issues.some(i => i.code?.startsWith('tx-valueset-expansion-'))).toBe(false);
  });

  it('flags the parent-filter anchor when it appears as an extra expansion code', () => {
    const issues = validator.validate(vsWithExpansion({
      identifier: 'urn:uuid:abc',
      parameter: [{ name: 'used-codesystem', valueUri: 'http://loinc.org|2.82' }],
      contains: [{ system: 'http://loinc.org', code: '80764-4' }],
    }, {
      include: [{
        system: 'http://loinc.org',
        filter: [{ property: 'parent', op: '=', value: '80764-4' }],
      }],
    }));

    expect(issues).toContainEqual(expect.objectContaining({
      code: 'tx-valueset-expansion-extra-code',
      severity: 'warning',
      path: 'ValueSet.expansion',
    }));
  });

  it('flags compose.include/exclude system URLs that resolve to a ValueSet instead of a CodeSystem', () => {
    const cache = new ValueSetCache();
    cache.sourceContexts.run('R5', () => {
      cache.setValueSetFile(
        versionedCacheKey('http://hl7.org/fhir/ValueSet/FHIR-version', '5.0.0', 'R5'),
        {
          resourceType: 'ValueSet',
          url: 'http://hl7.org/fhir/ValueSet/FHIR-version',
          version: '5.0.0',
          status: 'active',
          compose: { include: [{ system: 'http://hl7.org/fhir/FHIR-version', version: '5.0.0' }] },
        },
      );
      cache.setValueSetFile(
        versionedCacheKey('http://example.org/ValueSet/other', undefined, 'R5'),
        {
          resourceType: 'ValueSet',
          url: 'http://example.org/ValueSet/other',
          status: 'active',
        },
      );
      cache.setCodeSystem('http://hl7.org/fhir/FHIR-version', {
        resourceType: 'CodeSystem',
        url: 'http://hl7.org/fhir/FHIR-version',
        status: 'active',
        content: 'complete',
      });
    });

    const cachedValidator = new TerminologyResourceValidator(cache);
    const issues = cachedValidator.validate({
      resourceType: 'ValueSet',
      url: 'http://example.org/ValueSet/bad',
      status: 'active',
      compose: {
        include: [
          { system: 'http://hl7.org/fhir/ValueSet/FHIR-version', version: '5.0.0' },
          { system: 'http://hl7.org/fhir/FHIR-version', version: '5.0.0' },
        ],
        exclude: [
          { system: 'http://example.org/ValueSet/other' },
        ],
      },
    }, 'R5');

    const vsIssues = issues.filter(i => i.code === 'tx-valueset-compose-system-is-valueset');
    expect(vsIssues).toEqual([
      expect.objectContaining({
        path: 'ValueSet.compose.include[0]',
        severity: 'error',
        message:
          "The system 'http://hl7.org/fhir/ValueSet/FHIR-version' is actually a value set, " +
          "which itself refers to the system 'http://hl7.org/fhir/FHIR-version|5.0.0' so that may be what is intended here",
      }),
      expect.objectContaining({
        path: 'ValueSet.compose.exclude[0]',
        severity: 'error',
        message: "The system 'http://example.org/ValueSet/other' is actually a value set, not a code system",
      }),
    ]);
  });
});
