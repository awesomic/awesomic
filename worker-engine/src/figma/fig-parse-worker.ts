/**
 * Figma parse worker — picks up `.fig` `project_files` rows flagged
 * `metadata.figma_parse_status = 'queued'` by verified upload activation, decodes them,
 * and persists a navigable index + structure + raster assets as sibling
 * `project_files`. State lives in the source file's `metadata` jsonb (no
 * dedicated table / migration).
 *
 * Mirrors crawl-worker.ts: its own modest concurrency lane and a
 * `FOR UPDATE SKIP LOCKED` claim so parsing never starves agent turns.
 *
 * Both queue reads — the claim itself and the large-parse lane peek — also
 * exclude projects the workspace rollout fence would refuse, so one fenced
 * project can no longer block the queue behind it (issue #2203). See
 * `claimNext` and WORKSPACE_ROLLOUT_FENCE_CLAIM_EXCLUSION_SQL.
 */

import type Redis from "ioredis";
import { FIGMA_MIME } from "@/api/routes/files-helpers.ts";
import { withDbRetry } from "@/db/db-retry.ts";
import type { PgPool } from "@/db/pool.ts";
import { publishProjectEvent } from "@/events/project-event-bus.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";
import { fenceLogDue, WORKSPACE_ROLLOUT_FENCE_LOG_INTERVAL_MS } from "@/workspace-rollout/fence-deferred-log.ts";
import {
  projectWorkspaceFilesMutationFenceError,
  WORKSPACE_ROLLOUT_FENCE_CLAIM_EXCLUSION_SQL,
} from "@/workspace-rollout/workspace-project-rollout-state.ts";
import type { extractFigArtifacts, FigSourceFile } from "./fig-extract-service.ts";
import { createSubprocessExtract } from "./fig-parse-subprocess.ts";
import { FIGMA_PARSE_STATUS, FIGMA_PARSE_STATUS_KEY } from "./fig-parse-types.ts";

const log = createLogger("fig-parse-worker");

export const POLL_INTERVAL_MS = 2_000;
// A claim that keeps failing backs off exponentially from POLL_INTERVAL_MS
// instead of hammering the pool forever. Capped here so a repeating failure
// settles at once/minute rather than never slowing down — prod incident
// af4b603d0 (SOMIC-PROD-P, 2026-08-15) was partly caused by uncapped 2 s
// pollers stacking pool waiters.
export const MAX_POLL_INTERVAL_MS = 60_000;
// Throttle for both fence log lines this worker emits: the residual refusal
// warn (planTickFailureLog) and the deferred-queue report
// (reportFenceDeferred). One shared interval, so a single fence condition
// cannot be narrated at two cadences — see fence-deferred-log.ts.
export const FENCE_REFUSAL_LOG_INTERVAL_MS = WORKSPACE_ROLLOUT_FENCE_LOG_INTERVAL_MS;
const DEFAULT_CONCURRENCY = 2;
// A parse above this size peaks at multiple GB of RSS, so it runs alone: no
// other parse starts while it runs, and it only starts once the lane is idle.
// Exported for the same reason as the poll constants above: the lane-skip
// behaviour is only testable against the exact threshold the worker uses.
export const LARGE_PARSE_BYTES = Number(process.env.FIG_PARSE_LARGE_BYTES ?? 256 * 1024 * 1024);

/**
 * Outcome of one poll tick, used to pick the next poll delay. "skipped"
 * covers every early return that never attempted a claim (already at
 * concurrency, mid-claim, or waiting on the large-parse lane) — it carries
 * no signal about whether a claim would have succeeded.
 */
export type TickOutcomeKind = "claimed" | "empty" | "skipped" | "failure";

/**
 * Next poll delay after one tick. A real failure doubles the delay (capped
 * at MAX_POLL_INTERVAL_MS). A claim or an empty queue means the DB answered
 * fine, so the delay resets to the base cadence. A skipped tick carries no
 * signal either way and leaves the delay untouched.
 */
export function nextPollDelayMs(
  currentDelayMs: number,
  outcome: TickOutcomeKind,
  baseDelayMs: number,
  capDelayMs: number,
): number {
  if (outcome === "failure") return Math.min(currentDelayMs * 2, capDelayMs);
  if (outcome === "skipped") return currentDelayMs;
  return baseDelayMs;
}

/** Pure throttle state for the fence-refusal log line — one value per worker instance. */
export interface FenceRefusalLogState {
  consecutiveRefusals: number;
  refusingSinceMs: number | null;
  lastLoggedAtMs: number | null;
}

export const INITIAL_FENCE_REFUSAL_LOG_STATE: FenceRefusalLogState = {
  consecutiveRefusals: 0,
  refusingSinceMs: null,
  lastLoggedAtMs: null,
};

export interface TickFailureLogPlan {
  level: "warn" | "error";
  shouldEmit: boolean;
  message: string;
  context: Record<string, unknown>;
  nextFenceState: FenceRefusalLogState;
}

/**
 * Decide how one tick's claim failure should be logged.
 *
 * `claimNext` now excludes fenced projects in the claim statement itself, so
 * a fence refusal (projectWorkspaceFilesMutationFenceError) is no longer the
 * standing, unactionable condition it used to be — it is a narrow race: the
 * exclusion is evaluated from the statement's snapshot while the trigger
 * re-reads the rollout state, so a project fenced in that window still
 * aborts one claim. That resolves itself on the next poll, which is why it
 * stays a throttled `warn` rather than an `error`: one line per
 * FENCE_REFUSAL_LOG_INTERVAL_MS is enough to see it, and the throttle keeps
 * a burst from repeating the flood this replaced (660/1000 of all worker log
 * lines in a production window). A refusal that now PERSISTS across many
 * intervals is actionable — it means the exclusion and the trigger have
 * drifted apart — and the consecutive_refusals/refusing_since fields below
 * are what makes that visible. Any other failure is a real, unexpected error
 * and keeps logging at `error` every time.
 */
export function planTickFailureLog(
  error: unknown,
  fenceState: FenceRefusalLogState,
  nowMs: number,
): TickFailureLogPlan {
  const fenceError = projectWorkspaceFilesMutationFenceError(error);
  if (!fenceError) {
    return {
      level: "error",
      shouldEmit: true,
      message: "fig-parse-worker tick failed",
      context: { error: String(error) },
      nextFenceState: INITIAL_FENCE_REFUSAL_LOG_STATE,
    };
  }
  const consecutiveRefusals = fenceState.consecutiveRefusals + 1;
  const refusingSinceMs = fenceState.refusingSinceMs ?? nowMs;
  const shouldEmit = fenceLogDue(fenceState.lastLoggedAtMs, nowMs);
  return {
    level: "warn",
    shouldEmit,
    message: "fig-parse-worker claim blocked by workspace rollout fence",
    context: {
      consecutive_refusals: consecutiveRefusals,
      refusing_since: new Date(refusingSinceMs).toISOString(),
    },
    nextFenceState: {
      consecutiveRefusals,
      refusingSinceMs,
      lastLoggedAtMs: shouldEmit ? nowMs : fenceState.lastLoggedAtMs,
    },
  };
}

interface ClaimedFig {
  id: string;
  project_id: string;
  team_id: string;
  name: string;
  storage_path: string | null;
  parent_folder_id: string | null;
  uploaded_by: string | null;
  size_bytes: number | string | null;
  metadata: Record<string, unknown> | null;
}

export interface FigParseWorkerHandle {
  shutdown(): Promise<void>;
}

export function startFigParseWorker(args: {
  pool: PgPool;
  redis: Redis;
  concurrency?: number;
  /** Override the 2 s production poll interval. Tests pass a small value. */
  pollIntervalMs?: number;
  /** Test seam: replace the decode+persist step. Production uses extractFigArtifacts. */
  extract?: typeof extractFigArtifacts;
}): FigParseWorkerHandle {
  const concurrency = args.concurrency ?? DEFAULT_CONCURRENCY;
  const extract = args.extract ?? createSubprocessExtract();
  const driver = getStorageDriver();
  const pollIntervalMs = args.pollIntervalMs ?? POLL_INTERVAL_MS;

  let stopped = false;
  // Belt-and-braces since scheduling became self-rescheduling: only one tick
  // is ever armed at a time, so this can no longer be observed true. Kept so
  // a future move back to an interval-style scheduler cannot silently
  // reintroduce overlapping claims.
  let claiming = false;
  let largeRunning = false;
  // Current poll delay, grown/reset by nextPollDelayMs after every tick —
  // see that function for why. Starts at the base cadence.
  let pollDelayMs = pollIntervalMs;
  let fenceState = INITIAL_FENCE_REFUSAL_LOG_STATE;
  // Last time this worker reported the size of the fence-deferred queue —
  // see reportFenceDeferred. Per instance, like fenceState.
  let deferredLoggedAtMs: number | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ticks = new Set<Promise<void>>();
  const inflight = new Set<Promise<void>>();

  async function tick(): Promise<TickOutcomeKind> {
    if (stopped || claiming || largeRunning) return "skipped";
    if (inflight.size >= concurrency) return "skipped";
    claiming = true;
    try {
      const nextSize = await peekNextSize(args.pool);
      if (nextSize === null) return "empty";
      if (nextSize > LARGE_PARSE_BYTES && inflight.size > 0) return "skipped";
      const row = await claimNext(args.pool);
      if (!row) return "empty";
      if (stopped) {
        await releaseClaim(args.pool, row.id);
        return "skipped";
      }
      const isLarge = Number(row.size_bytes ?? 0) > LARGE_PARSE_BYTES;
      if (isLarge) largeRunning = true;
      const job = handle(args.pool, args.redis, driver, extract, row).finally(() => {
        inflight.delete(job);
        if (isLarge) largeRunning = false;
      });
      inflight.add(job);
      return "claimed";
    } catch (err) {
      // Recognize an expected, unactionable fence refusal instead of
      // treating it as a crash — see planTickFailureLog. Any other error
      // keeps logging at `error` on every tick like before.
      const plan = planTickFailureLog(err, fenceState, Date.now());
      fenceState = plan.nextFenceState;
      if (plan.shouldEmit) log[plan.level](plan.message, plan.context);
      return "failure";
    } finally {
      claiming = false;
    }
  }

  /**
   * Report the population the claim exclusion is deferring.
   *
   * The exclusion cured the starvation, but it also silenced its own subject:
   * a queued file whose project stays fenced is now skipped by every poll and
   * says nothing, where before the fix it produced a refusal warn. Replacing
   * a loud outage with a silent one is not a fix, so once per
   * FENCE_REFUSAL_LOG_INTERVAL_MS the worker counts what it is stepping over
   * and names it. `oldest_queued_at` is the actionable field: a file that
   * keeps getting older is a project stuck fenced, not a project mid-rollout.
   *
   * Strictly observability. Nothing here retries, unblocks, or changes what
   * is claimable, and a failed count is logged and dropped rather than raised
   * into the tick's failure path — the queue must keep draining even when the
   * reporting query cannot run.
   */
  async function reportFenceDeferred(): Promise<void> {
    const nowMs = Date.now();
    if (!fenceLogDue(deferredLoggedAtMs, nowMs)) return;
    // Stamped before the await, not after: a slow or failing count must not
    // re-arm the report on the very next 2 s poll.
    deferredLoggedAtMs = nowMs;
    try {
      const deferred = await countFenceDeferredQueue(args.pool);
      if (deferred.files === 0) return;
      log.warn("fig-parse queue deferred by workspace rollout fence", {
        deferred_files: deferred.files,
        deferred_projects: deferred.projects,
        oldest_queued_at: deferred.oldestQueuedAt,
      });
    } catch (error) {
      log.warn("fig-parse deferred-queue count failed", { error: String(error) });
    }
  }

  function scheduleTick(): void {
    const scheduled = tick()
      .then(async (outcome) => {
        // A claim or an empty queue proves the fence isn't blocking this
        // round, so the next refusal (if any) logs immediately as new.
        if (outcome === "claimed" || outcome === "empty") fenceState = INITIAL_FENCE_REFUSAL_LOG_STATE;
        pollDelayMs = nextPollDelayMs(pollDelayMs, outcome, pollIntervalMs, MAX_POLL_INTERVAL_MS);
        // After the outcome, so it runs on every tick including the early
        // returns tick() makes before it ever touches the database.
        await reportFenceDeferred();
      })
      .catch((err) => {
        // tick() resolves claim/DB failures into a "failure" outcome above;
        // this only catches a genuine bug in the scheduling glue itself.
        log.error("fig-parse-worker tick failed", { error: String(err) });
      })
      .finally(() => {
        ticks.delete(scheduled);
        if (!stopped) timer = setTimeout(scheduleTick, pollDelayMs);
      });
    ticks.add(scheduled);
  }

  scheduleTick();

  return {
    async shutdown(): Promise<void> {
      stopped = true;
      clearTimeout(timer);
      await Promise.allSettled([...ticks]);
      await Promise.allSettled([...inflight]);
    },
  };
}

/**
 * Claims the oldest queued `.fig` whose project is NOT fenced by the
 * workspace rollout admission trigger (migration 196) — see
 * WORKSPACE_ROLLOUT_FENCE_CLAIM_EXCLUSION_SQL.
 *
 * Previously this targeted the globally oldest queued row unconditionally:
 * `FOR UPDATE SKIP LOCKED` skips rows that are *locked*, not rows the fence
 * will reject, so if that project was fenced the UPDATE aborted on every
 * poll and every newer queued file behind it starved indefinitely (verified
 * in production 2026-08-24: the oldest of three stuck files had been queued
 * for ~6 days). The exclusion lives in this claim statement's own WHERE/JOIN
 * so it is re-evaluated at claim time under the same `FOR UPDATE SKIP
 * LOCKED` — a separate query-then-retry check would reopen that exact
 * TOCTOU race. This still claims a single globally-oldest row (now the
 * oldest UNFENCED one), so there is no per-project fairness scheduler.
 */
async function claimNext(pool: PgPool): Promise<ClaimedFig | null> {
  const r = await withDbRetry(() =>
    pool.query<ClaimedFig>(
      // NB: the `= 'queued'` literal is kept inline (not a bind param) so the
      // planner can match the partial index from migration 149 — a bound param
      // wouldn't prove the partial predicate. A characterization test pins the
      // literal to FIGMA_PARSE_STATUS.QUEUED so they can't drift.
      `WITH next AS (
         SELECT f.id
           FROM project_files f
           LEFT JOIN project_workspace_rollout_state s ON s.project_id = f.project_id
          WHERE f.mime_type = $1
            AND f.upload_status = 'active'
            AND f.deleted_at IS NULL
            AND f.metadata->>'figma_parse_status' = 'queued'
            AND ${WORKSPACE_ROLLOUT_FENCE_CLAIM_EXCLUSION_SQL}
          ORDER BY f.created_at ASC
          FOR UPDATE OF f SKIP LOCKED
          LIMIT 1
       )
       UPDATE project_files f
          SET metadata = jsonb_set(COALESCE(f.metadata, '{}'::jsonb), $2::text[], to_jsonb($3::text)),
              updated_at = NOW()
         FROM next, projects p
        WHERE f.id = next.id AND p.id = f.project_id
       RETURNING f.id, f.project_id, p.team_id, f.name, f.storage_path,
                 f.parent_folder_id, f.uploaded_by, f.size_bytes, f.metadata`,
      [FIGMA_MIME, [FIGMA_PARSE_STATUS_KEY], FIGMA_PARSE_STATUS.RUNNING],
    ),
  );
  return r.rows[0] ?? null;
}

/**
 * Size of the row `claimNext` would take next, used only to decide whether to
 * hold the large-parse lane. It must answer for the SAME population claimNext
 * can actually claim, so it carries the identical fence exclusion.
 *
 * Without it this is a second, quieter face of issue #2203: a large FENCED
 * file is the globally-oldest queued row, `tick()` reads its size, sees
 * `nextSize > LARGE_PARSE_BYTES && inflight.size > 0`, and skips the poll —
 * giving up a claim it could have made on a smaller admissible file behind
 * it. The claim never fails and nothing is logged, so the lane just stays
 * idle for as long as the fenced file sits there.
 */
async function peekNextSize(pool: PgPool): Promise<number | null> {
  const r = await withDbRetry(() =>
    pool.query<{ size_bytes: number | string | null }>(
      `SELECT f.size_bytes
         FROM project_files f
         LEFT JOIN project_workspace_rollout_state s ON s.project_id = f.project_id
        WHERE f.mime_type = $1
          AND f.upload_status = 'active'
          AND f.deleted_at IS NULL
          AND f.metadata->>'figma_parse_status' = 'queued'
          AND ${WORKSPACE_ROLLOUT_FENCE_CLAIM_EXCLUSION_SQL}
        ORDER BY f.created_at ASC
        LIMIT 1`,
      [FIGMA_MIME],
    ),
  );
  const row = r.rows[0];
  if (!row) return null;
  return Number(row.size_bytes ?? 0);
}

interface FenceDeferredQueue {
  files: number;
  projects: number;
  oldestQueuedAt: string | null;
}

/**
 * How many queued `.fig` rows the claim is currently stepping over because
 * their project is fenced.
 *
 * Built by NEGATING the exact fragment `claimNext` excludes with, so the
 * report cannot describe a different population than the claim actually
 * skips — the two can only drift together.
 */
async function countFenceDeferredQueue(pool: PgPool): Promise<FenceDeferredQueue> {
  const r = await pool.query<{ files: number; projects: number; oldest_queued_at: string | null }>(
    `SELECT COUNT(*)::int AS files,
            COUNT(DISTINCT f.project_id)::int AS projects,
            MIN(f.created_at)::text AS oldest_queued_at
       FROM project_files f
       LEFT JOIN project_workspace_rollout_state s ON s.project_id = f.project_id
      WHERE f.mime_type = $1
        AND f.upload_status = 'active'
        AND f.deleted_at IS NULL
        AND f.metadata->>'figma_parse_status' = 'queued'
        AND NOT ${WORKSPACE_ROLLOUT_FENCE_CLAIM_EXCLUSION_SQL}`,
    [FIGMA_MIME],
  );
  const row = r.rows[0];
  return {
    files: Number(row?.files ?? 0),
    projects: Number(row?.projects ?? 0),
    oldestQueuedAt: row?.oldest_queued_at ?? null,
  };
}

async function releaseClaim(pool: PgPool, fileId: string): Promise<void> {
  await pool.query(
    `UPDATE project_files
        SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), $2::text[], to_jsonb($3::text)),
            updated_at = NOW()
      WHERE id = $1 AND metadata->>'figma_parse_status' = $4`,
    [fileId, [FIGMA_PARSE_STATUS_KEY], FIGMA_PARSE_STATUS.QUEUED, FIGMA_PARSE_STATUS.RUNNING],
  );
}

async function markDone(pool: PgPool, row: ClaimedFig, summary: Record<string, unknown>): Promise<void> {
  const metadata = {
    ...(row.metadata ?? {}),
    [FIGMA_PARSE_STATUS_KEY]: FIGMA_PARSE_STATUS.DONE,
    figma_parsed_at: new Date().toISOString(),
    figma_parse_error: null,
    ...summary,
  };
  await pool.query(`UPDATE project_files SET metadata = $2::jsonb, updated_at = NOW() WHERE id = $1`, [
    row.id,
    JSON.stringify(metadata),
  ]);
}

async function markFailed(pool: PgPool, row: ClaimedFig, error: string): Promise<void> {
  const metadata = {
    ...(row.metadata ?? {}),
    [FIGMA_PARSE_STATUS_KEY]: FIGMA_PARSE_STATUS.FAILED,
    figma_parse_error: error,
    figma_parsed_at: new Date().toISOString(),
  };
  await pool.query(`UPDATE project_files SET metadata = $2::jsonb, updated_at = NOW() WHERE id = $1`, [
    row.id,
    JSON.stringify(metadata),
  ]);
}

async function handle(
  pool: PgPool,
  redis: Redis,
  driver: StorageDriver,
  extract: typeof extractFigArtifacts,
  row: ClaimedFig,
): Promise<void> {
  log.info("fig parse start", { file_id: row.id, project_id: row.project_id, name: row.name });
  try {
    if (!row.storage_path) throw new Error("fig file has no storage_path");
    const source: FigSourceFile = {
      id: row.id,
      projectId: row.project_id,
      teamId: row.team_id,
      name: row.name,
      storagePath: row.storage_path,
      parentFolderId: row.parent_folder_id,
      uploadedBy: row.uploaded_by,
    };
    const summary = await extract(pool, driver, source);
    await markDone(pool, row, {
      figma_index_file_id: summary.indexFileId,
      figma_structure_file_id: summary.structureFileId,
      figma_asset_file_ids: summary.assetFileIds,
      figma_node_count: summary.nodeCount,
      figma_asset_count: summary.assetCount,
    });
    await publishProjectEvent(redis, row.project_id, {
      type: "project_figma_parsed",
      payload: {
        project_id: row.project_id,
        file_id: row.id,
        asset_count: summary.assetCount,
        status: "done",
      },
    });
    log.info("fig parse done", { file_id: row.id, asset_count: summary.assetCount });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error("fig parse failed", { file_id: row.id, error: message });
    await markFailed(pool, row, message).catch((e) => log.error("mark failed errored", { error: String(e) }));
    await publishProjectEvent(redis, row.project_id, {
      type: "project_figma_parse_failed",
      payload: { project_id: row.project_id, file_id: row.id, status: "failed" },
    });
  }
}
