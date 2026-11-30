import type { ValidationIssue } from '@records-fhir/validation-types';
import { AsyncLocalStorage } from 'node:async_hooks';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { capturedValidationDependencyBasis } from '../validation-dependency-snapshot.js';
import { currentPreparedPackageBasis } from './package-catalog-preparation.js';
import { profileConformanceInputKey } from './profile-conformance-input.js';

type Observation = { live: boolean; parent?: Observation };
const observedInputs = new AsyncLocalStorage<Observation>();

/** A nested evaluation also makes every enclosing verdict depend on the live input. */
export function observeLiveConformanceInput(): void {
  for (let observation = observedInputs.getStore(); observation; observation = observation.parent) {
    observation.live = true;
  }
}

export function observeFHIRPathConformanceInputs(expression: string): void {
  if (observedInputs.getStore()
    && /\\|\b(?:now|today|timeOfDay|memberOf|subsumes|subsumedBy|translate)\b/u.test(expression)) {
    observeLiveConformanceInput();
  }
}

interface ConformanceQuestion {
  profileKey: string;
  fhirVersion: string;
  recursionDepth: number;
  resource: Record<string, unknown>;
  enclosingBundle?: Record<string, unknown>;
  containingResource?: Record<string, unknown>;
  settings?: unknown;
  currentOwner(): object;
}

/** Session-owned verdicts, with no payloads or shared pending work. */
export class ProfileConformanceReuse {
  private readonly verdicts = new BoundedLruCache<string, { verdict: boolean; failureIssues: ValidationIssue[] }>(512);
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
      input.recursionDepth, ...resources.map(resource => this.id(resource)), fingerprint]);
    const stillCurrent = () => activeConformanceBasis() === basis && input.currentOwner() === owner;
    const completed = this.verdicts.get(key);
    return {
      completed: completed?.verdict,
      failureIssues: completed ? structuredClone(completed.failureIssues) : undefined,
      observe: async <T>(run: () => Promise<T>) => {
        const observation = { live: false, parent: observedInputs.getStore() };
        const result = await observedInputs.run(observation, run);
        return {
          result,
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
