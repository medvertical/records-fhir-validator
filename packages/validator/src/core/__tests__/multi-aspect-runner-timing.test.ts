import { describe, expect, it, vi } from 'vitest';

import { createMultiAspectRunner } from '../multi-aspect-runner.js';
import type { AspectResult } from '../multi-aspect-types.js';

describe('multi-aspect elapsed time', () => {
  it.each([false, true])('stays non-negative across a wall-clock rollback; validator failure=%s', async fails => {
    let wallClock = 2_000;
    vi.spyOn(Date, 'now').mockImplementation(() => wallClock);
    const collectedAspects: AspectResult[] = [];
    const run = createMultiAspectRunner({
      advisorRules: [], aspectSeverityFor: () => undefined,
      bestPracticeSeverity: 'warning', collectedAspects, fhirVersion: 'R4',
      forPublication: false, profileUrl: 'http://hl7.org/fhir/StructureDefinition/Patient',
      strictness: 'standard', throwIfStopped: () => {},
    });
    try {
      await run('structural', async () => {
        wallClock = 1_000;
        if (fails) throw new Error('Synthetic validator failure');
        return [{ aspect: 'structural', severity: 'warning', code: 'timing-control', message: 'Timing control' }];
      });

      expect(Date.now()).toBe(1_000);
      expect(collectedAspects).toHaveLength(1);
      const result = collectedAspects[0];
      expect(Number.isFinite(result.validationTime)).toBe(true);
      expect(result.validationTime).toBeGreaterThanOrEqual(0);
      expect(result.isValid).toBe(!fails);
      expect(result.issues).toEqual(expect.arrayContaining([expect.objectContaining(fails
        ? { code: 'internal-error', severity: 'error', message: 'Synthetic validator failure' }
        : { code: 'timing-control', severity: 'warning', message: 'Timing control' })]));
    } finally {
      vi.restoreAllMocks();
    }
  });
});
