import { describe, expect, test } from "bun:test";
import { RuntimeTokenCache } from "../runtime-token-cache.ts";
import type { IssuedRuntimeToken, IssueRuntimeTokenInput } from "../runtime-token-store.ts";

function fakeStore() {
  let n = 0;
  const calls: IssueRuntimeTokenInput[] = [];
  return {
    calls,
    async issue(input: IssueRuntimeTokenInput): Promise<IssuedRuntimeToken> {
      calls.push(input);
      n += 1;
      return { id: `tok-${n}`, token: `rt_${n}`, expiresAt: new Date(input.ttlMs + 1_000_000) };
    },
  };
}

const base: IssueRuntimeTokenInput = {
  audience: "preview.route",
  teamId: "team-1",
  serverId: "srv-1",
  projectId: "proj-1",
  ttlMs: 60 * 60 * 1000,
};

describe("RuntimeTokenCache", () => {
  test("reuses a cached token across polls instead of minting per call", async () => {
    const store = fakeStore();
    const cache = new RuntimeTokenCache(store, () => 0);
    const a = await cache.getOrIssue(base);
    const b = await cache.getOrIssue(base);
    expect(a).toBe(b);
    expect(store.calls.length).toBe(1);
  });

  test("re-mints once the cached token is within the refresh horizon", async () => {
    const store = fakeStore();
    let now = 0;
    const cache = new RuntimeTokenCache(store, () => now);
    const first = await cache.getOrIssue(base); // expiresAtMs = ttl + 1_000_000
    // Advance to within 5min of expiry.
    now = base.ttlMs + 1_000_000 - 60_000;
    const second = await cache.getOrIssue(base);
    expect(second).not.toBe(first);
    expect(store.calls.length).toBe(2);
  });

  test("evict drops the cached token so the next call re-mints (revocation safety)", async () => {
    const store = fakeStore();
    const cache = new RuntimeTokenCache(store, () => 0);
    await cache.getOrIssue(base);
    cache.evict("srv-1");
    await cache.getOrIssue(base);
    expect(store.calls.length).toBe(2);
  });

  test("keys by (serverId, audience): different audiences mint separately", async () => {
    const store = fakeStore();
    const cache = new RuntimeTokenCache(store, () => 0);
    await cache.getOrIssue(base);
    await cache.getOrIssue({ ...base, audience: "runner.command" });
    expect(store.calls.length).toBe(2);
    // Evicting one audience leaves the other cached.
    cache.evict("srv-1", "preview.route");
    await cache.getOrIssue({ ...base, audience: "runner.command" });
    expect(store.calls.length).toBe(2);
  });
});
