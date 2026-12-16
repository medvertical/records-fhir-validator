import { describe, expect, it } from 'vitest';
import { validationFailureMetadata } from './validation-execution-failure.js';

describe('validationFailureMetadata', () => {
  it('captures safe source and compiled dist origins without leaking error messages', () => {
    const err = new Error('Sensitive https://example.test/Patient/123');
    err.stack = [
      'Error: Sensitive https://example.test/Patient/123',
      '    at executeBatch (file:///app/packages/validator/dist/core/batch-validator.js:202:11)',
    ].join('\n');

    expect(validationFailureMetadata(err)).toEqual({
      failureKind: 'unknown',
      failureOrigin: 'core/batch-validator.js:202',
    });
  });

  it('captures server dist origins for worker errors', () => {
    const err = new TypeError('Bad input');
    err.stack = [
      'TypeError: Bad input',
      '    at processPage (file:///app/dist/server/services/validation/bulk/worker.js:88:5)',
    ].join('\n');

    expect(validationFailureMetadata(err)).toEqual({
      failureKind: 'type',
      failureOrigin: 'services/validation/bulk/worker.js:88',
    });
  });
});
