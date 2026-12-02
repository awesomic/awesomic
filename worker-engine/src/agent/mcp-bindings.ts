import type { PgPool } from "@/db/pool.ts";
import { externalTalentChatOtherAuthorSql } from "@/projects/external-talent-access.ts";
import { viewerScopeSql } from "@/projects/viewer-scope.ts";
import {
  buildMcpAuthHeaders,
  CUSTOM_MCP_USER_OAUTH_SECRET_KEY,
  hasOAuthSecretSchema,
  hasPerPersonOAuth,
} from "@/secrets/mcp-secret-schema.ts";
import { decryptTeamSecret, isTeamSecretCryptoConfigured } from "@/secrets/team-secrets.ts";
import { createLogger } from "@/shared/logger.ts";
import { resolveCustomMcpUserBearer } from "./custom-mcp-user-token.ts";
import { parseMcpToolManifest, sanitizePromptText } from "./mcp-manifest.ts";
import { canAttachMcpDirectly, deriveMcpToolPermissions } from "./mcp-permissions.ts";
import {
  mcpServerKeyForSlug,
  parseInstalledConnectorToolName,
  type RuntimeMcpDescriptor,
  type RuntimeMcpTransportKind,
} from "./mcp-runtime-merge.ts";

const log = createLogger("mcp-bindings");

interface TaskMcpScopeRow {
  team_id: string | null;
  project_id: string | null;
}

interface BoundMcpRow {
  binding_id: string;
  installation_id: string;
  server_id: string;
  version_id: string;
  slug: string;
  display_name: string;
  source_kind: string;
  transport_kind: RuntimeMcpTransportKind | "workspace_local";
  endpoint_url: string | null;
  settings: unknown;
  secret_schema: unknown;
  tool_manifest: unknown;
  risk_level: string;
  source_scope: ResolvedMcpSourceScope;
  /** Bound at the author's own scope or a private app only its creator's turns receive. */
  personal: boolean;
}

type ResolvedMcpSourceScope =
  | "team_available"
  | "project_available"
  | "user_available"
  | "task_enabled"
  | "prompt_enabled";

export interface ResolvedRuntimeMcpBinding {
  bindingId: string;
  installationId: string;
  serverId: string;
  versionId: string;
  slug: string;
  serverKey: string;
  sourceScope: ResolvedMcpSourceScope;
}

/** An Agent Tool connected to the task. What the agent is told about it depends on what the turn mounts. */
export interface ConnectedAgentTool {
  slug: string;
  /**
   * The MCP server key that carries this tool into a turn, or null when the tool
   * is a workspace-local app served by a first-party capability instead.
   */
  runtimeServerKey: string | null;
  displayName: string;
  sourceScope: ResolvedMcpSourceScope;
  runtimeMode: "direct_mcp" | "local_tool";
  connectedLabel: string | null;
  /** It acts through the turn author's own connection (a user-scope binding or their private app). */
  personal: boolean;
}

export interface ResolvedRuntimeAgentToolState {
  descriptors: RuntimeMcpDescriptor[];
  bindings: ResolvedRuntimeMcpBinding[];
  localToolBindings: ResolvedRuntimeMcpBinding[];
  workspaceCapabilities: string[];
  connectedTools: ConnectedAgentTool[];
  maskValues?: string[];
}

export interface ResolveTaskRuntimeAgentToolStateOptions {
  /**
   * Tools whose runtime is provided by a first-party local adapter instead of
   * the vendor's remote MCP descriptor, keyed by slug, valued by the MCP server
   * key that adapter mounts. The owning tool adapter supplies this map; generic
   * Agent Tool resolution stays vendor-neutral.
   */
  localToolServerKeys?: Readonly<Record<string, string>>;
  /**
   * The user who authored this turn. Personal (`scope_type = 'user'`) bindings
   * resolve only for that user's own turns; without an acting user id they are
   * never admitted, so a shared task never inherits someone else's personal apps.
   */
  actingUserId?: string | null;
  /**
   * The fail-closed turn author (`resolveTurnAudience`). Personal bindings and
   * private apps resolve only when it is the same person as `actingUserId`, so a
   * turn whose two author reads disagree (an external Connect client, a schedule
   * someone else edited, a message without an author) mounts nobody's. It never
   * changes `actingUserId`'s other job: judging whether team apps are withheld.
   */
  personalAuthorId?: string | null;
}

export function computeRequiresGateway(input: {
  sourceKind: RuntimeMcpDescriptor["sourceKind"];
  transportKind: RuntimeMcpTransportKind;
  secretSchema: unknown;
  toolManifest: RuntimeMcpDescriptor["toolManifest"];
  riskLevel: string;
}): boolean {
  // A team-private app attaches write-capable tools directly on the strength of
  // whoever registered it at its scope (creator, project editor, or team admin). Everything else that forces the gateway still does: an explicit
  // gateway transport, an OAuth secret (needs a token exchange), critical risk.
  const alwaysGateway =
    input.transportKind === "somic_gateway" ||
    hasOAuthSecretSchema(input.secretSchema) ||
    input.riskLevel === "critical";
  if (input.sourceKind === "team_private") return alwaysGateway;
  return alwaysGateway || !canAttachMcpDirectly(input.toolManifest);
}

/**
 * A personal (`private`) app reaches a turn only when that turn's author created
 * it, whatever scope it is bound at: a creator binding it to a shared chat must
 * not hand their key to every collaborator in it. `authorParam` is the SQL
 * placeholder for the author's user id, or null when the turn has no author —
 * then no personal app is admitted. The `/` picker uses the same predicate.
 */
export function personalAppAuthorSql(serverAlias: string, authorParam: string | null): string {
  return authorParam
    ? `(${serverAlias}.visibility <> 'private' OR ${serverAlias}.created_by = ${authorParam})`
    : `${serverAlias}.visibility <> 'private'`;
}

export async function resolveTaskRuntimeAgentToolState(
  pool: PgPool,
  taskId: string,
  messageId?: string,
  options: ResolveTaskRuntimeAgentToolStateOptions = {},
): Promise<ResolvedRuntimeAgentToolState> {
  const localToolServerKeys = options.localToolServerKeys ?? {};
  const isLocalTool = (slug: string) => Object.hasOwn(localToolServerKeys, slug);
  const taskResult = await pool.query<TaskMcpScopeRow>(
    `SELECT team_id::text, project_id::text
       FROM tasks
      WHERE id = $1`,
    [taskId],
  );
  const task = taskResult.rows[0];
  if (!task?.team_id) {
    return {
      descriptors: [],
      bindings: [],
      localToolBindings: [],
      workspaceCapabilities: [],
      connectedTools: [],
    };
  }

  const params: unknown[] = [task.team_id, taskId, task.project_id ?? null, options.actingUserId ?? null];
  // The team's apps carry the team's credentials: not for an author whose team group
  // sees only their own work, nor in a project such a person made (the keychain rule).
  // A turn with no author (a scheduled run) is judged as the chat's creator. A client writing in
  // a Marketplace talent's chat (filed under the talent's team, migration 382) never reaches them.
  const teamAppsAuthor =
    "COALESCE($4::uuid, (SELECT withheld_task.created_by FROM tasks withheld_task WHERE withheld_task.id = $2))";
  const teamAppsWithheld = `(
    ${viewerScopeSql("$1::uuid", teamAppsAuthor)} = 'own'
    OR ${externalTalentChatOtherAuthorSql("$2::uuid", teamAppsAuthor)}
    OR EXISTS (
      SELECT 1 FROM projects withheld_project
       WHERE withheld_project.id = $3::uuid
         AND withheld_project.created_by IS NOT NULL
         AND ${viewerScopeSql("withheld_project.team_id", "withheld_project.created_by")} = 'own'))`;
  const scopes = [
    `(mb.scope_type = 'team' AND mb.scope_id IS NULL AND mb.activation_mode IN ('available', 'auto')
      AND NOT ${teamAppsWithheld})`,
    `(
      mb.scope_type = 'task'
      AND mb.scope_id = $2
      AND EXISTS (
        SELECT 1
          FROM tasks scoped_task
         WHERE scoped_task.id = mb.scope_id
           AND scoped_task.team_id = $1
      )
    )`,
  ];
  if (task.project_id) {
    scopes.push(`(
      mb.scope_type = 'project'
      AND mb.scope_id = $3::uuid
      AND EXISTS (
        SELECT 1
          FROM projects scoped_project
         WHERE scoped_project.id = mb.scope_id
           AND scoped_project.team_id = $1
           AND scoped_project.status = 'active'
      )
    )`);
  }
  let authorParam: string | null = null;
  if (options.actingUserId && options.personalAuthorId === options.actingUserId) {
    authorParam = "$4::uuid";
    scopes.push(`(
      mb.scope_type = 'user'
      AND mb.scope_id = ${authorParam}
    )`);
  }
  if (messageId) {
    params.push(messageId);
    scopes.push(`(
      mb.scope_type = 'prompt'
      AND mb.scope_id = $${params.length}
      AND EXISTS (
        SELECT 1
          FROM agent_messages scoped_prompt
         WHERE scoped_prompt.id = mb.scope_id
      )
    )`);
  }

  const result = await pool.query<BoundMcpRow>(
    `SELECT
        mb.id::text AS binding_id,
        mi.id::text AS installation_id,
        ms.id::text AS server_id,
        msv.id::text AS version_id,
        ms.slug,
        ms.display_name,
        ms.source_kind,
        msv.transport_kind,
        msv.endpoint_url,
        mi.settings,
        msv.secret_schema,
        msv.tool_manifest,
        msv.risk_level,
        CASE mb.scope_type
          WHEN 'prompt' THEN 'prompt_enabled'
          WHEN 'task' THEN 'task_enabled'
          WHEN 'user' THEN 'user_available'
          WHEN 'project' THEN 'project_available'
          WHEN 'team' THEN 'team_available'
        END AS source_scope,
        (mb.scope_type = 'user' OR ms.visibility = 'private') AS personal
       FROM mcp_bindings mb
       JOIN mcp_installations mi ON mi.id = mb.installation_id
       JOIN mcp_servers ms ON ms.id = mb.server_id
       JOIN mcp_server_versions msv ON msv.id = mb.version_id
      WHERE mb.team_id = $1
        AND mb.enabled = TRUE
        AND mi.status = 'configured'
        AND ms.status = 'active'
        AND ms.source_kind <> 'system'
        AND msv.validation_status = 'passed'
        AND ${personalAppAuthorSql("ms", authorParam)}
        AND (${scopes.join(" OR ")})
      ORDER BY
        CASE mb.scope_type
          WHEN 'prompt' THEN 5
          WHEN 'task' THEN 4
          WHEN 'user' THEN 3
          WHEN 'project' THEN 2
          WHEN 'team' THEN 1
          ELSE 0
        END DESC,
        mb.priority DESC,
        mb.created_at ASC,
        ms.slug ASC`,
    params,
  );

  // Local connected tools do not build remote descriptors here, so their
  // secrets must not be decrypted on this generic per-turn path. The owning
  // adapter resolves credentials at mount/tool-call time.
  const secretsByInstallation = await loadDecryptedInstallationSecrets(pool, [
    ...new Set(result.rows.filter((row) => !isLocalTool(row.slug)).map((row) => row.installation_id)),
  ]);

  const descriptors: RuntimeMcpDescriptor[] = [];
  const maskValues: string[] = [];
  const bindings: ResolvedRuntimeMcpBinding[] = [];
  const localToolBindings: ResolvedRuntimeMcpBinding[] = [];
  const workspaceCapabilities: string[] = [];
  const connectedTools: ConnectedAgentTool[] = [];
  const seen = new Set<string>();
  for (const row of result.rows) {
    const serverKey = mcpServerKeyForSlug(row.slug);
    if (seen.has(serverKey)) continue;
    seen.add(serverKey);
    const binding: ResolvedRuntimeMcpBinding = {
      bindingId: row.binding_id,
      installationId: row.installation_id,
      serverId: row.server_id,
      versionId: row.version_id,
      slug: row.slug,
      serverKey,
      sourceScope: row.source_scope,
    };
    if (isLocalTool(row.slug)) {
      connectedTools.push(formatConnectedTool(row, localToolServerKeys[row.slug] ?? null, "local_tool"));
      localToolBindings.push(binding);
      continue;
    }
    if (row.transport_kind === "workspace_local") {
      workspaceCapabilities.push(row.slug);
      connectedTools.push(formatConnectedTool(row, null, "local_tool"));
      bindings.push(binding);
      continue;
    }
    const manifest = parseMcpToolManifest(row.tool_manifest, `${row.slug}.tool_manifest`);
    const sourceKind: RuntimeMcpDescriptor["sourceKind"] =
      row.source_kind === "team_private" ? "team_private" : "catalog";
    // The registrant's choice at its scope permits direct write-capable servers;
    // OAuth secrets and critical risk still require the gateway. Catalog rows
    // preserve the existing transport, OAuth, read-only, and critical checks.
    const hasUserOAuth = hasPerPersonOAuth(row.secret_schema);
    const requiresGateway = computeRequiresGateway({
      sourceKind,
      transportKind: row.transport_kind,
      secretSchema: row.secret_schema,
      toolManifest: manifest,
      riskLevel: row.risk_level,
    });
    // Header-auth secrets only ever travel to the tool's own endpoint, and only
    // for direct (non-gateway) tools — never attach them to a gateway descriptor.
    // A per-person OAuth bearer is such a header: a server the gateway must front
    // (explicit gateway transport, critical risk) gets no bearer and stays gated.
    let userBearer: string | null = null;
    if (!requiresGateway && hasUserOAuth) {
      const resolved = await resolveCustomMcpUserBearer({
        pool,
        installationId: row.installation_id,
        actingUserId: options.actingUserId,
        personalAuthorId: options.personalAuthorId,
        endpointUrl: row.endpoint_url ?? "",
      });
      userBearer = resolved?.accessToken ?? null;
      if (resolved) maskValues.push(...resolved.maskValues);
      if (!userBearer) continue;
    }
    const headers = requiresGateway
      ? {}
      : {
          ...buildMcpAuthHeaders(row.secret_schema, secretsByInstallation.get(row.installation_id) ?? {}),
          ...(userBearer
            ? buildMcpAuthHeaders(row.secret_schema, { [CUSTOM_MCP_USER_OAUTH_SECRET_KEY]: userBearer })
            : {}),
        };
    maskValues.push(...Object.values(headers));
    const permissions = deriveMcpToolPermissions(manifest);
    descriptors.push({
      serverKey,
      sourceKind,
      transportKind: row.transport_kind,
      endpointUrl: row.endpoint_url,
      requiresGateway,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      toolManifest: manifest.map((tool) => {
        const permission = permissions.find((item) => item.toolName === tool.name);
        return permission ? { ...tool, defaultPolicy: permission.policy } : tool;
      }),
    });
    connectedTools.push(formatConnectedTool(row, serverKey, requiresGateway ? "local_tool" : "direct_mcp"));
    bindings.push(binding);
  }

  return {
    descriptors,
    bindings,
    localToolBindings,
    workspaceCapabilities,
    connectedTools,
    ...(maskValues.length > 0 ? { maskValues } : {}),
  };
}

/**
 * `mcp_usage_events.operation` for the once-per-turn record that a binding was
 * attached to the runtime. It is not a call: per-invocation outcomes are
 * written separately by `recordMcpToolCallUsage`.
 */
export const MCP_RESOLVED_FOR_TURN_OPERATION = "resolved_for_turn";

export async function recordResolvedMcpUsage(
  pool: PgPool,
  input: {
    taskId: string;
    sessionId: string;
    messageId: string;
    provider: string;
    bindings: readonly ResolvedRuntimeMcpBinding[];
  },
): Promise<void> {
  if (input.bindings.length === 0) return;

  const values: string[] = [];
  const params: unknown[] = [];
  input.bindings.forEach((binding, index) => {
    const base = index * 9;
    values.push(
      `($${base + 1}::uuid, $${base + 2}::uuid, $${base + 3}::uuid, $${base + 4}::uuid, $${base + 5}::uuid, $${base + 6}::uuid, $${base + 7}::uuid, $${base + 8}, $${base + 9})`,
    );
    params.push(
      binding.serverId,
      binding.versionId,
      binding.installationId,
      binding.bindingId,
      input.taskId,
      input.sessionId,
      input.messageId,
      input.provider,
      MCP_RESOLVED_FOR_TURN_OPERATION,
    );
  });

  await pool
    .query(
      `WITH inserted AS (
         INSERT INTO mcp_usage_events (
           server_id,
           version_id,
           installation_id,
           binding_id,
           task_id,
           session_id,
           message_id,
           provider,
           operation,
           team_id
         )
         SELECT
           rows.server_id,
           rows.version_id,
           rows.installation_id,
           rows.binding_id,
           rows.task_id,
           rows.session_id,
           rows.message_id,
           rows.provider,
           rows.operation,
           mi.team_id
         FROM (VALUES ${values.join(", ")}) AS rows(
           server_id,
           version_id,
           installation_id,
           binding_id,
           task_id,
           session_id,
           message_id,
           provider,
           operation
         )
         JOIN mcp_installations mi ON mi.id = rows.installation_id
         RETURNING server_id
       )
       INSERT INTO mcp_stats (server_id, total_calls)
       SELECT server_id, COUNT(*)::int
         FROM inserted
        GROUP BY server_id
       ON CONFLICT (server_id) DO UPDATE SET
         total_calls = mcp_stats.total_calls + EXCLUDED.total_calls`,
      params,
    )
    .catch((err) => {
      log.warn("failed to record MCP usage", { error: err instanceof Error ? err.message : String(err) });
    });
}

/** One settled invocation of an installed connector tool observed in a turn. */
export interface McpToolCallUsage {
  /** Full runtime tool name (`mcp__<serverKey>__<tool>`) as the provider emitted it. */
  toolName: string;
  operation: string;
  success: boolean;
  errorCode?: string;
  durationMs: number;
}

interface ResolvedTurnAttributionRow {
  slug: string;
  team_id: string;
  installation_id: string | null;
  binding_id: string | null;
  server_id: string | null;
  version_id: string | null;
}

/**
 * Records the per-call outcomes the admin error and chat-health dashboards read
 * (`success = false OR error_code IS NOT NULL`). Installed connectors run inside
 * the provider CLI, so the worker only learns about a call from the turn's own
 * event stream — see `monitoring/mcp-connector-call-extractor.ts`.
 *
 * Attribution comes from this turn's own `resolved_for_turn` rows: a connector
 * can only be called when it was attached to the runtime, and that record
 * already carries the exact team/installation/binding/server identity. Those
 * rows are also what makes `mcp__<serverKey>__<tool>` decodable at all — the
 * name is ambiguous on its own, so it is split against the resolved keys here
 * rather than guessed by the extractor. A call that cannot be attributed to
 * exactly one connector is reported and dropped rather than written against a
 * guessed team.
 */
export async function recordMcpToolCallUsage(
  pool: PgPool,
  input: {
    taskId: string;
    sessionId: string;
    messageId: string;
    provider: string;
    calls: readonly McpToolCallUsage[];
  },
): Promise<void> {
  if (input.calls.length === 0) return;

  try {
    const resolved = await pool.query<ResolvedTurnAttributionRow>(
      `SELECT s.slug,
              e.team_id::text AS team_id,
              e.installation_id::text AS installation_id,
              e.binding_id::text AS binding_id,
              e.server_id::text AS server_id,
              e.version_id::text AS version_id
         FROM mcp_usage_events e
         JOIN mcp_servers s ON s.id = e.server_id
        WHERE e.message_id = $1::uuid
          AND e.operation = $2`,
      [input.messageId, MCP_RESOLVED_FOR_TURN_OPERATION],
    );
    const attributionByServerKey = new Map<string, ResolvedTurnAttributionRow>();
    for (const row of resolved.rows) attributionByServerKey.set(mcpServerKeyForSlug(row.slug), row);

    const values: string[] = [];
    const params: unknown[] = [input.taskId, input.sessionId, input.messageId, input.provider];
    for (const call of input.calls) {
      const parsed = parseInstalledConnectorToolName(call.toolName, attributionByServerKey.keys());
      const attribution = parsed ? attributionByServerKey.get(parsed.serverKey) : undefined;
      if (!attribution) {
        log.warn("skipping unattributable MCP tool call usage", {
          task_id: input.taskId,
          message_id: input.messageId,
          tool_name: call.toolName,
        });
        continue;
      }
      const base = params.length;
      values.push(
        `($${base + 1}::uuid, $${base + 2}::uuid, $${base + 3}::uuid, $${base + 4}::uuid, $${base + 5}::uuid, $${base + 6}, $${base + 7}, $${base + 8}::boolean, $${base + 9}, $${base + 10}::int)`,
      );
      params.push(
        attribution.server_id,
        attribution.version_id,
        attribution.installation_id,
        attribution.binding_id,
        attribution.team_id,
        call.toolName,
        call.operation,
        call.success,
        call.errorCode ?? null,
        call.durationMs,
      );
    }
    if (values.length === 0) return;

    await pool.query(
      `INSERT INTO mcp_usage_events (
         server_id,
         version_id,
         installation_id,
         binding_id,
         team_id,
         task_id,
         session_id,
         message_id,
         provider,
         tool_name,
         operation,
         success,
         error_code,
         duration_ms
       )
       SELECT
         rows.server_id,
         rows.version_id,
         rows.installation_id,
         rows.binding_id,
         rows.team_id,
         $1::uuid,
         $2::uuid,
         $3::uuid,
         $4,
         rows.tool_name,
         rows.operation,
         rows.success,
         rows.error_code,
         rows.duration_ms
       FROM (VALUES ${values.join(", ")}) AS rows(
         server_id,
         version_id,
         installation_id,
         binding_id,
         team_id,
         tool_name,
         operation,
         success,
         error_code,
         duration_ms
       )`,
      params,
    );
  } catch (err) {
    log.warn("failed to record MCP tool call usage", { error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * Decrypt every stored secret for the given installations, grouped by
 * installation id. Returns an empty map when secret crypto is unconfigured (so
 * the agent still runs, just without header auth) and skips any single secret
 * that fails to decrypt rather than failing the whole turn.
 */
export async function loadDecryptedInstallationSecrets(
  pool: PgPool,
  installationIds: readonly string[],
): Promise<Map<string, Record<string, string>>> {
  const byInstallation = new Map<string, Record<string, string>>();
  if (installationIds.length === 0 || !isTeamSecretCryptoConfigured()) return byInstallation;

  const result = await pool.query<{ installation_id: string; secret_key: string; ciphertext: string }>(
    `SELECT installation_id::text, secret_key, ciphertext
       FROM mcp_installation_secrets
      WHERE installation_id = ANY($1::uuid[])`,
    [installationIds],
  );
  for (const row of result.rows) {
    let value: string;
    try {
      value = decryptTeamSecret(row.ciphertext);
    } catch (err) {
      log.warn("failed to decrypt MCP installation secret", {
        installation_id: row.installation_id,
        secret_key: row.secret_key,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    const existing = byInstallation.get(row.installation_id) ?? {};
    existing[row.secret_key] = value;
    byInstallation.set(row.installation_id, existing);
  }
  return byInstallation;
}

function formatConnectedTool(
  row: Pick<BoundMcpRow, "display_name" | "settings" | "slug" | "source_scope" | "personal">,
  runtimeServerKey: string | null,
  runtimeMode: ConnectedAgentTool["runtimeMode"],
): ConnectedAgentTool {
  return {
    slug: row.slug,
    runtimeServerKey,
    displayName: row.display_name?.trim() || displayNameForSlug(row.slug),
    sourceScope: row.source_scope,
    runtimeMode,
    connectedLabel: connectedLabelFromSettings(row.settings),
    personal: row.personal === true,
  };
}

/**
 * What the agent is told about its connected tools. A tool is announced as
 * usable only when its MCP server is among `mountedServerKeys` — the servers the
 * provider process really receives this turn. Otherwise the agent hears that the
 * tool is not loaded here, plus the owner-supplied alternative when one exists.
 */
export function formatConnectedToolsPrompt(
  tools: readonly ConnectedAgentTool[],
  mountedServerKeys: readonly string[],
  accessWithoutMcp: Readonly<Record<string, string>> = {},
): string {
  if (tools.length === 0) return "";

  const mounted = new Set(mountedServerKeys);
  const lines = [
    "Connected project tools for this task:",
    ...tools.map((tool) => {
      const name = `- ${sanitizePromptText(tool.displayName)} (\`${tool.slug}\`, ${sourceScopeLabel(tool.sourceScope)})`;
      if (tool.runtimeServerKey !== null && !mounted.has(tool.runtimeServerKey)) {
        const alternative =
          accessWithoutMcp[tool.slug] ?? "If the person asks for it, say it is not available in this chat.";
        return `${name}: connected in Agent Tools, but its tools are not loaded in this chat. ${alternative}`;
      }
      const label = tool.connectedLabel ? ` as ${sanitizePromptText(tool.connectedLabel)}` : "";
      const mode =
        tool.runtimeMode === "direct_mcp"
          ? "direct MCP tools are available when listed for this turn"
          : "runtime access is provided by this connected tool's local adapter";
      return `${name}: connected${label}; ${mode}.`;
    }),
    "- When the user asks about a connected external system, use the path named for it above. Do not call tools of a tool that is not loaded, and do not look for them by probing PATH or workspace config files.",
  ];
  return lines.join("\n");
}

function connectedLabelFromSettings(raw: unknown): string | null {
  const settings = safeObject(raw);
  const label = settingString(settings, "connected_by_label");
  if (label) return label;
  const handle = settingString(settings, "figma_user_handle");
  if (handle) return handle.startsWith("@") ? handle : `@${handle}`;
  const workspace = settingString(settings, "workspace");
  if (workspace) return workspace;
  return null;
}

function sourceScopeLabel(scope: ResolvedMcpSourceScope): string {
  switch (scope) {
    case "prompt_enabled":
      return "enabled for this prompt";
    case "task_enabled":
      return "enabled for this task";
    case "user_available":
      return "your personal app";
    case "project_available":
      return "available to this project";
    case "team_available":
      return "available to this team";
  }
}

function displayNameForSlug(slug: string): string {
  return slug
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part.slice(0, 1).toUpperCase() + part.slice(1))
    .join(" ");
}

function settingString(settings: Record<string, unknown>, key: string): string | null {
  const value = settings[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function safeObject(raw: unknown): Record<string, unknown> {
  const value = typeof raw === "string" ? safeParse(raw) : raw;
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function safeParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}
