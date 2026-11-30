import { describe, expect, it } from 'vitest';
import { VersionIdValidator } from './version-id-validator.js';

describe('opaque source version identifiers', () => {
  const validator = new VersionIdValidator();
  it.each(['0', '10001', '1729000000000', '---', '...', 'same-id', 'a'.repeat(64)])(
    'accepts syntactically valid identifier %s without inferring its meaning', versionId => {
      expect(validator.validateFormat(versionId, 'Patient')).toEqual([]);
      expect(validator.validateConsistency({ resourceType: 'Patient', id: versionId,
        meta: { versionId, lastUpdated: '2026-11-09T10:00:00+01:00' } }, 'Patient')).toEqual([]);
    });
  it.each(['bad/version', 'with space', 'a'.repeat(65)])('retains the FHIR id syntax error for %s', versionId => {
    expect(validator.validateFormat(versionId, 'Patient')).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'metadata-version-id-invalid-format', severity: 'error' }),
    ]));
  });
});
