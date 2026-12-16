import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { HAPI_MESSAGE_ID_TO_RECORDS_CODES, resolveHapiMessageIdCodes } from '../hapi-message-id-map.js';
import { ValidationCodes } from '../../issues/codes/index.js';

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** HAPI messages describing behaviour Records deliberately does not reproduce. */
const NO_RECORDS_EQUIVALENT = new Set([
  // Records validates every declared profile of a contained resource instead of refusing.
  'BUNDLE_BUNDLE_ENTRY_MULTIPLE_PROFILES',
  'Terminology_TX_Coding_Count',
]);

/** messageIds referenced by the pinned gematik RefV 2.16.6 config.yaml transformations. */
const REFV_REFERENCED_MESSAGE_IDS = [
  'Reference_REF_CantMatchChoice',
  'Terminology_PassThrough_TX_Message',
  'Terminology_TX_Confirm_4a',
  'Terminology_TX_NoValid_12',
  'Validation_VAL_Profile_Minimum',
  'Validation_VAL_Profile_Minimum_SLICE',
  'Validation_VAL_Profile_NotSlice',
  '_DT_Fixed_Wrong',
];

function collectEmittedCodes(dir: string, out: Set<string>): Set<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__') collectEmittedCodes(full, out);
      continue;
    }
    if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) continue;
    for (const match of readFileSync(full, 'utf8').matchAll(/code: ['"]([a-z][a-z0-9-]+)['"]/g)) {
      out.add(match[1]!);
    }
  }
  return out;
}

const knownCodes = collectEmittedCodes(SRC_ROOT, new Set(Object.keys(ValidationCodes)));

function matchesKnownCode(mapped: string): boolean {
  // Pack transforms compare `issue.code === code || issue.code.startsWith(code)`.
  return [...knownCodes].some(code => code === mapped || code.startsWith(mapped));
}

describe('HAPI messageId → Records code map', () => {
  it.each(Object.entries(HAPI_MESSAGE_ID_TO_RECORDS_CODES).filter(([id]) => !NO_RECORDS_EQUIVALENT.has(id)))(
    '%s names at least one code the validator emits',
    (_messageId, codes) => {
      expect(codes.filter(matchesKnownCode)).not.toEqual([]);
    },
  );

  it.each(REFV_REFERENCED_MESSAGE_IDS)('maps RefV-referenced %s to emitted codes', messageId => {
    const resolved = resolveHapiMessageIdCodes(messageId);
    expect(resolved.length).toBeGreaterThan(1);
    expect(resolved.slice(1).some(matchesKnownCode)).toBe(true);
  });

  it('maps required-binding failures to the binding codes Records produces', () => {
    for (const messageId of ['Terminology_TX_Confirm_4a', 'Terminology_TX_NoValid_12', 'Terminology_TX_NoValid_1_CC']) {
      expect(resolveHapiMessageIdCodes(messageId)).toContain('terminology-binding-required');
    }
    expect(resolveHapiMessageIdCodes('Validation_VAL_Profile_Minimum_SLICE')).toContain('profile-slice-min-cardinality');
    expect(resolveHapiMessageIdCodes('_DT_Fixed_Wrong')).toContain('profile-fixed-value-mismatch');
  });
});
