import type { ProfileSourceContext } from '../persistence/profile-source.js';
import type { CodeSystemValidationResult, RemoteValueSetValidationResult, SubsumptionOutcome } from './terminology-api-types.js';
import type { ValueSetExpansionProvenance } from './terminology-binding-evidence-context.js';
import type { TerminologyResolutionConfig, TerminologyServerOverride, ValueSet } from './valueset-types.js';
import type { PinnedCanonicalSource } from '../package/canonical-pin-scope.js';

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
