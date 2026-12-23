import { logger } from '../logger.js';
import { sensitiveValueMetadata } from '../utils/sensitive-logging-metadata.js';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CircuitBreakerConfig {
  /** Number of failures before opening circuit */
  failureThreshold: number;

  /** Time in ms before attempting recovery (moving to HALF_OPEN) */
  resetTimeout: number;

  /** Time in ms in HALF_OPEN before trying full recovery */
  halfOpenTimeout: number;

  /** Number of successful requests in HALF_OPEN to close circuit */
  successThreshold: number;
}

export interface CircuitBreakerState {
  /** Current circuit state */
  state: CircuitState;

  /** Number of consecutive failures */
  failureCount: number;

  /** Number of consecutive successes (in HALF_OPEN) */
  successCount: number;

  /** Timestamp when circuit was opened */
  openedAt: number | null;

  /** Timestamp of last state change */
  lastStateChange: number;

  /** Timestamp of last failure */
  lastFailure: number | null;
}

export interface CircuitBreakerStats {
  /** Server identifier */
  serverId: string;

  /** Current state */
  state: CircuitState;

  /** Total failures recorded */
  totalFailures: number;

  /** Total successes recorded */
  totalSuccesses: number;

  /** Time since circuit opened (ms) */
  timeSinceOpen: number | null;

  /** Time until next recovery attempt (ms) */
  timeUntilReset: number | null;
}

export class CircuitBreaker {
  private readonly serverId: string;
  private readonly config: CircuitBreakerConfig;
  private state: CircuitBreakerState;
  private totalFailures: number = 0;
  private totalSuccesses: number = 0;
  private halfOpenProbeInFlight: boolean = false;
  private halfOpenProbeStartedAt: number | null = null;

  constructor(serverId: string, config?: Partial<CircuitBreakerConfig>) {
    this.serverId = serverId;
    this.config = {
      failureThreshold: config?.failureThreshold ?? 5,
      resetTimeout: config?.resetTimeout ?? 60000,
      halfOpenTimeout: config?.halfOpenTimeout ?? 30000,
      successThreshold: config?.successThreshold ?? 2,
    };

    this.state = {
      state: 'CLOSED',
      failureCount: 0,
      successCount: 0,
      openedAt: null,
      lastStateChange: Date.now(),
      lastFailure: null,
    };
  }

  async allowRequest(): Promise<boolean> {
    this.checkTimeouts();

    switch (this.state.state) {
      case 'CLOSED':
        return true;

      case 'OPEN':
        logger.warn('[CircuitBreaker] Circuit open; rejecting request', {
          ...sensitiveValueMetadata(this.serverId),
          failureCount: this.state.failureCount,
        });
        return false;

      case 'HALF_OPEN':
        if (this.halfOpenProbeInFlight) {
          return false;
        }
        this.halfOpenProbeInFlight = true;
        this.halfOpenProbeStartedAt = Date.now();
        logger.info(
          '[CircuitBreaker] Circuit half-open; allowing test request',
          sensitiveValueMetadata(this.serverId),
        );
        return true;
    }
  }

  recordSuccess(): void {
    this.totalSuccesses++;

    switch (this.state.state) {
      case 'CLOSED':
        if (this.state.failureCount > 0) {
          logger.info('[CircuitBreaker] Success; resetting failure count', {
            ...sensitiveValueMetadata(this.serverId),
            failureCount: this.state.failureCount,
          });
          this.state.failureCount = 0;
        }
        break;

      case 'HALF_OPEN':
        this.halfOpenProbeInFlight = false;
        this.halfOpenProbeStartedAt = null;
        this.state.successCount++;
        logger.info('[CircuitBreaker] Half-open request succeeded', {
          ...sensitiveValueMetadata(this.serverId),
          successCount: this.state.successCount,
          successThreshold: this.config.successThreshold,
        });

        if (this.state.successCount >= this.config.successThreshold) {
          this.transitionToClosed();
        }
        break;

      case 'OPEN':
        logger.warn(
          '[CircuitBreaker] Success recorded while circuit open',
          sensitiveValueMetadata(this.serverId),
        );
        break;
    }
  }

  /** Release an in-flight HALF_OPEN probe after a neutral outcome (e.g. HTTP 429) without altering health counts. */
  releaseHalfOpenProbe(): void {
    if (this.state.state === 'HALF_OPEN') {
      this.halfOpenProbeInFlight = false;
      this.halfOpenProbeStartedAt = null;
    }
  }

  recordFailure(): void {
    this.totalFailures++;
    this.state.lastFailure = Date.now();

    switch (this.state.state) {
      case 'CLOSED':
        this.state.failureCount++;
        logger.warn('[CircuitBreaker] Failure recorded', {
          ...sensitiveValueMetadata(this.serverId),
          failureCount: this.state.failureCount,
          failureThreshold: this.config.failureThreshold,
        });

        if (this.state.failureCount >= this.config.failureThreshold) {
          this.transitionToOpen();
        }
        break;

      case 'HALF_OPEN':
        this.halfOpenProbeInFlight = false;
        this.halfOpenProbeStartedAt = null;
        logger.warn(
          '[CircuitBreaker] Half-open test failed; reopening circuit',
          sensitiveValueMetadata(this.serverId),
        );
        this.transitionToOpen();
        break;

      case 'OPEN':
        logger.warn(
          '[CircuitBreaker] Failure recorded while circuit remains open',
          sensitiveValueMetadata(this.serverId),
        );
        break;
    }
  }

  getStats(): CircuitBreakerStats {
    this.checkTimeouts();
    const now = Date.now();

    return {
      serverId: this.serverId,
      state: this.state.state,
      totalFailures: this.totalFailures,
      totalSuccesses: this.totalSuccesses,
      timeSinceOpen: this.state.openedAt ? now - this.state.openedAt : null,
      timeUntilReset: this.calculateTimeUntilReset(now),
    };
  }

  reset(): void {
    logger.info('[CircuitBreaker] Manual reset', sensitiveValueMetadata(this.serverId));
    this.transitionToClosed();
  }

  getState(): CircuitState {
    this.checkTimeouts();
    return this.state.state;
  }

  isOpen(): boolean {
    return this.getState() === 'OPEN';
  }

  private checkTimeouts(): void {
    const now = Date.now();

    if (this.state.state === 'OPEN') {
      const timeSinceOpen = now - (this.state.openedAt || now);
      if (timeSinceOpen >= this.config.resetTimeout) {
        this.transitionToHalfOpen();
      }
    } else if (this.state.state === 'HALF_OPEN' && this.halfOpenProbeInFlight) {
      if (now - (this.halfOpenProbeStartedAt ?? this.state.lastStateChange) >= this.config.halfOpenTimeout) {
        this.halfOpenProbeInFlight = false;
        this.halfOpenProbeStartedAt = null;
      }
    }
  }

  private transitionToClosed(): void {
    this.halfOpenProbeInFlight = false;
    this.halfOpenProbeStartedAt = null;
    logger.info('[CircuitBreaker] Transitioning to closed', {
      ...sensitiveValueMetadata(this.serverId),
      totalSuccesses: this.totalSuccesses,
    });

    this.state = {
      state: 'CLOSED',
      failureCount: 0,
      successCount: 0,
      openedAt: null,
      lastStateChange: Date.now(),
      lastFailure: this.state.lastFailure,
    };
  }

  private transitionToOpen(): void {
    this.halfOpenProbeInFlight = false;
    this.halfOpenProbeStartedAt = null;
    logger.warn('[CircuitBreaker] Transitioning to open', {
      ...sensitiveValueMetadata(this.serverId),
      failureCount: this.state.failureCount,
    });

    this.state = {
      state: 'OPEN',
      failureCount: this.state.failureCount,
      successCount: 0,
      openedAt: Date.now(),
      lastStateChange: Date.now(),
      lastFailure: this.state.lastFailure,
    };
  }

  private transitionToHalfOpen(): void {
    this.halfOpenProbeInFlight = false;
    logger.info(
      '[CircuitBreaker] Transitioning to half-open',
      sensitiveValueMetadata(this.serverId),
    );

    this.state = {
      state: 'HALF_OPEN',
      failureCount: 0,
      successCount: 0,
      openedAt: this.state.openedAt,
      lastStateChange: Date.now(),
      lastFailure: this.state.lastFailure,
    };
  }

  private calculateTimeUntilReset(now: number): number | null {
    if (this.state.state !== 'OPEN' || !this.state.openedAt) {
      return null;
    }

    const elapsed = now - this.state.openedAt;
    const remaining = this.config.resetTimeout - elapsed;

    return Math.max(0, remaining);
  }
}
