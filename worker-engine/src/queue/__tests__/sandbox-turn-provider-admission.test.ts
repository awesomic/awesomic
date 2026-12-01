import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient, withTx } from "@/__tests__/setup.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  admitMemoryRefreshProviderRequest,
  admitSandboxProviderRequest,
  claimSandboxTurnRecovery,
  sandboxProviderAdmissionState,
  sandboxProviderCheckoutGeneration,
} from "../sandbox-turn-provider-admission.ts";

const DB_AVAILABLE = await isDbReachable();
const describeDatabase = DB_AVAILABLE ? describe : describe.skip;

describe("sandbox turn provider admission", () => {
  test("denies cross-run and stale-attempt refresh admission, then admits the exact attempt only once", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const exact = {
      runId: "run-1",
      attemptId: "attempt-1",
      issuer: { kind: "sandbox" as const, tokenIdentity: "issuer-1", expiresAt: Date.now() + 60_000 },
      sandboxName: "sandbox-1",
    };
    let admitted = false;
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        const matches = params[0] === exact.runId && params[1] === exact.attemptId;
        const rowCount = matches && !admitted ? 1 : 0;
        if (rowCount === 1) admitted = true;
        return { rowCount, rows: [] };
      },
    } as unknown as PgPool;
    expect(await admitMemoryRefreshProviderRequest(pool, { ...exact, runId: "run-2" })).toBe(false);
    expect(await admitMemoryRefreshProviderRequest(pool, { ...exact, attemptId: "attempt-2" })).toBe(false);
    expect(await admitMemoryRefreshProviderRequest(pool, exact)).toBe(true);
    expect(await admitMemoryRefreshProviderRequest(pool, exact)).toBe(false);
    expect(calls[0]?.sql).toContain("status = 'reserved'");
    expect(calls[0]?.sql).toContain("lease_expires_at > NOW()");
    expect(calls[0]?.sql).toContain("provider_admitted_at IS NULL");
    expect(calls[0]?.sql).toContain("issuer.issuer_key = $3");
    expect(calls[0]?.sql).toContain("issuer.sandbox_name = $4");
    expect(calls[0]?.sql).toContain("issuer.closed_at IS NULL");
    expect(calls.map((call) => call.params)).toEqual([
      ["run-2", "attempt-1", "sandbox:issuer-1", "sandbox-1"],
      ["run-1", "attempt-2", "sandbox:issuer-1", "sandbox-1"],
      ["run-1", "attempt-1", "sandbox:issuer-1", "sandbox-1"],
      ["run-1", "attempt-1", "sandbox:issuer-1", "sandbox-1"],
    ]);
  });

  test("marks only the exact ledger-owned turn generation", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return { rowCount: 1, rows: [] };
      },
    } as unknown as PgPool;
    expect(
      await admitSandboxProviderRequest(pool, {
        sessionId: "session-1",
        turnId: "turn-1",
        recoveryGeneration: 0,
        recoveryOwner: null,
      }),
    ).toBe(true);
    // Rolling-deploy bridge: seed the ledger from a pre-208 checkout first.
    expect(calls[0]?.sql).toContain("INSERT INTO sandbox_turn_admissions");
    expect(calls[0]?.sql).toContain("message_type = 'message'");
    expect(calls[0]?.sql).toContain("ON CONFLICT (session_id, turn_id) DO NOTHING");
    expect(calls[0]?.params).toEqual(["turn-1", "session-1"]);
    expect(calls[1]?.sql).toContain("UPDATE sandbox_turn_admissions");
    expect(calls[1]?.sql).toContain("admitted_at = COALESCE");
    expect(calls[1]?.sql).toContain("recovery_claimed_at IS NULL");
    expect(calls[1]?.params).toEqual(["turn-1", "session-1", 0, null]);
  });

  test("claims recovery once and classifies durable blockers", async () => {
    const claimedPool = {
      query: async () => ({ rowCount: 1, rows: [{ recovery_owner: "owner-1" }] }),
    } as unknown as PgPool;
    await expect(claimSandboxTurnRecovery(claimedPool, { sessionId: "session-1", turnId: "turn-1" })).resolves.toEqual({
      state: "claimed",
      recoveryOwner: "owner-1",
    });

    for (const [row, expected] of [
      [{ admitted: false, claimed: true }, { state: "already_claimed" }],
      [{ admitted: true, claimed: false }, { state: "provider_admitted" }],
    ] as const) {
      let call = 0;
      const pool = {
        query: async () => (call++ === 0 ? { rowCount: 0, rows: [] } : { rowCount: 1, rows: [row] }),
      } as unknown as PgPool;
      await expect(claimSandboxTurnRecovery(pool, { sessionId: "session-1", turnId: "turn-1" })).resolves.toEqual(
        expected,
      );
    }
  });

  test("fails closed when durable admission evidence is missing", async () => {
    const pool = {
      query: async () => ({ rowCount: 0, rows: [] }),
    } as unknown as PgPool;
    await expect(sandboxProviderAdmissionState(pool, { sessionId: "session-1", turnId: "turn-1" })).rejects.toThrow(
      "evidence is unavailable",
    );
  });

  test("distinguishes admitted from provably absent", async () => {
    for (const admitted of [false, true]) {
      const pool = {
        query: async () => ({ rowCount: 1, rows: [{ admitted }] }),
      } as unknown as PgPool;
      expect(await sandboxProviderAdmissionState(pool, { sessionId: "session-1", turnId: "turn-1" })).toBe(
        admitted ? "present" : "absent",
      );
    }
  });

  test("resumes the durable replacement generation after worker redelivery", async () => {
    for (const [claimed, recoveryOwner, expected] of [
      [false, null, { recoveryGeneration: 0, recoveryOwner: null }],
      [true, "owner-2", { recoveryGeneration: 1, recoveryOwner: "owner-2" }],
    ] as const) {
      const pool = {
        query: async () => ({ rowCount: 1, rows: [{ admitted: false, claimed, recovery_owner: recoveryOwner }] }),
      } as unknown as PgPool;
      await expect(
        sandboxProviderCheckoutGeneration(pool, { sessionId: "session-1", turnId: "turn-1" }),
      ).resolves.toEqual(expected);
    }
  });

  test("blocks worker redelivery after either generation admitted provider work", async () => {
    for (const claimed of [false, true]) {
      const pool = {
        query: async () => ({ rowCount: 1, rows: [{ admitted: true, claimed }] }),
      } as unknown as PgPool;
      await expect(sandboxProviderCheckoutGeneration(pool, { sessionId: "session-1", turnId: "turn-1" })).resolves.toBe(
        "provider_admitted",
      );
    }
  });

  test("fails before sandbox checkout when the ledger returns no evidence row", async () => {
    const pool = {
      query: async () => ({ rowCount: 0, rows: [] }),
    } as unknown as PgPool;
    await expect(sandboxProviderCheckoutGeneration(pool, { sessionId: "session-1", turnId: "turn-1" })).rejects.toThrow(
      "checkout evidence is unavailable",
    );
  });
});

describeDatabase("sandbox turn provider admission (real postgres)", () => {
  async function seedMemoryRefreshAuthority(
    client: PgClient,
    options: {
      sandboxName?: string;
      closed?: boolean;
      expiredLease?: boolean;
    } = {},
  ): Promise<{
    runId: string;
    attemptId: string;
    issuer: { kind: "sandbox"; tokenIdentity: string; expiresAt: number };
    sandboxName: string;
  }> {
    const userId = randomUUID();
    const runId = randomUUID();
    const attemptId = randomUUID();
    const tokenIdentity = randomUUID();
    const sandboxName = options.sandboxName ?? `memory-refresh-${runId}`;
    await client.query(
      `INSERT INTO users (id, email, password_hash, name)
       VALUES ($1, $2, 'x', 'memory refresh admission')`,
      [userId, `memory-refresh-admission-${userId}@test.local`],
    );
    await client.query(
      `INSERT INTO personal_memory_refresh_runs
         (id, attempt_id, user_id, local_date, requested_provider, requested_model,
          reserved_cost_usd, status, lease_expires_at)
       VALUES ($1, $2, $3, CURRENT_DATE, 'cursor', 'cursor/gemini-3.7-flash-high',
               0.01, 'reserved', NOW() + INTERVAL '5 minutes')`,
      [runId, attemptId, userId],
    );
    await client.query(
      `INSERT INTO cursor_jwt_issuers
         (issuer_key, turn_id, sandbox_name, lease_owner, lease_expires_at, expires_at,
          closed_at, close_reason, owner_kind, refresh_run_id, refresh_attempt_id)
       VALUES ($1, NULL, $2, $3,
               NOW() + CASE WHEN $4 THEN INTERVAL '-1 second' ELSE INTERVAL '5 minutes' END,
               NOW() + INTERVAL '5 minutes',
               CASE WHEN $5 THEN NOW() ELSE NULL END,
               CASE WHEN $5 THEN 'turn_finished' ELSE NULL END,
               'memory_refresh', $6, $7)`,
      [
        `sandbox:${tokenIdentity}`,
        sandboxName,
        randomUUID(),
        options.expiredLease ?? false,
        options.closed ?? false,
        runId,
        attemptId,
      ],
    );
    return {
      runId,
      attemptId,
      issuer: { kind: "sandbox", tokenIdentity, expiresAt: Date.now() + 300_000 },
      sandboxName,
    };
  }

  async function seedSession(client: PgClient): Promise<string> {
    const teamId = randomUUID();
    const userId = randomUUID();
    const taskId = randomUUID();
    const sessionId = randomUUID();
    await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'sandbox admission', $2)`, [
      teamId,
      `sandbox-admission-${teamId}`,
    ]);
    await client.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'test', $3)`, [
      userId,
      `sandbox-admission-${userId}@test.local`,
      teamId,
    ]);
    await client.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'sandbox admission', $2, $3)`, [
      taskId,
      teamId,
      userId,
    ]);
    await client.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'codex', '/tmp')`,
      [sessionId, taskId],
    );
    return sessionId;
  }

  test("rejects a server-owned repair turn without persisted admission evidence", async () => {
    await withTx(await getTestPool(), async (client) => {
      const pool = client as unknown as PgPool;
      const sessionId = await seedSession(client);
      const repairTurnId = randomUUID();

      await expect(sandboxProviderCheckoutGeneration(pool, { sessionId, turnId: repairTurnId })).rejects.toThrow(
        "Sandbox provider checkout evidence is unavailable",
      );
      expect(
        await admitSandboxProviderRequest(pool, {
          sessionId,
          turnId: repairTurnId,
          recoveryGeneration: 0,
          recoveryOwner: null,
        }),
      ).toBe(false);
    });
  });

  test("admits only the exact live Memory refresh issuer and denies replay", async () => {
    await withTx(await getTestPool(), async (client) => {
      const pool = client as unknown as PgPool;
      const exact = await seedMemoryRefreshAuthority(client);
      expect(
        await admitMemoryRefreshProviderRequest(pool, {
          ...exact,
          issuer: { ...exact.issuer, tokenIdentity: randomUUID() },
        }),
      ).toBe(false);
      expect(await admitMemoryRefreshProviderRequest(pool, { ...exact, sandboxName: "wrong-sandbox" })).toBe(false);
      expect(await admitMemoryRefreshProviderRequest(pool, exact)).toBe(true);
      expect(await admitMemoryRefreshProviderRequest(pool, exact)).toBe(false);
    });
  });

  test("denies closed and lease-expired Memory refresh issuers", async () => {
    await withTx(await getTestPool(), async (client) => {
      const pool = client as unknown as PgPool;
      const closed = await seedMemoryRefreshAuthority(client, { closed: true });
      const expired = await seedMemoryRefreshAuthority(client, { expiredLease: true });
      expect(await admitMemoryRefreshProviderRequest(pool, closed)).toBe(false);
      expect(await admitMemoryRefreshProviderRequest(pool, expired)).toBe(false);
    });
  });

  test("mints a fresh replacement owner on redelivery of a claimed turn", async () => {
    await withTx(await getTestPool(), async (client) => {
      const pool = client as unknown as PgPool;
      const sessionId = await seedSession(client);
      const turnId = randomUUID();
      await client.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, 1, 'user', 'message', '{}'::jsonb)`,
        [turnId, sessionId],
      );

      await expect(sandboxProviderCheckoutGeneration(pool, { sessionId, turnId })).resolves.toEqual({
        recoveryGeneration: 0,
        recoveryOwner: null,
      });
      const claim = await claimSandboxTurnRecovery(pool, { sessionId, turnId });
      if (claim.state !== "claimed") throw new Error(`expected claimed, got ${claim.state}`);
      await expect(claimSandboxTurnRecovery(pool, { sessionId, turnId })).resolves.toEqual({
        state: "already_claimed",
      });

      const redelivered = await sandboxProviderCheckoutGeneration(pool, { sessionId, turnId });
      if (redelivered === "provider_admitted" || redelivered.recoveryGeneration !== 1) {
        throw new Error("expected the sole replacement generation");
      }
      // A stale token minted under the prior owner must die with the bump.
      expect(redelivered.recoveryOwner).not.toBe(claim.recoveryOwner);
      expect(
        await admitSandboxProviderRequest(pool, {
          sessionId,
          turnId,
          recoveryGeneration: 1,
          recoveryOwner: redelivered.recoveryOwner,
        }),
      ).toBe(true);
      expect(
        await admitSandboxProviderRequest(pool, {
          sessionId,
          turnId,
          recoveryGeneration: 1,
          recoveryOwner: claim.recoveryOwner,
        }),
      ).toBe(false);
    });
  });

  test("admits a pre-208 worker's in-flight turn that has no ledger row yet", async () => {
    // Rolling-deploy bridge: the old worker checked out via agent_messages
    // columns only; the new broker must seed the ledger from that evidence
    // instead of denying the provider request.
    await withTx(await getTestPool(), async (client) => {
      const pool = client as unknown as PgPool;
      const sessionId = await seedSession(client);
      const turnId = randomUUID();
      await client.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, 1, 'user', 'message', '{}'::jsonb)`,
        [turnId, sessionId],
      );

      expect(
        await admitSandboxProviderRequest(pool, { sessionId, turnId, recoveryGeneration: 0, recoveryOwner: null }),
      ).toBe(true);
      expect(await sandboxProviderAdmissionState(pool, { sessionId, turnId })).toBe("present");
      await expect(sandboxProviderCheckoutGeneration(pool, { sessionId, turnId })).resolves.toBe("provider_admitted");
    });
  });

  test("denies a turn with neither a ledger row nor legacy evidence", async () => {
    await withTx(await getTestPool(), async (client) => {
      const pool = client as unknown as PgPool;
      const sessionId = await seedSession(client);

      expect(
        await admitSandboxProviderRequest(pool, {
          sessionId,
          turnId: randomUUID(),
          recoveryGeneration: 0,
          recoveryOwner: null,
        }),
      ).toBe(false);
    });
  });

  test("reconciles a legacy admission written after the ledger row was seeded", async () => {
    // Rolling-deploy bridge: an old broker latched admitted_at onto the
    // agent_messages columns after a new worker seeded the ledger; the next
    // checkout must still refuse to replay the turn.
    await withTx(await getTestPool(), async (client) => {
      const pool = client as unknown as PgPool;
      const sessionId = await seedSession(client);
      const turnId = randomUUID();
      await client.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, 1, 'user', 'message', '{}'::jsonb)`,
        [turnId, sessionId],
      );
      await expect(sandboxProviderCheckoutGeneration(pool, { sessionId, turnId })).resolves.toEqual({
        recoveryGeneration: 0,
        recoveryOwner: null,
      });
      await client.query(`UPDATE agent_messages SET sandbox_provider_admitted_at = NOW() WHERE id = $1`, [turnId]);

      await expect(sandboxProviderCheckoutGeneration(pool, { sessionId, turnId })).resolves.toBe("provider_admitted");
    });
  });

  test("carries in-flight migration-202 evidence over on first checkout", async () => {
    await withTx(await getTestPool(), async (client) => {
      const pool = client as unknown as PgPool;
      const sessionId = await seedSession(client);
      const turnId = randomUUID();
      await client.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, sandbox_provider_admitted_at)
         VALUES ($1, $2, 1, 'user', 'message', '{}'::jsonb, NOW())`,
        [turnId, sessionId],
      );

      await expect(sandboxProviderCheckoutGeneration(pool, { sessionId, turnId })).resolves.toBe("provider_admitted");
    });
  });
});
