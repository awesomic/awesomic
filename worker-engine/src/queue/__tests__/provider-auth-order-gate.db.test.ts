import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { createProviderAuthRuntime } from "@/agent/provider-auth/runtime.ts";
import { createProviderAuthSelectionResolver } from "@/agent/provider-auth/selection.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { resolvePersonalRoute } from "@/api/routes/agent-message-route-admission.ts";
import { createProviderSubscriptionAccountHandlers } from "@/api/routes/provider-subscription-accounts.ts";
import { isCustomProxyEnabledForUser } from "@/integrations/custom-proxy-team-flag.ts";
import {
  CLAUDE_SUBSCRIPTION_AUTH_ENABLED_ENV,
  CODEX_SUBSCRIPTION_AUTH_ENABLED_ENV,
  PROVIDER_SUBSCRIPTION_ACCOUNTS_ENABLED_ENV,
} from "@/integrations/provider-subscription-contract.ts";
import { createProviderSubscriptionStore } from "@/integrations/provider-subscription-store.ts";
import {
  RUNTIME_PROVIDER_CLOUD_RUNNER,
  RUNTIME_PROVIDER_DIGITALOCEAN,
  type RuntimeBackendKind,
} from "@/runtime/runtime-wire.ts";
import { resolveTurnProviderRouting } from "../turn-provider-routing.ts";

const DB_AVAILABLE = await isDbReachable();
const describeDb = DB_AVAILABLE ? describe : describe.skip;

const FLAG_ENVS = [
  PROVIDER_SUBSCRIPTION_ACCOUNTS_ENABLED_ENV,
  CLAUDE_SUBSCRIPTION_AUTH_ENABLED_ENV,
  CODEX_SUBSCRIPTION_AUTH_ENABLED_ENV,
] as const;
const flags = () => ({ accountsEnabled: true, claudeEnabled: true, codexEnabled: true });
const MODEL = "claude-sonnet-5";

/**
 * The 2026-11-30 production case, on real rows: a person with a custom proxy
 * first in their order and a Claude subscription second, both acknowledged at
 * v1. A Vercel Sandbox turn (v1 suffices) ran on the proxy; an Agent37 turn
 * (v2 required) passed over the proxy and ran on the subscription, which his
 * organization blocks. The order decides the account on every placement; the
 * acknowledgement only gates that account.
 */
describeDb("the person's order picks the same account on every placement - PostgreSQL", () => {
  const savedEnv = new Map<string, string | undefined>();
  const teams: string[] = [];
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
    for (const name of FLAG_ENVS) {
      savedEnv.set(name, process.env[name]);
      process.env[name] = "true";
    }
  });

  afterAll(async () => {
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    for (const teamId of teams) await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
  });

  /** One owner in a team with custom proxies on, with a task and a chat session. */
  async function owner() {
    const teamId = randomUUID();
    const ownerId = randomUUID();
    const taskId = randomUUID();
    const sessionId = randomUUID();
    teams.push(teamId);
    await pool.query(
      `INSERT INTO teams (id, name, slug, feature_flags) VALUES ($1, 'order gate', $2, '{"custom_proxy": true}'::jsonb)`,
      [teamId, `order-gate-${teamId}`],
    );
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'order gate', $3)`,
      [ownerId, `${ownerId}@order-gate.test`, teamId],
    );
    await pool.query(
      `INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'owner') ON CONFLICT (user_id, team_id) DO NOTHING`,
      [ownerId, teamId],
    );
    await pool.query(`INSERT INTO tasks (id, team_id, created_by, title) VALUES ($1, $2, $3, 'order gate')`, [
      taskId,
      teamId,
      ownerId,
    ]);
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'claude', '/tmp/order-gate')`,
      [sessionId, taskId],
    );
    const store = createProviderSubscriptionStore(pool);
    const resolver = createProviderAuthSelectionResolver({
      pool,
      store,
      flags,
      loadToggles: async () => ({ providers: {}, models: {} }),
    });
    const providerAuthRuntime = createProviderAuthRuntime({
      selectionResolver: resolver,
      runtimeStore: {} as never,
      materializer: {} as never,
      codexLock: {} as never,
    });
    const handlers = createProviderSubscriptionAccountHandlers({
      flags,
      store,
      isCustomProxyEnabled: (userId: string) => isCustomProxyEnabledForUser(pool, userId),
      loadAgentModelToggles: async () => ({ providers: {}, models: {} }),
      loadCodexRoute: async () => null,
    } as never);
    let seq = 0;

    /** A message the owner sent, the persisted root a turn's selection reads its author from. */
    async function message(): Promise<string> {
      const messageId = randomUUID();
      seq += 1;
      await pool.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, $3, 'user', 'message', $4)`,
        [messageId, sessionId, seq, JSON.stringify({ type: "message", role: "user", author: { id: ownerId } })],
      );
      return messageId;
    }

    return {
      ownerId,
      store,
      resolver,
      async connect(kind: "subscription" | "custom_proxy", label: string, riskAckVersion: number) {
        return store.createAccount({
          accountId: randomUUID(),
          authEpoch: randomUUID(),
          userId: ownerId,
          provider: "claude",
          label,
          encryptedCredentials: `${label}-ciphertext`,
          riskAckVersion,
          ...(kind === "custom_proxy"
            ? { connectionKind: "custom_proxy" as const, proxyBaseUrl: "https://proxy.example.com/gateway" }
            : {}),
        });
      },
      async turn(runtimeBackendKind: RuntimeBackendKind) {
        const messageId = await message();
        return resolveTurnProviderRouting(
          { providerAuthRuntime },
          {
            sessionId,
            taskId,
            messageId,
            provider: "claude",
            model: MODEL,
            personalAuthEligible: true,
            runtimeBackendKind,
            runnerUnavailable: false,
          },
          ownerId,
          teamId,
        );
      },
      async child(runtimeBackendKind: RuntimeBackendKind) {
        const params = {
          messageId: await message(),
          sessionId,
          taskId,
          provider: "claude" as const,
          model: MODEL,
          personalAuthEligible: true,
          runtimeBackendKind,
        };
        return { has: await resolver.hasChildProxy(params), selection: await resolver.resolveChildProxy(params) };
      },
      /** Admission's account: the one the route is decided by. */
      async admitted() {
        return (await resolvePersonalRoute(pool, { actorUserId: ownerId, provider: "claude", model: MODEL })).candidate
          ?.id;
      },
      /** Agent Settings' "In use" account. */
      async inUse() {
        const response = await handlers.eligibility(
          new Request(`http://localhost/provider-subscription-eligibility?model=${MODEL}`),
          { userId: ownerId, teamId } as AuthContext,
        );
        const body = (await response.json()) as {
          providers: { claude: { account_id: string | null; reason: string | null } };
        };
        return body.providers.claude;
      },
    };
  }

  test("a v1 proxy first: Vercel runs on the proxy, Agent37 refuses naming the proxy and never runs the subscription", async () => {
    const person = await owner();
    const proxy = await person.connect("custom_proxy", "Work proxy", 1);
    const subscription = await person.connect("subscription", "Claude Max", 2);
    expect([proxy.position, subscription.position]).toEqual([0, 1]);

    const vercel = await person.turn("vercel");
    expect(vercel.providerAuthRefusal).toBeNull();
    expect(vercel.selection).toMatchObject({ auth_source: "custom_proxy", account_id_snapshot: proxy.id });

    for (const runner of [RUNTIME_PROVIDER_CLOUD_RUNNER, RUNTIME_PROVIDER_DIGITALOCEAN] as const) {
      const refused = await person.turn(runner);
      expect(refused.providerAuthRefusal?.code, runner).toBe("risk_ack_required");
      expect(refused.providerAuthRefusal?.accountId, runner).toBe(proxy.id);
      expect(refused.selection, runner).toMatchObject({
        auth_source: "studio",
        funding_source: "studio",
        account_id_snapshot: null,
        selection_reason: "risk_ack_required",
      });
    }
    const subscriptionSelections = await pool.query(
      `SELECT id FROM provider_auth_selections WHERE account_id_snapshot = $1`,
      [subscription.id],
    );
    expect(subscriptionSelections.rows).toEqual([]);

    // Admission and Agent Settings name the account the turns are decided on.
    expect(await person.admitted()).toBe(proxy.id);
    expect(await person.inUse()).toMatchObject({ account_id: proxy.id, reason: null });

    // Accepting the terms on the subscription row alone (what he did) changes nothing.
    await person.store.acknowledgeRisk(person.ownerId, subscription.id, 2);
    const stillRefused = await person.turn(RUNTIME_PROVIDER_CLOUD_RUNNER);
    expect(stillRefused.providerAuthRefusal?.accountId).toBe(proxy.id);

    // Accepting them on the named account runs the runner turn on it.
    await person.store.acknowledgeRisk(person.ownerId, proxy.id, 2);
    const accepted = await person.turn(RUNTIME_PROVIDER_CLOUD_RUNNER);
    expect(accepted.providerAuthRefusal).toBeNull();
    expect(accepted.selection).toMatchObject({ auth_source: "custom_proxy", account_id_snapshot: proxy.id });
  });

  test("a v1 subscription first and a v2 proxy second: the runner refuses naming the subscription", async () => {
    const person = await owner();
    const subscription = await person.connect("subscription", "Claude Max", 1);
    const proxy = await person.connect("custom_proxy", "Work proxy", 2);

    const vercel = await person.turn("vercel");
    expect(vercel.selection).toMatchObject({ auth_source: "user_subscription", account_id_snapshot: subscription.id });

    const refused = await person.turn(RUNTIME_PROVIDER_CLOUD_RUNNER);
    expect(refused.providerAuthRefusal?.code).toBe("risk_ack_required");
    expect(refused.providerAuthRefusal?.accountId).toBe(subscription.id);
    expect(refused.selection?.account_id_snapshot).toBeNull();
    const proxySelections = await pool.query(`SELECT id FROM provider_auth_selections WHERE account_id_snapshot = $1`, [
      proxy.id,
    ]);
    expect(proxySelections.rows).toEqual([]);

    expect(await person.admitted()).toBe(subscription.id);
    expect(await person.inUse()).toMatchObject({ account_id: subscription.id, reason: null });
  });

  test("a sub-agent never moves to the person's next proxy when the first lacks the runner terms", async () => {
    const person = await owner();
    const first = await person.connect("custom_proxy", "Work proxy", 1);
    const second = await person.connect("custom_proxy", "Spare proxy", 2);

    const onVercel = await person.child("vercel");
    expect(onVercel.has).toBe(true);
    expect(onVercel.selection).toMatchObject({ auth_source: "custom_proxy", account_id_snapshot: first.id });

    // On a runner the first proxy lacks v2: the child stays Studio-funded, as it
    // does for a person with that one proxy, and never runs on the second.
    const onRunner = await person.child(RUNTIME_PROVIDER_CLOUD_RUNNER);
    expect(onRunner).toEqual({ has: false, selection: null });
    const secondSelections = await pool.query(
      `SELECT id FROM provider_auth_selections WHERE account_id_snapshot = $1`,
      [second.id],
    );
    expect(secondSelections.rows).toEqual([]);
  });
});
