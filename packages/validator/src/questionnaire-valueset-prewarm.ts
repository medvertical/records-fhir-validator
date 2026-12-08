import { logger } from './logger.js';
import { validationFailureMetadata } from './utils/validation-execution-failure.js';
import { terminologyTargetMetadata } from './utils/sensitive-logging-metadata.js';
import type { ValueSetCache } from './validators/valueset-cache.js';
import { versionedCacheKey } from './validators/valueset-package-utils.js';

type ValueSetLoader = (url: string) => Promise<unknown>;
type FhirVersion = 'R4' | 'R5' | 'R6';

const unresolvedQuestionnaireValueSets = new WeakMap<object, Set<string>>();

export function markQuestionnaireValueSetUnresolved(cache: object, url: string): void {
  let set = unresolvedQuestionnaireValueSets.get(cache);
  if (!set) {
    set = new Set<string>();
    unresolvedQuestionnaireValueSets.set(cache, set);
  }
  set.add(url);
}

export function isQuestionnaireValueSetUnresolved(cache: object, url: string): boolean {
  return unresolvedQuestionnaireValueSets.get(cache)?.has(url) ?? false;
}

export function clearUnresolvedQuestionnaireValueSets(cache: object): void {
  unresolvedQuestionnaireValueSets.delete(cache);
}

export function collectQuestionnaireAnswerValueSets(
  questionnaire: unknown,
): string[] {
  const root = asRecord(questionnaire);
  if (!root) return [];

  const urls = new Set<string>();
  const pending: unknown[] = [root.item];
  const visitedArrays = new WeakSet<unknown[]>();

  while (pending.length > 0) {
    const items = pending.pop();
    if (!Array.isArray(items) || visitedArrays.has(items)) continue;
    visitedArrays.add(items);

    for (const item of items) {
      const candidate = asRecord(item);
      if (!candidate) continue;
      if (
        typeof candidate.answerValueSet === 'string'
        && candidate.answerValueSet.length > 0
      ) {
        urls.add(candidate.answerValueSet);
      }
      if (Array.isArray(candidate.extension)) {
        for (const rawExt of candidate.extension) {
          const ext = asRecord(rawExt);
          if (ext?.url !== 'http://hl7.org/fhir/StructureDefinition/questionnaire-unitValueSet') continue;
          const unitVs = typeof ext.valueCanonical === 'string' ? ext.valueCanonical
            : (typeof ext.valueUri === 'string' ? ext.valueUri : undefined);
          if (unitVs && unitVs.length > 0) urls.add(unitVs);
        }
      }
      pending.push(candidate.item);
    }
  }

  return [...urls];
}

export async function prewarmQuestionnaireAnswerValueSets(
  questionnaire: unknown,
  loadValueSet: ValueSetLoader,
  cache?: ValueSetCache,
  fhirVersion?: FhirVersion,
): Promise<void> {
  for (const url of collectQuestionnaireAnswerValueSets(questionnaire)) {
    try {
      await loadValueSet(url);
    } catch (error: unknown) {
      logger.debug(
        '[QuestionnaireValueSetPrewarm] Could not prewarm ValueSet',
        {
          ...terminologyTargetMetadata(url),
          ...validationFailureMetadata(error),
        },
      );
    }
    if (cache && !url.startsWith('#')) {
      recordPrewarmResolutionStatus(cache, url, fhirVersion);
    }
  }
}

function recordPrewarmResolutionStatus(
  cache: ValueSetCache,
  url: string,
  fhirVersion?: FhirVersion,
): void {
  const [baseUrl, requestedVersion] = url.split('|');
  const resolved = cache.sourceContexts.run(fhirVersion, () => {
    const scopedKey = versionedCacheKey(baseUrl, requestedVersion || undefined, fhirVersion);
    return Boolean(
      cache.getExpandedCodesForMembership(url)?.size
      || cache.getExpandedCodesForMembership(baseUrl)?.size
      || cache.getValueSetFile(scopedKey)
      || cache.getValueSetFile(url)
      || cache.getValueSetFile(baseUrl),
    );
  });
  if (resolved) {
    unresolvedQuestionnaireValueSets.get(cache)?.delete(url);
  } else {
    markQuestionnaireValueSetUnresolved(cache, url);
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}
