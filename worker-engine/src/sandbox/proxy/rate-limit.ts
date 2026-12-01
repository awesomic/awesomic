// worker-engine/src/sandbox/proxy/rate-limit.ts
//
// Per-sandbox rate limit for the broker proxies (/proxy/openai, /proxy/anthropic).
// The broker swaps a sandbox token for the REAL upstream key, so a runaway or
// compromised in-sandbox agent could otherwise hammer the account without bound
// — the 2026-05-27 prod incident (an agent-turn retry loop that drained the
// account-wide Anthropic balance) is exactly this failure mode. The limit keys
// on the sandbox NAME (decoded from the validated token), so all requests from
// one task's microVM share a budget regardless of token reissue.
//
// This is defense-in-depth alongside the host-side per-session USD cost guard:
// the cost guard bounds total spend per session; this bounds request FREQUENCY
// at the broker even for a session whose host loop has gone rogue.

import { randomBytes } from "node:crypto";
import type { Redis } from "ioredis";

export interface RateLimitDecision {
  allowed: boolean;
  /** When denied, how long until the oldest in-window hit expires. */
  retryAfterMs: number;
  /** Denied because the limiter could not be reached (a fail-closed limiter only). */
  unavailable?: true;
}

export interface ProxyRateLimiter {
  /**
   * Sync (in-memory) OR async (Redis-backed). Callers `await` it so either fits;
   * awaiting a synchronous return is a no-op, so the in-memory impl stays sync
   * (and its tests unchanged) while the Redis impl is a real round-trip.
   */
  check(key: string): RateLimitDecision | Promise<RateLimitDecision>;
}

export interface RateLimitConfig {
  windowMs: number;
  maxRequests: number;
}

function numEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Default budget: generous enough for a real generation turn (an agent loop can
 * legitimately make dozens of inference + tool calls), tight enough to strangle
 * a tight infinite retry loop. Overridable via env for prod tuning.
 */
export const DEFAULT_PROXY_RATE_LIMIT: RateLimitConfig = {
  windowMs: numEnv("SANDBOX_PROXY_RATE_WINDOW_MS", 60_000),
  maxRequests: numEnv("SANDBOX_PROXY_RATE_MAX", 600),
};

/**
 * Sliding-window counter. In-memory and per-worker (same scope as the token
 * denylist) — prod runs a single active worker, and the cross-worker bound is
 * the cost guard. Key cardinality is bounded by concurrent sandboxes.
 */
export class SlidingWindowRateLimiter implements ProxyRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly cfg: RateLimitConfig,
    private readonly now: () => number = Date.now,
  ) {}

  check(key: string): RateLimitDecision {
    const t = this.now();
    const cutoff = t - this.cfg.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);

    if (recent.length >= this.cfg.maxRequests) {
      this.hits.set(key, recent);
      const oldest = recent[0] ?? t;
      return { allowed: false, retryAfterMs: Math.max(0, oldest + this.cfg.windowMs - t) };
    }

    recent.push(t);
    this.hits.set(key, recent);
    return { allowed: true, retryAfterMs: 0 };
  }
}

/** Process-wide in-memory limiter used by the proxy handlers when no override is injected. */
export const proxyRateLimiter = new SlidingWindowRateLimiter(DEFAULT_PROXY_RATE_LIMIT);

/** Redis key namespace for the cross-worker sliding-window counters. */
export const PROXY_RATE_LIMIT_KEY_PREFIX = "sandbox:proxy:ratelimit:";

/**
 * Atomic sliding-window-log in Redis: prune the window, count, and (if under the
 * cap) record this hit — in one round-trip so concurrent workers can't race past
 * the limit. Returns `{allowed (1|0), retryAfterMs}`.
 *   KEYS[1]=zset key  ARGV: now(ms), windowMs, maxRequests, unique-member
 */
const SLIDING_WINDOW_LUA = `
local now = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local maxReq = tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, now - windowMs)
local count = redis.call('ZCARD', KEYS[1])
if count >= maxReq then
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  local oldestScore = tonumber(oldest[2]) or now
  return {0, oldestScore + windowMs - now}
end
redis.call('ZADD', KEYS[1], now, ARGV[4])
redis.call('PEXPIRE', KEYS[1], windowMs)
return {1, 0}
`;

/**
 * Cross-worker rate limiter. The account-drain guard must hold across every
 * active worker (else the per-sandbox cap becomes cap×workers); the in-memory
 * limiter only bounds a single process. Backed by a Redis sorted set per
 * sandbox. FAILS OPEN on a Redis error by default — a Redis blip must not 429
 * every in-sandbox LLM call; the per-session cost guard + acquire breaker
 * remain the backstops. `onUnavailable: "refuse"` fails closed instead, for a
 * caller with no other backstop (connected-app calls, each a paid action).
 */
export type RateLimiterUnavailablePolicy = "allow" | "refuse";

/** How long a fail-closed limiter tells the caller to wait while Redis is unreachable. */
const UNAVAILABLE_RETRY_AFTER_MS = 30_000;

export class RedisSlidingWindowRateLimiter implements ProxyRateLimiter {
  constructor(
    private readonly redis: Redis,
    private readonly cfg: RateLimitConfig,
    private readonly now: () => number = Date.now,
    private readonly onUnavailable: RateLimiterUnavailablePolicy = "allow",
  ) {}

  async check(key: string): Promise<RateLimitDecision> {
    const now = this.now();
    const member = `${now}-${randomBytes(8).toString("hex")}`;
    try {
      const res = (await this.redis.eval(
        SLIDING_WINDOW_LUA,
        1,
        PROXY_RATE_LIMIT_KEY_PREFIX + key,
        String(now),
        String(this.cfg.windowMs),
        String(this.cfg.maxRequests),
        member,
      )) as [number, number];
      return { allowed: Number(res?.[0]) === 1, retryAfterMs: Math.max(0, Number(res?.[1]) || 0) };
    } catch {
      if (this.onUnavailable === "refuse") {
        return { allowed: false, retryAfterMs: UNAVAILABLE_RETRY_AFTER_MS, unavailable: true };
      }
      // Fail OPEN — never let a Redis outage block legitimate inference traffic.
      return { allowed: true, retryAfterMs: 0 };
    }
  }
}

/**
 * One bucket per chat session on a VM. Up to 20 chats share one project VM;
 * keyed by VM name alone, one runaway chat would drain every teammate's budget.
 */
export function proxyRateLimitKey(sandboxName: string, runScope: string | null | undefined): string {
  return runScope ? `${sandboxName}:${runScope}` : sandboxName;
}
