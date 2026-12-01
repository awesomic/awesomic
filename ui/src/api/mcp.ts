import * as v from "valibot";
import { request } from "./client";

export const McpSourceKindSchema = v.picklist([
  "system",
  "verified_remote",
  "verified_proxy",
  "external_registry",
  "team_private",
]);
export const McpVisibilitySchema = v.picklist(["private", "team", "public", "community", "hidden"]);
export const McpServerStatusSchema = v.picklist(["active", "pending_review", "quarantined", "disabled"]);
export const McpRiskLevelSchema = v.picklist(["low", "medium", "high", "critical"]);
export const McpValidationStatusSchema = v.picklist(["pending", "passed", "failed", "quarantined"]);
export const McpInstallationStatusSchema = v.picklist([
  "needs_config",
  "configured",
  "disabled",
  "quarantined",
  "revoked",
]);
export const McpTransportKindSchema = v.picklist([
  "stdio",
  "streamable_http",
  "sse_legacy",
  "somic_gateway",
  "workspace_local",
]);
export const McpHealthStatusSchema = v.picklist(["unknown", "healthy", "degraded", "failed"]);
export const McpSortSchema = v.picklist(["popular", "recently_updated", "risk"]);
/** Scope a custom (team-private) app is created in: personal, one project, or the whole team. */
export const McpCustomScopeSchema = v.picklist(["user", "project", "team"]);

/**
 * The signed-in person's standing with a custom app that signs in with OAuth:
 * both hosts are always named so the sign-in sheet can say where the account lives.
 */
export const McpUserOauthSchema = v.object({
  issuerHost: v.string(),
  resourceHost: v.string(),
  state: v.picklist(["needs_sign_in", "signed_in", "unavailable"]),
});

export const McpToolManifestItemSchema = v.object({
  name: v.string(),
  label: v.string(),
  capabilityClass: v.picklist(["read", "search", "draft", "write", "publish", "schedule", "delete", "admin"]),
  defaultPolicy: v.picklist(["always_allow", "always_ask", "always_deny"]),
  description: v.optional(v.string()),
  externalSystem: v.optional(v.string()),
  dataSensitivity: v.optional(v.picklist(["low", "medium", "high"])),
  reversible: v.optional(v.boolean()),
  idempotent: v.optional(v.boolean()),
});

export const McpServerSchema = v.object({
  id: v.string(),
  slug: v.string(),
  displayName: v.string(),
  description: v.string(),
  category: v.string(),
  tags: v.array(v.string()),
  visibility: McpVisibilitySchema,
  sourceKind: McpSourceKindSchema,
  sourceUrl: v.nullable(v.string()),
  sourceRepo: v.nullable(v.string()),
  ownerTeamId: v.nullable(v.string()),
  createdBy: v.nullable(v.string()),
  status: McpServerStatusSchema,
  latestVersionId: v.nullable(v.string()),
  versionLabel: v.nullable(v.string()),
  protocolVersion: v.nullable(v.string()),
  transportKind: v.nullable(McpTransportKindSchema),
  endpointUrl: v.nullable(v.string()),
  settingsSchema: v.record(v.string(), v.unknown()),
  secretSchema: v.record(v.string(), v.unknown()),
  toolManifest: v.array(McpToolManifestItemSchema),
  contentDigest: v.nullable(v.string()),
  registryName: v.nullable(v.string()),
  registryMetadata: v.record(v.string(), v.unknown()),
  riskLevel: McpRiskLevelSchema,
  validationStatus: v.nullable(McpValidationStatusSchema),
  validationReport: v.record(v.string(), v.unknown()),
  totalInstalls: v.number(),
  activeInstalls: v.number(),
  totalCalls: v.number(),
  successfulCalls: v.number(),
  failedCalls: v.number(),
  lastSuccessfulCall: v.nullable(v.string()),
  lastFailedCall: v.nullable(v.string()),
  installationId: v.nullable(v.string()),
  installationStatus: v.nullable(McpInstallationStatusSchema),
  installationSettings: v.record(v.string(), v.unknown()),
  healthStatus: McpHealthStatusSchema,
  lastCheckedAt: v.nullable(v.string()),
  lastErrorCode: v.nullable(v.string()),
  lastErrorMessage: v.nullable(v.string()),
  installed: v.boolean(),
  connected: v.boolean(),
  scopeType: v.optional(v.nullable(McpCustomScopeSchema)),
  scopeId: v.optional(v.nullable(v.string())),
  userOauth: v.optional(v.nullable(McpUserOauthSchema)),
  createdAt: v.string(),
  updatedAt: v.string(),
});

export const McpInstallationSchema = v.object({
  id: v.string(),
  teamId: v.string(),
  serverId: v.string(),
  versionId: v.string(),
  installedBy: v.nullable(v.string()),
  status: McpInstallationStatusSchema,
  settings: v.record(v.string(), v.unknown()),
  healthStatus: McpHealthStatusSchema,
  lastCheckedAt: v.nullable(v.string()),
  lastErrorCode: v.nullable(v.string()),
  lastErrorMessage: v.nullable(v.string()),
  scopeType: v.optional(v.nullable(McpCustomScopeSchema)),
  scopeId: v.optional(v.nullable(v.string())),
  createdAt: v.string(),
  updatedAt: v.string(),
});

export const McpBindingSchema = v.object({
  id: v.string(),
  teamId: v.string(),
  installationId: v.string(),
  serverId: v.string(),
  versionId: v.string(),
  scopeType: v.picklist(["team", "project", "task", "prompt", "agent", "user"]),
  scopeId: v.nullable(v.string()),
  enabled: v.boolean(),
  priority: v.number(),
  activationMode: v.picklist(["available", "auto", "manual_only"]),
  createdAt: v.string(),
});

export const McpServerListResponseSchema = v.object({ servers: v.array(McpServerSchema) });
export const McpServerResponseSchema = v.object({ server: McpServerSchema });
export const McpInstallResponseSchema = v.object({
  installation: McpInstallationSchema,
  server: McpServerSchema,
});
/**
 * Saving a custom app also says how many tools its server listed (null before a sign-in lists
 * them); the worker keeps at most 100 of them. Defaults to null so a worker that predates the
 * field still saves.
 */
const listedToolCount = v.optional(v.nullable(v.number()), null);
const CustomMcpServerCreateResponseSchema = v.object({ ...McpInstallResponseSchema.entries, listedToolCount });
const CustomMcpServerUpdateResponseSchema = v.object({ ...McpServerResponseSchema.entries, listedToolCount });
export const McpInstallationListResponseSchema = v.object({ installations: v.array(McpInstallationSchema) });
export const McpTestInstallationResponseSchema = v.object({
  installation: McpInstallationSchema,
  ok: v.boolean(),
  errorCode: v.nullable(v.string()),
  message: v.nullable(v.string()),
});
export const McpSecretResponseSchema = v.object({
  installation: v.optional(McpInstallationSchema),
  secret: v.object({
    key: v.string(),
    configured: v.boolean(),
    last4: v.nullable(v.string()),
  }),
});
export const McpBindingResponseSchema = v.object({
  binding: McpBindingSchema,
  server: McpServerSchema,
});
/** Availability rows add the label fields the prompt `/` menu renders. */
export const McpAvailabilityScopeSchema = McpBindingSchema.entries.scopeType;
export const McpAvailabilityBindingSchema = v.object({
  ...McpBindingSchema.entries,
  slug: v.optional(v.string()),
  displayName: v.optional(v.string()),
});
export const McpAvailabilityResponseSchema = v.object({ bindings: v.array(McpAvailabilityBindingSchema) });

export type McpServer = v.InferOutput<typeof McpServerSchema>;
export type McpInstallation = v.InferOutput<typeof McpInstallationSchema>;
export type McpBinding = v.InferOutput<typeof McpBindingSchema>;
export type McpAvailabilityBinding = v.InferOutput<typeof McpAvailabilityBindingSchema>;
export type McpAvailabilityScope = v.InferOutput<typeof McpAvailabilityScopeSchema>;
export type McpCustomScope = v.InferOutput<typeof McpCustomScopeSchema>;
export type McpSort = v.InferOutput<typeof McpSortSchema>;
export type McpSourceKind = v.InferOutput<typeof McpSourceKindSchema>;
export type McpToolManifestItem = v.InferOutput<typeof McpToolManifestItemSchema>;

export interface UpdateMcpServerInput {
  displayName?: string;
  endpointUrl?: string;
  apiKey?: string;
  authHeaderName?: string;
}

export interface CreateMcpServerInput extends UpdateMcpServerInput {
  displayName: string;
  endpointUrl: string;
  scopeType: McpCustomScope;
  /** The project id when `scopeType` is `project`; omitted for every other scope. */
  scopeId?: string;
}

export interface ListMcpServersParams {
  q?: string;
  category?: string;
  sort?: McpSort;
  sourceKind?: McpSourceKind | "all";
  installed?: boolean;
  connected?: boolean;
}

export function buildMcpServersPath(params: ListMcpServersParams = {}): string {
  const qs = new URLSearchParams();
  if (params.q?.trim()) qs.set("q", params.q.trim());
  if (params.category && params.category !== "all") qs.set("category", params.category);
  if (params.sort) qs.set("sort", params.sort);
  if (params.sourceKind && params.sourceKind !== "all") qs.set("source_kind", params.sourceKind);
  if (params.installed) qs.set("installed", "true");
  if (params.connected) qs.set("connected", "true");
  const suffix = qs.toString();
  return suffix ? `/mcp/servers?${suffix}` : "/mcp/servers";
}

export function buildMcpAvailabilityPath(params: { projectId?: string | null; taskId?: string | null } = {}): string {
  const qs = new URLSearchParams();
  if (params.projectId) qs.set("project_id", params.projectId);
  if (params.taskId) qs.set("task_id", params.taskId);
  const suffix = qs.toString();
  return suffix ? `/mcp/availability?${suffix}` : "/mcp/availability";
}

export function buildMcpOAuthStartPath(id: string, returnTo: string): string {
  const qs = new URLSearchParams();
  if (returnTo.trim()) qs.set("return_to", returnTo.trim());
  const suffix = qs.toString();
  return `${installationPath(id, "/oauth/start")}${suffix ? `?${suffix}` : ""}`;
}

function serverPath(key: string, suffix = ""): string {
  return `/mcp/servers/${encodeURIComponent(key)}${suffix}`;
}

function installationPath(id: string, suffix = ""): string {
  return `/mcp/installations/${encodeURIComponent(id)}${suffix}`;
}

export function listMcpServers(params?: ListMcpServersParams): Promise<{ servers: McpServer[] }> {
  return request(buildMcpServersPath(params), { schema: McpServerListResponseSchema });
}

export function getMcpServer(key: string): Promise<{ server: McpServer }> {
  return request(serverPath(key), { schema: McpServerResponseSchema });
}

export function createMcpServer(
  input: CreateMcpServerInput,
  signal?: AbortSignal,
): Promise<{ installation: McpInstallation; server: McpServer; listedToolCount: number | null }> {
  return request("/mcp/servers", {
    method: "POST",
    body: input as unknown as Record<string, unknown>,
    ...(signal ? { signal } : {}),
    schema: CustomMcpServerCreateResponseSchema,
  });
}

export function updateMcpServer(
  id: string,
  input: UpdateMcpServerInput = {},
  signal?: AbortSignal,
): Promise<{ server: McpServer; listedToolCount: number | null }> {
  return request(serverPath(id), {
    method: "PATCH",
    body: input as unknown as Record<string, unknown>,
    ...(signal ? { signal } : {}),
    schema: CustomMcpServerUpdateResponseSchema,
  });
}

export function deleteMcpServer(id: string): Promise<void> {
  return request(serverPath(id), { method: "DELETE" });
}

export function installMcpServer(
  key: string,
  input: { settings?: Record<string, unknown> } = {},
): Promise<{ installation: McpInstallation; server: McpServer }> {
  return request(serverPath(key, "/installations"), {
    method: "POST",
    body: input,
    schema: McpInstallResponseSchema,
  });
}

export function listMcpInstallations(): Promise<{ installations: McpInstallation[] }> {
  return request("/mcp/installations", { schema: McpInstallationListResponseSchema });
}

const StartCustomMcpOAuthSchema = v.object({
  /** The chain's one-time hand-off URL (`/api/apps/connections/go?handoff=…`), absolute. */
  firstUrl: v.string(),
  /** True when the chain runs on another origin, so the shell hands it to the system browser. */
  openExternally: v.boolean(),
  /** The 6-digit code the person types in the other browser; null when the chain stays here. */
  confirmCode: v.nullable(v.string()),
});
export type StartedCustomMcpOAuth = v.InferOutput<typeof StartCustomMcpOAuthSchema>;

/**
 * Opens the sign-in chain for one custom app the person must sign in to. Same
 * shape as `startAppConnections`; the caller leaves for `firstUrl` via `connectLaunchAction`.
 */
export function startCustomMcpOAuth(installationId: string, returnTo: string): Promise<StartedCustomMcpOAuth> {
  return request<StartedCustomMcpOAuth>(installationPath(installationId, "/oauth/start"), {
    method: "POST",
    body: { returnTo },
    schema: StartCustomMcpOAuthSchema,
    // A retried start would open a second chain; the person can press again.
    retry: false,
  });
}

export function startMcpInstallationOAuth(id: string, returnTo: string): void {
  const apiBase = import.meta.env.VITE_API_URL || "/api";
  window.location.assign(`${apiBase}${buildMcpOAuthStartPath(id, returnTo)}`);
}

export function testMcpInstallation(id: string): Promise<v.InferOutput<typeof McpTestInstallationResponseSchema>> {
  return request(installationPath(id, "/test"), { method: "POST", schema: McpTestInstallationResponseSchema });
}

export function putMcpInstallationSecret(
  id: string,
  key: string,
  value: string,
): Promise<v.InferOutput<typeof McpSecretResponseSchema>> {
  return request(installationPath(id, `/secrets/${encodeURIComponent(key)}`), {
    method: "PUT",
    body: { value },
    schema: McpSecretResponseSchema,
  });
}

export function deleteMcpInstallationSecret(
  id: string,
  key: string,
): Promise<v.InferOutput<typeof McpSecretResponseSchema>> {
  return request(installationPath(id, `/secrets/${encodeURIComponent(key)}`), {
    method: "DELETE",
    schema: McpSecretResponseSchema,
  });
}

export function bindMcpInstallation(
  id: string,
  input: { scopeType: "team" | "project" | "task" | "user"; scopeId?: string | null },
): Promise<{ binding: McpBinding; server: McpServer }> {
  return request(installationPath(id, "/bindings"), {
    method: "POST",
    body: input,
    schema: McpBindingResponseSchema,
  });
}

export function unbindMcpInstallation(
  id: string,
  input: { scopeType: "team" | "project" | "task" | "user"; scopeId?: string | null },
): Promise<{ server: McpServer }> {
  const qs = new URLSearchParams({ scope_type: input.scopeType });
  if (input.scopeId) qs.set("scope_id", input.scopeId);
  return request(installationPath(id, `/bindings?${qs.toString()}`), {
    method: "DELETE",
    schema: McpServerResponseSchema,
  });
}

export function getMcpAvailability(params?: { projectId?: string | null; taskId?: string | null }): Promise<{
  bindings: McpAvailabilityBinding[];
}> {
  return request(buildMcpAvailabilityPath(params), { schema: McpAvailabilityResponseSchema });
}
