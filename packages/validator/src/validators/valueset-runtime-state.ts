import { isDeepStrictEqual } from 'node:util';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import type { UnverifiedBindingDiagnostic } from '../issues/unverified-binding-diagnostic.js';
import type { BindingResolutionEvidence } from './terminology-binding-evidence-context.js';
import { EpochSingleflight } from './epoch-singleflight.js';
import { createEmptyTerminologyDiagnostics } from './valueset-diagnostics.js';
import {
  cloneTerminologyResolutionConfig,
  mergeTerminologyResolutionConfig,
} from './valueset-resolution-config.js';
import {
  DEFAULT_RESOLUTION_CONFIG,
  type CodeBindingOutcome,
  type TerminologyDiagnostics,
  type TerminologyResolutionConfig,
} from './valueset-types.js';

/** Owns mutable ValueSet resolution state independently from runtime components. */
export class ValueSetRuntimeState {
  private currentResolutionConfig = cloneTerminologyResolutionConfig(
    DEFAULT_RESOLUTION_CONFIG,
  );
  private currentTerminologyDiagnostics = createEmptyTerminologyDiagnostics();

  readonly bindingResolutions = new EpochSingleflight<CodeBindingOutcome>();

  /**
   * Why recent bindings stayed unverified, keyed by binding identity. The
   * resolver only returns a tri-state outcome; the issue builder reads the
   * explanation from here when it reports the skip.
   */
  readonly unverifiedBindingDiagnostics = new BoundedLruCache<string, UnverifiedBindingDiagnostic>(2_048);
  readonly bindingResolutionEvidence = new BoundedLruCache<string, BindingResolutionEvidence>(4_096);

  get resolutionConfig(): TerminologyResolutionConfig {
    return this.currentResolutionConfig;
  }

  get terminologyDiagnostics(): TerminologyDiagnostics {
    return this.currentTerminologyDiagnostics;
  }

  updateResolutionConfig(
    config: Partial<TerminologyResolutionConfig>,
  ): { config: TerminologyResolutionConfig; changed: boolean } {
    const next = mergeTerminologyResolutionConfig(
      this.currentResolutionConfig,
      config,
    );
    if (isDeepStrictEqual(this.currentResolutionConfig, next)) {
      return { config: this.currentResolutionConfig, changed: false };
    }
    this.currentResolutionConfig = next;
    return { config: this.currentResolutionConfig, changed: true };
  }

  getResolutionConfigSnapshot(): TerminologyResolutionConfig {
    return cloneTerminologyResolutionConfig(this.currentResolutionConfig);
  }

  advanceBindingResolutionEpoch(): void {
    this.bindingResolutions.advanceEpoch();
  }

  resetTerminologyDiagnostics(): void {
    this.currentTerminologyDiagnostics = createEmptyTerminologyDiagnostics();
    this.unverifiedBindingDiagnostics.clear();
    this.bindingResolutionEvidence.clear();
  }
}
