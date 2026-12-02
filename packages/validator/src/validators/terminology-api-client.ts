import { markValidationDependencyUnattested } from '../validation-dependency-snapshot.js';
import { observeLiveConformanceInput } from '../core/profile-conformance-reuse.js';
import {
  dispatchTerminologyApi,
  hasTerminologyApiHost,
  type RemoteValueSetExpansionWithProvenance,
  type TerminologyApiOperations,
} from './terminology-api-host-dispatch.js';
import { getConfiguredTerminologyProvider } from '../terminology/terminology-provider.js';
/**
 * HTTP client facade for terminology server operations.
 */

import { TerminologyApiClientRuntime } from './terminology-api-client-runtime.js';
import type {
  CodeSystemValidationResult,
  RemoteValueSetValidationOutcome,
  RemoteValueSetValidationResult,
  SubsumptionOutcome,
} from './terminology-api-types.js';
import type { TerminologyCircuitBreakerRegistry } from './terminology-circuit-breakers.js';
import { validateCodeSystemRemotely } from './terminology-code-system-validation-operation.js';
import type { TerminologyOperationCache } from './terminology-operation-cache.js';
import type { TerminologyRequestBroker } from './terminology-request-broker.js';
import { executeRemoteSubsumption } from './terminology-subsumption-operation.js';
import {
  executeRemoteValueSetExpansion,
  executeRemoteValueSetExpansionWithProvenance,
  executeRemoteValueSetResourceExpansion,
  isRemoteValueSetNotResolvable,
  validateCodeAgainstRemoteValueSet,
} from './terminology-valueset-operations.js';
import type { ValueSetCache } from './valueset-cache.js';
import { canDelegateCodeValidation } from './valueset-delegation-policy.js';
import type {
  TerminologyResolutionConfig,
  TerminologyServerOverride,
  ValueSet,
} from './valueset-types.js';

export type {
  CodeSystemValidationIssue,
  CodeSystemValidationResult,
  SubsumptionOutcome,
} from './terminology-api-types.js';
export { isSnomedNationalExtensionCode } from './terminology-code-system-result.js';

export class TerminologyApiClient implements TerminologyApiOperations {
  private readonly runtime: TerminologyApiClientRuntime;

  constructor(
    config: TerminologyResolutionConfig,
    private readonly cache?: ValueSetCache,
    operationCache?: TerminologyOperationCache,
    circuitBreakers?: TerminologyCircuitBreakerRegistry,
    requestBroker?: TerminologyRequestBroker,
  ) {
    this.runtime = new TerminologyApiClientRuntime(
      config,
      cache,
      operationCache,
      circuitBreakers,
      requestBroker,
    );
  }

  setConfig(config: TerminologyResolutionConfig): void {
    this.runtime.setConfig(config);
  }

  async expandValueSet(
    valueSetUrl: string,
    override?: TerminologyServerOverride,
  ): Promise<Set<string> | null> {
    markValidationDependencyUnattested('Online terminology does not attest an immutable dataset for this comparison.');
    observeLiveConformanceInput();
    const delegated = dispatchTerminologyApi('expandValueSet', this.runtime.getConfig(), this.cache?.sourceContexts.context(), [valueSetUrl, override]);
    if (delegated) return delegated.value;
    return executeRemoteValueSetExpansion(
      this.runtime.valueSetOperationsContext(),
      valueSetUrl,
      override,
    );
  }

  async expandValueSetWithProvenance(
    valueSetUrl: string,
    override?: TerminologyServerOverride,
  ): Promise<RemoteValueSetExpansionWithProvenance | null> {
    markValidationDependencyUnattested('Online terminology does not attest an immutable dataset for this comparison.');
    observeLiveConformanceInput();
    const delegated = dispatchTerminologyApi(
      'expandValueSetWithProvenance',
      this.runtime.getConfig(),
      this.cache?.sourceContexts.context(),
      [valueSetUrl, override],
    );
    if (delegated) return delegated.value;
    return executeRemoteValueSetExpansionWithProvenance(
      this.runtime.valueSetOperationsContext(),
      valueSetUrl,
      override,
    );
  }

  async expandValueSetResource(valueSetUrl: string): Promise<ValueSet | null> {
    const config = this.runtime.getConfig();
    const hasHostOrProvider = hasTerminologyApiHost() || Boolean(getConfiguredTerminologyProvider(config));
    if (config.strategy === 'local-only' || (!config.serverUrl && !hasHostOrProvider) || config.serverDelegation?.expandValueSets === false) return null;
    markValidationDependencyUnattested('Online terminology does not attest an immutable dataset for this comparison.');
    observeLiveConformanceInput();
    const delegated = dispatchTerminologyApi('expandValueSetResource', config, this.cache?.sourceContexts.context(), [valueSetUrl]);
    return delegated ? delegated.value : executeRemoteValueSetResourceExpansion(this.runtime.valueSetOperationsContext(), valueSetUrl);
  }

  async validateCode(
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    bindingStrength?: 'required' | 'extensible' | 'preferred' | 'example',
    override?: TerminologyServerOverride,
    codeSystemVersion?: string,
  ): Promise<boolean> {
    markValidationDependencyUnattested('Online terminology does not attest an immutable dataset for this comparison.');
    observeLiveConformanceInput();
    const delegated = dispatchTerminologyApi('validateCode', this.runtime.getConfig(), this.cache?.sourceContexts.context(),
      [code, system, valueSetUrl, bindingStrength, override, codeSystemVersion]);
    if (delegated) return delegated.value;
    const result = await validateCodeAgainstRemoteValueSet(
      this.runtime.valueSetOperationsContext(),
      { code, system, valueSetUrl, bindingStrength, override, codeSystemVersion },
    );
    return result.accepted;
  }

  async validateCodeOutcome(
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    bindingStrength?: 'required' | 'extensible' | 'preferred' | 'example',
    override?: TerminologyServerOverride,
    codeSystemVersion?: string,
    valueSet?: import('./valueset-types.js').ValueSet,
  ): Promise<RemoteValueSetValidationOutcome> {
    const result = await this.validateCodeAttempt(
      code, system, valueSetUrl, bindingStrength, override, codeSystemVersion, valueSet,
    );
    return result.outcome;
  }

  /** The outcome together with why the server left it undecided, for binding diagnostics. */
  async validateCodeAttempt(
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    bindingStrength?: 'required' | 'extensible' | 'preferred' | 'example',
    override?: TerminologyServerOverride,
    codeSystemVersion?: string,
    valueSet?: import('./valueset-types.js').ValueSet,
  ): Promise<RemoteValueSetValidationResult> {
    markValidationDependencyUnattested('Online terminology does not attest an immutable dataset for this comparison.');
    observeLiveConformanceInput();
    const delegated = dispatchTerminologyApi('validateCodeAttempt', this.runtime.getConfig(), this.cache?.sourceContexts.context(),
      [code, system, valueSetUrl, bindingStrength, override, codeSystemVersion, valueSet]);
    if (delegated) return delegated.value;
    return validateCodeAgainstRemoteValueSet(
      this.runtime.valueSetOperationsContext(),
      { code, system, valueSetUrl, bindingStrength, override, codeSystemVersion, valueSet },
    );
  }

  isValueSetNotResolvable(
    valueSetUrl: string,
    override?: TerminologyServerOverride,
    system?: string,
    codeSystemVersion?: string,
  ): boolean {
    const delegated = dispatchTerminologyApi('isValueSetNotResolvable', this.runtime.getConfig(), this.cache?.sourceContexts.context(),
      [valueSetUrl, override, system, codeSystemVersion]);
    if (delegated) return delegated.value;
    return isRemoteValueSetNotResolvable(
      this.runtime.valueSetOperationsContext(),
      valueSetUrl,
      override,
      system,
      codeSystemVersion,
    );
  }

  async validateCodeInCodeSystem(
    code: string,
    system: string,
    display?: string,
    override?: TerminologyServerOverride,
    codeSystemVersion?: string,
    displayLanguage?: string,
  ): Promise<CodeSystemValidationResult> {
    markValidationDependencyUnattested('Online terminology does not attest an immutable dataset for this comparison.');
    observeLiveConformanceInput();
    const delegated = dispatchTerminologyApi('validateCodeInCodeSystem', this.runtime.getConfig(), this.cache?.sourceContexts.context(),
      [code, system, display, override, codeSystemVersion, displayLanguage]);
    if (delegated) return delegated.value;
    if (!canDelegateCodeValidation(this.runtime.getConfig())) return {
      valid: true,
      reason: 'delegation-disabled',
      message: 'CodeSystem membership was not verified because terminology code validation delegation is disabled.',
    };
    return validateCodeSystemRemotely(
      this.runtime.codeSystemValidationContext(),
      code,
      system,
      display,
      override,
      codeSystemVersion,
      displayLanguage,
    );
  }

  async subsumes(
    system: string,
    codeA: string,
    codeB: string,
    override?: TerminologyServerOverride,
  ): Promise<SubsumptionOutcome> {
    markValidationDependencyUnattested('Online terminology does not attest an immutable dataset for this comparison.');
    observeLiveConformanceInput();
    const delegated = dispatchTerminologyApi('subsumes', this.runtime.getConfig(), this.cache?.sourceContexts.context(), [system, codeA, codeB, override]);
    if (delegated) return delegated.value;
    return executeRemoteSubsumption(
      this.runtime.subsumptionContext(),
      { codeA, codeB, system, override },
    );
  }

  async isSubsumedBy(
    system: string,
    child: string,
    parent: string,
    override?: TerminologyServerOverride,
  ): Promise<boolean> {
    const outcome = await this.subsumes(system, parent, child, override);
    return outcome === 'subsumes' || outcome === 'equivalent';
  }
}
