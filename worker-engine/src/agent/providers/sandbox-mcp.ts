// worker-engine/src/agent/providers/sandbox-mcp.ts
//
// The MCP config the in-sandbox agent (claude/codex) gets. These MCP servers run
// INSIDE the microVM:
//   • browser           — uses baked Chromium and a scoped host browse-broker token.
//   • quality           — needs only baked Chromium + the agent's own workspace files.
//   • imagegen          — reaches OpenRouter through the host /proxy/openrouter
//     broker with a per-sandbox token (the real key never enters the VM), and
//     writes generated media into the agent's cwd which the file bridge pulls back.
//   • templates         — runs its RAG search on the host via /proxy/templates-rag
//     (DB + embedding key stay host-side); the in-sandbox bundle is a thin client.
//   • project_files     — lists/copies files from other accessible projects through
//     a host broker; DB/storage/auth stay host-side.
//   • video_studio      — inspects and edits the selected task canvas through a
//     scoped host broker; DB/Redis and generation credentials stay host-side.
//   • app_runtime       — host-brokered, task-owned App Runtime lifecycle; an
//     unavailable scoped broker remains a visible safety shim rather than a
//     reason to Bash-start a hidden server inside the microVM.
//   • studio_plan       — first-party in-process planning tools; no host secret.
//   • studio_docs       — public-only product reference bundle; no host secret.
//   • memory            — reaches the host /proxy/memory broker with a per-sandbox
//     token plus the host-issued exact-turn mutation grant; the signing secret
//     never enters the VM. Mounted only when the host roster carries it, i.e.
//     when the turn has Memory authority (runtime-config.ts).
//   • schedule / somic_user / skills — need the host DB and live chat bus, so
//     they never run in the VM: the host serves them over streamable HTTP
//     (/proxy/studio-tools/<server>) and the agent connects with a
//     session-scoped `studio.tools` token. No bundle, so no snapshot change.
// The remaining resource-bound MCP (deploy → storage/DNS) stays host-side.
//
// All in-sandbox bundles are baked into the Vercel base snapshot (see
// sandbox/image/snapshot-builder.ts); browser/quality also need the snapshot's
// headless Chromium via PLAYWRIGHT_BROWSERS_PATH. A DigitalOcean Droplet
// installs only the bundle set in runtime/mcp-bundle-set.ts, so a Droplet turn
// (`rt_` broker tokens) gets only those servers; every other one is dropped as
// `runtime_bundle_unavailable` instead of being mounted as a server that cannot start.

import { SITE_MANAGEMENT_PROXY_PREFIX } from "@/agent/capabilities/site-management-broker-contract.ts";
import {
  isStudioToolsMcpServer,
  STUDIO_TOOLS_MCP_SERVERS,
  studioToolsMcpUrl,
} from "@/agent/capabilities/studio-tools-broker-contract.ts";
import { parseAgentDocsPlan } from "@/docs-agent/pack.ts";
import {
  PROJECT_FILES_TREE_MODE_ENV,
  parseProjectFilesTreeMode,
} from "@/project-files/agent-project-file-sync-contract.ts";
import { dropletInstallsMcpBundle } from "@/runtime/mcp-bundle-set.ts";
import type { RuntimeProxyTokens } from "@/runtime/runtime-proxy-tokens.ts";
import { RUNTIME_TOKEN_PREFIX } from "@/runtime/runtime-token-store.ts";
import { SANDBOX_MCP_BUNDLES, SANDBOX_MCP_DIR, SANDBOX_PW_BROWSERS_PATH } from "@/sandbox/image/manifest.ts";
import {
  APP_RUNTIME_PROXY_PREFIX,
  BROWSE_PROXY_PREFIX,
  MEMORY_PROXY_PREFIX,
  OPENROUTER_PROXY_PREFIX,
  PROJECT_FILES_PROXY_PREFIX,
  TEMPLATES_RAG_PROXY_PREFIX,
  TRANSFER_PROXY_PREFIX,
  VIDEO_STUDIO_PROXY_PREFIX,
} from "@/sandbox/proxy/handler.ts";
import { normalizeSandboxProxyOrigin } from "@/sandbox/proxy/sandbox-proxy-origin.ts";
import { SOMIC_TASK_TMPDIR_ENV } from "@/tools/imagegen/local-image-resolver.ts";
import type { ProviderRunOpts } from "./provider.ts";

type McpServers = NonNullable<ProviderRunOpts["mcpServers"]>;

/** The MCP servers that may run inside the sandbox (no host secret leaves the VM). */
const IN_SANDBOX_MCP = [
  "browser",
  "quality",
  "imagegen",
  "templates",
  "project_files",
  "site_management",
  "video_studio",
  "app_runtime",
  "studio_plan",
  "studio_docs",
  "memory",
  "transfer",
] as const;

const IN_SANDBOX_MCP_NAMES: ReadonlySet<string> = new Set<string>(IN_SANDBOX_MCP);

/** Mirrors mcp-runtime-merge.ts's installed-tool namespace without reversing that layer's dependency direction. */
export const INSTALLED_TOOL_MCP_SERVER_KEY_PATTERN = /^tool_[a-z0-9_]+$/;

/**
 * The exact shim message a sandbox without a persistent app runtime hands the
 * agent. Named because it crosses a producer/consumer boundary: the Cursor
 * delivery registry admits the shim only when the value matches this literal.
 */
export const APP_RUNTIME_SANDBOX_UNSUPPORTED_REASON =
  "App runtime start/stop is not available inside this isolated sandbox. Attach or use a persistent Server in the App panel, then use the panel-managed preview URL.";

/**
 * Why a server the capability inventory requested could not be rebuilt for this
 * sandbox run. A dropped server is a capability the agent silently loses, so the
 * reason travels to the caller instead of being swallowed by a bare `continue`.
 */
export type SandboxMcpDropReason =
  /** Host-only, unsupported non-first-party, or invalid installed remote entry. */
  | "not_in_sandbox_subset"
  /** No usable host proxy base URL, so no broker endpoint can be built. */
  | "missing_broker_origin"
  /** The audience-scoped broker token for this server was not issued. */
  | "missing_broker_token"
  /** The host attached no run scope, so the host broker could not rate-limit. */
  | "missing_run_scope"
  /** This runtime image does not carry the requested first-party MCP bundle. */
  | "runtime_bundle_unavailable"
  /** The turn approved none of this installed server's tools (Codex `enabled_tools` is an allowlist). */
  | "no_approved_tools";

export interface SandboxMcpDrop {
  readonly server: string;
  readonly reason: SandboxMcpDropReason;
}

export interface InSandboxMcpDelivery {
  readonly mcpServers: McpServers;
  /**
   * Requested servers that did not reach the sandbox, in
   * `IN_SANDBOX_MCP`-then-host order. Names and reasons only: never any env
   * value, so this list is safe to log.
   */
  readonly dropped: readonly SandboxMcpDrop[];
}

type SandboxMcpEnvResult =
  | { readonly ok: true; readonly env: Record<string, string> }
  | { readonly ok: false; readonly reason: SandboxMcpDropReason };

function envOk(env: Record<string, string>): SandboxMcpEnvResult {
  return { ok: true, env };
}

function envDropped(reason: SandboxMcpDropReason): SandboxMcpEnvResult {
  return { ok: false, reason };
}

export interface InSandboxMcpOpts {
  /** The agent workspace cwd (file bridge pulls this back); also imagegen's output dir. */
  cwd: string;
  /** Per-sandbox stateless `sbx_` token (Vercel microVMs) — brokers every endpoint. */
  proxyToken?: string | null;
  /**
   * Per-audience broker tokens (`sbx_` on Vercel, revocable `rt_` on DigitalOcean).
   * Browser uses `sbx_` on Vercel and an exact-turn `rt_` token on runners.
   */
  proxyTokens?: RuntimeProxyTokens | null;
  /** Host proxy public base URL (e.g. https://studio.awesomic.com) for the broker. */
  proxyBaseUrl?: string | null;
}

/**
 * The turn's MCP config with its own temporary folder handed to the image
 * tools, so a mask or reference the agent wrote under `$TMPDIR` (as its prompt
 * tells it to) is not refused as outside the workspace. The folder is the
 * turn's filesystem policy `temporaryRoot`, never a tool argument; without a
 * policy the config is returned as it is and the tools read the workspace only.
 * Both the host entry and the in-sandbox rebuild below carry it.
 */
export function withImagegenTemporaryRoot(
  hostServers: McpServers | undefined,
  temporaryRoot: string | undefined,
): McpServers | undefined {
  const imagegen = hostServers?.imagegen;
  if (!hostServers || !imagegen || !temporaryRoot || !("command" in imagegen)) return hostServers;
  return {
    ...hostServers,
    imagegen: { ...imagegen, env: { ...hostEnvOf(imagegen), [SOMIC_TASK_TMPDIR_ENV]: temporaryRoot } },
  } as McpServers;
}

/** Read the per-spawn env the host attached to a server config (e.g. RAG_TEMPLATES_*). */
function hostEnvOf(hostEntry: unknown): Record<string, string> {
  const env = (hostEntry as { env?: unknown } | undefined)?.env;
  return env && typeof env === "object" ? (env as Record<string, string>) : {};
}

/**
 * Build the env for one in-sandbox MCP server, or the typed reason it cannot run
 * in this run (e.g. a broker-backed server without a token — exposing it would
 * mean a dead tool or a leaked secret, so we drop it and say why instead).
 */
function envForServer(
  name: (typeof IN_SANDBOX_MCP)[number],
  opts: InSandboxMcpOpts,
  hostEntry: unknown,
  proxyOrigin: string | null,
): SandboxMcpEnvResult {
  switch (name) {
    case "browser": {
      const browserToken = opts.proxyTokens?.browser;
      if (!proxyOrigin) return envDropped("missing_broker_origin");
      if (!browserToken) return envDropped("missing_broker_token");
      const runtimeToken = browserToken.startsWith(RUNTIME_TOKEN_PREFIX);
      return envOk({
        PLAYWRIGHT_BROWSERS_PATH: SANDBOX_PW_BROWSERS_PATH,
        BROWSE_BROKER_URL: `${proxyOrigin}${BROWSE_PROXY_PREFIX}`,
        BROWSE_BROKER_TOKEN: browserToken,
        SOMIC_TASK_CWD: opts.cwd,
        ...(runtimeToken && opts.proxyTokens?.sessionId ? { SOMIC_SESSION_ID: opts.proxyTokens.sessionId } : {}),
      });
    }
    case "quality":
      // Quality tools receive only the confined workspace and deterministic runtime paths.
      return envOk({
        PLAYWRIGHT_BROWSERS_PATH: SANDBOX_PW_BROWSERS_PATH,
        RUN_ARTIFACTS_DIR: opts.cwd,
        SOMIC_TASK_CWD: opts.cwd,
      });
    case "imagegen": {
      // Only brokerable with a per-sandbox token + proxy base; without them the
      // bundle has no way to reach OpenRouter that doesn't leak the real key.
      const imagegenToken = opts.proxyTokens?.openrouterImage;
      if (!proxyOrigin) return envDropped("missing_broker_origin");
      if (!imagegenToken) return envDropped("missing_broker_token");
      const env: Record<string, string> = {
        OPENROUTER_BASE_URL: `${proxyOrigin}${OPENROUTER_PROXY_PREFIX}/api/v1`,
        // The bundle authenticates with OPENROUTER_API_KEY; we hand it the proxy
        // token and the host /proxy/openrouter swaps it for the real key.
        OPENROUTER_API_KEY: imagegenToken,
        // The SDK spawns MCP outside the workspace; this points image output at cwd.
        SOMIC_TASK_CWD: opts.cwd,
        ...(opts.proxyTokens?.sessionId ? { SOMIC_SESSION_ID: opts.proxyTokens.sessionId } : {}),
        ...(opts.proxyTokens?.turnId ? { SOMIC_TURN_ID: opts.proxyTokens.turnId } : {}),
      };
      // Forward the host's model choice so the in-sandbox default matches the host.
      const hostEnv = hostEnvOf(hostEntry);
      // The turn's own temporary folder, set by `withImagegenTemporaryRoot` from the policy.
      const temporaryRoot = hostEnv[SOMIC_TASK_TMPDIR_ENV];
      if (temporaryRoot) env[SOMIC_TASK_TMPDIR_ENV] = temporaryRoot;
      const imageModel = hostEnv.IMAGE_GEN_MODEL;
      if (imageModel) env.IMAGE_GEN_MODEL = imageModel;
      const videoModel = hostEnv.VIDEO_GEN_MODEL;
      if (videoModel) env.VIDEO_GEN_MODEL = videoModel;
      return envOk(env);
    }
    case "templates": {
      // The thin client POSTs to the host /proxy/templates-rag broker (DB +
      // embedding key stay host-side). Needs the per-sandbox token + the run scope
      // the host attached to its templates config (rate-limit key).
      const templatesToken = opts.proxyTokens?.templatesRag ?? opts.proxyToken;
      if (!proxyOrigin) return envDropped("missing_broker_origin");
      if (!templatesToken) return envDropped("missing_broker_token");
      const hostEnv = hostEnvOf(hostEntry);
      const runId = hostEnv.RAG_TEMPLATES_RUN_ID;
      // No run scope → the host broker cannot rate-limit safely.
      if (!runId) return envDropped("missing_run_scope");
      return envOk({
        TEMPLATES_RAG_BROKER_URL: `${proxyOrigin}${TEMPLATES_RAG_PROXY_PREFIX}`,
        TEMPLATES_RAG_BROKER_TOKEN: templatesToken,
        ...(opts.proxyTokens?.sessionId ? { SOMIC_SESSION_ID: opts.proxyTokens.sessionId } : {}),
        RAG_TEMPLATES_RUN_ID: runId,
        RAG_TEMPLATES_PHASE: hostEnv.RAG_TEMPLATES_PHASE ?? "agent_turn",
        RAG_TEMPLATES_ROLE: hostEnv.RAG_TEMPLATES_ROLE ?? "agent",
      });
    }
    case "project_files": {
      // The sandbox client never receives DB/storage credentials. It forwards
      // project/file requests to the host broker, which authorizes against the
      // session-scoped task and returns only the authorized metadata/bytes.
      const projectFilesToken = opts.proxyTokens?.templatesRag ?? opts.proxyToken;
      const projectFilesMutationToken = opts.proxyTokens?.projectFilesMutation;
      if (!proxyOrigin) return envDropped("missing_broker_origin");
      if (!projectFilesToken || !projectFilesMutationToken) return envDropped("missing_broker_token");
      // The host's tree mode decides which organize tools the client offers.
      const treeMode = parseProjectFilesTreeMode(hostEnvOf(hostEntry)[PROJECT_FILES_TREE_MODE_ENV]);
      return envOk({
        PROJECT_FILES_BROKER_URL: `${proxyOrigin}${PROJECT_FILES_PROXY_PREFIX}`,
        PROJECT_FILES_BROKER_TOKEN: projectFilesToken,
        PROJECT_FILES_MUTATION_TOKEN: projectFilesMutationToken,
        SOMIC_TASK_CWD: opts.cwd,
        ...(opts.proxyTokens?.sessionId ? { SOMIC_SESSION_ID: opts.proxyTokens.sessionId } : {}),
        ...(treeMode === "files" ? {} : { [PROJECT_FILES_TREE_MODE_ENV]: treeMode }),
      });
    }
    case "site_management": {
      const siteManagementToken = opts.proxyTokens?.siteManagement;
      if (!proxyOrigin) return envDropped("missing_broker_origin");
      if (!siteManagementToken) return envDropped("missing_broker_token");
      return envOk({
        SITE_MANAGEMENT_BROKER_URL: `${proxyOrigin}${SITE_MANAGEMENT_PROXY_PREFIX}`,
        SITE_MANAGEMENT_BROKER_TOKEN: siteManagementToken,
        ...(opts.proxyTokens?.sessionId ? { SOMIC_SESSION_ID: opts.proxyTokens.sessionId } : {}),
      });
    }
    case "video_studio": {
      const videoStudioToken = opts.proxyTokens?.videoStudio ?? opts.proxyToken;
      if (!proxyOrigin) return envDropped("missing_broker_origin");
      if (!videoStudioToken) return envDropped("missing_broker_token");
      return envOk({
        VIDEO_STUDIO_BROKER_URL: `${proxyOrigin}${VIDEO_STUDIO_PROXY_PREFIX}`,
        VIDEO_STUDIO_BROKER_TOKEN: videoStudioToken,
        SOMIC_TASK_CWD: opts.cwd,
        ...(opts.proxyTokens?.sessionId ? { SOMIC_SESSION_ID: opts.proxyTokens.sessionId } : {}),
      });
    }
    case "memory": {
      const token = opts.proxyTokens?.memory;
      if (!proxyOrigin || !token) return envDropped(!proxyOrigin ? "missing_broker_origin" : "missing_broker_token");
      return envOk({
        MEMORY_BROKER_URL: `${proxyOrigin}${MEMORY_PROXY_PREFIX}`,
        MEMORY_BROKER_TOKEN: token,
        ...(hostEnvOf(hostEntry).MEMORY_MUTATION_GRANT
          ? { MEMORY_MUTATION_GRANT: hostEnvOf(hostEntry).MEMORY_MUTATION_GRANT }
          : {}),
      });
    }
    case "transfer": {
      const token = opts.proxyTokens?.transfer;
      if (!proxyOrigin || !token) return envDropped(!proxyOrigin ? "missing_broker_origin" : "missing_broker_token");
      return envOk({
        TRANSFER_BROKER_URL: `${proxyOrigin}${TRANSFER_PROXY_PREFIX}`,
        TRANSFER_BROKER_TOKEN: token,
      });
    }
    case "app_runtime": {
      // The in-runtime tool is a thin client to the host /proxy/app-runtime
      // broker. Droplets use an audience-pinned rt_ token; Vercel uses an
      // app.runtime sbx_ token bound to the current signed task turn and exact
      // running sandbox. Without either scoped token, keep the safety shim so the
      // agent does not Bash-start a hidden server.
      if (opts.proxyTokens?.appRuntime && proxyOrigin) {
        return envOk({
          APP_RUNTIME_BROKER_URL: `${proxyOrigin}${APP_RUNTIME_PROXY_PREFIX}`,
          APP_RUNTIME_BROKER_TOKEN: opts.proxyTokens.appRuntime,
          ...(opts.proxyTokens.sessionId ? { SOMIC_SESSION_ID: opts.proxyTokens.sessionId } : {}),
        });
      }
      return envOk({ APP_RUNTIME_UNSUPPORTED_REASON: APP_RUNTIME_SANDBOX_UNSUPPORTED_REASON });
    }
    case "studio_plan":
      return envOk({ SOMIC_TASK_CWD: opts.cwd });
    case "studio_docs": {
      const plan = parseAgentDocsPlan(hostEnvOf(hostEntry).SOMIC_DOCS_PLAN);
      return envOk({
        SOMIC_TASK_CWD: opts.cwd,
        ...(plan ? { SOMIC_DOCS_PLAN: plan } : {}),
      });
    }
  }
}

/**
 * A runner turn carries revocable `rt_` broker tokens (runtime/runtime-proxy-tokens.ts);
 * a Vercel turn carries `sbx_` ones. Any `rt_` token marks the delivery as a runner's.
 * This is the delivery-side reading of the same fact the worker passes to
 * `runtime-config.ts` as a runner backend kind: these opts carry no runtime kind,
 * and only `issueRuntimeProxyTokens` (runner turns) mints `rt_` tokens.
 * Both sides ask `runtime/mcp-bundle-set.ts` which servers a runner can start.
 */
function deliversToRunner(opts: InSandboxMcpOpts): boolean {
  return Object.values(opts.proxyTokens ?? {}).some(
    (token) => typeof token === "string" && token.startsWith(RUNTIME_TOKEN_PREFIX),
  );
}

/**
 * Rewrite the host MCP config to the in-sandbox subset, pointed at the baked
 * bundles, and report every requested server that did not make it.
 *
 * Returns only the requested servers among
 * {browser, quality, imagegen, templates, project_files, video_studio, app_runtime, studio_plan, studio_docs} that are runnable;
 * on a Droplet that is only the servers its bundle set installs.
 * The host-served {schedule, somic_user, skills} become streamable-HTTP entries
 * pointed at the host broker. Valid installed `tool_<slug>` HTTPS entries pass
 * through field by field.
 * Everything else — host-only servers such as deploy, unsupported integrations
 * such as figma, and invalid installed entries — is dropped with a typed reason
 * so the caller can tell the user which capability it lost.
 * A server the capability inventory never requested is absent, not dropped.
 */
export function inSandboxMcpDelivery(
  hostServers: McpServers | undefined,
  opts: InSandboxMcpOpts,
): InSandboxMcpDelivery {
  const out: Record<string, unknown> = {};
  const dropped: SandboxMcpDrop[] = [];
  let proxyOrigin: string | null = null;
  try {
    proxyOrigin = normalizeSandboxProxyOrigin(opts.proxyBaseUrl).origin;
  } catch {
    // Invalid or absent broker configuration makes broker-backed tools
    // unavailable. Never concatenate it or fall back to direct provider keys.
  }
  const runner = deliversToRunner(opts);
  for (const name of IN_SANDBOX_MCP) {
    const hostEntry = hostServers?.[name];
    if (!hostEntry) continue;
    if (runner && !dropletInstallsMcpBundle(name)) {
      // Its bundle is not on the runner's disk: the server would die before listing a tool.
      dropped.push({ server: name, reason: "runtime_bundle_unavailable" });
      continue;
    }
    const result = envForServer(name, opts, hostEntry, proxyOrigin);
    if (!result.ok) {
      // Requested but not runnable in this sandbox run.
      dropped.push({ server: name, reason: result.reason });
      continue;
    }
    const env = result.env;
    const alwaysLoad = (hostEntry as { alwaysLoad?: unknown }).alwaysLoad;
    // The unavailable app_runtime surface is a safety shim, not an optional tool.
    // Claude cannot reliably discover a deferred MCP server whose tool catalog
    // has not connected yet, which made it conclude that app_runtime was absent
    // and offer a manual preview fallback. Keep the unavailable shim visible on
    // turn 1 so its structured "do not Bash-start" guidance is authoritative.
    const effectiveAlwaysLoad = name === "app_runtime" && "APP_RUNTIME_UNSUPPORTED_REASON" in env ? true : alwaysLoad;
    out[name] = {
      type: "stdio",
      command: "bun",
      args: [`${SANDBOX_MCP_DIR}/${SANDBOX_MCP_BUNDLES[name]}`],
      env,
      // Preserve only the typed loading policy while rebuilding the command/env.
      // Copying the full host entry would leak host paths and credentials.
      ...(typeof effectiveAlwaysLoad === "boolean" ? { alwaysLoad: effectiveAlwaysLoad } : {}),
    };
  }
  // Host-served first-party servers: the VM gets only the URL and its scoped
  // token. Without either, the server is dropped with the typed reason rather
  // than mounted as a dead endpoint.
  for (const name of STUDIO_TOOLS_MCP_SERVERS) {
    const hostEntry = hostServers?.[name];
    if (!hostEntry) continue;
    const token = opts.proxyTokens?.studioTools;
    if (!proxyOrigin || !token) {
      dropped.push({ server: name, reason: !proxyOrigin ? "missing_broker_origin" : "missing_broker_token" });
      continue;
    }
    const alwaysLoad = (hostEntry as { alwaysLoad?: unknown }).alwaysLoad;
    out[name] = {
      type: "http",
      url: studioToolsMcpUrl(proxyOrigin, name),
      headers: { Authorization: `Bearer ${token}` },
      ...(typeof alwaysLoad === "boolean" ? { alwaysLoad } : {}),
    };
  }
  // Installed remote servers were already admitted by mcp-runtime-merge's
  // egress and trust checks. Rebuild their transport field by field so the
  // team-owned URL and headers reach the provider without copying unrelated
  // host entry fields.
  for (const [name, hostEntry] of Object.entries(hostServers ?? {})) {
    if (!INSTALLED_TOOL_MCP_SERVER_KEY_PATTERN.test(name)) continue;
    const remoteEntry = parseInstalledRemoteMcpEntry(hostEntry);
    if (remoteEntry) out[name] = { type: "http", ...remoteEntry };
  }
  // Anything the host asked for that this mapper has no in-sandbox rebuild or
  // validated installed-remote pass-through for.
  for (const name of Object.keys(hostServers ?? {})) {
    if (!IN_SANDBOX_MCP_NAMES.has(name) && !isStudioToolsMcpServer(name) && !Object.hasOwn(out, name)) {
      dropped.push({ server: name, reason: "not_in_sandbox_subset" });
    }
  }
  return { mcpServers: out as McpServers, dropped };
}

/**
 * The one validator for a host `{type:"http"}` installed-tool entry. Both the
 * sandbox rebuild above and Cursor's `mcp.json` writer read the transport
 * through this, so neither provider can admit a shape the other rejects.
 * Returns null for anything that is not an HTTPS entry with string headers.
 */
export function parseInstalledRemoteMcpEntry(
  hostEntry: unknown,
): { url: string; headers?: Record<string, string>; alwaysLoad?: boolean } | null {
  if (!hostEntry || typeof hostEntry !== "object" || Array.isArray(hostEntry)) return null;
  const entry = hostEntry as Record<string, unknown>;
  if (entry.type !== "http" || !isHttpsUrl(entry.url)) return null;

  let headers: Record<string, string> | undefined;
  if (entry.headers !== undefined) {
    if (!entry.headers || typeof entry.headers !== "object" || Array.isArray(entry.headers)) return null;
    headers = {};
    for (const [key, value] of Object.entries(entry.headers)) {
      if (typeof value !== "string") return null;
      headers[key] = value;
    }
  }

  return {
    url: entry.url,
    ...(headers ? { headers } : {}),
    ...(typeof entry.alwaysLoad === "boolean" ? { alwaysLoad: entry.alwaysLoad } : {}),
  };
}

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/** The delivered map alone, for callers that do not report dropped capabilities. */
export function inSandboxMcpServers(hostServers: McpServers | undefined, opts: InSandboxMcpOpts): McpServers {
  return inSandboxMcpDelivery(hostServers, opts).mcpServers;
}

/** Exact JSON document written to Claude's sandbox `--mcp-config` file. */
export function serializeClaudeSandboxMcpConfig(mcpServers: McpServers): string {
  return JSON.stringify({ mcpServers });
}
