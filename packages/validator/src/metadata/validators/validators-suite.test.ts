import { VersionIdValidator } from './version-id-validator.js';
import { describe, expect, it } from 'vitest';

describe("version-id-validator", () => {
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
});

describe("version-id-validator-opaque", () => {
  const validator = new VersionIdValidator();

  describe('opaque FHIR version identifiers', () => {
    it.each(['0', '1', '10001', '1729000000000', '9'.repeat(64), '-', '.', '---...',
      '550e8400-e29b-41d4-a716-446655440000'])('accepts the valid identifier %s without interpreting its shape', versionId => {
      expect(validator.validateFormat(versionId, 'Patient')).toEqual([]);
      expect(validator.validateConsistency({ resourceType: 'Patient', id: versionId,
        meta: { versionId, lastUpdated: '2026-10-01T00:00:00Z' } }, 'Patient')).toEqual([]);
    });

    it.each(['bad/version', 'space inside', '1\n', '1\r', 'ä', 'x'.repeat(65), 'W/"1"'])('rejects invalid FHIR id syntax %j', versionId => {
      expect(validator.validateFormat(versionId, 'Patient')).toEqual([
        expect.objectContaining({ code: 'metadata-version-id-invalid-format', severity: 'error', path: 'meta.versionId' }),
      ]);
    });

    it.each([null, undefined, 1, {}, []])('rejects a non-string identifier %j', versionId => {
      expect(validator.validateFormat(versionId, 'Patient')).toEqual([
        expect.objectContaining({ code: 'metadata-version-id-invalid-type', severity: 'error' }),
      ]);
    });

    it.each(['', '   '])('rejects an empty identifier %j', versionId => {
      expect(validator.validateFormat(versionId, 'Patient')).toEqual([
        expect.objectContaining({ code: 'metadata-version-id-empty', severity: 'error' }),
      ]);
    });
  });
});
