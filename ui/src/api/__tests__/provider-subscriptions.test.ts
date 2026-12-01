import { afterEach, describe, expect, mock, test } from "bun:test";

const storage = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => storage.delete(key),
  clear: () => storage.clear(),
  key: (index: number) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size;
  },
} as Storage;

const moduleUrl = `../provider-subscriptions.ts?fresh=${Date.now()}-${Math.random()}`;
const api = await import(moduleUrl);

interface Capture {
  url: string;
  method: string;
  body: string | null;
}

function mockJson(json: unknown, status = 200) {
  const captures: Capture[] = [];
  const fetchMock = mock((url: string, init?: RequestInit) => {
    captures.push({
      url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : null,
    });
    return Promise.resolve(
      new Response(JSON.stringify(json), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    );
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return captures;
}

const ACCOUNT = {
  id: "00000000-0000-4000-8000-000000000001",
  provider: "claude",
  label: "Work",
  status: "ready",
  position: 0,
  authEpoch: "00000000-0000-4000-8000-000000000002",
  credentialVersion: "1",
  riskAckVersion: 1,
  lastErrorCode: null,
  createdAt: "2026-07-26T12:00:00.000Z",
  updatedAt: "2026-07-26T12:00:00.000Z",
  lastUsedAt: null,
  revokedAt: null,
  connectionKind: "subscription",
  proxyBaseUrl: null,
};

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  storage.clear();
});

describe("provider subscription API boundary", () => {
  test("lists masked accounts and strips unknown credential fields", async () => {
    mockJson({
      accounts: [{ ...ACCOUNT, encryptedCredentials: "must-not-cross-the-boundary", userId: "owner" }],
    });

    const accounts = await api.listProviderSubscriptionAccounts();

    expect(accounts).toEqual([ACCOUNT]);
    expect(accounts[0]).not.toHaveProperty("encryptedCredentials");
    expect(accounts[0]).not.toHaveProperty("userId");
  });

  test("loads fixed owner-account usage through the exact snake/camel boundary", async () => {
    const captures = mockJson({
      as_of: "2026-08-03T12:00:00.000Z",
      accounts: [
        {
          account_id: ACCOUNT.id,
          windows: {
            "24h": {
              turns: 2,
              input_tokens: 120,
              output_tokens: 30,
              models: ["claude-opus-4-1"],
              last_used_at: "2026-08-03T11:00:00.000Z",
              studio_credits_saved_usd: 1.25,
            },
            "7d": {
              turns: 3,
              input_tokens: 200,
              output_tokens: 50,
              models: ["claude-opus-4-1"],
              last_used_at: "2026-08-03T11:00:00.000Z",
              studio_credits_saved_usd: 2,
            },
            "30d": {
              turns: 4,
              input_tokens: 300,
              output_tokens: 75,
              models: ["claude-opus-4-1"],
              last_used_at: "2026-08-03T11:00:00.000Z",
              studio_credits_saved_usd: 3,
            },
          },
        },
      ],
    });

    const result = await api.getProviderSubscriptionUsage();

    expect(captures[0]?.url).toMatch(/\/provider-subscription-accounts\/usage$/);
    expect(result.accounts[0]?.windows["24h"]).toEqual({
      turns: 2,
      inputTokens: 120,
      outputTokens: 30,
      models: ["claude-opus-4-1"],
      lastUsedAt: "2026-08-03T11:00:00.000Z",
      studioCreditsSavedUsd: 1.25,
    });
  });

  test("rejects malformed nested usage metrics", async () => {
    mockJson({
      as_of: "2026-08-03T12:00:00.000Z",
      accounts: [
        {
          account_id: ACCOUNT.id,
          windows: {
            "24h": {
              turns: "2",
              input_tokens: 120,
              output_tokens: 30,
              models: [],
              last_used_at: null,
              studio_credits_saved_usd: 0,
            },
            "7d": {},
            "30d": {},
          },
        },
      ],
    });

    await expect(api.getProviderSubscriptionUsage()).rejects.toMatchObject({ kind: "schema_mismatch" });
  });

  test("rejects malformed nested account state", async () => {
    mockJson({ accounts: [{ ...ACCOUNT, status: "connected" }] });

    await expect(api.listProviderSubscriptionAccounts()).rejects.toMatchObject({
      kind: "schema_mismatch",
    });
  });

  test("rejects raw provider diagnostics instead of rendering or retaining them", async () => {
    mockJson({ accounts: [{ ...ACCOUNT, lastErrorCode: "raw_provider_diagnostic" }] });

    await expect(api.listProviderSubscriptionAccounts()).rejects.toMatchObject({
      kind: "schema_mismatch",
    });
  });

  test("posts Claude connect input through the shared case-conversion boundary", async () => {
    const captures = mockJson({ account: ACCOUNT });

    await api.connectClaudeSubscription({
      label: "Work",
      setupToken: ["fixture", "value"].join("-"),
      riskAckVersion: api.PROVIDER_SUBSCRIPTION_RISK_ACK_VERSION,
    });

    expect(captures[0]?.method).toBe("POST");
    expect(captures[0]?.url).toMatch(/\/provider-subscription-accounts$/);
    expect(JSON.parse(captures[0]?.body ?? "{}")).toEqual({
      provider: "claude",
      label: "Work",
      setup_token: "fixture-value",
      risk_ack_version: 2,
    });
  });

  test("posts a custom proxy connection through the shared case-conversion boundary", async () => {
    const captures = mockJson({
      account: { ...ACCOUNT, connection_kind: "custom_proxy", proxy_base_url: "https://proxy.example.com" },
    });

    const account = await api.connectCustomProxy({
      provider: "codex",
      label: "Work proxy",
      baseUrl: "https://proxy.example.com",
      token: ["fixture", "token"].join("-"),
      riskAckVersion: api.PROVIDER_SUBSCRIPTION_RISK_ACK_VERSION,
    });

    expect(captures[0]?.method).toBe("POST");
    expect(captures[0]?.url).toMatch(/\/provider-subscription-custom-proxies$/);
    expect(JSON.parse(captures[0]?.body ?? "{}")).toEqual({
      provider: "codex",
      label: "Work proxy",
      base_url: "https://proxy.example.com",
      token: "fixture-token",
      risk_ack_version: 2,
    });
    expect(account).toMatchObject({ connectionKind: "custom_proxy", proxyBaseUrl: "https://proxy.example.com" });
  });

  test("requires the connection kind on every account", async () => {
    mockJson({ accounts: [{ ...ACCOUNT, connectionKind: undefined, proxyBaseUrl: undefined }] });

    await expect(api.listProviderSubscriptionAccounts()).rejects.toMatchObject({ kind: "schema_mismatch" });
  });

  test("validates trusted Codex verification URLs", async () => {
    mockJson({
      flow: {
        flowId: "00000000-0000-4000-8000-000000000003",
        provider: "codex",
        status: "pending",
        verificationUrl: "https://not-openai.example/device",
        userCode: "ABCD-EFGH",
        expiresAt: Date.now() + 60_000,
        pollIntervalMs: 2_000,
        errorCode: null,
      },
      resumed: false,
    });

    await expect(
      api.startCodexDeviceFlow({
        label: "Personal",
        riskAckVersion: api.PROVIDER_SUBSCRIPTION_RISK_ACK_VERSION,
      }),
    ).rejects.toMatchObject({ kind: "schema_mismatch" });
  });

  test("loads owner-only historical turn provenance without selection identity", async () => {
    const captures = mockJson({
      provenance: {
        authSource: "user_subscription",
        provider: "claude",
        fundingSource: "personal_subscription",
        accountLabel: "Work account",
        fallbackReason: null,
        accountId: "must-not-cross",
      },
    });

    const provenance = await api.getProviderSubscriptionProvenance(
      "00000000-0000-4000-8000-000000000010",
      "00000000-0000-4000-8000-000000000011",
    );

    expect(provenance).toEqual({
      authSource: "user_subscription",
      provider: "claude",
      fundingSource: "personal_subscription",
      accountLabel: "Work account",
      fallbackReason: null,
    });
    expect(provenance).not.toHaveProperty("accountId");
    expect(captures[0]?.url).toContain(
      "/provider-subscription-provenance/00000000-0000-4000-8000-000000000010/00000000-0000-4000-8000-000000000011",
    );
  });

  // `provider_auth_selections` rows are durable. 55cee4cd05 retired the
  // `cleanup_failed` selection reason, but rows written before it still carry the
  // value; parsing provenance against the live-only list rejected the whole
  // response and silently dropped the transcript card's owner attribution.
  test("loads provenance whose selection reason was retired after the row was written", async () => {
    mockJson({
      provenance: {
        authSource: "user_subscription",
        provider: "claude",
        fundingSource: "personal_subscription",
        accountLabel: "Work account",
        fallbackReason: "cleanup_failed",
      },
    });

    const provenance = await api.getProviderSubscriptionProvenance(
      "00000000-0000-4000-8000-000000000010",
      "00000000-0000-4000-8000-000000000011",
    );

    expect(provenance.fallbackReason).toBe("cleanup_failed");
  });

  test("loads custom proxy provenance", async () => {
    mockJson({
      provenance: {
        authSource: "custom_proxy",
        provider: "codex",
        fundingSource: "personal_subscription",
        accountLabel: "Codex proxy 1",
        fallbackReason: null,
      },
    });

    await expect(
      api.getProviderSubscriptionProvenance(
        "00000000-0000-4000-8000-000000000010",
        "00000000-0000-4000-8000-000000000011",
      ),
    ).resolves.toMatchObject({ authSource: "custom_proxy" });
  });

  test("loads only sanitized remaining-usage windows and rejects millisecond reset timestamps", async () => {
    const captures = mockJson({
      accountId: "00000000-0000-4000-8000-000000000002",
      provider: "codex",
      availability: "available",
      primary: { usedPercent: 23, windowDurationMins: 300, resetsAt: 1_800_000_000 },
      secondary: null,
      observedAt: null,
    });
    await expect(api.getProviderRemainingUsage("00000000-0000-4000-8000-000000000002")).resolves.toMatchObject({
      availability: "available",
      primary: { usedPercent: 23 },
    });
    expect(captures[0]?.url).toContain(
      "/provider-subscription-accounts/00000000-0000-4000-8000-000000000002/remaining-usage",
    );

    mockJson({
      accountId: "00000000-0000-4000-8000-000000000002",
      provider: "codex",
      availability: "available",
      primary: { usedPercent: 23, windowDurationMins: 300, resetsAt: 1_800_000_000_000 },
      secondary: null,
      observedAt: null,
    });
    await expect(api.getProviderRemainingUsage("00000000-0000-4000-8000-000000000002")).rejects.toMatchObject({
      kind: "schema_mismatch",
    });

    mockJson({
      accountId: "00000000-0000-4000-8000-000000000002",
      provider: "codex",
      availability: "available",
      primary: { usedPercent: 23, windowDurationMins: 300, resetsAt: 1_800_000_000, credential: "forbidden" },
      secondary: null,
      observedAt: null,
    });
    await expect(api.getProviderRemainingUsage("00000000-0000-4000-8000-000000000002")).rejects.toMatchObject({
      kind: "schema_mismatch",
    });
  });

  test("loads a Claude usage report from the exact snake_case worker wire, both windows and its report time", async () => {
    const accountId = "00000000-0000-4000-8000-000000000003";
    mockJson({
      account_id: accountId,
      provider: "claude",
      availability: "available",
      primary: { used_percent: 23, window_duration_mins: 300, resets_at: 1_800_000_000 },
      secondary: { used_percent: 41, window_duration_mins: 10_080, resets_at: 1_800_400_000 },
      observed_at: "2026-10-22T10:00:00.000Z",
    });
    await expect(api.getProviderRemainingUsage(accountId)).resolves.toEqual({
      accountId,
      provider: "claude",
      availability: "available",
      primary: { usedPercent: 23, windowDurationMins: 300, resetsAt: 1_800_000_000 },
      secondary: { usedPercent: 41, windowDurationMins: 10_080, resetsAt: 1_800_400_000 },
      observedAt: "2026-10-22T10:00:00.000Z",
    });

    mockJson({
      account_id: accountId,
      provider: "claude",
      availability: "not_observed",
      primary: null,
      secondary: null,
      observed_at: null,
    });
    await expect(api.getProviderRemainingUsage(accountId)).resolves.toMatchObject({ availability: "not_observed" });

    for (const bad of [
      { availability: "unsupported", observed_at: null },
      { availability: "available", observed_at: "yesterday" },
    ]) {
      mockJson({ account_id: accountId, provider: "claude", primary: null, secondary: null, ...bad });
      await expect(api.getProviderRemainingUsage(accountId)).rejects.toMatchObject({ kind: "schema_mismatch" });
    }
    expect(api.PROVIDER_REMAINING_USAGE_AVAILABILITIES).toEqual(["available", "not_observed", "unavailable"]);
  });

  test("accepts immutable selection reasons that are not account error codes", async () => {
    mockJson({
      provenance: {
        authSource: "studio",
        provider: "codex",
        fundingSource: "studio",
        accountLabel: null,
        fallbackReason: "explicit_studio_retry",
      },
    });

    await expect(
      api.getProviderSubscriptionProvenance(
        "00000000-0000-4000-8000-000000000010",
        "00000000-0000-4000-8000-000000000011",
      ),
    ).resolves.toMatchObject({ fallbackReason: "explicit_studio_retry" });
  });

  test("rejects unknown provenance selection reasons", async () => {
    mockJson({
      provenance: {
        authSource: "studio",
        provider: "codex",
        fundingSource: "studio",
        accountLabel: null,
        fallbackReason: "raw_provider_diagnostic",
      },
    });

    await expect(
      api.getProviderSubscriptionProvenance(
        "00000000-0000-4000-8000-000000000010",
        "00000000-0000-4000-8000-000000000011",
      ),
    ).rejects.toMatchObject({ kind: "schema_mismatch" });
  });

  test("treats owner-scoped provenance 404 as collaborator-safe generic access", async () => {
    mockJson({ code: "not_found" }, 404);

    await expect(
      api.getProviderSubscriptionProvenance(
        "00000000-0000-4000-8000-000000000010",
        "00000000-0000-4000-8000-000000000011",
      ),
    ).resolves.toBeNull();
  });

  test("maps only the frozen non-secret error-code family", () => {
    expect(api.providerSubscriptionErrorCode({ code: "auth_expired" })).toBe("auth_expired");
    expect(api.providerSubscriptionErrorCode({ code: "cleanup_failed" })).toBeNull();
    expect(api.providerSubscriptionErrorCode({ code: "raw_provider_diagnostic" })).toBeNull();
  });

  test("pins the complete frozen provider-subscription browser contract", () => {
    expect(api.PROVIDER_SUBSCRIPTION_RISK_ACK_VERSION).toBe(2);
    expect(api.PROVIDER_SUBSCRIPTION_MIN_RISK_ACK_VERSION).toBe(1);
    expect(api.PROVIDER_DEVICE_FLOW_ERROR_CODES).toEqual(["device_flow_unavailable", "team_provider_blocked"]);
    expect(api.PROVIDER_SUBSCRIPTION_PROVIDERS).toEqual(["claude", "codex"]);
    expect(api.PROVIDER_SUBSCRIPTION_STATUSES).toEqual(["ready", "attention", "disabled", "revoked"]);
    expect(api.PROVIDER_SUBSCRIPTION_ERROR_CODES).toEqual([
      "feature_disabled",
      "provider_disabled",
      "risk_ack_required",
      "auth_expired",
      "provider_limit",
      "org_access_disabled",
      "account_in_use",
      "decrypt_failed",
      "disconnected_mid_turn",
      "selection_stale",
      "materialize_failed",
      "connect_validation_failed",
      "device_flow_expired",
      "device_flow_cancelled",
      "device_flow_unavailable",
      "proxy_url_invalid",
      "proxy_validation_failed",
      "team_provider_blocked",
    ]);
    expect(api.PROVIDER_SUBSCRIPTION_ERROR_COPY).toEqual({
      feature_disabled: "Personal subscription accounts are not available.",
      provider_disabled: "This provider is turned off in Available models.",
      risk_ack_required: "Review and accept the latest account terms.",
      auth_expired:
        "The provider refused this account's sign-in on its last turn. If the next turn fails the same way, reconnect it.",
      provider_limit:
        "This account recently hit a provider limit, so new turns use your other ready accounts first until they hit a limit too. A successful turn here, or moving it above another account, clears this.",
      org_access_disabled: expect.stringMatching(
        /^This Claude account's organization blocks Claude Code\. Connect a different Claude account or use .+\.$/,
      ),
      account_in_use: "This account is already in use by another turn.",
      decrypt_failed: "Awesomic could not open this account securely. Reconnect it.",
      disconnected_mid_turn: "This account was disconnected while the turn was running.",
      selection_stale: expect.stringMatching(
        /^This account was disconnected or updated\. Send the message again or retry with .+\.$/,
      ),
      materialize_failed: "Awesomic could not prepare this account for the turn.",
      connect_validation_failed: "Awesomic could not validate this account. Check the plan and CLI version.",
      device_flow_expired: "This sign-in code expired. Generate a new code.",
      device_flow_cancelled: "This sign-in was cancelled.",
      device_flow_unavailable: "Codex sign-in is temporarily unavailable.",
      proxy_url_invalid:
        "Enter the proxy root URL with https. Private-network and localhost addresses are not allowed.",
      proxy_validation_failed:
        "Studio could not reach this proxy with that token. Check the URL and token, then try again.",
      team_provider_blocked: "Your team does not allow this provider. Ask your team owner to allow one of its models.",
    });
  });

  test("pins the cross-component eligibility refresh event", () => {
    expect(api.PROVIDER_SUBSCRIPTION_ELIGIBILITY_REFRESH_EVENT).toBe("provider-subscription-eligibility-refresh");
    expect(api.PROVIDER_SUBSCRIPTION_ELIGIBILITY_MODEL_QUERY).toBe("model");
  });

  test("scopes eligibility to the selected model at the API boundary", async () => {
    const captures = mockJson({
      providers: {
        claude: { eligible: false, reason: "provider_disabled", accountId: null, connectionEnabled: true },
        codex: { eligible: true, reason: null, accountId: "account-1", connectionEnabled: true },
      },
    });

    const eligibility = await api.getProviderSubscriptionEligibility("gpt-5.5");

    expect(captures[0]?.url).toMatch(/\/provider-subscription-eligibility\?model=gpt-5\.5$/);
    expect(eligibility.claude.connectionEnabled).toBe(true);
  });

  test("requires explicit connection availability instead of inferring it from routing reason", async () => {
    mockJson({
      providers: {
        claude: { eligible: false, reason: "provider_disabled", accountId: null },
        codex: { eligible: true, reason: null, accountId: "account-1" },
      },
    });

    await expect(api.getProviderSubscriptionEligibility()).rejects.toMatchObject({
      kind: "schema_mismatch",
    });
  });

  test("pins the complete provenance selection-reason contract", () => {
    expect(api.PROVIDER_AUTH_SELECTION_REASONS).toEqual([
      "legacy_studio",
      "explicit_studio_retry",
      "personal_auth_ineligible",
      "provider_disabled",
      "model_disabled",
      "risk_ack_required",
      "no_eligible_account",
      "auth_expired",
      "provider_limit",
      "account_in_use",
      "decrypt_failed",
      "disconnected_mid_turn",
      "selection_stale",
      "materialize_failed",
    ]);
  });
});
