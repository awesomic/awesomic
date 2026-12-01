import { describe, expect, test } from "bun:test";
import { agentProcessEnvForAuth } from "@/agent/providers/agent-env.ts";
import { CLAUDE_SUBSCRIPTION_TOKEN_FILE_ENV } from "@/agent/providers/provider.ts";
import {
  PROVIDER_AUTH_STAGING_FAKE_COMMAND_ENV,
  PROVIDER_AUTH_STAGING_FAKE_EXPECTED_HASH_ENV,
  PROVIDER_AUTH_STAGING_FAKE_MODE_ENV,
  PROVIDER_AUTH_STAGING_FAKE_PROVIDER_ENV,
} from "../staging-fake-provider.ts";

const WORKER_SECRETS = {
  DATABASE_URL: "postgres://synthetic",
  VERCEL_TOKEN: "vercel-synthetic",
  SOMIC_SECRET_ENC_KEY: "encryption-synthetic",
};

describe("personal provider process env", () => {
  test("pins the Claude subscription token-file env contract", () => {
    expect(CLAUDE_SUBSCRIPTION_TOKEN_FILE_ENV).toBe("SOMIC_CLAUDE_CODE_OAUTH_TOKEN_FILE");
  });

  test("Claude receives only setup-token auth and no platform/worker credential", () => {
    const env = agentProcessEnvForAuth(
      {
        ...WORKER_SECRETS,
        PATH: "/usr/bin",
        ANTHROPIC_API_KEY: "platform-key",
        ANTHROPIC_AUTH_TOKEN: "platform-token",
        ANTHROPIC_BASE_URL: "https://broker.example",
      },
      "claude",
      {
        source: "user_subscription",
        provider: "claude",
        providerEnv: { CLAUDE_CODE_OAUTH_TOKEN: "synthetic-setup-token" },
        redactionValues: ["synthetic-setup-token"],
      },
    );
    expect(env).toEqual({ PATH: "/usr/bin", CLAUDE_CODE_OAUTH_TOKEN: "synthetic-setup-token" });
  });

  test("remote Claude receives only the named token-file path, never the token value", () => {
    const tokenFile = "/tmp/awesomic-provider-auth/scope/generation/claude-setup-token";
    const env = agentProcessEnvForAuth({ ...WORKER_SECRETS, CLAUDE_CODE_OAUTH_TOKEN: "platform-token" }, "claude", {
      source: "user_subscription",
      provider: "claude",
      providerEnv: {
        [CLAUDE_SUBSCRIPTION_TOKEN_FILE_ENV]: tokenFile,
        HOME: "/tmp/awesomic-provider-auth/scope/generation",
        CLAUDE_CONFIG_DIR: "/tmp/awesomic-provider-auth/scope/generation/.claude",
      },
      redactionValues: ["synthetic-setup-token"],
    });

    expect(env).toEqual({
      [CLAUDE_SUBSCRIPTION_TOKEN_FILE_ENV]: tokenFile,
      HOME: "/tmp/awesomic-provider-auth/scope/generation",
      CLAUDE_CONFIG_DIR: "/tmp/awesomic-provider-auth/scope/generation/.claude",
    });
    expect(JSON.stringify(env)).not.toContain("synthetic-setup-token");
  });

  test("personal Claude replaces the worker home and config with the materialized auth home", () => {
    const env = agentProcessEnvForAuth({ HOME: "/worker/operator", PATH: "/usr/bin" }, "claude", {
      source: "user_subscription",
      provider: "claude",
      providerEnv: {
        CLAUDE_CODE_OAUTH_TOKEN: "synthetic-setup-token",
        HOME: "/private/claude",
        CLAUDE_CONFIG_DIR: "/private/claude/.claude",
      },
      redactionValues: ["synthetic-setup-token"],
    });

    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/private/claude",
      CLAUDE_CONFIG_DIR: "/private/claude/.claude",
      CLAUDE_CODE_OAUTH_TOKEN: "synthetic-setup-token",
    });
  });

  test("Codex receives only file-backed auth and no platform/worker credential", () => {
    const env = agentProcessEnvForAuth(
      {
        ...WORKER_SECRETS,
        PATH: "/usr/bin",
        CODEX_API_KEY: "platform-key",
        OPENAI_API_KEY: "platform-openai-key",
        OPENAI_BASE_URL: "https://broker.example",
      },
      "codex",
      {
        source: "user_subscription",
        provider: "codex",
        providerEnv: { CODEX_HOME: "/private/codex" },
        redactionValues: ["synthetic-codex-token"],
      },
    );
    expect(env).toEqual({ PATH: "/usr/bin", CODEX_HOME: "/private/codex" });
  });

  test("legacy staging controls cannot select a provider executable", () => {
    const env = agentProcessEnvForAuth(WORKER_SECRETS, "codex", {
      source: "user_subscription",
      provider: "codex",
      providerEnv: {
        CODEX_HOME: "/private/codex",
        [PROVIDER_AUTH_STAGING_FAKE_COMMAND_ENV]: "/private/codex/staging-fake-provider.ts",
        [PROVIDER_AUTH_STAGING_FAKE_EXPECTED_HASH_ENV]: "a".repeat(64),
        [PROVIDER_AUTH_STAGING_FAKE_PROVIDER_ENV]: "codex",
        [PROVIDER_AUTH_STAGING_FAKE_MODE_ENV]: "success",
        UNRELATED_PROVIDER_VALUE: "must-not-pass",
      },
      redactionValues: ["synthetic-codex-token"],
    });

    expect(env).toEqual({ CODEX_HOME: "/private/codex" });
  });

  test.each([
    ["studio Claude", "claude", { source: "studio" }, true, true],
    [
      "personal Claude",
      "claude",
      {
        source: "user_subscription",
        provider: "claude",
        providerEnv: { CLAUDE_CODE_OAUTH_TOKEN: "synthetic-setup-token" },
        redactionValues: ["synthetic-setup-token"],
      },
      false,
      true,
    ],
    ["studio Codex", "codex", { source: "studio" }, true, true],
    [
      "personal Codex",
      "codex",
      {
        source: "user_subscription",
        provider: "codex",
        providerEnv: { CODEX_HOME: "/private/codex" },
        redactionValues: ["synthetic-codex-token"],
      },
      true,
      false,
    ],
  ] as const)("preserves safe explicit extras for %s while keeping personal platform credentials isolated", (_name, provider, auth, keepsAnthropicExtra, keepsOpenAiExtra) => {
    const env = agentProcessEnvForAuth(WORKER_SECRETS, provider, auth, {
      EXPLICIT_CUSTOM_VALUE: "custom",
      MCP_PROXY_PORT: "4317",
      SOMIC_SANDBOX_PROXY_TOKEN: "sandbox-token",
      ANTHROPIC_API_KEY: "explicit-anthropic",
      OPENAI_API_KEY: "explicit-openai",
      SPACES_PRIVATE_TOKEN: "denied",
    });

    expect(env.EXPLICIT_CUSTOM_VALUE).toBe("custom");
    expect(env.MCP_PROXY_PORT).toBe("4317");
    expect(env.SOMIC_SANDBOX_PROXY_TOKEN).toBe("sandbox-token");
    expect(env.ANTHROPIC_API_KEY).toBe(keepsAnthropicExtra ? "explicit-anthropic" : undefined);
    expect(env.OPENAI_API_KEY).toBe(keepsOpenAiExtra ? "explicit-openai" : undefined);
    expect(env.SPACES_PRIVATE_TOKEN).toBeUndefined();
  });
});
