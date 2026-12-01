// worker-engine/src/sandbox/circuit-breaker.ts
//
// Process-level circuit breaker for sandbox acquisition. On a sustained Vercel
// outage or quota exhaustion, every sandbox-enabled task would otherwise
// independently spend the full acquire+retry budget (~31s) hammering a down
// API before failing closed. A 429 is not counted here: it is the team's
// creation rate, which a waiting turn respects (vercel-rate-limit.ts), and
// opening on it would fail every user's turn for the cooldown. The breaker
// bounds the rest: after N consecutive
// acquire failures it OPENS and fast-fails subsequent acquisitions for a
// cooldown, then HALF-OPENs to let a single trial probe recovery. One success
// closes it; a failure re-opens for another cooldown.
//
// Fail-closed is preserved: a fast-fail still throws (the turn fails, the
// runaway guard counts it) — the breaker only removes the wasteful retry-storm.

export type CircuitState = "closed" | "open" | "half_open";

export interface CircuitBreakerOptions {
  /** Consecutive failures that trip the breaker OPEN. */
  failureThreshold?: number;
  /** How long the breaker stays OPEN (fast-fail) before a half-open trial. */
  cooldownMs?: number;
  /** Injectable clock for tests. */
  now?: () => number;
}

export const DEFAULT_ACQUIRE_FAILURE_THRESHOLD = 5;
export const DEFAULT_ACQUIRE_COOLDOWN_MS = 30_000;

export class CircuitBreaker {
  private consecutiveFailures = 0;
  private openedAtMs = 0;
  private state: CircuitState = "closed";
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = options.failureThreshold ?? DEFAULT_ACQUIRE_FAILURE_THRESHOLD;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_ACQUIRE_COOLDOWN_MS;
    this.now = options.now ?? Date.now;
  }

  /**
   * Whether a caller may attempt now. OPEN → false until the cooldown elapses,
   * at which point it transitions to HALF_OPEN and allows exactly one trial.
   */
  canAttempt(): boolean {
    if (this.state === "open") {
      if (this.now() - this.openedAtMs >= this.cooldownMs) {
        this.state = "half_open";
        return true;
      }
      return false;
    }
    // closed or half_open both permit an attempt (half_open = the single trial).
    return true;
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.state = "closed";
  }

  recordFailure(): void {
    this.consecutiveFailures++;
    // A failed half-open trial (or crossing the threshold) opens the breaker and
    // restarts the cooldown.
    if (this.state === "half_open" || this.consecutiveFailures >= this.failureThreshold) {
      this.state = "open";
      this.openedAtMs = this.now();
    }
  }

  getState(): CircuitState {
    return this.state;
  }
}
