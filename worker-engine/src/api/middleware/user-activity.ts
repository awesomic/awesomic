/**
 * Daily Studio activity: one `user_daily_activity` row per (user, UTC day) with a request from a
 * real, non-impersonated session. The auth middleware calls `recordUserActivity` for every
 * authenticated request; a per-process throttle keeps that to at most one write per user and day
 * every `ACTIVITY_WRITE_INTERVAL_MS`, and the write never blocks or fails the request.
 */
import type { PgPool } from "@/db/pool.ts";
import { createLogger, type Logger } from "@/shared/logger.ts";
import type { AuthContext } from "./auth.ts";

export const ACTIVITY_WRITE_INTERVAL_MS = 15 * 60_000;
const ACTIVITY_THROTTLE_MAX_KEYS = 20_000;

/** `team_id` is written on insert only: the day keeps its first team. Concurrent writers converge on one row. */
export const USER_DAILY_ACTIVITY_UPSERT_SQL = `INSERT INTO user_daily_activity (user_id, team_id, day, first_seen_at, last_seen_at)
VALUES ($1, $2, ($3::timestamptz AT TIME ZONE 'UTC')::date, $3, $3)
ON CONFLICT (user_id, day) DO UPDATE
   SET first_seen_at = LEAST(user_daily_activity.first_seen_at, EXCLUDED.first_seen_at),
       last_seen_at  = GREATEST(user_daily_activity.last_seen_at, EXCLUDED.last_seen_at)`;

export function createUserActivityRecorder(deps: {
  now?: () => number;
  maxKeys?: number;
  log?: Pick<Logger, "warn">;
}): (pool: Pick<PgPool, "query">, ctx: AuthContext) => void {
  const now = deps.now ?? Date.now;
  const maxKeys = deps.maxKeys ?? ACTIVITY_THROTTLE_MAX_KEYS;
  const log = deps.log ?? createLogger("user-activity");
  // Insertion order is recency order: a write re-inserts its key, so the first key is the oldest.
  const lastWriteAt = new Map<string, number>();

  return (pool, ctx) => {
    // Anonymous, support (impersonated) and release-QA canary sessions are not a person using Studio.
    if (!ctx.userId || ctx.impersonatedByUserId || ctx.isCanary) return;
    const at = now();
    const iso = new Date(at).toISOString();
    const key = `${ctx.userId}|${iso.slice(0, 10)}`;
    const last = lastWriteAt.get(key);
    if (last !== undefined && at - last < ACTIVITY_WRITE_INTERVAL_MS) return;

    // Claimed before the write so concurrent requests on this worker do not all write.
    lastWriteAt.delete(key);
    lastWriteAt.set(key, at);
    while (lastWriteAt.size > maxKeys) {
      const oldest = lastWriteAt.keys().next().value;
      if (oldest === undefined) break;
      lastWriteAt.delete(oldest);
    }

    // Fire-and-forget. A failed write keeps its key; the next attempt comes after the interval.
    void pool
      .query(USER_DAILY_ACTIVITY_UPSERT_SQL, [ctx.userId, ctx.teamId, iso])
      .catch((error: unknown) => log.warn("User activity write failed", { user_id: ctx.userId, error: String(error) }));
  };
}

/** Module-level singleton shared by every `createAuthMiddleware` instance. */
export const recordUserActivity = createUserActivityRecorder({});
