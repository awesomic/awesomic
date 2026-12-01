import { describe, expect, test } from "bun:test";
import { CLAUDE_USAGE_SNAPSHOT_TTL_MS, createClaudeUsageSnapshotStore } from "../claude-usage-snapshot.ts";

const account = {
  userId: "10000000-0000-4000-8000-000000000001",
  accountId: "20000000-0000-4000-8000-000000000002",
  authEpoch: "30000000-0000-4000-8000-000000000003",
};
const windows = {
  primary: { used_percent: 23, window_duration_mins: 300, resets_at: 1_800_000_000 },
  secondary: { used_percent: 41, window_duration_mins: 10_080, resets_at: 1_800_400_000 },
};

class FakeRedis {
  values = new Map<string, string>();
  ttls = new Map<string, number>();
  async get(key: string) {
    return this.values.get(key) ?? null;
  }
  async set(key: string, value: string, _px: "PX", ttlMs: number) {
    this.values.set(key, value);
    this.ttls.set(key, ttlMs);
    return "OK";
  }
  async del(key: string) {
    return this.values.delete(key) ? 1 : 0;
  }
}

describe("Claude usage snapshot store", () => {
  test("keeps the last report per owner/account/epoch for longer than the weekly window", async () => {
    const redis = new FakeRedis();
    const store = createClaudeUsageSnapshotStore(redis);
    await store.record({ ...account, windows, observedAt: new Date("2026-10-22T10:00:00.000Z") });

    expect(await store.read(account)).toEqual({ ...windows, observed_at: "2026-10-22T10:00:00.000Z" });
    const [key] = [...redis.values.keys()];
    expect(key).toBe(`provider-subscription:claude-usage:${account.userId}:${account.accountId}:${account.authEpoch}`);
    expect(redis.ttls.get(key ?? "")).toBe(CLAUDE_USAGE_SNAPSHOT_TTL_MS);
    expect(CLAUDE_USAGE_SNAPSHOT_TTL_MS).toBeGreaterThan(7 * 24 * 60 * 60 * 1_000);
    // A reconnect starts a new epoch, which has seen no turn yet.
    expect(await store.read({ ...account, authEpoch: "40000000-0000-4000-8000-000000000004" })).toBeNull();
  });

  test("a report naming one window keeps the other saved window until its reset passes", async () => {
    const store = createClaudeUsageSnapshotStore(new FakeRedis());
    await store.record({ ...account, windows, observedAt: new Date("2026-10-22T10:00:00.000Z") });
    const fiveHour = { used_percent: 30, window_duration_mins: 300, resets_at: 1_800_000_000 };
    await store.record({
      ...account,
      windows: { primary: fiveHour, secondary: null },
      observedAt: new Date("2026-10-22T11:00:00.000Z"),
    });
    expect(await store.read(account)).toEqual({
      primary: fiveHour,
      secondary: windows.secondary,
      observed_at: "2026-10-22T11:00:00.000Z",
    });

    // Past the saved weekly reset, the old weekly percent no longer describes anything.
    const afterWeeklyReset = new Date((windows.secondary.resets_at + 60) * 1_000);
    const nextFiveHour = { ...fiveHour, resets_at: windows.secondary.resets_at + 3_600 };
    await store.record({
      ...account,
      windows: { primary: nextFiveHour, secondary: null },
      observedAt: afterWeeklyReset,
    });
    expect(await store.read(account)).toEqual({
      primary: nextFiveHour,
      secondary: null,
      observed_at: afterWeeklyReset.toISOString(),
    });
  });

  test("an unreadable saved report never blocks saving the new one", async () => {
    const redis = new FakeRedis();
    const store = createClaudeUsageSnapshotStore(redis);
    const get = redis.get.bind(redis);
    redis.get = async () => {
      throw new Error("redis read failed");
    };
    await store.record({ ...account, windows: { primary: windows.primary, secondary: null } });
    redis.get = get;
    expect(await store.read(account)).toMatchObject({ primary: windows.primary, secondary: null });
  });

  test("clear forgets the epoch's report", async () => {
    const store = createClaudeUsageSnapshotStore(new FakeRedis());
    await store.record({ ...account, windows });
    await store.clear(account);
    expect(await store.read(account)).toBeNull();
  });

  test("rejects a stored value that is not a valid snapshot", async () => {
    const redis = new FakeRedis();
    const store = createClaudeUsageSnapshotStore(redis);
    const key = `provider-subscription:claude-usage:${account.userId}:${account.accountId}:${account.authEpoch}`;
    for (const stored of [
      "not json",
      JSON.stringify({ ...windows }),
      JSON.stringify({ ...windows, observed_at: "yesterday" }),
      JSON.stringify({ primary: null, secondary: null, observed_at: "2026-10-22T10:00:00.000Z" }),
      JSON.stringify({
        ...windows,
        primary: { ...windows.primary, used_percent: 140 },
        observed_at: "2026-10-22T10:00:00.000Z",
      }),
    ]) {
      redis.values.set(key, stored);
      expect(await store.read(account)).toBeNull();
    }
  });
});
