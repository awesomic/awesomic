import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import { createClaudeUsageSnapshotStore } from "../claude-usage-snapshot.ts";
import {
  type CodexRateLimitsReadResult,
  CodexRateLimitsTeardownError,
  type CodexRemainingUsage,
} from "../codex-rate-limits.ts";
import {
  createProviderRemainingUsageService,
  createProviderRemainingUsageSource,
  PROVIDER_REMAINING_USAGE_AVAILABILITIES,
} from "../provider-remaining-usage.ts";
import { createProviderSubscriptionStore } from "../provider-subscription-store.ts";

const DB_AVAILABLE = await isDbReachable();

const ownerId = "10000000-0000-4000-8000-000000000001";
const accountId = "20000000-0000-4000-8000-000000000002";
const epochOne = "30000000-0000-4000-8000-000000000003";
const epochTwo = "40000000-0000-4000-8000-000000000004";
const usage: CodexRemainingUsage = {
  primary: { used_percent: 23, window_duration_mins: 300, resets_at: 1_800_000_000 },
  secondary: null,
};

class FakeRedis {
  values = new Map<string, string>();
  sets = 0;
  ttlMs = 0;
  async get(key: string) {
    return this.values.get(key) ?? null;
  }
  async set(key: string, value: string, _px: "PX", ttlMs: number) {
    this.sets += 1;
    this.ttlMs = ttlMs;
    this.values.set(key, value);
    return "OK";
  }
  async del(key: string) {
    return this.values.delete(key) ? 1 : 0;
  }
}

function fixture() {
  const redis = new FakeRedis();
  let epoch = epochOne;
  let provider: "codex" | "claude" = "codex";
  let connectionKind: "subscription" | "custom_proxy" = "subscription";
  let status: "ready" | "attention" | "disabled" = "ready";
  let reads = 0;
  let refreshes = 0;
  const events: string[] = [];
  const source = {
    async loadOwnedAccount(userId: string, requestedAccountId: string) {
      if (userId !== ownerId || requestedAccountId !== accountId) return null;
      return { accountId, ownerUserId: ownerId, provider, connectionKind, status, authEpoch: epoch };
    },
    async loadCredential(userId: string, requestedAccountId: string, expectedEpoch: string) {
      if (userId !== ownerId || requestedAccountId !== accountId || expectedEpoch !== epoch) return null;
      return { accountId, ownerUserId: ownerId, authEpoch: epoch, credentialVersion: "1", authJson: {} as never };
    },
    async persistRefresh(_input: { nextAuthJson: unknown }): Promise<"unchanged" | "updated" | "conflict"> {
      refreshes += 1;
      return "updated" as const;
    },
  };
  const hostLease = {
    async release() {
      events.push("host-release");
    },
  };
  const accountLease = {
    async release() {
      events.push("account-release");
    },
  };
  const reader = {
    async read(): Promise<CodexRateLimitsReadResult> {
      reads += 1;
      events.push("read");
      return { usage, refreshedAuth: {} as never };
    },
  };
  const service = createProviderRemainingUsageService({
    redis: redis as never,
    source,
    reader,
    acquireHostLease: async () => {
      events.push("host-acquire");
      return hostLease;
    },
    codexLock: {
      acquireOperation: async () => {
        events.push("account-acquire");
        return accountLease;
      },
    } as never,
  });
  return {
    service,
    redis,
    events,
    source,
    reader,
    get reads() {
      return reads;
    },
    get refreshes() {
      return refreshes;
    },
    setEpoch(next: string) {
      epoch = next;
    },
    setProvider(next: "codex" | "claude") {
      provider = next;
    },
    setConnectionKind(next: "subscription" | "custom_proxy") {
      connectionKind = next;
    },
    setStatus(next: "ready" | "attention" | "disabled") {
      status = next;
    },
  };
}

describe("provider remaining usage service", () => {
  test("pins the availability wire literals the settings card reads", () => {
    expect(PROVIDER_REMAINING_USAGE_AVAILABILITIES).toEqual(["available", "not_observed", "unavailable"]);
  });

  test("keeps ownership checks ahead of cache and says a Claude account has no reported usage before its first turn", async () => {
    const f = fixture();
    await expect(f.service.get("ffffffff-ffff-4fff-8fff-ffffffffffff", accountId)).rejects.toThrow();
    f.setProvider("claude");
    expect(await f.service.get(ownerId, accountId)).toEqual({
      account_id: accountId,
      provider: "claude",
      availability: "not_observed",
      primary: null,
      secondary: null,
      observed_at: null,
    });
    expect(f.reads).toBe(0);
  });

  test("returns the last usage a Claude subscription turn reported for the current connection", async () => {
    const f = fixture();
    f.setProvider("claude");
    const windows = {
      primary: { used_percent: 23, window_duration_mins: 300, resets_at: 1_800_000_000 },
      secondary: { used_percent: 41, window_duration_mins: 10_080, resets_at: 1_800_400_000 },
    };
    await createClaudeUsageSnapshotStore(f.redis).record({
      userId: ownerId,
      accountId,
      authEpoch: epochOne,
      windows,
      observedAt: new Date("2026-10-22T10:00:00.000Z"),
    });
    expect(await f.service.get(ownerId, accountId)).toEqual({
      account_id: accountId,
      provider: "claude",
      availability: "available",
      ...windows,
      observed_at: "2026-10-22T10:00:00.000Z",
    });
    expect(f.reads).toBe(0);
    expect(f.events).toEqual([]);

    // A reconnect starts a new epoch: the old connection's report is not shown for it.
    f.setEpoch(epochTwo);
    expect(await f.service.get(ownerId, accountId)).toMatchObject({ availability: "not_observed", primary: null });
    f.setEpoch(epochOne);
    // Disconnect forgets the report.
    await f.service.invalidate(ownerId, accountId, epochOne);
    expect(await f.service.get(ownerId, accountId)).toMatchObject({ availability: "not_observed" });
  });

  test("a Claude custom proxy, a not-ready account, or an unreadable store shows no usage", async () => {
    const f = fixture();
    f.setProvider("claude");
    await createClaudeUsageSnapshotStore(f.redis).record({
      userId: ownerId,
      accountId,
      authEpoch: epochOne,
      windows: { primary: { used_percent: 5, window_duration_mins: 300, resets_at: 1_800_000_000 }, secondary: null },
    });
    f.setConnectionKind("custom_proxy");
    expect(await f.service.get(ownerId, accountId)).toMatchObject({ availability: "unavailable", primary: null });
    f.setConnectionKind("subscription");
    f.setStatus("attention");
    expect(await f.service.get(ownerId, accountId)).toMatchObject({ availability: "unavailable", primary: null });
    f.setStatus("ready");
    f.redis.get = async () => {
      throw new Error("redis down");
    };
    expect(await f.service.get(ownerId, accountId)).toMatchObject({ availability: "unavailable", primary: null });
  });

  test("a custom proxy account (no Codex credential) is unavailable without reading or caching", async () => {
    const f = fixture();
    f.source.loadCredential = async () => null;
    expect(await f.service.get(ownerId, accountId)).toEqual({
      account_id: accountId,
      provider: "codex",
      availability: "unavailable",
      primary: null,
      secondary: null,
      observed_at: null,
    });
    expect(f.reads).toBe(0);
    expect(f.redis.sets).toBe(0);
  });

  test("acquires host then account fences, caches sanitized data, and persists refresh before release", async () => {
    const f = fixture();
    const first = await f.service.get(ownerId, accountId);
    const second = await f.service.get(ownerId, accountId);
    expect(first).toEqual(second);
    expect(first).toEqual({
      account_id: accountId,
      provider: "codex",
      availability: "available",
      ...usage,
      observed_at: null,
    });
    expect(f.reads).toBe(1);
    expect(f.refreshes).toBe(1);
    expect(f.events).toEqual(["host-acquire", "account-acquire", "read", "account-release", "host-release"]);
    expect([...f.redis.values.keys()][0]).toContain(`${ownerId}:${accountId}:${epochOne}`);
    expect(JSON.stringify([...f.redis.values.values()])).not.toContain("authJson");
    expect(f.redis.ttlMs).toBe(60_000);
  });

  test("collapses concurrent reads and invalidates the exact owner/account/epoch on disconnect or reconnect", async () => {
    const f = fixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    f.reader.read = async () => {
      await gate;
      return { usage, refreshedAuth: {} as never };
    };
    const first = f.service.get(ownerId, accountId);
    const second = f.service.get(ownerId, accountId);
    release();
    expect(await first).toEqual(await second);
    expect(f.redis.sets).toBe(1);
    await f.service.invalidate(ownerId, accountId, epochOne);
    expect(f.redis.values.size).toBe(0);
    f.setEpoch(epochTwo);
    await f.service.get(ownerId, accountId);
    expect([...f.redis.values.keys()][0]).toContain(epochTwo);
  });

  test("serves a Codex cache entry written before observed_at existed in the current wire shape", async () => {
    const f = fixture();
    const key = `provider-subscription:remaining-usage:${ownerId}:${accountId}:${epochOne}`;
    f.redis.values.set(
      key,
      JSON.stringify({ account_id: accountId, provider: "codex", availability: "available", ...usage }),
    );
    expect(await f.service.get(ownerId, accountId)).toEqual({
      account_id: accountId,
      provider: "codex",
      availability: "available",
      ...usage,
      observed_at: null,
    });
    expect(f.reads).toBe(0);
  });

  test("rejects a poisoned cache entry with a millisecond reset and refreshes under the global host fence", async () => {
    const f = fixture();
    const key = `provider-subscription:remaining-usage:${ownerId}:${accountId}:${epochOne}`;
    f.redis.values.set(
      key,
      JSON.stringify({
        account_id: accountId,
        provider: "codex",
        availability: "available",
        primary: { used_percent: 23, window_duration_mins: 300, resets_at: 1_800_000_000_000 },
        secondary: null,
      }),
    );
    const response = await f.service.get(ownerId, accountId);
    expect(response.availability).toBe("available");
    expect(f.reads).toBe(1);
    expect(f.events.slice(0, 2)).toEqual(["host-acquire", "account-acquire"]);
  });

  test("fails closed before account locking or materialization when the host fence is unavailable", async () => {
    const f = fixture();
    const service = createProviderRemainingUsageService({
      redis: f.redis as never,
      source: f.source,
      reader: f.reader,
      acquireHostLease: async () => {
        throw new Error("host fence unavailable");
      },
      codexLock: {
        acquireOperation: async () => {
          throw new Error("account lock must not be reached");
        },
      } as never,
    });
    expect(await service.get(ownerId, accountId)).toMatchObject({ availability: "unavailable" });
    expect(f.reads).toBe(0);
  });

  test("releases both operational leases after a reader failure without writing account state", async () => {
    const f = fixture();
    f.reader.read = async () => {
      throw new Error("reader failed");
    };
    expect(await f.service.get(ownerId, accountId)).toMatchObject({ availability: "unavailable" });
    expect(f.refreshes).toBe(0);
    expect(f.events).toEqual(["host-acquire", "account-acquire", "account-release", "host-release"]);
  });

  test("retains both operational leases until failed quota-home teardown is verified on retry", async () => {
    const f = fixture();
    let readerCalls = 0;
    let retryFails = true;
    f.reader.read = async () => {
      readerCalls += 1;
      f.events.push("read");
      if (readerCalls === 1) {
        throw new CodexRateLimitsTeardownError(async () => {
          f.events.push("teardown-retry");
          if (retryFails) throw new Error("synthetic retained quota home");
        }, null);
      }
      return { usage, refreshedAuth: {} as never };
    };

    expect(await f.service.get(ownerId, accountId)).toMatchObject({ availability: "unavailable" });
    expect(f.events).toEqual(["host-acquire", "account-acquire", "read"]);
    await expect(f.service.shutdown()).rejects.toThrow("synthetic retained quota home");
    expect(f.events).toEqual(["host-acquire", "account-acquire", "read", "teardown-retry"]);

    retryFails = false;
    expect(await f.service.get(ownerId, accountId)).toMatchObject({ availability: "available" });
    expect(f.events).toEqual([
      "host-acquire",
      "account-acquire",
      "read",
      "teardown-retry",
      "teardown-retry",
      "account-release",
      "host-release",
      "host-acquire",
      "account-acquire",
      "read",
      "account-release",
      "host-release",
    ]);
  });

  test("saves the login Codex rotated even when the usage read itself fails, and caches nothing", async () => {
    const f = fixture();
    const rotated = { rotated: true } as never;
    const saved: unknown[] = [];
    f.source.persistRefresh = async (input: { nextAuthJson: unknown }) => {
      saved.push(input.nextAuthJson);
      return "updated";
    };
    f.reader.read = async () => ({ usage: null, refreshedAuth: rotated });
    expect(await f.service.get(ownerId, accountId)).toMatchObject({ availability: "unavailable" });
    expect(saved).toEqual([rotated]);
    expect(f.redis.values.size).toBe(0);
    expect(f.events.slice(-2)).toEqual(["account-release", "host-release"]);
  });

  test("skips the save when no login could be read back", async () => {
    const f = fixture();
    f.reader.read = async () => ({ usage, refreshedAuth: null });
    expect(await f.service.get(ownerId, accountId)).toMatchObject({ availability: "available" });
    expect(f.refreshes).toBe(0);
  });

  test("saves a rotated login read back before its quota home failed to tear down", async () => {
    const f = fixture();
    const rotated = { rotated: true } as never;
    const saved: unknown[] = [];
    f.source.persistRefresh = async (input: { nextAuthJson: unknown }) => {
      saved.push(input.nextAuthJson);
      return "updated";
    };
    f.reader.read = async () => {
      throw new CodexRateLimitsTeardownError(async () => {
        throw new Error("synthetic retained quota home");
      }, rotated);
    };
    expect(await f.service.get(ownerId, accountId)).toMatchObject({ availability: "unavailable" });
    expect(saved).toEqual([rotated]);
    // The leases stay held until the quota home is proven gone.
    expect(f.events).toEqual(["host-acquire", "account-acquire"]);
  });

  test("saves the login but reports usage unavailable, uncached, when Codex returns no primary window", async () => {
    const f = fixture();
    const secondaryOnly = {
      primary: null,
      secondary: { used_percent: 40, window_duration_mins: 10_080, resets_at: 1_800_000_000 },
    };
    const rotated = { rotated: true } as never;
    const saved: unknown[] = [];
    f.source.persistRefresh = async (input: { nextAuthJson: unknown }) => {
      saved.push(input.nextAuthJson);
      return "updated";
    };
    f.reader.read = async () => {
      f.events.push("read");
      return { usage: secondaryOnly, refreshedAuth: rotated };
    };
    expect(await f.service.get(ownerId, accountId)).toMatchObject({ availability: "unavailable" });
    expect(saved).toEqual([rotated]);
    expect(f.redis.values.size).toBe(0);
  });

  test("does not cache a refresh CAS conflict", async () => {
    const f = fixture();
    f.source.persistRefresh = async () => "conflict";
    expect(await f.service.get(ownerId, accountId)).toMatchObject({ availability: "unavailable" });
    expect(f.redis.values.size).toBe(0);
    expect(f.events.slice(-2)).toEqual(["account-release", "host-release"]);
  });
});

describe.skipIf(!DB_AVAILABLE)("provider remaining usage source - PostgreSQL", () => {
  function idToken(chatgptAccountId: string): string {
    const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    return `${encoded({ alg: "RS256" })}.${encoded({
      iss: "https://auth.openai.com",
      "https://api.openai.com/auth": { chatgpt_account_id: chatgptAccountId },
    })}.signature-long-enough`;
  }
  const authJson = {
    auth_mode: "chatgpt" as const,
    OPENAI_API_KEY: null,
    tokens: {
      id_token: idToken("provider-account"),
      access_token: "access-token-long-enough",
      refresh_token: "refresh-token-long-enough",
      account_id: "provider-account",
    },
    last_refresh: "2026-08-28T12:00:00Z",
  };
  const rotated = {
    ...authJson,
    tokens: { ...authJson.tokens, refresh_token: "rotated-refresh-token-long-enough" },
    last_refresh: "2026-10-22T12:00:00Z",
  };

  test.each([
    ["disabled", "updated"],
    ["revoked", "conflict"],
  ] as const)("a login Codex rotated during a usage read after the account turned %s is %s", async (status, expected) => {
    const previousKey = process.env.SOMIC_SECRET_ENC_KEY;
    process.env.SOMIC_SECRET_ENC_KEY = "12345678901234567890123456789012";
    const pool = await getTestPool();
    const teamId = randomUUID();
    const userId = randomUUID();
    try {
      await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'remaining usage', $2)`, [
        teamId,
        `remaining-usage-${teamId}`,
      ]);
      await pool.query(
        `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'remaining usage', $3)`,
        [userId, `${userId}@remaining-usage.test`, teamId],
      );
      const accounts = createProviderSubscriptionStore(pool);
      const account = await accounts.createAccount({
        accountId: randomUUID(),
        authEpoch: randomUUID(),
        userId,
        provider: "codex",
        label: "Remaining usage",
        encryptedCredentials: "synthetic-ciphertext",
        riskAckVersion: 2,
      });
      // The owner disables (or disconnects) the account while the read runs.
      if (status === "revoked") await accounts.revokeAccount(userId, account.id);
      else await accounts.updateAccount(userId, account.id, { status });

      const source = createProviderRemainingUsageSource(pool);
      expect(
        await source.persistRefresh({
          accountId: account.id,
          ownerUserId: userId,
          authEpoch: account.auth_epoch,
          credentialVersion: "1",
          authJson,
          nextAuthJson: rotated,
        }),
      ).toBe(expected);
      const stored = await pool.query<{ credential_version: string; encrypted_credentials: string | null }>(
        `SELECT credential_version::text, encrypted_credentials FROM provider_subscription_accounts WHERE id = $1`,
        [account.id],
      );
      expect(stored.rows[0]?.credential_version).toBe(expected === "updated" ? "2" : "1");
      if (expected === "updated") expect(stored.rows[0]?.encrypted_credentials).not.toBe("synthetic-ciphertext");
      else expect(stored.rows[0]?.encrypted_credentials).toBeNull();
    } finally {
      if (previousKey === undefined) delete process.env.SOMIC_SECRET_ENC_KEY;
      else process.env.SOMIC_SECRET_ENC_KEY = previousKey;
      await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    }
  });
});
