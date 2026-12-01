import { describe, expect, test } from "bun:test";
import {
  createProviderDeviceFlowStore,
  PROVIDER_DEVICE_FLOW_ERROR_CODES,
  PROVIDER_DEVICE_FLOW_TTL_SECONDS,
  type ProviderDeviceFlowRedis,
} from "./provider-device-flow.ts";

function memoryRedis(): ProviderDeviceFlowRedis {
  const values = new Map<string, string>();
  return {
    async get(key: string) {
      return values.get(key) ?? null;
    },
    async set(key: string, value: string, ...args: unknown[]) {
      if (args.includes("NX") && values.has(key)) return null;
      values.set(key, value);
      return "OK";
    },
    async del(...keys: string[]) {
      let count = 0;
      for (const key of keys) count += Number(values.delete(key));
      return count;
    },
    async eval(script: string, keyCount: number, key: string, ...args: string[]) {
      if (script.includes('redis.call("EXISTS", KEYS[1])')) {
        const [flowKey, flowId, state] = args;
        if (!flowKey || !flowId || !state) return 0;
        if (values.has(key)) return 0;
        values.set(key, flowId);
        values.set(flowKey, state);
        return 1;
      }
      if (script.includes('redis.call("GET", KEYS[1]) ~= ARGV[1]')) {
        const [flowKey, flowId, state] = args;
        if (!flowKey || !flowId || !state || values.get(key) !== flowId) return 0;
        values.set(key, flowId);
        values.set(flowKey, state);
        return 1;
      }
      expect(keyCount).toBe(1);
      const [flowId] = args;
      if (values.get(key) !== flowId) return 0;
      values.delete(key);
      return 1;
    },
  } as unknown as ProviderDeviceFlowRedis;
}

describe("provider device flow state", () => {
  test("activation requires the atomic provisional claim and cannot overwrite another flow", async () => {
    const store = createProviderDeviceFlowStore(memoryRedis(), { now: () => 1_000 });
    expect(await store.claimStarting("user-1", "codex", "flow-1")).toBeTrue();
    const first = await store.start({
      userId: "user-1",
      flowId: "flow-1",
      provider: "codex",
      verificationUrl: "https://auth.openai.com/device",
      userCode: "AAAA-BBBB",
      expiresInSeconds: PROVIDER_DEVICE_FLOW_TTL_SECONDS,
    });
    expect(first.status).toBe("pending");
    expect(await store.claimStarting("user-1", "codex", "flow-2")).toBeFalse();
    await expect(
      store.start({
        userId: "user-1",
        flowId: "flow-2",
        provider: "codex",
        verificationUrl: "https://auth.openai.com/device",
        userCode: "CCCC-DDDD",
        expiresInSeconds: PROVIDER_DEVICE_FLOW_TTL_SECONDS,
      }),
    ).rejects.toThrow("Provider device flow claim was lost");
    await store.cancel("user-1", "flow-1");
    expect(await store.claimStarting("user-1", "codex", "flow-2")).toBeTrue();
    const second = await store.start({
      userId: "user-1",
      flowId: "flow-2",
      provider: "codex",
      verificationUrl: "https://auth.openai.com/device",
      userCode: "CCCC-DDDD",
      expiresInSeconds: PROVIDER_DEVICE_FLOW_TTL_SECONDS,
    });
    expect(await store.getActive("user-1", "codex")).toEqual(second);
  });

  test("cancel, complete, and expiration are terminal and never retain provider diagnostics", async () => {
    let now = 5_000;
    const store = createProviderDeviceFlowStore(memoryRedis(), { now: () => now });
    expect(await store.claimStarting("user-1", "codex", "flow-1")).toBeTrue();
    await store.start({
      userId: "user-1",
      flowId: "flow-1",
      provider: "codex",
      verificationUrl: "https://auth.openai.com/device",
      userCode: "AAAA-BBBB",
      expiresInSeconds: 10,
    });
    expect((await store.cancel("user-1", "flow-1"))?.status).toBe("cancelled");

    expect(await store.claimStarting("user-1", "codex", "flow-2")).toBeTrue();
    await store.start({
      userId: "user-1",
      flowId: "flow-2",
      provider: "codex",
      verificationUrl: "https://auth.openai.com/device",
      userCode: "CCCC-DDDD",
      expiresInSeconds: 10,
    });
    const complete = await store.complete("user-1", "flow-2");
    expect(complete?.status).toBe("completed");
    expect(JSON.stringify(complete)).not.toContain("provider stderr");

    expect(await store.claimStarting("user-1", "codex", "flow-3")).toBeTrue();
    await store.start({
      userId: "user-1",
      flowId: "flow-3",
      provider: "codex",
      verificationUrl: "https://auth.openai.com/device",
      userCode: "EEEE-FFFF",
      expiresInSeconds: 1,
    });
    now += 2_000;
    expect((await store.get("user-1", "flow-3"))?.status).toBe("expired");
    expect(await store.claimStarting("user-1", "codex", "flow-4")).toBeFalse();
    await store.releaseClaim("user-1", "codex", "flow-3");
    expect(await store.claimStarting("user-1", "codex", "flow-4")).toBeTrue();
  });

  test("pins the wire reasons a device flow may end with", () => {
    expect(PROVIDER_DEVICE_FLOW_ERROR_CODES).toEqual(["device_flow_unavailable", "team_provider_blocked"]);
  });

  test("a failure carries its named reason, unavailable by default and team_provider_blocked when given", async () => {
    const store = createProviderDeviceFlowStore(memoryRedis(), { now: () => 1_000 });
    for (const [flowId, reason] of [
      ["flow-1", undefined],
      ["flow-2", "team_provider_blocked"],
    ] as const) {
      expect(await store.claimStarting("user-1", "codex", flowId)).toBeTrue();
      await store.start({
        userId: "user-1",
        flowId,
        provider: "codex",
        verificationUrl: "https://auth.openai.com/device",
        userCode: "AAAA-BBBB",
        expiresInSeconds: PROVIDER_DEVICE_FLOW_TTL_SECONDS,
      });
      await store.fail("user-1", flowId, reason);
      expect(await store.get("user-1", flowId)).toMatchObject({
        status: "error",
        error_code: reason ?? "device_flow_unavailable",
      });
    }
  });

  test("rejects untrusted verification origins and non-finite lifetimes", async () => {
    const store = createProviderDeviceFlowStore(memoryRedis());
    await expect(
      store.start({
        userId: "user-1",
        flowId: "flow-1",
        provider: "codex",
        verificationUrl: "https://evil.example/device",
        userCode: "AAAA-BBBB",
        expiresInSeconds: 60,
      }),
    ).rejects.toThrow("Invalid provider device flow state");
    await expect(
      store.start({
        userId: "user-1",
        flowId: "flow-2",
        provider: "codex",
        verificationUrl: "https://auth.openai.com/device",
        userCode: "AAAA-BBBB",
        expiresInSeconds: Number.POSITIVE_INFINITY,
      }),
    ).rejects.toThrow("Invalid provider device flow state");
  });
});
