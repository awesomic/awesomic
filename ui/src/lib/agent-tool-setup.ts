import type { McpCustomScope, McpInstallation, McpServer } from "@/api/mcp";

export type AgentToolScopeType = "team" | "project" | "task";

export interface AgentToolSecretField {
  key: string;
  label: string;
  required: boolean;
  description?: string;
}

export interface AgentToolScopeOption {
  scopeType: AgentToolScopeType;
  scopeId: string | null;
  label: string;
}

interface RawSecretField {
  label?: unknown;
  required?: unknown;
  description?: unknown;
  type?: unknown;
}

export function getAgentToolSecretFields(secretSchema: Record<string, unknown>): AgentToolSecretField[] {
  return Object.entries(secretSchema).map(([key, raw]) => {
    const field = normalizeSecretField(raw);
    const label = typeof field.label === "string" && field.label.trim() ? field.label.trim() : titleizeSecretKey(key);
    return {
      key,
      label,
      required: field.required === true,
      ...(typeof field.description === "string" && field.description.trim()
        ? { description: field.description.trim() }
        : {}),
    };
  });
}

export function requiresAgentToolOAuthConnector(secretSchema: Record<string, unknown>): boolean {
  return Object.entries(secretSchema).some(([key, raw]) => {
    const field = normalizeSecretField(raw);
    return key.toLowerCase() === "oauth" || field.type === "oauth";
  });
}

export function isSupportedAgentToolOAuthSlug(slug: string): boolean {
  return slug === "slack" || slug === "ordinal" || slug === "figma";
}

/**
 * A private app is registered for one person: the backend binds it to `user` or
 * `task` only, so offering team or project scope here would just produce a
 * rejected request.
 */
export function buildAgentToolScopeOptions(scope: {
  projectId?: string | null | undefined;
  taskId?: string | null | undefined;
  visibility?: string | null | undefined;
}): AgentToolScopeOption[] {
  if (scope.visibility === "private") {
    return scope.taskId ? [{ scopeType: "task", scopeId: scope.taskId, label: "This chat" }] : [];
  }
  const options: AgentToolScopeOption[] = [];
  if (scope.projectId) options.push({ scopeType: "project", scopeId: scope.projectId, label: "This project" });
  if (scope.taskId) options.push({ scopeType: "task", scopeId: scope.taskId, label: "This chat" });
  options.push({ scopeType: "team", scopeId: null, label: "Team (global)" });
  return options;
}

/**
 * Removal is as wide as the app's own scope, so the confirm text must not promise a
 * team-wide disappearance for an app only one person or one project can see. Every
 * scope is named: a new member is a type error rather than a silent team-wide claim.
 */
const CUSTOM_APP_REMOVAL_REACH: Record<McpCustomScope, string> = {
  user: "your own chats",
  project: "every chat in this project",
  team: "every project and chat on your team",
};

export function customAppRemovalDescription(displayName: string, scopeType: McpCustomScope | null | undefined): string {
  return `${displayName} will disappear from ${CUSTOM_APP_REMOVAL_REACH[scopeType ?? "team"]}.`;
}

/**
 * The secret key a custom app saves its API key under — the worker's
 * `secretSchema` in worker-engine/src/api/routes/mcp-custom-servers.ts.
 */
const CUSTOM_APP_API_KEY_SECRET = "api_key";

/** Name a custom app's key the way the add sheet did, not by titleizing `api_key`. */
export function customAppSecretFields(fields: readonly AgentToolSecretField[]): AgentToolSecretField[] {
  return fields.map((field) => (field.key === CUSTOM_APP_API_KEY_SECRET ? { ...field, label: "API key" } : field));
}

/** Connection copy for a custom app: where it connects and whether a key goes along. */
export function customAppConnectionDescription(endpointUrl: string | null | undefined, hasKey: boolean): string {
  let host = "its server";
  try {
    if (endpointUrl) host = new URL(endpointUrl).host;
  } catch {
    // Keep the generic name for a URL the browser cannot parse.
  }
  return hasKey ? `Connects to ${host} with the key you saved.` : `Connects to ${host} without a key.`;
}

/** Inline result of "Test connection": the server's own sentence when it sent one. */
export function connectionTestResultText(result: { ok: boolean; message: string | null }): string {
  return result.message?.trim() || (result.ok ? "Connected" : "Connection failed");
}

/**
 * Fold a just-tested installation's status and health into the app, so its
 * badges reflect the test without a reload. Only the installation's own fields
 * move; `connected` stays as the server computed it.
 */
export function withInstallationHealth(tool: McpServer, installation: McpInstallation): McpServer {
  if (tool.installationId !== installation.id) return tool;
  return {
    ...tool,
    installationStatus: installation.status,
    healthStatus: installation.healthStatus,
    lastCheckedAt: installation.lastCheckedAt,
    lastErrorCode: installation.lastErrorCode,
    lastErrorMessage: installation.lastErrorMessage,
  };
}

export function defaultAgentToolScopeType(options: readonly AgentToolScopeOption[]): AgentToolScopeType {
  return options[0]?.scopeType ?? "team";
}

function normalizeSecretField(raw: unknown): RawSecretField {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return raw as RawSecretField;
}

function titleizeSecretKey(key: string): string {
  return key
    .split(/[_\-.]+/)
    .filter(Boolean)
    .map((part) => part.slice(0, 1).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}
