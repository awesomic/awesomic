/**
 * Redis-based rate limiting middleware.
 * Uses a sliding window counter per IP address.
 */

import type Redis from "ioredis";
import { createLogger } from "@/shared/logger.ts";
import { incrementFixedWindow } from "@/shared/redis-rate-limit.ts";

const log = createLogger("rate-limit");

export interface RateLimitConfig {
  /** Max requests per window. Default: 60 */
  maxRequests?: number;
  /** Window size in seconds. Default: 60 */
  windowSec?: number;
  /** Redis key prefix. Default: "rl:" */
  prefix?: string;
}

export interface RateLimiter {
  /**
   * Check if a request from the given IP is allowed.
   * Returns null if allowed, or a 429 Response if rate limited.
   */
  check(ip: string): Promise<Response | null>;
}

export interface PeekableRateLimiter extends RateLimiter {
  /**
   * The 429 the next `check` for this key would return, without charging it. Null when it would
   * pass, or when the bucket lost its expiry and `check` must run to repair it.
   */
  peek(key: string): Promise<Response | null>;
}

export function createRateLimiter(redis: Redis, config: RateLimitConfig = {}): PeekableRateLimiter {
  const { maxRequests = 60, windowSec = 60, prefix = "rl:" } = config;

  // Check if Redis has the required methods (mock Redis in tests may not)
  const hasRedis =
    typeof redis?.incr === "function" && typeof redis?.expire === "function" && typeof redis?.ttl === "function";

  function limited(ttl: number): Response {
    return new Response(
      JSON.stringify({
        error: "Too Many Requests",
        code: "RATE_LIMITED",
        message: `Rate limit exceeded. Try again in ${ttl}s.`,
        statusCode: 429,
      }),
      {
        status: 429,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": String(ttl > 0 ? ttl : windowSec),
          "X-RateLimit-Limit": String(maxRequests),
          "X-RateLimit-Remaining": "0",
          "X-RateLimit-Reset": String(ttl > 0 ? ttl : windowSec),
        },
      },
    );
  }

  return {
    async check(ip: string): Promise<Response | null> {
      if (!hasRedis) {
        log.warn("Redis not available, rate limiting disabled");
        return null;
      }

      const key = `${prefix}${ip}`;

      try {
        const current = await incrementFixedWindow(redis, key, windowSec);
        return current > maxRequests ? limited(await redis.ttl(key)) : null;
      } catch (err) {
        // If Redis fails, allow the request (fail-open) but warn
        log.warn("Redis unavailable, rate limiting disabled for this request", { error: String(err) });
        return null;
      }
    },
    async peek(key: string): Promise<Response | null> {
      if (!hasRedis || typeof redis.get !== "function") return null;
      const redisKey = `${prefix}${key}`;
      try {
        // `check` refuses once its increment passes maxRequests, so a full bucket refuses the next one.
        const current = Number((await redis.get(redisKey)) ?? 0);
        if (current < maxRequests) return null;
        // A full bucket without an expiry is left to `check`, whose increment repairs the window.
        const ttl = await redis.ttl(redisKey);
        return ttl > 0 ? limited(ttl) : null;
      } catch (err) {
        log.warn("Redis unavailable, rate limiting disabled for this request", { error: String(err) });
        return null;
      }
    },
  };
}
