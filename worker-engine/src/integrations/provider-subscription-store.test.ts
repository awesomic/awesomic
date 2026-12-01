import { describe, expect, test } from "bun:test";
import type { Pool } from "pg";
import {
  PROVIDER_SUBSCRIPTION_ATTENTION_ERROR_CODES,
  ProviderSubscriptionErrorCode,
} from "./provider-subscription-contract.ts";
import {
  accountIdsMovedUp,
  applyRelativeMove,
  createProviderSubscriptionStore,
  defaultProviderAccountLabel,
  deriveProviderSubscriptionIdempotentUuid,
  maskProviderAccount,
  nextDefaultProviderAccountNumber,
  normalizeAccountPositions,
  type ProviderSubscriptionAccountRow,
} from "./provider-subscription-store.ts";

const row = (id: string, position: number): ProviderSubscriptionAccountRow => ({
  id,
  user_id: "00000000-0000-4000-8000-000000000001",
  provider: "claude",
  label: `Account ${id}`,
  status: "ready",
  position,
  auth_epoch: "00000000-0000-4000-8000-000000000002",
  credential_version: "1",
  risk_ack_version: 2,
  last_error_code: null,
  connection_kind: "subscription",
  proxy_base_url: null,
  created_at: "2026-07-26T00:00:00.000Z",
  updated_at: "2026-07-26T00:00:00.000Z",
  last_used_at: null,
  revoked_at: null,
});

describe("provider subscription account ordering", () => {
  test("normalizes gaps and uses id as the deterministic tie-breaker", () => {
    const ordered = normalizeAccountPositions([row("b", 7), row("a", 7), row("c", 19)]);
    expect(ordered.map((item) => [item.id, item.position])).toEqual([
      ["a", 0],
      ["b", 1],
      ["c", 2],
    ]);
  });

  test("moves relative to canonical order and clamps boundary moves", () => {
    const accounts = [row("a", 0), row("b", 1), row("c", 2)];
    expect(applyRelativeMove(accounts, "b", "up")?.map((item) => item.id)).toEqual(["b", "a", "c"]);
    expect(applyRelativeMove(accounts, "a", "up")?.map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(applyRelativeMove(accounts, "missing", "down")).toBeNull();
  });

  test("names only the account a move puts above another", () => {
    const accounts = [row("a", 0), row("b", 4), row("c", 9)];
    const movedUp = (id: string, direction: "up" | "down") =>
      [...accountIdsMovedUp(accounts, applyRelativeMove(accounts, id, direction) ?? [])].sort();
    expect(movedUp("b", "up")).toEqual(["b"]);
    // Moving the first account down puts the second one above it.
    expect(movedUp("a", "down")).toEqual(["b"]);
    // A clamped move and gap normalization move nothing up.
    expect(movedUp("a", "up")).toEqual([]);
    expect(movedUp("c", "down")).toEqual([]);
  });

  test("a move clears a provider-limit hint only on the account it moves up", async () => {
    const accounts = [
      { ...row("a", 0), last_error_code: ProviderSubscriptionErrorCode.ProviderLimit },
      { ...row("b", 1), last_error_code: ProviderSubscriptionErrorCode.ProviderLimit },
    ];
    const positionWrites: unknown[][] = [];
    const client = {
      async query(sql: string, params?: unknown[]) {
        if (sql.includes("FOR UPDATE")) return { rows: accounts };
        if (sql.includes("SET position")) {
          expect(sql).toContain("last_error_code = CASE WHEN $4::boolean AND last_error_code = $5 THEN NULL");
          positionWrites.push(params ?? []);
        }
        return { rows: [], rowCount: 0 };
      },
      release() {},
    };
    const store = createProviderSubscriptionStore({
      connect: async () => client,
      query: client.query,
    } as unknown as Pool);

    const moved = await store.moveAccount("user-1", "b", "up");

    expect(moved?.map((account) => [account.id, account.last_error_code])).toEqual([
      ["b", null],
      ["a", "provider_limit"],
    ]);
    expect(positionWrites).toEqual([
      [0, "b", "user-1", true, "provider_limit"],
      [1, "a", "user-1", false, "provider_limit"],
    ]);
  });
});

describe("masked account response", () => {
  test("allowlists only non-secret owner-visible fields", () => {
    const account = row("a", 0) as ProviderSubscriptionAccountRow & {
      encrypted_credentials: string;
      setup_token: string;
    };
    account.encrypted_credentials = "synthetic-secret";
    account.setup_token = "synthetic-secret";

    const masked = maskProviderAccount(account);
    expect(masked).toEqual({
      id: "a",
      provider: "claude",
      label: "Account a",
      status: "ready",
      position: 0,
      auth_epoch: "00000000-0000-4000-8000-000000000002",
      credential_version: "1",
      risk_ack_version: 2,
      last_error_code: null,
      connection_kind: "subscription",
      proxy_base_url: null,
      created_at: "2026-07-26T00:00:00.000Z",
      updated_at: "2026-07-26T00:00:00.000Z",
      last_used_at: null,
      revoked_at: null,
    });
    expect(JSON.stringify(masked)).not.toContain("synthetic-secret");
  });

  test("exposes the non-secret proxy base URL for a custom proxy connection", () => {
    const account = {
      ...row("proxy", 0),
      connection_kind: "custom_proxy" as const,
      proxy_base_url: "https://proxy.example.com/gateway",
      encrypted_credentials: "synthetic-secret",
    };
    const masked = maskProviderAccount(account);
    expect(masked).toMatchObject({
      connection_kind: "custom_proxy",
      proxy_base_url: "https://proxy.example.com/gateway",
    });
    expect(JSON.stringify(masked)).not.toContain("synthetic-secret");
  });

  test.each([
    "claude",
    "codex",
  ] as const)("keeps the existing %s connection after a launch preparation failure", (provider) => {
    const account = {
      ...row("saved", 0),
      provider,
      status: "attention" as const,
      last_error_code: "materialize_failed" as const,
    };
    const { user_id: _owner, ...expected } = account;
    expect(maskProviderAccount(account)).toEqual({ ...expected, status: "ready" });
    for (const status of ["disabled", "revoked"] as const) {
      expect(maskProviderAccount({ ...account, status }).status).toBe(status);
    }
    expect(maskProviderAccount({ ...account, last_error_code: "decrypt_failed" }).status).toBe("attention");
    // An older worker parked a refused sign-in; it is a hint on a usable account now.
    expect(maskProviderAccount({ ...account, last_error_code: "auth_expired" })).toMatchObject({
      status: "ready",
      last_error_code: "auth_expired",
    });
  });

  test("normalizes late legacy cleanup rows without exposing the removed wire value", () => {
    for (const code of Object.values(ProviderSubscriptionErrorCode)) {
      expect(
        maskProviderAccount({
          ...row(code, 0),
          status: "attention",
          last_error_code: "cleanup_failed",
          cleanup_recovery_error_code: code,
        }),
      ).toMatchObject({
        status: PROVIDER_SUBSCRIPTION_ATTENTION_ERROR_CODES.includes(code as never) ? "attention" : "ready",
        last_error_code: code,
      });
    }
    expect(
      maskProviderAccount({
        ...row("disabled", 2),
        status: "disabled",
        last_error_code: "cleanup_failed",
        cleanup_recovery_error_code: "decrypt_failed",
      }),
    ).toMatchObject({ status: "disabled", last_error_code: "decrypt_failed" });
    expect(
      maskProviderAccount({
        ...row("revoked", 3),
        status: "revoked",
        last_error_code: "cleanup_failed",
        cleanup_recovery_error_code: "auth_expired",
      }),
    ).toMatchObject({ status: "revoked", last_error_code: "auth_expired" });
  });
});

describe("default account labels", () => {
  test("uses provider-specific numbered labels and advances past existing defaults", () => {
    expect(defaultProviderAccountLabel("claude", 1)).toBe("Claude account 1");
    expect(defaultProviderAccountLabel("codex", 2)).toBe("Codex account 2");
    expect(nextDefaultProviderAccountNumber("claude", ["Claude account 1", "Personal", "Claude account 7"])).toBe(8);
    expect(nextDefaultProviderAccountNumber("codex", ["Codex account 2", "Claude account 99"])).toBe(3);
  });

  test("numbers custom proxy labels separately from subscription labels", () => {
    expect(defaultProviderAccountLabel("claude", 1, "custom_proxy")).toBe("Claude proxy 1");
    expect(defaultProviderAccountLabel("codex", 3, "custom_proxy")).toBe("Codex proxy 3");
    const labels = ["Claude account 4", "Claude proxy 2", "Codex proxy 9", "Claude proxy"];
    expect(nextDefaultProviderAccountNumber("claude", labels, "custom_proxy")).toBe(3);
    expect(nextDefaultProviderAccountNumber("claude", labels, "subscription")).toBe(5);
    expect(nextDefaultProviderAccountNumber("codex", labels, "custom_proxy")).toBe(10);
    expect(nextDefaultProviderAccountNumber("codex", labels)).toBe(1);
  });
});

describe("provider account idempotency", () => {
  test("derives a stable namespaced UUID without embedding the caller key", () => {
    const parts = ["connect", "00000000-0000-4000-8000-000000000001", "claude", "browser-retry-key"];
    const first = deriveProviderSubscriptionIdempotentUuid(parts);
    expect(first).toBe(deriveProviderSubscriptionIdempotentUuid(parts));
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(first).not.toContain("browser");
  });
});

describe("revokeAccount", () => {
  test("nulls the proxy base URL in the same UPDATE that rotates the epoch and drops the ciphertext", async () => {
    const queries: string[] = [];
    const pool = {
      query: async (text: string) => {
        queries.push(text);
        return { rows: [], rowCount: 0 };
      },
    } as unknown as Pool;
    await createProviderSubscriptionStore(pool).revokeAccount(row("a", 0).user_id, "a");
    const revoke = queries.find((text) => text.includes("SET status = 'revoked'"));
    expect(revoke).toContain("auth_epoch = gen_random_uuid()");
    expect(revoke).toContain("encrypted_credentials = NULL");
    expect(revoke).toContain("proxy_base_url = NULL");
  });
});

describe("acknowledgeRisk", () => {
  test("records the acknowledged version without ever lowering a newer one", async () => {
    const calls: Array<{ text: string; params: unknown[] }> = [];
    const pool = {
      query: async (text: string, params: unknown[] = []) => {
        calls.push({ text, params });
        return { rows: [], rowCount: 0 };
      },
    } as unknown as Pool;
    await createProviderSubscriptionStore(pool).acknowledgeRisk(row("a", 0).user_id, "a", 1);
    const acknowledge = calls.find(({ text }) => text.includes("SET risk_ack_version"));
    expect(acknowledge?.text).toContain("SET risk_ack_version = GREATEST(risk_ack_version, $3)");
    expect(acknowledge?.params).toEqual(["a", row("a", 0).user_id, 1]);
  });
});
