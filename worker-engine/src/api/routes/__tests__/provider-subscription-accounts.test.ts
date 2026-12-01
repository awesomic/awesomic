import { describe, expect, test } from "bun:test";
import type { CustomProxyProbeResult } from "@/integrations/custom-proxy-probe.ts";
import type { AuthContext } from "../../middleware/auth.ts";
import { withErrorHandler } from "../../middleware/error-handler.ts";
import { createProviderSubscriptionAccountHandlers } from "../provider-subscription-accounts.ts";

type StoredCodexRoute = NonNullable<
  Awaited<ReturnType<Parameters<typeof createProviderSubscriptionAccountHandlers>[0]["loadCodexRoute"]>>
>;

const USER_ID = "00000000-0000-4000-8000-000000000001";
const ACCOUNT_ID = "00000000-0000-4000-8000-000000000002";
const FLOW_ID = "00000000-0000-4000-8000-000000000003";
const SESSION_ID = "00000000-0000-4000-8000-000000000005";
const MESSAGE_ID = "00000000-0000-4000-8000-000000000006";
const ctx = { userId: USER_ID } as AuthContext;
const masked = {
  id: ACCOUNT_ID,
  provider: "claude" as const,
  label: "Work",
  status: "ready" as const,
  position: 0,
  auth_epoch: "00000000-0000-4000-8000-000000000004",
  credential_version: "1",
  risk_ack_version: 1,
  last_error_code: null,
  connection_kind: "subscription" as const,
  proxy_base_url: null,
  created_at: "2026-07-26T00:00:00Z",
  updated_at: "2026-07-26T00:00:00Z",
  last_used_at: null,
  revoked_at: null,
};

function request(path: string, method = "GET", body?: unknown) {
  return new Request(`http://localhost${path}`, {
    method,
    headers:
      body === undefined
        ? undefined
        : { "content-type": "application/json", "Idempotency-Key": `test-${method}-${path}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function fixtures(overrides: Record<string, unknown> = {}) {
  const store = {
    listAccounts: async () => [masked],
    getOwnedAccount: async () => ({ ...masked, user_id: USER_ID }),
    createAccount: async () => masked,
    updateAccount: async () => masked,
    moveAccount: async () => [masked],
    revokeAccount: async () => ({ ...masked, status: "revoked" as const }),
    acknowledgeRisk: async () => masked,
    reconnectAccount: async () => masked,
    createOrLoadSelection: async () => {
      throw new Error("not used");
    },
  };
  const flows = {
    getActive: async () => null,
    claimStarting: async () => true,
    start: async () => ({
      flow_id: FLOW_ID,
      provider: "codex" as const,
      status: "pending" as const,
      verification_url: "https://auth.openai.com/device",
      user_code: "AAAA-BBBB",
      expires_at: Date.now() + 60_000,
      poll_interval_ms: 2_000,
      error_code: null,
    }),
    get: async () => null,
    cancel: async () => null,
    complete: async () => null,
    fail: async () => null,
    releaseClaim: async () => undefined,
    retainCleanupBlock: async () => true,
  };
  return createProviderSubscriptionAccountHandlers({
    isCustomProxyEnabled:
      (overrides.isCustomProxyEnabled as ((userId: string) => Promise<boolean>) | undefined) ?? (async () => true),
    pool: (overrides.pool as never) ?? ({ query: async () => ({ rows: [] }) } as never),
    store: Object.assign(store, overrides.store),
    deviceFlows: Object.assign(flows, overrides.deviceFlows),
    flags:
      (overrides.flags as
        | (() => { accountsEnabled: boolean; claudeEnabled: boolean; codexEnabled: boolean })
        | undefined) ?? (() => ({ accountsEnabled: true, claudeEnabled: true, codexEnabled: true })),
    encryptCredentials: () => "ciphertext-only",
    validateClaudeCredentials:
      (overrides.validateClaudeCredentials as ((input: unknown) => Promise<boolean>) | undefined) ?? (async () => true),
    probeCustomProxy:
      (overrides.probeCustomProxy as
        | ((input: { baseUrl: string; hostname: string; token: string }) => Promise<CustomProxyProbeResult>)
        | undefined) ?? (async () => "ok"),
    isCodexDeviceFlowActive: overrides.isCodexDeviceFlowActive as ((flowId: string) => boolean) | undefined,
    matchesCodexDeviceFlowIntent:
      (overrides.matchesCodexDeviceFlowIntent as
        | ((
            flowId: string,
            intent: { label: string | null; riskAckVersion: number; reconnectAccountId: string | null },
          ) => boolean)
        | undefined) ?? (() => true),
    cancelCodexDeviceFlow: overrides.cancelCodexDeviceFlow as ((flowId: string) => Promise<void>) | undefined,
    interruptProviderAccount: overrides.interruptProviderAccount as
      | ((accountId: string) => Promise<number>)
      | undefined,
    startCodexDeviceFlow:
      (overrides.startCodexDeviceFlow as
        | ((input: { flowId: string }) => Promise<{
            flowId: string;
            verificationUrl: string;
            userCode: string;
            expiresInSeconds: number;
          }>)
        | undefined) ??
      (async (input) => ({
        flowId: input.flowId,
        verificationUrl: "https://auth.openai.com/device",
        userCode: "AAAA-BBBB",
        expiresInSeconds: 60,
      })),
    loadAgentModelToggles:
      (overrides.loadAgentModelToggles as
        | (() => Promise<{ providers: Record<string, never>; models: Record<string, never> }>)
        | undefined) ?? (async () => ({ providers: {}, models: {} })),
    loadTeamModelAllowlist:
      (overrides.loadTeamModelAllowlist as ((userId: string) => Promise<readonly string[] | null>) | undefined) ??
      (async () => null),
    loadCodexRoute:
      (overrides.loadCodexRoute as (() => Promise<StoredCodexRoute | null>) | undefined) ?? (async () => "standard"),
    loadUsage: overrides.loadUsage as never,
    loadRemainingUsage: overrides.loadRemainingUsage as never,
    invalidateRemainingUsage: overrides.invalidateRemainingUsage as never,
  });
}

describe("provider subscription account routes", () => {
  test("master flag is inert by default", async () => {
    const handlers = createProviderSubscriptionAccountHandlers({
      isCustomProxyEnabled: async () => true,
      store: {},
      deviceFlows: {},
      flags: () => ({ accountsEnabled: false, claudeEnabled: false, codexEnabled: false }),
      encryptCredentials: () => "",
      loadAgentModelToggles: async () => ({ providers: {}, models: {} }),
      loadTeamModelAllowlist: async () => null,
    } as never);
    const response = await handlers.list(request("/provider-subscription-accounts"), ctx);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      code: "feature_disabled",
      message: "Personal subscription accounts are not available.",
    });
  });

  test("usage is feature-gated and receives only the authenticated owner identity", async () => {
    const ownerIds: string[] = [];
    const handlers = fixtures({
      loadUsage: async (ownerId: string) => {
        ownerIds.push(ownerId);
        return { as_of: "2026-08-03T12:00:00.000Z", accounts: [] };
      },
    });
    const response = await handlers.usage(request("/provider-subscription-accounts/usage"), ctx);

    expect(response.status).toBe(200);
    expect(ownerIds).toEqual([USER_ID]);
    expect(await response.json()).toEqual({ as_of: "2026-08-03T12:00:00.000Z", accounts: [] });

    const disabled = fixtures({
      flags: () => ({ accountsEnabled: false, claudeEnabled: true, codexEnabled: true }),
      loadUsage: async () => {
        throw new Error("must not query while disabled");
      },
    });
    expect((await disabled.usage(request("/provider-subscription-accounts/usage"), ctx)).status).toBe(404);
  });

  test("remaining usage is UUID constrained and receives only owner plus account identity", async () => {
    const calls: Array<[string, string]> = [];
    const handlers = fixtures({
      loadRemainingUsage: async (ownerId: string, requestedAccountId: string) => {
        calls.push([ownerId, requestedAccountId]);
        return {
          account_id: requestedAccountId,
          provider: "codex",
          availability: "available",
          primary: { used_percent: 23, window_duration_mins: 300, resets_at: 1_800_000_000 },
          secondary: null,
        };
      },
    });
    const response = await handlers.remainingUsage(
      request(`/provider-subscription-accounts/${ACCOUNT_ID}/remaining-usage`),
      ctx,
      ACCOUNT_ID,
    );
    expect(response.status).toBe(200);
    expect(calls).toEqual([[USER_ID, ACCOUNT_ID]]);
    expect(await response.json()).toMatchObject({ account_id: ACCOUNT_ID, availability: "available" });
    await expect(
      handlers.remainingUsage(request("/provider-subscription-accounts/not-a-uuid/remaining-usage"), ctx, "not-a-uuid"),
    ).rejects.toThrow();
  });

  test("disconnect invalidates only the revoked account's previous auth epoch", async () => {
    const invalidations: Array<[string, string, string]> = [];
    const handlers = fixtures({
      invalidateRemainingUsage: async (userId: string, requestedAccountId: string, authEpoch: string) => {
        invalidations.push([userId, requestedAccountId, authEpoch]);
      },
    });
    await handlers.disconnect(request(`/provider-subscription-accounts/${ACCOUNT_ID}`, "DELETE"), ctx, ACCOUNT_ID);
    expect(invalidations).toEqual([[USER_ID, ACCOUNT_ID, masked.auth_epoch]]);
  });

  test("provider kill switch uses the provider-disabled contract", async () => {
    const handlers = createProviderSubscriptionAccountHandlers({
      isCustomProxyEnabled: async () => true,
      store: {},
      deviceFlows: {},
      flags: () => ({ accountsEnabled: true, claudeEnabled: false, codexEnabled: false }),
      encryptCredentials: () => "",
      loadAgentModelToggles: async () => ({ providers: {}, models: {} }),
      loadTeamModelAllowlist: async () => null,
    } as never);
    const response = await handlers.create(
      request("/provider-subscription-accounts", "POST", {
        provider: "claude",
        risk_ack_version: 1,
        setup_token: "never-read",
      }),
      ctx,
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: "provider_disabled" });
  });

  test("rejects unknown request fields before storage or provider work", async () => {
    const handlers = fixtures();
    await expect(
      handlers.create(
        request("/provider-subscription-accounts", "POST", {
          provider: "claude",
          setup_token: "synthetic-token-not-returned",
          risk_ack_version: 1,
          secret_preview: true,
        }),
        ctx,
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR", statusCode: 400 });
  });

  test("list and every mutation response remain masked", async () => {
    const handlers = fixtures();
    const calls = [
      handlers.list(request("/provider-subscription-accounts"), ctx),
      handlers.create(
        request("/provider-subscription-accounts", "POST", {
          provider: "claude",
          label: "Work",
          setup_token: "synthetic-token-not-returned",
          risk_ack_version: 1,
        }),
        ctx,
      ),
      handlers.patch(
        request(`/provider-subscription-accounts/${ACCOUNT_ID}`, "PATCH", { label: "Work" }),
        ctx,
        ACCOUNT_ID,
      ),
      handlers.move(
        request(`/provider-subscription-accounts/${ACCOUNT_ID}/move`, "POST", { direction: "up" }),
        ctx,
        ACCOUNT_ID,
      ),
      handlers.acknowledgeRisk(
        request(`/provider-subscription-accounts/${ACCOUNT_ID}/acknowledge-risk`, "POST", {
          risk_ack_version: 1,
        }),
        ctx,
        ACCOUNT_ID,
      ),
      handlers.disconnect(request(`/provider-subscription-accounts/${ACCOUNT_ID}`, "DELETE"), ctx, ACCOUNT_ID),
    ];
    const responses = await Promise.all(calls);
    for (const response of responses) {
      const text = await response.text();
      expect(response.status).toBe(200);
      expect(text).not.toContain("synthetic-token-not-returned");
      expect(text).not.toContain("ciphertext-only");
    }
  });

  test("disconnect blocks future materialization before cancelling and waiting for active turns", async () => {
    const order: string[] = [];
    const handlers = fixtures({
      store: {
        revokeAccount: async () => {
          order.push("revoke");
          return { ...masked, status: "revoked" as const };
        },
      },
      interruptProviderAccount: async () => {
        order.push("interrupt-and-settle");
        return 1;
      },
    });
    const response = await handlers.disconnect(
      request(`/provider-subscription-accounts/${ACCOUNT_ID}`, "DELETE"),
      ctx,
      ACCOUNT_ID,
    );
    expect(response.status).toBe(200);
    expect(order).toEqual(["revoke", "interrupt-and-settle"]);
  });

  test("Claude connect and reconnect retries replay before provider validation", async () => {
    const creates: unknown[] = [];
    const reconnects: unknown[] = [];
    let validations = 0;
    let connected: (typeof masked & { user_id: string }) | null = null;
    let reconnectAccount = { ...masked, user_id: USER_ID };
    const handlers = fixtures({
      validateClaudeCredentials: async () => {
        validations += 1;
        return true;
      },
      store: {
        getOwnedAccount: async (_userId: string, accountId: string) => {
          if (connected?.id === accountId) return connected;
          return accountId === ACCOUNT_ID ? reconnectAccount : null;
        },
        createAccount: async (input: typeof masked & { accountId: string; authEpoch: string }) => {
          creates.push(input);
          connected = {
            ...masked,
            id: input.accountId,
            auth_epoch: input.authEpoch,
            user_id: USER_ID,
          };
          return connected;
        },
        reconnectAccount: async (input: { authEpoch: string }) => {
          reconnects.push(input);
          reconnectAccount = { ...reconnectAccount, auth_epoch: input.authEpoch };
          return reconnectAccount;
        },
      },
    });
    const connectBody = {
      provider: "claude",
      setup_token: "synthetic-token-not-returned",
      risk_ack_version: 1,
    };
    await handlers.create(request("/provider-subscription-accounts", "POST", connectBody), ctx);
    await handlers.create(request("/provider-subscription-accounts", "POST", connectBody), ctx);
    const reconnectBody = {
      setup_token: "synthetic-token-not-returned",
      risk_ack_version: 1,
    };
    await handlers.reconnect(
      request(`/provider-subscription-accounts/${ACCOUNT_ID}/reconnect`, "POST", reconnectBody),
      ctx,
      ACCOUNT_ID,
    );
    await handlers.reconnect(
      request(`/provider-subscription-accounts/${ACCOUNT_ID}/reconnect`, "POST", reconnectBody),
      ctx,
      ACCOUNT_ID,
    );
    expect(creates).toHaveLength(1);
    expect(reconnects).toHaveLength(1);
    expect(validations).toBe(2);
  });

  test("Claude connect and reconnect replay responses remain masked", async () => {
    const replay = {
      ...masked,
      user_id: USER_ID,
      encrypted_credentials: "ciphertext-must-not-leave-store",
    };
    const handlers = fixtures({
      store: {
        getOwnedAccount: async () => replay,
      },
    });
    const connected = await handlers.create(
      request("/provider-subscription-accounts", "POST", {
        provider: "claude",
        setup_token: "synthetic-token-not-returned",
        risk_ack_version: 1,
      }),
      ctx,
    );
    const reconnected = await handlers.reconnect(
      request(`/provider-subscription-accounts/${ACCOUNT_ID}/reconnect`, "POST", {
        setup_token: "synthetic-token-not-returned",
        risk_ack_version: 1,
      }),
      ctx,
      ACCOUNT_ID,
    );
    for (const response of [connected, reconnected]) {
      const body = JSON.stringify(await response.json());
      expect(body).not.toContain("user_id");
      expect(body).not.toContain("encrypted_credentials");
      expect(body).not.toContain("ciphertext-must-not-leave-store");
    }
  });

  test("reconnect asks for risk disclosure only when the stored version is stale", async () => {
    let validations = 0;
    const currentHandlers = fixtures({
      validateClaudeCredentials: async () => {
        validations += 1;
        return true;
      },
    });
    const current = await currentHandlers.reconnect(
      request(`/provider-subscription-accounts/${ACCOUNT_ID}/reconnect`, "POST", {
        setup_token: "synthetic-token-not-returned",
      }),
      ctx,
      ACCOUNT_ID,
    );
    expect(current.status).toBe(200);
    expect(validations).toBe(1);

    const staleHandlers = fixtures({
      store: {
        getOwnedAccount: async () => ({ ...masked, user_id: USER_ID, risk_ack_version: 0 }),
      },
      validateClaudeCredentials: async () => {
        throw new Error("must not validate before disclosure");
      },
    });
    const stale = await staleHandlers.reconnect(
      request(`/provider-subscription-accounts/${ACCOUNT_ID}/reconnect`, "POST", {
        setup_token: "synthetic-token-not-returned",
      }),
      ctx,
      ACCOUNT_ID,
    );
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "risk_ack_required" });
  });

  test("Claude validation failure never persists a ready account", async () => {
    let persisted = false;
    const handlers = fixtures({
      validateClaudeCredentials: async () => false,
      store: {
        createAccount: async () => {
          persisted = true;
          return masked;
        },
      },
    });
    const response = await handlers.create(
      request("/provider-subscription-accounts", "POST", {
        provider: "claude",
        setup_token: "synthetic-token-not-returned",
        risk_ack_version: 1,
      }),
      ctx,
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "connect_validation_failed" });
    expect(persisted).toBeFalse();
  });

  test("cross-user account ids are indistinguishable from missing ids", async () => {
    const handlers = fixtures({
      store: {
        updateAccount: async () => null,
        revokeAccount: async () => null,
        moveAccount: async () => null,
        acknowledgeRisk: async () => null,
      },
    });
    await expect(
      handlers.patch(
        request(`/provider-subscription-accounts/${ACCOUNT_ID}`, "PATCH", { label: "Other" }),
        ctx,
        ACCOUNT_ID,
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404 });
    await expect(
      handlers.disconnect(request(`/provider-subscription-accounts/${ACCOUNT_ID}`, "DELETE"), ctx, ACCOUNT_ID),
    ).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404 });
    await expect(
      handlers.move(
        request(`/provider-subscription-accounts/${ACCOUNT_ID}/move`, "POST", { direction: "up" }),
        ctx,
        ACCOUNT_ID,
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404 });
    await expect(
      handlers.acknowledgeRisk(
        request(`/provider-subscription-accounts/${ACCOUNT_ID}/acknowledge-risk`, "POST", {
          risk_ack_version: 1,
        }),
        ctx,
        ACCOUNT_ID,
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404 });
    await expect(
      handlers.getDeviceFlow(request(`/provider-subscription-device-flows/${FLOW_ID}`), ctx, FLOW_ID),
    ).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404 });
  });

  test("a tab on any published bundle can acknowledge; it stores the version it acknowledged", async () => {
    const stored: number[] = [];
    const handlers = fixtures({
      store: {
        acknowledgeRisk: async (_userId: string, _accountId: string, version: number) => {
          stored.push(version);
          return { ...masked, risk_ack_version: version };
        },
      },
    });
    const ack = (version: number) =>
      handlers.acknowledgeRisk(
        request(`/provider-subscription-accounts/${ACCOUNT_ID}/acknowledge-risk`, "POST", {
          risk_ack_version: version,
        }),
        ctx,
        ACCOUNT_ID,
      );
    // A stale v1 tab is not refused and is not promoted to v2.
    expect((await ack(1)).status).toBe(200);
    expect((await ack(2)).status).toBe(200);
    expect(stored).toEqual([1, 2]);
    expect((await ack(3)).status).toBe(409);
    expect((await ack(0)).status).toBe(409);
  });

  test("connect and reconnect record the acknowledged version; a reconnect without one keeps the account's", async () => {
    const created: number[] = [];
    const reconnected: number[] = [];
    let existingVersion = 2;
    const handlers = fixtures({
      store: {
        getOwnedAccount: async () => ({ ...masked, user_id: USER_ID, risk_ack_version: existingVersion }),
        createAccount: async (input: { riskAckVersion: number }) => {
          created.push(input.riskAckVersion);
          return masked;
        },
        reconnectAccount: async (input: { riskAckVersion: number }) => {
          reconnected.push(input.riskAckVersion);
          return masked;
        },
      },
    });
    const connect = (riskAckVersion: number) =>
      handlers.create(
        new Request("http://localhost/provider-subscription-accounts", {
          method: "POST",
          headers: { "content-type": "application/json", "Idempotency-Key": `connect-${riskAckVersion}` },
          body: JSON.stringify({ provider: "claude", setup_token: "never-read", risk_ack_version: riskAckVersion }),
        }),
        ctx,
      );
    const reconnect = (key: string, body: Record<string, unknown>) =>
      handlers.reconnect(
        new Request(`http://localhost/provider-subscription-accounts/${ACCOUNT_ID}/reconnect`, {
          method: "POST",
          headers: { "content-type": "application/json", "Idempotency-Key": key },
          body: JSON.stringify({ setup_token: "never-read", ...body }),
        }),
        ctx,
        ACCOUNT_ID,
      );
    expect((await connect(1)).status).toBe(200);
    expect((await connect(2)).status).toBe(200);
    expect(created).toEqual([1, 2]);

    // A v1 tab reconnecting a v2 account sends nothing or 1; the v2 acknowledgement stays.
    expect((await reconnect("r1", {})).status).toBe(200);
    expect((await reconnect("r2", { risk_ack_version: 1 })).status).toBe(200);
    // A v1 account reconnected from a v1 tab stays v1; the current tab raises it to 2.
    existingVersion = 1;
    expect((await reconnect("r3", {})).status).toBe(200);
    expect((await reconnect("r4", { risk_ack_version: 2 })).status).toBe(200);
    expect(reconnected).toEqual([2, 2, 1, 2]);
  });

  test("attention status cannot be cleared without reconnect", async () => {
    const handlers = fixtures({
      store: {
        getOwnedAccount: async () => ({ ...masked, user_id: USER_ID, status: "attention" as const }),
      },
    });
    await expect(
      handlers.patch(
        request(`/provider-subscription-accounts/${ACCOUNT_ID}`, "PATCH", { status: "ready" }),
        ctx,
        ACCOUNT_ID,
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR", statusCode: 400 });
  });

  test("device start, poll, resume, and cancel expose only bounded non-secret state", async () => {
    const handlers = fixtures();
    const started = await handlers.startDeviceFlow(
      request("/provider-subscription-device-flows", "POST", { provider: "codex", risk_ack_version: 1 }),
      ctx,
    );
    const state = await started.json();
    expect(state.flow.flow_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(state)).not.toContain("stderr");
  });

  test("poll, resume, cancel, expiry, and regenerate keep device state owner-scoped", async () => {
    const pending = {
      flow_id: FLOW_ID,
      provider: "codex" as const,
      status: "pending" as const,
      verification_url: "https://auth.openai.com/device",
      user_code: "AAAA-BBBB",
      expires_at: Date.now() + 60_000,
      poll_interval_ms: 2_000,
      error_code: null,
    };
    let active: typeof pending | null = pending;
    let starts = 0;
    const handlers = fixtures({
      deviceFlows: {
        getActive: async () => active,
        get: async () => pending,
        cancel: async () => ({ ...pending, status: "cancelled" as const, user_code: "" }),
      },
      startCodexDeviceFlow: async (input: { flowId: string }) => {
        starts += 1;
        return {
          flowId: input.flowId,
          verificationUrl: "https://auth.openai.com/device",
          userCode: "CCCC-DDDD",
          expiresInSeconds: 60,
        };
      },
    });
    const resumed = await handlers.startDeviceFlow(
      request("/provider-subscription-device-flows", "POST", { provider: "codex", risk_ack_version: 1 }),
      ctx,
    );
    expect((await resumed.json()).resumed).toBeTrue();
    expect(starts).toBe(0);
    expect(
      (
        await (
          await handlers.getDeviceFlow(request(`/provider-subscription-device-flows/${FLOW_ID}`), ctx, FLOW_ID)
        ).json()
      ).flow.flow_id,
    ).toBe(FLOW_ID);
    expect(
      (
        await (
          await handlers.cancelDeviceFlow(
            request(`/provider-subscription-device-flows/${FLOW_ID}`, "DELETE"),
            ctx,
            FLOW_ID,
          )
        ).json()
      ).flow.status,
    ).toBe("cancelled");

    const expiredHandlers = fixtures({
      deviceFlows: {
        get: async () => ({ ...pending, status: "expired" as const, user_code: "" }),
      },
    });
    const expired = await expiredHandlers.getDeviceFlow(
      request(`/provider-subscription-device-flows/${FLOW_ID}`),
      ctx,
      FLOW_ID,
    );
    expect(expired.status).toBe(410);
    expect(await expired.json()).toMatchObject({ code: "device_flow_expired" });

    active = null;
    const regenerated = await handlers.startDeviceFlow(
      request("/provider-subscription-device-flows", "POST", { provider: "codex", risk_ack_version: 1 }),
      ctx,
    );
    expect((await regenerated.json()).resumed).toBeFalse();
    expect(starts).toBe(1);
  });

  test("mismatched new-connect and reconnect intents clean the old Codex flow before replacement", async () => {
    const pending = {
      flow_id: FLOW_ID,
      provider: "codex" as const,
      status: "pending" as const,
      verification_url: "https://auth.openai.com/device",
      user_code: "AAAA-BBBB",
      expires_at: Date.now() + 60_000,
      poll_interval_ms: 2_000,
      error_code: null,
    };
    for (const reconnectAccountId of [null, ACCOUNT_ID]) {
      const events: string[] = [];
      const handlers = fixtures({
        store: {
          getOwnedAccount: async () => ({
            ...masked,
            user_id: USER_ID,
            provider: "codex" as const,
          }),
        },
        deviceFlows: {
          getActive: async () => pending,
          cancel: async () => {
            events.push("redis-cancel");
            return { ...pending, status: "cancelled" as const, user_code: "" };
          },
        },
        matchesCodexDeviceFlowIntent: (_flowId: string, requested: { reconnectAccountId: string | null }) => {
          expect(requested.reconnectAccountId).toBe(reconnectAccountId);
          return false;
        },
        cancelCodexDeviceFlow: async () => {
          events.push("process-cleanup");
        },
        startCodexDeviceFlow: async (input: { flowId: string }) => {
          events.push("replacement-start");
          return {
            flowId: input.flowId,
            verificationUrl: "https://auth.openai.com/device",
            userCode: "CCCC-DDDD",
            expiresInSeconds: 60,
          };
        },
      });
      const response =
        reconnectAccountId === null
          ? await handlers.startDeviceFlow(
              request("/provider-subscription-device-flows", "POST", {
                provider: "codex",
                risk_ack_version: 1,
              }),
              ctx,
            )
          : await handlers.reconnect(
              request(`/provider-subscription-accounts/${ACCOUNT_ID}/reconnect`, "POST", {
                risk_ack_version: 1,
              }),
              ctx,
              ACCOUNT_ID,
            );
      expect(response.status).toBe(200);
      expect((await response.json()).resumed).toBeFalse();
      expect(events).toEqual(["process-cleanup", "redis-cancel", "replacement-start"]);
    }
  });

  test("cross-user device flow ids never reach process cancellation", async () => {
    let cancelledFlowId: string | null = null;
    const handlers = fixtures({
      deviceFlows: {
        get: async () => null,
      },
      cancelCodexDeviceFlow: async (flowId: string) => {
        cancelledFlowId = flowId;
      },
    });

    await expect(
      handlers.cancelDeviceFlow(request(`/provider-subscription-device-flows/${FLOW_ID}`, "DELETE"), ctx, FLOW_ID),
    ).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404 });
    expect(cancelledFlowId).toBeNull();
  });

  test("Codex reconnect validates the owner-scoped account before starting provider auth", async () => {
    let started = false;
    const handlers = fixtures({
      store: { getOwnedAccount: async () => null },
      startCodexDeviceFlow: async () => {
        started = true;
        throw new Error("must not start");
      },
    });
    await expect(
      handlers.startDeviceFlow(
        request("/provider-subscription-device-flows", "POST", {
          provider: "codex",
          account_id: ACCOUNT_ID,
          risk_ack_version: 1,
        }),
        ctx,
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404 });
    expect(started).toBeFalse();
  });

  test("the frozen reconnect endpoint starts owner-scoped Codex device auth", async () => {
    const reconnectAccountIds: Array<string | null> = [];
    const handlers = fixtures({
      store: {
        getOwnedAccount: async () => ({
          ...masked,
          user_id: USER_ID,
          provider: "codex" as const,
        }),
      },
      startCodexDeviceFlow: async (input: { flowId: string; reconnectAccountId: string | null }) => {
        reconnectAccountIds.push(input.reconnectAccountId);
        return {
          flowId: input.flowId,
          verificationUrl: "https://auth.openai.com/device",
          userCode: "AAAA-BBBB",
          expiresInSeconds: 60,
        };
      },
    });
    const response = await handlers.reconnect(
      request(`/provider-subscription-accounts/${ACCOUNT_ID}/reconnect`, "POST", {
        risk_ack_version: 1,
      }),
      ctx,
      ACCOUNT_ID,
    );
    expect(response.status).toBe(200);
    expect(reconnectAccountIds).toEqual([ACCOUNT_ID]);
  });

  test("a Redis-pending flow missing locally is treated as remotely owned and never releases its lease", async () => {
    const pending = {
      flow_id: FLOW_ID,
      provider: "codex" as const,
      status: "pending" as const,
      verification_url: "https://auth.openai.com/device",
      user_code: "AAAA-BBBB",
      expires_at: Date.now() + 60_000,
      poll_interval_ms: 2_000,
      error_code: null,
    };
    let failedFlowId = "";
    let claims = 0;
    const handlers = fixtures({
      isCodexDeviceFlowActive: () => false,
      deviceFlows: {
        getActive: async () => pending,
        get: async () => pending,
        claimStarting: async () => {
          claims += 1;
          return true;
        },
        fail: async (_userId: string, flowId: string) => {
          failedFlowId = flowId;
          return {
            ...pending,
            status: "error" as const,
            user_code: "",
            error_code: "device_flow_unavailable" as const,
          };
        },
      },
    });
    const polled = await handlers.getDeviceFlow(
      request(`/provider-subscription-device-flows/${FLOW_ID}`),
      ctx,
      FLOW_ID,
    );
    expect(polled.status).toBe(200);
    expect(await polled.json()).toMatchObject({ flow: { flow_id: FLOW_ID, status: "pending" } });
    const started = await handlers.startDeviceFlow(
      request("/provider-subscription-device-flows", "POST", {
        provider: "codex",
        risk_ack_version: 1,
      }),
      ctx,
    );
    expect(started.status).toBe(409);
    expect(await started.json()).toMatchObject({ code: "device_flow_unavailable" });
    expect(failedFlowId).toBe("");
    expect(claims).toBe(0);
  });

  test("cancel process failure reports device-flow unavailability without cleanup state", async () => {
    let failed = false;
    const handlers = fixtures({
      cancelCodexDeviceFlow: async () => {
        throw new Error("synthetic cancel failure");
      },
      deviceFlows: {
        get: async () => ({
          flow_id: FLOW_ID,
          provider: "codex" as const,
          status: "pending" as const,
          verification_url: "https://auth.openai.com/device",
          user_code: "AAAA-BBBB",
          expires_at: Date.now() + 60_000,
          poll_interval_ms: 2_000,
          error_code: null,
        }),
        fail: async () => {
          failed = true;
          return null;
        },
      },
    });
    const response = await handlers.cancelDeviceFlow(
      request(`/provider-subscription-device-flows/${FLOW_ID}`, "DELETE"),
      ctx,
      FLOW_ID,
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "device_flow_unavailable" });
    expect(failed).toBeFalse();
  });

  test("eligibility uses persisted toggles and stale risk acknowledgements are excluded", async () => {
    const handlers = fixtures({
      store: { listAccounts: async () => [{ ...masked, risk_ack_version: 0 }] },
      loadAgentModelToggles: async () => ({ providers: {}, models: {} }),
      loadTeamModelAllowlist: async () => null,
    });
    const response = await handlers.eligibility(request("/provider-subscription-eligibility"), ctx);
    expect(await response.json()).toEqual({
      providers: {
        claude: { connection_enabled: true, eligible: false, reason: "risk_ack_required", account_id: null },
        codex: { connection_enabled: true, eligible: false, reason: null, account_id: null },
      },
    });
  });

  test("eligibility names the account the next turn runs on after a provider limit", async () => {
    const limitedId = "51000000-0000-4000-8000-000000000005";
    const nextId = "52000000-0000-4000-8000-000000000005";
    const eligibleAccountFor = async (accounts: readonly object[]) => {
      const handlers = fixtures({
        store: { listAccounts: async () => accounts as never },
        loadAgentModelToggles: async () => ({ providers: {}, models: {} }),
        loadTeamModelAllowlist: async () => null,
      });
      const response = await handlers.eligibility(request("/provider-subscription-eligibility"), ctx);
      const body = (await response.json()) as { providers: { claude: { account_id: string | null } } };
      return body.providers.claude.account_id;
    };
    const limited = { ...masked, id: limitedId, position: 0, last_error_code: "provider_limit" };
    const next = { ...masked, id: nextId, position: 1, last_error_code: null };
    expect(await eligibleAccountFor([limited, next])).toBe(nextId);
    expect(await eligibleAccountFor([limited, { ...next, last_error_code: "provider_limit" }])).toBe(limitedId);
  });

  test("eligibility master flag stays inert without loading accounts or toggles", async () => {
    let accountLoads = 0;
    let toggleLoads = 0;
    const handlers = fixtures({
      flags: () => ({ accountsEnabled: false, claudeEnabled: true, codexEnabled: true }),
      store: {
        listAccounts: async () => {
          accountLoads += 1;
          return [masked];
        },
      },
      loadAgentModelToggles: async () => {
        toggleLoads += 1;
        return { providers: {}, models: {} };
      },
    });

    const response = await handlers.eligibility(request("/provider-subscription-eligibility"), ctx);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      code: "feature_disabled",
      message: "Personal subscription accounts are not available.",
    });
    expect(accountLoads).toBe(0);
    expect(toggleLoads).toBe(0);
  });

  test("eligibility keeps connection enabled when only the user provider toggle is off", async () => {
    const handlers = fixtures({
      loadAgentModelToggles: async () => ({ providers: { claude: false }, models: {} }),
    });

    const response = await handlers.eligibility(request("/provider-subscription-eligibility"), ctx);

    expect(await response.json()).toMatchObject({
      providers: {
        claude: {
          connection_enabled: true,
          eligible: false,
          reason: "provider_disabled",
        },
      },
    });
  });

  test("eligibility keeps connection enabled when the only account is disabled", async () => {
    const handlers = fixtures({
      store: {
        listAccounts: async () => [{ ...masked, status: "disabled" as const }],
      },
    });

    const response = await handlers.eligibility(request("/provider-subscription-eligibility"), ctx);

    expect(await response.json()).toMatchObject({
      providers: {
        claude: {
          connection_enabled: true,
          eligible: false,
          reason: "provider_disabled",
        },
      },
    });
  });

  test("eligibility disables connection only when the provider feature flag is off", async () => {
    const handlers = fixtures({
      flags: () => ({ accountsEnabled: true, claudeEnabled: false, codexEnabled: true }),
    });

    const response = await handlers.eligibility(request("/provider-subscription-eligibility"), ctx);

    expect(await response.json()).toMatchObject({
      providers: {
        claude: {
          connection_enabled: false,
          eligible: false,
          reason: "provider_disabled",
        },
        codex: {
          connection_enabled: true,
        },
      },
    });
  });

  test("eligibility applies the persisted selected-model toggle", async () => {
    const handlers = fixtures({
      loadAgentModelToggles: async () => ({ providers: {}, models: { "claude-sonnet-5": false } }),
    });
    const response = await handlers.eligibility(
      request("/provider-subscription-eligibility?model=claude-sonnet-5"),
      ctx,
    );
    expect(await response.json()).toMatchObject({
      providers: {
        claude: { connection_enabled: true, eligible: false, reason: "provider_disabled", account_id: null },
      },
    });
  });

  test("eligibility reports attention and account-disabled fallback reasons", async () => {
    const attentionHandlers = fixtures({
      store: {
        listAccounts: async () => [{ ...masked, status: "attention" as const, last_error_code: "auth_expired" }],
      },
    });
    expect(
      await (await attentionHandlers.eligibility(request("/provider-subscription-eligibility"), ctx)).json(),
    ).toMatchObject({
      providers: {
        claude: { eligible: false, reason: "auth_expired", account_id: null },
      },
    });

    const disabledHandlers = fixtures({
      store: {
        listAccounts: async () => [{ ...masked, status: "disabled" as const }],
      },
    });
    expect(
      await (await disabledHandlers.eligibility(request("/provider-subscription-eligibility"), ctx)).json(),
    ).toMatchObject({
      providers: {
        claude: { eligible: false, reason: "provider_disabled", account_id: null },
      },
    });
  });

  test("historical provenance returns only the frozen owner-safe snapshot after disconnect", async () => {
    const handlers = fixtures({
      flags: () => ({ accountsEnabled: false, claudeEnabled: false, codexEnabled: false }),
      pool: {
        query: async (_sql: string, params: unknown[]) => {
          expect(params).toEqual([SESSION_ID, MESSAGE_ID, USER_ID]);
          return {
            rows: [
              {
                auth_source: "user_subscription",
                provider: "claude",
                funding_source: "personal_subscription",
                account_label_snapshot: "Former work account",
                selection_reason: null,
              },
            ],
          };
        },
      },
    });
    const response = await handlers.getProvenance(
      request(`/provider-subscription-provenance/${SESSION_ID}/${MESSAGE_ID}`),
      ctx,
      SESSION_ID,
      MESSAGE_ID,
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      provenance: {
        auth_source: "user_subscription",
        provider: "claude",
        funding_source: "personal_subscription",
        account_label: "Former work account",
        fallback_reason: null,
      },
    });
    expect(JSON.stringify(body)).not.toContain(ACCOUNT_ID);
    expect(JSON.stringify(body)).not.toContain(USER_ID);
  });

  test("historical provenance is 404 for collaborators and mismatched cross-project pairs", async () => {
    const collaborator = { userId: "00000000-0000-4000-8000-000000000007" } as AuthContext;
    const seen: unknown[][] = [];
    const handlers = fixtures({
      pool: {
        query: async (_sql: string, params: unknown[]) => {
          seen.push(params);
          return { rows: [] };
        },
      },
    });
    const wrapped = withErrorHandler((req: Request) =>
      handlers.getProvenance(req, collaborator, SESSION_ID, MESSAGE_ID),
    );
    const response = await wrapped(request(`/provider-subscription-provenance/${SESSION_ID}/${MESSAGE_ID}`));
    expect(response.status).toBe(404);
    expect(seen).toEqual([[SESSION_ID, MESSAGE_ID, collaborator.userId]]);

    const otherMessageId = "00000000-0000-4000-8000-000000000008";
    const mismatch = await withErrorHandler((req: Request) =>
      handlers.getProvenance(req, ctx, SESSION_ID, otherMessageId),
    )(request(`/provider-subscription-provenance/${SESSION_ID}/${otherMessageId}`));
    expect(mismatch.status).toBe(404);
    expect(seen[1]).toEqual([SESSION_ID, otherMessageId, USER_ID]);
  });

  test("Studio provenance exposes the immutable owner-only selection reason", async () => {
    const handlers = fixtures({
      pool: {
        query: async () => ({
          rows: [
            {
              auth_source: "studio",
              provider: "codex",
              funding_source: "studio",
              account_label_snapshot: null,
              selection_reason: "auth_expired",
            },
          ],
        }),
      },
      store: {
        listAccounts: async () => [
          {
            ...masked,
            provider: "codex" as const,
            status: "attention" as const,
            last_error_code: "auth_expired",
          },
        ],
      },
    });
    const response = await handlers.getProvenance(
      request(`/provider-subscription-provenance/${SESSION_ID}/${MESSAGE_ID}`),
      ctx,
      SESSION_ID,
      MESSAGE_ID,
    );
    expect(await response.json()).toEqual({
      provenance: {
        auth_source: "studio",
        provider: "codex",
        funding_source: "studio",
        account_label: null,
        fallback_reason: "auth_expired",
      },
    });
  });

  test("explicit Studio fallback remains explicit while a ready personal account exists", async () => {
    const handlers = fixtures({
      pool: {
        query: async () => ({
          rows: [
            {
              auth_source: "studio",
              provider: "claude",
              funding_source: "studio",
              account_label_snapshot: null,
              selection_reason: "explicit_studio_retry",
            },
          ],
        }),
      },
    });
    const response = await handlers.getProvenance(
      request(`/provider-subscription-provenance/${SESSION_ID}/${MESSAGE_ID}`),
      ctx,
      SESSION_ID,
      MESSAGE_ID,
    );
    expect(await response.json()).toMatchObject({
      provenance: { auth_source: "studio", provider: "claude", fallback_reason: "explicit_studio_retry" },
    });
  });
});

describe("custom proxy connections", () => {
  const PROXY_TOKEN = "proxy-secret-token-never-returned";
  const PROXY_ACCOUNT_ID = "00000000-0000-4000-8000-000000000007";
  const proxyMasked = {
    ...masked,
    id: PROXY_ACCOUNT_ID,
    provider: "codex" as const,
    connection_kind: "custom_proxy" as const,
    proxy_base_url: "https://proxy.example.com/gateway",
  };
  const proxyBody = {
    provider: "codex",
    label: "Home proxy",
    base_url: "https://Proxy.Example.com/gateway/",
    token: PROXY_TOKEN,
    risk_ack_version: 1,
  };

  function proxyRequest(body: unknown, key: string | null = "proxy-key-1") {
    return new Request("http://localhost/provider-subscription-custom-proxies", {
      method: "POST",
      headers: { "content-type": "application/json", ...(key === null ? {} : { "Idempotency-Key": key }) },
      body: JSON.stringify(body),
    });
  }

  test("connects a probed public proxy and returns the masked account without the token", async () => {
    const creates: Record<string, unknown>[] = [];
    const probes: unknown[] = [];
    const handlers = fixtures({
      store: {
        getOwnedAccount: async () => null,
        createAccount: async (input: Record<string, unknown>) => {
          creates.push(input);
          return proxyMasked;
        },
      },
      probeCustomProxy: async (input: unknown) => {
        probes.push(input);
        return "ok";
      },
    });
    const response = await handlers.createCustomProxy(proxyRequest(proxyBody), ctx);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(PROXY_TOKEN);
    expect(JSON.parse(text)).toEqual({ account: proxyMasked });
    expect(JSON.parse(text).account).toMatchObject({
      connection_kind: "custom_proxy",
      proxy_base_url: "https://proxy.example.com/gateway",
    });
    expect(probes).toEqual([
      { baseUrl: "https://proxy.example.com/gateway", hostname: "proxy.example.com", token: PROXY_TOKEN },
    ]);
    expect(creates).toHaveLength(1);
    expect(creates[0]).toMatchObject({
      provider: "codex",
      label: "Home proxy",
      connectionKind: "custom_proxy",
      proxyBaseUrl: "https://proxy.example.com/gateway",
      encryptedCredentials: "ciphertext-only",
      riskAckVersion: 1,
    });
    expect(JSON.stringify(creates[0])).not.toContain(PROXY_TOKEN);
  });

  test("encrypts the custom_proxy bundle under the standard binding", async () => {
    const encrypted: { binding: Record<string, unknown>; credentials: unknown }[] = [];
    const store = {
      getOwnedAccount: async () => null,
      createAccount: async () => proxyMasked,
    };
    const handlers = createProviderSubscriptionAccountHandlers({
      isCustomProxyEnabled: async () => true,
      store: store as never,
      deviceFlows: {} as never,
      flags: () => ({ accountsEnabled: true, claudeEnabled: true, codexEnabled: true }),
      encryptCredentials: (binding, credentials) => {
        encrypted.push({ binding: binding as never, credentials });
        return "ciphertext-only";
      },
      validateClaudeCredentials: async () => true,
      probeCustomProxy: async () => "ok",
      loadAgentModelToggles: async () => ({ providers: {}, models: {} }),
      loadTeamModelAllowlist: async () => null,
      loadCodexRoute: async () => "standard",
    });
    const response = await handlers.createCustomProxy(proxyRequest(proxyBody), ctx);
    expect(response.status).toBe(200);
    expect(encrypted).toHaveLength(1);
    expect(encrypted[0]?.credentials).toEqual({
      bundle_version: 1,
      provider: "codex",
      kind: "custom_proxy",
      token: PROXY_TOKEN,
    });
    expect(encrypted[0]?.binding).toMatchObject({ userId: USER_ID, provider: "codex", envelopeVersion: 1 });
    expect(encrypted[0]?.binding.accountId).toMatch(/^[0-9a-f-]{36}$/);
    expect(encrypted[0]?.binding.authEpoch).toMatch(/^[0-9a-f-]{36}$/);
  });

  test.each([
    "http://public.example",
    "https://192.168.1.20:8080/",
    "https://localhost:4000",
    "https://[::1]:4000",
  ])("%s is proxy_url_invalid before the probe or storage", async (baseUrl) => {
    let probed = false;
    let created = false;
    const handlers = fixtures({
      store: {
        getOwnedAccount: async () => null,
        createAccount: async () => {
          created = true;
          return proxyMasked;
        },
      },
      probeCustomProxy: async () => {
        probed = true;
        return "ok";
      },
    });
    const response = await handlers.createCustomProxy(proxyRequest({ ...proxyBody, base_url: baseUrl }), ctx);
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(JSON.parse(text).code).toBe("proxy_url_invalid");
    expect(text).not.toContain(PROXY_TOKEN);
    expect(probed).toBeFalse();
    expect(created).toBeFalse();
  });

  test("every non-ok probe result is proxy_validation_failed and nothing is stored", async () => {
    for (const outcome of ["rejected", "unreachable", "reserved_address"] as const) {
      let created = false;
      const handlers = fixtures({
        store: {
          getOwnedAccount: async () => null,
          createAccount: async () => {
            created = true;
            return proxyMasked;
          },
        },
        probeCustomProxy: async () => outcome,
      });
      const response = await handlers.createCustomProxy(proxyRequest(proxyBody), ctx);
      expect(response.status).toBe(400);
      const text = await response.text();
      expect(JSON.parse(text).code).toBe("proxy_validation_failed");
      expect(text).not.toContain(PROXY_TOKEN);
      expect(created).toBeFalse();
    }
  });

  test("idempotent replay returns the existing account without re-probing or re-storing", async () => {
    const creates: Record<string, unknown>[] = [];
    let probes = 0;
    let connected: (typeof proxyMasked & { user_id: string }) | null = null;
    const handlers = fixtures({
      store: {
        getOwnedAccount: async (_userId: string, accountId: string) => (connected?.id === accountId ? connected : null),
        createAccount: async (input: { accountId: string; authEpoch: string }) => {
          creates.push(input);
          connected = { ...proxyMasked, id: input.accountId, auth_epoch: input.authEpoch, user_id: USER_ID };
          const { user_id: _ownerId, ...created } = connected;
          return created;
        },
      },
      probeCustomProxy: async () => {
        probes += 1;
        return "ok";
      },
    });
    const first = await handlers.createCustomProxy(proxyRequest(proxyBody, "same-key"), ctx);
    const second = await handlers.createCustomProxy(proxyRequest(proxyBody, "same-key"), ctx);
    const firstBody = await first.json();
    const secondBody = await second.json();
    expect(second.status).toBe(200);
    expect(secondBody).toEqual(firstBody);
    expect(JSON.stringify(secondBody)).not.toContain(PROXY_TOKEN);
    expect(secondBody.account).not.toHaveProperty("user_id");
    expect(creates).toHaveLength(1);
    expect(probes).toBe(1);
  });

  test("rejects unknown fields, a non-string base_url, a malformed token, and a missing Idempotency-Key", async () => {
    const handlers = fixtures({ store: { getOwnedAccount: async () => null } });
    const cases: [unknown, string | null][] = [
      [{ ...proxyBody, setup_token: "x" }, "k"],
      [{ ...proxyBody, base_url: 42 }, "k"],
      [{ ...proxyBody, token: "has space" }, "k"],
      [{ ...proxyBody, token: "" }, "k"],
      [proxyBody, null],
    ];
    for (const [body, key] of cases) {
      let caught: unknown;
      try {
        await handlers.createCustomProxy(proxyRequest(body, key), ctx);
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ code: "VALIDATION_ERROR", statusCode: 400 });
      expect(JSON.stringify(caught, Object.getOwnPropertyNames(caught as object))).not.toContain(PROXY_TOKEN);
      expect(String((caught as Error).message)).not.toContain(PROXY_TOKEN);
    }
  });

  test("feature and provider kill switches apply to proxy connections", async () => {
    const off = fixtures({ flags: () => ({ accountsEnabled: false, claudeEnabled: true, codexEnabled: true }) });
    expect((await off.createCustomProxy(proxyRequest(proxyBody), ctx)).status).toBe(404);
    const codexOff = fixtures({ flags: () => ({ accountsEnabled: true, claudeEnabled: true, codexEnabled: false }) });
    const response = await codexOff.createCustomProxy(proxyRequest(proxyBody), ctx);
    expect(response.status).toBe(404);
    expect((await response.json()).code).toBe("provider_disabled");
  });

  test("refuses a new proxy before probing when no team of the user has custom proxy on", async () => {
    const checked: string[] = [];
    let probed = false;
    let created = false;
    const handlers = fixtures({
      isCustomProxyEnabled: async (userId: string) => {
        checked.push(userId);
        return false;
      },
      store: {
        getOwnedAccount: async () => null,
        createAccount: async () => {
          created = true;
          return proxyMasked;
        },
      },
      probeCustomProxy: async () => {
        probed = true;
        return "ok";
      },
    });
    const response = await withErrorHandler((req: Request) => handlers.createCustomProxy(req, ctx))(
      proxyRequest(proxyBody),
    );
    expect(response.status).toBe(403);
    expect(checked).toEqual([USER_ID]);
    expect(probed).toBeFalse();
    expect(created).toBeFalse();
  });

  test("eligibility skips proxy connections while the team custom proxy flag is off", async () => {
    const proxyAccount = { ...proxyMasked, provider: "codex" as const };
    const codexSubscription = { ...masked, id: FLOW_ID, provider: "codex" as const, position: 1 };
    const off = fixtures({
      isCustomProxyEnabled: async () => false,
      store: { listAccounts: async () => [proxyAccount, codexSubscription] },
    });
    const on = fixtures({
      isCustomProxyEnabled: async () => true,
      store: { listAccounts: async () => [proxyAccount, codexSubscription] },
    });
    const offBody = await (await off.eligibility(request("/provider-subscription-eligibility"), ctx)).json();
    const onBody = await (await on.eligibility(request("/provider-subscription-eligibility"), ctx)).json();
    expect(offBody.providers.codex).toMatchObject({ eligible: true, account_id: FLOW_ID });
    expect(onBody.providers.codex).toMatchObject({ eligible: true, account_id: proxyAccount.id });
  });

  test("reconnect and device-flow reconnect refuse proxy accounts before any provider work", async () => {
    let encrypted = false;
    let started = false;
    const claudeProxy = { ...proxyMasked, provider: "claude" as const, user_id: USER_ID };
    const codexProxy = { ...proxyMasked, user_id: USER_ID };
    let current: typeof claudeProxy | typeof codexProxy = claudeProxy;
    const handlers = createProviderSubscriptionAccountHandlers({
      isCustomProxyEnabled: async () => true,
      store: { getOwnedAccount: async () => current } as never,
      deviceFlows: { getActive: async () => null } as never,
      flags: () => ({ accountsEnabled: true, claudeEnabled: true, codexEnabled: true }),
      encryptCredentials: () => {
        encrypted = true;
        return "ciphertext-only";
      },
      validateClaudeCredentials: async () => true,
      startCodexDeviceFlow: async () => {
        started = true;
        throw new Error("must not start");
      },
      loadAgentModelToggles: async () => ({ providers: {}, models: {} }),
      loadTeamModelAllowlist: async () => null,
      loadCodexRoute: async () => "standard",
    });
    await expect(
      handlers.reconnect(
        request(`/provider-subscription-accounts/${PROXY_ACCOUNT_ID}/reconnect`, "POST", {
          setup_token: "synthetic-token-not-returned",
          risk_ack_version: 1,
        }),
        ctx,
        PROXY_ACCOUNT_ID,
      ),
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      statusCode: 400,
      message: "Custom proxy connections reconnect by connecting again",
    });
    current = codexProxy;
    await expect(
      handlers.startDeviceFlow(
        request("/provider-subscription-device-flows", "POST", {
          provider: "codex",
          account_id: PROXY_ACCOUNT_ID,
          risk_ack_version: 1,
        }),
        ctx,
      ),
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      statusCode: 400,
      message: "Custom proxy connections reconnect by connecting again",
    });
    expect(encrypted).toBeFalse();
    expect(started).toBeFalse();
  });
});

describe("team-blocked providers cannot store a credential", () => {
  const CODEX_ONLY = ["gpt-5.6-terra"];
  const CLAUDE_ONLY = ["claude-sonnet-5-5"];

  function blockedFixtures(allowlist: readonly string[]) {
    const reads: string[] = [];
    const work: string[] = [];
    const handlers = fixtures({
      loadTeamModelAllowlist: async (userId: string) => {
        reads.push(userId);
        return allowlist;
      },
      validateClaudeCredentials: async () => {
        work.push("validate");
        return true;
      },
      probeCustomProxy: async () => {
        work.push("probe");
        return "ok";
      },
      startCodexDeviceFlow: async () => {
        work.push("device-flow");
        throw new Error("must not start");
      },
      store: {
        createAccount: async () => {
          work.push("create");
          return masked;
        },
        reconnectAccount: async () => {
          work.push("reconnect");
          return masked;
        },
      },
    });
    return { handlers, reads, work };
  }

  async function expectRefused(response: Response) {
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      code: "team_provider_blocked",
      message: "Your team does not allow this provider. Ask your team owner to allow one of its models.",
    });
  }

  test("a stored account stays disconnectable while its provider is blocked, without reading the allowlist", async () => {
    // An empty list is a member narrowed to nothing: every provider is blocked.
    const { handlers, reads } = blockedFixtures([]);
    const response = await handlers.disconnect(
      request(`/provider-subscription-accounts/${ACCOUNT_ID}`, "DELETE"),
      ctx,
      ACCOUNT_ID,
    );
    expect(response.status).toBe(200);
    expect(reads).toEqual([]);
  });

  test("a member narrowed to no model is refused a new connection of any provider", async () => {
    const { handlers, work } = blockedFixtures([]);
    await expectRefused(
      await handlers.create(
        request("/provider-subscription-accounts", "POST", {
          provider: "claude",
          risk_ack_version: 1,
          setup_token: "synthetic-never-read",
        }),
        ctx,
      ),
    );
    expect(work).toEqual([]);
  });

  test("a new Claude connection is refused before validation or storage", async () => {
    const { handlers, reads, work } = blockedFixtures(CODEX_ONLY);
    await expectRefused(
      await handlers.create(
        request("/provider-subscription-accounts", "POST", {
          provider: "claude",
          risk_ack_version: 1,
          setup_token: "synthetic-never-read",
        }),
        ctx,
      ),
    );
    expect(reads).toEqual([USER_ID]);
    expect(work).toEqual([]);
  });

  test("a Claude reconnect is refused before validation or storage", async () => {
    const { handlers, work } = blockedFixtures(CODEX_ONLY);
    await expectRefused(
      await handlers.reconnect(
        request(`/provider-subscription-accounts/${ACCOUNT_ID}/reconnect`, "POST", {
          risk_ack_version: 1,
          setup_token: "synthetic-never-read",
        }),
        ctx,
        ACCOUNT_ID,
      ),
    );
    expect(work).toEqual([]);
  });

  test("a Codex device sign-in is refused before it starts", async () => {
    const { handlers, work } = blockedFixtures(CLAUDE_ONLY);
    await expectRefused(
      await handlers.startDeviceFlow(
        request("/provider-subscription-device-flows", "POST", { provider: "codex", risk_ack_version: 1 }),
        ctx,
      ),
    );
    expect(work).toEqual([]);
  });

  test("a custom proxy for a blocked provider is refused before probing or storage", async () => {
    const { handlers, work } = blockedFixtures(CLAUDE_ONLY);
    await expectRefused(
      await handlers.createCustomProxy(
        new Request("http://localhost/provider-subscription-custom-proxies", {
          method: "POST",
          headers: { "content-type": "application/json", "Idempotency-Key": "blocked-proxy-1" },
          body: JSON.stringify({
            provider: "codex",
            base_url: "https://proxy.example.com/gateway",
            token: "synthetic-proxy-token",
            risk_ack_version: 1,
          }),
        }),
        ctx,
      ),
    );
    expect(work).toEqual([]);
  });

  test("the provider the team allows still connects", async () => {
    const { handlers, work } = blockedFixtures(CLAUDE_ONLY);
    const response = await handlers.create(
      request("/provider-subscription-accounts", "POST", {
        provider: "claude",
        risk_ack_version: 1,
        setup_token: "synthetic-allowed",
      }),
      ctx,
    );
    expect(response.status).toBe(200);
    expect(work).toEqual(["validate", "create"]);
  });

  // The owner blocks the provider while the credential check or proxy probe is
  // still running: the second read refuses before anything is stored.
  function blockedMidCheckFixtures() {
    let allowlist: readonly string[] | null = null;
    const work: string[] = [];
    const handlers = fixtures({
      loadTeamModelAllowlist: async () => allowlist,
      validateClaudeCredentials: async () => {
        work.push("validate");
        allowlist = CODEX_ONLY;
        return true;
      },
      probeCustomProxy: async () => {
        work.push("probe");
        allowlist = CLAUDE_ONLY;
        return "ok";
      },
      store: {
        createAccount: async () => {
          work.push("create");
          return masked;
        },
        reconnectAccount: async () => {
          work.push("reconnect");
          return masked;
        },
      },
    });
    return { handlers, work };
  }

  test("a Claude connection blocked during validation is not stored", async () => {
    const { handlers, work } = blockedMidCheckFixtures();
    await expectRefused(
      await handlers.create(
        request("/provider-subscription-accounts", "POST", {
          provider: "claude",
          risk_ack_version: 1,
          setup_token: "synthetic-mid-check",
        }),
        ctx,
      ),
    );
    expect(work).toEqual(["validate"]);
  });

  test("a Claude reconnect blocked during validation is not stored", async () => {
    const { handlers, work } = blockedMidCheckFixtures();
    await expectRefused(
      await handlers.reconnect(
        request(`/provider-subscription-accounts/${ACCOUNT_ID}/reconnect`, "POST", {
          risk_ack_version: 1,
          setup_token: "synthetic-mid-check",
        }),
        ctx,
        ACCOUNT_ID,
      ),
    );
    expect(work).toEqual(["validate"]);
  });

  test("a custom proxy blocked during the probe is not stored", async () => {
    const { handlers, work } = blockedMidCheckFixtures();
    await expectRefused(
      await handlers.createCustomProxy(
        new Request("http://localhost/provider-subscription-custom-proxies", {
          method: "POST",
          headers: { "content-type": "application/json", "Idempotency-Key": "mid-check-proxy-1" },
          body: JSON.stringify({
            provider: "codex",
            base_url: "https://proxy.example.com/gateway",
            token: "synthetic-proxy-token",
            risk_ack_version: 1,
          }),
        }),
        ctx,
      ),
    );
    expect(work).toEqual(["probe"]);
  });
});
