import { customProxyCodexBaseUrl } from "@/integrations/custom-proxy-url.ts";
import {
  CUSTOM_PROXY_CODEX_TOKEN_ENV,
  CUSTOM_PROXY_PROVIDER_ID,
} from "@/integrations/provider-subscription-contract.ts";
import { RUNTIME_PROXY_SESSION_ID_HEADER } from "@/runtime/runtime-wire.ts";
import { PROJECT_VM_SESSION_CEILING_MS } from "@/sandbox/timeout-deadline.ts";
import type { AgentReasoningEffort } from "../provider.ts";
import { REMOTE_MCP_HEADER_ENV_PREFIX } from "../remote-mcp-bridge.ts";

export type CodexCliSandboxMode = "read-only" | "workspace-write" | "danger-full-access";

/** Codex reasoning-summary verbosity. The CLI default `auto` can be sparse; `detailed`
 *  matches the richer narration users expect in first-party Codex frontends. */
export const CODEX_REASONING_SUMMARY = "detailed";

/** Codex kills an MCP tool call after 60 s by default; a long tool runs until the VM session ceiling instead.
 *  It must stay a bare TOML number: a string value breaks Codex startup. */
export const CODEX_MCP_TOOL_TIMEOUT_SEC = PROJECT_VM_SESSION_CEILING_MS / 1000;

export interface CodexCliArgsOptions {
  /**
   * Workspace path passed as `--cd`. Omit (null) for sandboxed runs: argv
   * crosses the runner boundary untranslated, so a host path in `--cd` makes
   * codex chdir to a directory that does not exist on a DigitalOcean droplet
   * (runner-daemon `confined()` translates the SPAWN cwd, not argv) and the
   * CLI exits 1 with "No such file or directory (os error 2)". Sandboxed runs
   * ride exclusively on the spawn cwd, which each backend resolves for its own
   * runtime — same contract as the OpenCode `--dir` fix.
   */
  cwd?: string | null;
  sandboxMode?: CodexCliSandboxMode;
  prompt: string;
  providerSessionId?: string | null;
  model?: string;
  reasoningEffort?: AgentReasoningEffort;
  mcpServers?: Record<string, Record<string, unknown>> | null;
  /** Env the MCP mapper adds for this turn; custom-app header values turn on the shell protection. */
  mcpEnv?: Readonly<Record<string, string>>;
  /**
   * Host proxy base for sandboxed OpenAI calls. Passed as CLI config in
   * addition to OPENAI_BASE_URL env for CLI-version compatibility.
   */
  openaiBaseUrl?: string;
  /** Independently known runtime session sent as a broker header. */
  runtimeSessionId?: string;
  /**
   * User-owned proxy root for a `custom_proxy` turn. Mutually exclusive with
   * `openaiBaseUrl`: the CLI gets exactly one model provider. The bearer token
   * rides only in the child env under `CUSTOM_PROXY_CODEX_TOKEN_ENV`.
   */
  customProxy?: { baseUrl: string };
}

/** Custom codex model-provider id used to route the in-sandbox CLI through the
 *  host /proxy/openai over plain HTTP (not the responses WebSocket). */
export const CODEX_SANDBOX_PROVIDER_ID = "somic_sandbox_proxy";

/** Codex 0.153 ships the plugin marketplace on by default and git-clones
 *  `openai/plugins` into CODEX_HOME at the start of every exec. Studio owns the
 *  agent's skills and MCP surface itself, so the clone is pure egress, disk,
 *  and startup latency; keep the 0.144 behavior of no marketplace at all. */
export const CODEX_PLUGINS_CONFIG_ARG = "features.plugins=false";
/**
 * Codex's `shell_snapshot` feature (on by default in 0.153.4) captures a login
 * shell's environment and replays it into every agent command, which bypasses
 * `shell_environment_policy` entirely on Linux: with it on, even
 * `include_only` and `inherit = "core"` leave every variable in the agent's
 * `env`. Turning it off is what makes the header exclude below take effect.
 * Cost, on keyed turns only: each agent command starts a fresh login shell, so
 * environment a login profile normally sets up through the snapshot (nvm, asdf,
 * and similar shims) can be missing on those turns. Unkeyed turns keep the
 * snapshot.
 */
export const CODEX_SHELL_SNAPSHOT_CONFIG_ARG = "features.shell_snapshot=false";
/** The same plugin switch for the host SDK path (`Codex({ config })`). */
export const CODEX_FEATURES_CONFIG = { plugins: false } as const;
/**
 * Codex installs its own bundled skills (imagegen, openai-docs, skill-creator,
 * skill-installer, review-agent) into `$CODEX_HOME/skills/.system` and lists
 * them to the model under a second root alias next to Studio's skills. The
 * model then joined the alias to the wrong root and read
 * `skills/r1/imagegen/SKILL.md`, which does not exist; imagegen also competes
 * with Studio's own image tool. Studio owns the agent's skills, so Codex's
 * bundled set stays off: Codex 0.160 then neither installs nor lists it, and
 * Studio's skills under `$CODEX_HOME/skills` remain. A thread started before
 * this keeps the old list in its history until compaction.
 */
const CODEX_BUNDLED_SKILLS_CONFIG_ARG = "skills.bundled.enabled=false";
/** The same bundled-skills switch for the host SDK path (`Codex({ config })`). */
export const CODEX_SKILLS_CONFIG = { bundled: { enabled: false } } as const;

/**
 * Custom-app header values sit in the Codex process env for `env_http_headers`
 * and the host proxy. Codex's default shell policy only drops names matching
 * KEY, SECRET or TOKEN, so an `Authorization` value would reach the agent's shell and
 * its subprocesses. Verified against Codex 0.153.4 `exec --sandbox
 * danger-full-access` on Linux (Alpine, bash) with a local Responses API stand-in:
 * with `shell_snapshot` off, the agent's `env` loses exactly these names; with it
 * on, the exclude has no effect.
 *
 * Hardening, not a boundary: this stops accidental inheritance by the shell and
 * the scripts and subprocesses it starts. A deliberate agent can still read the
 * values from the Codex process itself (`/proc/<pid>/environ`). That matches the
 * accepted risk on the other lanes (M1, disclosed in the add-app sheet), where the
 * agent can read the in-VM MCP config (Claude, Cursor) or `OPENCODE_CONFIG_CONTENT`
 * (OpenCode).
 */
export const CODEX_MCP_HEADER_SHELL_EXCLUDE = [`${REMOTE_MCP_HEADER_ENV_PREFIX}*`] as const;
export const CODEX_MCP_HEADER_SHELL_EXCLUDE_ARG = `shell_environment_policy.exclude=${JSON.stringify(CODEX_MCP_HEADER_SHELL_EXCLUDE)}`;

/**
 * Both switches apply only to a turn that puts a custom-app header value in the
 * Codex env: a turn without one keeps the shell snapshot and its default policy.
 */
export function codexEnvCarriesMcpHeaders(mcpEnv: Readonly<Record<string, string>> | undefined): boolean {
  return Object.keys(mcpEnv ?? {}).some((name) => name.startsWith(REMOTE_MCP_HEADER_ENV_PREFIX));
}

export function codexCliArgs(opts: CodexCliArgsOptions): string[] {
  if (opts.customProxy && opts.openaiBaseUrl) {
    throw new Error("Codex CLI args cannot carry both a custom proxy and the Somic broker base URL");
  }
  const args = [
    ...(opts.cwd ? ["--cd", opts.cwd] : []),
    "--sandbox",
    opts.sandboxMode ?? "workspace-write",
    "--ask-for-approval",
    "never",
    "exec",
  ];

  if (opts.providerSessionId) {
    args.push("resume");
  }

  args.push("--json", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check");
  if (opts.model) args.push("--model", opts.model);
  args.push("-c", CODEX_PLUGINS_CONFIG_ARG, "-c", CODEX_BUNDLED_SKILLS_CONFIG_ARG);
  if (codexEnvCarriesMcpHeaders(opts.mcpEnv)) {
    // Keyed turn: snapshot off (login-profile env such as nvm/asdf may be absent
    // on this turn only) so the header exclude actually applies.
    args.push("-c", CODEX_SHELL_SNAPSHOT_CONFIG_ARG, "-c", CODEX_MCP_HEADER_SHELL_EXCLUDE_ARG);
  }
  args.push("-c", `model_reasoning_summary=${tomlString(CODEX_REASONING_SUMMARY)}`);
  if (opts.reasoningEffort) args.push("-c", `model_reasoning_effort=${tomlString(opts.reasoningEffort)}`);

  for (const configArg of codexCliMcpConfigArgs(opts.mcpServers)) {
    args.push("-c", configArg);
  }
  if (opts.openaiBaseUrl) {
    // Route the in-sandbox codex through the host /proxy/openai via a CUSTOM
    // model provider that forces the plain-HTTP responses transport. codex 0.142
    // otherwise opens a `wss://…/responses` WebSocket that our fetch()-based proxy
    // cannot relay; omitting `supports_websockets` (default false) disables it, so
    // codex POSTs to `/v1/responses` instead. `wire_api = "responses"` is the only
    // accepted value in 0.142 ("chat" hard-errors). `env_key` makes codex send the
    // named env var as the `Authorization: Bearer` — we set OPENAI_API_KEY to the
    // per-sandbox proxy token, which the host route validates and swaps for the
    // real OpenAI key.
    const p = CODEX_SANDBOX_PROVIDER_ID;
    args.push(
      "-c",
      `model_provider="${p}"`,
      "-c",
      `model_providers.${p}.name="Somic Sandbox Proxy"`,
      "-c",
      `model_providers.${p}.base_url="${opts.openaiBaseUrl}/v1"`,
      "-c",
      `model_providers.${p}.wire_api="responses"`,
      "-c",
      `model_providers.${p}.env_key="OPENAI_API_KEY"`,
    );
    if (opts.runtimeSessionId) {
      args.push(
        "-c",
        `model_providers.${p}.http_headers.${tomlKeySegment(RUNTIME_PROXY_SESSION_ID_HEADER)}=${tomlString(opts.runtimeSessionId)}`,
      );
    }
  }

  if (opts.customProxy) {
    for (const configArg of codexCliCustomProxyConfigArgs(opts.customProxy.baseUrl)) args.push("-c", configArg);
  }

  if (opts.providerSessionId) {
    args.push(opts.providerSessionId);
  }
  args.push(opts.prompt);
  return args;
}

/** The `model_providers.custom_proxy` block (D4/D5): `<root>/v1`, plain-HTTP responses transport, retries per the managed Codex proxy. */
export function codexCliCustomProxyConfigArgs(baseUrl: string): string[] {
  const p = CUSTOM_PROXY_PROVIDER_ID;
  return [
    `model_provider=${tomlString(p)}`,
    `model_providers.${p}.name="Custom proxy"`,
    `model_providers.${p}.base_url=${tomlString(customProxyCodexBaseUrl(baseUrl))}`,
    `model_providers.${p}.wire_api="responses"`,
    `model_providers.${p}.env_key=${tomlString(CUSTOM_PROXY_CODEX_TOKEN_ENV)}`,
    `model_providers.${p}.request_max_retries=10`,
    `model_providers.${p}.stream_max_retries=10`,
    `model_providers.${p}.stream_idle_timeout_ms=300000`,
  ];
}

export function codexCliMcpConfigArgs(
  mcpServers: Record<string, Record<string, unknown>> | null | undefined,
): string[] {
  if (!mcpServers) return [];
  const args: string[] = [];
  for (const [name, server] of Object.entries(mcpServers)) {
    const key = mcpServerConfigKey(name);
    args.push(`${key}.enabled=true`);
    args.push(`${key}.tool_timeout_sec=${CODEX_MCP_TOOL_TIMEOUT_SEC}`);
    if (typeof server.command === "string") args.push(`${key}.command=${tomlString(server.command)}`);
    if (Array.isArray(server.args)) args.push(`${key}.args=${tomlArray(server.args)}`);
    if (typeof server.url === "string") args.push(`${key}.url=${tomlString(server.url)}`);
    if (typeof server.bearer_token_env_var === "string") {
      args.push(`${key}.bearer_token_env_var=${tomlString(server.bearer_token_env_var)}`);
    }
    pushStringMapConfigArgs(args, key, "http_headers", server.http_headers);
    pushStringMapConfigArgs(args, key, "env_http_headers", server.env_http_headers);
    if (Array.isArray(server.enabled_tools)) args.push(`${key}.enabled_tools=${tomlArray(server.enabled_tools)}`);
    if (Array.isArray(server.env_vars)) args.push(`${key}.env_vars=${tomlArray(server.env_vars)}`);
    if (server.env && typeof server.env === "object" && !Array.isArray(server.env)) {
      for (const [key, value] of Object.entries(server.env as Record<string, unknown>)) {
        if (typeof value === "string") args.push(`${mcpServerConfigKey(name)}.env.${key}=${tomlString(value)}`);
      }
    }
  }
  return args;
}

function pushStringMapConfigArgs(args: string[], key: string, field: string, raw: unknown): void {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string") args.push(`${key}.${field}.${tomlKeySegment(name)}=${tomlString(value)}`);
  }
}

function mcpServerConfigKey(name: string): string {
  if (/^[A-Za-z0-9_-]+$/.test(name)) return `mcp_servers.${name}`;
  throw new Error(`Codex CLI MCP server key must contain only letters, numbers, underscores, or hyphens: ${name}`);
}

function tomlArray(values: unknown[]): string {
  return `[${values
    .filter((value): value is string => typeof value === "string")
    .map(tomlString)
    .join(",")}]`;
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlKeySegment(value: string): string {
  if (/^[A-Za-z0-9_-]+$/.test(value)) return value;
  return tomlString(value);
}
