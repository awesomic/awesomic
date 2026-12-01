import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "../../../__tests__/setup.ts";
import { CONTEXT_COMPACTION_ERROR_CODES } from "../../../shared/types/events.ts";
import {
  archiveSessionWithDeferredCompactionExpiry,
  COMPACTION_FINALIZE_STATUS_MATRIX,
  COMPACTION_SUMMARY_TIMEOUT_MS,
  CONTEXT_COMPACTION_OUTCOME_LOG,
  CompactionSummaryTimeoutError,
  cancelDeferredCompaction,
  claimManualCompaction,
  finalizeCompactionBoundary,
  finalizeDeferredCompactionTerminal,
  getDeferredCompactionRequest,
  recoverStaleManualCompactions,
  releaseManualCompaction,
  renewManualCompactionClaim,
  runWithCompactionSummaryTimeout,
  STALE_MANUAL_COMPACTION_CLAIM_MS,
  scheduleDeferredCompaction,
} from "../compaction-store.ts";

const DB_AVAILABLE = await isDbReachable();
const NUL = String.fromCharCode(0);

function deferredSignal<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

// intentionally duplicated: each owned DB test file keeps its pool proxy local.
function withNulRequestId(pool: PgPool, requestId: string): PgPool {
  return new Proxy(pool, {
    get(target, property, receiver) {
      if (property === "connect") {
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(clientTarget, clientProperty, clientReceiver) {
              if (clientProperty === "query") {
                return async (sql: string, params?: unknown[]) => {
                  const nextParams = params ? [...params] : undefined;
                  if (nextParams?.[1] === `${requestId}${NUL}`) nextParams[1] = requestId;
                  const result = await clientTarget.query(sql, nextParams);
                  if (sql.includes("FOR UPDATE") && sql.includes("AS request_id")) {
                    const row = result.rows[0] as { request_id?: string } | undefined;
                    if (row?.request_id === requestId) row.request_id = `${requestId}${NUL}`;
                  }
                  return result;
                };
              }
              const value = Reflect.get(clientTarget, clientProperty, clientReceiver) as unknown;
              return typeof value === "function" ? value.bind(clientTarget) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as PgPool;
}

async function seedTask(pool: PgPool): Promise<string> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'compact-store', $2)`, [
    teamId,
    `compact-store-${teamId}`,
  ]);
  await pool.query(
    `INSERT INTO users (id, email, password_hash, name, team_id)
     VALUES ($1, $2, 'x', 'compact-store', $3)`,
    [userId, `compact-store-${userId}@test.local`, teamId],
  );
  await pool.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'compact-store', $2, $3)`, [
    taskId,
    teamId,
    userId,
  ]);
  return taskId;
}

async function seedIdleSession(pool: PgPool, taskId: string): Promise<string> {
  const sessionId = randomUUID();
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
     VALUES ($1, $2, 'claude', '/tmp/compact-store', 'idle')`,
    [sessionId, taskId],
  );
  return sessionId;
}

async function setSessionState(
  pool: PgPool,
  sessionId: string,
  status: "idle" | "running",
  providerSessionId: string | null,
): Promise<void> {
  await pool.query(
    `UPDATE agent_sessions
        SET status = $2,
            provider_session_id = $3,
            compaction_claim_token = NULL
      WHERE id = $1`,
    [sessionId, status, providerSessionId],
  );
}

async function persistedCompactionState(pool: PgPool, sessionId: string) {
  const session = await pool.query<{
    status: string;
    provider_session_id: string | null;
    compaction_claim_token: string | null;
    compact_requested_at: string | null;
  }>(
    `SELECT status, provider_session_id, compaction_claim_token::text,
            CASE WHEN compact_requested_at IS NULL THEN NULL
                 ELSE to_char(compact_requested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
            END AS compact_requested_at
       FROM agent_sessions
      WHERE id = $1`,
    [sessionId],
  );
  const boundaries = await pool.query<{
    id: string;
    session_id: string;
    seq: string | number;
    role: string;
    message_type: string;
    content: unknown;
    parent_id: string | null;
    subagent_id: string | null;
    created_at: Date;
  }>(
    `SELECT id, session_id, seq, role, message_type, content, parent_id, subagent_id, created_at
       FROM agent_messages
      WHERE session_id = $1
        AND message_type = 'compact_boundary'
      ORDER BY seq`,
    [sessionId],
  );
  return { session: session.rows[0], boundaries: boundaries.rows };
}

async function installFailureTrigger(
  pool: PgPool,
  table: "agent_messages" | "agent_sessions",
  event: "INSERT" | "UPDATE OF provider_session_id" | "UPDATE OF status",
  sessionId: string,
): Promise<() => Promise<void>> {
  const suffix = randomUUID().replaceAll("-", "");
  const functionName = `fail_compaction_${suffix}`;
  const triggerName = `fail_compaction_${suffix}`;
  const rowIdentity = event === "INSERT" ? "NEW.session_id" : "OLD.id";
  const messageTypeClause = event === "INSERT" ? " AND NEW.message_type = 'compact_boundary'" : "";
  await pool.query(
    `CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         RAISE EXCEPTION 'injected compaction stage failure';
       END
     $$`,
  );
  await pool.query(
    `CREATE TRIGGER ${triggerName}
       BEFORE ${event} ON ${table}
       FOR EACH ROW
       WHEN (${rowIdentity} = '${sessionId}'::uuid${messageTypeClause})
       EXECUTE FUNCTION ${functionName}()`,
  );
  return async () => {
    await pool.query(`DROP TRIGGER IF EXISTS ${triggerName} ON ${table}`);
    await pool.query(`DROP FUNCTION IF EXISTS ${functionName}()`);
  };
}

async function installSeqConflictTrigger(pool: PgPool, sessionId: string): Promise<() => Promise<void>> {
  const suffix = randomUUID().replaceAll("-", "");
  const functionName = `conflict_compaction_${suffix}`;
  const triggerName = `conflict_compaction_${suffix}`;
  await pool.query(
    `CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         INSERT INTO agent_messages (
           id, session_id, seq, role, message_type, content, parent_id, subagent_id, created_at
         )
         VALUES (
           gen_random_uuid(), NEW.session_id, NEW.seq, 'assistant', 'message',
           '{"type":"message","role":"assistant","text":"concurrent row"}'::jsonb,
           NULL, NULL, NEW.created_at
         );
         RETURN NEW;
       END
     $$`,
  );
  await pool.query(
    `CREATE TRIGGER ${triggerName}
       BEFORE INSERT ON agent_messages
       FOR EACH ROW
       WHEN (NEW.session_id = '${sessionId}'::uuid AND NEW.message_type = 'compact_boundary')
       EXECUTE FUNCTION ${functionName}()`,
  );
  return async () => {
    await pool.query(`DROP TRIGGER IF EXISTS ${triggerName} ON agent_messages`);
    await pool.query(`DROP FUNCTION IF EXISTS ${functionName}()`);
  };
}

describe("runWithCompactionSummaryTimeout", () => {
  test("stale recovery cannot preempt the live summary deadline", () => {
    expect(STALE_MANUAL_COMPACTION_CLAIM_MS).toBeGreaterThan(COMPACTION_SUMMARY_TIMEOUT_MS);
  });

  test("rejects a summary that exceeds its explicit deadline", async () => {
    let summarySignal: AbortSignal | undefined;
    await expect(
      runWithCompactionSummaryTimeout((signal) => {
        summarySignal = signal;
        return new Promise<string>((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("provider request aborted")), { once: true });
        });
      }, 5),
    ).rejects.toBeInstanceOf(CompactionSummaryTimeoutError);
    expect(summarySignal?.aborted).toBe(true);
  });

  test("returns a summary that settles before the deadline", async () => {
    await expect(runWithCompactionSummaryTimeout(() => Promise.resolve("recap"), 1_000)).resolves.toBe("recap");
  });
});

describe.skipIf(!DB_AVAILABLE)("manual compaction claim store", () => {
  let pool: PgPool;
  const taskIds: string[] = [];

  beforeAll(async () => {
    pool = await getTestPool();
  });

  afterAll(async () => {
    for (const taskId of taskIds) {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
    }
  });

  async function fixture(): Promise<string> {
    const taskId = await seedTask(pool);
    taskIds.push(taskId);
    return seedIdleSession(pool, taskId);
  }

  test("two concurrent idle claims have exactly one winner", async () => {
    const sessionId = await fixture();
    const [first, second] = await Promise.all([
      claimManualCompaction(pool, sessionId),
      claimManualCompaction(pool, sessionId),
    ]);
    const claimed = [first, second].filter((result) => result.outcome === "claimed");
    const conflicts = [first, second].filter((result) => result.outcome === "conflict");

    expect(claimed).toHaveLength(1);
    expect(conflicts).toHaveLength(1);
  });

  test("release is token-CAS and an old token loses after recovery and re-claim", async () => {
    const sessionId = await fixture();
    const first = await claimManualCompaction(pool, sessionId);
    if (first.outcome !== "claimed") throw new Error("first claim failed");

    await pool.query(`UPDATE agent_sessions SET updated_at = NOW() - INTERVAL '10 minutes' WHERE id = $1`, [sessionId]);
    const recovered = await recoverStaleManualCompactions(pool);
    expect(recovered.sessionIds).toContain(sessionId);

    const second = await claimManualCompaction(pool, sessionId);
    if (second.outcome !== "claimed") throw new Error("second claim failed");
    expect(second.claimToken).not.toBe(first.claimToken);
    expect(await releaseManualCompaction(pool, sessionId, first.claimToken)).toBe("lost_claim");
    expect(await releaseManualCompaction(pool, sessionId, second.claimToken)).toBe("released");
  });

  test("renew is token-CAS and only the current owner can extend its claim", async () => {
    const sessionId = await fixture();
    const claim = await claimManualCompaction(pool, sessionId);
    if (claim.outcome !== "claimed") throw new Error("claim failed");

    expect(await renewManualCompactionClaim(pool, sessionId, randomUUID())).toBe("lost_claim");
    expect(await renewManualCompactionClaim(pool, sessionId, claim.claimToken)).toBe("renewed");
  });

  test("stale recovery returns compacting to idle without mutating the owning task", async () => {
    const sessionId = await fixture();
    const claim = await claimManualCompaction(pool, sessionId);
    if (claim.outcome !== "claimed") throw new Error("claim failed");
    const taskBefore = await pool.query<{ status: string }>(
      `SELECT t.status
         FROM tasks t
         JOIN agent_sessions s ON s.task_id = t.id
        WHERE s.id = $1`,
      [sessionId],
    );
    await pool.query(`UPDATE agent_sessions SET updated_at = NOW() - INTERVAL '10 minutes' WHERE id = $1`, [sessionId]);

    const recovered = await recoverStaleManualCompactions(pool);
    const session = await pool.query<{ status: string; compaction_claim_token: string | null }>(
      `SELECT status, compaction_claim_token::text FROM agent_sessions WHERE id = $1`,
      [sessionId],
    );
    const taskAfter = await pool.query<{ status: string }>(
      `SELECT t.status
         FROM tasks t
         JOIN agent_sessions s ON s.task_id = t.id
        WHERE s.id = $1`,
      [sessionId],
    );

    expect(recovered.sessionIds).toContain(sessionId);
    expect(session.rows[0]).toEqual({ status: "idle", compaction_claim_token: null });
    expect(taskAfter.rows[0]?.status).toBe(taskBefore.rows[0]?.status);
  });

  test("pins the caller-specific manual and automatic status matrix", () => {
    expect(COMPACTION_FINALIZE_STATUS_MATRIX).toEqual({
      manual: { expected: "compacting", final: "idle" },
      auto: { expected: "running", final: "running" },
      deferred: { expected: "running", final: "running" },
    });
  });

  test("manual finalize adopts the pending request and serializes a literal-NUL summary", async () => {
    const sessionId = await fixture();
    const requestId = "2026-07-27T00:59:59.123456Z";
    await setSessionState(pool, sessionId, "idle", "manual-provider-thread");
    await pool.query(`UPDATE agent_sessions SET compact_requested_at = $2::timestamptz WHERE id = $1`, [
      sessionId,
      requestId,
    ]);
    const claim = await claimManualCompaction(pool, sessionId);
    if (claim.outcome !== "claimed") throw new Error("manual claim failed");
    const createdAt = new Date("2026-07-27T01:00:00.000Z");

    const finalized = await finalizeCompactionBoundary(pool, {
      sessionId,
      trigger: "manual",
      claimToken: claim.claimToken,
      summary: `manual${NUL} committed recap`,
      compactedThroughSeq: 0,
      createdAt,
    });
    expect(finalized.outcome).toBe("committed");
    if (finalized.outcome !== "committed") throw new Error("manual finalize lost its claim");
    expect(finalized.boundary.content).toEqual({
      type: "compact_boundary",
      summary: "manual committed recap",
      compactedThroughSeq: 0,
      trigger: "deferred",
      requestId,
    });
    const persisted = await persistedCompactionState(pool, sessionId);

    expect(persisted.session).toEqual({
      status: "idle",
      provider_session_id: null,
      compaction_claim_token: null,
      compact_requested_at: null,
    });
    expect(persisted.boundaries).toHaveLength(1);
    const persistedBoundary = persisted.boundaries[0];
    if (!persistedBoundary) throw new Error("persisted manual boundary missing");
    expect(finalized.boundary as unknown).toEqual({
      ...persistedBoundary,
      seq: Number(persistedBoundary.seq),
    });
  });

  test("a replacement request written after the manual finalizer lock remains pending", async () => {
    const sessionId = await fixture();
    const requestA = "2026-07-27T01:00:01.123456Z";
    const requestB = "2026-07-27T01:00:02.654321Z";
    await setSessionState(pool, sessionId, "idle", "manual-replacement-thread");
    await pool.query(`UPDATE agent_sessions SET compact_requested_at = $2::timestamptz WHERE id = $1`, [
      sessionId,
      requestA,
    ]);
    const claim = await claimManualCompaction(pool, sessionId);
    if (claim.outcome !== "claimed") throw new Error("manual claim failed");

    const rowLocked = deferredSignal<void>();
    const releaseFinalizer = deferredSignal<void>();
    const barrierPool = new Proxy(pool, {
      get(target, property, receiver) {
        if (property === "connect") {
          return async () => {
            const client = await target.connect();
            return new Proxy(client, {
              get(clientTarget, clientProperty, clientReceiver) {
                if (clientProperty === "query") {
                  return async (sql: string, params?: unknown[]) => {
                    const result = await clientTarget.query(sql, params);
                    if (sql.includes("FOR UPDATE") && sql.includes("compact_requested_at")) {
                      rowLocked.resolve();
                      await releaseFinalizer.promise;
                    }
                    return result;
                  };
                }
                const value = Reflect.get(clientTarget, clientProperty, clientReceiver) as unknown;
                return typeof value === "function" ? value.bind(clientTarget) : value;
              },
            });
          };
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as PgPool;

    const finalizing = finalizeCompactionBoundary(barrierPool, {
      sessionId,
      trigger: "manual",
      claimToken: claim.claimToken,
      summary: "manual recap before replacement",
      compactedThroughSeq: 0,
      createdAt: new Date("2026-07-27T01:00:03.000Z"),
    });
    await rowLocked.promise;
    let replacementSettled = false;
    const replacing = pool
      .query(`UPDATE agent_sessions SET compact_requested_at = $2::timestamptz WHERE id = $1`, [sessionId, requestB])
      .finally(() => {
        replacementSettled = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(replacementSettled).toBe(false);
    releaseFinalizer.resolve();

    const finalized = await finalizing;
    await replacing;
    expect(finalized.outcome).toBe("committed");
    if (finalized.outcome !== "committed") throw new Error("manual finalize lost claim");
    expect(finalized.boundary.content).toMatchObject({ trigger: "deferred", requestId: requestA });
    expect(await getDeferredCompactionRequest(pool, sessionId)).toMatchObject({ requestId: requestB });
  });

  test("automatic finalize commits running to running without a claim token", async () => {
    const sessionId = await fixture();
    await setSessionState(pool, sessionId, "running", "auto-provider-thread");

    const finalized = await finalizeCompactionBoundary(pool, {
      sessionId,
      trigger: "auto",
      summary: "auto committed recap",
      compactedThroughSeq: 0,
      createdAt: new Date("2026-07-27T01:01:00.000Z"),
      metrics: {
        triggerTokens: 912_345,
        thresholdTokens: 900_000,
        contextWindowTokens: 1_000_000,
        model: "claude-fable-5",
      },
    });
    const persisted = await persistedCompactionState(pool, sessionId);

    expect(finalized.outcome).toBe("committed");
    if (finalized.outcome !== "committed") throw new Error("auto finalize lost claim");
    // The metrics object is wire-visible: it must round-trip through the JSONB row exactly.
    expect(finalized.boundary.content).toMatchObject({
      type: "compact_boundary",
      trigger: "auto",
      metrics: {
        triggerTokens: 912_345,
        thresholdTokens: 900_000,
        contextWindowTokens: 1_000_000,
        model: "claude-fable-5",
      },
    });
    expect(persisted.session).toEqual({
      status: "running",
      provider_session_id: null,
      compaction_claim_token: null,
      compact_requested_at: null,
    });
    expect(persisted.boundaries).toHaveLength(1);
  });

  test("a recycled manual token loses without boundary, provider, status, or replacement-token mutation", async () => {
    const sessionId = await fixture();
    await setSessionState(pool, sessionId, "idle", "replacement-provider-thread");
    const first = await claimManualCompaction(pool, sessionId);
    if (first.outcome !== "claimed") throw new Error("first claim failed");
    await pool.query(`UPDATE agent_sessions SET updated_at = NOW() - INTERVAL '10 minutes' WHERE id = $1`, [sessionId]);
    await recoverStaleManualCompactions(pool);
    const replacement = await claimManualCompaction(pool, sessionId);
    if (replacement.outcome !== "claimed") throw new Error("replacement claim failed");

    const finalized = await finalizeCompactionBoundary(pool, {
      sessionId,
      trigger: "manual",
      claimToken: first.claimToken,
      summary: "late recap",
      compactedThroughSeq: 0,
      createdAt: new Date(),
    });
    const persisted = await persistedCompactionState(pool, sessionId);

    expect(finalized).toEqual({ outcome: "lost_claim" });
    expect(persisted.boundaries).toHaveLength(0);
    expect(persisted.session).toEqual({
      status: "compacting",
      provider_session_id: "replacement-provider-thread",
      compaction_claim_token: replacement.claimToken,
      compact_requested_at: null,
    });
  });

  for (const injected of [
    { label: "boundary insert", table: "agent_messages", event: "INSERT" },
    { label: "provider reset", table: "agent_sessions", event: "UPDATE OF provider_session_id" },
    { label: "status finalize", table: "agent_sessions", event: "UPDATE OF status" },
  ] as const) {
    test(`${injected.label} failure rolls back every compaction fact`, async () => {
      const sessionId = await fixture();
      await setSessionState(pool, sessionId, "idle", `${injected.label}-provider-thread`);
      const claim = await claimManualCompaction(pool, sessionId);
      if (claim.outcome !== "claimed") throw new Error("claim failed");
      const requestId = "2026-07-27T01:00:04.123456Z";
      await pool.query(`UPDATE agent_sessions SET compact_requested_at = $2::timestamptz WHERE id = $1`, [
        sessionId,
        requestId,
      ]);
      const removeTrigger = await installFailureTrigger(pool, injected.table, injected.event, sessionId);
      try {
        await expect(
          finalizeCompactionBoundary(pool, {
            sessionId,
            trigger: "manual",
            claimToken: claim.claimToken,
            summary: `${injected.label} recap`,
            compactedThroughSeq: 0,
            createdAt: new Date(),
          }),
        ).rejects.toThrow("Failed to finalize compaction");
      } finally {
        await removeTrigger();
      }
      const persisted = await persistedCompactionState(pool, sessionId);
      expect(persisted.boundaries).toHaveLength(0);
      expect(persisted.session).toEqual({
        status: "compacting",
        provider_session_id: `${injected.label}-provider-thread`,
        compaction_claim_token: claim.claimToken,
        compact_requested_at: requestId,
      });
    });
  }

  test("a sequence conflict rolls back and returns no committed boundary to publish", async () => {
    const sessionId = await fixture();
    await setSessionState(pool, sessionId, "running", "auto-conflict-provider-thread");
    const removeTrigger = await installSeqConflictTrigger(pool, sessionId);
    try {
      await expect(
        finalizeCompactionBoundary(pool, {
          sessionId,
          trigger: "auto",
          summary: "must not escape a sequence conflict",
          compactedThroughSeq: 0,
          createdAt: new Date(),
        }),
      ).rejects.toThrow("Failed to finalize compaction");
    } finally {
      await removeTrigger();
    }
    const persisted = await persistedCompactionState(pool, sessionId);
    expect(persisted.boundaries).toHaveLength(0);
    expect(persisted.session).toEqual({
      status: "running",
      provider_session_id: "auto-conflict-provider-thread",
      compaction_claim_token: null,
      compact_requested_at: null,
    });
  });

  test("busy schedules coalesce on one exact SQL timestamp and exact-token cancel wins once", async () => {
    const sessionId = await fixture();
    await setSessionState(pool, sessionId, "running", "deferred-thread");

    const first = await scheduleDeferredCompaction(pool, sessionId);
    const duplicate = await scheduleDeferredCompaction(pool, sessionId);
    expect(first.outcome).toBe("scheduled");
    if (first.outcome !== "scheduled") throw new Error("deferred schedule failed");
    expect(duplicate).toEqual({ outcome: "scheduled", requestId: first.requestId, coalesced: true });
    expect(first.requestId).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    expect(await cancelDeferredCompaction(pool, sessionId, "2026-01-01T00:00:00.000000Z")).toBe("lost_claim");
    expect(await cancelDeferredCompaction(pool, sessionId, first.requestId)).toBe("cancelled");
    expect(await cancelDeferredCompaction(pool, sessionId, first.requestId)).toBe("lost_claim");
  });

  test("microsecond request IDs round-trip exactly and stale token A cannot clear rescheduled token B", async () => {
    const sessionId = await fixture();
    const requestA = "2026-07-27T12:34:56.123456Z";
    await setSessionState(pool, sessionId, "running", "exact-token-thread");
    await pool.query(`UPDATE agent_sessions SET compact_requested_at = $2::timestamptz WHERE id = $1`, [
      sessionId,
      requestA,
    ]);

    expect(await getDeferredCompactionRequest(pool, sessionId)).toMatchObject({ requestId: requestA });
    expect(await cancelDeferredCompaction(pool, sessionId, requestA)).toBe("cancelled");
    const rescheduled = await scheduleDeferredCompaction(pool, sessionId);
    if (rescheduled.outcome !== "scheduled") throw new Error("deferred reschedule failed");
    expect(rescheduled.requestId).not.toBe(requestA);

    expect(await cancelDeferredCompaction(pool, sessionId, requestA)).toBe("lost_claim");
    expect(
      await finalizeCompactionBoundary(pool, {
        sessionId,
        trigger: "deferred",
        requestId: requestA,
        summary: "stale token recap",
        compactedThroughSeq: 0,
        createdAt: new Date(),
      }),
    ).toEqual({ outcome: "lost_claim" });
    expect(await getDeferredCompactionRequest(pool, sessionId)).toMatchObject({
      requestId: rescheduled.requestId,
    });
  });

  test("schedule rejects settled states without writing a token", async () => {
    const sessionId = await fixture();
    expect(await scheduleDeferredCompaction(pool, sessionId)).toEqual({
      outcome: "not_schedulable",
      status: "idle",
    });
    expect(await getDeferredCompactionRequest(pool, sessionId)).toBeNull();
  });

  test("deferred finalize commits one correlated boundary, provider reset, token clear, and running status", async () => {
    const sessionId = await fixture();
    await setSessionState(pool, sessionId, "running", "deferred-provider-thread");
    const scheduled = await scheduleDeferredCompaction(pool, sessionId);
    if (scheduled.outcome !== "scheduled") throw new Error("deferred schedule failed");

    const finalized = await finalizeCompactionBoundary(pool, {
      sessionId,
      trigger: "deferred",
      requestId: scheduled.requestId,
      summary: "deferred committed recap",
      compactedThroughSeq: 0,
      createdAt: new Date("2026-07-27T02:00:00.000Z"),
    });
    expect(finalized.outcome).toBe("committed");
    if (finalized.outcome !== "committed") throw new Error("deferred finalize lost claim");
    expect(finalized.boundary.content).toEqual({
      type: "compact_boundary",
      summary: "deferred committed recap",
      compactedThroughSeq: 0,
      trigger: "deferred",
      requestId: scheduled.requestId,
    });
    const persisted = await persistedCompactionState(pool, sessionId);
    expect(persisted.session).toEqual({
      status: "running",
      provider_session_id: null,
      compaction_claim_token: null,
      compact_requested_at: null,
    });
    expect(persisted.boundaries).toHaveLength(1);
  });

  test("cancel or replacement token makes deferred finalize lose without mutating any compaction fact", async () => {
    const sessionId = await fixture();
    await setSessionState(pool, sessionId, "running", "cancel-wins-provider-thread");
    const scheduled = await scheduleDeferredCompaction(pool, sessionId);
    if (scheduled.outcome !== "scheduled") throw new Error("deferred schedule failed");
    expect(await cancelDeferredCompaction(pool, sessionId, scheduled.requestId)).toBe("cancelled");

    const finalized = await finalizeCompactionBoundary(pool, {
      sessionId,
      trigger: "deferred",
      requestId: scheduled.requestId,
      summary: "late recap",
      compactedThroughSeq: 0,
      createdAt: new Date(),
    });
    expect(finalized).toEqual({ outcome: "lost_claim" });
    const persisted = await persistedCompactionState(pool, sessionId);
    expect(persisted.boundaries).toHaveLength(0);
    expect(persisted.session).toEqual({
      status: "running",
      provider_session_id: "cancel-wins-provider-thread",
      compaction_claim_token: null,
      compact_requested_at: null,
    });
  });

  test("terminal failure serializes literal-NUL content and clears only the observed token", async () => {
    const sessionId = await fixture();
    await setSessionState(pool, sessionId, "running", "terminal-provider-thread");
    const scheduled = await scheduleDeferredCompaction(pool, sessionId);
    if (scheduled.outcome !== "scheduled") throw new Error("deferred schedule failed");

    const terminal = await finalizeDeferredCompactionTerminal(pool, {
      sessionId,
      requestId: scheduled.requestId,
      code: CONTEXT_COMPACTION_ERROR_CODES.failed,
      reason: "summary_timeout",
      message: `Scheduled context compaction timed out;${NUL} the turn continued with existing context.`,
      createdAt: new Date("2026-07-27T02:01:00.000Z"),
    });
    expect(terminal.outcome).toBe("committed");
    if (terminal.outcome !== "committed") throw new Error("terminal resolution lost claim");
    expect(terminal.event.content).toEqual({
      type: "error",
      message: "Scheduled context compaction timed out; the turn continued with existing context.",
      recoverable: true,
      code: "context_compaction_failed",
      requestId: scheduled.requestId,
      reason: "summary_timeout",
      turnContinued: true,
    });
    expect(await getDeferredCompactionRequest(pool, sessionId)).toBeNull();
    const persisted = await persistedCompactionState(pool, sessionId);
    expect(persisted.session?.provider_session_id).toBe("terminal-provider-thread");
  });

  test("persists oversize as non-recoverable while timeout and provider failures remain recoverable", async () => {
    for (const failure of [
      { reason: "input_exceeds_summary_limit", recoverable: false },
      { reason: "summary_timeout", recoverable: true },
      { reason: "provider_failure", recoverable: true },
    ] as const) {
      const sessionId = await fixture();
      await setSessionState(pool, sessionId, "running", `${failure.reason}-provider-thread`);
      const scheduled = await scheduleDeferredCompaction(pool, sessionId);
      if (scheduled.outcome !== "scheduled") throw new Error("deferred schedule failed");

      const terminal = await finalizeDeferredCompactionTerminal(pool, {
        sessionId,
        requestId: scheduled.requestId,
        code: CONTEXT_COMPACTION_ERROR_CODES.failed,
        reason: failure.reason,
        message: "Scheduled context compaction could not finish; the turn continued with existing context.",
        createdAt: new Date("2026-07-27T02:01:30.000Z"),
      });

      expect(terminal.outcome).toBe("committed");
      if (terminal.outcome !== "committed") throw new Error("terminal resolution lost claim");
      expect(terminal.event.content).toMatchObject({
        type: "error",
        reason: failure.reason,
        recoverable: failure.recoverable,
      });
    }
  });

  test("terminal-event insert failure rolls back and retains the exact request for retry", async () => {
    const sessionId = await fixture();
    const requestId = "2026-07-27T12:34:56.654321Z";
    await setSessionState(pool, sessionId, "running", "terminal-rollback-thread");
    await pool.query(`UPDATE agent_sessions SET compact_requested_at = $2::timestamptz WHERE id = $1`, [
      sessionId,
      requestId,
    ]);
    const failingPool = new Proxy(pool, {
      get(target, property, receiver) {
        if (property === "connect") {
          return async () => {
            const client = await target.connect();
            return new Proxy(client, {
              get(clientTarget, clientProperty, clientReceiver) {
                if (clientProperty === "query") {
                  return async (sql: string, params?: unknown[]) => {
                    if (sql.includes("INSERT INTO agent_messages") && sql.includes("'error'")) {
                      throw new Error("injected terminal insert failure");
                    }
                    return clientTarget.query(sql, params);
                  };
                }
                const value = Reflect.get(clientTarget, clientProperty, clientReceiver) as unknown;
                return typeof value === "function" ? value.bind(clientTarget) : value;
              },
            });
          };
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as PgPool;

    await expect(
      finalizeDeferredCompactionTerminal(failingPool, {
        sessionId,
        requestId,
        code: CONTEXT_COMPACTION_ERROR_CODES.failed,
        reason: "provider_failure",
        message: "redacted",
        createdAt: new Date(),
      }),
    ).rejects.toThrow("Failed to finalize compaction");
    expect(await getDeferredCompactionRequest(pool, sessionId)).toMatchObject({ requestId });
    const errors = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
         FROM agent_messages
        WHERE session_id = $1
          AND message_type = 'error'`,
      [sessionId],
    );
    expect(errors.rows[0]?.count).toBe("0");
  });

  test("automatic finalization adopts a request observed under its row lock instead of charging a second summary", async () => {
    const sessionId = await fixture();
    await setSessionState(pool, sessionId, "running", "auto-adopt-provider-thread");
    const scheduled = await scheduleDeferredCompaction(pool, sessionId);
    if (scheduled.outcome !== "scheduled") throw new Error("deferred schedule failed");

    const finalized = await finalizeCompactionBoundary(pool, {
      sessionId,
      trigger: "auto",
      summary: "automatic recap fulfills deferred request",
      compactedThroughSeq: 0,
      createdAt: new Date("2026-07-27T02:02:00.000Z"),
    });
    expect(finalized.outcome).toBe("committed");
    if (finalized.outcome !== "committed") throw new Error("auto finalize lost claim");
    expect(finalized.boundary.content).toMatchObject({
      type: "compact_boundary",
      trigger: "deferred",
      requestId: scheduled.requestId,
    });
    expect(await getDeferredCompactionRequest(pool, sessionId)).toBeNull();
  });

  test("cancel-before-auto-lock wins, while schedule-after-auto-lock remains pending", async () => {
    const cancelledSessionId = await fixture();
    await setSessionState(pool, cancelledSessionId, "running", "cancel-before-auto-thread");
    const cancelled = await scheduleDeferredCompaction(pool, cancelledSessionId);
    if (cancelled.outcome !== "scheduled") throw new Error("deferred schedule failed");
    expect(await cancelDeferredCompaction(pool, cancelledSessionId, cancelled.requestId)).toBe("cancelled");
    const afterCancel = await finalizeCompactionBoundary(pool, {
      sessionId: cancelledSessionId,
      trigger: "auto",
      summary: "auto recap after cancellation",
      compactedThroughSeq: 0,
      createdAt: new Date("2026-07-27T02:03:00.000Z"),
    });
    expect(afterCancel.outcome).toBe("committed");
    if (afterCancel.outcome !== "committed") throw new Error("auto finalize lost claim");
    expect(afterCancel.boundary.content).toMatchObject({ type: "compact_boundary", trigger: "auto" });

    const scheduledSessionId = await fixture();
    await setSessionState(pool, scheduledSessionId, "running", "schedule-after-auto-thread");
    const rowLocked = deferredSignal<void>();
    const releaseFinalizer = deferredSignal<void>();
    const barrierPool = new Proxy(pool, {
      get(target, property, receiver) {
        if (property === "connect") {
          return async () => {
            const client = await target.connect();
            return new Proxy(client, {
              get(clientTarget, clientProperty, clientReceiver) {
                if (clientProperty === "query") {
                  return async (sql: string, params?: unknown[]) => {
                    const result = await clientTarget.query(sql, params);
                    if (sql.includes("FOR UPDATE") && sql.includes("compact_requested_at")) {
                      rowLocked.resolve();
                      await releaseFinalizer.promise;
                    }
                    return result;
                  };
                }
                const value = Reflect.get(clientTarget, clientProperty, clientReceiver) as unknown;
                return typeof value === "function" ? value.bind(clientTarget) : value;
              },
            });
          };
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as PgPool;

    const finalizing = finalizeCompactionBoundary(barrierPool, {
      sessionId: scheduledSessionId,
      trigger: "auto",
      summary: "auto recap before deferred schedule",
      compactedThroughSeq: 0,
      createdAt: new Date("2026-07-27T02:04:00.000Z"),
    });
    await rowLocked.promise;
    let scheduleSettled = false;
    const scheduling = scheduleDeferredCompaction(pool, scheduledSessionId).finally(() => {
      scheduleSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(scheduleSettled).toBe(false);
    releaseFinalizer.resolve();

    const finalized = await finalizing;
    const scheduled = await scheduling;
    expect(finalized.outcome).toBe("committed");
    if (finalized.outcome !== "committed") throw new Error("auto finalize lost claim");
    expect(finalized.boundary.content).toMatchObject({ type: "compact_boundary", trigger: "auto" });
    expect(scheduled.outcome).toBe("scheduled");
    if (scheduled.outcome !== "scheduled") throw new Error("post-lock schedule failed");
    expect(await getDeferredCompactionRequest(pool, scheduledSessionId)).toMatchObject({
      requestId: scheduled.requestId,
    });
  });

  test("runaway archive serializes literal-NUL content and expires the request atomically", async () => {
    const requestedSessionId = await fixture();
    await setSessionState(pool, requestedSessionId, "running", "runaway-requested-thread");
    const scheduledBefore = await scheduleDeferredCompaction(pool, requestedSessionId);
    if (scheduledBefore.outcome !== "scheduled") throw new Error("pre-archive schedule failed");
    const archivedRequested = await archiveSessionWithDeferredCompactionExpiry(
      withNulRequestId(pool, scheduledBefore.requestId),
      requestedSessionId,
      new Date("2026-07-27T02:05:00.000Z"),
    );
    expect(archivedRequested.outcome).toBe("archived");
    if (archivedRequested.outcome !== "archived") throw new Error("runaway archive failed");
    expect(archivedRequested.event?.content).toMatchObject({
      type: "error",
      code: "context_compaction_expired",
      requestId: scheduledBefore.requestId,
      reason: "session_archived",
      turnContinued: false,
    });
    expect((await persistedCompactionState(pool, requestedSessionId)).session).toMatchObject({
      status: "archived",
      compact_requested_at: null,
    });

    const postLockSessionId = await fixture();
    await setSessionState(pool, postLockSessionId, "running", "runaway-post-lock-thread");
    const rowLocked = deferredSignal<void>();
    const releaseArchiver = deferredSignal<void>();
    const barrierPool = new Proxy(pool, {
      get(target, property, receiver) {
        if (property === "connect") {
          return async () => {
            const client = await target.connect();
            return new Proxy(client, {
              get(clientTarget, clientProperty, clientReceiver) {
                if (clientProperty === "query") {
                  return async (sql: string, params?: unknown[]) => {
                    const result = await clientTarget.query(sql, params);
                    if (sql.includes("FOR UPDATE") && sql.includes("compact_requested_at")) {
                      rowLocked.resolve();
                      await releaseArchiver.promise;
                    }
                    return result;
                  };
                }
                const value = Reflect.get(clientTarget, clientProperty, clientReceiver) as unknown;
                return typeof value === "function" ? value.bind(clientTarget) : value;
              },
            });
          };
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as PgPool;
    const archiving = archiveSessionWithDeferredCompactionExpiry(
      barrierPool,
      postLockSessionId,
      new Date("2026-07-27T02:06:00.000Z"),
    );
    await rowLocked.promise;
    let scheduleSettled = false;
    const scheduling = scheduleDeferredCompaction(pool, postLockSessionId).finally(() => {
      scheduleSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(scheduleSettled).toBe(false);
    releaseArchiver.resolve();

    expect(await archiving).toEqual({ outcome: "archived", event: null });
    expect(await scheduling).toEqual({ outcome: "not_schedulable", status: "archived" });
    expect((await persistedCompactionState(pool, postLockSessionId)).session).toMatchObject({
      status: "archived",
      compact_requested_at: null,
    });
  });

  test("outcome telemetry label contains no recap or request data", () => {
    expect(CONTEXT_COMPACTION_OUTCOME_LOG).toBe("context-compaction outcome");
  });
});
