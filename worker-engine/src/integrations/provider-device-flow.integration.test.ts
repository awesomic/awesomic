import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import Redis from "ioredis";
import { isRedisReachable } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createProviderSubscriptionAccountHandlers } from "@/api/routes/provider-subscription-accounts.ts";
import { createProviderDeviceFlowStore, PROVIDER_DEVICE_FLOW_TTL_SECONDS } from "./provider-device-flow.ts";

const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
  lazyConnect: true,
  maxRetriesPerRequest: 1,
});

afterAll(() => redis.disconnect());

// Every case here drives a real Redis; without one they fail on connect, which
// looks like a product defect instead of an absent local service.
const REDIS_AVAILABLE = await isRedisReachable();
const describeRedis = REDIS_AVAILABLE ? describe : describe.skip;

describeRedis("provider device flow - Redis", () => {
  test("persists bounded TTL state and replaces one active generation", async () => {
    if (redis.status === "wait") await redis.connect();
    const userId = randomUUID();
    const firstId = randomUUID();
    const secondId = randomUUID();
    const store = createProviderDeviceFlowStore(redis);
    try {
      expect(await store.claimStarting(userId, "codex", firstId)).toBeTrue();
      await store.start({
        userId,
        flowId: firstId,
        provider: "codex",
        verificationUrl: "https://auth.openai.com/device",
        userCode: "SYNTH-ONE",
        expiresInSeconds: PROVIDER_DEVICE_FLOW_TTL_SECONDS,
      });
      await store.cancel(userId, firstId);
      expect(await store.claimStarting(userId, "codex", secondId)).toBeTrue();
      await store.start({
        userId,
        flowId: secondId,
        provider: "codex",
        verificationUrl: "https://auth.openai.com/device",
        userCode: "SYNTH-TWO",
        expiresInSeconds: PROVIDER_DEVICE_FLOW_TTL_SECONDS,
      });
      expect((await store.get(userId, firstId))?.status).toBe("cancelled");
      expect((await store.getActive(userId, "codex"))?.flow_id).toBe(secondId);
      const ttl = await redis.ttl(`provider-subscription:device-flow:user:${userId}:flow:${secondId}`);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(PROVIDER_DEVICE_FLOW_TTL_SECONDS);
      const raw = await redis.get(`provider-subscription:device-flow:user:${userId}:flow:${secondId}`);
      expect(raw).not.toContain("access_token");
      expect(raw).not.toContain("refresh_token");
    } finally {
      const keys = await redis.keys(`provider-subscription:device-flow:user:${userId}:*`);
      if (keys.length) await redis.del(...keys);
    }
  });

  test("allows only one concurrent app-server generation claim", async () => {
    if (redis.status === "wait") await redis.connect();
    const userId = randomUUID();
    const store = createProviderDeviceFlowStore(redis);
    const flowIds = [randomUUID(), randomUUID()];
    try {
      const claims = await Promise.all(flowIds.map((flowId) => store.claimStarting(userId, "codex", flowId)));
      expect(claims.filter(Boolean)).toHaveLength(1);
      const winner = flowIds[claims.findIndex(Boolean)];
      if (!winner) throw new Error("concurrent device-flow claim had no winner");
      await store.releaseClaim(userId, "codex", winner);
      expect(await store.claimStarting(userId, "codex", randomUUID())).toBeTrue();
    } finally {
      const keys = await redis.keys(`provider-subscription:device-flow:user:${userId}:*`);
      if (keys.length) await redis.del(...keys);
    }
  });

  test("normal cancel, complete, and fail terminals release the extended claim", async () => {
    if (redis.status === "wait") await redis.connect();
    const userId = randomUUID();
    const store = createProviderDeviceFlowStore(redis);
    try {
      for (const terminal of ["cancel", "complete", "fail"] as const) {
        const flowId = randomUUID();
        expect(await store.claimStarting(userId, "codex", flowId)).toBeTrue();
        await store.start({
          userId,
          flowId,
          provider: "codex",
          verificationUrl: "https://auth.openai.com/device",
          userCode: "OWNER-CODE",
          expiresInSeconds: 60,
        });
        await store[terminal](userId, flowId);
        const nextFlowId = randomUUID();
        expect(await store.claimStarting(userId, "codex", nextFlowId)).toBeTrue();
        await store.releaseClaim(userId, "codex", nextFlowId);
      }
    } finally {
      const keys = await redis.keys(`provider-subscription:device-flow:user:${userId}:*`);
      if (keys.length) await redis.del(...keys);
    }
  });

  test("a second worker preserves the remote owner's pending flow across start, poll, and delete", async () => {
    if (redis.status === "wait") await redis.connect();
    const userId = randomUUID();
    const flowId = randomUUID();
    const ownerStore = createProviderDeviceFlowStore(redis);
    const remoteStore = createProviderDeviceFlowStore(redis);
    let remoteStarts = 0;
    let remoteCancels = 0;
    const handlers = createProviderSubscriptionAccountHandlers({
      isCustomProxyEnabled: async () => true,
      store: {} as never,
      deviceFlows: remoteStore,
      flags: () => ({ accountsEnabled: true, claudeEnabled: true, codexEnabled: true }),
      encryptCredentials: () => "",
      validateClaudeCredentials: async () => false,
      loadAgentModelToggles: async () => ({ providers: {}, models: {} }),
      loadTeamModelAllowlist: async () => null,
      loadCodexRoute: async () => "standard",
      isCodexDeviceFlowActive: () => false,
      matchesCodexDeviceFlowIntent: () => false,
      startCodexDeviceFlow: async (input) => {
        remoteStarts += 1;
        return {
          flowId: input.flowId,
          verificationUrl: "https://auth.openai.com/device",
          userCode: "REMOTE-NEW",
          expiresInSeconds: 60,
        };
      },
      cancelCodexDeviceFlow: async () => {
        remoteCancels += 1;
      },
    });
    const ctx = { userId } as AuthContext;
    try {
      expect(await ownerStore.claimStarting(userId, "codex", flowId)).toBeTrue();
      await ownerStore.start({
        userId,
        flowId,
        provider: "codex",
        verificationUrl: "https://auth.openai.com/device",
        userCode: "OWNER-CODE",
        expiresInSeconds: 60,
      });

      const poll = await handlers.getDeviceFlow(
        new Request(`http://localhost/provider-subscription-device-flows/${flowId}`),
        ctx,
        flowId,
      );
      expect(poll.status).toBe(200);
      expect(await poll.json()).toMatchObject({ flow: { flow_id: flowId, status: "pending" } });

      const duplicate = await handlers.startDeviceFlow(
        new Request("http://localhost/provider-subscription-device-flows", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "codex", risk_ack_version: 2 }),
        }),
        ctx,
      );
      expect(duplicate.status).toBe(409);
      expect(await duplicate.json()).toMatchObject({ code: "device_flow_unavailable" });

      const deleted = await handlers.cancelDeviceFlow(
        new Request(`http://localhost/provider-subscription-device-flows/${flowId}`, { method: "DELETE" }),
        ctx,
        flowId,
      );
      expect(deleted.status).toBe(409);
      expect(await deleted.json()).toMatchObject({ code: "device_flow_unavailable" });

      expect(remoteStarts).toBe(0);
      expect(remoteCancels).toBe(0);
      expect((await remoteStore.getActive(userId, "codex"))?.flow_id).toBe(flowId);
      expect(await remoteStore.claimStarting(userId, "codex", randomUUID())).toBeFalse();
    } finally {
      const keys = await redis.keys(`provider-subscription:device-flow:user:${userId}:*`);
      if (keys.length) await redis.del(...keys);
    }
  });

  test("atomic provisional state prevents a second worker from starting during slow provider initialization", async () => {
    if (redis.status === "wait") await redis.connect();
    const userId = randomUUID();
    const ownerStore = createProviderDeviceFlowStore(redis);
    const contenderStore = createProviderDeviceFlowStore(redis);
    let releaseOwner!: () => void;
    const ownerGate = new Promise<void>((resolve) => {
      releaseOwner = resolve;
    });
    let announceOwnerStart!: () => void;
    const ownerStart = new Promise<void>((resolve) => {
      announceOwnerStart = resolve;
    });
    let providerStarts = 0;
    const common = {
      store: {} as never,
      flags: () => ({ accountsEnabled: true, claudeEnabled: true, codexEnabled: true }),
      encryptCredentials: () => "",
      validateClaudeCredentials: async () => false,
      loadAgentModelToggles: async () => ({ providers: {}, models: {} }),
      loadTeamModelAllowlist: async () => null,
      loadCodexRoute: async () => "standard" as const,
      matchesCodexDeviceFlowIntent: () => false,
      cancelCodexDeviceFlow: async () => {},
    };
    const ownerHandlers = createProviderSubscriptionAccountHandlers({
      isCustomProxyEnabled: async () => true,
      ...common,
      deviceFlows: ownerStore,
      isCodexDeviceFlowActive: () => true,
      startCodexDeviceFlow: async (input) => {
        providerStarts += 1;
        announceOwnerStart();
        await ownerGate;
        return {
          flowId: input.flowId,
          verificationUrl: "https://auth.openai.com/device",
          userCode: "OWNER-CODE",
          expiresInSeconds: 60,
        };
      },
    });
    const contenderHandlers = createProviderSubscriptionAccountHandlers({
      isCustomProxyEnabled: async () => true,
      ...common,
      deviceFlows: contenderStore,
      isCodexDeviceFlowActive: () => false,
      startCodexDeviceFlow: async (input) => {
        providerStarts += 1;
        return {
          flowId: input.flowId,
          verificationUrl: "https://auth.openai.com/device",
          userCode: "CONTENDER",
          expiresInSeconds: 60,
        };
      },
    });
    const ctx = { userId } as AuthContext;
    const startRequest = () =>
      new Request("http://localhost/provider-subscription-device-flows", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "codex", risk_ack_version: 2 }),
      });
    try {
      const ownerResponse = ownerHandlers.startDeviceFlow(startRequest(), ctx);
      await ownerStart;
      const provisional = await contenderStore.getActive(userId, "codex");
      expect(provisional).toMatchObject({ status: "pending", user_code: "" });

      const contenderResponse = await contenderHandlers.startDeviceFlow(startRequest(), ctx);
      expect(contenderResponse.status).toBe(409);
      expect(await contenderResponse.json()).toMatchObject({ code: "device_flow_unavailable" });
      expect(providerStarts).toBe(1);
      expect((await contenderStore.getActive(userId, "codex"))?.flow_id).toBe(provisional?.flow_id);

      releaseOwner();
      expect((await ownerResponse).status).toBe(200);
      expect(providerStarts).toBe(1);
      expect((await contenderStore.getActive(userId, "codex"))?.user_code).toBe("OWNER-CODE");
    } finally {
      releaseOwner();
      const keys = await redis.keys(`provider-subscription:device-flow:user:${userId}:*`);
      if (keys.length) await redis.del(...keys);
    }
  });

  test("atomic promotion cannot overwrite a contender that acquires an expired startup lease", async () => {
    if (redis.status === "wait") await redis.connect();
    const userId = randomUUID();
    const ownerFlowId = randomUUID();
    const contenderFlowId = randomUUID();
    const activeRedisKey = `provider-subscription:device-flow:user:${userId}:active:codex`;
    const contenderStore = createProviderDeviceFlowStore(redis);
    const ownerStore = createProviderDeviceFlowStore(redis, {
      beforePromote: async () => {
        await redis.del(activeRedisKey);
        expect(await contenderStore.claimStarting(userId, "codex", contenderFlowId)).toBeTrue();
      },
    });
    try {
      expect(await ownerStore.claimStarting(userId, "codex", ownerFlowId)).toBeTrue();
      await expect(
        ownerStore.start({
          userId,
          flowId: ownerFlowId,
          provider: "codex",
          verificationUrl: "https://auth.openai.com/device",
          userCode: "OWNER-CODE",
          expiresInSeconds: 60,
        }),
      ).rejects.toThrow("Provider device flow claim was lost");
      expect((await contenderStore.getActive(userId, "codex"))?.flow_id).toBe(contenderFlowId);
      expect((await contenderStore.get(userId, ownerFlowId))?.user_code).toBe("");
    } finally {
      const keys = await redis.keys(`provider-subscription:device-flow:user:${userId}:*`);
      if (keys.length) await redis.del(...keys);
    }
  });

  test("a lost startup owner never creates a cleanup fence over its contender", async () => {
    if (redis.status === "wait") await redis.connect();
    const userId = randomUUID();
    const ownerFlowId = randomUUID();
    const contenderFlowId = randomUUID();
    const laterFlowId = randomUUID();
    const activeRedisKey = `provider-subscription:device-flow:user:${userId}:active:codex`;
    const contenderStore = createProviderDeviceFlowStore(redis);
    const ownerStore = createProviderDeviceFlowStore(redis, {
      beforePromote: async () => {
        await redis.del(activeRedisKey);
        expect(await contenderStore.claimStarting(userId, "codex", contenderFlowId)).toBeTrue();
      },
    });
    try {
      expect(await ownerStore.claimStarting(userId, "codex", ownerFlowId)).toBeTrue();
      await expect(
        ownerStore.start({
          userId,
          flowId: ownerFlowId,
          provider: "codex",
          verificationUrl: "https://auth.openai.com/device",
          userCode: "OWNER-CODE",
          expiresInSeconds: 60,
        }),
      ).rejects.toThrow("Provider device flow claim was lost");

      expect(await redis.get(activeRedisKey)).toBe(contenderFlowId);
      expect(await contenderStore.getActive(userId, "codex")).toMatchObject({
        flow_id: contenderFlowId,
        status: "pending",
        error_code: null,
      });

      await contenderStore.releaseClaim(userId, "codex", contenderFlowId);
      expect(await contenderStore.claimStarting(userId, "codex", laterFlowId)).toBeTrue();
    } finally {
      const keys = await redis.keys(`provider-subscription:device-flow:user:${userId}:*`);
      if (keys.length) await redis.del(...keys);
    }
  });
});
