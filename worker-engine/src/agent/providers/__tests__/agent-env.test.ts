import { describe, expect, test } from "bun:test";
import { replaceStoredServerProviderKeys, withStoredServerProviderKeys } from "@/shared/server-provider-keys.ts";
import { agentProcessEnv, agentProcessEnvForAuth } from "../agent-env.ts";
import { opencodeProcessEnv } from "../opencode/adapter.ts";

describe("agentProcessEnv", () => {
  test("does not forward database, master secret, or unrelated provider keys to Codex", () => {
    const env = agentProcessEnv(
      {
        PATH: "/usr/bin",
        HOME: "/home/worker",
        CODEX_API_KEY: "codex-key",
        OPENAI_API_KEY: "openai-key",
        ANTHROPIC_API_KEY: "anthropic-key",
        OPENROUTER_API_KEY: "openrouter-key",
        DATABASE_URL: "postgresql://worker:secret@db/app",
        POSTGRES_PASSWORD: "postgres-password",
        SOMIC_SECRET_ENC_KEY: "master-key",
        FIGMA_PAT_ENC_KEY: "figma-master-key",
        EXPORT_HANDOFF_SECRET: "handoff-secret",
        STRIPE_SECRET_KEY: "stripe-secret",
        SPACES_ENDPOINT: "https://nyc3.spaces.example.test",
        SPACES_BUCKET: "studio-project-files",
        SPACES_REGION: "nyc3",
        SPACES_KEY: "spaces-access-key",
        SPACES_SECRET: "spaces-secret-key",
        REDIS_URL: "redis://redis:6379",
      },
      "codex",
    );

    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/worker",
      CODEX_API_KEY: "codex-key",
      OPENAI_API_KEY: "openai-key",
    });
  });

  test("does not forward database, master secret, or unrelated provider keys to Claude", () => {
    const env = agentProcessEnv(
      {
        PATH: "/usr/bin",
        ANTHROPIC_API_KEY: "anthropic-key",
        CODEX_API_KEY: "codex-key",
        OPENAI_API_KEY: "openai-key",
        OPENROUTER_API_KEY: "openrouter-key",
        DATABASE_URL: "postgresql://worker:secret@db/app",
        SOMIC_SECRET_ENC_KEY: "master-key",
        SPACES_KEY: "spaces-access-key",
        SPACES_SECRET: "spaces-secret-key",
        REDIS_URL: "redis://redis:6379",
      },
      "claude",
    );

    expect(env).toEqual({
      PATH: "/usr/bin",
      ANTHROPIC_API_KEY: "anthropic-key",
    });
  });

  test("forwards only CURSOR_API_KEY to the cursor-agent child, stripping admin key + other secrets (§4 #26)", () => {
    const env = agentProcessEnv(
      {
        PATH: "/usr/bin",
        HOME: "/home/worker",
        CURSOR_API_KEY: "cursor-user-key",
        CURSOR_ADMIN_API_KEY: "cursor-admin-key",
        ANTHROPIC_API_KEY: "anthropic-key",
        OPENAI_API_KEY: "openai-key",
        DATABASE_URL: "postgresql://worker:secret@db/app",
        VERCEL_TOKEN: "vercel-token",
        SOMIC_SECRET_ENC_KEY: "master-key",
        SPACES_SECRET: "spaces-secret-key",
      },
      "cursor",
    );

    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/worker",
      CURSOR_API_KEY: "cursor-user-key",
    });
    // The admin key (host-side spend/cap) must never reach the agent subprocess.
    expect(env).not.toHaveProperty("CURSOR_ADMIN_API_KEY");
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(env).not.toHaveProperty("DATABASE_URL");
    expect(env).not.toHaveProperty("VERCEL_TOKEN");
  });

  test("does not forward any real upstream key to OpenCode", () => {
    const env = agentProcessEnv(
      {
        PATH: "/usr/bin",
        ZAI_API_KEY: "zai-key",
        Z_AI_API_KEY: "z-ai-key",
        OPENROUTER_API_KEY: "openrouter-key",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        CODEX_API_KEY: "codex-key",
        ANTHROPIC_API_KEY: "anthropic-key",
        SPACES_KEY: "spaces-access-key",
        SPACES_SECRET: "spaces-secret-key",
        DATABASE_URL: "postgresql://worker:secret@db/app",
      },
      "opencode",
    );

    expect(env).toEqual({
      PATH: "/usr/bin",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
    });
  });

  test("allows call-site extras after the allowlist is applied", () => {
    expect(agentProcessEnv({ DATABASE_URL: "postgresql://db" }, "codex", { CODEX_HOME: "/tmp/codex-home" })).toEqual({
      CODEX_HOME: "/tmp/codex-home",
    });
  });

  // IS_SANDBOX tells the Claude CLI it is already confined, which is only true
  // for the in-sandbox spawn. It is deliberately NOT allowlisted, so a host
  // value can never inherit into a provider process — only the sandbox call site
  // may declare it, as an explicit extra.
  test("does not inherit IS_SANDBOX from the host env for Claude", () => {
    expect(agentProcessEnv({ PATH: "/usr/bin", IS_SANDBOX: "1" }, "claude")).toEqual({ PATH: "/usr/bin" });
    expect(agentProcessEnv({ PATH: "/usr/bin", IS_SANDBOX: "0" }, "claude", { IS_SANDBOX: "1" })).toEqual({
      PATH: "/usr/bin",
      IS_SANDBOX: "1",
    });
  });

  test("never forwards Spaces bucket credentials, even through call-site extras", () => {
    const env = agentProcessEnv(
      {
        PATH: "/usr/bin",
        SPACES_ENDPOINT: "https://nyc3.spaces.example.test",
        SPACES_KEY: "spaces-access-key",
      },
      "codex",
      {
        CODEX_HOME: "/tmp/codex-home",
        SPACES_SECRET: "spaces-secret-key",
      },
    );

    expect(env).toEqual({ PATH: "/usr/bin", CODEX_HOME: "/tmp/codex-home" });
  });

  // Regression for #2208: every provider's agent writes and runs scripts that
  // may call Playwright directly, not only through the browser/quality MCP
  // servers (which already receive this on their own subprocess env). The
  // value is a path to baked, pre-installed browser binaries, not a secret,
  // so it belongs in the shared base allowlist rather than duplicated per
  // provider.
  //
  // Scope: this covers the HOST process env filter only. Each sandbox spawn env
  // is built independently — three from an explicit call-site literal and
  // opencode's from a strict allowlist — so the four provider adapter tests
  // (`exposes the baked Playwright browsers path...`) are what prove the value
  // actually reaches an in-sandbox CLI.
  for (const provider of ["claude", "codex", "cursor", "opencode"] as const) {
    test(`forwards PLAYWRIGHT_BROWSERS_PATH to the ${provider} agent process`, () => {
      const env = agentProcessEnv({ PATH: "/usr/bin", PLAYWRIGHT_BROWSERS_PATH: "/opt/somic-pw" }, provider);
      expect(env.PLAYWRIGHT_BROWSERS_PATH).toBe("/opt/somic-pw");
    });
  }
});

describe("agentProcessEnvForAuth — custom_proxy", () => {
  const CLAUDE_PROXY = {
    source: "custom_proxy",
    provider: "claude",
    baseUrl: "https://proxy.example.com",
    token: "proxy-secret-token-1234",
    redactionValues: ["proxy-secret-token-1234"],
  } as const;
  const CODEX_PROXY = { ...CLAUDE_PROXY, provider: "codex" } as const;

  test("keeps the call-site proxy vars for Claude and drops the platform credential without the personal scrub", () => {
    const env = agentProcessEnvForAuth(
      {
        PATH: "/usr/bin",
        ANTHROPIC_API_KEY: "anthropic-platform-key",
        ANTHROPIC_CUSTOM_HEADERS: "x-host: leak",
        CLAUDE_CODE_OAUTH_TOKEN: "host-oauth",
      },
      "claude",
      CLAUDE_PROXY,
      { ANTHROPIC_BASE_URL: CLAUDE_PROXY.baseUrl, ANTHROPIC_AUTH_TOKEN: CLAUDE_PROXY.token, CLAUDE_CONFIG_DIR: "/cfg" },
    );
    expect(env).toEqual({
      PATH: "/usr/bin",
      ANTHROPIC_BASE_URL: "https://proxy.example.com",
      ANTHROPIC_AUTH_TOKEN: "proxy-secret-token-1234",
      CLAUDE_CONFIG_DIR: "/cfg",
    });
  });

  test("keeps the call-site OPENAI_API_KEY for Codex and drops the platform keys and broker base URL", () => {
    const env = agentProcessEnvForAuth(
      {
        PATH: "/usr/bin",
        CODEX_API_KEY: "codex-platform-key",
        OPENAI_API_KEY: "openai-platform-key",
        OPENAI_BASE_URL: "https://broker.example/proxy/openai",
        CODEX_HOME: "/state/.codex",
      },
      "codex",
      CODEX_PROXY,
      { OPENAI_API_KEY: CODEX_PROXY.token },
    );
    expect(env).toEqual({ PATH: "/usr/bin", CODEX_HOME: "/state/.codex", OPENAI_API_KEY: "proxy-secret-token-1234" });
  });

  test("rejects a proxy auth for the other provider", () => {
    expect(() => agentProcessEnvForAuth({}, "codex", CLAUDE_PROXY)).toThrow("Provider auth input mismatch");
  });

  // Certificate validation on the proxy hostname is what stops a rebound address
  // from receiving the bearer token, so any variable that could switch it off or
  // move the trust anchor must never reach a custom-proxy child. None of these is
  // in the allowlist; this asserts a poisoned worker environment stays out.
  test("never forwards a variable that would weaken certificate validation", () => {
    const poisoned = {
      PATH: "/usr/bin",
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
      OPENSSL_CONF: "/tmp/evil.cnf",
      CURL_CA_BUNDLE: "/tmp/evil.pem",
      REQUESTS_CA_BUNDLE: "/tmp/evil.pem",
      HTTPS_PROXY: "http://127.0.0.1:8080",
      HTTP_PROXY: "http://127.0.0.1:8080",
    };
    for (const [provider, auth] of [
      ["claude", CLAUDE_PROXY],
      ["codex", CODEX_PROXY],
    ] as const) {
      const env = agentProcessEnvForAuth(poisoned, provider, auth);
      expect(env).toEqual({ PATH: "/usr/bin" });
    }
  });
});

describe("a key saved in Settings reaches a child only where the env key would", () => {
  const STORED = {
    anthropic: "stored-anthropic-synthetic",
    openai: "stored-openai-synthetic",
    openrouter: "stored-openrouter-synthetic",
  } as const;
  const sourceWithStored = (env: Record<string, string> = { PATH: "/bin" }) => {
    replaceStoredServerProviderKeys(STORED);
    try {
      return withStoredServerProviderKeys(env);
    } finally {
      replaceStoredServerProviderKeys({});
    }
  };

  test("Claude gets only the Anthropic key, Codex only the OpenAI key, OpenCode none", () => {
    const source = sourceWithStored();
    const claude = agentProcessEnv(source, "claude");
    expect(claude.ANTHROPIC_API_KEY).toBe(STORED.anthropic);
    expect(claude.OPENAI_API_KEY).toBeUndefined();
    expect(claude.OPENROUTER_API_KEY).toBeUndefined();
    const codex = agentProcessEnv(source, "codex");
    expect(codex.OPENAI_API_KEY).toBe(STORED.openai);
    expect(codex.ANTHROPIC_API_KEY).toBeUndefined();
    expect(codex.OPENROUTER_API_KEY).toBeUndefined();
    const opencode = opencodeProcessEnv(source);
    expect(opencode.OPENROUTER_API_KEY).toBeUndefined();
    expect(opencode.ANTHROPIC_API_KEY).toBeUndefined();
    expect(opencode.OPENAI_API_KEY).toBeUndefined();
    const cursor = agentProcessEnv(source, "cursor");
    expect(Object.values(cursor)).not.toContain(STORED.anthropic);
    expect(Object.values(cursor)).not.toContain(STORED.openai);
    expect(Object.values(cursor)).not.toContain(STORED.openrouter);
  });

  test("an env key still wins over the stored one", () => {
    const claude = agentProcessEnv(sourceWithStored({ ANTHROPIC_API_KEY: "env-anthropic" }), "claude");
    expect(claude.ANTHROPIC_API_KEY).toBe("env-anthropic");
  });

  test("custom-proxy and personal-plan turns scrub the stored key like the env key", () => {
    const source = sourceWithStored();
    const proxy = { baseUrl: "https://proxy.example.com", token: "proxy-token", redactionValues: [] };
    expect(
      agentProcessEnvForAuth(source, "claude", { source: "custom_proxy", provider: "claude", ...proxy })
        .ANTHROPIC_API_KEY,
    ).toBeUndefined();
    expect(
      agentProcessEnvForAuth(source, "codex", { source: "custom_proxy", provider: "codex", ...proxy }).OPENAI_API_KEY,
    ).toBeUndefined();
    expect(
      agentProcessEnvForAuth(source, "claude", {
        source: "user_subscription",
        provider: "claude",
        providerEnv: { CLAUDE_CODE_OAUTH_TOKEN: "oauth-synthetic" },
        redactionValues: [],
      }).ANTHROPIC_API_KEY,
    ).toBeUndefined();
    expect(
      agentProcessEnvForAuth(source, "codex", {
        source: "user_subscription",
        provider: "codex",
        providerEnv: { CODEX_HOME: "/tmp/codex-personal" },
        redactionValues: [],
      }).OPENAI_API_KEY,
    ).toBeUndefined();
  });
});
