import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { isDbReachable } from "@/__tests__/setup.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  createMemoryRefreshService,
  createTestOnlyEnforcedMemoryRefreshDistiller,
  MEMORY_REFRESH_MODEL,
  MEMORY_REFRESH_PROVIDER,
} from "../memory-refresh-service.ts";

const DB_REACHABLE = await isDbReachable();
const { Pool } = pg;
const connectionString = process.env.DATABASE_URL ?? "postgresql://worker:localdev@localhost:5432/worker_engine_test";
const adminPool = new Pool({ connectionString, max: 2 });
const migrationSql = readFileSync(
  new URL("../../db/migrations/262-personal-memory-refresh.sql", import.meta.url),
  "utf8",
);
const haikuRouteMigrationSql = readFileSync(
  new URL("../../db/migrations/335-memory-refresh-haiku-route.sql", import.meta.url),
  "utf8",
);
const downMigrationSql = readFileSync(
  new URL("../../db/migrations/262-personal-memory-refresh.down.sql", import.meta.url),
  "utf8",
);
let schema = "";
let pool: InstanceType<typeof Pool>;

beforeEach(async () => {
  schema = `memory_refresh_${randomUUID().replaceAll("-", "")}`;
  await adminPool.query(`CREATE SCHEMA ${schema}`);
  pool = new Pool({ connectionString, max: 5, options: `-c search_path=${schema},public` });
  await pool.query(`
    CREATE TABLE users (id UUID PRIMARY KEY);
    CREATE TABLE memberships (user_id UUID NOT NULL, team_id UUID NOT NULL);
    CREATE TABLE projects (id UUID PRIMARY KEY, team_id UUID NOT NULL);
    CREATE TABLE tasks (id UUID PRIMARY KEY, project_id UUID NOT NULL, created_by UUID NOT NULL);
    CREATE TABLE agent_sessions (id UUID PRIMARY KEY, task_id UUID NOT NULL);
    CREATE TABLE agent_messages (
      id UUID PRIMARY KEY,
      session_id UUID NOT NULL,
      role TEXT NOT NULL,
      message_type TEXT NOT NULL,
      content JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE memory_transfer_actions (source_message_id UUID);
    CREATE TYPE personal_memory_source_kind AS ENUM ('manual_import','manual_edit','agent_explicit','agent_transfer','daily_refresh');
    CREATE TABLE personal_memory (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      category TEXT NOT NULL,
      content TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      source_kind personal_memory_source_kind NOT NULL,
      source_message_id UUID REFERENCES agent_messages(id) ON DELETE SET NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE personal_memory_versions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      memory_id UUID NOT NULL REFERENCES personal_memory(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      category TEXT NOT NULL,
      content TEXT NOT NULL,
      source_kind personal_memory_source_kind NOT NULL,
      source_message_id UUID REFERENCES agent_messages(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(memory_id,revision)
    );
    CREATE TABLE personal_memory_state (
      user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      revision BIGINT NOT NULL DEFAULT 0,
      source_cursor TEXT,
      activation_cursor TEXT,
      last_refreshed_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(migrationSql);
  await pool.query(haikuRouteMigrationSql);
});

afterEach(async () => {
  await pool?.end();
  if (schema) await adminPool.query(`DROP SCHEMA ${schema} CASCADE`);
});

async function seedRefreshUser(options: { initializeTimezone?: boolean } = {}): Promise<string> {
  const userId = randomUUID();
  const teamId = randomUUID();
  const projectId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  await pool.query("INSERT INTO users (id) VALUES ($1)", [userId]);
  if (options.initializeTimezone !== false) {
    await pool.query(
      "UPDATE personal_memory_refresh_settings SET timezone=$2,timezone_initialized_at=NOW() WHERE user_id=$1",
      [userId, "America/Los_Angeles"],
    );
  }
  await pool.query("INSERT INTO memberships (user_id,team_id) VALUES ($1,$2)", [userId, teamId]);
  await pool.query("INSERT INTO projects (id,team_id) VALUES ($1,$2)", [projectId, teamId]);
  await pool.query("INSERT INTO tasks (id,project_id,created_by) VALUES ($1,$2,$3)", [taskId, projectId, userId]);
  await pool.query("INSERT INTO agent_sessions (id,task_id) VALUES ($1,$2)", [sessionId, taskId]);
  await pool.query(
    `INSERT INTO agent_messages (id,session_id,role,message_type,content,created_at)
     VALUES ($1,$2,'user','message',$3::jsonb,'2026-09-09T03:00:00Z')`,
    [
      randomUUID(),
      sessionId,
      JSON.stringify({
        type: "message",
        role: "user",
        text: "Remember that concise answers are preferred.",
        author: { id: userId },
      }),
    ],
  );
  // Leaves room in the monthly cap for exactly one Haiku reservation (~$0.0013).
  await pool.query(
    `INSERT INTO personal_memory_refresh_runs
       (user_id,local_date,requested_provider,requested_model,reserved_cost_usd,consumed_cost_usd,released_cost_usd,
        status,finished_at,created_at)
     VALUES ($1,'2026-09-01',$2,$3,0.198200,0.198200,0,'succeeded',NOW(),NOW())`,
    [userId, MEMORY_REFRESH_PROVIDER, MEMORY_REFRESH_MODEL],
  );
  return userId;
}

describe.skipIf(!DB_REACHABLE)("personal Memory refresh accounting (real PostgreSQL)", () => {
  test("keeps default-on refresh ineligible until timezone sync establishes the user's local day", async () => {
    const userId = await seedRefreshUser({ initializeTimezone: false });
    let providerCalls = 0;
    const distiller = createTestOnlyEnforcedMemoryRefreshDistiller({
      route: { provider: MEMORY_REFRESH_PROVIDER, model: MEMORY_REFRESH_MODEL },
      async distill() {
        providerCalls += 1;
        return {
          output: { operations: [] },
          acceptedProvider: MEMORY_REFRESH_PROVIDER,
          acceptedModel: MEMORY_REFRESH_MODEL,
          inputTokens: 180,
          outputTokens: 2,
          costUsd: 0.0008,
        };
      },
    });
    const service = createMemoryRefreshService(pool as unknown as PgPool, { distiller });

    await expect(service.dueUserIds()).resolves.not.toContain(userId);
    await expect(service.runUser(userId)).resolves.toBe("skipped");
    expect(providerCalls).toBe(0);

    const timezone = "Pacific/Kiritimati";
    await service.updateSettings(userId, { timezone, window_start_minute: 0 });
    await expect(service.dueUserIds()).resolves.toContain(userId);
    await expect(service.runUser(userId)).resolves.toBe("succeeded");
    expect(providerCalls).toBe(1);
    await expect(
      pool.query("SELECT revision,source_cursor FROM personal_memory_state WHERE user_id=$1", [userId]),
    ).resolves.toMatchObject({ rows: [{ revision: "1", source_cursor: expect.any(String) }] });
    const run = await pool.query<{ local_date: string; expected_local_date: string }>(
      `SELECT local_date::text, (NOW() AT TIME ZONE $2)::date::text AS expected_local_date
         FROM personal_memory_refresh_runs
        WHERE user_id=$1 AND local_date <> '2026-09-01' ORDER BY created_at DESC LIMIT 1`,
      [userId, timezone],
    );
    expect(run.rows[0]?.local_date).toBe(run.rows[0]?.expected_local_date);
  });

  test("records an empty refresh day instead of failing the whole tick", async () => {
    // Every other seed here leaves a distillable message behind, so the
    // empty-result branch had no coverage at all — and its settings UPDATE
    // named $2 both as the status enum and in a text comparison, which Postgres
    // refuses to plan. The reservation rolled back, the failure bookkeeping that
    // pauses a user rolled back with it, and the daemon retried every five
    // minutes forever. This drives a user with nothing left to distill.
    const userId = await seedRefreshUser();
    await pool.query("DELETE FROM agent_messages");

    const distiller = createTestOnlyEnforcedMemoryRefreshDistiller({
      route: { provider: MEMORY_REFRESH_PROVIDER, model: MEMORY_REFRESH_MODEL },
      async distill() {
        throw new Error("the provider must never be reached for an empty day");
      },
    });
    // Pinned, because the seed leaves `window_start_minute` at its default of
    // 120 and `reserve()` returns before this branch until the user's local
    // clock passes 02:00. On the real clock this test therefore passed all day
    // and failed between 00:00 and 01:59 in America/Los_Angeles — two red hours
    // out of every twenty-four, which is how it reached main green.
    const service = createMemoryRefreshService(pool as unknown as PgPool, {
      distiller,
      now: () => new Date("2026-09-09T20:00:00Z"),
    });

    await expect(service.runUser(userId)).resolves.toBe("skipped");

    const settings = await pool.query<{
      last_status: string;
      consecutive_failures: number;
      enabled: boolean;
      paused_reason: string | null;
    }>(
      `SELECT last_status,consecutive_failures,enabled,paused_reason
         FROM personal_memory_refresh_settings WHERE user_id=$1`,
      [userId],
    );
    expect(settings.rows[0]).toMatchObject({
      last_status: "empty_result",
      consecutive_failures: 0,
      enabled: true,
      paused_reason: null,
    });

    const runs = await pool.query<{ status: string }>(
      `SELECT status FROM personal_memory_refresh_runs
        WHERE user_id=$1 AND local_date <> '2026-09-01'`,
      [userId],
    );
    expect(runs.rows.map((row) => row.status)).toEqual(["empty_result"]);
  });

  test("allows a retired fact to be re-added while still rejecting two active duplicates", async () => {
    const userId = await seedRefreshUser();
    const category = "preferences";
    const digest = "same-digest";
    const first = await pool.query<{ id: string }>(
      `INSERT INTO personal_memory (user_id,category,content,content_digest,source_kind)
       VALUES ($1,$2,'First copy',$3,'daily_refresh') RETURNING id`,
      [userId, category, digest],
    );
    await pool.query("UPDATE personal_memory SET retired_at=NOW(),retire_reason='Superseded' WHERE id=$1", [
      first.rows[0]?.id,
    ]);

    await expect(
      pool.query(
        `INSERT INTO personal_memory (user_id,category,content,content_digest,source_kind)
         VALUES ($1,$2,'Re-added copy',$3,'daily_refresh')`,
        [userId, category, digest],
      ),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expect(
      pool.query(
        `INSERT INTO personal_memory (user_id,category,content,content_digest,source_kind)
         VALUES ($1,$2,'Active duplicate',$3,'daily_refresh')`,
        [userId, category, digest],
      ),
    ).rejects.toMatchObject({ code: "23505" });
  });

  test("restores the original uniqueness contract on a clean disposable down/up cycle", async () => {
    await pool.query(downMigrationSql);
    const restored = await pool.query<{ constraint_name: string }>(
      `SELECT constraint_name FROM information_schema.table_constraints
        WHERE table_schema=current_schema() AND table_name='personal_memory'
          AND constraint_type='UNIQUE' AND constraint_name='personal_memory_user_id_category_content_digest_key'`,
    );
    expect(restored.rows).toHaveLength(1);

    await pool.query(migrationSql);
    const partial = await pool.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE schemaname=current_schema() AND indexname='personal_memory_active_user_category_digest_key'",
    );
    expect(partial.rows[0]?.indexdef).toContain("WHERE (retired_at IS NULL)");
  });

  test("removes retired duplicates before restoring down migration uniqueness", async () => {
    const userId = await seedRefreshUser();
    await pool.query(
      `INSERT INTO personal_memory (user_id,category,content,content_digest,source_kind,retired_at)
       VALUES ($1,'topics','Retired one','shared-digest','daily_refresh',NOW()),
              ($1,'topics','Retired two','shared-digest','daily_refresh',NOW())`,
      [userId],
    );
    await pool.query("BEGIN");
    await expect(pool.query(downMigrationSql)).resolves.toBeDefined();
    const retired = await pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM personal_memory WHERE user_id=$1",
      [userId],
    );
    expect(retired.rows[0]?.count).toBe("0");
    const restored = await pool.query<{ constraint_name: string }>(
      `SELECT constraint_name FROM information_schema.table_constraints
        WHERE table_schema=current_schema() AND table_name='personal_memory'
          AND constraint_type='UNIQUE' AND constraint_name='personal_memory_user_id_category_content_digest_key'`,
    );
    expect(restored.rows).toHaveLength(1);
    await pool.query("ROLLBACK");
    const stillPartial = await pool.query<{ present: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM pg_indexes WHERE schemaname=current_schema()
          AND indexname='personal_memory_active_user_category_digest_key'
       ) AS present`,
    );
    expect(stillPartial.rows[0]?.present).toBe(true);
  });

  test("serializes concurrent daily claims so consumed cost plus the live reservation cannot exceed the monthly cap", async () => {
    const userId = await seedRefreshUser();
    let releaseProvider!: () => void;
    const providerGate = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });
    let providerStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      providerStarted = resolve;
    });
    let providerCalls = 0;
    const distiller = createTestOnlyEnforcedMemoryRefreshDistiller({
      route: { provider: MEMORY_REFRESH_PROVIDER, model: MEMORY_REFRESH_MODEL },
      async distill() {
        providerCalls += 1;
        providerStarted();
        await providerGate;
        return {
          output: { operations: [] },
          acceptedProvider: MEMORY_REFRESH_PROVIDER,
          acceptedModel: MEMORY_REFRESH_MODEL,
          inputTokens: 180,
          outputTokens: 2,
          costUsd: 0.0008,
        };
      },
    });
    const typedPool = pool as unknown as PgPool;
    const first = createMemoryRefreshService(typedPool, {
      now: () => new Date("2026-09-09T12:00:00Z"),
      distiller,
    }).runUser(userId);
    await started;
    const second = createMemoryRefreshService(typedPool, {
      now: () => new Date("2026-09-10T12:00:00Z"),
      distiller,
    }).runUser(userId);

    await expect(second).resolves.toBe("skipped");
    releaseProvider();
    await expect(first).resolves.toBe("succeeded");

    expect(providerCalls).toBe(1);
    const rows = await pool.query<{
      status: string;
      reserved_cost_usd: string;
      consumed_cost_usd: string;
      released_cost_usd: string;
    }>(
      `SELECT status,reserved_cost_usd,consumed_cost_usd,released_cost_usd
         FROM personal_memory_refresh_runs WHERE user_id=$1 ORDER BY local_date`,
      [userId],
    );
    expect(rows.rows.map((row) => row.status)).toEqual(["succeeded", "empty_result", "budget_blocked"]);
    const committedCost = rows.rows.reduce(
      (sum, row) => sum + (row.status === "reserved" ? Number(row.reserved_cost_usd) : Number(row.consumed_cost_usd)),
      0,
    );
    expect(committedCost).toBeLessThanOrEqual(0.2);
    expect(rows.rows[1]?.released_cost_usd).not.toBe("0.000000");
  });

  test("applies explicit opaque-handle operations, preserves unrelated Memory, and advances CAS once", async () => {
    const userId = await seedRefreshUser();
    await pool.query("DELETE FROM personal_memory_refresh_runs WHERE user_id=$1", [userId]);
    await pool.query(
      `INSERT INTO personal_memory (user_id,category,content,content_digest,source_kind)
       VALUES ($1,'profile','Manual fact','manual','manual_import'),
              ($1,'preferences','Old preference','daily-one','daily_refresh'),
              ($1,'topics','Old topic','daily-two','daily_refresh')`,
      [userId],
    );
    const distiller = createTestOnlyEnforcedMemoryRefreshDistiller({
      route: { provider: MEMORY_REFRESH_PROVIDER, model: MEMORY_REFRESH_MODEL },
      async distill(claim) {
        const match = claim.request.match(/<active_daily_memory>\n([^\n]*)\n<\/active_daily_memory>/);
        const snapshot = JSON.parse(match?.[1] ?? "[]") as Array<{ handle: string; revision: number }>;
        expect(snapshot).toHaveLength(2);
        return {
          output: {
            operations: [
              {
                op: "update",
                target: snapshot[0]?.handle,
                expected_revision: snapshot[0]?.revision,
                category: "preferences",
                content: "New preference",
              },
              {
                op: "remove",
                target: snapshot[1]?.handle,
                expected_revision: snapshot[1]?.revision,
                reason: "Superseded",
              },
              { op: "add", category: "topics", content: "New topic" },
            ],
          },
          acceptedProvider: MEMORY_REFRESH_PROVIDER,
          acceptedModel: MEMORY_REFRESH_MODEL,
          inputTokens: 180,
          outputTokens: 50,
          costUsd: 0.0008,
        };
      },
    });

    await expect(
      createMemoryRefreshService(pool as unknown as PgPool, {
        now: () => new Date("2026-09-09T12:00:00Z"),
        distiller,
      }).runUser(userId),
    ).resolves.toBe("succeeded");

    const active = await pool.query<{ content: string; source_kind: string }>(
      "SELECT content,source_kind FROM personal_memory WHERE user_id=$1 AND retired_at IS NULL ORDER BY content",
      [userId],
    );
    expect(active.rows).toEqual([
      { content: "Manual fact", source_kind: "manual_import" },
      { content: "New preference", source_kind: "daily_refresh" },
      { content: "New topic", source_kind: "daily_refresh" },
    ]);
    const retired = await pool.query<{ content: string; retire_reason: string }>(
      "SELECT content,retire_reason FROM personal_memory WHERE user_id=$1 AND retired_at IS NOT NULL",
      [userId],
    );
    expect(retired.rows).toEqual([{ content: "Old topic", retire_reason: "Superseded" }]);
    expect(
      (await pool.query("SELECT revision,source_cursor FROM personal_memory_state WHERE user_id=$1", [userId])).rows[0],
    ).toMatchObject({ revision: "1", source_cursor: expect.any(String) });
  });

  test("recovers stale attempts once, conservatively accounts ambiguous spend, and pauses after two failures", async () => {
    const userId = await seedRefreshUser();
    await pool.query("DELETE FROM personal_memory_refresh_runs WHERE user_id=$1", [userId]);
    const before = await pool.query("SELECT revision,source_cursor FROM personal_memory_state WHERE user_id=$1", [
      userId,
    ]);
    await pool.query(
      `INSERT INTO personal_memory_refresh_runs
         (user_id,local_date,requested_provider,requested_model,reserved_cost_usd,status,lease_expires_at,
          provider_invocation_started_at)
       VALUES ($1,'2026-09-08',$2,$3,0.004000,'reserved',NOW()-INTERVAL '1 minute',NULL),
              ($1,'2026-09-09',$2,$3,0.006000,'reserved',NOW()-INTERVAL '1 minute',NOW()-INTERVAL '2 minutes')`,
      [userId, MEMORY_REFRESH_PROVIDER, MEMORY_REFRESH_MODEL],
    );

    const serviceA = createMemoryRefreshService(pool as unknown as PgPool);
    const serviceB = createMemoryRefreshService(pool as unknown as PgPool);
    const recovered = await Promise.all([serviceA.recoverStaleReservations(10), serviceB.recoverStaleReservations(10)]);
    expect(recovered.reduce((sum, count) => sum + count, 0)).toBe(2);

    const rows = await pool.query<{
      status: string;
      error_code: string;
      consumed_cost_usd: string;
      released_cost_usd: string;
      lease_expires_at: string | null;
      recovered_at: string | null;
    }>(
      `SELECT status,error_code,consumed_cost_usd,released_cost_usd,lease_expires_at,recovered_at
         FROM personal_memory_refresh_runs WHERE user_id=$1 ORDER BY local_date`,
      [userId],
    );
    expect(rows.rows).toMatchObject([
      {
        status: "failed",
        error_code: "memory_refresh_stale_before_provider_invocation",
        consumed_cost_usd: "0.000000",
        released_cost_usd: "0.004000",
        lease_expires_at: null,
        recovered_at: expect.any(Date),
      },
      {
        status: "failed",
        error_code: "memory_refresh_stale_ambiguous_spend",
        consumed_cost_usd: "0.006000",
        released_cost_usd: "0.000000",
        lease_expires_at: null,
        recovered_at: expect.any(Date),
      },
    ]);
    expect(
      (
        await pool.query(
          "SELECT enabled,consecutive_failures,paused_reason FROM personal_memory_refresh_settings WHERE user_id=$1",
          [userId],
        )
      ).rows[0],
    ).toMatchObject({ enabled: false, consecutive_failures: 2, paused_reason: "two_consecutive_failures" });
    expect(
      (await pool.query("SELECT revision,source_cursor FROM personal_memory_state WHERE user_id=$1", [userId])).rows,
    ).toEqual(before.rows);
    await expect(serviceA.recoverStaleReservations(10)).resolves.toBe(0);
    await expect(serviceA.dueUserIds()).resolves.not.toContain(userId);
  });

  test("fences an in-flight attempt recovered after possible provider acceptance", async () => {
    const userId = await seedRefreshUser();
    await pool.query("DELETE FROM personal_memory_refresh_runs WHERE user_id=$1", [userId]);
    let releaseProvider!: () => void;
    const providerGate = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });
    let providerStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      providerStarted = resolve;
    });
    const distiller = createTestOnlyEnforcedMemoryRefreshDistiller({
      route: { provider: MEMORY_REFRESH_PROVIDER, model: MEMORY_REFRESH_MODEL },
      async distill() {
        providerStarted();
        await providerGate;
        return {
          output: { operations: [{ op: "add", category: "preferences", content: "Must never commit" }] },
          acceptedProvider: MEMORY_REFRESH_PROVIDER,
          acceptedModel: MEMORY_REFRESH_MODEL,
          inputTokens: 180,
          outputTokens: 12,
          costUsd: 0.0008,
        };
      },
    });
    const service = createMemoryRefreshService(pool as unknown as PgPool, {
      now: () => new Date("2026-09-09T12:00:00Z"),
      distiller,
    });
    const running = service.runUser(userId);
    await started;
    await pool.query(
      "UPDATE personal_memory_refresh_runs SET lease_expires_at=NOW()-INTERVAL '1 minute' WHERE user_id=$1 AND status='reserved'",
      [userId],
    );
    await expect(service.recoverStaleReservations()).resolves.toBe(1);
    releaseProvider();
    await expect(running).resolves.toBe("failed");

    const receipt = await pool.query<{
      status: string;
      error_code: string;
      consumed_cost_usd: string;
      resulting_revision: string | null;
    }>(
      "SELECT status,error_code,consumed_cost_usd,resulting_revision FROM personal_memory_refresh_runs WHERE user_id=$1",
      [userId],
    );
    expect(receipt.rows[0]).toMatchObject({
      status: "failed",
      error_code: "memory_refresh_stale_ambiguous_spend",
      consumed_cost_usd: expect.any(String),
      resulting_revision: null,
    });
    expect(
      await pool.query("SELECT id FROM personal_memory WHERE user_id=$1 AND content='Must never commit'", [userId]),
    ).toMatchObject({ rowCount: 0 });
    expect(
      await pool.query("SELECT source_cursor FROM personal_memory_state WHERE user_id=$1", [userId]),
    ).toMatchObject({ rows: [{ source_cursor: null }] });
  });
});

afterAll(async () => {
  await adminPool.end();
});
