import { recordProjectDriveUsedSample } from "@/billing/drive-storage-usage.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  type CostAggregator,
  createCostAggregator,
  type SandboxComputeModel,
  type UsageContext,
} from "@/monitoring/cost-aggregator.ts";
import { createUsageStore } from "@/monitoring/usage-store.ts";
import { claimProjectIgnoredUsageWalk, recordProjectIgnoredUsage } from "@/project-files/project-storage-usage.ts";
import {
  CLOUD_RUNNER_COMPUTE_MODEL,
  CLOUD_RUNNER_NAME,
  RUNTIME_PROVIDER_CLOUD_RUNNER,
} from "@/runtime/runtime-wire.ts";
import { IGNORED_USAGE_MIN_INTERVAL_MS, type ProjectVmIgnoredUsage } from "@/sandbox/project-vm-ignored-usage.ts";
import type { ProjectVmUsage } from "@/sandbox/project-vm-lease.ts";
import { estimateSandboxComputeCostUsd } from "@/sandbox/sandbox-cost.ts";
import type { WarmLeaseStopUsage, WarmLeaseTurnUsage } from "@/sandbox/warm-lease.ts";
import { createLogger, type Logger } from "@/shared/logger.ts";

const log = createLogger("sandbox-compute-billing");

/**
 * Records sandbox compute as best-effort telemetry. A ledger outage must never
 * turn a completed sandbox release into a failed or replayed agent turn.
 */
export function recordSandboxComputeUsage(input: {
  costAggregator: CostAggregator | undefined;
  log: Pick<Logger, "info" | "warn">;
  sessionId: string;
  taskId: string;
  runningMs: number;
  activeCpuMs: number | null;
  usageContext: UsageContext;
  sandboxName: string;
  /** Memory billed for the wall-clock; the per-chat VM default when absent. */
  memoryGb?: number;
  /** Closed provider shape written to usage_records; Vercel remains the default. */
  model?: SandboxComputeModel;
  /** Provider-specific estimate when the generic memory/CPU estimator does not describe the billed shape. */
  costUsd?: number;
  /** Extra provider provenance merged into the generic running-time receipt. */
  rawUsageJson?: Record<string, unknown>;
}): void {
  if (!input.costAggregator || (input.runningMs === 0 && (input.activeCpuMs ?? 0) === 0)) return;
  const costUsd =
    input.costUsd ??
    estimateSandboxComputeCostUsd({
      runningMs: input.runningMs,
      activeCpuMs: input.activeCpuMs,
      memoryGb: input.memoryGb,
    });
  try {
    input.costAggregator.recordSandboxComputeCost(
      input.sessionId,
      costUsd,
      input.usageContext,
      {
        running_ms: input.runningMs,
        active_cpu_ms: input.activeCpuMs,
        sandbox_name: input.sandboxName,
        ...(input.memoryGb === undefined ? {} : { memory_gb: input.memoryGb }),
        ...input.rawUsageJson,
      },
      input.model,
    );
    input.log.info("sandbox compute billed", {
      task_id: input.taskId,
      session_id: input.sessionId,
      running_ms: input.runningMs,
      active_cpu_ms: input.activeCpuMs,
      cost_usd: costUsd,
    });
  } catch (err) {
    input.log.warn("sandbox compute billing failed", { session_id: input.sessionId, error: String(err) });
  }
}

const CLOUD_RUNNER_VM_AWAKE_USD_PER_HOUR = 0.015;
export const CLOUD_RUNNER_BILLED_UNTIL_KEY = `${RUNTIME_PROVIDER_CLOUD_RUNNER}_billed_until` as const;

/**
 * The cloud runner lifecycle producer advances its billing cursor and writes the
 * matching awake span in one transaction. A crash therefore leaves both
 * changes committed or neither, and the next 30-second tick safely catches up.
 * Time before the project's first session advances the cursor as Studio
 * overhead instead of inventing a user to charge.
 */
export async function recordCloudRunnerAwakeSpan(
  pool: PgPool,
  input: { serverId: string; billedAt: Date },
): Promise<{ awakeMs: number; recorded: boolean; sessionId: string | null }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const server = (
      await client.query<{ project_id: string; created_at: Date; provider_metadata: unknown }>(
        `SELECT project_id, created_at, provider_metadata
           FROM runtime_servers
          WHERE id = $1 AND provider = '${RUNTIME_PROVIDER_CLOUD_RUNNER}'
          FOR UPDATE`,
        [input.serverId],
      )
    ).rows[0];
    if (!server) {
      await client.query("ROLLBACK");
      return { awakeMs: 0, recorded: false, sessionId: null };
    }
    const metadata =
      typeof server.provider_metadata === "string"
        ? (JSON.parse(server.provider_metadata) as Record<string, unknown>)
        : ((server.provider_metadata ?? {}) as Record<string, unknown>);
    const stored = metadata[CLOUD_RUNNER_BILLED_UNTIL_KEY];
    const storedMs = typeof stored === "string" ? Date.parse(stored) : Number.NaN;
    const fromMs = Number.isFinite(storedMs) ? storedMs : server.created_at.getTime();
    const toMs = input.billedAt.getTime();
    const awakeMs = Math.max(0, toMs - fromMs);
    if (awakeMs === 0) {
      await client.query("COMMIT");
      return { awakeMs: 0, recorded: false, sessionId: null };
    }

    const session = (
      await client.query<{ id: string; task_id: string; first_session_at: Date }>(
        `WITH project_sessions AS (
           SELECT s.id, s.task_id, s.created_at, s.updated_at
             FROM agent_sessions s
             JOIN tasks t ON t.id = s.task_id
            WHERE t.project_id = $1
         )
         SELECT id::text, task_id::text,
                (SELECT MIN(created_at) FROM project_sessions) AS first_session_at
           FROM project_sessions
          ORDER BY updated_at DESC, created_at DESC
          LIMIT 1`,
        [server.project_id],
      )
    ).rows[0];
    let recorded = false;
    if (session) {
      const billedFromMs = Math.max(fromMs, session.first_session_at.getTime());
      const billableAwakeMs = Math.max(0, toMs - billedFromMs);
      const context = (await createSessionUsageContextLoader(client)(session.id)) ?? { sessionId: session.id };
      if (billableAwakeMs > 0) {
        const costUsd =
          Math.round((billableAwakeMs / 3_600_000) * CLOUD_RUNNER_VM_AWAKE_USD_PER_HOUR * 1_000_000) / 1_000_000;
        const usageStore = createUsageStore(client as unknown as PgPool);
        let durableWrite: Promise<void> | undefined;
        const costAggregator = createCostAggregator({
          ...usageStore,
          insert(params) {
            durableWrite = usageStore.insert(params);
            return durableWrite;
          },
        });
        recordSandboxComputeUsage({
          costAggregator,
          log,
          sessionId: session.id,
          taskId: session.task_id,
          runningMs: billableAwakeMs,
          activeCpuMs: null,
          usageContext: { ...context, runtimeServerId: input.serverId, fundingSource: "studio" },
          sandboxName: `${RUNTIME_PROVIDER_CLOUD_RUNNER}-${input.serverId}`,
          model: CLOUD_RUNNER_COMPUTE_MODEL,
          costUsd,
          rawUsageJson: {
            awake_ms: billableAwakeMs,
            billed_from: new Date(billedFromMs).toISOString(),
            billed_until: input.billedAt.toISOString(),
          },
        });
        if (!durableWrite) throw new Error(`${CLOUD_RUNNER_NAME} awake usage did not reach the sandbox compute writer`);
        await durableWrite;
        recorded = true;
      }
    }
    await client.query(
      `UPDATE runtime_servers
          SET provider_metadata = COALESCE(provider_metadata, '{}'::jsonb)
                || jsonb_build_object($2::text, $3::text)
        WHERE id = $1`,
      [input.serverId, CLOUD_RUNNER_BILLED_UNTIL_KEY, input.billedAt.toISOString()],
    );
    await client.query("COMMIT");
    return { awakeMs, recorded, sessionId: session?.id ?? null };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * The warm-lease usage notifiers: a finished turn bills its own generation's
 * usage context, and a stopped lease bills the idle tail to the session's last
 * context. Moved from `agent-worker.ts` so billing lives beside its recorder.
 */
export function createSandboxLeaseUsageRecorders(input: {
  costAggregator: CostAggregator | undefined;
  log: Pick<Logger, "info" | "warn">;
  turnUsageContexts: Map<string, UsageContext>;
  sessionUsageContexts: Map<string, UsageContext>;
  onStopped?: (taskId: string) => void;
}) {
  return {
    onTurnFinished: (usage: WarmLeaseTurnUsage) => {
      const key = `${usage.sessionId}:${usage.generation}`;
      const usageContext = input.turnUsageContexts.get(key) ?? { sessionId: usage.sessionId };
      input.turnUsageContexts.delete(key);
      recordSandboxComputeUsage({
        costAggregator: input.costAggregator,
        log: input.log,
        sessionId: usage.sessionId,
        taskId: usage.taskId,
        runningMs: usage.runningMs,
        activeCpuMs: usage.activeCpuMs,
        usageContext,
        sandboxName: usage.acq.sandboxName,
      });
    },
    onStopped: (usage: WarmLeaseStopUsage) => {
      input.onStopped?.(usage.taskId);
      const usageContext = input.sessionUsageContexts.get(usage.sessionId) ?? { sessionId: usage.sessionId };
      input.sessionUsageContexts.delete(usage.sessionId);
      recordSandboxComputeUsage({
        costAggregator: input.costAggregator,
        log: input.log,
        sessionId: usage.sessionId,
        taskId: usage.taskId,
        runningMs: usage.runningMs,
        activeCpuMs: usage.activeCpuMs,
        usageContext,
        sandboxName: usage.acq.sandboxName,
      });
    },
  };
}

/**
 * Billing on a shared project VM. Each turn pays its own attach-to-detach
 * wall-clock at a twentieth of the VM's memory plus its own chat cgroup CPU;
 * the idle tail (from the later of the DB's last turn end and the VM's create
 * time) is billed once at full memory to the session whose turn ended last (from
 * the DB). One `sandbox_compute` row per turn, always Studio-funded. A finished turn's session context
 * moves to one slot per VM name, so this worker keeps one context per project VM
 * instead of one per chat that ever ran.
 */
export function createProjectVmUsageRecorders(input: {
  costAggregator: CostAggregator | undefined;
  log: Pick<Logger, "info" | "warn">;
  turnUsageContexts: Map<string, UsageContext>;
  sessionUsageContexts: Map<string, UsageContext>;
  /**
   * The session's billing context from the DB, for an idle tail this worker
   * never saw the turn of (another worker ran it, or this one restarted).
   */
  loadSessionUsageContext?: (sessionId: string) => Promise<UsageContext | null>;
  /** Stores each fresh Drive used-bytes sample for storage billing; without it none is stored. */
  pool?: Pick<PgPool, "query">;
}) {
  const record = (usage: ProjectVmUsage, usageContext: UsageContext) =>
    recordSandboxComputeUsage({
      costAggregator: input.costAggregator,
      log: input.log,
      sessionId: usage.sessionId,
      taskId: usage.taskId,
      runningMs: usage.runningMs,
      activeCpuMs: usage.activeCpuMs,
      usageContext,
      sandboxName: usage.acq.sandboxName,
      memoryGb: usage.memoryGb,
    });
  const lastTurnContextByVm = new Map<string, UsageContext>();
  const pool = input.pool;
  return {
    // Drive storage billing reads the newest used-bytes sample per project; the lease logs a failure.
    ...(pool
      ? {
          onDriveUsedSample: (projectId: string, usedBytes: number, sampledAt: Date, sizeBytes: number | null) =>
            recordProjectDriveUsedSample(pool, { projectId, usedBytes, sampledAt, sizeBytes }),
          // Not billing: project settings show how much each ignore entry holds.
          onIgnoredUsageSample: (projectId: string, usage: ProjectVmIgnoredUsage) =>
            recordProjectIgnoredUsage(pool, projectId, usage),
          claimIgnoredUsageWalk: (projectId: string, claimedAt: Date) =>
            claimProjectIgnoredUsageWalk(pool, projectId, claimedAt, IGNORED_USAGE_MIN_INTERVAL_MS),
        }
      : {}),
    onTurnFinished: (usage: ProjectVmUsage) => {
      const key = `${usage.sessionId}:${usage.generation}`;
      const usageContext = input.turnUsageContexts.get(key) ?? { sessionId: usage.sessionId };
      input.turnUsageContexts.delete(key);
      const sessionContext = input.sessionUsageContexts.get(usage.sessionId);
      input.sessionUsageContexts.delete(usage.sessionId);
      if (sessionContext) lastTurnContextByVm.set(usage.acq.sandboxName, sessionContext);
      record(usage, usageContext);
    },
    onIdleTail: (usage: ProjectVmUsage) => {
      const last = lastTurnContextByVm.get(usage.acq.sandboxName);
      lastTurnContextByVm.delete(usage.acq.sandboxName);
      if (last?.sessionId === usage.sessionId || !input.loadSessionUsageContext) {
        record(usage, last?.sessionId === usage.sessionId ? last : { sessionId: usage.sessionId });
        return;
      }
      // The turn ran on another worker: its actor and auth selection come from the DB.
      void input
        .loadSessionUsageContext(usage.sessionId)
        .catch((error: unknown) => {
          input.log.warn("idle-tail billing context could not be loaded; billing the session as Studio", {
            session_id: usage.sessionId,
            error: String(error),
          });
          return null;
        })
        .then((loaded) => record(usage, loaded ?? { sessionId: usage.sessionId }));
    },
  };
}

/**
 * A session's compute billing context from its latest provider auth selection:
 * the selection and actor snapshot for attribution, always Studio-funded. A
 * personal subscription pays only its own provider tokens; Studio pays the VM,
 * exactly as the turn's own context does (`turn-runtime-acquire.ts`), and the
 * `usage_records_personal_funding_check` constraint admits a personal row only
 * for `type = 'token'`. A session with no selection bills as Studio too.
 */
export function createSessionUsageContextLoader(pool: Pick<PgPool, "query">) {
  return async (sessionId: string): Promise<UsageContext | null> => {
    // The turn's message is read apart from the selection: Cursor and OpenCode turns record none,
    // and their tail still bills the team the turn was admitted against.
    const row = (
      await pool.query<{ id: string | null; actor_user_id_snapshot: string | null; turn_message_id: string | null }>(
        `SELECT sel.id, sel.actor_user_id_snapshot,
                (SELECT m.id::text FROM agent_messages m
                  WHERE m.session_id = $1 AND m.role = 'user'
                  ORDER BY m.seq DESC LIMIT 1) AS turn_message_id
           FROM (SELECT 1) one
           LEFT JOIN LATERAL (
             SELECT sel.id::text AS id, sel.actor_user_id_snapshot::text AS actor_user_id_snapshot
               FROM provider_auth_selections sel
              WHERE sel.agent_session_id = $1
                -- A turn's own selection, never a sub-agent's (keyed by a fresh id, not a message).
                AND EXISTS (
                  SELECT 1 FROM agent_messages am
                   WHERE am.id = sel.message_id AND am.session_id = sel.agent_session_id
                )
              ORDER BY sel.created_at DESC
              LIMIT 1
           ) sel ON true`,
        [sessionId],
      )
    ).rows[0];
    if (!row || (!row.id && !row.turn_message_id)) return null;
    return {
      sessionId,
      // The session's latest user message is the turn that left this tail: its recorded paying
      // team, not today's memberships, is the team the compute bills.
      ...(row.turn_message_id ? { turnMessageId: row.turn_message_id } : {}),
      ...(row.id && row.actor_user_id_snapshot
        ? { providerAuthSelectionId: row.id, actorUserId: row.actor_user_id_snapshot }
        : {}),
      authSource: "studio",
      fundingSource: "studio",
    };
  };
}
