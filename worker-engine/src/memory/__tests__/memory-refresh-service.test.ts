import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { PgPool } from "@/db/pool.ts";
import { buildMemoryRefreshRequest, MEMORY_REFRESH_OUTPUT_RESERVE_TOKENS } from "../memory-refresh-request.ts";
import {
  createMemoryRefreshService,
  createTestOnlyEnforcedMemoryRefreshDistiller,
  MEMORY_REFRESH_MODEL,
  MEMORY_REFRESH_MONTHLY_CAP_USD,
  MEMORY_REFRESH_PER_RUN_CAP_USD,
  MEMORY_REFRESH_PROVIDER,
  MemoryRefreshDistillationError,
  type MemoryRefreshDistillationResult,
  type MemoryRefreshDistiller,
} from "../memory-refresh-service.ts";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const MESSAGE_ID = "22222222-2222-4222-8222-222222222222";
const RUN_ID = "33333333-3333-4333-8333-333333333333";
const DAILY_MEMORY_ID = "55555555-5555-4555-8555-555555555555";
const ATTEMPT_ID = "66666666-6666-4666-8666-666666666666";
const SOURCE = {
  createdAt: "2026-09-09T03:00:00.000Z",
  id: MESSAGE_ID,
  text: "Remember that concise answers are preferred.",
};

function settingsRow() {
  return {
    user_id: USER_ID,
    enabled: true,
    timezone: "America/Los_Angeles",
    timezone_initialized_at: "2026-09-09T11:00:00.000Z" as string | null,
    window_start_minute: 120,
    provider: MEMORY_REFRESH_PROVIDER,
    model: MEMORY_REFRESH_MODEL,
    monthly_cap_usd: MEMORY_REFRESH_MONTHLY_CAP_USD.toFixed(6),
    per_run_cap_usd: MEMORY_REFRESH_PER_RUN_CAP_USD.toFixed(6),
    consecutive_failures: 0,
    paused_reason: null,
    last_status: null,
    last_started_at: null,
    last_finished_at: null,
  };
}

function refreshHarness(
  input: {
    settings?: Partial<ReturnType<typeof settingsRow>>;
    committedCost?: number;
    stateRevisionAtCommit?: number;
    accessCount?: number;
    dailyRows?: Array<{
      id: string;
      category: "preferences" | "profile" | "topics";
      content: string;
      created_at: string;
      updated_at: string;
      source_kind: "daily_refresh";
      source_message_id: null;
      revision: number;
    }>;
  } = {},
) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const client = {
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      if (sql.includes("SELECT settings.*, state.revision")) {
        return {
          rows: [
            {
              ...settingsRow(),
              ...input.settings,
              revision: 7,
              source_cursor: null,
              activation_cursor: null,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("attempt_id=$2") && sql.includes("FOR UPDATE")) {
        return { rows: [{ id: RUN_ID }], rowCount: 1 };
      }
      if (sql.includes("SELECT id FROM personal_memory_refresh_runs")) return { rows: [], rowCount: 0 };
      if (sql.includes("SELECT am.created_at::text")) return { rows: [SOURCE], rowCount: 1 };
      if (sql.includes("AS committed_cost")) {
        return { rows: [{ committed_cost: input.committedCost ?? 0 }], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO personal_memory_refresh_runs") && sql.includes("'reserved'")) {
        return { rows: [{ id: RUN_ID, attempt_id: ATTEMPT_ID }], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO personal_memory_refresh_runs") && sql.includes("'budget_blocked'")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("SELECT id FROM users")) return { rows: [{ id: USER_ID }], rowCount: 1 };
      if (sql.includes("SELECT revision,source_cursor,activation_cursor")) {
        return {
          rows: [{ revision: input.stateRevisionAtCommit ?? 7, source_cursor: null, activation_cursor: null }],
          rowCount: 1,
        };
      }
      if (sql.includes("SELECT COUNT(DISTINCT am.id)")) {
        return { rows: [{ count: String(input.accessCount ?? 1) }], rowCount: 1 };
      }
      if (sql.includes("FROM personal_memory") && sql.includes("source_kind='daily_refresh'")) {
        return { rows: input.dailyRows ?? [], rowCount: input.dailyRows?.length ?? 0 };
      }
      if (
        sql.includes("FROM personal_memory") &&
        !sql.includes("personal_memory_state") &&
        !sql.includes("personal_memory_refresh")
      )
        return { rows: [], rowCount: 0 };
      if (/INSERT INTO personal_memory\s*\(/.test(sql)) {
        return { rows: [{ id: "44444444-4444-4444-8444-444444444444", revision: 1 }], rowCount: 1 };
      }
      if (sql.startsWith("DELETE FROM personal_memory") || sql.includes("INSERT INTO personal_memory_versions")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith("UPDATE") || sql.includes("UPDATE personal_memory")) return { rows: [], rowCount: 1 };
      throw new Error(`unexpected query: ${sql}`);
    },
    release() {},
  };
  const pool = {
    async connect() {
      return client;
    },
    async query(sql: string, params: unknown[] = []) {
      return client.query(sql, params);
    },
  } as unknown as PgPool;
  return { pool, calls };
}

function pinnedDistiller(
  distill: (input: Parameters<MemoryRefreshDistiller["distill"]>[0]) => Promise<MemoryRefreshDistillationResult>,
): MemoryRefreshDistiller {
  return createTestOnlyEnforcedMemoryRefreshDistiller({
    route: { provider: MEMORY_REFRESH_PROVIDER, model: MEMORY_REFRESH_MODEL },
    distill,
  });
}

describe("personal Memory refresh service", () => {
  test("settles but propagates indeterminate provider cleanup to the shutdown owner", async () => {
    const { pool, calls } = refreshHarness();
    const service = createMemoryRefreshService(pool, {
      distiller: pinnedDistiller(async () => {
        throw new Error("memory_refresh_cleanup_failed");
      }),
      now: () => new Date("2026-09-09T12:00:00.000Z"),
    });

    await expect(service.runUser(USER_ID)).rejects.toThrow("memory_refresh_cleanup_failed");
    expect(calls.some(({ sql }) => sql.includes("SET status=$2::personal_memory_refresh_status"))).toBe(true);
  });

  test("propagates shutdown cancellation through distillation before settling the reserved run", async () => {
    const { pool, calls } = refreshHarness();
    const controller = new AbortController();
    let providerStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      providerStarted = resolve;
    });
    const service = createMemoryRefreshService(pool, {
      distiller: pinnedDistiller(async ({ abortSignal }) => {
        providerStarted?.();
        await new Promise<void>((_resolve, reject) =>
          abortSignal.addEventListener("abort", () => reject(new Error("memory_refresh_shutdown")), { once: true }),
        );
        throw new Error("memory_refresh_shutdown");
      }),
      now: () => new Date("2026-09-09T12:00:00.000Z"),
    });
    const running = service.runUser(USER_ID, controller.signal);
    await started;
    controller.abort();

    await expect(running).resolves.toBe("failed");
    expect(calls.some(({ sql }) => sql.includes("SET status=$2::personal_memory_refresh_status"))).toBe(true);
  });

  test("selects a due user after skipping an already-attempted local day in a small batch", async () => {
    const calls: Array<{ sql: string; args: unknown[] | undefined }> = [];
    const dueUser = "22222222-2222-4222-8222-222222222222";
    const pool = {
      async query(sql: string, args?: unknown[]) {
        calls.push({ sql, args });
        return { rows: [{ user_id: dueUser }], rowCount: 1 };
      },
    } as unknown as PgPool;

    await expect(createMemoryRefreshService(pool).dueUserIds(1)).resolves.toEqual([dueUser]);
    const selection = calls[0];
    expect(selection?.args).toEqual([1]);
    expect(selection?.sql).toContain(") >= settings.window_start_minute");
    expect(selection?.sql).toContain("settings.timezone_initialized_at IS NOT NULL");
    expect(selection?.sql).toContain("NOT EXISTS");
    expect(selection?.sql).toContain("run.local_date = (NOW() AT TIME ZONE settings.timezone)::date");
    expect(selection?.sql).not.toContain("date_trunc('day', NOW())");
  });

  test("returns the pinned route and numeric caps required by the Settings API", async () => {
    const calls: string[] = [];
    const pool = {
      async query(sql: string) {
        calls.push(sql);
        if (sql.includes("INSERT INTO personal_memory_refresh_settings")) return { rows: [], rowCount: 0 };
        if (sql.includes("FROM personal_memory_refresh_settings")) return { rows: [settingsRow()], rowCount: 1 };
        throw new Error(`unexpected query: ${sql}`);
      },
    } as unknown as PgPool;

    await expect(createMemoryRefreshService(pool).getSettings(USER_ID)).resolves.toMatchObject({
      provider: MEMORY_REFRESH_PROVIDER,
      model: MEMORY_REFRESH_MODEL,
      monthly_cap_usd: MEMORY_REFRESH_MONTHLY_CAP_USD,
      per_run_cap_usd: MEMORY_REFRESH_PER_RUN_CAP_USD,
    });
    expect(calls.at(-1)).toContain("monthly_cap_usd, per_run_cap_usd");
  });

  test("does not reserve or invoke the provider before authenticated timezone initialization", async () => {
    const { pool, calls } = refreshHarness({ settings: { timezone_initialized_at: null } });
    let providerCalls = 0;
    const service = createMemoryRefreshService(pool, {
      now: () => new Date("2026-09-09T12:00:00.000Z"),
      distiller: pinnedDistiller(async () => {
        providerCalls += 1;
        throw new Error("provider_must_not_run");
      }),
    });

    await expect(service.runUser(USER_ID)).resolves.toBe("skipped");
    expect(providerCalls).toBe(0);
    expect(calls.some(({ sql }) => sql.includes("SELECT am.created_at::text"))).toBe(false);
  });

  test("includes only the author's own messages from user-created Studio tasks in source and commit checks", () => {
    const source = readFileSync(new URL("../memory-refresh-service.ts", import.meta.url), "utf8");
    expect(source.match(/NOT \(am\.content \? 'attachments'\)/g)).toHaveLength(2);
    expect(source.match(/COALESCE\(am\.content->>'source_kind',\s*''\) <> 'external_import'/g)).toHaveLength(2);
    expect(source.match(/memory_transfer_actions a WHERE a\.source_message_id\s*=\s*am\.id/g)).toHaveLength(2);
    expect(source.match(/am\.content->'author'->>'id'\s*=\s*\$1::text/g)).toHaveLength(2);
    expect(source.match(/t\.created_by\s*=\s*\$1/g)).toHaveLength(2);
    expect(source).toContain("ORDER BY am.created_at, am.id");
    expect(source).not.toMatch(/p\.(visibility|default_access)\s*=/);
  });

  test("uses fresh request-scoped aliases for identical active daily Memory snapshots", async () => {
    const dailyRows = [
      {
        id: DAILY_MEMORY_ID,
        category: "preferences" as const,
        content: "Keep answers concise",
        created_at: "2026-09-08T12:00:00.000Z",
        updated_at: "2026-09-08T12:00:00.000Z",
        source_kind: "daily_refresh" as const,
        source_message_id: null,
        revision: 3,
      },
    ];
    const aliases: string[] = [];

    for (let reservation = 0; reservation < 2; reservation += 1) {
      const { pool } = refreshHarness({ dailyRows });
      const service = createMemoryRefreshService(pool, {
        now: () => new Date("2026-09-09T12:00:00.000Z"),
        distiller: pinnedDistiller(async ({ request }) => {
          const snapshot = JSON.parse(
            request.match(/<active_daily_memory>\n([^\n]*)\n<\/active_daily_memory>/)?.[1] ?? "[]",
          ) as Array<{ handle: string }>;
          const alias = snapshot[0]?.handle;
          if (!alias) throw new Error("missing_test_alias");
          aliases.push(alias);
          expect(request).not.toContain(DAILY_MEMORY_ID);
          return {
            output: { operations: [] },
            acceptedProvider: MEMORY_REFRESH_PROVIDER,
            acceptedModel: MEMORY_REFRESH_MODEL,
            inputTokens: 180,
            outputTokens: 2,
            costUsd: 0.0008,
          };
        }),
      });
      await expect(service.runUser(USER_ID)).resolves.toBe("succeeded");
    }

    expect(aliases).toHaveLength(2);
    expect(aliases[0]).not.toBe(aliases[1]);
  });

  test.each([
    ["an alias from another reservation", "other-reservation"],
    ["a raw database id", DAILY_MEMORY_ID],
  ])("does not resolve %s as an active daily Memory target", async (_label, target) => {
    const dailyRows = [
      {
        id: DAILY_MEMORY_ID,
        category: "preferences" as const,
        content: "Keep answers concise",
        created_at: "2026-09-08T12:00:00.000Z",
        updated_at: "2026-09-08T12:00:00.000Z",
        source_kind: "daily_refresh" as const,
        source_message_id: null,
        revision: 3,
      },
    ];
    let foreignAlias = target;
    if (target === "other-reservation") {
      const first = refreshHarness({ dailyRows });
      await createMemoryRefreshService(first.pool, {
        now: () => new Date("2026-09-09T12:00:00.000Z"),
        distiller: pinnedDistiller(async ({ request }) => {
          foreignAlias =
            (
              JSON.parse(
                request.match(/<active_daily_memory>\n([^\n]*)\n<\/active_daily_memory>/)?.[1] ?? "[]",
              ) as Array<{ handle: string }>
            )[0]?.handle ?? "missing";
          return {
            output: { operations: [] },
            acceptedProvider: MEMORY_REFRESH_PROVIDER,
            acceptedModel: MEMORY_REFRESH_MODEL,
            inputTokens: 180,
            outputTokens: 2,
            costUsd: 0.0008,
          };
        }),
      }).runUser(USER_ID);
    }

    const { pool, calls } = refreshHarness({ dailyRows });
    const service = createMemoryRefreshService(pool, {
      now: () => new Date("2026-09-09T12:00:00.000Z"),
      distiller: pinnedDistiller(async () => ({
        output: {
          operations: [{ op: "remove", target: foreignAlias, expected_revision: 3, reason: "Superseded" }],
        },
        acceptedProvider: MEMORY_REFRESH_PROVIDER,
        acceptedModel: MEMORY_REFRESH_MODEL,
        inputTokens: 180,
        outputTokens: 12,
        costUsd: 0.0008,
      })),
    });

    await expect(service.runUser(USER_ID)).resolves.toBe("failed");
    expect(calls.some(({ sql }) => sql.includes("SET retired_at=NOW()"))).toBe(false);
  });

  test("commits the admitted prefix and advances aggregate revision when distillation returns no operations", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const source = { createdAt: "2026-09-09T03:00:00.000Z", id: MESSAGE_ID, text: "No durable preference here." };
    const client = {
      async query(sql: string, params: unknown[] = []) {
        calls.push({ sql, params });
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
        if (sql.includes("SELECT settings.*, state.revision")) {
          return {
            rows: [{ ...settingsRow(), revision: 7, source_cursor: null, activation_cursor: null }],
            rowCount: 1,
          };
        }
        if (sql.includes("attempt_id=$2") && sql.includes("FOR UPDATE")) {
          return { rows: [{ id: RUN_ID }], rowCount: 1 };
        }
        if (sql.includes("SELECT id FROM personal_memory_refresh_runs")) return { rows: [], rowCount: 0 };
        if (sql.includes("SELECT am.created_at::text")) return { rows: [source], rowCount: 1 };
        if (sql.includes("AS committed_cost")) return { rows: [{ committed_cost: 0 }], rowCount: 1 };
        if (
          sql.includes("FROM personal_memory") &&
          !sql.includes("personal_memory_state") &&
          !sql.includes("personal_memory_refresh")
        )
          return { rows: [], rowCount: 0 };
        if (sql.includes("INSERT INTO personal_memory_refresh_runs") && sql.includes("'reserved'")) {
          return { rows: [{ id: RUN_ID, attempt_id: ATTEMPT_ID }], rowCount: 1 };
        }
        if (sql.includes("SELECT id FROM users")) return { rows: [{ id: USER_ID }], rowCount: 1 };
        if (sql.includes("SELECT revision,source_cursor,activation_cursor")) {
          return { rows: [{ revision: 7, source_cursor: null, activation_cursor: null }], rowCount: 1 };
        }
        if (sql.includes("SELECT COUNT(DISTINCT am.id)")) return { rows: [{ count: "1" }], rowCount: 1 };
        if (sql.startsWith("UPDATE") || sql.includes("UPDATE personal_memory")) return { rows: [], rowCount: 1 };
        throw new Error(`unexpected query: ${sql}`);
      },
      release() {},
    };
    const pool = {
      async connect() {
        return client;
      },
      async query(sql: string, params: unknown[] = []) {
        return client.query(sql, params);
      },
    } as unknown as PgPool;
    let providerCalls = 0;
    const service = createMemoryRefreshService(pool, {
      now: () => new Date("2026-09-09T12:00:00.000Z"),
      distiller: createTestOnlyEnforcedMemoryRefreshDistiller({
        route: { provider: MEMORY_REFRESH_PROVIDER, model: MEMORY_REFRESH_MODEL },
        async distill() {
          providerCalls += 1;
          return {
            output: { operations: [] },
            acceptedProvider: MEMORY_REFRESH_PROVIDER,
            acceptedModel: MEMORY_REFRESH_MODEL,
            inputTokens: 10,
            outputTokens: 2,
            costUsd: 0.001,
          };
        },
      }),
    });

    await expect(service.runUser(USER_ID)).resolves.toBe("succeeded");

    expect(providerCalls).toBe(1);
    const expectedAdmission = buildMemoryRefreshRequest([source], {
      provider: MEMORY_REFRESH_PROVIDER,
      model: MEMORY_REFRESH_MODEL,
    });
    const reservationInsert = calls.find(
      ({ sql }) => sql.includes("INSERT INTO personal_memory_refresh_runs") && sql.includes("'reserved'"),
    );
    expect(reservationInsert?.params.slice(8, 11)).toEqual([
      expectedAdmission.requestBytes,
      expectedAdmission.admissionTokens,
      expectedAdmission.estimatedProviderTokens,
    ]);
    expect(reservationInsert?.params.slice(4, 6)).toEqual([source.createdAt, source.id]);
    const stateUpdate = calls.find(({ sql }) => sql.includes("UPDATE personal_memory_state SET revision="));
    expect(stateUpdate?.params.slice(1, 3)).toEqual([
      8,
      JSON.stringify({ created_at: source.createdAt, id: source.id }),
    ]);
    expect(calls.some(({ sql }) => sql.includes("DELETE FROM personal_memory"))).toBe(false);
    expect(calls.some(({ sql }) => /INSERT INTO personal_memory(?:\s|\()/.test(sql))).toBe(false);
    expect(calls.some(({ sql, params }) => sql.includes("SET status=$9") && params[8] === "empty_result")).toBe(true);
  });

  test("writes a budget receipt before any provider invocation", async () => {
    const calls: string[] = [];
    const client = {
      async query(sql: string) {
        calls.push(sql);
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
        if (sql.includes("SELECT settings.*, state.revision")) {
          return {
            rows: [
              {
                ...settingsRow(),
                per_run_cap_usd: "0.000500",
                revision: 7,
                source_cursor: null,
                activation_cursor: null,
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes("SELECT id FROM personal_memory_refresh_runs")) return { rows: [], rowCount: 0 };
        if (sql.includes("SELECT am.created_at::text")) {
          return {
            rows: [
              {
                createdAt: "2026-09-09T03:00:00.000Z",
                id: MESSAGE_ID,
                text: "A durable preference.",
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes("AS committed_cost")) return { rows: [{ committed_cost: 0 }], rowCount: 1 };
        if (
          sql.includes("FROM personal_memory") &&
          !sql.includes("personal_memory_state") &&
          !sql.includes("personal_memory_refresh")
        )
          return { rows: [], rowCount: 0 };
        if (sql.includes("'budget_blocked'")) return { rows: [], rowCount: 1 };
        if (sql.includes("SET last_status='budget_blocked'")) return { rows: [], rowCount: 1 };
        throw new Error(`unexpected query: ${sql}`);
      },
      release() {},
    };
    const pool = {
      async connect() {
        return client;
      },
    } as unknown as PgPool;
    let providerCalls = 0;
    const service = createMemoryRefreshService(pool, {
      now: () => new Date("2026-09-09T12:00:00.000Z"),
      distiller: createTestOnlyEnforcedMemoryRefreshDistiller({
        route: { provider: MEMORY_REFRESH_PROVIDER, model: MEMORY_REFRESH_MODEL },
        async distill() {
          providerCalls += 1;
          throw new Error("provider_must_not_run");
        },
      }),
    });

    await expect(service.runUser(USER_ID)).resolves.toBe("skipped");

    expect(providerCalls).toBe(0);
    expect(calls.some((sql) => sql.includes("'budget_blocked'"))).toBe(true);
  });

  test("records a typed refusal before source selection when Cursor cannot enforce the invocation bounds", async () => {
    const { pool, calls } = refreshHarness();
    let providerCalls = 0;
    const service = createMemoryRefreshService(pool, {
      now: () => new Date("2026-09-09T12:00:00.000Z"),
      distiller: {
        route: { provider: MEMORY_REFRESH_PROVIDER, model: MEMORY_REFRESH_MODEL },
        invocation: {
          state: "unavailable",
          errorCode: "memory_refresh_invocation_bound_unavailable",
        },
        async distill() {
          providerCalls += 1;
          throw new Error("provider_must_not_run");
        },
      },
    });

    await expect(service.runUser(USER_ID)).resolves.toBe("skipped");
    expect(providerCalls).toBe(0);
    expect(calls.some(({ sql }) => sql.includes("SELECT am.created_at::text"))).toBe(false);
    expect(
      calls.some(
        ({ sql, params }) =>
          sql.includes("'budget_blocked'") && params.includes("memory_refresh_invocation_bound_unavailable"),
      ),
    ).toBe(true);
  });

  test("rejects a caller-forged enforced invocation before source selection", async () => {
    const { pool, calls } = refreshHarness();
    let providerCalls = 0;
    const forgedDistiller = {
      route: { provider: MEMORY_REFRESH_PROVIDER, model: MEMORY_REFRESH_MODEL },
      invocation: { state: "enforced" },
      async distill() {
        providerCalls += 1;
        throw new Error("provider_must_not_run");
      },
    } as unknown as MemoryRefreshDistiller;
    const service = createMemoryRefreshService(pool, {
      now: () => new Date("2026-09-09T12:00:00.000Z"),
      distiller: forgedDistiller,
    });

    await expect(service.runUser(USER_ID)).resolves.toBe("skipped");
    expect(providerCalls).toBe(0);
    expect(calls.some(({ sql }) => sql.includes("SELECT am.created_at::text"))).toBe(false);
    expect(
      calls.some(
        ({ sql, params }) =>
          sql.includes("'budget_blocked'") && params.includes("memory_refresh_invocation_bound_unavailable"),
      ),
    ).toBe(true);
  });

  test.each([
    ["per-run cap", { settings: { per_run_cap_usd: "0.001000" } }],
    ["remaining monthly cap", { committedCost: MEMORY_REFRESH_MONTHLY_CAP_USD - 0.001 }],
  ])("blocks the provider when the priced reservation exceeds the %s", async (_name, harnessInput) => {
    const { pool, calls } = refreshHarness(harnessInput);
    let providerCalls = 0;
    const service = createMemoryRefreshService(pool, {
      now: () => new Date("2026-09-09T12:00:00.000Z"),
      distiller: pinnedDistiller(async () => {
        providerCalls += 1;
        throw new Error("provider_must_not_run");
      }),
    });

    await expect(service.runUser(USER_ID)).resolves.toBe("skipped");
    expect(providerCalls).toBe(0);
    expect(calls.some(({ sql }) => sql.includes("'budget_blocked'"))).toBe(true);
  });

  test.each([
    [
      "unknown pricing",
      {
        pricingResolver: () => ({
          provider: "cursor" as const,
          rates: { inputPerMTok: 10, outputPerMTok: 50 },
          matched: "fallback" as const,
        }),
        route: { provider: MEMORY_REFRESH_PROVIDER, model: MEMORY_REFRESH_MODEL },
      },
    ],
    [
      "missing pricing",
      {
        pricingResolver: () => ({
          provider: "google" as const,
          rates: { inputPerMTok: Number.NaN, outputPerMTok: 3.75 },
          matched: "exact" as const,
        }),
        route: { provider: MEMORY_REFRESH_PROVIDER, model: MEMORY_REFRESH_MODEL },
      },
    ],
    [
      "route mismatch",
      {
        pricingResolver: undefined,
        route: { provider: MEMORY_REFRESH_PROVIDER, model: "cursor/gemini-3.1-pro" },
      },
    ],
  ])("blocks the provider before invocation for %s", async (_name, blocked) => {
    const { pool, calls } = refreshHarness();
    let providerCalls = 0;
    const service = createMemoryRefreshService(pool, {
      now: () => new Date("2026-09-09T12:00:00.000Z"),
      pricingResolver: blocked.pricingResolver,
      distiller: createTestOnlyEnforcedMemoryRefreshDistiller({
        route: blocked.route,
        async distill() {
          providerCalls += 1;
          throw new Error("provider_must_not_run");
        },
      }),
    });

    await expect(service.runUser(USER_ID)).resolves.toBe("skipped");
    expect(providerCalls).toBe(0);
    const receipt = calls.find(({ sql }) => sql.includes("'budget_blocked'"));
    expect(receipt?.sql).not.toMatch(/\b(content|prompt|messages|transcript)\b/i);
    expect(receipt?.params).not.toContain(SOURCE.text);
  });

  test("reserves the priced worst case and releases the unused cost after success", async () => {
    const { pool, calls } = refreshHarness();
    let maxCostUsd = 0;
    let maxOutputTokens = 0;
    const service = createMemoryRefreshService(pool, {
      now: () => new Date("2026-09-09T12:00:00.000Z"),
      distiller: pinnedDistiller(async (claim) => {
        maxCostUsd = claim.maxCostUsd;
        maxOutputTokens = claim.maxOutputTokens;
        return {
          output: { operations: [{ op: "add", category: "preferences", content: "Keep answers concise" }] },
          acceptedProvider: MEMORY_REFRESH_PROVIDER,
          acceptedModel: MEMORY_REFRESH_MODEL,
          inputTokens: 180,
          outputTokens: 12,
          costUsd: 0.001,
        };
      }),
    });

    await expect(service.runUser(USER_ID)).resolves.toBe("succeeded");
    expect(maxCostUsd).toBeGreaterThan(0.001);
    expect(maxCostUsd).toBeLessThanOrEqual(MEMORY_REFRESH_PER_RUN_CAP_USD);
    expect(maxOutputTokens).toBe(MEMORY_REFRESH_OUTPUT_RESERVE_TOKENS);
    const success = calls.find(({ sql, params }) => sql.includes("SET status=$9") && params[8] === "succeeded");
    expect(success?.params[3]).toBe(0.001);
    expect(Number(success?.params[4])).toBeCloseTo(maxCostUsd - 0.001, 6);
    expect(Number(success?.params[3]) + Number(success?.params[4])).toBeCloseTo(maxCostUsd, 6);
  });

  test("reserves every admitted input token at the most expensive possible cache rate", async () => {
    const { pool } = refreshHarness();
    let maxCostUsd = 0;
    const service = createMemoryRefreshService(pool, {
      now: () => new Date("2026-09-09T12:00:00.000Z"),
      pricingResolver: () => ({
        provider: "google",
        rates: {
          inputPerMTok: 0.5,
          outputPerMTok: 1,
          cachedInputPerMTok: 0.125,
          cacheWriteInputPerMTok: 2,
        },
        matched: "exact",
      }),
      distiller: pinnedDistiller(async (claim) => {
        maxCostUsd = claim.maxCostUsd;
        return {
          output: { operations: [] },
          acceptedProvider: MEMORY_REFRESH_PROVIDER,
          acceptedModel: MEMORY_REFRESH_MODEL,
          inputTokens: 100,
          outputTokens: 10,
          costUsd: 0.001,
        };
      }),
    });

    await expect(service.runUser(USER_ID)).resolves.toBe("succeeded");
    const built = buildMemoryRefreshRequest([SOURCE], {
      provider: MEMORY_REFRESH_PROVIDER,
      model: MEMORY_REFRESH_MODEL,
    });
    const expected =
      Math.ceil(built.estimatedProviderTokens * 2 + MEMORY_REFRESH_OUTPUT_RESERVE_TOKENS * 1) / 1_000_000;
    expect(maxCostUsd).toBe(expected);
  });

  test.each([
    ["provider failure", "provider", undefined, {}],
    [
      "invalid output",
      "invalid",
      {
        output: { unexpected: [] },
        acceptedProvider: MEMORY_REFRESH_PROVIDER,
        acceptedModel: MEMORY_REFRESH_MODEL,
        inputTokens: 180,
        outputTokens: 12,
        costUsd: 0.001,
      },
      {},
    ],
    [
      "invalid usage",
      "usage",
      {
        output: { operations: [] },
        acceptedProvider: MEMORY_REFRESH_PROVIDER,
        acceptedModel: MEMORY_REFRESH_MODEL,
        inputTokens: -1,
        outputTokens: 12,
        costUsd: Number.NaN,
      },
      {},
    ],
    [
      "unknown provider cost",
      "usage",
      {
        output: { operations: [] },
        acceptedProvider: MEMORY_REFRESH_PROVIDER,
        acceptedModel: MEMORY_REFRESH_MODEL,
        inputTokens: 180,
        outputTokens: 12,
        costUsd: undefined as never,
      },
      {},
    ],
    [
      "missing accepted model",
      "usage",
      {
        output: { operations: [] },
        acceptedProvider: MEMORY_REFRESH_PROVIDER,
        acceptedModel: "",
        inputTokens: 180,
        outputTokens: 12,
        costUsd: 0.001,
      },
      {},
    ],
    [
      "accepted route mismatch",
      "route",
      {
        output: { operations: [] },
        acceptedProvider: MEMORY_REFRESH_PROVIDER,
        acceptedModel: "cursor/gemini-3.1-pro",
        inputTokens: 180,
        outputTokens: 12,
        costUsd: 0,
      },
      {},
    ],
    [
      "usage beyond the reserved output",
      "usage",
      {
        output: { operations: [] },
        acceptedProvider: MEMORY_REFRESH_PROVIDER,
        acceptedModel: MEMORY_REFRESH_MODEL,
        inputTokens: 180,
        outputTokens: 3_000,
        costUsd: 0.001,
      },
      {},
    ],
    [
      "provider overrun with observed usage",
      "observed",
      {
        output: null,
        acceptedProvider: MEMORY_REFRESH_PROVIDER,
        acceptedModel: MEMORY_REFRESH_MODEL,
        inputTokens: 180,
        outputTokens: 3_000,
        costUsd: 0.02,
      },
      {},
    ],
    [
      "CAS conflict",
      "commit",
      {
        output: { operations: [{ op: "add", category: "preferences", content: "Keep answers concise" }] },
        acceptedProvider: MEMORY_REFRESH_PROVIDER,
        acceptedModel: MEMORY_REFRESH_MODEL,
        inputTokens: 180,
        outputTokens: 12,
        costUsd: 0.001,
      },
      { stateRevisionAtCommit: 8 },
    ],
    [
      "access conflict",
      "commit",
      {
        output: { operations: [{ op: "add", category: "preferences", content: "Keep answers concise" }] },
        acceptedProvider: MEMORY_REFRESH_PROVIDER,
        acceptedModel: MEMORY_REFRESH_MODEL,
        inputTokens: 180,
        outputTokens: 12,
        costUsd: 0.001,
      },
      { accessCount: 0 },
    ],
  ])("settles %s without advancing aggregate revision, Memory, or cursor", async (_name, mode, result, harnessInput) => {
    const { pool, calls } = refreshHarness(harnessInput);
    const service = createMemoryRefreshService(pool, {
      now: () => new Date("2026-09-09T12:00:00.000Z"),
      distiller: pinnedDistiller(async () => {
        if (mode === "provider") throw new Error("cursor_failed");
        if (!result) throw new Error("missing_result");
        if (mode === "observed") throw new MemoryRefreshDistillationError("memory_refresh_output_exceeded", result);
        return result;
      }),
    });

    await expect(service.runUser(USER_ID)).resolves.toBe("failed");
    const failure = calls.find(({ sql }) => sql.includes("SET status=$2::personal_memory_refresh_status"));
    expect(failure?.sql).toContain("consumed_cost_usd");
    expect(failure?.sql).toContain("released_cost_usd");
    const reservation = calls.find(
      ({ sql }) => sql.includes("INSERT INTO personal_memory_refresh_runs") && sql.includes("'reserved'"),
    );
    const reservedCost = Number(reservation?.params.at(-2));
    if (mode === "observed") {
      expect(failure?.params[5]).toBe(0.02);
      expect(failure?.params[6]).toBe(0);
      expect(failure?.params[7]).toBe(180);
      expect(failure?.params[8]).toBe(3_000);
    } else if (mode === "provider" || mode === "usage" || mode === "route") {
      expect(failure?.params[5]).toBe(reservedCost);
      expect(failure?.params[6]).toBe(0);
    } else {
      expect(failure?.params[5]).toBe(0.001);
      expect(Number(failure?.params[6])).toBeCloseTo(reservedCost - 0.001, 6);
    }
    expect(calls.some(({ sql }) => sql.includes("UPDATE personal_memory_state SET revision="))).toBe(false);
    expect(calls.some(({ sql }) => sql.startsWith("DELETE FROM personal_memory"))).toBe(false);
    expect(calls.some(({ sql }) => /INSERT INTO personal_memory\s*\(/.test(sql))).toBe(false);
  });

  test("settles an empty operation set by advancing the source cursor and aggregate revision", async () => {
    const { pool, calls } = refreshHarness();
    const service = createMemoryRefreshService(pool, {
      now: () => new Date("2026-09-09T12:00:00.000Z"),
      distiller: pinnedDistiller(async () => ({
        output: { operations: [] },
        acceptedProvider: MEMORY_REFRESH_PROVIDER,
        acceptedModel: MEMORY_REFRESH_MODEL,
        inputTokens: 180,
        outputTokens: 2,
        costUsd: 0.0008,
      })),
    });

    await expect(service.runUser(USER_ID)).resolves.toBe("succeeded");
    const empty = calls.find(({ sql, params }) => sql.includes("SET status=$9") && params[8] === "empty_result");
    expect(empty?.sql).toContain("consumed_cost_usd");
    expect(empty?.sql).toContain("released_cost_usd");
    const state = calls.find(({ sql }) => sql.includes("UPDATE personal_memory_state SET revision="));
    expect(state?.params[1]).toBe(8);
    expect(state?.params[2]).toBe(JSON.stringify({ created_at: SOURCE.createdAt, id: SOURCE.id }));
    expect(calls.some(({ sql }) => sql.startsWith("DELETE FROM personal_memory"))).toBe(false);
    const receiptCalls = calls.filter(
      ({ sql }) => sql.includes("personal_memory_refresh_runs") && !sql.includes("SELECT id"),
    );
    expect(receiptCalls.every(({ params }) => !params.includes(SOURCE.text))).toBe(true);
  });
});
