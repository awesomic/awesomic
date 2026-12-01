import { describe, expect, it } from "bun:test";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { createSandboxBrokerDeps } from "../sandbox-broker-deps.ts";

// Construction touches no I/O — the helpers only capture pool/redis and return
// functions — so bare stubs are enough to exercise the wiring/gating.
const pool = {} as Pool;
const redis = {} as Redis;

describe("createSandboxBrokerDeps", () => {
  it("gates the sbx_ accounting/admission pieces OFF when the sandbox broker is disabled", () => {
    const d = createSandboxBrokerDeps({ pool, redis, sandboxBrokerEnabled: false, checkQuota: undefined, env: {} });
    expect(d.recordSandboxLlmUsage).toBeUndefined();
    // The deployment-independent media/policy wiring is always present.
    expect(typeof d.resolveOpenRouterMediaPolicy).toBe("function");
    expect(typeof d.admitOpenRouterImageRequest).toBe("function");
    expect(typeof d.observeBrokeredMediaSpend).toBe("function");
  });

  it("wires the sbx_ accounting/admission pieces ON when the sandbox broker is enabled", () => {
    const d = createSandboxBrokerDeps({ pool, redis, sandboxBrokerEnabled: true, checkQuota: undefined, env: {} });
    expect(d.recordSandboxLlmUsage).toBeDefined();
  });

  it("parses only the anthropic body-size cap from env", () => {
    const off = createSandboxBrokerDeps({ pool, redis, sandboxBrokerEnabled: true, checkQuota: undefined, env: {} });
    expect(off.anthropicMaxRequestBytes).toBe(0);

    const on = createSandboxBrokerDeps({
      pool,
      redis,
      sandboxBrokerEnabled: true,
      checkQuota: undefined,
      env: {
        SANDBOX_ANTHROPIC_MAX_REQUEST_BYTES: "1048576",
      },
    });
    expect(on.anthropicMaxRequestBytes).toBe(1_048_576);
  });

  it("returns readonly openrouter media model id lists", () => {
    const d = createSandboxBrokerDeps({ pool, redis, sandboxBrokerEnabled: true, checkQuota: undefined, env: {} });
    expect(Array.isArray(d.openRouterImageModelIds)).toBe(true);
    expect(Array.isArray(d.openRouterVideoModelIds)).toBe(true);
  });
});
