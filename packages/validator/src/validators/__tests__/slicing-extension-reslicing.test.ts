/**
 * Extension reslicing tests: reslices inherit discriminator evidence (such as
 * extension profile URL) from their parent slice, match at the most-specific
 * leaf slice while still counting toward ancestor slice cardinality, and
 * enforce reslice max-cardinality and child content constraints.
 */

import { describe, expect, it } from 'vitest';
import { SlicingValidator } from '../slicing-validator';
import type { StructureDefinition } from '../../core/structure-definition-types';

const ALT_ID_URL = 'http://hl7.org/fhir/StructureDefinition/auditevent-AlternativeUserID';
const US_NPI_SYSTEM = 'http://hl7.org/fhir/sid/us-npi';
const US_SSN_SYSTEM = 'http://hl7.org/fhir/sid/us-ssn';

function buildExtensionResliceProfile(options: {
  discriminators?: Array<{ type: 'value' | 'pattern'; path: string }>;
  parentMin?: number;
} = {}): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url: 'http://example.org/reslicedextension/StructureDefinition/MyAuditEventProfile',
    version: '0.1.0',
    name: 'MyAuditEventProfile',
    type: 'AuditEvent',
    status: 'active',
    kind: 'resource',
    abstract: false,
    snapshot: {
      element: [
        {
          id: 'AuditEvent.agent.extension',
          path: 'AuditEvent.agent.extension',
          min: 0,
          max: '*',
          slicing: {
            discriminator: options.discriminators ?? [{ type: 'value', path: 'url' }],
            rules: 'open',
            ordered: false,
          },
        },
        {
          id: 'AuditEvent.agent.extension:altid',
          path: 'AuditEvent.agent.extension',
          sliceName: 'altid',
          min: options.parentMin ?? 0,
          max: '*',
          type: [{ code: 'Extension', profile: [ALT_ID_URL] }],
        },
        {
          id: 'AuditEvent.agent.extension:altid/npi',
          path: 'AuditEvent.agent.extension',
          sliceName: 'altid/npi',
          min: 0,
          max: '1',
        },
        {
          id: 'AuditEvent.agent.extension:altid/npi.valueIdentifier',
          path: 'AuditEvent.agent.extension.valueIdentifier',
          min: 1,
          max: '1',
        },
        {
          id: 'AuditEvent.agent.extension:altid/npi.valueIdentifier.system',
          path: 'AuditEvent.agent.extension.valueIdentifier.system',
          min: 1,
          patternUri: US_NPI_SYSTEM,
        },
        {
          id: 'AuditEvent.agent.extension:altid/ssn',
          path: 'AuditEvent.agent.extension',
          sliceName: 'altid/ssn',
          min: 0,
          max: '1',
        },
        {
          id: 'AuditEvent.agent.extension:altid/ssn.valueIdentifier',
          path: 'AuditEvent.agent.extension.valueIdentifier',
          min: 1,
          max: '1',
        },
        {
          id: 'AuditEvent.agent.extension:altid/ssn.valueIdentifier.system',
          path: 'AuditEvent.agent.extension.valueIdentifier.system',
          min: 1,
          patternUri: US_SSN_SYSTEM,
        },
      ],
    },
  };
}

function altIdExtension(system: string, value: string): Record<string, unknown> {
  return {
    url: ALT_ID_URL,
    valueIdentifier: { system, value },
  };
}

describe('extension reslicing inheritance and cardinality', () => {
  const validator = new SlicingValidator();

  it('inherits parent extension url into reslices and reports ambiguity, max-cardinality, and pattern mismatch', async () => {
    const profile = buildExtensionResliceProfile({ parentMin: 2 });
    const elements = [
      altIdExtension(US_NPI_SYSTEM, '12345'),
      altIdExtension(US_SSN_SYSTEM, '67890'),
    ];

    const issues = await validator.validateSlicing(
      elements,
      'AuditEvent.agent.extension',
      profile,
      null,
      'AuditEvent.agent.extension',
      'R5',
      undefined,
      'AuditEvent.agent[0].extension',
    );

    const errors = issues.filter(issue => issue.severity === 'error');
    expect(errors.filter(issue => issue.code === 'profile-slice-ambiguous-match')).toHaveLength(2);
    expect(errors.filter(issue => issue.code === 'profile-slice-max-cardinality')).toEqual([
      expect.objectContaining({
        path: 'AuditEvent.agent[0].extension',
        details: expect.objectContaining({ sliceName: 'altid/npi' }),
      }),
    ]);
    expect(errors.filter(issue => issue.code === 'profile-slice-pattern-mismatch')).toEqual([
      expect.objectContaining({
        path: 'AuditEvent.agent[0].extension[1].valueIdentifier.system',
        details: expect.objectContaining({ sliceName: 'altid/npi' }),
      }),
    ]);
    // Reslice occurrences also satisfy the parent slice's min cardinality (min: 2).
    expect(errors.filter(issue => issue.code === 'profile-slice-min-cardinality')).toHaveLength(0);
    expect(errors).toHaveLength(4);
  });

  it('matches distinguishable leaf reslices without falling back to the parent slice and enforces reslice max', async () => {
    const profile = buildExtensionResliceProfile({
      discriminators: [
        { type: 'value', path: 'url' },
        { type: 'pattern', path: 'valueIdentifier.system' },
      ],
      parentMin: 2,
    });

    const validIssues = await validator.validateSlicing(
      [
        altIdExtension(US_NPI_SYSTEM, '12345'),
        altIdExtension(US_SSN_SYSTEM, '67890'),
      ],
      'AuditEvent.agent.extension',
      profile,
      null,
      'AuditEvent.agent.extension',
      'R5',
    );
    expect(validIssues.filter(issue => issue.severity === 'error')).toHaveLength(0);

    const duplicateNpiIssues = await validator.validateSlicing(
      [
        altIdExtension(US_NPI_SYSTEM, '12345'),
        altIdExtension(US_NPI_SYSTEM, '99999'),
      ],
      'AuditEvent.agent.extension',
      profile,
      null,
      'AuditEvent.agent.extension',
      'R5',
    );
    expect(duplicateNpiIssues.filter(issue => issue.code === 'profile-slice-max-cardinality')).toEqual([
      expect.objectContaining({
        details: expect.objectContaining({ sliceName: 'altid/npi' }),
      }),
    ]);
  });
});
