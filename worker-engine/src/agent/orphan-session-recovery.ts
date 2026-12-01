/**
 * Orphan agent-session recovery — sweep that flips `agent_sessions` rows
 * to `error` when nothing will ever drive them again.
 *
 * Two ways a chat gets stranded, both ending in a spinner nobody will
 * ever answer:
 *   - `running`: nothing will finish the turn — a deploy / container
 *     recreate / SIGKILL killed the SDK subprocess mid-turn, or a turn ended
 *     without flipping the session off `running`. The sweep cannot tell
 *     which, so its message names no cause.
 *   - `queued`: the turn's queue entry is gone, so it was never claimed
 *     and never will be. Observed on production for days at a time.
 *
 * The auto-retry path in agent-worker.ts only fires when the user sends
 * another message — which they won't, because they're staring at the
 * spinner.
 *
 * Liveness check: a session is "live" iff at least one job the queue still
 * owns (pending or active, read atomically by `readLiveQueueJobPayloads`)
 * carries `kind === "agent_turn"` AND `run_id === sessionId`
 * (agent-worker.ts encodes sessionId into the QueueJob.run_id slot per
 * enqueueAgentTurn). A payload left outside both indexes can never be
 * claimed, so it does not keep a session alive. Sessions Redis has
 * forgotten get a synthetic `error` + `lifecycle` envelope appended
 * (so the next SSE reconnect surfaces the failure to the UI) and the
 * row's status flips to `error`.
 */

import type Redis from "ioredis";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import { CONTEXT_COMPACTION_OUTCOME_LOG, recoverStaleManualCompactions } from "@/agent/compaction/compaction-store.ts";
import type { PushTerminalTransition } from "@/agent/session-finalize.ts";
import type { PgPool } from "@/db/pool.ts";
import { AGENT_TURN_JOB_TYPE } from "@/queue/agent-worker.ts";
import { readLiveQueueJobPayloads } from "@/queue/queue-manager.ts";
import { settleTurnTerminally } from "@/queue/terminal-session-settlement.ts";
import { createLogger, type Logger } from "@/shared/logger.ts";

const log = createLogger("orphan-session-recovery");

/**
 * Floor for the `queued` sweep. The HTTP server is already accepting messages
 * when the boot sweep runs, so a session can legitimately sit `queued` for the
 * moment between its row being created and its queue entry being committed.
 * The `running` sweep has no equivalent window — only a worker creates that
 * state, and no worker is started yet — which is why it can use `minIdleMs: 0`.
 */
export const QUEUED_ORPHAN_MIN_IDLE_MS = 2 * 60 * 1000;

export interface OrphanSessionRecoveryDeps {
  pool: PgPool;
  redis: Redis;
  /**
   * Optional: at boot there are no subscribers so publish is moot, but
   * a late call (e.g. periodic watchdog) needs to wake live SSE
   * subscribers. Keep the dep so callers don't forget.
   */
  bus?: ChatEventBus;
  /** Test seam for asserting structured recovery outcomes without intercepting stdout. */
  logger?: Pick<Logger, "info" | "error">;
  /** Runs only after this recovery wins the shared committed terminal CAS. */
  onPushTerminalTransition?: (transition: Extract<PushTerminalTransition, { flipped: true }>) => Promise<void>;
}

export interface OrphanSessionRecoveryOptions {
  /**
   * Grace window in milliseconds. Sessions whose `updated_at` is newer
   * than `NOW() - minIdleMs` are skipped — they may be a freshly-claimed
   * turn that hasn't enqueued its Redis job yet, or a long-running tool
   * whose next envelope is in flight. Default 0 (boot-time use; safe
   * because no code is claiming sessions before agentWorker.start()).
   * Periodic watchdog should pass ≥ 5 min — single image generations
   * can have a 3-min gap between tool_use and tool_result envelopes.
   */
  minIdleMs?: number;
}

export interface OrphanSessionRecoveryResult {
  marked_error: number;
  running_total: number;
  /** Sessions sitting in `queued` past the grace window, live or not. */
  queued_total: number;
  live_in_redis: number;
  terminal_task_orphans?: number;
  /** Queued sessions whose queue entry is gone — they could never start. */
  queued_orphans: number;
  orphan_session_ids: string[];
  compacting_recovered: number;
  compacting_session_ids: string[];
}

interface RunningSessionRow {
  id: string;
}

export async function recoverOrphanedAgentSessions(
  deps: OrphanSessionRecoveryDeps,
  options: OrphanSessionRecoveryOptions = {},
): Promise<OrphanSessionRecoveryResult> {
  const minIdleMs = options.minIdleMs ?? 0;
  const recoveryLog = deps.logger ?? log;
  let compactingRecovery = { recovered: 0, sessionIds: [] as string[] };
  const compactionRecoveryStartedAt = performance.now();
  try {
    compactingRecovery = await recoverStaleManualCompactions(deps.pool);
    if (compactingRecovery.recovered > 0) {
      recoveryLog.info(CONTEXT_COMPACTION_OUTCOME_LOG, {
        trigger: "recovery",
        outcome: "recovered",
        reason: "stale_claim",
        duration_ms: Math.round(performance.now() - compactionRecoveryStartedAt),
        recovered: compactingRecovery.recovered,
        sample_session_ids: compactingRecovery.sessionIds.slice(0, 5),
      });
    }
  } catch (err: unknown) {
    // A compaction cleanup failure must not suppress the existing running-turn
    // orphan sweep. The next daemon tick retries the same token-CAS recovery.
    recoveryLog.error("stale compaction recovery failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  const liveSessionIds = await collectLiveAgentSessionIds(deps.redis);

  // updated_at is bumped on every appendMessage + every setStatus, so
  // it's the safe high-water mark for "this session is making progress".
  // Use INTERVAL '1 millisecond' * $1 (matches orphan-imports-sweep).
  const running = await deps.pool.query<RunningSessionRow>(
    `SELECT id FROM agent_sessions
       WHERE status = 'running'
         AND updated_at < NOW() - INTERVAL '1 millisecond' * $1`,
    [minIdleMs],
  );

  // `queued` was originally excluded because a queued turn is merely waiting
  // its place in line — but that reason only holds while the queue entry still
  // exists. `enqueue` writes the payload and pending membership in one script
  // and `ack` removes both, so the same liveness set that protects `running` also
  // protects a genuinely-waiting `queued` session. What it does NOT protect is
  // a session whose entry is gone: nothing will ever promote it to `running`,
  // the sweep never looked at it, and the chat spins forever.
  const queuedIdleMs = Math.max(minIdleMs, QUEUED_ORPHAN_MIN_IDLE_MS);
  const queued = await deps.pool.query<RunningSessionRow>(
    `SELECT id FROM agent_sessions
       WHERE status = 'queued'
         AND updated_at < NOW() - INTERVAL '1 millisecond' * $1`,
    [queuedIdleMs],
  );

  const orphanIds = running.rows.map((r) => r.id).filter((id) => !liveSessionIds.has(id));
  const queuedOrphanIds = queued.rows.map((r) => r.id).filter((id) => !liveSessionIds.has(id));
  const terminalTaskRows = await deps.pool.query<RunningSessionRow>(
    `SELECT s.id
       FROM agent_sessions s
       JOIN tasks t ON t.id = s.task_id
      WHERE s.status = 'running'
        AND t.status IN ('failed', 'completed')
        AND s.updated_at < NOW() - INTERVAL '1 millisecond' * $1`,
    [minIdleMs],
  );
  const terminalTaskOrphanIds = terminalTaskRows.rows.map((r) => r.id);
  // A queued orphan never started, so it is told that; every other branch says
  // the turn stopped without finishing. Neither names a cause the sweep cannot see.
  const queuedOrphans = new Set(queuedOrphanIds);
  const idsToMark = [...new Set([...orphanIds, ...terminalTaskOrphanIds, ...queuedOrphanIds])];

  const runningTotal = running.rowCount ?? running.rows.length;
  const queuedTotal = queued.rowCount ?? queued.rows.length;
  if (idsToMark.length === 0) {
    recoveryLog.info("All running and queued agent_sessions have a backing queue entry", {
      running_total: runningTotal,
      queued_total: queuedTotal,
      live_in_redis: liveSessionIds.size,
    });
    return {
      marked_error: 0,
      running_total: runningTotal,
      queued_total: queuedTotal,
      live_in_redis: liveSessionIds.size,
      queued_orphans: 0,
      orphan_session_ids: [],
      compacting_recovered: compactingRecovery.recovered,
      compacting_session_ids: compactingRecovery.sessionIds,
    };
  }

  const markedIds: string[] = [];
  for (const sessionId of idsToMark) {
    if (await markSessionErrored(deps, sessionId, queuedOrphans.has(sessionId))) markedIds.push(sessionId);
  }

  recoveryLog.info("Recovered orphaned agent_sessions", {
    marked_error: markedIds.length,
    running_total: runningTotal,
    queued_total: queuedTotal,
    live_in_redis: liveSessionIds.size,
    terminal_task_orphans: terminalTaskOrphanIds.length,
    queued_orphans: queuedOrphanIds.length,
    sample_ids: markedIds.slice(0, 5),
  });

  return {
    marked_error: markedIds.length,
    running_total: runningTotal,
    queued_total: queuedTotal,
    live_in_redis: liveSessionIds.size,
    terminal_task_orphans: terminalTaskOrphanIds.length,
    queued_orphans: queuedOrphanIds.length,
    orphan_session_ids: markedIds,
    compacting_recovered: compactingRecovery.recovered,
    compacting_session_ids: compactingRecovery.sessionIds,
  };
}

async function markSessionErrored(
  deps: OrphanSessionRecoveryDeps,
  sessionId: string,
  neverStarted = false,
): Promise<boolean> {
  const result = await settleTurnTerminally(
    {
      owner: "orphan",
      pool: deps.pool,
      bus: deps.bus,
      onPushTerminalTransition: deps.onPushTerminalTransition,
      log: deps.logger ?? log,
    },
    {
      kind: "orphan",
      sessionId,
      neverStarted,
    },
  );
  return result.flipped;
}

export interface OrphanSessionRecoveryDaemon {
  start(): void;
  stop(): void;
}

const DEFAULT_DAEMON_INTERVAL_MS = 5 * 60 * 1000; // 5 min
const DEFAULT_DAEMON_MIN_IDLE_MS = 5 * 60 * 1000; // 5 min — see OrphanSessionRecoveryOptions

/**
 * Long-running watchdog — covers the gap between boot-time sweep and
 * the next deploy. SDK subprocess can die mid-turn without a worker
 * restart (OOM, panic, network hang); without this loop the session
 * would stay `running` until someone notices.
 */
export function createOrphanSessionRecoveryDaemon(
  deps: OrphanSessionRecoveryDeps,
  options: OrphanSessionRecoveryOptions & { intervalMs?: number } = {},
): OrphanSessionRecoveryDaemon {
  const intervalMs = options.intervalMs ?? DEFAULT_DAEMON_INTERVAL_MS;
  const minIdleMs = options.minIdleMs ?? DEFAULT_DAEMON_MIN_IDLE_MS;
  let timer: ReturnType<typeof setInterval> | null = null;

  async function tick(): Promise<void> {
    try {
      await recoverOrphanedAgentSessions(deps, { minIdleMs });
    } catch (err) {
      log.error("watchdog tick failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }

  return {
    start(): void {
      if (timer) return;
      log.info("watchdog started", { interval_ms: intervalMs, min_idle_ms: minIdleMs });
      timer = setInterval(() => {
        void tick();
      }, intervalMs);
      timer.unref();
    },
    stop(): void {
      if (timer) {
        clearInterval(timer);
        timer = null;
        log.info("watchdog stopped");
      }
    },
  };
}

async function collectLiveAgentSessionIds(redis: Redis): Promise<Set<string>> {
  const values = await readLiveQueueJobPayloads(redis);
  const ids = new Set<string>();
  for (const raw of values) {
    try {
      const parsed = JSON.parse(raw) as { run_id?: unknown; payload?: { kind?: unknown } };
      // QueueJob stores the kind discriminator inside payload (see
      // enqueueAgentTurn in queue/agent-worker.ts). Non-agent jobs use
      // the same key prefix; skip them so we don't mistake a DAG run
      // for a live agent session.
      if (parsed.payload?.kind !== AGENT_TURN_JOB_TYPE) continue;
      if (typeof parsed.run_id === "string") ids.add(parsed.run_id);
    } catch {
      // Malformed job-data → no liveness signal. Treating the session
      // as orphaned and flipping to `error` is the safe default; the
      // user can retry.
    }
  }
  return ids;
}
