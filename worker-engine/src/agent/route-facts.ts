/**
 * The builder for `RouteFacts` — the piece the routing contract was missing.
 *
 * `model-capabilities/` is pure by design: "callers gather dynamic facts
 * themselves and pass them in" (resolve-route.ts). Until now nothing did. This
 * module is that caller-side gatherer, and it exists in exactly one place so
 * chat, schedules, and the worker cannot each invent their own answer.
 *
 * ## Why a fact may be asserted at all
 *
 * `resolveRoute` has no "unknown" state: a fact is true or the route is
 * refused. That makes it tempting to pass `true` for anything inconvenient,
 * which would turn the whole contract into theatre. So every field below is
 * traced to a specific source, and the two that cannot be probed before a
 * runtime exists are asserted at the level the contract actually asks about.
 *
 * The same split governs credentials. Admission asks whether the user's own
 * provider account is ELIGIBLE to take this turn; the worker observes which
 * credential was actually materialized for it. Those are two observations of
 * one fact at two moments, and the worker cannot simply reuse admission's
 * answer — a value carried forward from the boundary would be caller-supplied
 * input, which routing authority forbids. What they DO share is this module and
 * one named input, `personalCredentialsActive`, so the two can disagree about
 * the world but never about the question.
 *
 * `types.ts` draws that line itself, on `RuntimeLifecycle`: "Runtime lifecycle
 * outcomes. Deliberately a SEPARATE enum from RouteReason … folding that into a
 * route reason would read as evidence about model equivalence, which it is
 * not." A route fact is therefore a property of the runtime **class** — can a
 * host / an isolated sandbox carry this at all — and never a prediction that a
 * particular acquired instance will succeed. Instance failure is a lifecycle
 * outcome, and it is caught by revalidating against the acquired runtime
 * (`acquiredRuntimeRouteFacts` + `revalidateRouteDecision`) before the provider
 * is admitted. Class-level assertion is only honest because that instance-level
 * check genuinely runs and genuinely fails closed.
 */

import type { PgPool } from "@/db/pool.ts";
import { isTurnIsolated } from "@/monitoring/cursor/health.ts";
import { PROJECT_FILES_MCP_SERVER } from "@/project-files/agent-project-file-sync-contract.ts";
import { getManagedCodexUpstream } from "@/sandbox/proxy/managed-codex-upstream.ts";
import { cursorProviderEnabled, loadConfigSafe } from "@/shared/config.ts";
import { withStoredServerProviderKeys } from "@/shared/server-provider-keys.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";
import { SOMIC_SCHEDULE_MCP_SERVER } from "./capabilities/schedule-tool.ts";
import { STUDIO_DOCS_MCP_SERVER } from "./capabilities/studio-docs-tool.ts";
import type { RouteFacts } from "./model-capabilities/resolve-route.ts";
import type { RuntimeKind, ToolCapability } from "./model-capabilities/types.ts";

/**
 * Which Studio MCP server delivers each contract tool capability.
 *
 * The names are imported, not spelled, wherever a constant exists, so renaming
 * a server is a compile error here rather than a capability that silently stops
 * being observed. `browser`, `imagegen`, and `quality` have no exported
 * constant — they are literals in `runtime-config.ts`'s `MCP_SERVER_SCRIPTS` —
 * and `route-facts.test.ts` pins them against `KNOWN_MCP_SERVERS`.
 */
export const TOOL_CAPABILITY_MCP_SERVER: Readonly<Record<ToolCapability, string>> = Object.freeze({
  workspace_files: PROJECT_FILES_MCP_SERVER,
  browser_mcp: "browser",
  studio_docs_mcp: STUDIO_DOCS_MCP_SERVER,
  media_mcp: "imagegen",
  quality_mcp: "quality",
  schedule_mcp: SOMIC_SCHEDULE_MCP_SERVER,
});

/**
 * The env var whose presence means Studio holds a usable service credential for
 * a provider.
 *
 * - claude / codex / cursor: the key the agent subprocess actually receives —
 *   every one of these is in that provider's allowlist in `agent-env.ts`, and
 *   `route-facts.test.ts` proves it through `agentProcessEnv` rather than by
 *   repeating the list.
 * - opencode: authenticates to OpenRouter, not to a provider of its own
 *   (`providers/opencode/sandbox-env.ts`); the key reaches it through
 *   `OPENCODE_CONFIG_CONTENT` or the host broker, never as a forwarded env var.
 *
 * Schedules never carry personal credentials (`start-scheduled-turn.ts`), so
 * the service credential in the worker's own environment is the exact one the
 * fire will use. A key an admin saved in Settings counts as if it were in that
 * environment under the same name (`withStoredServerProviderKeys`): Anthropic
 * for claude, OpenAI for codex, OpenRouter for opencode. Only presence is
 * read — never a value, never a log.
 */
const PROVIDER_CREDENTIAL_ENV_KEYS: Readonly<Record<AgentProviderId, readonly string[]>> = Object.freeze({
  claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"],
  codex: ["CODEX_API_KEY", "OPENAI_API_KEY"],
  opencode: ["OPENROUTER_API_KEY"],
  cursor: ["CURSOR_API_KEY"],
});

export function providerCredentialEnvKeys(provider: AgentProviderId): readonly string[] {
  return PROVIDER_CREDENTIAL_ENV_KEYS[provider];
}

/**
 * Whether the provider may be selected at all.
 *
 * Cursor is the only provider with an enablement switch — `config.ts` exposes
 * exactly one such gate (`cursorProviderEnabled`, the single home for
 * `CURSOR_PROVIDER_ENABLED`). The native providers are not "assumed enabled":
 * there is no switch to read, and `scheduling-service.create` already gates on
 * this same function today.
 */
export function providerEnabled(provider: AgentProviderId): boolean {
  return provider === "cursor" ? cursorProviderEnabled() : true;
}

/** True when Studio holds a service credential for the provider. Presence only. */
export function providerAuthAvailable(
  provider: AgentProviderId,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const withStored = withStoredServerProviderKeys(env);
  return PROVIDER_CREDENTIAL_ENV_KEYS[provider].some((key) => {
    const value = withStored[key];
    return typeof value === "string" && value.length > 0;
  });
}

/**
 * Whether a runtime class can carry Studio's server-derived filesystem
 * authority for this provider.
 *
 * Native providers run under a policy Studio derives itself on both runtimes
 * (`runtime/agent-filesystem-policy.ts`, `runtime/runner-filesystem-policy.ts`);
 * there is no unconfined native path to describe. Cursor is the exception the
 * catalog already names — "Cursor routes cannot carry Studio filesystem
 * authority on an unconfined host runtime" (`catalog.ts`), enforced by
 * `providers/cursor/adapter.ts` raising
 * `AGENT_FILESYSTEM_CONFINEMENT_UNAVAILABLE` on the host/sidecar path.
 */
export function runtimeClassFilesystemAuthority(provider: AgentProviderId, runtime: RuntimeKind): boolean {
  return provider === "cursor" ? runtime === "isolated_sandbox" : true;
}

/**
 * Which contract tool capabilities a runtime class exposes.
 *
 * Native turns ship the whole toolbox every time — `runtime-config.ts`:
 * "Pure agentic loop: every turn ships the full subagent roster + skill set +
 * MCP toolbox." Cursor receives only the servers its registry can validate, and
 * only in a sandbox: on host/sidecar the registry's own reason is
 * `cursor_requires_sandbox` — "Host/sidecar Cursor cannot carry filesystem
 * authority, so it gets no MCP" (`providers/cursor/mcp-registry.ts`).
 *
 * This is stated independently of the catalog's per-row `tools` on purpose. The
 * catalog says what a route *needs*; this says what a runtime *offers*. Writing
 * one from the other would make a divergence invisible, so `route-facts.test.ts`
 * asserts the offer still covers the need instead.
 */
export function runtimeClassTools(provider: AgentProviderId, runtime: RuntimeKind): readonly ToolCapability[] {
  if (provider !== "cursor") {
    return ["workspace_files", "browser_mcp", "studio_docs_mcp", "media_mcp", "quality_mcp", "schedule_mcp"];
  }
  return runtime === "isolated_sandbox" ? ["workspace_files", "browser_mcp", "studio_docs_mcp"] : [];
}

/**
 * The facts as they stand at the boundary that accepts a user's selection.
 *
 * `isTurnIsolated` is the same call the scheduled fire path already makes to
 * decide a turn's runtime, so creation and execution read the runtime from one
 * source rather than two.
 */
export async function creationRouteFacts(
  pool: PgPool,
  input: {
    provider: AgentProviderId;
    projectId: string | null;
    /**
     * The turn runs on the user's OWN provider account.
     *
     * `providerAuthAvailable` reads the worker's service credential, which is
     * the right question for a schedule — schedules never carry personal
     * credentials — and the wrong one for an interactive turn a personal
     * subscription took: that turn does not need Studio's key at all, so
     * reporting `auth_unavailable` for it would refuse a route that can
     * genuinely run. Chat asserts this from `resolvePersonalRoute`, the same
     * boundary that decided the personal account applies.
     */
    personalCredentialsActive?: boolean;
    /** Trusted administrator route read at admission, never a request-body flag. */
    managedCodexRoute?: boolean;
  },
): Promise<RouteFacts> {
  const runtime: RuntimeKind = (await isTurnIsolated(pool, {
    projectId: input.projectId,
    useVercelSandbox: loadConfigSafe().useVercelSandbox === true,
  }))
    ? "isolated_sandbox"
    : "host";
  return {
    providerEnabled: providerEnabled(input.provider),
    authAvailable:
      input.provider === "codex" && input.managedCodexRoute
        ? runtime !== "host" && getManagedCodexUpstream(loadConfigSafe()) !== null
        : input.personalCredentialsActive === true || providerAuthAvailable(input.provider),
    runtime,
    filesystemAuthority: runtimeClassFilesystemAuthority(input.provider, runtime),
    availableTools: runtimeClassTools(input.provider, runtime),
  };
}

/**
 * The facts of the runtime that was actually acquired for this turn.
 *
 * This is what makes the class-level assertion above honest: nothing here is
 * predicted. The runtime is whichever one the worker got, the filesystem
 * authority is whether Studio derived and is carrying a policy for this turn,
 * and the tools are the servers this turn will really be handed — for Cursor
 * that is the post-delivery set, after the registry has dropped whatever it
 * could not validate.
 */
export function acquiredRuntimeRouteFacts(input: {
  provider: AgentProviderId;
  sandboxAcquired: boolean;
  /** Studio derived and is carrying a server-owned filesystem policy for this turn. */
  filesystemPolicyCarried: boolean;
  /** Names of the MCP servers this turn will actually receive. */
  deliveredMcpServers: readonly string[];
  /**
   * This turn resolved to the user's OWN provider account.
   *
   * The same correction `creationRouteFacts` makes, and it has to be made on
   * both sides or the two disagree: admission admits a personal turn without a
   * Studio key, and a worker reading only `process.env` would then refuse the
   * very turn it just admitted. Unlike admission this is not a prediction —
   * the credential has been selected for this turn by the time the gate runs.
   */
  personalCredentialsActive?: boolean;
  /** Server-pinned upstream choice for this accepted turn. */
  managedCodexRoute?: boolean;
  env?: Record<string, string | undefined>;
}): RouteFacts {
  const delivered = new Set(input.deliveredMcpServers);
  const availableTools = (Object.keys(TOOL_CAPABILITY_MCP_SERVER) as ToolCapability[]).filter((capability) =>
    delivered.has(TOOL_CAPABILITY_MCP_SERVER[capability]),
  );
  return {
    providerEnabled: providerEnabled(input.provider),
    authAvailable:
      input.provider === "codex" && input.managedCodexRoute
        ? input.sandboxAcquired && getManagedCodexUpstream(loadConfigSafe()) !== null
        : input.personalCredentialsActive === true || providerAuthAvailable(input.provider, input.env ?? process.env),
    runtime: input.sandboxAcquired ? "isolated_sandbox" : "host",
    filesystemAuthority: input.filesystemPolicyCarried,
    availableTools,
  };
}
