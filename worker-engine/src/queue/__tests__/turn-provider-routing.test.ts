import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createProviderAuthRuntime } from "@/agent/provider-auth/runtime.ts";
import { createProviderAuthSelectionResolver } from "@/agent/provider-auth/selection.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createProviderSubscriptionAccountHandlers } from "@/api/routes/provider-subscription-accounts.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ProviderAuthSelectionRow } from "@/integrations/provider-subscription-store.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import { RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import { resolveTurnProviderRouting } from "../turn-provider-routing.ts";

const actorUserId = "10000000-0000-4000-8000-000000000001";
const turn = {
  sessionId: "20000000-0000-4000-8000-000000000002",
  taskId: "30000000-0000-4000-8000-000000000003",
  messageId: "40000000-0000-4000-8000-000000000004",
  provider: "codex" as const,
  model: "gpt-5.5",
  personalAuthEligible: true,
  runtimeBackendKind: "vercel" as const,
  runnerUnavailable: false,
};
// biome-ignore lint/style/useConst: the full edition reassigns it below
let storedRoute = "standard";
const pool = {
  async query(sql: string) {
    if (sql.startsWith("SELECT provider_options"))
      return { rows: [{ provider_options: "{}", provider_session_id: null }] };
    if (sql.includes("FROM agent_messages"))
      return {
        rows: [
          {
            id: turn.messageId,
            session_id: turn.sessionId,
            task_id: turn.taskId,
            role: "user",
            message_type: "message",
            content: { type: "message", role: "user", author: { id: actorUserId } },
          },
        ],
      };
    if (sql.includes("AS group_codex_route")) return { rows: [{ codex_route: storedRoute, group_codex_route: null }] };
    if (sql.includes("turn_payer_team_id(")) return { rows: [] };
    if (sql.startsWith("UPDATE agent_sessions")) return { rows: [{ id: turn.sessionId }] };
    throw new Error(`Unexpected query: ${sql}`);
  },
} as unknown as PgPool;

const selection = (overrides: Partial<ProviderAuthSelectionRow>): ProviderAuthSelectionRow => ({
  id: "50000000-0000-4000-8000-000000000005",
  agent_session_id: turn.sessionId,
  message_id: turn.messageId,
  provider: turn.provider,
  auth_source: "user_subscription",
  actor_user_id_snapshot: actorUserId,
  account_id_snapshot: "60000000-0000-4000-8000-000000000006",
  account_label_snapshot: "Personal Codex",
  auth_epoch_snapshot: "70000000-0000-4000-8000-000000000007",
  funding_source: "personal_subscription",
  selection_reason: null,
  created_at: "2026-11-28T00:00:00.000Z",
  ...overrides,
});

test("managed route and quota actor do not depend on the optional personal-auth runtime", async () => {
  let quotaReads = 0;
  const routing = await resolveTurnProviderRouting(
    {
      pool,
      checkQuota: async (actor, team) => {
        quotaReads++;
        expect(actor).toBe(actorUserId);
        expect(team).toBe("team");
        return { allowed: true, remainingUsd: 3 };
      },
    },
    turn,
    "different-task-owner",
    "team",
  );
  expect(routing.selection).toBeNull();
  expect(routing.actorUserId).toBe(actorUserId);
  expect(await Promise.all([routing.readQuotaVerdict(), routing.readQuotaVerdict()])).toEqual([
    { allowed: true, remainingUsd: 3 },
    { allowed: true, remainingUsd: 3 },
  ]);
  expect(quotaReads).toBe(1);
});

test("a quota read failure stays a failure on every caller", async () => {
  let reads = 0;
  const routing = await resolveTurnProviderRouting(
    {
      pool,
      checkQuota: async () => {
        reads++;
        throw new Error("quota unavailable");
      },
    },
    turn,
    null,
    "team",
  );
  await expect(routing.readQuotaVerdict()).rejects.toThrow("quota unavailable");
  await expect(routing.readQuotaVerdict()).rejects.toThrow("quota unavailable");
  expect(reads).toBe(1);
});

test("a Talent briefing never rechecks the sender's Agent quota after admission", async () => {
  let reads = 0;
  const routing = await resolveTurnProviderRouting(
    {
      pool,
      checkQuota: async () => {
        reads++;
        return { allowed: false };
      },
    },
    { ...turn, enforceQuota: false },
    null,
    "team",
  );
  await expect(routing.readQuotaVerdict()).resolves.toBeNull();
  expect(reads).toBe(0);
});

test("a refused selection is returned as the turn's provider-auth refusal, not thrown", async () => {
  const resolutions = [
    selection({
      auth_source: "studio",
      account_id_snapshot: null,
      account_label_snapshot: null,
      auth_epoch_snapshot: null,
      funding_source: "studio",
      selection_reason: "risk_ack_required",
    }),
    selection({}),
  ];
  const providerAuthRuntime = {
    resolveSelection: async () => ({
      enabled: true as const,
      selection: resolutions.shift() ?? null,
      actorUserId,
      resetProviderContinuity: false,
    }),
  };

  // The refusal is returned, never thrown: the worker settles it as a pre-turn
  // refusal whose lifecycle carries the code, so the chat shows the terms card.
  await expect(
    resolveTurnProviderRouting({ providerAuthRuntime } as never, turn, actorUserId, "team"),
  ).resolves.toMatchObject({
    selection: { auth_source: "studio", selection_reason: "risk_ack_required" },
    providerAuthRefusal: { code: "risk_ack_required" },
  });
  await expect(
    resolveTurnProviderRouting({ providerAuthRuntime } as never, turn, actorUserId, "team"),
  ).resolves.toMatchObject({
    selection: { auth_source: "user_subscription", selection_reason: null },
    providerAuthRefusal: null,
  });
});

describe("personal-account terms are required by placement", () => {
  const ACCOUNT_ID = "80000000-0000-4000-8000-000000000008";

  /**
   * The real selection resolver behind the real provider-auth runtime, reading
   * one owner's connection, and the real acknowledge route writing to it.
   */
  function owner(riskAckVersion: number) {
    const account = {
      id: ACCOUNT_ID,
      user_id: actorUserId,
      provider: "claude" as const,
      label: "Personal Claude",
      status: "ready" as const,
      position: 0,
      auth_epoch: "90000000-0000-4000-8000-000000000009",
      risk_ack_version: riskAckVersion,
      last_error_code: null,
      cleanup_recovery_error_code: null,
      connection_kind: "subscription" as const,
    };
    const resolverPool = {
      async query(sql: string, params: unknown[] = []) {
        if (sql.includes("UPDATE provider_subscription_accounts account")) return { rows: [], rowCount: 0 };
        if (sql.includes("FROM agent_messages")) {
          return {
            rows: [
              {
                id: params[0],
                session_id: params[1],
                task_id: params[2],
                role: "user",
                message_type: "message",
                content: { type: "message", role: "user", author: { id: actorUserId } },
              },
            ],
          };
        }
        if (sql.includes("FROM provider_subscription_accounts")) return { rows: [{ ...account }] };
        if (sql.includes("FROM agent_sessions s")) return { rows: [] };
        if (sql.includes("UPDATE agent_sessions")) return { rows: [], rowCount: 1 };
        throw new Error(`Unexpected query: ${sql}`);
      },
    };
    const flags = () => ({ accountsEnabled: true, claudeEnabled: true, codexEnabled: true });
    const selections = new Map<string, ProviderAuthSelectionRow>();
    const providerAuthRuntime = createProviderAuthRuntime({
      selectionResolver: createProviderAuthSelectionResolver({
        pool: resolverPool as never,
        flags,
        loadToggles: async () => ({ providers: {}, models: {} }),
        store: {
          // Immutable per (session, message), like the real store.
          createOrLoadSelection: async (row) => {
            const existing = selections.get(row.message_id);
            if (existing) return existing;
            const created = {
              id: randomUUID(),
              ...row,
              created_at: "2026-11-30T00:00:00.000Z",
            } as ProviderAuthSelectionRow;
            selections.set(row.message_id, created);
            return created;
          },
        },
      }),
      runtimeStore: {} as never,
      materializer: {} as never,
      codexLock: {} as never,
    });
    const routes = createProviderSubscriptionAccountHandlers({
      flags,
      store: {
        acknowledgeRisk: async (userId: string, accountId: string, version: number) => {
          if (userId !== actorUserId || accountId !== ACCOUNT_ID) return null;
          account.risk_ack_version = version;
          return { ...account };
        },
      },
    } as never);
    return {
      account,
      route: (runtimeBackendKind: RuntimeBackendKind, messageId = randomUUID()) =>
        resolveTurnProviderRouting(
          { providerAuthRuntime },
          { ...turn, provider: "claude", model: "claude-sonnet-5", messageId, runtimeBackendKind },
          actorUserId,
          "team",
        ),
      acknowledge: (riskAckVersion: number) =>
        routes.acknowledgeRisk(
          new Request(`http://localhost/provider-subscription-accounts/${ACCOUNT_ID}/acknowledge-risk`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ risk_ack_version: riskAckVersion }),
          }),
          { userId: actorUserId } as AuthContext,
          ACCOUNT_ID,
        ),
    };
  }

  test("a v1 owner's Vercel and host turns run on the personal account", async () => {
    const { route } = owner(1);
    for (const kind of ["vercel", "host"] as const) {
      const routing = await route(kind);
      expect(routing.providerAuthRefusal, kind).toBeNull();
      expect(routing.selection, kind).toMatchObject({
        auth_source: "user_subscription",
        account_id_snapshot: ACCOUNT_ID,
        selection_reason: null,
      });
    }
  });

  test("a redelivered turn reusing a v1 personal selection on a runner gets the terms refusal", async () => {
    const { route } = owner(1);
    const messageId = randomUUID();
    const first = await route("vercel", messageId);
    expect(first.selection).toMatchObject({ auth_source: "user_subscription", account_id_snapshot: ACCOUNT_ID });
    const redelivered = await route(RUNTIME_PROVIDER_CLOUD_RUNNER, messageId);
    expect(redelivered.selection?.id).toBe(first.selection?.id);
    expect(redelivered.providerAuthRefusal?.code).toBe("risk_ack_required");
    // The reused selection's own account is the one the card names.
    expect(redelivered.providerAuthRefusal?.accountId).toBe(ACCOUNT_ID);
  });

  test("a v1 owner's runner turn refuses with risk_ack_required until v2 is acknowledged", async () => {
    const { route, acknowledge, account } = owner(1);
    for (const kind of [RUNTIME_PROVIDER_CLOUD_RUNNER, "digitalocean"] as const) {
      const refused = await route(kind);
      expect(refused.providerAuthRefusal?.code, kind).toBe("risk_ack_required");
      // The refusal names the account; the Studio selection row cannot hold it.
      expect(refused.providerAuthRefusal?.accountId, kind).toBe(ACCOUNT_ID);
      expect(refused.selection, kind).toMatchObject({ auth_source: "studio", selection_reason: "risk_ack_required" });
    }

    // A tab still on the v1 bundle acknowledges v1: recorded as 1, never as 2.
    expect((await acknowledge(1)).status).toBe(200);
    expect(account.risk_ack_version).toBe(1);
    expect((await route("vercel")).selection?.auth_source).toBe("user_subscription");
    expect((await route(RUNTIME_PROVIDER_CLOUD_RUNNER)).providerAuthRefusal?.code).toBe("risk_ack_required");

    // The current Agent Settings flow acknowledges v2; the next runner turn uses the account.
    expect((await acknowledge(2)).status).toBe(200);
    expect(account.risk_ack_version).toBe(2);
    const accepted = await route(RUNTIME_PROVIDER_CLOUD_RUNNER);
    expect(accepted.providerAuthRefusal).toBeNull();
    expect(accepted.selection).toMatchObject({ auth_source: "user_subscription", account_id_snapshot: ACCOUNT_ID });
  });
});

test("an explicit Studio retry remains admitted while acknowledgement is stale", async () => {
  const explicitStudioRetry = selection({
    auth_source: "studio",
    account_id_snapshot: null,
    account_label_snapshot: null,
    auth_epoch_snapshot: null,
    funding_source: "studio",
    selection_reason: "explicit_studio_retry",
  });

  await expect(
    resolveTurnProviderRouting(
      {
        providerAuthRuntime: {
          resolveSelection: async () => ({
            enabled: true as const,
            selection: explicitStudioRetry,
            actorUserId,
            resetProviderContinuity: false,
          }),
        },
      } as never,
      { ...turn, authSourceOverride: "studio" },
      actorUserId,
      "team",
    ),
  ).resolves.toMatchObject({ selection: { selection_reason: "explicit_studio_retry" } });
});
