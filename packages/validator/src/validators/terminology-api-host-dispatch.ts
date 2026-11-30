import { AsyncLocalStorage } from 'node:async_hooks';
import type { ProfileSourceContext } from '../persistence/profile-source.js';
import type { CodeSystemValidationResult, RemoteValueSetValidationResult, SubsumptionOutcome } from './terminology-api-types.js';
import type { ValueSetExpansionProvenance } from './terminology-binding-evidence-context.js';
import type { TerminologyResolutionConfig, TerminologyServerOverride, ValueSet } from './valueset-types.js';
import { currentPinnedCanonicalSource, type PinnedCanonicalSource } from '../package/canonical-pin-scope.js';

export interface RemoteValueSetExpansionWithProvenance {
  codes: Set<string>;
  provenance?: ValueSetExpansionProvenance;
}

export interface TerminologyApiOperations {
  expandValueSet(valueSetUrl: string, override?: TerminologyServerOverride): Promise<Set<string> | null>;
  expandValueSetResource(valueSetUrl: string): Promise<ValueSet | null>;
  expandValueSetWithProvenance(
    valueSetUrl: string,
    override?: TerminologyServerOverride,
  ): Promise<RemoteValueSetExpansionWithProvenance | null>;
  validateCode(code: string, system: string | undefined, valueSetUrl: string,
    bindingStrength?: 'required' | 'extensible' | 'preferred' | 'example', override?: TerminologyServerOverride,
    codeSystemVersion?: string): Promise<boolean>;
  validateCodeAttempt(code: string, system: string | undefined, valueSetUrl: string,
    bindingStrength?: 'required' | 'extensible' | 'preferred' | 'example', override?: TerminologyServerOverride,
    codeSystemVersion?: string, valueSet?: ValueSet): Promise<RemoteValueSetValidationResult>;
  validateCodeInCodeSystem(code: string, system: string, display?: string, override?: TerminologyServerOverride,
    codeSystemVersion?: string, displayLanguage?: string): Promise<CodeSystemValidationResult>;
  subsumes(system: string, codeA: string, codeB: string, override?: TerminologyServerOverride): Promise<SubsumptionOutcome>;
  isValueSetNotResolvable(valueSetUrl: string, override?: TerminologyServerOverride, system?: string, codeSystemVersion?: string): boolean;
}
export type TerminologyApiMethod = keyof TerminologyApiOperations;
export type TerminologyApiRequest<M extends TerminologyApiMethod = TerminologyApiMethod> = {
  method: M;
  config: TerminologyResolutionConfig;
  context?: Readonly<ProfileSourceContext>;
  canonicalPin?: PinnedCanonicalSource;
  args: Parameters<TerminologyApiOperations[M]>;
};
export type TerminologyApiResult<M extends TerminologyApiMethod> = ReturnType<TerminologyApiOperations[M]>;
export interface TerminologyApiHost {
  execute<M extends TerminologyApiMethod>(request: TerminologyApiRequest<M>): TerminologyApiResult<M>;
}

const host = new AsyncLocalStorage<TerminologyApiHost>();

/** CPU isolates share the embedding process's remote budgets, caches and failure state. */
export function withTerminologyApiHost<T>(adapter: TerminologyApiHost, run: () => T): T {
  return host.run(adapter, run);
}

export function withoutTerminologyApiHost<T>(run: () => T): T { return host.exit(run); }

export function dispatchTerminologyApi<M extends TerminologyApiMethod>(
  method: M, config: TerminologyResolutionConfig, context: Readonly<ProfileSourceContext> | undefined,
  args: Parameters<TerminologyApiOperations[M]>,
): { value: TerminologyApiResult<M> } | undefined {
  const adapter = host.getStore();
  return adapter ? { value: adapter.execute({ method, config, context, args, canonicalPin: currentPinnedCanonicalSource() }) } : undefined;
}
