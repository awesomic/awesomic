import { describe, expect, test } from "bun:test";
import type { ProviderAuthSelectionRow } from "@/integrations/provider-subscription-store.ts";
import { RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import {
  chooseProviderAuthCandidate,
  createProviderAuthSelectionResolver,
  PROVIDER_AUTH_ACCOUNT_CANDIDATE_SQL,
  parsePersistedRootAuthor,
  pickProviderAuthAccount,
  providerAuthSelectionReason,
  reusedSelectionNeedsRiskAck,
  type SelectionAccountCandidate,
} from "../selection.ts";

const ACTOR_ID = "10000000-0000-4000-8000-000000000001";
const SESSION_ID = "20000000-0000-4000-8000-000000000002";
const TASK_ID = "30000000-0000-4000-8000-000000000003";
const MESSAGE_ID = "40000000-0000-4000-8000-000000000004";
const SELECTION_ID = "70000000-0000-4000-8000-000000000007";

const LIMITED_ACCOUNT_ID = "51000000-0000-4000-8000-000000000005";
const NEXT_ACCOUNT_ID = "52000000-0000-4000-8000-000000000005";
const account = (overrides: Partial<SelectionAccountCandidate> = {}): SelectionAccountCandidate => ({
  id: "50000000-0000-4000-8000-000000000005",
  user_id: ACTOR_ID,
  provider: "claude",
  label: "Work",
  status: "ready",
  position: 0,
  auth_epoch: "60000000-0000-4000-8000-000000000006",
  risk_ack_version: 2,
  last_error_code: null,
  connection_kind: "subscription",
  ...overrides,
});

describe("persisted root author boundary", () => {
  test("accepts only the exact persisted user message for the session and task", () => {
    expect(
      parsePersistedRootAuthor(
        {
          id: MESSAGE_ID,
          session_id: SESSION_ID,
          task_id: TASK_ID,
          role: "user",
          message_type: "message",
          content: {
            type: "message",
            role: "user",
            text: "hello",
            author: { id: ACTOR_ID, email: "actor@example.com", name: "Actor", avatarUrl: null },
          },
        },
        { messageId: MESSAGE_ID, sessionId: SESSION_ID, taskId: TASK_ID },
      ),
    ).toEqual({ userId: ACTOR_ID });
  });

  test("a queued question answer is authored by the person who answered", () => {
    const expected = { messageId: MESSAGE_ID, sessionId: SESSION_ID, taskId: TASK_ID };
    const answer = {
      id: MESSAGE_ID,
      session_id: SESSION_ID,
      task_id: TASK_ID,
      role: "user",
      message_type: "agent_answer",
      content: { type: "agent_answer", questionId: "q-1", text: "Yes", author: { id: ACTOR_ID } },
    };
    expect(parsePersistedRootAuthor(answer, expected)).toEqual({ userId: ACTOR_ID });
    // An answer persisted before authors were recorded stays unattributed.
    expect(
      parsePersistedRootAuthor(
        { ...answer, content: { type: "agent_answer", questionId: "q-1", text: "Yes" } },
        expected,
      ),
    ).toBeNull();
    // Each message type must carry its own content shape, and every other root has no author.
    expect(parsePersistedRootAuthor({ ...answer, message_type: "message" }, expected)).toBeNull();
    expect(
      parsePersistedRootAuthor(
        { ...answer, message_type: "notice", content: { ...answer.content, type: "notice" } },
        expected,
      ),
    ).toBeNull();
  });

  test("never falls back to task ownership for malformed, assistant, or mismatched messages", () => {
    const base = {
      id: MESSAGE_ID,
      session_id: SESSION_ID,
      task_id: TASK_ID,
      role: "user",
      message_type: "message",
      content: {
        type: "message",
        role: "user",
        text: "hello",
        author: { id: ACTOR_ID },
      },
    };
    expect(
      parsePersistedRootAuthor(
        { ...base, role: "assistant" },
        { messageId: MESSAGE_ID, sessionId: SESSION_ID, taskId: TASK_ID },
      ),
    ).toBeNull();
    expect(
      parsePersistedRootAuthor(
        { ...base, session_id: crypto.randomUUID() },
        { messageId: MESSAGE_ID, sessionId: SESSION_ID, taskId: TASK_ID },
      ),
    ).toBeNull();
    expect(
      parsePersistedRootAuthor(
        { ...base, content: { ...base.content, author: { id: "not-a-uuid" } } },
        { messageId: MESSAGE_ID, sessionId: SESSION_ID, taskId: TASK_ID },
      ),
    ).toBeNull();
  });
});

describe("immutable provider auth selection reason", () => {
  test("distinguishes explicit retry, ineligible roots, toggles, risk, attention, and empty routing", () => {
    const base = {
      provider: "claude" as const,
      personalAuthEligible: true,
      providerEnabled: true,
      modelEnabled: true,
      accounts: [] as SelectionAccountCandidate[],
      candidate: null,
      riskAckVersion: 1,
    };
    expect(providerAuthSelectionReason({ ...base, authSourceOverride: "studio" })).toBe("explicit_studio_retry");
    expect(providerAuthSelectionReason({ ...base, personalAuthEligible: false })).toBe("personal_auth_ineligible");
    expect(providerAuthSelectionReason({ ...base, providerEnabled: false })).toBe("provider_disabled");
    expect(providerAuthSelectionReason({ ...base, modelEnabled: false })).toBe("model_disabled");
    expect(providerAuthSelectionReason({ ...base, accounts: [account({ risk_ack_version: 0 })] })).toBe(
      "risk_ack_required",
    );
    expect(
      providerAuthSelectionReason({
        ...base,
        accounts: [account({ status: "attention", last_error_code: "auth_expired" })],
      }),
    ).toBe("auth_expired");
    expect(providerAuthSelectionReason(base)).toBe("no_eligible_account");
    expect(providerAuthSelectionReason({ ...base, candidate: account() })).toBeNull();
    // A v1 acknowledgement is enough wherever the placement requires v1 (every
    // non-runner turn); only a placement that requires v2 names it.
    expect(providerAuthSelectionReason({ ...base, accounts: [account({ risk_ack_version: 1 })] })).not.toBe(
      "risk_ack_required",
    );
    expect(
      providerAuthSelectionReason({ ...base, riskAckVersion: 2, accounts: [account({ risk_ack_version: 1 })] }),
    ).toBe("risk_ack_required");
  });
});

describe("provider auth candidate choice", () => {
  test("reads account eligibility without cleanup lifecycle state", () => {
    expect(PROVIDER_AUTH_ACCOUNT_CANDIDATE_SQL).toContain("account.status <> 'revoked'");
    // Proxies are candidates only while an app admin has custom proxy on for one of the owner's teams.
    expect(PROVIDER_AUTH_ACCOUNT_CANDIDATE_SQL).toContain("account.connection_kind <> 'custom_proxy' OR EXISTS");
    expect(PROVIDER_AUTH_ACCOUNT_CANDIDATE_SQL).toContain("proxy_m.user_id = account.user_id");
    expect(PROVIDER_AUTH_ACCOUNT_CANDIDATE_SQL).toContain("feature_flags -> 'custom_proxy' = 'true'::jsonb");
    expect(PROVIDER_AUTH_ACCOUNT_CANDIDATE_SQL).toContain("ORDER BY account.position, account.id");
    expect(PROVIDER_AUTH_ACCOUNT_CANDIDATE_SQL).not.toContain("cleanup_verified_at");
    expect(PROVIDER_AUTH_ACCOUNT_CANDIDATE_SQL).toContain("cleanup_recovery_error_code");
    expect(PROVIDER_AUTH_ACCOUNT_CANDIDATE_SQL).toContain("last_error_code = 'cleanup_failed'");
    expect(PROVIDER_AUTH_ACCOUNT_CANDIDATE_SQL).toContain("ELSE 'ready'");
    expect(PROVIDER_AUTH_ACCOUNT_CANDIDATE_SQL).not.toContain("materialization_expires_at");
  });

  test("chooses the first ordered ready same-provider account with current risk", () => {
    const selected = chooseProviderAuthCandidate({
      provider: "claude",
      model: "claude-sonnet-5",
      providerEnabled: true,
      modelEnabled: true,
      accounts: [
        account({ id: crypto.randomUUID(), position: 3 }),
        account({ id: crypto.randomUUID(), position: 1 }),
        account({ id: crypto.randomUUID(), provider: "codex", position: 0 }),
      ],
      riskAckVersion: 2,
    });
    expect(selected?.position).toBe(1);
    expect(selected?.provider).toBe("claude");
  });

  test("a ready account whose last sign-in was refused keeps its place in the person's order", () => {
    const refused = account({ id: crypto.randomUUID(), position: 0, last_error_code: "auth_expired" });
    const second = account({ id: crypto.randomUUID(), position: 1 });
    const choose = (accounts: SelectionAccountCandidate[]) =>
      chooseProviderAuthCandidate({
        provider: "claude",
        model: "claude-sonnet-5",
        providerEnabled: true,
        modelEnabled: true,
        accounts,
        riskAckVersion: 2,
      });
    expect(choose([second, refused])?.id).toBe(refused.id);
    expect(choose([refused])?.id).toBe(refused.id);
  });

  test.each([
    "claude",
    "codex",
  ] as const)("a %s account that just hit its provider limit yields to the next ready account", (provider) => {
    const limited = account({
      id: crypto.randomUUID(),
      provider,
      position: 0,
      last_error_code: "provider_limit",
    });
    const second = account({ id: crypto.randomUUID(), provider, position: 1 });
    const third = account({ id: crypto.randomUUID(), provider, position: 2 });
    const choose = (accounts: SelectionAccountCandidate[]) =>
      chooseProviderAuthCandidate({
        provider,
        model: provider === "claude" ? "claude-sonnet-5" : "gpt-5.5",
        providerEnabled: true,
        modelEnabled: true,
        accounts,
        riskAckVersion: 2,
      });
    // The person's order still decides among accounts that can run.
    expect(choose([third, limited, second])?.id).toBe(second.id);
    // Every ready account limited: the first in order runs, since its limit may have lifted.
    const secondLimited = { ...second, last_error_code: "provider_limit" };
    expect(choose([secondLimited, limited])?.id).toBe(limited.id);
    expect(choose([limited])?.id).toBe(limited.id);
    // A limited account never outranks a ready one that is not limited, nor revives a parked one.
    expect(choose([limited, { ...second, status: "disabled" }])?.id).toBe(limited.id);
  });

  // 2026-11-30: a v1 proxy first and a v2 subscription second. A Vercel turn
  // (v1) ran on the proxy, an Agent37 turn (v2) on the subscription. The order
  // picks one account on every placement; the acknowledgement only gates it.
  test("the first ready account decides the turn on every placement: lacking the terms gates it, never yields", () => {
    const proxy = account({
      id: crypto.randomUUID(),
      position: 0,
      risk_ack_version: 1,
      connection_kind: "custom_proxy",
    });
    const subscription = account({ id: crypto.randomUUID(), position: 1, risk_ack_version: 2 });
    for (const accounts of [
      [proxy, subscription],
      [subscription, proxy],
    ]) {
      const choose = (riskAckVersion: number) =>
        chooseProviderAuthCandidate({
          provider: "claude",
          model: "claude-sonnet-5",
          providerEnabled: true,
          modelEnabled: true,
          accounts,
          riskAckVersion,
        });
      expect(choose(1)?.id).toBe(proxy.id);
      expect(choose(2)).toBeNull();
      expect(pickProviderAuthAccount(accounts, "claude", 1)).toEqual({ account: proxy, riskAckRequired: false });
      expect(pickProviderAuthAccount(accounts, "claude", 2)).toEqual({ account: proxy, riskAckRequired: true });
      expect(
        providerAuthSelectionReason({
          provider: "claude",
          personalAuthEligible: true,
          providerEnabled: true,
          modelEnabled: true,
          accounts,
          candidate: null,
          riskAckVersion: 2,
        }),
      ).toBe("risk_ack_required");
    }
    // A provider limit still yields to the next ready account, on every placement
    // alike; that account is then the one the acknowledgement gates.
    const limited = { ...subscription, position: 0, last_error_code: "provider_limit" };
    const next = { ...proxy, position: 1 };
    expect(pickProviderAuthAccount([limited, next], "claude", 2)).toEqual({ account: next, riskAckRequired: true });
    expect(pickProviderAuthAccount([], "claude", 2)).toBeNull();
    expect(pickProviderAuthAccount([{ ...proxy, status: "attention" }], "claude", 2)).toBeNull();
  });

  test("falls back to Studio for toggle, stale-risk, disabled, attention, and cross-provider candidates", () => {
    const inputs = [
      { providerEnabled: false, modelEnabled: true, accounts: [account()] },
      { providerEnabled: true, modelEnabled: false, accounts: [account()] },
      { providerEnabled: true, modelEnabled: true, accounts: [account({ risk_ack_version: 0 })] },
      { providerEnabled: true, modelEnabled: true, accounts: [account({ status: "disabled" })] },
      { providerEnabled: true, modelEnabled: true, accounts: [account({ status: "attention" })] },
      { providerEnabled: true, modelEnabled: true, accounts: [account({ provider: "codex" })] },
    ];
    for (const input of inputs) {
      expect(
        chooseProviderAuthCandidate({
          provider: "claude",
          model: "claude-sonnet-5",
          ...input,
          riskAckVersion: 2,
        }),
      ).toBeNull();
    }
  });
});

describe("provider auth selection eligibility", () => {
  test("table-drives Claude and Codex funding selection and every user-visible fallback reason", async () => {
    const cases = [
      {
        name: "Claude ready",
        provider: "claude" as const,
        accounts: [account()],
        expectedSource: "user_subscription",
        expectedFunding: "personal_subscription",
        expectedReason: null,
      },
      {
        name: "Codex ready",
        provider: "codex" as const,
        accounts: [account({ provider: "codex" })],
        expectedSource: "user_subscription",
        expectedFunding: "personal_subscription",
        expectedReason: null,
      },
      {
        name: "late legacy cleanup write stays eligible",
        provider: "codex" as const,
        accounts: [
          account({
            provider: "codex",
            status: "attention",
            last_error_code: "cleanup_failed",
            cleanup_recovery_error_code: "provider_limit",
          }),
        ],
        expectedSource: "user_subscription",
        expectedFunding: "personal_subscription",
        expectedReason: null,
      },
      {
        name: "disabled account",
        provider: "claude" as const,
        accounts: [account({ status: "disabled" })],
        expectedSource: "studio",
        expectedFunding: "studio",
        expectedReason: "provider_disabled",
      },
      {
        name: "attention quota",
        provider: "codex" as const,
        accounts: [account({ provider: "codex", status: "attention", last_error_code: "provider_limit" })],
        expectedSource: "studio",
        expectedFunding: "studio",
        expectedReason: "provider_limit",
      },
      {
        name: "refused sign-in parked by an older worker stays eligible",
        provider: "claude" as const,
        accounts: [account({ status: "attention", last_error_code: "auth_expired" })],
        expectedSource: "user_subscription",
        expectedFunding: "personal_subscription",
        expectedReason: null,
      },
      {
        name: "credential Studio cannot open",
        provider: "claude" as const,
        accounts: [account({ status: "attention", last_error_code: "decrypt_failed" })],
        expectedSource: "studio",
        expectedFunding: "studio",
        expectedReason: "decrypt_failed",
      },
      {
        name: "account whose organization blocks Claude Code",
        provider: "claude" as const,
        accounts: [account({ status: "attention", last_error_code: "org_access_disabled" })],
        expectedSource: "studio",
        expectedFunding: "studio",
        expectedReason: "no_eligible_account",
      },
      {
        name: "stale risk acknowledgement",
        provider: "codex" as const,
        accounts: [account({ provider: "codex", risk_ack_version: 0 })],
        expectedSource: "studio",
        expectedFunding: "studio",
        expectedReason: "risk_ack_required",
      },
      {
        name: "revoked candidate",
        provider: "claude" as const,
        accounts: [account({ status: "revoked" })],
        expectedSource: "studio",
        expectedFunding: "studio",
        expectedReason: "no_eligible_account",
      },
      {
        name: "provider toggle",
        provider: "codex" as const,
        accounts: [account({ provider: "codex" })],
        flags: { accountsEnabled: true, claudeEnabled: true, codexEnabled: false },
        expectedSource: "studio",
        expectedFunding: "studio",
        expectedReason: "provider_disabled",
      },
      {
        name: "model toggle",
        provider: "claude" as const,
        accounts: [account()],
        toggles: { providers: {}, models: { "claude-sonnet-5": false } },
        expectedSource: "studio",
        expectedFunding: "studio",
        expectedReason: "model_disabled",
      },
      {
        name: "scheduled or server-owned prompt",
        provider: "codex" as const,
        accounts: [account({ provider: "codex" })],
        personalAuthEligible: false,
        expectedSource: "studio",
        expectedFunding: "studio",
        expectedReason: "personal_auth_ineligible",
      },
      {
        name: "managed Codex takes precedence over personal proxy",
        provider: "codex" as const,
        accounts: [account({ provider: "codex", connection_kind: "custom_proxy" })],
        managedCodexRoute: true,
        expectedSource: "studio",
        expectedFunding: "studio",
        expectedReason: "personal_auth_ineligible",
      },
      {
        name: "managed Codex preference does not change Claude personal auth",
        provider: "claude" as const,
        accounts: [account()],
        managedCodexRoute: true,
        expectedSource: "user_subscription",
        expectedFunding: "personal_subscription",
        expectedReason: null,
      },
      {
        name: "explicit Studio retry",
        provider: "claude" as const,
        accounts: [account()],
        authSourceOverride: "studio" as const,
        expectedSource: "studio",
        expectedFunding: "studio",
        expectedReason: "explicit_studio_retry",
      },
    ];

    for (const matrix of cases) {
      const created: Array<Record<string, unknown>> = [];
      const resolver = createProviderAuthSelectionResolver({
        pool: {
          async query(sql: string) {
            if (sql.includes("UPDATE provider_subscription_accounts account")) return { rows: [], rowCount: 0 };
            if (sql.includes("FROM agent_messages")) {
              return {
                rows: [
                  {
                    id: MESSAGE_ID,
                    session_id: SESSION_ID,
                    task_id: TASK_ID,
                    role: "user",
                    message_type: "message",
                    content: { type: "message", role: "user", author: { id: ACTOR_ID } },
                  },
                ],
              };
            }
            if (sql.includes("FROM provider_subscription_accounts")) return { rows: matrix.accounts };
            if (sql.includes("FROM agent_sessions s"))
              return {
                rows: [
                  {
                    provider_session_id: null,
                    applied_selection_id: null,
                    auth_source: null,
                    account_id_snapshot: null,
                    auth_epoch_snapshot: null,
                  },
                ],
              };
            if (sql.includes("UPDATE agent_sessions")) return { rows: [], rowCount: 1 };
            throw new Error(`unexpected query: ${sql}`);
          },
        } as never,
        flags: () => matrix.flags ?? { accountsEnabled: true, claudeEnabled: true, codexEnabled: true },
        loadToggles: async () => matrix.toggles ?? { providers: {}, models: {} },
        store: {
          createOrLoadSelection: async (selection) => {
            created.push(selection);
            return { id: SELECTION_ID, ...selection, created_at: "2026-08-05T00:00:00Z" } as ProviderAuthSelectionRow;
          },
        },
      });

      const resolution = await resolver.resolve({
        runtimeBackendKind: "vercel",
        messageId: MESSAGE_ID,
        sessionId: SESSION_ID,
        taskId: TASK_ID,
        provider: matrix.provider,
        model: matrix.provider === "claude" ? "claude-sonnet-5" : "gpt-5.5",
        personalAuthEligible: matrix.personalAuthEligible ?? true,
        authSourceOverride: matrix.authSourceOverride,
        managedCodexRoute: matrix.managedCodexRoute,
      });

      expect(created, matrix.name).toEqual([
        expect.objectContaining({
          provider: matrix.provider,
          auth_source: matrix.expectedSource,
          funding_source: matrix.expectedFunding,
          selection_reason: matrix.expectedReason,
        }),
      ]);
      expect(resolution.selection?.auth_source, matrix.name).toBe(
        matrix.expectedSource as ProviderAuthSelectionRow["auth_source"],
      );
      expect(resolution.selection?.funding_source, matrix.name).toBe(
        matrix.expectedFunding as ProviderAuthSelectionRow["funding_source"],
      );
    }
  });

  test.each([
    "claude",
    "codex",
  ] as const)("the next %s turn after a provider limit runs on the next ready account", async (provider) => {
    const created: Array<Record<string, unknown>> = [];
    const resolver = createProviderAuthSelectionResolver({
      pool: {
        async query(sql: string) {
          if (sql.includes("UPDATE provider_subscription_accounts account")) return { rows: [], rowCount: 0 };
          if (sql.includes("FROM agent_messages")) {
            return {
              rows: [
                {
                  id: MESSAGE_ID,
                  session_id: SESSION_ID,
                  task_id: TASK_ID,
                  role: "user",
                  message_type: "message",
                  content: { type: "message", role: "user", author: { id: ACTOR_ID } },
                },
              ],
            };
          }
          if (sql.includes("FROM provider_subscription_accounts")) {
            return {
              rows: [
                account({ id: LIMITED_ACCOUNT_ID, provider, position: 0, last_error_code: "provider_limit" }),
                account({ id: NEXT_ACCOUNT_ID, provider, position: 1, label: "Second" }),
              ],
            };
          }
          if (sql.includes("FROM agent_sessions s")) return { rows: [{ provider_session_id: null }] };
          if (sql.includes("UPDATE agent_sessions")) return { rows: [], rowCount: 1 };
          throw new Error(`unexpected query: ${sql}`);
        },
      } as never,
      flags: () => ({ accountsEnabled: true, claudeEnabled: true, codexEnabled: true }),
      loadToggles: async () => ({ providers: {}, models: {} }),
      store: {
        createOrLoadSelection: async (selection) => {
          created.push(selection);
          return { id: SELECTION_ID, ...selection, created_at: "2026-11-04T00:00:00Z" } as ProviderAuthSelectionRow;
        },
      },
    });

    const resolution = await resolver.resolve({
      runtimeBackendKind: "vercel",
      messageId: MESSAGE_ID,
      sessionId: SESSION_ID,
      taskId: TASK_ID,
      provider,
      model: provider === "claude" ? "claude-sonnet-5" : "gpt-5.5",
      personalAuthEligible: true,
    });

    expect(created).toEqual([
      expect.objectContaining({
        provider,
        auth_source: "user_subscription",
        funding_source: "personal_subscription",
        account_id_snapshot: NEXT_ACCOUNT_ID,
        account_label_snapshot: "Second",
        selection_reason: null,
      }),
    ]);
    expect(resolution.selection?.account_id_snapshot).toBe(NEXT_ACCOUNT_ID);
  });

  test("resets provider continuity only when frozen auth provenance changes", async () => {
    const updates: string[] = [];
    const resolver = createProviderAuthSelectionResolver({
      pool: {
        async query(sql: string) {
          if (sql.includes("UPDATE provider_subscription_accounts account")) return { rows: [], rowCount: 0 };
          if (sql.includes("FROM agent_messages"))
            return {
              rows: [
                {
                  id: MESSAGE_ID,
                  session_id: SESSION_ID,
                  task_id: TASK_ID,
                  role: "user",
                  message_type: "message",
                  content: { type: "message", role: "user", author: { id: ACTOR_ID } },
                },
              ],
            };
          if (sql.includes("FROM provider_subscription_accounts")) return { rows: [account()] };
          if (sql.includes("FROM agent_sessions s"))
            return {
              rows: [
                {
                  provider_session_id: "old-provider-session",
                  applied_selection_id: "old-selection",
                  auth_source: "studio",
                  account_id_snapshot: null,
                  auth_epoch_snapshot: null,
                },
              ],
            };
          if (sql.includes("UPDATE agent_sessions")) {
            updates.push(sql);
            return { rows: [], rowCount: 1 };
          }
          throw new Error(`unexpected query: ${sql}`);
        },
      } as never,
      flags: () => ({ accountsEnabled: true, claudeEnabled: true, codexEnabled: true }),
      loadToggles: async () => ({ providers: {}, models: {} }),
      store: {
        createOrLoadSelection: async (selection) =>
          ({ id: SELECTION_ID, ...selection, created_at: "2026-08-05T00:00:00Z" }) as ProviderAuthSelectionRow,
      },
    });

    const resolution = await resolver.resolve({
      runtimeBackendKind: "vercel",
      messageId: MESSAGE_ID,
      sessionId: SESSION_ID,
      taskId: TASK_ID,
      provider: "claude",
      model: "claude-sonnet-5",
      personalAuthEligible: true,
    });
    expect(resolution.resetProviderContinuity).toBeTrue();
    expect(updates).toHaveLength(1);
    expect(updates[0]).toContain("provider_session_id = NULL");
    expect(updates[0]).toContain("codex_usage_cumulative = '{}'::jsonb");
    expect(updates[0]).toContain("provider_options = jsonb_set");
  });

  test("attributes background fallback and explicit Studio retry selections to the persisted root author", async () => {
    const created: Array<Record<string, unknown>> = [];
    let toggleLoads = 0;
    const pool = {
      async query(sql: string) {
        if (sql.includes("FROM agent_messages")) {
          return {
            rows: [
              {
                id: MESSAGE_ID,
                session_id: SESSION_ID,
                task_id: TASK_ID,
                role: "user",
                message_type: "message",
                content: {
                  type: "message",
                  role: "user",
                  author: { id: ACTOR_ID },
                },
              },
            ],
          };
        }
        if (sql.includes("FROM provider_subscription_accounts")) {
          throw new Error("background turns must not load personal accounts");
        }
        if (sql.includes("FROM agent_sessions s")) {
          return {
            rows: [
              {
                provider_session_id: null,
                applied_selection_id: null,
                auth_source: null,
                account_id_snapshot: null,
                auth_epoch_snapshot: null,
              },
            ],
          };
        }
        if (sql.includes("UPDATE agent_sessions")) return { rows: [], rowCount: 1 };
        throw new Error(`unexpected query: ${sql}`);
      },
    };
    const resolver = createProviderAuthSelectionResolver({
      pool: pool as never,
      flags: () => ({ accountsEnabled: true, claudeEnabled: true, codexEnabled: true }),
      loadToggles: async () => {
        toggleLoads += 1;
        return { providers: {}, models: {} };
      },
      store: {
        createOrLoadSelection: async (selection) => {
          created.push(selection);
          return {
            id: SELECTION_ID,
            ...selection,
            created_at: "2026-07-26T20:00:00Z",
          } as ProviderAuthSelectionRow;
        },
      },
    });

    const resolution = await resolver.resolve({
      runtimeBackendKind: "vercel",
      messageId: MESSAGE_ID,
      sessionId: SESSION_ID,
      taskId: TASK_ID,
      provider: "claude",
      model: "claude-sonnet-5",
      personalAuthEligible: false,
    });

    expect(toggleLoads).toBe(0);
    expect(created).toEqual([
      expect.objectContaining({
        auth_source: "studio",
        selection_reason: "personal_auth_ineligible",
        funding_source: "studio",
        actor_user_id_snapshot: ACTOR_ID,
        account_id_snapshot: null,
      }),
    ]);
    expect(resolution.selection?.auth_source).toBe("studio");

    const explicitRetry = await resolver.resolve({
      runtimeBackendKind: "vercel",
      messageId: MESSAGE_ID,
      sessionId: SESSION_ID,
      taskId: TASK_ID,
      provider: "claude",
      model: "claude-sonnet-5",
      personalAuthEligible: true,
      authSourceOverride: "studio",
    });

    expect(toggleLoads).toBe(0);
    expect(created.at(-1)).toEqual(
      expect.objectContaining({
        auth_source: "studio",
        selection_reason: "explicit_studio_retry",
        funding_source: "studio",
        actor_user_id_snapshot: ACTOR_ID,
        account_id_snapshot: null,
      }),
    );
    expect(explicitRetry.selection?.actor_user_id_snapshot).toBe(ACTOR_ID);
  });

  test("rechecks global, provider, user, and model toggles for the frozen personal selection", async () => {
    let flags = { accountsEnabled: true, claudeEnabled: true, codexEnabled: true };
    let toggles = { providers: {}, models: {} };
    const resolver = createProviderAuthSelectionResolver({
      pool: {} as never,
      flags: () => flags,
      loadToggles: async () => toggles,
      store: {} as never,
    });
    const selection: ProviderAuthSelectionRow = {
      id: SELECTION_ID,
      agent_session_id: SESSION_ID,
      message_id: MESSAGE_ID,
      provider: "claude",
      auth_source: "user_subscription",
      selection_reason: null,
      actor_user_id_snapshot: ACTOR_ID,
      account_id_snapshot: account().id,
      account_label_snapshot: "Work",
      auth_epoch_snapshot: account().auth_epoch,
      funding_source: "personal_subscription",
      created_at: "2026-07-26T20:00:00Z",
    };

    expect(
      await resolver.isPersonalSelectionStillEligible({
        selection,
        model: "claude-sonnet-5",
      }),
    ).toBe(true);

    flags = { ...flags, accountsEnabled: false };
    expect(
      await resolver.isPersonalSelectionStillEligible({
        selection,
        model: "claude-sonnet-5",
      }),
    ).toBe(false);

    flags = { accountsEnabled: true, claudeEnabled: false, codexEnabled: true };
    expect(
      await resolver.isPersonalSelectionStillEligible({
        selection,
        model: "claude-sonnet-5",
      }),
    ).toBe(false);

    flags = { accountsEnabled: true, claudeEnabled: true, codexEnabled: true };
    toggles = { providers: { claude: false }, models: {} };
    expect(
      await resolver.isPersonalSelectionStillEligible({
        selection,
        model: "claude-sonnet-5",
      }),
    ).toBe(false);

    toggles = { providers: {}, models: { "claude-sonnet-5": false } };
    expect(
      await resolver.isPersonalSelectionStillEligible({
        selection,
        model: "claude-sonnet-5",
      }),
    ).toBe(false);
  });
});

describe("custom proxy selection", () => {
  const PROXY_ID = "80000000-0000-4000-8000-000000000008";
  const COLLABORATOR_ID = "90000000-0000-4000-8000-000000000009";
  const proxy = (overrides: Partial<SelectionAccountCandidate> = {}) =>
    account({ id: PROXY_ID, label: "Claude proxy 1", connection_kind: "custom_proxy", ...overrides });

  async function resolveFor(accounts: SelectionAccountCandidate[], authorId = ACTOR_ID) {
    const created: Array<Record<string, unknown>> = [];
    const resolver = createProviderAuthSelectionResolver({
      pool: {
        async query(sql: string, params: unknown[]) {
          if (sql.includes("UPDATE provider_subscription_accounts account")) return { rows: [], rowCount: 0 };
          if (sql.includes("FROM agent_messages")) {
            return {
              rows: [
                {
                  id: MESSAGE_ID,
                  session_id: SESSION_ID,
                  task_id: TASK_ID,
                  role: "user",
                  message_type: "message",
                  content: { type: "message", role: "user", author: { id: authorId } },
                },
              ],
            };
          }
          if (sql.includes("FROM provider_subscription_accounts")) {
            expect(sql).toContain("account.connection_kind");
            return { rows: accounts.filter((candidate) => candidate.user_id === params[0]) };
          }
          if (sql.includes("FROM agent_sessions s")) return { rows: [] };
          if (sql.includes("UPDATE agent_sessions")) return { rows: [], rowCount: 1 };
          throw new Error(`unexpected query: ${sql}`);
        },
      } as never,
      flags: () => ({ accountsEnabled: true, claudeEnabled: true, codexEnabled: true }),
      loadToggles: async () => ({ providers: {}, models: {} }),
      store: {
        createOrLoadSelection: async (selection) => {
          created.push(selection);
          return { id: SELECTION_ID, ...selection, created_at: "2026-09-09T00:00:00Z" } as ProviderAuthSelectionRow;
        },
      },
    });
    await resolver.resolve({
      runtimeBackendKind: "vercel",
      messageId: MESSAGE_ID,
      sessionId: SESSION_ID,
      taskId: TASK_ID,
      provider: "claude",
      model: "claude-sonnet-5",
      personalAuthEligible: true,
    });
    return created[0];
  }

  test("a ready proxy connection selects custom_proxy funded like a personal subscription", async () => {
    expect(await resolveFor([proxy()])).toMatchObject({
      auth_source: "custom_proxy",
      funding_source: "personal_subscription",
      account_id_snapshot: PROXY_ID,
      account_label_snapshot: "Claude proxy 1",
      selection_reason: null,
    });
  });

  test("a collaborator's message on the owner's task never selects the owner's proxy", async () => {
    expect(await resolveFor([proxy()], COLLABORATOR_ID)).toMatchObject({
      auth_source: "studio",
      funding_source: "studio",
      actor_user_id_snapshot: COLLABORATOR_ID,
      account_id_snapshot: null,
      selection_reason: "no_eligible_account",
    });
  });

  test("proxy and subscription rows share one ordered list: lowest position wins", async () => {
    expect(await resolveFor([account({ position: 0 }), proxy({ position: 1 })])).toMatchObject({
      auth_source: "user_subscription",
      account_id_snapshot: account().id,
    });
    expect(await resolveFor([account({ position: 1 }), proxy({ position: 0 })])).toMatchObject({
      auth_source: "custom_proxy",
      account_id_snapshot: PROXY_ID,
    });
  });

  test("a frozen proxy selection is rechecked against the same flags and toggles as a subscription", async () => {
    let flags = { accountsEnabled: true, claudeEnabled: true, codexEnabled: true };
    const resolver = createProviderAuthSelectionResolver({
      pool: {} as never,
      flags: () => flags,
      loadToggles: async () => ({ providers: {}, models: {} }),
      store: {} as never,
    });
    const selection: ProviderAuthSelectionRow = {
      id: SELECTION_ID,
      agent_session_id: SESSION_ID,
      message_id: MESSAGE_ID,
      provider: "claude",
      auth_source: "custom_proxy",
      selection_reason: null,
      actor_user_id_snapshot: ACTOR_ID,
      account_id_snapshot: PROXY_ID,
      account_label_snapshot: "Claude proxy 1",
      auth_epoch_snapshot: account().auth_epoch,
      funding_source: "personal_subscription",
      created_at: "2026-09-09T00:00:00Z",
    };
    expect(await resolver.isPersonalSelectionStillEligible({ selection, model: "claude-sonnet-5" })).toBe(true);
    flags = { ...flags, claudeEnabled: false };
    expect(await resolver.isPersonalSelectionStillEligible({ selection, model: "claude-sonnet-5" })).toBe(false);
  });
});

describe("sub-agent proxy selection", () => {
  const CODEX_PROXY_ID = "81000000-0000-4000-8000-000000000008";
  const COLLABORATOR_ID = "90000000-0000-4000-8000-000000000009";
  const codexProxy = (overrides: Partial<SelectionAccountCandidate> = {}) =>
    account({
      id: CODEX_PROXY_ID,
      provider: "codex",
      label: "Codex proxy",
      connection_kind: "custom_proxy",
      ...overrides,
    });

  function resolverFor(
    accounts: SelectionAccountCandidate[],
    options: { authorId?: string; modelEnabled?: boolean } = {},
  ) {
    const created: Array<Record<string, unknown>> = [];
    const queries: string[] = [];
    const resolver = createProviderAuthSelectionResolver({
      pool: {
        async query(sql: string, params: unknown[]) {
          queries.push(sql);
          if (sql.includes("UPDATE provider_subscription_accounts account")) return { rows: [], rowCount: 0 };
          if (sql.includes("FROM agent_messages")) {
            return {
              rows: [
                {
                  id: MESSAGE_ID,
                  session_id: SESSION_ID,
                  task_id: TASK_ID,
                  role: "user",
                  message_type: "message",
                  content: { type: "message", role: "user", author: { id: options.authorId ?? ACTOR_ID } },
                },
              ],
            };
          }
          if (sql.includes("FROM provider_subscription_accounts")) {
            return {
              rows: accounts.filter((candidate) => candidate.user_id === params[0] && candidate.provider === params[1]),
            };
          }
          throw new Error(`unexpected query: ${sql}`);
        },
      } as never,
      flags: () => ({ accountsEnabled: true, claudeEnabled: true, codexEnabled: true }),
      loadToggles: async () => ({
        providers: {},
        models: (options.modelEnabled === false ? { "gpt-5.6-terra": false } : {}) as Record<string, boolean>,
      }),
      store: {
        createOrLoadSelection: async (selection) => {
          created.push(selection);
          return { id: SELECTION_ID, ...selection, created_at: "2026-11-07T00:00:00Z" } as ProviderAuthSelectionRow;
        },
      },
    });
    return { resolver, created, queries };
  }

  const childOfClaudeRoot = {
    messageId: MESSAGE_ID,
    sessionId: SESSION_ID,
    taskId: TASK_ID,
    provider: "codex" as const,
    model: "gpt-5.6-terra",
    personalAuthEligible: true,
    runtimeBackendKind: "vercel" as const,
  };

  test("a Codex child in a Claude chat runs on the author's own Codex proxy, under its own selection", async () => {
    const { resolver, created, queries } = resolverFor([account(), codexProxy()]);
    const selection = await resolver.resolveChildProxy(childOfClaudeRoot);
    expect(selection).toMatchObject({
      id: SELECTION_ID,
      provider: "codex",
      auth_source: "custom_proxy",
      funding_source: "personal_subscription",
      actor_user_id_snapshot: ACTOR_ID,
      account_id_snapshot: CODEX_PROXY_ID,
      selection_reason: null,
    });
    // Keyed by a fresh id, never the root message: the root's own selection and provenance stay the root's.
    expect(created[0]?.message_id).not.toBe(MESSAGE_ID);
    expect(created[0]?.message_id).toMatch(/^[0-9a-f-]{36}$/);
    // The session's applied selection and provider continuity are never touched by a child.
    expect(queries.some((sql) => sql.includes("provider_options") || sql.includes("UPDATE agent_sessions"))).toBe(
      false,
    );
  });

  test("the route's check for a child's proxy answers without writing a selection", async () => {
    const { resolver, created } = resolverFor([codexProxy()]);
    expect(await resolver.hasChildProxy(childOfClaudeRoot)).toBe(true);
    expect(await resolver.hasChildProxy({ ...childOfClaudeRoot, personalAuthEligible: false })).toBe(false);
    expect(created).toEqual([]);
  });

  test("a child's proxy token needs the runner terms only when the turn runs on a persistent runner", async () => {
    // A second proxy that has the runner terms never stands in for the first.
    const spare = codexProxy({ id: crypto.randomUUID(), position: 1, label: "Spare proxy" });
    const { resolver, created } = resolverFor([codexProxy({ risk_ack_version: 1 }), spare]);
    expect(await resolver.hasChildProxy(childOfClaudeRoot)).toBe(true);
    expect(
      await resolver.hasChildProxy({ ...childOfClaudeRoot, runtimeBackendKind: RUNTIME_PROVIDER_CLOUD_RUNNER }),
    ).toBe(false);
    expect(
      await resolver.resolveChildProxy({ ...childOfClaudeRoot, runtimeBackendKind: RUNTIME_PROVIDER_CLOUD_RUNNER }),
    ).toBeNull();
    expect(created).toEqual([]);
    const acknowledged = resolverFor([codexProxy({ risk_ack_version: 2 })]);
    expect(
      await acknowledged.resolver.resolveChildProxy({
        ...childOfClaudeRoot,
        runtimeBackendKind: RUNTIME_PROVIDER_CLOUD_RUNNER,
      }),
    ).toMatchObject({ account_id_snapshot: CODEX_PROXY_ID });
  });

  test("a personal subscription never runs a child, even when it is first in the person's order", async () => {
    const subscription = account({ provider: "codex", position: 0 });
    const { resolver: withProxy } = resolverFor([subscription, codexProxy({ position: 1 })]);
    expect(await withProxy.resolveChildProxy(childOfClaudeRoot)).toMatchObject({ account_id_snapshot: CODEX_PROXY_ID });

    const { resolver: subscriptionOnly, created } = resolverFor([subscription]);
    expect(await subscriptionOnly.resolveChildProxy(childOfClaudeRoot)).toBeNull();
    expect(created).toEqual([]);
  });

  test("stays on Studio, with no selection row, wherever a root turn would not use the proxy", async () => {
    const cases = [
      { ...childOfClaudeRoot, personalAuthEligible: false },
      { ...childOfClaudeRoot, authSourceOverride: "studio" as const },
      { ...childOfClaudeRoot, managedCodexRoute: true },
    ];
    for (const params of cases) {
      const { resolver, created, queries } = resolverFor([codexProxy()]);
      expect(await resolver.resolveChildProxy(params)).toBeNull();
      expect(created).toEqual([]);
      expect(queries).toEqual([]);
    }
    const disabledModel = resolverFor([codexProxy()], { modelEnabled: false });
    expect(await disabledModel.resolver.resolveChildProxy(childOfClaudeRoot)).toBeNull();
    const collaborator = resolverFor([codexProxy()], { authorId: COLLABORATOR_ID });
    expect(await collaborator.resolver.resolveChildProxy(childOfClaudeRoot)).toBeNull();
    expect([...disabledModel.created, ...collaborator.created]).toEqual([]);
  });
});

// A redelivered turn reuses the selection its first attempt persisted. Only an
// account that is still ready on the same auth epoch, and lacks only this
// placement's acknowledgement, becomes the terms card; any other change to the
// account stays `selection_stale` under the lock, which the terms cannot fix.
describe("reusedSelectionNeedsRiskAck", () => {
  const v1 = account({ risk_ack_version: 1 });
  const reused = { auth_source: "user_subscription", account_id_snapshot: v1.id, auth_epoch_snapshot: v1.auth_epoch };
  test.each([
    ["a ready v1 account reused on a runner", reused, [v1], 2, true],
    ["the same account reused on Vercel", reused, [v1], 1, false],
    ["a Studio row", { ...reused, auth_source: "studio", account_id_snapshot: null }, [v1], 2, false],
    ["an account that is gone", reused, [], 2, false],
    ["a disabled account", reused, [account({ risk_ack_version: 1, status: "disabled" })], 2, false],
    ["an account needing attention", reused, [account({ risk_ack_version: 1, status: "attention" })], 2, false],
    [
      "an account reconnected on a new epoch",
      reused,
      [account({ risk_ack_version: 1, auth_epoch: "99999999-9999-4999-8999-999999999999" })],
      2,
      false,
    ],
    ["an account acknowledged at v2", reused, [account({ risk_ack_version: 2 })], 2, false],
  ] as const)("%s", (_name, selection, accounts, required, expected) => {
    expect(reusedSelectionNeedsRiskAck(selection, accounts, required)).toBe(expected);
  });
});
