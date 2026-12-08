import { logger } from '../logger.js';
import type { ValueSetPackageLoader } from './valueset-package-loader.js';
import { type FhirVersion } from './valueset-expansion-cache-key.js';
import type { TerminologyResolutionConfig } from './valueset-types.js';
import {
  TwoPhaseTerminologyExpansion,
  type TwoPhaseLookupResult,
} from './terminology-two-phase-expansion.js';
import { terminologyTargetMetadata } from '../utils/sensitive-logging-metadata.js';

/**
 * Shadow/enforce evaluator for two-phase terminology expansion.
 *
 * Extracted from valueset-validator.ts. Owns the install-time expansion
 * instance plus the shadow-comparison statistics and mismatch logging. By
 * default (when no explicit `twoPhaseExpansion` override is configured),
 * strictly `coverage === 'complete'` local closed ValueSets use the fast-path
 * lookup while `partial`/`none` expansions always defer to authoritative
 * resolution. Explicit `off` (`enabled: false` / `mode: 'off'`), `shadow`,
 * and `enforce` overrides are always honored.
 */

export type TwoPhaseEffectiveMode = 'off' | 'shadow' | 'enforce';

export interface TwoPhaseShadowStats {
  lookups: number;
  hits: number;
  misses: number;
  unknown: number;
  mismatches: number;
  enforced: number;
}

type TwoPhaseConfig =
  | TerminologyResolutionConfig['twoPhaseExpansion']
  | {
    enabled?: boolean;
    mode?: TwoPhaseEffectiveMode;
    logMismatches?: boolean;
  };

export function resolveTwoPhaseMode(config: TwoPhaseConfig): TwoPhaseEffectiveMode {
  if (config === undefined) return 'enforce';
  if (config.enabled === false || config.mode === 'off') return 'off';
  if (config.mode === 'shadow') return 'shadow';
  return 'enforce';
}

export type CompleteExpansionPublisher = (
  valueSetUrl: string,
  fhirVersion: FhirVersion | undefined,
  materialize: () => { codes: Set<string>; valueSetVersion?: string } | undefined,
) => void;

export class TwoPhaseShadowEvaluator {
  private expansion: TwoPhaseTerminologyExpansion;
  private config: TwoPhaseConfig;
  private readonly publishCompleteExpansion?: CompleteExpansionPublisher;
  private stats: TwoPhaseShadowStats = {
    lookups: 0,
    hits: 0,
    misses: 0,
    unknown: 0,
    mismatches: 0,
    enforced: 0,
  };
  private mismatchLogs = 0;
  private static readonly MISMATCH_LOG_LIMIT = 20;

  constructor(
    packageLoader: ValueSetPackageLoader,
    config: TwoPhaseConfig,
    publishCompleteExpansion?: CompleteExpansionPublisher,
  ) {
    this.expansion = new TwoPhaseTerminologyExpansion(packageLoader);
    this.config = config;
    this.publishCompleteExpansion = publishCompleteExpansion;
  }

  setConfig(config: TwoPhaseConfig): void {
    this.config = config;
  }

  getEffectiveMode(): TwoPhaseEffectiveMode {
    return resolveTwoPhaseMode(this.config);
  }

  getStats(): TwoPhaseShadowStats {
    return { ...this.stats };
  }

  clearExpansion(): void {
    this.expansion.clear();
  }

  async lookup(
    code: string,
    system: string | undefined,
    valueSetUrl: string,
    fhirVersion?: FhirVersion,
  ): Promise<TwoPhaseLookupResult | undefined> {
    if (this.getEffectiveMode() === 'off') return undefined;

    const result = await this.expansion.lookup(code, system, valueSetUrl, fhirVersion);
    this.stats.lookups++;
    if (result.status === 'hit') this.stats.hits++;
    if (result.status === 'miss') this.stats.misses++;
    if (result.status === 'unknown') this.stats.unknown++;
    if (
      this.publishCompleteExpansion
      && this.getEffectiveMode() === 'enforce'
      && result.coverage === 'complete'
    ) {
      this.publishCompleteExpansion(
        valueSetUrl,
        fhirVersion,
        () => this.expansion.getCompleteExpandedCodes(valueSetUrl, fhirVersion),
      );
    }
    return result;
  }

  /**
   * In `enforce` mode (including the graduated default) with strictly complete
   * coverage, the install-time result is authoritative; returns the boolean to
   * use, or undefined to defer to the validator's own resolution.
   */
  getEnforcedResult(result: TwoPhaseLookupResult | undefined): boolean | undefined {
    if (!result) return undefined;
    if (this.getEffectiveMode() !== 'enforce') return undefined;
    if (result.coverage !== 'complete') return undefined;
    if (result.status !== 'hit' && result.status !== 'miss') return undefined;

    this.stats.enforced++;
    return result.status === 'hit';
  }

  /**
   * Records (and rate-limit-logs) a shadow mismatch between the two-phase
   * result and the validator's authoritative result, then returns the
   * authoritative result unchanged.
   */
  finish(
    result: TwoPhaseLookupResult | undefined,
    finalResult: boolean,
    context: { code: string; system?: string; valueSetUrl: string },
  ): boolean {
    if (!result || result.status === 'unknown') return finalResult;
    // A partial expansion cannot prove absence: a miss on partial coverage
    // intentionally defers to authoritative resolution and is not a mismatch
    // when that resolution validates or fails open.
    if (result.coverage === 'partial' && result.status === 'miss' && finalResult) {
      return finalResult;
    }
    const twoPhaseResult = result.status === 'hit';
    if (twoPhaseResult !== finalResult) {
      this.stats.mismatches++;
      const shouldLog = this.config === undefined ? false : this.config.logMismatches !== false;
      if (shouldLog) {
        if (this.mismatchLogs < TwoPhaseShadowEvaluator.MISMATCH_LOG_LIMIT) {
          logger.warn('[TwoPhaseTerminology] Shadow mismatch', {
            ...terminologyTargetMetadata(context.system, context.code, context.valueSetUrl),
            twoPhaseResult,
            validatorResult: finalResult,
            coverage: result.coverage,
            source: result.source,
          });
        } else if (this.mismatchLogs === TwoPhaseShadowEvaluator.MISMATCH_LOG_LIMIT) {
          logger.warn(
            `[TwoPhaseTerminology] Further shadow mismatches suppressed; ` +
            `current mismatch count=${this.stats.mismatches}`,
          );
        }
        this.mismatchLogs++;
      }
    }
    return finalResult;
  }
}
