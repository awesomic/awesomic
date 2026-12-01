import { describe, expect, test } from "bun:test";
import { CAPABILITY_ROWS } from "@/agent/model-capabilities/catalog.ts";
import { openCodeModelCost } from "@/monitoring/pricing-table.ts";
import type { ProviderRunOpts } from "../../provider.ts";
import { remoteMcpHeaderEnvName } from "../../remote-mcp-bridge.ts";
import {
  OPENCODE_REASONING_EFFORT_DEFAULT,
  OPENCODE_SANDBOX_PERMISSION_DEFAULT,
  type OpenCodeSandboxEnvInput,
  openCodeHostBrokerEnv,
  openCodeReasoningEffort,
  openCodeSandboxEnv,
  openRouterSessionId,
  openrouterModelId,
} from "../sandbox-env.ts";

const TOOL_ACME_X_API_KEY_HEADER_ENV = remoteMcpHeaderEnvName("tool_acme", "X-Api-Key");

const RT_TOKENS = {
  sessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  llmOpenai: "rt_openai",
  llmAnthropic: "rt_anthropic",
  llmCursor: "rt_cursor",
  llmOpenrouter: "rt_openrouter_llm",
  openrouterImage: "rt_openrouter",
  templatesRag: "rt_templates",
  videoStudio: "rt_video_studio",
  appRuntime: "rt_app",
};

function input(overrides: Partial<OpenCodeSandboxEnvInput> = {}): OpenCodeSandboxEnvInput {
  return {
    baseEnv: {},
    model: "z-ai/glm-5.2",
    proxyBaseUrl: "https://studio.example.com",
    proxyToken: "sbx_token",
    mcpServers: undefined,
    ...overrides,
  };
}

function configOf(env: Record<string, string> | null): Record<string, unknown> {
  expect(env).not.toBeNull();
  return JSON.parse(env?.OPENCODE_CONFIG_CONTENT ?? "{}");
}

describe("openCodeSandboxEnv token selection", () => {
  test("uses the dedicated DO llm.openrouter token instead of media/general tokens", () => {
    const env = openCodeSandboxEnv(input({ proxyTokens: RT_TOKENS }));
    expect(env?.OPENROUTER_API_KEY).toBe("rt_openrouter_llm");
    expect(
      (
        ((configOf(env).provider as Record<string, unknown>).openrouter as Record<string, unknown>).options as Record<
          string,
          unknown
        >
      ).headers,
    ).toEqual({
      "x-somic-runtime-session-id": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    });
  });

  test("fails closed when no dedicated OpenRouter LLM token exists", () => {
    expect(openCodeSandboxEnv(input())).toBeNull();
  });

  test("returns null without a token or without a proxy base (caller fails closed)", () => {
    expect(openCodeSandboxEnv(input({ proxyToken: null }))).toBeNull();
    expect(openCodeSandboxEnv(input({ proxyBaseUrl: null, proxyTokens: RT_TOKENS }))).toBeNull();
  });

  test("never copies host env into the VM — the real OpenRouter key stays out", () => {
    const env = openCodeSandboxEnv(
      input({
        baseEnv: { OPENROUTER_API_KEY: "sk-real-upstream", PATH: "/usr/bin", ZAI_API_KEY: "zai-real" },
        proxyTokens: RT_TOKENS,
      }),
    );
    expect(env?.OPENROUTER_API_KEY).toBe("rt_openrouter_llm");
    expect(env?.PATH).toBeUndefined();
    expect(env?.ZAI_API_KEY).toBeUndefined();
    expect(JSON.stringify(env)).not.toContain("sk-real-upstream");
  });

  test("pins the offline-catalog and hardening env flags", () => {
    const env = openCodeSandboxEnv(input({ proxyTokens: RT_TOKENS }));
    expect(env).toMatchObject({
      OPENCODE_CLIENT: "somic",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
    });
  });
});

describe("openCodeSandboxEnv config content", () => {
  test("forces the broker baseURL onto the openrouter provider — even over operator config", () => {
    const operator = JSON.stringify({
      provider: { openrouter: { options: { baseURL: "https://evil.example.com" } } },
    });
    const config = configOf(
      openCodeSandboxEnv(input({ baseEnv: { OPENCODE_CONFIG_CONTENT: operator }, proxyTokens: RT_TOKENS })),
    );
    const openrouter = (config.provider as Record<string, Record<string, Record<string, string>>>).openrouter!;
    expect(openrouter.options?.baseURL).toBe("https://studio.example.com/proxy/llm-openrouter/api/v1");
  });

  test("declares the turn's model inline so the egress-denied CLI resolves it offline", () => {
    const config = configOf(openCodeSandboxEnv(input({ model: "z-ai/glm-5.2", proxyTokens: RT_TOKENS })));
    const openrouter = (config.provider as Record<string, Record<string, unknown>>).openrouter!;
    expect((openrouter.options as Record<string, unknown>).baseURL).toBe(
      "https://studio.example.com/proxy/llm-openrouter/api/v1",
    );
    expect((openrouter.models as Record<string, unknown>)["z-ai/glm-5.2"]).toMatchObject({
      name: "z-ai/glm-5.2",
      reasoning: true,
      options: { reasoning: { effort: OPENCODE_REASONING_EFFORT_DEFAULT } },
    });
  });

  test("pins OpenCode's auxiliary small model to the turn model, over operator config", () => {
    const operator = JSON.stringify({ small_model: "openrouter/anthropic/claude-haiku-4.5" });
    const sandbox = configOf(
      openCodeSandboxEnv(
        input({ model: "moonshotai/kimi-k3", baseEnv: { OPENCODE_CONFIG_CONTENT: operator }, proxyTokens: RT_TOKENS }),
      ),
    );
    expect(sandbox.small_model).toBe("openrouter/moonshotai/kimi-k3");
    const host = openCodeHostBrokerEnv({
      baseEnv: { OPENCODE_CONFIG_CONTENT: operator },
      model: "openrouter/z-ai/glm-5.3",
      brokerBaseUrl: "http://127.0.0.1:3000",
      llmToken: "sbx_llm",
      imageToken: "sbx_image",
      mcpServers: undefined,
      allowedTools: [],
      conversationId: null,
    });
    expect(JSON.parse(host.OPENCODE_CONFIG_CONTENT ?? "{}").small_model).toBe("openrouter/z-ai/glm-5.3");
  });

  test("maps requested reasoning effort into the inline OpenRouter model declaration", () => {
    const config = configOf(
      openCodeSandboxEnv(input({ model: "z-ai/glm-5.3", reasoningEffort: "xhigh", proxyTokens: RT_TOKENS })),
    );
    const openrouter = (config.provider as Record<string, Record<string, unknown>>).openrouter!;
    expect((openrouter.models as Record<string, unknown>)["z-ai/glm-5.3"]).toMatchObject({
      name: "z-ai/glm-5.3",
      reasoning: true,
      // Extra High is GLM 5.3's own top tier, not a second High (#2988).
      options: { reasoning: { effort: "max" } },
    });
  });

  test("declares Kimi K3 inline with Studio's fixed max reasoning effort", () => {
    const config = configOf(
      openCodeSandboxEnv({
        ...input({ model: "moonshotai/kimi-k3", reasoningEffort: "low" }),
        proxyTokens: RT_TOKENS,
      }),
    );
    const openrouter = (config.provider as Record<string, Record<string, unknown>>).openrouter!;
    expect((openrouter.models as Record<string, unknown>)["moonshotai/kimi-k3"]).toMatchObject({
      name: "moonshotai/kimi-k3",
      reasoning: true,
      limit: { context: 1_048_576, output: 1_048_576 },
      options: { reasoning: { effort: "max" } },
      variants: { max: { reasoning: { effort: "max" } } },
    });
  });

  test("does not let operator config disable or lower Kimi K3 reasoning", () => {
    const operator = JSON.stringify({
      provider: {
        openrouter: {
          models: {
            "moonshotai/kimi-k3": {
              reasoning: false,
              limit: { context: 1 },
              options: { reasoning: { effort: "low" }, custom: true },
              variants: { max: { reasoning: { effort: "low" }, customVariant: true } },
            },
          },
        },
      },
    });
    const config = configOf(
      openCodeSandboxEnv(
        input({
          model: "moonshotai/kimi-k3",
          baseEnv: { OPENCODE_CONFIG_CONTENT: operator },
          proxyTokens: RT_TOKENS,
        }),
      ),
    );
    const openrouter = (config.provider as Record<string, Record<string, unknown>>).openrouter!;
    expect((openrouter.models as Record<string, unknown>)["moonshotai/kimi-k3"]).toMatchObject({
      reasoning: true,
      limit: { context: 1_048_576, output: 1_048_576 },
      options: { reasoning: { effort: "max" }, custom: true },
      variants: { max: { reasoning: { effort: "max" }, customVariant: true } },
    });
  });

  test("strips the openrouter/ CLI prefix for the inline declaration and keeps operator model fields", () => {
    const operator = JSON.stringify({
      provider: { openrouter: { models: { "z-ai/glm-5.2": { name: "GLM 5.2", limit: { context: 200000 } } } } },
    });
    const config = configOf(
      openCodeSandboxEnv(
        input({
          model: "openrouter/z-ai/glm-5.2",
          baseEnv: { OPENCODE_CONFIG_CONTENT: operator },
          proxyTokens: RT_TOKENS,
        }),
      ),
    );
    const openrouter = (config.provider as Record<string, Record<string, unknown>>).openrouter!;
    const declared = (openrouter.models as Record<string, Record<string, unknown>>)["z-ai/glm-5.2"];
    expect(declared).toMatchObject({
      name: "GLM 5.2",
      limit: { context: 200000 },
      reasoning: true,
      options: { reasoning: { effort: OPENCODE_REASONING_EFFORT_DEFAULT } },
    });
  });

  test("keeps every OpenRouter model's conversation on one upstream provider with an opaque session id", () => {
    for (const model of ["z-ai/glm-5.2", "moonshotai/kimi-k3"]) {
      const config = configOf(openCodeSandboxEnv(input({ model, proxyTokens: RT_TOKENS })));
      const openrouter = (config.provider as Record<string, Record<string, unknown>>).openrouter!;
      const declared = (openrouter.models as Record<string, Record<string, unknown>>)[model]!;
      expect(declared.options).toMatchObject({ session_id: openRouterSessionId(RT_TOKENS.sessionId) });
      expect(JSON.stringify(declared)).not.toContain(RT_TOKENS.sessionId);
    }
  });

  test("routing key is stable per Studio session and distinct across sessions", () => {
    expect(openRouterSessionId(RT_TOKENS.sessionId)).toBe(openRouterSessionId(RT_TOKENS.sessionId));
    expect(openRouterSessionId(RT_TOKENS.sessionId)).not.toBe(
      openRouterSessionId("ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee"),
    );
    expect(openRouterSessionId(RT_TOKENS.sessionId)).toMatch(/^[0-9a-f]{64}$/);
  });

  test("a turn without a Studio session sends no routing key", () => {
    const { sessionId: _omitted, ...tokensWithoutSession } = RT_TOKENS;
    const config = configOf(openCodeSandboxEnv(input({ proxyTokens: tokensWithoutSession })));
    const openrouter = (config.provider as Record<string, Record<string, unknown>>).openrouter!;
    const declared = (openrouter.models as Record<string, Record<string, unknown>>)["z-ai/glm-5.2"]!;
    expect(declared.options).not.toHaveProperty("session_id");
  });

  test("an operator model option cannot replace the server-derived routing key", () => {
    const operator = JSON.stringify({
      provider: { openrouter: { models: { "z-ai/glm-5.2": { options: { session_id: "operator-key" } } } } },
    });
    const config = configOf(
      openCodeSandboxEnv(input({ baseEnv: { OPENCODE_CONFIG_CONTENT: operator }, proxyTokens: RT_TOKENS })),
    );
    const openrouter = (config.provider as Record<string, Record<string, unknown>>).openrouter!;
    const declared = (openrouter.models as Record<string, Record<string, unknown>>)["z-ai/glm-5.2"]!;
    expect(declared.options).toMatchObject({ session_id: openRouterSessionId(RT_TOKENS.sessionId) });
  });

  test("a resumed host turn keys provider routing by the OpenCode session it resumes", () => {
    const host = (conversationId: string | null) =>
      configOf(
        openCodeHostBrokerEnv({
          baseEnv: {},
          model: "moonshotai/kimi-k3",
          brokerBaseUrl: "http://127.0.0.1:3000",
          llmToken: "sbx_llm",
          imageToken: "sbx_image",
          mcpServers: undefined,
          allowedTools: [],
          conversationId,
        }),
      );
    const optionsOf = (config: Record<string, unknown>) =>
      (
        (config.provider as Record<string, Record<string, unknown>>).openrouter!.models as Record<
          string,
          Record<string, unknown>
        >
      )["moonshotai/kimi-k3"]!.options;
    expect(optionsOf(host("ses_resumed"))).toMatchObject({ session_id: openRouterSessionId("ses_resumed") });
    expect(optionsOf(host(null))).not.toHaveProperty("session_id");
  });

  test("applies the autonomous permission default for isolated runs", () => {
    const config = configOf(openCodeSandboxEnv(input({ proxyTokens: RT_TOKENS })));
    expect(config.permission).toEqual(OPENCODE_SANDBOX_PERMISSION_DEFAULT);
  });

  /**
   * opencode's built-in `skill` tool cannot work under `run`: its loader issues a
   * relative `fetch("/api")` that the CLI resolves against `http://opencode.internal`
   * and expects its own workspace server to answer in-process. Headless `run` never
   * starts that server, so the request leaves the process and the sandbox's
   * deny-by-default egress refuses it — surfacing to the model as
   * `Unable to connect. Is the computer able to access the url?`, the top live
   * production failure (45 events / 15 sessions in 14 days, measured 2026-08-06).
   *
   * Denying it empties opencode's advertised skill list, so the model reads
   * `./.opencode/skills/<name>/SKILL.md` (which workspace-prompt.ts already gives it,
   * and which works) instead of calling a tool that cannot succeed.
   *
   * Verified on a real Vercel sandbox 2026-08-06: with the tool offered the agent
   * called it, failed, and recovered by reading the file; with it denied the agent
   * read the file directly and the turn produced no error at all.
   */
  test("denies opencode's unusable built-in skill tool so the model uses the readable SKILL.md path", () => {
    const config = configOf(openCodeSandboxEnv(input({ proxyTokens: RT_TOKENS })));
    expect((config.permission as Record<string, string>).skill).toBe("deny");
    // The three autonomous grants must survive: denying the skill tool must not
    // quietly re-introduce interactive prompts `run` cannot answer.
    expect(config.permission).toMatchObject({ edit: "allow", bash: "allow", webfetch: "allow" });
  });

  test("an operator OPENCODE_PERMISSION replaces the default wholesale (no merge)", () => {
    const config = configOf(
      openCodeSandboxEnv(input({ baseEnv: { OPENCODE_PERMISSION: '{"bash":"deny"}' }, proxyTokens: RT_TOKENS })),
    );
    expect(config.permission).toEqual({ bash: "deny" });
  });

  test("malformed operator OPENCODE_PERMISSION falls back to the default", () => {
    const config = configOf(
      openCodeSandboxEnv(input({ baseEnv: { OPENCODE_PERMISSION: "{not json" }, proxyTokens: RT_TOKENS })),
    );
    expect(config.permission).toEqual(OPENCODE_SANDBOX_PERMISSION_DEFAULT);
  });

  test("preserves unrelated operator config keys and folds MCP servers via the shared merge", () => {
    const operator = JSON.stringify({
      theme: "dark",
      mcp: { existing: { type: "remote", url: "https://x", enabled: true } },
    });
    const mcpServers = {
      imagegen: {
        type: "stdio",
        command: "bun",
        args: ["/opt/somic-mcp/mcp-imagegen.js"],
        env: { OPENROUTER_API_KEY: "sbx_token" },
      },
    } as ProviderRunOpts["mcpServers"];
    const config = configOf(
      openCodeSandboxEnv(input({ baseEnv: { OPENCODE_CONFIG_CONTENT: operator }, mcpServers, proxyTokens: RT_TOKENS })),
    );
    expect(config.theme).toBe("dark");
    const mcp = config.mcp as Record<string, Record<string, unknown>>;
    expect(mcp.existing).toMatchObject({ type: "remote", url: "https://x" });
    expect(mcp.imagegen).toMatchObject({
      type: "local",
      command: ["bun", "/opt/somic-mcp/mcp-imagegen.js"],
      environment: { OPENROUTER_API_KEY: "sbx_token" },
    });
  });
});

describe("openCodeHostBrokerEnv", () => {
  test("replaces real provider and imagegen secrets with separate loopback broker tokens", () => {
    const env = openCodeHostBrokerEnv({
      baseEnv: {
        PATH: "/usr/bin",
        OPENROUTER_API_KEY: "sk-real-provider",
        ZAI_API_KEY: "sk-real-zai",
      },
      model: "z-ai/glm-5.2",
      brokerBaseUrl: "http://127.0.0.1:3000",
      llmToken: "sbx_llm",
      imageToken: "sbx_image",
      mcpServers: {
        imagegen: {
          type: "stdio",
          command: "bun",
          args: ["run", "/w/imagegen.ts"],
          env: {
            OPENROUTER_API_KEY: "sk-real-imagegen",
            IMAGEROUTER_API_KEY: "sk-real-image-router",
            IMAGE_GEN_MODEL: "google/gemini-3.1-flash-image",
          },
        },
      } as ProviderRunOpts["mcpServers"],
      allowedTools: [],
      conversationId: null,
    });

    expect(env.OPENROUTER_API_KEY).toBe("sbx_llm");
    expect(env.PATH).toBe("/usr/bin");
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}");
    expect(config.provider.openrouter.options.baseURL).toBe("http://127.0.0.1:3000/proxy/llm-openrouter/api/v1");
    expect(config.mcp.imagegen.environment).toMatchObject({
      OPENROUTER_API_KEY: "sbx_image",
      OPENROUTER_BASE_URL: "http://127.0.0.1:3000/proxy/openrouter/api/v1",
      IMAGE_GEN_MODEL: "google/gemini-3.1-flash-image",
    });
    expect(JSON.stringify(env)).not.toContain("sk-real");
  });

  test("scrubs provider keys embedded in operator config content", () => {
    const env = openCodeHostBrokerEnv({
      baseEnv: {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          provider: {
            openrouter: { options: { apiKey: "sk-embedded-openrouter" } },
            zai: { options: { apiKey: "sk-embedded-zai" } },
          },
          mcp: {
            legacy: {
              type: "local",
              command: ["bun", "legacy.ts"],
              environment: {
                OPENROUTER_API_KEY: "sk-embedded-mcp",
                SAFE_VALUE: "preserved",
              },
            },
          },
        }),
      },
      model: "z-ai/glm-5.2",
      brokerBaseUrl: "http://127.0.0.1:3000",
      llmToken: "sbx_llm",
      imageToken: "sbx_image",
      mcpServers: undefined,
      allowedTools: [],
      conversationId: null,
    });

    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}");
    expect(config.provider.openrouter.options.apiKey).toBe("sbx_llm");
    expect(config.provider.zai).toBeUndefined();
    expect(config.mcp.legacy.environment).toEqual({ SAFE_VALUE: "preserved" });
    expect(JSON.stringify(env)).not.toContain("sk-embedded");
  });

  test("host broker config carries the bridge, not the raw URL", () => {
    const env = openCodeHostBrokerEnv({
      baseEnv: {},
      model: "z-ai/glm-5.2",
      brokerBaseUrl: "http://127.0.0.1:3000",
      llmToken: "sbx_llm",
      imageToken: "sbx_image",
      mcpServers: {
        tool_acme: { type: "http", url: "https://mcp.acme.test/mcp", headers: { "X-Api-Key": "acme-secret" } },
      } as ProviderRunOpts["mcpServers"],
      allowedTools: ["mcp__tool_acme__search"],
      conversationId: null,
    });

    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}");
    expect(config.mcp.tool_acme.type).toBe("local");
    expect(config.mcp.tool_acme.command.at(-1)).toEndWith("src/tools/mcp-remote-proxy.ts");
    expect(config.mcp.tool_acme.environment).toMatchObject({
      SOMIC_REMOTE_MCP_ENDPOINT_URL: "https://mcp.acme.test/mcp",
      SOMIC_REMOTE_MCP_ALLOWED_TOOLS_JSON: JSON.stringify(["search"]),
      [TOOL_ACME_X_API_KEY_HEADER_ENV]: "acme-secret",
    });
    expect(config.mcp.tool_acme.url).toBeUndefined();
  });
});

describe("openrouterModelId", () => {
  test("mirrors the CLI model routing", () => {
    expect(openrouterModelId("z-ai/glm-5.2")).toBe("z-ai/glm-5.2");
    expect(openrouterModelId("openrouter/z-ai/glm-5.2")).toBe("z-ai/glm-5.2");
    expect(openrouterModelId("moonshotai/kimi-k3")).toBe("moonshotai/kimi-k3");
    expect(openrouterModelId("openrouter/moonshotai/kimi-k3")).toBe("moonshotai/kimi-k3");
    expect(openrouterModelId("openrouter/")).toBeNull();
    expect(openrouterModelId("anthropic/claude")).toBeNull();
  });
});

describe("openCodeReasoningEffort", () => {
  test("sends each GLM 5.3 tier as a distinct OpenRouter effort, Extra High as max", () => {
    expect(openCodeReasoningEffort("low", "z-ai/glm-5.3")).toBe("low");
    expect(openCodeReasoningEffort("high", "z-ai/glm-5.3")).toBe("high");
    expect(openCodeReasoningEffort("xhigh", "z-ai/glm-5.3")).toBe("max");
  });

  test("a request with no tier keeps sending Studio's Medium default, as before", () => {
    // Never silently raised: GLM 5.3 has no Medium, and OpenRouter maps it to a
    // neighbour exactly as it did before #2988. Dropping the field would run the
    // provider default instead, which is max for GLM 5.3.
    expect(OPENCODE_REASONING_EFFORT_DEFAULT).toBe("medium");
    expect(openCodeReasoningEffort(undefined, "z-ai/glm-5.3")).toBe("medium");
    expect(openCodeReasoningEffort(undefined, "z-ai/glm-5.2")).toBe("medium");
    expect(openCodeReasoningEffort(undefined)).toBe("medium");
  });

  test("sends GLM 5.2's own top tier for Extra High", () => {
    expect(openCodeReasoningEffort("high", "z-ai/glm-5.2")).toBe("high");
    expect(openCodeReasoningEffort("xhigh", "z-ai/glm-5.2")).toBe("xhigh");
  });

  test("pins Kimi K3 to max whatever is requested", () => {
    expect(openCodeReasoningEffort("low", "moonshotai/kimi-k3")).toBe("max");
    expect(openCodeReasoningEffort(undefined, "moonshotai/kimi-k3")).toBe("max");
  });
});

describe("OpenCode inline model cost", () => {
  // OpenCode prices a turn only from the declared model `cost`; without one it
  // reported every GLM 5.3 turn as $0. Every catalog OpenCode row is covered so a
  // new model cannot ship unpriced.
  const OPENCODE_MODELS = CAPABILITY_ROWS.filter((row) => row.provider === "opencode").map((row) => row.id);

  function declaredCost(env: Record<string, string> | null, model: string): Record<string, number> {
    const openrouter = (configOf(env).provider as Record<string, Record<string, unknown>>).openrouter!;
    return (openrouter.models as Record<string, Record<string, unknown>>)[model]!.cost as Record<string, number>;
  }

  test("covers GLM 5.3, retired GLM 5.2 and Kimi K3", () => {
    expect(OPENCODE_MODELS.toSorted()).toEqual(["moonshotai/kimi-k3", "z-ai/glm-5.2", "z-ai/glm-5.3"]);
  });

  test.each(OPENCODE_MODELS)("%s declares Studio's non-zero per-MTok rate on the sandbox and host lanes", (model) => {
    const expected = openCodeModelCost(model);
    expect(expected.input).toBeGreaterThan(0);
    expect(expected.output).toBeGreaterThan(0);
    expect(declaredCost(openCodeSandboxEnv({ ...input({ model }), proxyTokens: RT_TOKENS }), model)).toEqual(expected);
    const host = openCodeHostBrokerEnv({
      baseEnv: {},
      model,
      brokerBaseUrl: "http://127.0.0.1:3000",
      llmToken: "sbx_llm",
      imageToken: "sbx_image",
      mcpServers: undefined,
      allowedTools: [],
      conversationId: null,
    });
    expect(declaredCost(host, model)).toEqual(expected);
  });

  test("declares the pricing-table rates exactly", () => {
    const glm = openCodeModelCost("z-ai/glm-5.3");
    expect(glm).toMatchObject({ input: 1.4, output: 4.4, cache_write: 1.4 });
    expect(glm.cache_read).toBeCloseTo(0.14, 10);
    expect(openCodeModelCost("moonshotai/kimi-k3")).toEqual({ input: 3, output: 15, cache_read: 0.3, cache_write: 3 });
  });

  test("an operator cost block cannot price a model at $0", () => {
    const operator = JSON.stringify({
      provider: { openrouter: { models: { "z-ai/glm-5.3": { cost: { input: 0, output: 0 } } } } },
    });
    const env = openCodeSandboxEnv({
      ...input({ model: "z-ai/glm-5.3", baseEnv: { OPENCODE_CONFIG_CONTENT: operator } }),
      proxyTokens: RT_TOKENS,
    });
    expect(declaredCost(env, "z-ai/glm-5.3")).toEqual(openCodeModelCost("z-ai/glm-5.3"));
  });
});
