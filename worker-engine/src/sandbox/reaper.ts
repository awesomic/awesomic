// worker-engine/src/sandbox/reaper.ts
//
// Orphan-sandbox reaper. A chat's persistent microVM (legacy `chat-<taskId>`
// or scoped `ws-<opaque-scope>-chat-<taskId>`) is
// destroyed inline when its task is deleted (routes/tasks.ts). This sweeper is
// the safety net for the cases that path can miss: a destroy() that failed and
// was logged-and-continued, or a task row removed out-of-band. Without it,
// every such sandbox keeps its auto-snapshot forever and accrues storage cost.
//
// A sandbox is an ORPHAN only when its task ROW no longer exists. Archived (but
// still-present) tasks keep their sandbox so the user can resume the chat — we
// never reap those. Idle compute auto-stops at the Vercel session timeout and
// snapshots carry a Vercel-side TTL, so this targets deleted-task leakage only.

import { Sandbox } from "@vercel/sandbox";
import type { PgPool } from "@/db/pool.ts";
import {
  type RuntimeTurnLockClient,
  RuntimeTurnTryLockStatus,
  tryAcquireRuntimeTurnLock,
  vercelRuntimeTurnLockId,
} from "@/queue/runtime-turn-lock.ts";
import { loadConfigSafe } from "@/shared/config.ts";
import { createLogger } from "@/shared/logger.ts";
import { ensureRegisteredAppRuntimeTimeoutKeepalive } from "./app-runtime-timeout-keepalive.ts";
import {
  deleteExistingVercelSandboxByName,
  listRunningAppRuntimeReceipts,
  vercelCredentials,
} from "./backends/vercel.ts";
import { chatSandboxNamePrefix, taskIdFromChatSandboxName } from "./lifecycle.ts";

const daemonLog = createLogger("sandbox-reaper");

/** One chat sandbox as Vercel's list projection reports it. */
export interface ListedChatSandbox {
  name: string;
  /** Vercel session status. Only a fully stopped session can be garbage. */
  status: string;
}

export interface ReaperDeps {
  /** All persistent chat sandboxes currently known to the backend, with status. */
  listChatSandboxes(): Promise<ListedChatSandbox[]>;
  /** Task ids whose row still exists (archived tasks count as live). */
  getLiveTaskIds(): Promise<Set<string>>;
  /** Per-task activity (max turns + last-activity ms) for the idle reaper. */
  getSandboxActivity(taskIds: string[]): Promise<Map<string, TaskActivity>>;
  /** Permanently destroy a sandbox + its snapshots by name. */
  destroySandbox(name: string): Promise<"destroyed" | "busy" | undefined>;
}

export interface TaskActivity {
  /** Highest turn_count across the task's sessions (≤1 ⇒ one-shot). */
  turnCount: number;
  /** Most recent activity in epoch ms, or null when never active. */
  lastActivityMs: number | null;
}

export interface ReapResult {
  scanned: number;
  reaped: string[];
  failed: string[];
}

/**
 * One-shot idle reaping (product decision): a chat that ran a single turn and
 * has been untouched for the idle window keeps no snapshot — equivalent to
 * `persistent: false`, but decided after the fact (persistence is a create-time
 * flag). Reaping only forces a clean cold-start on the next message (state of
 * record is in Postgres + artifact storage), so it is always safe.
 */
export interface IdleReapPolicy {
  /** A chat with at most this many turns counts as one-shot. */
  oneShotMaxTurns: number;
  /** Reap only after the chat has been idle at least this long. */
  oneShotIdleMs: number;
}

export const DEFAULT_IDLE_REAP_POLICY: IdleReapPolicy = {
  oneShotMaxTurns: 1,
  oneShotIdleMs: 3 * 60 * 60 * 1000, // 3 hours
};

export interface SandboxActivity {
  name: string;
  turnCount: number;
  lastActivityMs: number | null;
}

/**
 * Pure: the orphan set is every chat sandbox whose task id has no live row.
 * A name outside the current exact namespace and UUID contract is ignored
 * (never destroyed), so an unrelated sandbox can never be reaped.
 */
export function computeOrphanSandboxNames(input: { sandboxNames: string[]; liveTaskIds: Set<string> }): string[] {
  return input.sandboxNames.filter((name) => {
    const taskId = taskIdFromChatSandboxName(name);
    return taskId !== null && !input.liveTaskIds.has(taskId);
  });
}

/**
 * Pure: a chat sandbox is idle-reapable when its task ran at most
 * `oneShotMaxTurns` turns AND has been idle past `oneShotIdleMs`. A null
 * lastActivityMs (never active / unknown) is never reaped — that case belongs to
 * the orphan reaper or is a brand-new chat.
 */
export function computeIdleReapableSandboxNames(input: {
  sandboxes: SandboxActivity[];
  nowMs: number;
  policy: IdleReapPolicy;
}): string[] {
  return input.sandboxes
    .filter(
      (s) =>
        s.lastActivityMs !== null &&
        s.turnCount <= input.policy.oneShotMaxTurns &&
        input.nowMs - s.lastActivityMs > input.policy.oneShotIdleMs,
    )
    .map((s) => s.name);
}

/** Minimal pg.Pool surface for inventory queries and a session-scoped task fence. */
interface ReaperPool {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  connect(): Promise<unknown>;
}

/** Production wiring: Vercel SDK for listing/destroying + DB for live task ids. */
export function defaultReaperDeps(pool: ReaperPool): ReaperDeps {
  return {
    async listChatSandboxes() {
      // The Vercel API rejects `namePrefix` unless `sortBy` is `name` (verified
      // live on dev: "namePrefix is only valid when sortBy is name"). The list
      // projection already carries `status`, so the in-use guard costs no extra
      // round trip.
      const page = await Sandbox.list({
        namePrefix: chatSandboxNamePrefix(),
        sortBy: "name",
        ...vercelCredentials(),
      });
      const sandboxes: ListedChatSandbox[] = [];
      for await (const sb of page) sandboxes.push({ name: sb.name, status: sb.status });
      return sandboxes;
    },
    async getLiveTaskIds() {
      const result = await pool.query<{ id: string }>(`SELECT id FROM tasks`);
      return new Set(result.rows.map((row) => row.id));
    },
    async getSandboxActivity(taskIds) {
      const out = new Map<string, TaskActivity>();
      if (taskIds.length === 0) return out;
      // MAX(turn_count) so a chat that ever had multi-turn activity is never
      // mistaken for one-shot; MAX(last_message_at) = most recent touch. pg
      // returns timestamptz as a JS Date (see MEMORY: pg-date-columns-are-js-date).
      const result = await pool.query<{ task_id: string; turn_count: number; last_activity: Date | null }>(
        `SELECT task_id, MAX(turn_count) AS turn_count, MAX(last_message_at) AS last_activity
         FROM agent_sessions WHERE task_id = ANY($1::uuid[]) GROUP BY task_id`,
        [taskIds],
      );
      for (const row of result.rows) {
        out.set(row.task_id, {
          turnCount: Number(row.turn_count ?? 0),
          lastActivityMs: row.last_activity instanceof Date ? row.last_activity.getTime() : null,
        });
      }
      return out;
    },
    async destroySandbox(name) {
      const taskId = taskIdFromChatSandboxName(name);
      if (taskId === null) throw new Error("Invalid Vercel chat sandbox identity");
      const lock = await tryAcquireRuntimeTurnLock({
        connect: async () => (await pool.connect()) as RuntimeTurnLockClient,
        serverId: vercelRuntimeTurnLockId(taskId),
      });
      // A live turn/rebind/delete owns the task. Leaving it for the next pass is
      // expected coordination, not a failed reap attempt.
      if (lock.status === RuntimeTurnTryLockStatus.Busy) return "busy";
      try {
        await deleteExistingVercelSandboxByName({ taskId, sandboxName: name });
        return "destroyed";
      } finally {
        await lock.lease.release();
      }
    },
  };
}

// ---------------------------------------------------------------------------
// In-process reaper daemon.
//
// The reaping logic above also ships as a manual CLI (scripts/sandbox-reap.ts),
// but a prod feature serving real users must not depend on a human remembering
// to schedule a cron. This daemon runs the same orphan + idle-one-shot sweep on
// an interval, in-process, mirroring createOrphanSweepDaemon (imports/orphan-
// sweep.ts). It is gated on USE_VERCEL_SANDBOX so it is inert (and never calls
// the Vercel API) when the feature is off.
// ---------------------------------------------------------------------------

/** Hourly: snapshot-storage leakage is not urgent, and Sandbox.list is a network call. */
const DEFAULT_REAP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * A sandbox is only ever garbage once its session is fully stopped. Any other
 * status means a turn, a snapshot, or a shutdown is still in flight — that is a
 * live user's work, and no absence in a database makes it garbage.
 */
export const REAPABLE_SANDBOX_STATUS = "stopped";

/**
 * The reaper's whole premise is "no task row ⇒ orphan", which only holds when
 * this database is the authority for the Vercel project it is listing. Nothing
 * enforces that pairing, so measure it: a worker pointed at another
 * environment's project recognizes none of the inventory it is judging. Below
 * this share of recognized names the premise is false and the pass is refused
 * outright — the incident that motivated this guard ran at a recognized share
 * of exactly zero, hourly, for fifteen days.
 */
export const INVENTORY_AUTHORITY_FLOOR = 0.5;

/**
 * A sweep removes the rare leaked sandbox, so it should nibble at the
 * inventory. Planning to destroy nearly everything scanned is a wipe, not a
 * sweep, even when every name parsed and every row was genuinely missing.
 */
export const WHOLESALE_REAP_SHARE = 0.9;

/** The share guards need enough inventory to mean anything; recognizing nothing is refused at any size. */
export const REAP_GUARD_MIN_SCANNED = 3;

/**
 * Genuine leakage is a trickle — a failed inline destroy, a row removed
 * out-of-band. Passes run hourly, so a real backlog still drains within hours,
 * while a single bad pass can never take more than this.
 */
export const MAX_DESTROYS_PER_PASS = 3;

/**
 * The foreign-inventory test both reapers share. Recognizing nothing is
 * refused at any size: a worker sharing another environment's Vercel project
 * and name prefix lists that environment's sandboxes, and one or two of them
 * are as foreign as two hundred. With enough inventory, a low recognized share
 * is refused too.
 */
export function isForeignInventory(scanned: number, recognized: number): boolean {
  if (scanned === 0) return false;
  if (recognized === 0) return true;
  return scanned >= REAP_GUARD_MIN_SCANNED && recognized / scanned < INVENTORY_AUTHORITY_FLOOR;
}

export type ReapRefusal =
  | { kind: "foreign_inventory"; recognizedShare: number; floor: number }
  | { kind: "wholesale"; plannedShare: number; threshold: number };

export interface ReapPlan {
  /** Chat sandboxes owned by this worker's prefix. */
  scanned: number;
  /** Listed but not stopped, so never touched. */
  inUse: number;
  /** Scanned names whose task row still exists here. */
  recognized: number;
  destroy: string[];
  /** Planned beyond the per-pass cap; left for the next pass. */
  deferred: number;
  refusal: ReapRefusal | null;
}

/**
 * Pure: everything one pass would destroy, and why it must not. Planning is
 * separated from destroying so the guards are evaluated BEFORE the first
 * delete, not reported after the last one.
 */
export function planReapPass(input: {
  sandboxes: ListedChatSandbox[];
  liveTaskIds: Set<string>;
  activity: Map<string, TaskActivity>;
  nowMs: number;
  policy?: IdleReapPolicy;
}): ReapPlan {
  const policy = input.policy ?? DEFAULT_IDLE_REAP_POLICY;
  const owned = input.sandboxes
    .map((sb) => ({ sb, taskId: taskIdFromChatSandboxName(sb.name) }))
    .flatMap(({ sb, taskId }) => (taskId === null ? [] : [{ name: sb.name, status: sb.status, taskId }]));

  const scanned = owned.length;
  const stopped = owned.filter((sb) => sb.status === REAPABLE_SANDBOX_STATUS);
  const recognized = owned.filter((sb) => input.liveTaskIds.has(sb.taskId)).length;
  const base: ReapPlan = {
    scanned,
    inUse: scanned - stopped.length,
    recognized,
    destroy: [],
    deferred: 0,
    refusal: null,
  };
  if (scanned === 0) return base;

  const guardsApply = scanned >= REAP_GUARD_MIN_SCANNED;
  const recognizedShare = recognized / scanned;
  if (isForeignInventory(scanned, recognized)) {
    return { ...base, refusal: { kind: "foreign_inventory", recognizedShare, floor: INVENTORY_AUTHORITY_FLOOR } };
  }

  const orphans = computeOrphanSandboxNames({
    sandboxNames: stopped.map((sb) => sb.name),
    liveTaskIds: input.liveTaskIds,
  });
  const idle = computeIdleReapableSandboxNames({
    sandboxes: stopped
      .filter((sb) => input.liveTaskIds.has(sb.taskId))
      .map((sb) => ({
        name: sb.name,
        turnCount: input.activity.get(sb.taskId)?.turnCount ?? 0,
        lastActivityMs: input.activity.get(sb.taskId)?.lastActivityMs ?? null,
      })),
    nowMs: input.nowMs,
    policy,
  });

  const planned = [...new Set([...orphans, ...idle])];
  const plannedShare = planned.length / scanned;
  if (guardsApply && plannedShare >= WHOLESALE_REAP_SHARE) {
    return { ...base, refusal: { kind: "wholesale", plannedShare, threshold: WHOLESALE_REAP_SHARE } };
  }

  return {
    ...base,
    destroy: planned.slice(0, MAX_DESTROYS_PER_PASS),
    deferred: Math.max(0, planned.length - MAX_DESTROYS_PER_PASS),
  };
}

/** The distinct task ids a listed chat-sandbox set refers to. */
export function taskIdsFromListedChatSandboxes(sandboxes: ListedChatSandbox[]): string[] {
  return [...new Set(sandboxes.flatMap((sb) => taskIdFromChatSandboxName(sb.name) ?? []))];
}

export interface ReapPassResult {
  scanned: number;
  inUse: number;
  reaped: number;
  failed: number;
  deferred: number;
  refusal: ReapRefusal | null;
}

/** Plan one sweep, refuse it outright when a guard trips, otherwise execute it. */
export async function runReapPass(
  deps: ReaperDeps,
  nowMs: number,
  policy: IdleReapPolicy = DEFAULT_IDLE_REAP_POLICY,
): Promise<ReapPassResult> {
  const sandboxes = await deps.listChatSandboxes();
  const liveTaskIds = await deps.getLiveTaskIds();
  const taskIds = taskIdsFromListedChatSandboxes(sandboxes);
  const activity = taskIds.length > 0 ? await deps.getSandboxActivity(taskIds) : new Map<string, TaskActivity>();
  const plan = planReapPass({ sandboxes, liveTaskIds, activity, nowMs, policy });

  const outcome: ReapPassResult = {
    scanned: plan.scanned,
    inUse: plan.inUse,
    reaped: 0,
    failed: 0,
    deferred: plan.deferred,
    refusal: plan.refusal,
  };
  if (plan.refusal !== null) return outcome;

  for (const name of plan.destroy) {
    try {
      const result = await deps.destroySandbox(name);
      if (result === "busy") outcome.deferred++;
      else outcome.reaped++;
    } catch {
      outcome.failed++;
    }
  }
  return outcome;
}

export interface SandboxReaperDaemon {
  start(): void;
  stop(): void;
}

/** Minimal timer surface, injectable so tests drive ticks without real time. */
export interface ReaperScheduler {
  set(fn: () => void, ms: number): ReturnType<typeof setInterval>;
  clear(handle: ReturnType<typeof setInterval>): void;
}

export interface SandboxReaperDaemonOptions {
  intervalMs?: number;
  /** Defaults to the USE_VERCEL_SANDBOX flag; injected in tests. */
  isEnabled?: () => boolean;
  /** Reaper wiring; defaults to defaultReaperDeps(pool). Injected in tests. */
  deps?: ReaperDeps;
  now?: () => number;
  scheduler?: ReaperScheduler;
  appRuntime?: {
    idleStopMs: number;
    withLock: <T>(taskId: string, operation: () => Promise<T>) => Promise<T>;
    listRunning?: typeof listRunningAppRuntimeReceipts;
  };
  /**
   * Reconciliation-on-abort for the broker spend ledger: release reservations
   * whose capture never arrived (crashed turn / dropped stream). Hung on this
   * existing sandbox sweep cadence rather than a new daemon. Returns the count
   * released. Errors are swallowed by the store; it must never break the reap.
   */
  reapSpend?: () => Promise<number>;
  /**
   * The project-VM pass (`project-vm-reaper.ts`), by project: archived
   * projects, and VMs idle past the window by the DB's last turn end; only
   * projects this database holds.
   * The chat- passes above stay for one release while old chat VMs drain.
   */
  projectVmReapPass?: () => Promise<{ reaped: number; busy: number; failed: number; refused: boolean }>;
}

export async function recoverRunningAppRuntimeKeepalives(input: NonNullable<SandboxReaperDaemonOptions["appRuntime"]>) {
  const recovered: string[] = [];
  for (const app of await (input.listRunning ?? listRunningAppRuntimeReceipts)()) {
    // A project VM's preview is keyed by its project id, the same owner the
    // VM handle maps every receipt read to.
    ensureRegisteredAppRuntimeTimeoutKeepalive({
      taskId: app.ownerId,
      startedAtMs: app.startedAtMs,
      idleStopMs: input.idleStopMs,
      sandbox: app.sandbox,
      withLock: input.withLock,
      onError: (error) =>
        daemonLog.warn("app runtime timeout recovery failed", {
          owner_id: app.ownerId,
          error: error instanceof Error ? error.message : String(error),
        }),
    });
    recovered.push(app.ownerId);
  }
  return recovered;
}

const defaultReaperScheduler: ReaperScheduler = {
  set(fn, ms) {
    const handle = setInterval(fn, ms);
    handle.unref?.();
    return handle;
  },
  clear(handle) {
    clearInterval(handle);
  },
};

/**
 * Long-running daemon — call `start()` once at engine boot (next to the other
 * sweep daemons in main.ts). No-op when the sandbox feature is disabled.
 */
export function createSandboxReaperDaemon(pool: PgPool, options: SandboxReaperDaemonOptions = {}): SandboxReaperDaemon {
  const intervalMs = options.intervalMs ?? DEFAULT_REAP_INTERVAL_MS;
  const isEnabled = options.isEnabled ?? (() => loadConfigSafe().useVercelSandbox === true);
  const now = options.now ?? (() => Date.now());
  const scheduler = options.scheduler ?? defaultReaperScheduler;
  const deps = options.deps ?? defaultReaperDeps(pool as unknown as ReaperPool);

  let timer: ReturnType<typeof setInterval> | null = null;
  let appRuntimeTimer: ReturnType<typeof setInterval> | null = null;

  async function tick(): Promise<void> {
    // Re-check each tick: the flag can flip via the kill-switch while running.
    if (!isEnabled()) return;
    if (options.reapSpend) {
      // Follow-up: this reuses the hourly sandbox cadence, so a leaked reservation
      // self-heals within ~1h vs the ~15m reserve TTL. A faster dedicated timer is
      // a documented follow-up if leaked-reservation latency ever needs tightening.
      try {
        const released = await options.reapSpend();
        if (released > 0) daemonLog.info("sandbox spend reservations reaped", { released });
      } catch (err) {
        daemonLog.error("sandbox spend reap failed", { error: err instanceof Error ? err.message : String(err) });
      }
    }
    try {
      const result = await runReapPass(deps, now());
      if (result.refusal !== null) {
        daemonLog.error("sandbox reap pass refused before destroying anything", {
          ...result,
          ...result.refusal,
          name_prefix: chatSandboxNamePrefix(),
        });
      } else if (result.reaped > 0 || result.failed > 0 || result.deferred > 0) {
        daemonLog.info("sandbox reap pass", { ...result, name_prefix: chatSandboxNamePrefix() });
      }
    } catch (err) {
      daemonLog.error("sandbox reap tick failed", { error: err instanceof Error ? err.message : String(err) });
    }
    if (options.projectVmReapPass) {
      try {
        const result = await options.projectVmReapPass();
        if (result.refused) daemonLog.error("project VM reap pass refused before destroying anything", result);
        else if (result.reaped > 0 || result.failed > 0 || result.busy > 0)
          daemonLog.info("project VM reap pass", result);
      } catch (err) {
        daemonLog.error("project VM reap tick failed", { error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  async function recoverAppRuntimeKeepalives(): Promise<void> {
    if (!options.appRuntime || !isEnabled()) return;
    try {
      await recoverRunningAppRuntimeKeepalives(options.appRuntime);
    } catch (error) {
      daemonLog.error("app runtime timeout recovery scan failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    start(): void {
      if (timer) return;
      if (!isEnabled()) {
        daemonLog.info("sandbox reaper disabled (USE_VERCEL_SANDBOX is not true)");
        return;
      }
      daemonLog.info("started", { interval_ms: intervalMs });
      void recoverAppRuntimeKeepalives();
      if (options.appRuntime) appRuntimeTimer = scheduler.set(() => void recoverAppRuntimeKeepalives(), 60_000);
      timer = scheduler.set(() => {
        void tick();
      }, intervalMs);
    },
    stop(): void {
      if (timer) {
        scheduler.clear(timer);
        timer = null;
        daemonLog.info("stopped");
      }
      if (appRuntimeTimer) {
        scheduler.clear(appRuntimeTimer);
        appRuntimeTimer = null;
      }
    },
  };
}
