/**
 * DigitalOcean Droplet runtime — named wire contracts (single source of truth).
 *
 * Every wire/semantic literal that crosses a producer/consumer boundary for the
 * persistent paid runtime lives here once (AGENTS.md § Non-negotiable implementation rules): server statuses,
 * runtime-token audiences, `runtime_events` types, runner RPC method names,
 * runtime backend-kind tokens, lifecycle actions, and the deterministic
 * Droplet name/tag dedup contract. Consumers (stores, routes, the DO client,
 * the provisioning worker, the proxy broker, the UI) import these — never
 * re-inline the strings. Each value is pinned by `__tests__/runtime-wire.test.ts`
 * so a rename or reorder is caught.
 *
 * These are the DB/wire statuses (UNDERSCORE). UI display metadata lives in the
 * frontend runtime-server helpers; it is not the wire contract.
 *
 * This module is pure (no IO; its one import is the cloud runner's identity constants, also pure), so it
 * is safe to import anywhere.
 */

import { CLOUD_RUNNER_NAME, CLOUD_RUNNER_PROVIDER } from "../sandbox/cloud-runner/cloud-runner-identity.ts";

/** The hosted cloud runner's name in runner-facing messages and logs. */
export { CLOUD_RUNNER_NAME };

/** Provider discriminators for the shared persistent runner lane. */
export const RUNTIME_PROVIDER_DIGITALOCEAN = "digitalocean";
/** The hosted cloud runner's stored provider value (Awesomic Cloud); neutral in the open-source edition. */
export const RUNTIME_PROVIDER_CLOUD_RUNNER = CLOUD_RUNNER_PROVIDER;
/** `sandbox_compute_usage.model` of a cloud runner's awake time. */
export const CLOUD_RUNNER_COMPUTE_MODEL = `${RUNTIME_PROVIDER_CLOUD_RUNNER}_vm` as const;
export const RUNNER_RUNTIME_PROVIDERS = [RUNTIME_PROVIDER_DIGITALOCEAN, RUNTIME_PROVIDER_CLOUD_RUNNER] as const;
export type RunnerRuntimeProvider = (typeof RUNNER_RUNTIME_PROVIDERS)[number];
export function isRunnerRuntimeProvider(value: unknown): value is RunnerRuntimeProvider {
  return value === RUNTIME_PROVIDER_DIGITALOCEAN || value === RUNTIME_PROVIDER_CLOUD_RUNNER;
}

/** Private worker-to-runner-hub HTTP wire contract. */
export const RUNNER_HUB_RPC_PATH = "/internal/runtime/runner/hub/rpc";
export const RUNNER_HUB_PREVIEW_PATH = "/internal/runtime/runner/hub/preview";
export const RUNNER_HUB_SERVER_QUERY_KEY = "server";

/**
 * `runtime_servers.status` lifecycle (RFC "Suggested statuses"). Order is the
 * lifecycle order; the characterization test pins the full set + order.
 */
export const RUNTIME_SERVER_STATUSES = [
  "quoted",
  "checkout_pending",
  "paid_awaiting_provision",
  "provisioning",
  "bootstrapping",
  "active",
  "rebooting",
  "paused",
  "payment_past_due",
  "suspended",
  "abuse_suspended",
  "provision_failed",
  "deleting",
  "deleted",
] as const;
export type RuntimeServerStatus = (typeof RUNTIME_SERVER_STATUSES)[number];
export function isRuntimeServerStatus(value: unknown): value is RuntimeServerStatus {
  return typeof value === "string" && (RUNTIME_SERVER_STATUSES as readonly string[]).includes(value);
}

/**
 * Statuses where a server is billable on DigitalOcean (Droplet exists, billing
 * runs create→destroy, powered-off still bills). Used by the suspended-grace
 * reaper and admin cost views. `quoted`/`checkout_pending`/`paid_awaiting_provision`
 * pre-date the Droplet; terminal `deleted` is gone.
 */
export const RUNTIME_SERVER_BILLABLE_STATUSES = [
  "provisioning",
  "bootstrapping",
  "active",
  "rebooting",
  "paused",
  "payment_past_due",
  "suspended",
  "abuse_suspended",
  "deleting",
] as const;

/** Non-terminal statuses the orphan reaper must never destroy (sweeper owns them). */
export const RUNTIME_SERVER_NON_TERMINAL_STATUSES = [
  "quoted",
  "checkout_pending",
  "paid_awaiting_provision",
  "provisioning",
  "bootstrapping",
  "active",
  "rebooting",
  "paused",
  "payment_past_due",
  "suspended",
  "abuse_suspended",
] as const;

/**
 * Rows in `deleting` are intentionally excluded from the reaper keep-set. A
 * failed teardown can leave the row there while the Droplet keeps billing; the
 * reaper must retry provider deletion instead of treating it as live work.
 */
export const RUNTIME_SERVER_REAPER_KEEP_STATUSES = RUNTIME_SERVER_NON_TERMINAL_STATUSES;

/** Terminal statuses (no further lifecycle transitions). */
export const RUNTIME_SERVER_TERMINAL_STATUSES = ["provision_failed", "deleted"] as const;

/**
 * User-driven lifecycle actions accepted by `POST /runtime/servers/:id/actions`.
 * Operator-only force actions (suspend/abuse-suspend/revoke/reap) are admin
 * routes, not part of this user-action set.
 */
// `resize` is deliberately absent until it ships end-to-end (re-quote + power-off
// flow) — an accepted-but-501 wire value invites consumers to render a dead action.
export const RUNTIME_SERVER_ACTIONS = ["start", "stop", "reboot", "delete"] as const;
export type RuntimeServerAction = (typeof RUNTIME_SERVER_ACTIONS)[number];
export function isRuntimeServerAction(value: unknown): value is RuntimeServerAction {
  return typeof value === "string" && (RUNTIME_SERVER_ACTIONS as readonly string[]).includes(value);
}

/** `health_status` for active health polling. `degraded` displays as "Needs attention". */
export const RUNTIME_HEALTH_STATUSES = ["unknown", "healthy", "degraded", "unreachable"] as const;
export type RuntimeHealthStatus = (typeof RUNTIME_HEALTH_STATUSES)[number];

/**
 * `runtime_tokens.audience` — every proxy/runner/log/preview endpoint pins exactly
 * one audience. A token is valid only against its audience's endpoint (RFC).
 */
export const RUNTIME_TOKEN_AUDIENCES = [
  "llm.openai",
  "llm.anthropic",
  "llm.cursor",
  "llm.openrouter",
  "openrouter.image",
  "templates.rag",
  "project.files.mutation",
  "site.management",
  "video.studio",
  "app.runtime",
  "memory",
  "transfer",
  "studio.tools",
  "browser.browse",
  "runner.heartbeat",
  "runner.command",
  "runner.provision",
  "logs.ingest",
  "preview.route",
] as const;
export type RuntimeTokenAudience = (typeof RUNTIME_TOKEN_AUDIENCES)[number];
export function isRuntimeTokenAudience(value: unknown): value is RuntimeTokenAudience {
  return typeof value === "string" && (RUNTIME_TOKEN_AUDIENCES as readonly string[]).includes(value);
}

/** Plaintext runtime-token prefix (the on-Droplet bearer value). */
export const RUNTIME_TOKEN_PREFIX = "rt_";

/**
 * Named per-audience constants for the values re-typed inline across producer/
 * consumer call sites (§5 #12) — import these instead of the string literal.
 * Excludes runner-daemon.ts, which is a dependency-isolated bundle shipped to
 * the Droplet and deliberately cannot import from the rest of worker-engine.
 */
export const RUNTIME_TOKEN_AUDIENCE_RUNNER_HEARTBEAT: RuntimeTokenAudience = "runner.heartbeat";
export const RUNTIME_TOKEN_AUDIENCE_RUNNER_COMMAND: RuntimeTokenAudience = "runner.command";
export const RUNTIME_TOKEN_AUDIENCE_RUNNER_PROVISION: RuntimeTokenAudience = "runner.provision";
export const RUNTIME_TOKEN_AUDIENCE_PREVIEW_ROUTE: RuntimeTokenAudience = "preview.route";
export const RUNTIME_TOKEN_AUDIENCE_LLM_OPENAI: RuntimeTokenAudience = "llm.openai";
export const RUNTIME_TOKEN_AUDIENCE_LLM_ANTHROPIC: RuntimeTokenAudience = "llm.anthropic";
export const RUNTIME_TOKEN_AUDIENCE_LLM_CURSOR: RuntimeTokenAudience = "llm.cursor";
export const RUNTIME_TOKEN_AUDIENCE_LLM_OPENROUTER: RuntimeTokenAudience = "llm.openrouter";
export const RUNTIME_TOKEN_AUDIENCE_OPENROUTER_IMAGE: RuntimeTokenAudience = "openrouter.image";
export const RUNTIME_TOKEN_AUDIENCE_TEMPLATES_RAG: RuntimeTokenAudience = "templates.rag";
export const RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION: RuntimeTokenAudience = "project.files.mutation";
export const RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT: RuntimeTokenAudience = "site.management";
export const RUNTIME_TOKEN_AUDIENCE_VIDEO_STUDIO: RuntimeTokenAudience = "video.studio";
export const RUNTIME_TOKEN_AUDIENCE_APP_RUNTIME: RuntimeTokenAudience = "app.runtime";
export const RUNTIME_TOKEN_AUDIENCE_MEMORY: RuntimeTokenAudience = "memory";
export const RUNTIME_TOKEN_AUDIENCE_TRANSFER: RuntimeTokenAudience = "transfer";
/** Host-served schedule / ask-user / skills MCP servers (`/proxy/studio-tools`). */
export const RUNTIME_TOKEN_AUDIENCE_STUDIO_TOOLS: RuntimeTokenAudience = "studio.tools";
/** Host-side SSRF-guarded Browser broker used by runner turns. */
export const RUNTIME_TOKEN_AUDIENCE_BROWSER_BROWSE: RuntimeTokenAudience = "browser.browse";
export const APP_RUNTIME_PROVISION_TOOL_NAME = "app_runtime_provision";

export const RUNNER_HEARTBEAT_INTERVAL_MS = 30_000;
export const RUNNER_HEARTBEAT_RETRY_MS = 10_000;
/** Lost successor replies may be replaced after ten normal heartbeat intervals. */
export const RUNTIME_RUNNER_HEARTBEAT_SUCCESSOR_REISSUE_AFTER_MS = 10 * RUNNER_HEARTBEAT_INTERVAL_MS;
/** A missing successor is stalled only after the reissue window and its next normal heartbeat. */
export const RUNNER_HEARTBEAT_ROTATION_STALL_AFTER_MS =
  RUNTIME_RUNNER_HEARTBEAT_SUCCESSOR_REISSUE_AFTER_MS + RUNNER_HEARTBEAT_INTERVAL_MS;

/**
 * Absolute path where cloud-init installs the app_runtime MCP client bundle on a
 * droplet AND where the in-droplet agent CLI spawns it. A plain literal because
 * this module is import-free (safe to import into the daemon bundle); the
 * derivation from `SANDBOX_MCP_DIR`/`SANDBOX_MCP_BUNDLES.app_runtime` is pinned
 * against this literal in `runner-bootstrap.test.ts`, so the delivery path
 * (runner-bootstrap cloud-init), the presence check (runner daemon), and the
 * spawn path (`inSandboxMcpServers`) can never diverge.
 */
export const RUNTIME_DROPLET_MCP_APP_RUNTIME_BUNDLE_PATH = "/opt/somic-mcp/mcp-app-runtime.js";
export const RUNTIME_DROPLET_MCP_STUDIO_DOCS_BUNDLE_PATH = "/opt/somic-mcp/mcp-studio-docs.js";

/**
 * Heartbeat body field (runner daemon -> control plane) AND the
 * `runtime_servers.provider_metadata` key it is persisted under: whether the
 * droplet actually has the app_runtime MCP bundle on disk right now. The host
 * gate keeps the app_runtime MCP server ONLY when this is strictly true, so a
 * transient boot-time bundle-fetch failure (fail-open cloud-init) can never make
 * the agent CLI spawn a stdio server whose bundle file is missing. Version alone
 * is not enough: `RUNTIME_RUNNER_BOOTSTRAP_VERSION` is a static systemd env
 * reported regardless of whether the fetch actually landed.
 */
export const APP_RUNTIME_MCP_READY_KEY = "app_runtime_mcp_ready";
export const STUDIO_DOCS_MCP_READY_KEY = "studio_docs_mcp_ready";
/** Closed runner bundle ids, shared by the heartbeat producer and parser. */
export const RUNTIME_MCP_BUNDLE_NAMES = [
  "app_runtime",
  "studio_docs",
  "project_files",
  "quality",
  "imagegen",
  "browser",
] as const;
export type RuntimeMcpBundleName = (typeof RUNTIME_MCP_BUNDLE_NAMES)[number];
/** Per-bundle on-disk readiness reported by daemon v15 and newer. */
export const RUNTIME_MCP_BUNDLES_READY_KEY = "mcp_bundles_ready";

export function isRuntimeMcpBundleName(value: string): value is RuntimeMcpBundleName {
  return (RUNTIME_MCP_BUNDLE_NAMES as readonly string[]).includes(value);
}

/** Parse the heartbeat wire value once: only named bundles with boolean readiness survive. */
export function parseRuntimeMcpBundleReadiness(raw: unknown): Partial<Record<RuntimeMcpBundleName, boolean>> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const readiness: Partial<Record<RuntimeMcpBundleName, boolean>> = {};
  for (const [name, ready] of Object.entries(raw)) {
    if (isRuntimeMcpBundleName(name) && typeof ready === "boolean") readiness[name] = ready;
  }
  return readiness;
}
/** Root-owned helper/source/ABI/smoke attestation reported by the runtime runner. */
export const FILESYSTEM_CONFINEMENT_READINESS_KEY = "filesystem_confinement_readiness";

/**
 * `runtime_events.type` (RFC audit list). Append-only; never renumber/rename an
 * existing value (it is a persisted wire contract). Payloads pass through the
 * encoded-aware redactor before any row is written.
 */
export const RUNTIME_EVENT_TYPES = [
  "quote_created",
  "checkout_started",
  "checkout_completed",
  "provisioning_started",
  "droplet_created",
  "firewall_applied",
  "runner_registered",
  "app_attached",
  "app_started",
  "app_stopped",
  "server_suspended",
  "server_deleted",
  "token_issued",
  "token_revoked",
  "subscription_canceled",
  "invoice_refunded",
  "tenant_erasure_requested",
  "tenant_erasure_completed",
  "payment_past_due",
  "suspended_non_payment",
  "suspended_abuse",
  "orphan_reaped",
  "break_glass_ssh",
  "provider_api_error",
  "security_smoke_result",
  "provision_failed",
] as const;
export type RuntimeEventType = (typeof RUNTIME_EVENT_TYPES)[number];
export function isRuntimeEventType(value: unknown): value is RuntimeEventType {
  return typeof value === "string" && (RUNTIME_EVENT_TYPES as readonly string[]).includes(value);
}

/**
 * Subset of RUNTIME_EVENT_TYPES exposed on the team-facing events endpoint
 * (GET /runtime/servers/:id/events) — the lifecycle + billing story only.
 * Operator/security audit entries (token_*, break_glass_ssh,
 * security_smoke_result, provider_api_error, orphan_reaped, tenant_erasure_*,
 * suspended_abuse, firewall_applied) stay off the wire — same curation rule as
 * toServerDto (never leak provider/operator internals to a team). Also excludes
 * runner_registered, which the 30s heartbeat re-appends and would drown the log.
 */
export const RUNTIME_TEAM_VISIBLE_EVENT_TYPES = [
  "quote_created",
  "checkout_started",
  "checkout_completed",
  "provisioning_started",
  "droplet_created",
  "app_attached",
  "app_started",
  "app_stopped",
  "server_suspended",
  "suspended_non_payment",
  "payment_past_due",
  "provision_failed",
  "subscription_canceled",
  "invoice_refunded",
  "server_deleted",
] as const satisfies readonly RuntimeEventType[];

/**
 * Awesomic runner daemon RPC method names (the SandboxHandle-equivalent surface
 * the runner exposes). Worker↔runner contract skew is gated by these constants.
 */
export const RUNNER_RPC_METHODS = {
  batch: "batch",
  readFile: "readFile",
  readPrivateFile: "readPrivateFile",
  writeFile: "writeFile",
  writeFilesFromKit: "writeFilesFromKit",
  writePrivateFile: "writePrivateFile",
  writePrivateAuthFile: "writePrivateAuthFile",
  removeFile: "removeFile",
  exists: "exists",
  mkdir: "mkdir",
  runCommand: "runCommand",
  runCommandDetached: "runCommandDetached",
  provisionAppRuntime: "provisionAppRuntime",
  logs: "logs",
  wait: "wait",
  kill: "kill",
  health: "health",
  devServerStatus: "devServerStatus",
} as const;
export type RunnerRpcMethod = (typeof RUNNER_RPC_METHODS)[keyof typeof RUNNER_RPC_METHODS];

/** One owner for the largest raw file body carried by a runner RPC or bridge batch. */
export const MAX_SANDBOX_WRITE_BATCH_BYTES = 8 * 1024 * 1024;

/** Short, confined filesystem operations accepted inside a runner `batch`. */
export const RUNNER_RPC_BATCHABLE_METHODS: ReadonlySet<RunnerRpcMethod> = new Set([
  RUNNER_RPC_METHODS.readFile,
  RUNNER_RPC_METHODS.writeFile,
  RUNNER_RPC_METHODS.writeFilesFromKit,
  RUNNER_RPC_METHODS.removeFile,
  RUNNER_RPC_METHODS.exists,
  RUNNER_RPC_METHODS.mkdir,
]);
export const RUNNER_RPC_BATCH_MAX_STEPS = 64;

interface RunnerRpcReadFileParams {
  path: string;
  offset?: number;
  length?: number;
}

interface RunnerRpcWriteFileParams {
  path: string;
  content_base64: string;
  mode?: number;
  offset?: number;
  /** The whole file's length, sent with every ranged chunk; daemons before v23 ignore it. */
  size?: number;
}

export const STUDIO_KIT_ROOT = "/opt/studio-kit";
export const STUDIO_KIT_MAX_FILES_PER_CALL = 1_000;
/** Mode a kit write requests and must carry; the shared workspace writer lands it as 0660. */
export const STUDIO_KIT_FILE_MODE = 0o640;

export interface RunnerRpcKitFile {
  path: string;
  sha256: string;
  mode: typeof STUDIO_KIT_FILE_MODE;
}

interface RunnerRpcWriteFilesFromKitParams {
  files: RunnerRpcKitFile[];
}

export type RunnerRpcBatchStep =
  | { method: typeof RUNNER_RPC_METHODS.readFile; params: RunnerRpcReadFileParams }
  | { method: typeof RUNNER_RPC_METHODS.writeFile; params: RunnerRpcWriteFileParams }
  | { method: typeof RUNNER_RPC_METHODS.writeFilesFromKit; params: RunnerRpcWriteFilesFromKitParams }
  | { method: typeof RUNNER_RPC_METHODS.removeFile; params: { path: string } }
  | { method: typeof RUNNER_RPC_METHODS.exists; params: { path: string } }
  | { method: typeof RUNNER_RPC_METHODS.mkdir; params: { path: string; recursive?: boolean } };

/** Runtime-private root reserved for materialized personal provider auth. */
export const RUNTIME_PROVIDER_AUTH_ROOT = "/tmp/awesomic-provider-auth";
/** Runtime-private root for Claude session state when a turn has no writable state root. */
export const RUNTIME_PROVIDER_CLAUDE_STATE_ROOT = "/tmp/awesomic-provider-claude-state";
/** The only tenant identity allowed to run agent-authored code on a runtime droplet. */
export const RUNTIME_APP_USER = "awesomic-app";

/**
 * Dynamic-app preview wire contract (gateway ↔ runner). The gateway proxies a
 * browser request to the runner's `/preview` endpoint, which forwards it to the
 * tenant app's dev-server on loopback. These literals cross that boundary, so
 * they live here (§5 #12) and are pinned by the characterization test.
 */

/**
 * Direct-path header the gateway sets to tell the runner which loopback port the
 * app dev-server listens on. The value is server-trusted (read from the active
 * attachment's `public_port`), NOT browser-supplied. The runner still treats it
 * as untrusted input: it must be an integer 1-65535 and must NOT equal the
 * runner's own control port (no self-proxy), else the runner falls back to its
 * configured `appPreviewOrigin`.
 */
export const RUNTIME_PREVIEW_PORT_HEADER = "x-somic-preview-port";

/**
 * Request headers the preview proxy MAY forward from the browser to the tenant
 * app. Everything else is dropped — critically `authorization` (the preview
 * token) and `cookie` (Studio session) must NEVER reach adversarial tenant code,
 * and `host` must not be spoofable. Lower-cased for direct comparison.
 */
export const RUNTIME_PREVIEW_SAFE_REQUEST_HEADERS = [
  "content-type",
  "accept",
  "accept-language",
  "x-requested-with",
] as const;

/** Max request body the preview proxy relays to the app (tunnel path buffers it). */
export const RUNTIME_PREVIEW_MAX_REQUEST_BODY_BYTES = 8 * 1024 * 1024;
/** Max app response body the tunnel path buffers before aborting (worker OOM guard). */
export const RUNTIME_PREVIEW_MAX_RESPONSE_BODY_BYTES = 16 * 1024 * 1024;

/**
 * Scoped runtime-token TTLs. One boundary source for both the dev-server route
 * and the project-server DTO (§5 #12): a `preview.route` token feeds a browser
 * URL (1h TTL), while a `runner.command` token authorizes arbitrary exec on the
 * Droplet, so it gets a shorter life that also bounds any cache reuse.
 */
export const RUNTIME_PREVIEW_TOKEN_TTL_MS = 60 * 60 * 1000;
export const RUNTIME_RUNNER_TOKEN_TTL_MS = 10 * 60 * 1000;

/** Independently supplied session scope for DB-backed rt_ broker requests. */
export const RUNTIME_PROXY_SESSION_ID_HEADER = "x-somic-runtime-session-id";
export const RUNTIME_PROXY_TURN_ID_HEADER = "x-somic-runtime-turn-id";

/** Header map for a broker client; empty for non-runtime/stateless calls. */
export function runtimeProxySessionHeaders(sessionId?: string | null, turnId?: string | null): Record<string, string> {
  return {
    ...(sessionId ? { [RUNTIME_PROXY_SESSION_ID_HEADER]: sessionId } : {}),
    ...(turnId ? { [RUNTIME_PROXY_TURN_ID_HEADER]: turnId } : {}),
  };
}

/**
 * Runtime backend selection tokens (returned by `selectRuntimeBackendKind`):
 * an active persistent runner attachment wins, then the Vercel sandbox, then host/noop.
 */
export const RUNTIME_BACKEND_KINDS = [
  RUNTIME_PROVIDER_DIGITALOCEAN,
  RUNTIME_PROVIDER_CLOUD_RUNNER,
  "vercel",
  "host",
] as const;
export type RuntimeBackendKind = (typeof RUNTIME_BACKEND_KINDS)[number];

/**
 * Deterministic Droplet name + tag dedup contract. DigitalOcean exposes NO
 * idempotency key on `POST /v2/droplets`, so the worker stamps a deterministic
 * name plus a unique `runtime_server_id` tag, lists Droplets by that tag first,
 * and reuses a match instead of creating a second Droplet (RFC). The tag is the
 * only dedup key and is persisted on the row before the create call.
 */
export const RUNTIME_SERVER_NAME_PREFIX = "awesomic-rt-";
export const RUNTIME_SERVER_TAG_PREFIX = "awesomic-runtime-server-";
/** Base fleet tag. Do NOT use bare for reap/create when multiple environments
 *  share one DigitalOcean account — use deriveRuntimeFleetTag() so it is env-scoped. */
export const RUNTIME_FLEET_TAG = "awesomic-runtime-fleet";

/**
 * Environment-scoped fleet tag. `reapOrphans()` lists droplets by this tag and
 * DELETES any not tracked in THIS worker's DB. When several environments (dev,
 * prod, ...) share one DigitalOcean account+token, a GLOBAL tag makes each env's
 * reaper delete the OTHER envs' droplets (absent from its DB) — observed on dev:
 * prod's reaper destroyed dev's droplets minutes after creation. Deriving a
 * per-env suffix from the control-plane host keeps every env's create+reap scoped
 * to its own fleet. Falls back to the bare base tag only when no control-plane URL
 * is available (single-env / legacy).
 */
export function deriveRuntimeFleetTag(controlPlaneUrl?: string | null): string {
  let host = "";
  if (controlPlaneUrl) {
    try {
      host = new URL(controlPlaneUrl).host;
    } catch {
      host = "";
    }
  }
  const slug = host
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug ? `${RUNTIME_FLEET_TAG}-${slug}` : RUNTIME_FLEET_TAG;
}

/** Stable per-server Droplet name (DigitalOcean name charset: a-z0-9.-). */
export function runtimeServerName(serverId: string): string {
  return `${RUNTIME_SERVER_NAME_PREFIX}${serverId}`;
}

/** Unique dedup/reconciliation tag for a server's provider resources. */
export function runtimeServerTag(serverId: string): string {
  return `${RUNTIME_SERVER_TAG_PREFIX}${serverId}`;
}

/** Inverse of `runtimeServerTag`; returns null for any non-matching tag. */
export function serverIdFromRuntimeTag(tag: string): string | null {
  return tag.startsWith(RUNTIME_SERVER_TAG_PREFIX) ? tag.slice(RUNTIME_SERVER_TAG_PREFIX.length) : null;
}
