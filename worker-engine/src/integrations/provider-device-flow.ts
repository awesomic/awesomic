import type Redis from "ioredis";
import {
  CODEX_DEVICE_VERIFICATION_ORIGIN,
  ProviderSubscriptionErrorCode,
  type ProviderSubscriptionProvider,
} from "./provider-subscription-contract.ts";

/** The reasons a device flow may end in `error`; anything else read back from Redis is rejected. */
export const PROVIDER_DEVICE_FLOW_ERROR_CODES = [
  ProviderSubscriptionErrorCode.DeviceFlowUnavailable,
  ProviderSubscriptionErrorCode.TeamProviderBlocked,
] as const satisfies readonly ProviderSubscriptionErrorCode[];
export type ProviderDeviceFlowErrorCode = (typeof PROVIDER_DEVICE_FLOW_ERROR_CODES)[number];

export const PROVIDER_DEVICE_FLOW_TTL_SECONDS = 10 * 60;
export const PROVIDER_DEVICE_FLOW_TERMINAL_TTL_SECONDS = 5 * 60;
export const PROVIDER_DEVICE_FLOW_STARTUP_TTL_SECONDS = 60;
export const PROVIDER_DEVICE_FLOW_POLL_INTERVAL_MS = 2_000;
const FLOW_PREFIX = "provider-subscription:device-flow";

export type ProviderDeviceFlowStatus = "pending" | "completed" | "cancelled" | "expired" | "error";

export interface ProviderDeviceFlowState {
  flow_id: string;
  provider: ProviderSubscriptionProvider;
  status: ProviderDeviceFlowStatus;
  verification_url: string;
  user_code: string;
  expires_at: number;
  poll_interval_ms: number;
  error_code: ProviderDeviceFlowErrorCode | null;
}

export type ProviderDeviceFlowRedis = Pick<Redis, "get" | "set" | "del" | "eval">;

const RELEASE_ACTIVE_FLOW_SCRIPT = `
  if redis.call("GET", KEYS[1]) == ARGV[1] then
    return redis.call("DEL", KEYS[1])
  end
  return 0
`;

const CLAIM_STARTING_FLOW_SCRIPT = `
  if redis.call("EXISTS", KEYS[1]) == 1 then return 0 end
  redis.call("SET", KEYS[1], ARGV[1], "EX", ARGV[3])
  redis.call("SET", KEYS[2], ARGV[2], "EX", ARGV[3])
  return 1
`;

const PROMOTE_STARTING_FLOW_SCRIPT = `
  if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
  redis.call("SET", KEYS[2], ARGV[2], "EX", ARGV[3])
  redis.call("SET", KEYS[1], ARGV[1], "EX", ARGV[3])
  return 1
`;

function flowKey(userId: string, flowId: string): string {
  return `${FLOW_PREFIX}:user:${userId}:flow:${flowId}`;
}

function activeKey(userId: string, provider: ProviderSubscriptionProvider): string {
  return `${FLOW_PREFIX}:user:${userId}:active:${provider}`;
}

function isTrustedVerificationUrl(value: string): boolean {
  try {
    return new URL(value).origin === CODEX_DEVICE_VERIFICATION_ORIGIN;
  } catch {
    return false;
  }
}

function parseFlow(raw: string | null): ProviderDeviceFlowState | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<ProviderDeviceFlowState>;
    if (
      typeof value.flow_id !== "string" ||
      (value.provider !== "claude" && value.provider !== "codex") ||
      !["pending", "completed", "cancelled", "expired", "error"].includes(value.status ?? "") ||
      typeof value.verification_url !== "string" ||
      !isTrustedVerificationUrl(value.verification_url) ||
      typeof value.user_code !== "string" ||
      !/^[A-Z0-9-]*$/i.test(value.user_code) ||
      typeof value.expires_at !== "number" ||
      !Number.isFinite(value.expires_at) ||
      value.poll_interval_ms !== PROVIDER_DEVICE_FLOW_POLL_INTERVAL_MS ||
      (value.error_code !== null &&
        !(PROVIDER_DEVICE_FLOW_ERROR_CODES as readonly unknown[]).includes(value.error_code))
    ) {
      return null;
    }
    return value as ProviderDeviceFlowState;
  } catch {
    return null;
  }
}

export function createProviderDeviceFlowStore(
  redis: ProviderDeviceFlowRedis,
  deps: { now?: () => number; beforePromote?: (flowId: string) => Promise<void> } = {},
) {
  const now = deps.now ?? Date.now;

  async function write(userId: string, state: ProviderDeviceFlowState, ttlSeconds: number) {
    await redis.set(flowKey(userId, state.flow_id), JSON.stringify(state), "EX", ttlSeconds);
    return state;
  }

  async function releaseClaim(userId: string, provider: ProviderSubscriptionProvider, flowId: string): Promise<void> {
    await redis.eval(RELEASE_ACTIVE_FLOW_SCRIPT, 1, activeKey(userId, provider), flowId);
  }

  async function claimStarting(
    userId: string,
    provider: ProviderSubscriptionProvider,
    flowId: string,
  ): Promise<boolean> {
    const provisional: ProviderDeviceFlowState = {
      flow_id: flowId,
      provider,
      status: "pending",
      verification_url: `${CODEX_DEVICE_VERIFICATION_ORIGIN}/device`,
      user_code: "",
      expires_at: now() + PROVIDER_DEVICE_FLOW_STARTUP_TTL_SECONDS * 1_000,
      poll_interval_ms: PROVIDER_DEVICE_FLOW_POLL_INTERVAL_MS,
      error_code: null,
    };
    const result = await redis.eval(
      CLAIM_STARTING_FLOW_SCRIPT,
      2,
      activeKey(userId, provider),
      flowKey(userId, flowId),
      flowId,
      JSON.stringify(provisional),
      PROVIDER_DEVICE_FLOW_STARTUP_TTL_SECONDS,
    );
    return result === 1;
  }

  async function get(userId: string, flowId: string): Promise<ProviderDeviceFlowState | null> {
    const state = parseFlow(await redis.get(flowKey(userId, flowId)));
    if (!state) return null;
    if (state.status === "pending" && state.expires_at <= now()) {
      const expired = { ...state, status: "expired" as const, user_code: "" };
      await write(userId, expired, PROVIDER_DEVICE_FLOW_TERMINAL_TTL_SECONDS);
      return expired;
    }
    return state;
  }

  async function cancel(userId: string, flowId: string): Promise<ProviderDeviceFlowState | null> {
    const state = await get(userId, flowId);
    if (!state || state.status !== "pending") return state;
    const cancelled = { ...state, status: "cancelled" as const, user_code: "", error_code: null };
    await write(userId, cancelled, PROVIDER_DEVICE_FLOW_TERMINAL_TTL_SECONDS);
    await releaseClaim(userId, state.provider, flowId);
    return cancelled;
  }

  async function start(input: {
    userId: string;
    flowId: string;
    provider: ProviderSubscriptionProvider;
    verificationUrl: string;
    userCode: string;
    expiresInSeconds: number;
  }): Promise<ProviderDeviceFlowState> {
    if (
      input.provider !== "codex" ||
      !isTrustedVerificationUrl(input.verificationUrl) ||
      !/^[A-Z0-9-]+$/i.test(input.userCode) ||
      !Number.isFinite(input.expiresInSeconds)
    ) {
      throw new Error("Invalid provider device flow state");
    }
    const ttl = Math.max(1, Math.min(PROVIDER_DEVICE_FLOW_TTL_SECONDS, Math.floor(input.expiresInSeconds)));
    const state: ProviderDeviceFlowState = {
      flow_id: input.flowId,
      provider: input.provider,
      status: "pending",
      verification_url: input.verificationUrl,
      user_code: input.userCode,
      expires_at: now() + ttl * 1_000,
      poll_interval_ms: PROVIDER_DEVICE_FLOW_POLL_INTERVAL_MS,
      error_code: null,
    };
    await deps.beforePromote?.(input.flowId);
    const promoted = await redis.eval(
      PROMOTE_STARTING_FLOW_SCRIPT,
      2,
      activeKey(input.userId, input.provider),
      flowKey(input.userId, input.flowId),
      input.flowId,
      JSON.stringify(state),
      ttl,
    );
    if (promoted !== 1) throw new Error("Provider device flow claim was lost");
    return state;
  }

  async function getActive(userId: string, provider: ProviderSubscriptionProvider) {
    const flowId = await redis.get(activeKey(userId, provider));
    if (!flowId) return null;
    const state = await get(userId, flowId);
    if (state) return state;
    return {
      flow_id: flowId,
      provider,
      status: "pending" as const,
      verification_url: `${CODEX_DEVICE_VERIFICATION_ORIGIN}/device`,
      user_code: "",
      expires_at: now() + PROVIDER_DEVICE_FLOW_STARTUP_TTL_SECONDS * 1_000,
      poll_interval_ms: PROVIDER_DEVICE_FLOW_POLL_INTERVAL_MS,
      error_code: null,
    };
  }

  async function complete(userId: string, flowId: string): Promise<ProviderDeviceFlowState | null> {
    const state = await get(userId, flowId);
    if (!state || state.status !== "pending") return state;
    const completed = { ...state, status: "completed" as const, user_code: "" };
    await write(userId, completed, PROVIDER_DEVICE_FLOW_TERMINAL_TTL_SECONDS);
    await releaseClaim(userId, state.provider, flowId);
    return completed;
  }

  async function fail(
    userId: string,
    flowId: string,
    errorCode: ProviderDeviceFlowErrorCode = ProviderSubscriptionErrorCode.DeviceFlowUnavailable,
  ): Promise<ProviderDeviceFlowState | null> {
    const state = await get(userId, flowId);
    if (!state || state.status !== "pending") return state;
    const failed = {
      ...state,
      status: "error" as const,
      user_code: "",
      error_code: errorCode,
    };
    await write(userId, failed, PROVIDER_DEVICE_FLOW_TERMINAL_TTL_SECONDS);
    await releaseClaim(userId, state.provider, flowId);
    return failed;
  }

  return { cancel, claimStarting, complete, fail, get, getActive, releaseClaim, start };
}

export type ProviderDeviceFlowStore = ReturnType<typeof createProviderDeviceFlowStore>;
