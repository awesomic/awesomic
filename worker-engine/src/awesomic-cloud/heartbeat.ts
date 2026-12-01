import type { PgPool } from "@/db/pool.ts";
import { readAppVersion } from "@/shared/app-version.ts";
import type { AwesomicHeartbeatRequest } from "@/shared/awesomic-cloud-wire.ts";
import { createLogger } from "@/shared/logger.ts";
import { AwesomicCallError, sendAwesomicHeartbeat } from "./client.ts";
import { markAwesomicHeartbeat } from "./connection-store.ts";
import { type AwesomicCloudDeps, disconnectAfterUnauthorized, getAwesomicAccess } from "./session.ts";

/**
 * The daily heartbeat: the version plus two counts, never names, prompts or files.
 * Its timer is this Studio's one Awesomic timer; content sync hooks into `runAwesomicDaily`.
 */
const AWESOMIC_DAILY_INTERVAL_MS = 24 * 60 * 60 * 1_000;
/** First run shortly after boot, once the server is up. */
const FIRST_RUN_DELAY_MS = 60_000;
const log = createLogger("awesomic-heartbeat");

/** People who sent a chat message in the last 7 days, and how many messages they sent. */
export async function countAwesomicUsage(
  db: Pick<PgPool, "query">,
): Promise<Omit<AwesomicHeartbeatRequest, "version">> {
  const { rows } = await db.query<{ active_users: number; turns_7d: number }>(
    `SELECT count(DISTINCT t.created_by)::int AS active_users, count(*)::int AS turns_7d
       FROM agent_messages m
       JOIN agent_sessions s ON s.id = m.session_id
       JOIN tasks t ON t.id = s.task_id
      WHERE m.role = 'user' AND m.message_type = 'message' AND m.created_at > NOW() - INTERVAL '7 days'`,
  );
  return { active_users: rows[0]?.active_users ?? 0, turns_7d: rows[0]?.turns_7d ?? 0 };
}

type AwesomicHeartbeatOutcome = "sent" | "not_connected" | "offline" | "disconnected";

export async function runAwesomicHeartbeat(deps: AwesomicCloudDeps): Promise<AwesomicHeartbeatOutcome> {
  try {
    const access = await getAwesomicAccess(deps);
    if (!access) return "not_connected";
    const body: AwesomicHeartbeatRequest = { version: readAppVersion(), ...(await countAwesomicUsage(deps.pool)) };
    await sendAwesomicHeartbeat(access.target, access.accessToken, body);
    await markAwesomicHeartbeat(deps.pool);
    return "sent";
  } catch (error) {
    if (!(error instanceof AwesomicCallError)) throw error;
    if (error.kind === "unauthorized") {
      await disconnectAfterUnauthorized(deps, error.step);
      return "disconnected";
    }
    log.warn("Awesomic heartbeat did not go through; next try tomorrow", {
      event: "awesomic.heartbeat_failed",
      step: error.step,
      kind: error.kind,
      status: error.status,
    });
    return "offline";
  }
}

/** Everything this Studio does with Awesomic once a day. */
async function runAwesomicDaily(deps: AwesomicCloudDeps): Promise<void> {
  await runAwesomicHeartbeat(deps);
}

/**
 * Starts the daily timer; with no Awesomic URL (Awesomic itself) there is no timer at all.
 * Timers are unref'd, so they never hold the process open at shutdown.
 */
export function startAwesomicCloudTimer(deps: Omit<AwesomicCloudDeps, "awesomicUrl"> & { awesomicUrl: string | null }) {
  const { awesomicUrl } = deps;
  if (!awesomicUrl) return null;
  const tick = () =>
    void runAwesomicDaily({ ...deps, awesomicUrl }).catch((error) =>
      log.warn("Awesomic daily run failed", { error: error instanceof Error ? error.message : String(error) }),
    );
  const first = setTimeout(tick, FIRST_RUN_DELAY_MS);
  const daily = setInterval(tick, AWESOMIC_DAILY_INTERVAL_MS);
  first.unref();
  daily.unref();
  return { first, daily };
}
