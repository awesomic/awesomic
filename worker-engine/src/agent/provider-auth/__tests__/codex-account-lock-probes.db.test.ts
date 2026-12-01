/**
 * The database facts the Codex account lock judges a holder by, on real
 * PostgreSQL: a worker's liveness key lives exactly as long as its ownership
 * session, and a chat's recorded credential copies carry the runtime facts the
 * takeover rule needs.
 */
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { waitUntil } from "@/__tests__/helpers.ts";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import { openJobOwnershipSession } from "@/queue/job-ownership-lock.ts";
import { RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import { createCodexAccountLockProbes } from "../codex-account-lock.ts";

const DB_AVAILABLE = await isDbReachable();

function insertedId(result: { rows: Array<{ id: string }> }): string {
  const row = result.rows[0];
  if (!row) throw new Error("insert returned no row");
  return row.id;
}

async function inRolledBackTransaction(run: (client: pg.PoolClient) => Promise<void>) {
  const pool = (await getTestPool()) as unknown as pg.Pool;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await run(client);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

describe.skipIf(!DB_AVAILABLE)("Codex account lock probes", () => {
  test("a worker reads as alive exactly while its ownership session is open", async () => {
    const pool = (await getTestPool()) as unknown as pg.Pool;
    const databaseUrl = process.env.DATABASE_URL ?? "postgresql://worker:localdev@localhost:5432/worker_engine_test";
    const probes = createCodexAccountLockProbes(pool);
    const lost: string[] = [];
    const worker = await openJobOwnershipSession(databaseUrl, (reason) => lost.push(reason));
    const other = await openJobOwnershipSession(databaseUrl, () => undefined);
    try {
      expect(worker.workerId).not.toBe(other.workerId);
      expect(await probes.isWorkerAlive(worker.workerId)).toBe(true);
      expect(await probes.isWorkerAlive(randomUUID())).toBe(false);

      // The backend dies the way a SIGKILLed worker's connection does.
      await pool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_locks
          WHERE locktype = 'advisory' AND granted AND objsubid = 2
            AND classid::bigint = (hashtext('worker-process')::bigint & 4294967295)
            AND objid::bigint = (hashtext($1)::bigint & 4294967295)`,
        [worker.workerId],
      );
      await waitUntil(() => lost.length > 0, { label: "ownership lost" });
      await waitUntil(async () => !(await probes.isWorkerAlive(worker.workerId)), { label: "worker dead" });
      expect(await probes.isWorkerAlive(other.workerId)).toBe(true);
    } finally {
      await other.close();
      if (lost.length === 0) await worker.close();
    }
    // `close()` is `pg.Client.end()`, which resolves on the socket's "close"
    // event. Bun 1.3 emits that as soon as its own side shuts down, before
    // PostgreSQL has read the Terminate message and exited the backend, so the
    // backend may still hold the key for a few milliseconds. Wait for that exit
    // the same way the terminated-backend case above does.
    await waitUntil(async () => !(await probes.isWorkerAlive(other.workerId)), { label: "other worker dead" });
  }, 30_000);

  test("lists a chat's unreleased copies with their runtime, expiry and droplet state", async () => {
    await inRolledBackTransaction(async (client) => {
      const user = await client.query<{ id: string }>(
        `INSERT INTO users (email, password_hash) VALUES ('codex-lock-' || gen_random_uuid() || '@test.local', 'h')
         RETURNING id`,
      );
      const userId = insertedId(user);
      const team = await client.query<{ id: string }>(
        `INSERT INTO teams (name, slug) VALUES ('codex-lock', 'codex-lock-' || gen_random_uuid()) RETURNING id`,
      );
      const teamId = insertedId(team);
      const project = await client.query<{ id: string }>(
        `INSERT INTO projects (team_id, name, slug, kind, status, created_by)
         VALUES ($1, 'codex-lock', 'codex-lock-' || gen_random_uuid(), 'standard', 'active', $2) RETURNING id`,
        [teamId, userId],
      );
      const projectId = insertedId(project);
      const server = async (status: string) =>
        insertedId(
          await client.query<{ id: string }>(
            `INSERT INTO runtime_servers
               (team_id, project_id, status, region, provider_size_slug, provider_price_cents,
                awesomic_price_cents, purchased_by)
             VALUES ($1, $2, $3, 'nyc3', 's-2vcpu-4gb', 2400, 2900, $4)
             RETURNING id`,
            [teamId, projectId, status, userId],
          ),
        );
      const liveDroplet = await server("active");
      const deletedDroplet = await server("deleted");
      const liveCloudRunner = await server("active");
      await client.query(`UPDATE runtime_servers SET provider = '${RUNTIME_PROVIDER_CLOUD_RUNNER}' WHERE id = $1`, [
        liveCloudRunner,
      ]);

      // One chat is one task with its one active session.
      const session = async () => {
        const task = await client.query<{ id: string }>(
          `INSERT INTO tasks (team_id, created_by, title) VALUES ($1, $2, 'codex lock') RETURNING id`,
          [teamId, userId],
        );
        const created = await client.query<{ id: string }>(
          `INSERT INTO agent_sessions (id, task_id, provider, cwd_path)
           VALUES (gen_random_uuid(), $1, 'codex', '/tmp/codex-lock')
           RETURNING id`,
          [insertedId(task)],
        );
        return insertedId(created);
      };
      const sessionId = await session();
      const otherSessionId = await session();
      const accountId = randomUUID();
      const authEpoch = randomUUID();
      const copy = async (input: {
        sessionId?: string;
        accountId?: string;
        runtimeKind: string;
        serverId?: string;
        sandboxName?: string;
        expiresIn: string;
        released?: boolean;
      }) =>
        client.query(
          `INSERT INTO provider_auth_selections (
             agent_session_id, message_id, provider, auth_source, actor_user_id_snapshot,
             account_id_snapshot, account_label_snapshot, auth_epoch_snapshot, funding_source,
             materialization_generation, materialization_started_at, materialization_expires_at,
             materialization_runtime_kind, materialization_runtime_server_id, materialization_sandbox_name
           )
           VALUES ($1, gen_random_uuid(), 'codex', 'user_subscription', $2, $3, 'Work', $4,
                   'personal_subscription', $5,
                   CASE WHEN $5::uuid IS NULL THEN NULL ELSE NOW() - INTERVAL '2 days' END,
                   CASE WHEN $5::uuid IS NULL THEN NULL ELSE NOW() + $6::interval END,
                   $7, $8, $9)`,
          [
            input.sessionId ?? sessionId,
            userId,
            input.accountId ?? accountId,
            authEpoch,
            input.released ? null : randomUUID(),
            input.expiresIn,
            input.released ? null : input.runtimeKind,
            input.released ? null : (input.serverId ?? null),
            input.released ? null : (input.sandboxName ?? null),
          ],
        );
      await copy({ runtimeKind: "vercel", sandboxName: "chat-vm", expiresIn: "1 day" });
      await copy({ runtimeKind: "vercel", sandboxName: "old-vm", expiresIn: "-1 minute" });
      await copy({ runtimeKind: "digitalocean", serverId: liveDroplet, expiresIn: "1 day" });
      await copy({ runtimeKind: "digitalocean", serverId: deletedDroplet, expiresIn: "1 day" });
      await copy({ runtimeKind: RUNTIME_PROVIDER_CLOUD_RUNNER, serverId: liveCloudRunner, expiresIn: "1 day" });
      await copy({ runtimeKind: "host", expiresIn: "1 day" });
      // Released, another chat, another account: none of them is this chat's copy on this account.
      await copy({ runtimeKind: "vercel", expiresIn: "1 day", released: true });
      await copy({ sessionId: otherSessionId, runtimeKind: "vercel", sandboxName: "x", expiresIn: "1 day" });
      await copy({ accountId: randomUUID(), runtimeKind: "vercel", sandboxName: "x", expiresIn: "1 day" });

      const copies = await createCodexAccountLockProbes(client).listCredentialCopies({
        sessionId,
        accountId,
        authEpoch,
      });
      const key = (c: { runtimeKind: string | null; sandboxName: string | null }) =>
        `${c.runtimeKind}:${c.sandboxName}`;
      expect(
        [...copies].sort((a, b) => key(a).localeCompare(key(b)) || Number(a.serverDeleted) - Number(b.serverDeleted)),
      ).toEqual([
        { runtimeKind: RUNTIME_PROVIDER_CLOUD_RUNNER, sandboxName: null, expired: false, serverDeleted: false },
        { runtimeKind: "digitalocean", sandboxName: null, expired: false, serverDeleted: false },
        { runtimeKind: "digitalocean", sandboxName: null, expired: false, serverDeleted: true },
        { runtimeKind: "host", sandboxName: null, expired: false, serverDeleted: false },
        { runtimeKind: "vercel", sandboxName: "chat-vm", expired: false, serverDeleted: false },
        { runtimeKind: "vercel", sandboxName: "old-vm", expired: true, serverDeleted: false },
      ]);
    });
  });
});
