import { beforeEach, describe, expect, test } from "bun:test";
import { createMetricsHandler } from "@/api/routes/metrics.ts";
import type { PgPool } from "@/db/pool.ts";
import { ProviderSubscriptionErrorCode } from "@/integrations/provider-subscription-contract.ts";
import {
  getProviderAuthMetrics,
  providerAuthSelectionMetrics,
  recordProviderAuthActiveRevoke,
  recordProviderAuthDisconnect,
  recordProviderAuthFailure,
  recordProviderAuthReconnect,
  recordProviderAuthRefreshCasConflict,
  resetProviderAuthMetricsForTest,
} from "../metrics.ts";

describe("provider auth observability counters", () => {
  beforeEach(() => {
    resetProviderAuthMetricsForTest();
  });

  test("records selection success and fallback by provider without dynamic labels", () => {
    providerAuthSelectionMetrics.increment("provider_auth_selection_total", {
      provider: "claude",
      source: "user_subscription",
      reason: "eligible",
    });
    providerAuthSelectionMetrics.increment("provider_auth_selection_total", {
      provider: "codex",
      source: "studio",
      reason: "internal-tenant-marker",
    });

    const snapshot = getProviderAuthMetrics();
    expect(snapshot.selection_success_count).toEqual({ claude: 1, codex: 0 });
    expect(snapshot.selection_fallback_count).toEqual({ claude: 0, codex: 1 });
    expect(JSON.stringify(snapshot)).not.toContain("eligible");
    expect(JSON.stringify(snapshot)).not.toContain("internal-tenant-marker");
  });

  test("records only frozen named auth failure codes", () => {
    recordProviderAuthFailure("claude", ProviderSubscriptionErrorCode.AuthExpired);
    recordProviderAuthFailure("codex", ProviderSubscriptionErrorCode.ProviderLimit);
    recordProviderAuthFailure("codex", ProviderSubscriptionErrorCode.ProviderLimit);

    expect(getProviderAuthMetrics().auth_failure_count).toMatchObject({
      auth_expired: { claude: 1, codex: 0 },
      provider_limit: { claude: 0, codex: 2 },
    });
  });

  test("records lifecycle, refresh, reconnect, disconnect, and active revoke counters", () => {
    recordProviderAuthRefreshCasConflict();
    recordProviderAuthReconnect("claude");
    recordProviderAuthReconnect("codex");
    recordProviderAuthDisconnect("codex");
    recordProviderAuthActiveRevoke("codex", 2);

    expect(getProviderAuthMetrics()).toMatchObject({
      codex_refresh_cas_conflict_count: 1,
      reconnect_count: { claude: 1, codex: 1 },
      disconnect_count: { claude: 0, codex: 1 },
      active_revoke_count: { claude: 0, codex: 2 },
    });
  });

  test("returns a defensive copy", () => {
    recordProviderAuthDisconnect("claude");
    const snapshot = getProviderAuthMetrics();
    snapshot.disconnect_count.claude = 99;
    snapshot.auth_failure_count.auth_expired.claude = 99;

    expect(getProviderAuthMetrics().disconnect_count.claude).toBe(1);
    expect(getProviderAuthMetrics().auth_failure_count.auth_expired.claude).toBe(0);
  });

  test("exposes the non-secret snapshot from the authenticated metrics handler", async () => {
    recordProviderAuthFailure("codex", ProviderSubscriptionErrorCode.AccountInUse);
    recordProviderAuthDisconnect("claude");
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("GROUP BY status")) return { rows: [] };
        if (sql.includes("AVG")) return { rows: [{ avg_ms: null }] };
        return { rows: [{ count: "0" }] };
      },
    } as unknown as PgPool;

    const response = await createMetricsHandler(pool)();
    const body = (await response.json()) as Record<string, unknown>;

    expect(body.provider_auth).toEqual(getProviderAuthMetrics());
    expect(JSON.stringify(body.provider_auth)).not.toContain("account_id");
    expect(JSON.stringify(body.provider_auth)).not.toContain("account_label");
  });
});

describe("provider auth selection counters for custom proxies", () => {
  beforeEach(() => {
    resetProviderAuthMetricsForTest();
  });

  test("counts a custom proxy selection as a personal selection, not a Studio fallback", () => {
    providerAuthSelectionMetrics.increment("provider_auth_selection_total", {
      provider: "codex",
      source: "custom_proxy",
      reason: "eligible",
    });

    const snapshot = getProviderAuthMetrics();
    expect(snapshot.selection_success_count).toEqual({ claude: 0, codex: 1 });
    expect(snapshot.selection_fallback_count).toEqual({ claude: 0, codex: 0 });
  });
});
