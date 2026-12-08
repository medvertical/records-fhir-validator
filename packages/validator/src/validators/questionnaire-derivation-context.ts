import { AsyncLocalStorage } from 'node:async_hooks';

export type QuestionnaireLookup = (canonical: string) => Record<string, unknown> | null | undefined;

const questionnaireLookupStorage = new AsyncLocalStorage<QuestionnaireLookup>();

/**
 * Bind a Questionnaire lookup for the duration of a validation pass so
 * `Questionnaire.derivedFrom` checks can resolve registered base
 * Questionnaires without threading extra parameters through shared executors.
 */
export function withQuestionnaireLookup<T>(
  lookup: QuestionnaireLookup,
  fn: () => T,
): T {
  return questionnaireLookupStorage.run(lookup, fn);
}

export function getScopedQuestionnaireLookup(): QuestionnaireLookup | undefined {
  return questionnaireLookupStorage.getStore();
}
