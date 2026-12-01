/**
 * Characterization tests pinning every DigitalOcean runtime wire value
 * (AGENTS.md § Non-negotiable implementation rules). A rename, reorder, or dropped status/audience/event/RPC
 * method breaks here, surfacing a wire-contract change at review time.
 */
import { describe, expect, test } from "bun:test";

import {
  APP_RUNTIME_MCP_READY_KEY,
  CLOUD_RUNNER_COMPUTE_MODEL,
  CLOUD_RUNNER_NAME,
  deriveRuntimeFleetTag,
  FILESYSTEM_CONFINEMENT_READINESS_KEY,
  isRunnerRuntimeProvider,
  isRuntimeServerAction,
  isRuntimeServerStatus,
  isRuntimeTokenAudience,
  MAX_SANDBOX_WRITE_BATCH_BYTES,
  parseRuntimeMcpBundleReadiness,
  RUNNER_HUB_PREVIEW_PATH,
  RUNNER_HUB_RPC_PATH,
  RUNNER_HUB_SERVER_QUERY_KEY,
  RUNNER_RPC_BATCHABLE_METHODS,
  RUNNER_RPC_METHODS,
  RUNNER_RUNTIME_PROVIDERS,
  RUNTIME_BACKEND_KINDS,
  RUNTIME_DROPLET_MCP_APP_RUNTIME_BUNDLE_PATH,
  RUNTIME_DROPLET_MCP_STUDIO_DOCS_BUNDLE_PATH,
  RUNTIME_EVENT_TYPES,
  RUNTIME_FLEET_TAG,
  RUNTIME_HEALTH_STATUSES,
  RUNTIME_MCP_BUNDLE_NAMES,
  RUNTIME_MCP_BUNDLES_READY_KEY,
  RUNTIME_PREVIEW_MAX_REQUEST_BODY_BYTES,
  RUNTIME_PREVIEW_MAX_RESPONSE_BODY_BYTES,
  RUNTIME_PREVIEW_PORT_HEADER,
  RUNTIME_PREVIEW_SAFE_REQUEST_HEADERS,
  RUNTIME_PREVIEW_TOKEN_TTL_MS,
  RUNTIME_PROVIDER_AUTH_ROOT,
  RUNTIME_PROVIDER_CLOUD_RUNNER,
  RUNTIME_PROVIDER_DIGITALOCEAN,
  RUNTIME_PROXY_SESSION_ID_HEADER,
  RUNTIME_PROXY_TURN_ID_HEADER,
  RUNTIME_RUNNER_TOKEN_TTL_MS,
  RUNTIME_SERVER_ACTIONS,
  RUNTIME_SERVER_NAME_PREFIX,
  RUNTIME_SERVER_REAPER_KEEP_STATUSES,
  RUNTIME_SERVER_STATUSES,
  RUNTIME_SERVER_TAG_PREFIX,
  RUNTIME_SERVER_TERMINAL_STATUSES,
  RUNTIME_TEAM_VISIBLE_EVENT_TYPES,
  RUNTIME_TOKEN_AUDIENCE_APP_RUNTIME,
  RUNTIME_TOKEN_AUDIENCE_BROWSER_BROWSE,
  RUNTIME_TOKEN_AUDIENCE_LLM_CURSOR,
  RUNTIME_TOKEN_AUDIENCE_LLM_OPENROUTER,
  RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT,
  RUNTIME_TOKEN_AUDIENCES,
  runtimeProxySessionHeaders,
  runtimeServerName,
  runtimeServerTag,
  STUDIO_DOCS_MCP_READY_KEY,
  STUDIO_KIT_FILE_MODE,
  STUDIO_KIT_MAX_FILES_PER_CALL,
  STUDIO_KIT_ROOT,
  serverIdFromRuntimeTag,
} from "../runtime-wire.ts";

describe("runtime-wire constants", () => {
  test("runner hub paths and server query key are pinned once", () => {
    expect(RUNNER_HUB_RPC_PATH).toBe("/internal/runtime/runner/hub/rpc");
    expect(RUNNER_HUB_PREVIEW_PATH).toBe("/internal/runtime/runner/hub/preview");
    expect(RUNNER_HUB_SERVER_QUERY_KEY).toBe("server");
  });

  test("runtime proxy session and turn headers are pinned and omitted without known authority", () => {
    expect(RUNTIME_PROXY_SESSION_ID_HEADER).toBe("x-somic-runtime-session-id");
    expect(RUNTIME_PROXY_TURN_ID_HEADER).toBe("x-somic-runtime-turn-id");
    expect(
      runtimeProxySessionHeaders("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", "11111111-2222-4333-8444-555555555555"),
    ).toEqual({
      "x-somic-runtime-session-id": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      "x-somic-runtime-turn-id": "11111111-2222-4333-8444-555555555555",
    });
    expect(runtimeProxySessionHeaders(null)).toEqual({});
  });

  test("runner provider tokens and guard are closed", () => {
    expect(RUNTIME_PROVIDER_DIGITALOCEAN).toBe("digitalocean");
    expect(RUNNER_RUNTIME_PROVIDERS).toEqual(["digitalocean", RUNTIME_PROVIDER_CLOUD_RUNNER]);
    expect(isRunnerRuntimeProvider("digitalocean")).toBe(true);
    expect(isRunnerRuntimeProvider(RUNTIME_PROVIDER_CLOUD_RUNNER)).toBe(true);
    expect(isRunnerRuntimeProvider("vercel")).toBe(false);
    expect(isRunnerRuntimeProvider(null)).toBe(false);
  });

  test("server statuses pinned (full set + order)", () => {
    expect(RUNTIME_SERVER_STATUSES).toEqual([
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
    ]);
  });

  test("terminal statuses pinned", () => {
    expect(RUNTIME_SERVER_TERMINAL_STATUSES).toEqual(["provision_failed", "deleted"]);
  });

  test("reaper keep statuses exclude deleting so stuck billable Droplets are retried", () => {
    expect(RUNTIME_SERVER_REAPER_KEEP_STATUSES).toContain("active");
    expect(RUNTIME_SERVER_REAPER_KEEP_STATUSES).toContain("bootstrapping");
    expect(RUNTIME_SERVER_REAPER_KEEP_STATUSES as readonly string[]).not.toContain("deleting");
  });

  test("token audiences pinned (full set)", () => {
    expect(RUNTIME_TOKEN_AUDIENCES).toEqual([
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
    ]);
  });

  test("site-management audience constant matches the dedicated wire value", () => {
    expect(RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT).toBe("site.management");
    expect(RUNTIME_TOKEN_AUDIENCES as readonly string[]).toContain(RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT);
  });

  test("browser audience constant matches the turn-bound runner wire value", () => {
    expect(RUNTIME_TOKEN_AUDIENCE_BROWSER_BROWSE).toBe("browser.browse");
    expect(RUNTIME_TOKEN_AUDIENCES as readonly string[]).toContain(RUNTIME_TOKEN_AUDIENCE_BROWSER_BROWSE);
  });

  test("app-runtime audience constant matches the wire value", () => {
    expect(RUNTIME_TOKEN_AUDIENCE_APP_RUNTIME).toBe("app.runtime");
    expect(RUNTIME_TOKEN_AUDIENCES as readonly string[]).toContain(RUNTIME_TOKEN_AUDIENCE_APP_RUNTIME);
  });

  test("cursor audience constant matches the wire value", () => {
    expect(RUNTIME_TOKEN_AUDIENCE_LLM_CURSOR).toBe("llm.cursor");
    expect(RUNTIME_TOKEN_AUDIENCES as readonly string[]).toContain(RUNTIME_TOKEN_AUDIENCE_LLM_CURSOR);
  });

  test("OpenRouter LLM audience constant matches the wire value", () => {
    expect(RUNTIME_TOKEN_AUDIENCE_LLM_OPENROUTER).toBe("llm.openrouter");
    expect(RUNTIME_TOKEN_AUDIENCES as readonly string[]).toContain(RUNTIME_TOKEN_AUDIENCE_LLM_OPENROUTER);
  });

  test("lifecycle actions pinned", () => {
    expect(RUNTIME_SERVER_ACTIONS).toEqual(["start", "stop", "reboot", "delete"]);
  });

  test("health statuses pinned", () => {
    expect(RUNTIME_HEALTH_STATUSES).toEqual(["unknown", "healthy", "degraded", "unreachable"]);
  });

  test("backend kinds pinned", () => {
    expect(RUNTIME_BACKEND_KINDS).toEqual(["digitalocean", RUNTIME_PROVIDER_CLOUD_RUNNER, "vercel", "host"]);
  });


  test("runner RPC method names pinned", () => {
    expect(RUNNER_RPC_METHODS).toEqual({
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
    });
    expect([...RUNNER_RPC_BATCHABLE_METHODS]).toEqual([
      "readFile",
      "writeFile",
      "writeFilesFromKit",
      "removeFile",
      "exists",
      "mkdir",
    ]);
    expect(MAX_SANDBOX_WRITE_BATCH_BYTES).toBe(8 * 1024 * 1024);
    expect(STUDIO_KIT_ROOT).toBe("/opt/studio-kit");
    expect(STUDIO_KIT_MAX_FILES_PER_CALL).toBe(1_000);
    expect(STUDIO_KIT_FILE_MODE).toBe(0o640);
  });

  test("provider-auth runtime root is pinned outside the workspace", () => {
    expect(RUNTIME_PROVIDER_AUTH_ROOT).toBe("/tmp/awesomic-provider-auth");
  });

  test("app_runtime MCP droplet delivery contract pinned", () => {
    // Daemon (presence check), route/store (persist key + heartbeat field), and
    // the host gate all key on these — a rename silently breaks the readiness gate.
    expect(APP_RUNTIME_MCP_READY_KEY).toBe("app_runtime_mcp_ready");
    expect(RUNTIME_DROPLET_MCP_APP_RUNTIME_BUNDLE_PATH).toBe("/opt/somic-mcp/mcp-app-runtime.js");
    expect(STUDIO_DOCS_MCP_READY_KEY).toBe("studio_docs_mcp_ready");
    expect(RUNTIME_DROPLET_MCP_STUDIO_DOCS_BUNDLE_PATH).toBe("/opt/somic-mcp/mcp-studio-docs.js");
  });

  test("runner MCP readiness wire admits only the six named boolean entries", () => {
    expect(RUNTIME_MCP_BUNDLES_READY_KEY).toBe("mcp_bundles_ready");
    expect(RUNTIME_MCP_BUNDLE_NAMES).toEqual([
      "app_runtime",
      "studio_docs",
      "project_files",
      "quality",
      "imagegen",
      "browser",
    ]);
    expect(parseRuntimeMcpBundleReadiness({ imagegen: false, browser: true, unknown: true, quality: "yes" })).toEqual({
      imagegen: false,
      browser: true,
    });
    expect(parseRuntimeMcpBundleReadiness(["browser"])).toBeNull();
  });

  test("filesystem confinement readiness metadata key is pinned", () => {
    expect(FILESYSTEM_CONFINEMENT_READINESS_KEY).toBe("filesystem_confinement_readiness");
  });

  test("preview proxy wire contract pinned", () => {
    expect(RUNTIME_PREVIEW_PORT_HEADER).toBe("x-somic-preview-port");
    expect(RUNTIME_PREVIEW_SAFE_REQUEST_HEADERS).toEqual([
      "content-type",
      "accept",
      "accept-language",
      "x-requested-with",
    ]);
    // authorization/cookie/host must NOT be forwardable to tenant app code.
    expect(RUNTIME_PREVIEW_SAFE_REQUEST_HEADERS as readonly string[]).not.toContain("authorization");
    expect(RUNTIME_PREVIEW_SAFE_REQUEST_HEADERS as readonly string[]).not.toContain("cookie");
    expect(RUNTIME_PREVIEW_MAX_REQUEST_BODY_BYTES).toBe(8 * 1024 * 1024);
    expect(RUNTIME_PREVIEW_MAX_RESPONSE_BODY_BYTES).toBe(16 * 1024 * 1024);
  });

  test("runtime token TTLs pinned (preview browser-facing 1h; runner exec shorter)", () => {
    expect(RUNTIME_PREVIEW_TOKEN_TTL_MS).toBe(60 * 60 * 1000);
    expect(RUNTIME_RUNNER_TOKEN_TTL_MS).toBe(10 * 60 * 1000);
    // A runner.command token authorizes arbitrary exec — it must never outlive a
    // browser-facing preview token.
    expect(RUNTIME_RUNNER_TOKEN_TTL_MS).toBeLessThan(RUNTIME_PREVIEW_TOKEN_TTL_MS);
  });

  test("event types include the security-critical audit entries", () => {
    for (const t of [
      "checkout_completed",
      "droplet_created",
      "token_revoked",
      "suspended_non_payment",
      "suspended_abuse",
      "orphan_reaped",
      "break_glass_ssh",
      "provider_api_error",
      "provision_failed",
    ]) {
      expect(RUNTIME_EVENT_TYPES as readonly string[]).toContain(t);
    }
  });

  test("team-visible event types keep operator/security internals off the team wire", () => {
    // Every team-visible type must be a real event type…
    for (const t of RUNTIME_TEAM_VISIBLE_EVENT_TYPES) {
      expect(RUNTIME_EVENT_TYPES as readonly string[]).toContain(t);
    }
    // …the deletion story must be tellable…
    for (const t of ["checkout_started", "provisioning_started", "subscription_canceled", "server_deleted"]) {
      expect(RUNTIME_TEAM_VISIBLE_EVENT_TYPES as readonly string[]).toContain(t);
    }
    // …and operator/security internals (plus heartbeat-spammed runner_registered)
    // must never leak to a team.
    for (const t of [
      "token_issued",
      "token_revoked",
      "break_glass_ssh",
      "security_smoke_result",
      "provider_api_error",
      "orphan_reaped",
      "tenant_erasure_requested",
      "tenant_erasure_completed",
      "suspended_abuse",
      "firewall_applied",
      "runner_registered",
    ]) {
      expect(RUNTIME_TEAM_VISIBLE_EVENT_TYPES as readonly string[]).not.toContain(t);
    }
  });
});

describe("runtime-wire typeguards", () => {
  test("isRuntimeServerStatus", () => {
    expect(isRuntimeServerStatus("active")).toBe(true);
    expect(isRuntimeServerStatus("running-app")).toBe(false); // UI display value, not wire
    expect(isRuntimeServerStatus(42)).toBe(false);
  });

  test("isRuntimeTokenAudience", () => {
    expect(isRuntimeTokenAudience("llm.anthropic")).toBe(true);
    expect(isRuntimeTokenAudience("llm.gemini")).toBe(false);
  });

  test("isRuntimeServerAction", () => {
    expect(isRuntimeServerAction("reboot")).toBe(true);
    expect(isRuntimeServerAction("resize")).toBe(false); // not implemented; returns with the resize feature
    expect(isRuntimeServerAction("suspend")).toBe(false); // operator-only, not a user action
  });
});

describe("runtime-wire name/tag dedup contract", () => {
  const serverId = "11111111-2222-3333-4444-555555555555";

  test("deterministic name uses the pinned prefix", () => {
    expect(runtimeServerName(serverId)).toBe(`${RUNTIME_SERVER_NAME_PREFIX}${serverId}`);
  });

  test("tag round-trips through serverIdFromRuntimeTag", () => {
    const tag = runtimeServerTag(serverId);
    expect(tag).toBe(`${RUNTIME_SERVER_TAG_PREFIX}${serverId}`);
    expect(serverIdFromRuntimeTag(tag)).toBe(serverId);
  });

  test("non-matching tags return null (fleet tag is not a server tag)", () => {
    expect(serverIdFromRuntimeTag(RUNTIME_FLEET_TAG)).toBeNull();
    expect(serverIdFromRuntimeTag("some-other-tag")).toBeNull();
  });

  test("deriveRuntimeFleetTag scopes the fleet tag per environment (no cross-env reaping)", () => {
    const dev = deriveRuntimeFleetTag("https://dev-studio.example.test/api");
    const prod = deriveRuntimeFleetTag("https://studio.example.test/api");
    expect(dev).toBe("awesomic-runtime-fleet-dev-studio-example-test");
    expect(prod).toBe("awesomic-runtime-fleet-studio-example-test");
    // The whole point: dev and prod (sharing one DO account) never share a tag,
    // so one env's reaper can never list — and thus never delete — the other's droplets.
    expect(dev).not.toBe(prod);
    // Valid DigitalOcean tag charset (a-z0-9 and separators) + reasonable length.
    expect(dev).toMatch(/^[a-z0-9:_-]+$/);
    expect(dev.length).toBeLessThanOrEqual(255);
  });


  test("deriveRuntimeFleetTag falls back to the base tag when no control-plane URL", () => {
    expect(deriveRuntimeFleetTag(undefined)).toBe(RUNTIME_FLEET_TAG);
    expect(deriveRuntimeFleetTag("")).toBe(RUNTIME_FLEET_TAG);
    expect(deriveRuntimeFleetTag("not a url")).toBe(RUNTIME_FLEET_TAG);
  });
});
