/**
 * Per-email failed-login lockout state.
 *
 * The counter lives in Redis as `login_fail:<email>` with a 15-minute window.
 * Two things can leave it without an expiry: a lost `EXPIRE` reply on the very
 * first failure, or a key that outlived its window write for any other reason.
 * Without a TTL the counter never decays, so an honest user stays locked out
 * forever while the route reports "Try again in 0 minutes".
 *
 * This module owns the decision. It repairs a missing window instead of
 * refusing the login, and it never reports a lockout it cannot back with a
 * positive retry time. The attempt count itself is never reset here — only a
 * successful login or a password reset clears it.
 */

import type Redis from "ioredis";
import { incrementFixedWindow } from "@/shared/redis-rate-limit.ts";

/** Failures allowed inside one window before the account is locked. */
export const LOGIN_FAIL_THRESHOLD = 5;
/** Lockout window in seconds; also the expiry repaired onto a window-less counter. */
export const LOGIN_FAIL_WINDOW_SEC = 900;

/** Redis TTL reply for "key exists but has no expiry". */
const TTL_NO_EXPIRY = -1;

export type LoginLockout = { locked: false } | { locked: true; retryAfterSec: number };

const NOT_LOCKED: LoginLockout = { locked: false };

export function loginFailKey(email: string): string {
  return `login_fail:${email}`;
}

/** Record one failed attempt, repairing the window if it went missing. */
export async function recordLoginFailure(redis: Redis, email: string): Promise<void> {
  await incrementFixedWindow(redis, loginFailKey(email), LOGIN_FAIL_WINDOW_SEC);
}

async function readAttempts(redis: Redis, key: string): Promise<{ attempts: number; ttl: number }> {
  const raw = await redis.get(key);
  const attempts = Number.parseInt(raw ?? "0", 10);
  return { attempts: Number.isNaN(attempts) ? 0 : attempts, ttl: await redis.ttl(key) };
}

/**
 * Decide from one already-read state. `allowRecheck` bounds the recursion to a
 * single extra round trip: a counter that disappeared between GET and TTL is
 * re-read once, and after that a state we still cannot back with a positive
 * retry time is treated as "not locked" rather than as a silent lockout.
 */
async function decide(
  redis: Redis,
  key: string,
  state: { attempts: number; ttl: number },
  allowRecheck: boolean,
): Promise<LoginLockout> {
  if (state.attempts < LOGIN_FAIL_THRESHOLD) return NOT_LOCKED;
  if (state.ttl > 0) return { locked: true, retryAfterSec: state.ttl };

  if (state.ttl === TTL_NO_EXPIRY) {
    // The counter is real but immortal. Give it the window it should have had,
    // then hold the caller for that window instead of forever.
    const repaired = await redis.expire(key, LOGIN_FAIL_WINDOW_SEC);
    if (repaired === 1) return { locked: true, retryAfterSec: LOGIN_FAIL_WINDOW_SEC };
    // `0` means the key vanished while we were repairing it — nothing to lock.
    return allowRecheck ? decide(redis, key, await readAttempts(redis, key), false) : NOT_LOCKED;
  }

  // `-2`: the key is gone. It was deleted by a successful login, a password
  // reset, or its own expiry between our two reads. Re-read once before
  // refusing a login on the strength of a counter that no longer exists.
  return allowRecheck ? decide(redis, key, await readAttempts(redis, key), false) : NOT_LOCKED;
}

/** Resolve whether this email is currently locked out, repairing a lost window on the way. */
export async function evaluateLoginLockout(redis: Redis, email: string): Promise<LoginLockout> {
  const key = loginFailKey(email);
  return decide(redis, key, await readAttempts(redis, key), true);
}
