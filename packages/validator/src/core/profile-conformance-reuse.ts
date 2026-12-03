import type { ValidationIssue } from '@records-fhir/validation-types';
import { AsyncLocalStorage } from 'node:async_hooks';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { capturedValidationDependencyBasis } from '../validation-dependency-snapshot.js';
import { currentPreparedPackageBasis } from './package-catalog-preparation.js';
import { profileConformanceInputKey } from './profile-conformance-input.js';

type Observation = { live: boolean; parent?: Observation };
const observedInputs = new AsyncLocalStorage<Observation>();
const activeQuestionKeys = new AsyncLocalStorage<ReadonlySet<string>>();

/** A nested evaluation also makes every enclosing verdict depend on the live input. */
export function observeLiveConformanceInput(): void {
  for (let observation = observedInputs.getStore(); observation; observation = observation.parent) {
    observation.live = true;
  }
}

export function observeFHIRPathConformanceInputs(expression: string): void {
  const withoutStrings = expression.replace(/'(?:\\.|[^'\\])*'/g, "''");
  if (observedInputs.getStore()
    && /\\|\b(?:now|today|timeOfDay|memberOf|subsumes|subsumedBy|translate)\b/u.test(withoutStrings)) {
    observeLiveConformanceInput();
  }
}

interface ConformanceQuestion {
  profileKey: string;
  fhirVersion: string;
  recursionDepth?: number;
  resource: Record<string, unknown>;
  enclosingBundle?: Record<string, unknown>;
  containingResource?: Record<string, unknown>;
  settings?: unknown;
  currentOwner(): object;
}

/** Session-owned verdicts, with bounded coalescing for identical offline questions. */
export class ProfileConformanceReuse {
  private readonly verdicts = new BoundedLruCache<string, { verdict: boolean; failureIssues: ValidationIssue[] }>(512);
  private readonly pending = new Map<string, Promise<void>>();
  private readonly identities = new WeakMap<object, number>();
  private nextIdentity = 1;

  private id(value: object | undefined): number {
    if (!value) return 0;
    const known = this.identities.get(value);
    if (known !== undefined) return known;
    const next = this.nextIdentity++;
    this.identities.set(value, next);
    return next;
  }

  question(input: ConformanceQuestion) {
    const basis = activeConformanceBasis();
    if (!basis || input.profileKey.length > 2_048) return undefined;
    const owner = input.currentOwner();
    const resources = [input.resource, input.enclosingBundle, input.containingResource];
    const inputs = [...resources, input.settings];
    const fingerprint = profileConformanceInputKey(inputs);
    if (!fingerprint) return undefined;
    const key = JSON.stringify([this.id(basis), this.id(owner), input.profileKey, input.fhirVersion,
      ...resources.map(resource => this.id(resource)), fingerprint]);
    const stillCurrent = () => activeConformanceBasis() === basis && input.currentOwner() === owner;
    const completed = this.verdicts.get(key);
    const activeKeys = activeQuestionKeys.getStore();
    const waitForPending = !completed && this.pending.has(key) && !activeKeys?.has(key)
      ? async (): Promise<{ completed: boolean; failureIssues: ValidationIssue[] } | undefined> => {
          while (true) {
            const inflight = this.pending.get(key);
            if (!inflight) break;
            await inflight;
            const settled = this.verdicts.get(key);
            if (settled && stillCurrent() && profileConformanceInputKey(inputs) === fingerprint) {
              return { completed: settled.verdict, failureIssues: structuredClone(settled.failureIssues) };
            }
            if (!stillCurrent() || profileConformanceInputKey(inputs) !== fingerprint) {
              return undefined;
            }
          }
          return undefined;
        }
      : undefined;
    return {
      completed: completed?.verdict,
      failureIssues: completed ? structuredClone(completed.failureIssues) : undefined,
      waitForPending,
      observe: async <T>(run: () => Promise<T>) => {
        const observation = { live: false, parent: observedInputs.getStore() };
        const shouldTrackPending = !activeKeys?.has(key) && !this.pending.has(key);
        let finish: (() => void) | undefined;
        let runPromise: Promise<T>;
        if (shouldTrackPending) {
          let resolvePending!: () => void;
          const pendingPromise = new Promise<void>(resolve => {
            resolvePending = resolve;
          });
          this.pending.set(key, pendingPromise);
          const nextActiveKeys = new Set(activeKeys);
          nextActiveKeys.add(key);
          let finished = false;
          finish = () => {
            if (finished) return;
            finished = true;
            if (this.pending.get(key) === pendingPromise) {
              this.pending.delete(key);
            }
            resolvePending();
          };
          runPromise = activeQuestionKeys.run(nextActiveKeys, () => observedInputs.run(observation, run));
        } else {
          runPromise = observedInputs.run(observation, run);
        }
        let result: T;
        try {
          result = await runPromise;
        } catch (error) {
          finish?.();
          throw error;
        }
        return {
          result,
          finish,
          remember: (verdict: boolean, failureIssues: ValidationIssue[] = []) => {
            if (!observation.live && stillCurrent() && profileConformanceInputKey(inputs) === fingerprint) {
              this.verdicts.set(key, { verdict, failureIssues: structuredClone(failureIssues) });
            }
          },
        };
      },
    };
  }
}

function activeConformanceBasis(): object | undefined {
  return capturedValidationDependencyBasis() ?? currentPreparedPackageBasis();
}
