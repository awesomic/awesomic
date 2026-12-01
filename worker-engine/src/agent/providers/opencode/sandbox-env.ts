import { createHash } from "node:crypto";
import {
  OPENCODE_GLM_5_3_MODEL_ID,
  OPENCODE_KIMI_K3_CONTEXT_WINDOW_TOKENS,
  OPENCODE_KIMI_K3_MODEL_ID,
} from "@/agent/model-ids.ts";
import { openCodeModelCost } from "@/monitoring/pricing-table.ts";
import type { RuntimeProxyTokens } from "@/runtime/runtime-proxy-tokens.ts";
import { RUNTIME_PROXY_SESSION_ID_HEADER } from "@/runtime/runtime-wire.ts";
import { OPENROUTER_LLM_PROXY_PREFIX, OPENROUTER_PROXY_PREFIX } from "@/sandbox/proxy/handler.ts";
import { PROJECT_VM_SESSION_CEILING_MS } from "@/sandbox/timeout-deadline.ts";
import type { AgentReasoningEffort, ProviderRunOpts } from "../provider.ts";
import { type BridgedRemoteMcpServers, bridgeInstalledRemoteMcpServers } from "../remote-mcp-bridge.ts";
import { mapMcpServersForOpenCode, mergeOpenCodeMcpConfigContent } from "./mcp-config.ts";

/**
 * Spawn env for the in-sandbox OpenCode CLI.
 *
 * The microVM/droplet holds no upstream secrets: the CLI authenticates to the
 * host `/proxy/llm-openrouter` broker with its own `llm.openrouter` token.
 * Image/video tools receive a distinct `openrouter.image` token. The brokers
 * validate both audience and model boundary before swapping in the real
 * OPENROUTER_API_KEY, which never enters the VM.
 *
 * Verified against the pinned CLI (opencode-ai@SANDBOX_OPENCODE_VERSION):
 *  - `provider.openrouter.options.baseURL` in OPENCODE_CONFIG_CONTENT redirects
 *    all OpenRouter traffic (including the internal title/small-model call) to
 *    the broker, authenticated with env OPENROUTER_API_KEY as the Bearer token.
 *  - With OPENCODE_DISABLE_MODELS_FETCH=1 (the VM has no egress to models.dev)
 *    the embedded catalog may lack newly enabled OpenRouter models, so the model must be declared inline
 *    under `provider.openrouter.models` or the CLI errors "Model not found".
 */

/**
 * Non-interactive permission default for isolated runs. The microVM/droplet is
 * the confinement boundary (same rationale as the in-sandbox codex
 * `danger-full-access` and claude `--dangerously-skip-permissions`), so the
 * agent runs autonomously instead of stalling on prompts `run` cannot answer.
 * An operator OPENCODE_PERMISSION on the worker still overrides this — it is
 * folded into the config content deterministically rather than left to CLI
 * env-vs-config precedence.
 */
export const OPENCODE_SANDBOX_PERMISSION_DEFAULT: Record<string, string> = {
  edit: "allow",
  bash: "allow",
  webfetch: "allow",
  // opencode's built-in `skill` tool cannot work under `run`. Its loader issues a
  // relative `fetch("/api")`, which the CLI resolves against `http://opencode.internal`
  // and expects its own workspace server to answer in-process; headless `run`
  // never starts that server, so the call leaves the process and the sandbox's
  // deny-by-default egress refuses it. The model sees
  // `Unable to connect. Is the computer able to access the url?` — the top live
  // production failure (45 events / 15 sessions in 14 days, measured 2026-08-06).
  //
  // `deny` empties opencode's advertised skill list, so the tool describes itself
  // as having no skills and the model stops reaching for it. Nothing is lost:
  // workspace-prompt.ts already hands the model every skill as a readable
  // `./.opencode/skills/<name>/SKILL.md` path, and in all three reproductions the
  // agent recovered by reading that file after the tool failed. This makes the
  // working path the first one instead of the fallback.
  //
  // Verified locally 2026-08-06 against a real Vercel sandbox. `allow` was tested
  // first and does NOT fix it (the fetch happens before permission matters).
  skill: "deny",
};

export const OPENCODE_REASONING_EFFORT_DEFAULT = "medium";

/**
 * OpenRouter load-balances each request across a model's upstream providers, so a
 * conversation's prompt cache, warm on one provider, is lost whenever the next
 * request lands on another. A request-body `session_id` makes OpenRouter keep the
 * conversation on one provider (falling back only when it is unavailable). The
 * `x-session-id` header form had no measurable effect on Kimi K3 (2026-10-13:
 * 16 requests spread over 6 providers either way; body field: 16/16 on one).
 */
const OPENROUTER_SESSION_ID_OPTION = "session_id";
const OPENROUTER_SESSION_ID_SALT = "studio-openrouter-session:";

/** Opaque per-conversation routing key: upstream never learns the Studio session id. */
export function openRouterSessionId(conversationId: string): string {
  return createHash("sha256").update(`${OPENROUTER_SESSION_ID_SALT}${conversationId}`).digest("hex");
}

export interface OpenCodeSandboxEnvInput {
  /** Host-side allowlisted opencode env (operator config/permission honored from here). */
  baseEnv: Record<string, string>;
  /** Resolved model for the turn (raw OpenRouter id or CLI-shaped `openrouter/…`). */
  model: string;
  /** Requested Studio reasoning effort for the turn; model-specific constraints are applied below. */
  reasoningEffort?: AgentReasoningEffort;
  /** Host proxy public base URL (e.g. https://studio.awesomic.com). */
  proxyBaseUrl: string | null | undefined;
  /** Stateless `sbx_` token (Vercel microVMs) — brokers every endpoint. */
  proxyToken?: string | null;
  /** Per-audience broker tokens (`sbx_` on Vercel, revocable `rt_` on DigitalOcean). */
  proxyTokens?: RuntimeProxyTokens | null;
  /** The in-sandbox MCP subset (already filtered by inSandboxMcpServers). */
  mcpServers: ProviderRunOpts["mcpServers"] | undefined;
  /** Runtime-denied tool names; denied remote servers are withheld fail-closed. */
  disallowedTools?: readonly string[];
}

export interface OpenCodeHostBrokerEnvInput {
  baseEnv: Record<string, string>;
  model: string;
  reasoningEffort?: AgentReasoningEffort;
  brokerBaseUrl: string;
  llmToken: string;
  imageToken: string;
  mcpServers: ProviderRunOpts["mcpServers"] | undefined;
  /** Turn-approved tool names; the host remote MCP bridge exposes only these. */
  allowedTools: readonly string[];
  /** OpenCode's own session id when the host turn resumes one; it keys the conversation's provider routing. */
  conversationId: string | null;
}

/**
 * Build the spawn env, or null when the run has no brokered path to OpenRouter
 * (missing token or proxy base) — the caller must fail closed rather than leak
 * a real key into the VM or spawn on the host.
 *
 * Deliberately an explicit allowlist, never a spread of `baseEnv`: the host env
 * holds the real OPENROUTER_API_KEY, which must not ride into the sandbox.
 */
export function openCodeSandboxEnv(input: OpenCodeSandboxEnvInput): Record<string, string> | null {
  const token = input.proxyTokens?.llmOpenrouter;
  if (!token || !input.proxyBaseUrl) return null;
  const brokerBaseUrl = `${input.proxyBaseUrl}${OPENROUTER_LLM_PROXY_PREFIX}/api/v1`;
  return {
    OPENCODE_CLIENT: input.baseEnv.OPENCODE_CLIENT ?? "somic",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_DEFAULT_PLUGINS: input.baseEnv.OPENCODE_DISABLE_DEFAULT_PLUGINS ?? "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENROUTER_API_KEY: token,
    OPENCODE_CONFIG_CONTENT: openCodeBrokerConfigContent({
      ...input,
      token,
      brokerBaseUrl,
      permission: sandboxPermission(input.baseEnv, parseRecord(input.baseEnv.OPENCODE_CONFIG_CONTENT) ?? {}),
      conversationId: input.proxyTokens?.sessionId ?? null,
    }),
  };
}

/**
 * Build a host OpenCode env that contains broker tokens only. The process can
 * execute model-authored shell commands, so the upstream provider key and the
 * imagegen MCP's copy must both stay in the worker.
 */
export function openCodeHostBrokerEnv(input: OpenCodeHostBrokerEnvInput): Record<string, string> {
  const safeBaseEnv = withoutOpenCodeUpstreamKeys(input.baseEnv);
  // OpenCode on the host would fetch a raw remote URL outside the sandbox
  // subnet deny; installed remote servers go through the pinned stdio proxy.
  const brokeredMcpServers = brokerOpenRouterImageMcp(
    withEntrySecretEnv(bridgeInstalledRemoteMcpServers(input.mcpServers, input.allowedTools)),
    input.imageToken,
    `${input.brokerBaseUrl}${OPENROUTER_PROXY_PREFIX}/api/v1`,
  );
  const brokerBaseUrl = `${input.brokerBaseUrl}${OPENROUTER_LLM_PROXY_PREFIX}/api/v1`;
  return {
    ...safeBaseEnv,
    OPENCODE_CLIENT: safeBaseEnv.OPENCODE_CLIENT ?? "somic",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_DEFAULT_PLUGINS: safeBaseEnv.OPENCODE_DISABLE_DEFAULT_PLUGINS ?? "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENROUTER_API_KEY: input.llmToken,
    OPENCODE_CONFIG_CONTENT: openCodeBrokerConfigContent({
      baseEnv: safeBaseEnv,
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      mcpServers: brokeredMcpServers,
      token: input.llmToken,
      brokerBaseUrl,
      conversationId: input.conversationId,
    }),
  };
}

/**
 * Assemble OPENCODE_CONFIG_CONTENT on top of operator content. Broker URL/key
 * always win; the model is declared inline for offline resolution.
 */
function openCodeBrokerConfigContent(input: {
  baseEnv: Record<string, string>;
  model: string;
  reasoningEffort?: AgentReasoningEffort;
  mcpServers: ProviderRunOpts["mcpServers"] | undefined;
  token: string;
  brokerBaseUrl: string;
  permission?: Record<string, unknown>;
  proxyTokens?: RuntimeProxyTokens | null;
  disallowedTools?: readonly string[];
  conversationId: string | null;
}): string {
  const base = scrubEmbeddedOpenRouterSecrets(parseRecord(input.baseEnv.OPENCODE_CONFIG_CONTENT) ?? {});
  const provider = { ...asRecord(base.provider) };
  // The turn is pinned to the brokered OpenRouter provider. Drop alternate Z.AI
  // provider blocks because their generic `apiKey` fields could otherwise carry
  // an operator credential inside OPENCODE_CONFIG_CONTENT.
  delete provider.zai;
  delete provider["z-ai"];
  const openrouter = asRecord(provider.openrouter);
  const options = asRecord(openrouter.options);
  const models = asRecord(openrouter.models);
  const modelId = openrouterModelId(input.model);
  const config: Record<string, unknown> = {
    ...base,
    ...(input.permission ? { permission: input.permission } : {}),
    // OpenCode's auxiliary title/summary calls otherwise pick their own small
    // model, which the broker rejects: it forwards only Studio's OpenCode models.
    ...(modelId ? { small_model: `${OPENROUTER_CLI_PROVIDER_PREFIX}${modelId}` } : {}),
    // MCP tool calls otherwise die at the SDK's 60 s default. Not the per-server
    // `timeout`, which is also the connect timeout.
    experimental: { ...asRecord(base.experimental), mcp_timeout: PROJECT_VM_SESSION_CEILING_MS },
    provider: {
      ...provider,
      openrouter: {
        ...openrouter,
        // Broker wins over operator URL/key: model-authored code receives only
        // the audience-scoped token.
        options: {
          ...options,
          baseURL: input.brokerBaseUrl,
          apiKey: input.token,
          ...(input.proxyTokens?.sessionId
            ? {
                headers: {
                  ...asRecord(options.headers),
                  [RUNTIME_PROXY_SESSION_ID_HEADER]: input.proxyTokens.sessionId,
                },
              }
            : {}),
        },
        ...(modelId
          ? {
              models: openrouterModelsWithReasoning(models, modelId, input.reasoningEffort, input.conversationId),
            }
          : {}),
      },
    },
  };
  const withMcp = mergeOpenCodeMcpConfigContent(
    JSON.stringify(config),
    mapMcpServersForOpenCode(input.mcpServers, input.disallowedTools),
  );
  return withMcp ?? JSON.stringify(config);
}

function scrubEmbeddedOpenRouterSecrets(value: unknown): Record<string, unknown> {
  const scrubbed = scrubConfigValue(value);
  return scrubbed && typeof scrubbed === "object" && !Array.isArray(scrubbed)
    ? (scrubbed as Record<string, unknown>)
    : {};
}

function scrubConfigValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrubConfigValue);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (OPENROUTER_SECRET_CONFIG_KEYS.has(key)) continue;
    out[key] = scrubConfigValue(child);
  }
  return out;
}

const OPENROUTER_SECRET_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "OPENROUTER_API_KEY",
  "IMAGEROUTER_API_KEY",
  "ZAI_API_KEY",
  "Z_AI_API_KEY",
]);

/** OpenCode's MCP config rides OPENCODE_CONFIG_CONTENT (env, not argv), so each entry carries its own header values. */
function withEntrySecretEnv(bridged: BridgedRemoteMcpServers): ProviderRunOpts["mcpServers"] {
  if (!bridged.mcpServers) return bridged.mcpServers;
  const out: Record<string, unknown> = { ...bridged.mcpServers };
  for (const [name, secretEnv] of Object.entries(bridged.secretEnvByServer)) {
    const entry = out[name] as { env?: Record<string, string> };
    out[name] = { ...entry, env: { ...entry.env, ...secretEnv } };
  }
  return out as ProviderRunOpts["mcpServers"];
}

function withoutOpenCodeUpstreamKeys(baseEnv: Record<string, string>): Record<string, string> {
  const safe = { ...baseEnv };
  delete safe.OPENROUTER_API_KEY;
  delete safe.ZAI_API_KEY;
  delete safe.Z_AI_API_KEY;
  return safe;
}

function brokerOpenRouterImageMcp(
  mcpServers: ProviderRunOpts["mcpServers"] | undefined,
  imageToken: string,
  mediaBrokerBaseUrl: string,
): ProviderRunOpts["mcpServers"] | undefined {
  if (!mcpServers?.imagegen) return mcpServers;
  const imagegen = mcpServers.imagegen;
  if (!imagegen || typeof imagegen !== "object" || !("command" in imagegen)) return mcpServers;
  const env = { ...((imagegen as { env?: Record<string, string> }).env ?? {}) };
  delete env.OPENROUTER_API_KEY;
  delete env.IMAGEROUTER_API_KEY;
  return {
    ...mcpServers,
    imagegen: {
      ...imagegen,
      env: {
        ...env,
        OPENROUTER_API_KEY: imageToken,
        OPENROUTER_BASE_URL: mediaBrokerBaseUrl,
      },
    },
  };
}

function sandboxPermission(baseEnv: Record<string, string>, base: Record<string, unknown>): Record<string, unknown> {
  const operatorEnv = parseRecord(baseEnv.OPENCODE_PERMISSION);
  if (operatorEnv) return operatorEnv;
  const operatorConfig = base.permission;
  if (operatorConfig && typeof operatorConfig === "object" && !Array.isArray(operatorConfig)) {
    return operatorConfig as Record<string, unknown>;
  }
  return OPENCODE_SANDBOX_PERMISSION_DEFAULT;
}

/**
 * The provider-scoped model id to declare inline, mirroring the adapter's
 * `opencodeCliModel` routing: supported OpenRouter ids are returned as-is and
 * an explicit `openrouter/` prefix is stripped. Anything else is not an
 * OpenRouter model — no declaration (the CLI then fails loudly on its own
 * provider).
 */
const OPENROUTER_CLI_PROVIDER_PREFIX = "openrouter/";

export function openrouterModelId(model: string): string | null {
  const unprefixed = model.startsWith(OPENROUTER_CLI_PROVIDER_PREFIX)
    ? model.slice(OPENROUTER_CLI_PROVIDER_PREFIX.length)
    : model;
  if (unprefixed.startsWith("z-ai/") || unprefixed === OPENCODE_KIMI_K3_MODEL_ID) return unprefixed;
  return null;
}

type OpenRouterReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * The OpenRouter `reasoning.effort` each selectable Studio tier sends, per
 * model. Its catalog row offers exactly these tiers
 * (model-capabilities/__tests__/effort-run-parity.test.ts holds them together).
 * A request with no tier still sends OPENCODE_REASONING_EFFORT_DEFAULT, as
 * before; OpenRouter maps it to the nearest tier on a model without Medium.
 * Omitting the field instead would run the provider default, which is `max`
 * for GLM 5.3 (`default_effort`), so it is not done silently here.
 *
 * Read from OpenRouter `GET /api/v1/models` `reasoning.supported_efforts`
 * (2026-10-30). OpenRouter maps any other effort to the nearest supported one,
 * so sending it would silently run a different tier:
 * - GLM 5.3 runs max, high, low. Studio's Extra High is the model's `max`; it
 *   has no medium.
 * - GLM 5.2 runs xhigh, high (and none).
 */
const OPENROUTER_REASONING_EFFORT_BY_MODEL: Readonly<
  Record<string, Partial<Record<AgentReasoningEffort, OpenRouterReasoningEffort>>>
> = {
  [OPENCODE_GLM_5_3_MODEL_ID]: { low: "low", high: "high", xhigh: "max" },
  "z-ai/glm-5.2": { high: "high", xhigh: "xhigh" },
};

export function openCodeReasoningEffort(
  effort: AgentReasoningEffort | undefined,
  modelId?: string,
): OpenRouterReasoningEffort {
  if (modelId === OPENCODE_KIMI_K3_MODEL_ID) return "max";
  if (effort === undefined) return OPENCODE_REASONING_EFFORT_DEFAULT;
  // Admission refuses a tier the catalog row does not offer, so a model listed
  // above never reaches the raw fallback; a model not listed gets its tier as-is.
  return (modelId ? OPENROUTER_REASONING_EFFORT_BY_MODEL[modelId]?.[effort] : undefined) ?? effort;
}

function openrouterModelDeclaration(
  modelId: string,
  operatorModel: unknown,
  reasoningEffort: AgentReasoningEffort | undefined,
  conversationId: string | null,
): Record<string, unknown> {
  const operator = asRecord(operatorModel);
  const operatorOptions = asRecord(operator.options);
  const declaration: Record<string, unknown> = {
    name: modelId,
    reasoning: true,
    ...operator,
    // Studio's pricing table, after the operator block: OpenCode reports a turn's
    // cost only from this field, and a missing one reported every GLM 5.3 turn as $0.
    cost: openCodeModelCost(modelId),
    // OpenCode copies model options into the OpenRouter request body.
    options: {
      reasoning: { effort: openCodeReasoningEffort(reasoningEffort, modelId) },
      ...operatorOptions,
      ...(conversationId ? { [OPENROUTER_SESSION_ID_OPTION]: openRouterSessionId(conversationId) } : {}),
    },
  };
  if (modelId !== OPENCODE_KIMI_K3_MODEL_ID) return declaration;
  const operatorVariants = asRecord(operator.variants);
  const operatorMaxVariant = asRecord(operatorVariants.max);
  return {
    ...declaration,
    reasoning: true,
    // The pinned CLI's embedded catalog predates Kimi. Without this inline
    // limit it resolves context to zero and disables proactive compaction.
    limit: {
      ...asRecord(declaration.limit),
      context: OPENCODE_KIMI_K3_CONTEXT_WINDOW_TOKENS,
      // OpenRouter currently reports no separate completion cap; OpenCode's
      // inline schema requires one, so use the model's total window ceiling.
      output: OPENCODE_KIMI_K3_CONTEXT_WINDOW_TOKENS,
    },
    options: {
      ...asRecord(declaration.options),
      reasoning: { effort: "max" },
    },
    // `opencode run --variant max` merges the variant after base options, so
    // clamp the selected variant too; operator fields remain otherwise intact.
    variants: {
      ...operatorVariants,
      max: {
        ...operatorMaxVariant,
        reasoning: { effort: "max" },
      },
    },
  };
}

function openrouterModelsWithReasoning(
  models: Record<string, unknown>,
  modelId: string,
  reasoningEffort: AgentReasoningEffort | undefined,
  conversationId: string | null,
): Record<string, unknown> {
  return {
    ...models,
    [modelId]: openrouterModelDeclaration(modelId, models[modelId], reasoningEffort, conversationId),
  };
}

function parseRecord(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Malformed operator JSON: the CLI would reject it anyway — fall back to
    // the sandbox defaults rather than propagate a broken document.
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
