import * as v from "valibot";
import { API_BASE, ApiError, request } from "./client";

/**
 * Apps → personal app connections (Gmail, Slack, …).
 *
 * Wire contract: `/api/apps/*`, snake_case on the wire, camelCase here (the
 * client converts). Every closed enum is a `picklist`, so a status or trust
 * value this UI has never seen fails the parse instead of rendering as
 * something it is not.
 */
const APPS_PATH = "/apps";
const CONNECTIONS_PATH = `${APPS_PATH}/connections`;

/**
 * An app logo the server sent, as an `<img>` source. The server sends a path
 * under the API (`/apps/logos/<toolkit>`: Studio serves every app logo, so no
 * page loads anything from the connection partner); the desktop and mobile
 * shells reach the API on another origin, so the path is resolved against it.
 */
export function resolveAppLogoUrl(logoUrl: string): string {
  return logoUrl.startsWith("/") && !logoUrl.startsWith("//") ? `${API_BASE}${logoUrl}` : logoUrl;
}

const APP_TRUST_LEVELS = ["verified", "beta"] as const;
export const APP_CONNECT_KINDS = ["oauth", "api_key", "none"] as const;
/**
 * `github_app`: signs in through Awesomic's own GitHub App (`api/github-connection.ts`), never Composio.
 * `mcp`: one of Awesomic's own MCP apps (`api/mcp.ts`), added and connected in Studio.
 * `partner` is Composio, unnamed on the wire.
 */
export const APP_CONNECTS_VIA = ["partner", "github_app", "mcp"] as const;
export type AppConnectsVia = (typeof APP_CONNECTS_VIA)[number];
export const APP_CONNECTION_STATUSES = ["pending", "active", "expired", "revoked", "failed", "unsupported"] as const;

const TrustSchema = v.picklist(APP_TRUST_LEVELS);

const AppEntrySchema = v.object({
  toolkit: v.string(),
  name: v.string(),
  description: v.string(),
  logoUrl: v.string(),
  categories: v.array(v.string()),
  trust: TrustSchema,
  connectKind: v.picklist(APP_CONNECT_KINDS),
  // Optional so an older server, which only knew Composio, still parses.
  connectsVia: v.optional(v.picklist(APP_CONNECTS_VIA), "partner"),
  signInLabel: v.nullable(v.string()),
  capabilities: v.array(v.object({ label: v.string() })),
  spendsMoney: v.boolean(),
  // "Try asking" requests for a curated app. Optional so an older server still parses.
  useCases: v.optional(v.array(v.string()), []),
});

const PresetSchema = v.object({
  id: v.picklist(["google_workspace"]),
  name: v.string(),
  description: v.string(),
  toolkits: v.array(v.string()),
});

const ComingSoonSchema = v.object({
  toolkit: v.string(),
  name: v.string(),
  logoUrl: v.string(),
  reason: v.string(),
});

const AppsCatalogSchema = v.variant("enabled", [
  // No Composio key on this server: the page stays the team-apps page it was.
  v.object({ enabled: v.literal(false) }),
  v.object({
    enabled: v.literal(true),
    verified: v.array(AppEntrySchema),
    /** Apps Awesomic signs in itself (GitHub), on every page whatever the filter. Optional for an older server. */
    firstParty: v.optional(v.array(AppEntrySchema), []),
    presets: v.array(PresetSchema),
    comingSoon: v.array(ComingSoonSchema),
    connectionPriceNote: v.nullable(v.string()),
    /** False when the iPhone app cannot hand sign-in to Safari: it must not start a chain it can't finish. */
    iosHandoffAvailable: v.boolean(),
    // All apps (the long-tail catalog). Optional so an older server still parses.
    /** Our category chips, "More" last. */
    categories: v.optional(v.array(v.string()), []),
    /** One page of connectable apps: browsing lists the whole curated list in curated order; a search covers every app — exact hits, then curated, then the rest (name hits first) by usage. */
    apps: v.optional(v.array(AppEntrySchema), []),
    /** Every connectable app the query matches, across pages. */
    total: v.optional(v.number(), 0),
    nextCursor: v.optional(v.nullable(v.string()), null),
  }),
]);

const AppConnectionSchema = v.object({
  id: v.string(),
  toolkit: v.string(),
  name: v.string(),
  logoUrl: v.string(),
  trust: TrustSchema,
  accountLabel: v.nullable(v.string()),
  status: v.picklist(APP_CONNECTION_STATUSES),
  enabled: v.boolean(),
  createdAt: v.string(),
  lastUsedAt: v.nullable(v.string()),
});

const AppConnectionsSchema = v.object({
  connections: v.array(AppConnectionSchema),
  /** Pending rows of a sign-in chain that has not expired — "Finish connecting Slack?". */
  unfinished: v.array(v.object({ toolkit: v.string(), name: v.string() })),
});

const StartConnectionsSchema = v.object({
  queueId: v.string(),
  /** Our own one-time hand-off URL (`/api/apps/connections/go?handoff=…`), absolute. */
  firstUrl: v.string(),
  /** True when the hand-off lives on another origin, so the iOS shell hands it to Safari. */
  openExternally: v.boolean(),
  /**
   * For a hand-off to another browser: the 6-digit code the person types there,
   * proving it is them continuing. Null when the chain stays in this browser.
   */
  confirmCode: v.optional(v.nullable(v.string()), null),
});

export type AppTrust = (typeof APP_TRUST_LEVELS)[number];
export type AppConnectKind = (typeof APP_CONNECT_KINDS)[number];
export type AppConnectionStatus = (typeof APP_CONNECTION_STATUSES)[number];
export type AppEntry = v.InferOutput<typeof AppEntrySchema>;
export type ComingSoonApp = v.InferOutput<typeof ComingSoonSchema>;
export type AppPreset = v.InferOutput<typeof PresetSchema>;
export type AppsCatalog = v.InferOutput<typeof AppsCatalogSchema>;
export type EnabledAppsCatalog = Extract<AppsCatalog, { enabled: true }>;
export type AppConnection = v.InferOutput<typeof AppConnectionSchema>;
type AppConnections = v.InferOutput<typeof AppConnectionsSchema>;
type StartedAppConnections = v.InferOutput<typeof StartConnectionsSchema>;

/** All apps filters; omitted fields mean "any". `cursor` is the previous page's `nextCursor`. */
interface AppsCatalogQuery {
  q?: string;
  category?: string | null;
  connectKind?: AppConnectKind | null;
  cursor?: string | null;
}

function appsCatalogPath(query: AppsCatalogQuery = {}): string {
  const params = new URLSearchParams();
  if (query.q?.trim()) params.set("q", query.q.trim());
  if (query.category) params.set("category", query.category);
  if (query.connectKind) params.set("connect_kind", query.connectKind);
  if (query.cursor) params.set("cursor", query.cursor);
  const search = params.toString();
  return `${APPS_PATH}/catalog${search ? `?${search}` : ""}`;
}

export function getAppsCatalog(query: AppsCatalogQuery = {}): Promise<AppsCatalog> {
  return request<AppsCatalog>(appsCatalogPath(query), { schema: AppsCatalogSchema });
}

const AppIdentitySchema = v.object({ toolkit: v.string(), name: v.string(), logoUrl: v.string() });
const AppIdentitiesSchema = v.object({ apps: v.array(AppIdentitySchema) });

/** Name and logo of an app a chat shows (a tool row, a used-app icon); public and per-toolkit. */
export type AppIdentity = v.InferOutput<typeof AppIdentitySchema>;

/** The server answers at most this many toolkits per request. */
const APP_IDENTITY_LOOKUP_MAX = 40;

/** Known apps among `toolkits`, asked in batches the server accepts; unknown ones are simply absent. */
export async function getAppIdentities(toolkits: readonly string[]): Promise<AppIdentity[]> {
  const batches: string[][] = [];
  for (let start = 0; start < toolkits.length; start += APP_IDENTITY_LOOKUP_MAX) {
    batches.push(toolkits.slice(start, start + APP_IDENTITY_LOOKUP_MAX));
  }
  const results = await Promise.all(
    batches.map((batch) =>
      request<v.InferOutput<typeof AppIdentitiesSchema>>(
        `${APPS_PATH}/catalog/names?${new URLSearchParams({ toolkits: batch.join(",") })}`,
        { schema: AppIdentitiesSchema },
      ),
    ),
  );
  return results.flatMap((result) => result.apps);
}

export function listAppConnections(): Promise<AppConnections> {
  return request<AppConnections>(CONNECTIONS_PATH, { schema: AppConnectionsSchema });
}

const AppScopeSchema = v.object({
  id: v.string(),
  toolkit: v.string(),
  scopeType: v.picklist(["project", "team"]),
  scopeId: v.string(),
});
const AppActivitySchema = v.object({
  items: v.array(
    v.object({
      at: v.string(),
      toolSlug: v.string(),
      status: v.picklist(["ok", "failed"]),
      errorCode: v.nullable(v.string()),
      // Failed requests may not have completed, so the database leaves their
      // duration unset. Preserve that wire value and let the activity table
      // render it as an em dash instead of rejecting the entire response.
      durationMs: v.nullable(v.number()),
      sessionId: v.nullable(v.string()),
      projectId: v.nullable(v.string()),
      taskId: v.nullable(v.string()),
    }),
  ),
});
export type AppActivity = v.InferOutput<typeof AppActivitySchema>["items"][number];
export type AppScope = v.InferOutput<typeof AppScopeSchema>;
export async function setAppScope(input: {
  toolkit: string;
  scopeType: "project" | "team";
  scopeId: string;
}): Promise<AppScope> {
  const result = await request<{ scope: AppScope }>("/apps/scopes", {
    method: "PUT",
    body: input,
    schema: v.object({ scope: AppScopeSchema }),
  });
  return result.scope;
}
export function removeAppScope(id: string) {
  return request(`/apps/scopes/${encodeURIComponent(id)}`, { method: "DELETE" });
}
export function getAppActivity(id: string, limit = 50): Promise<{ items: AppActivity[] }> {
  return request<{ items: AppActivity[] }>(`/apps/connections/${encodeURIComponent(id)}/activity?limit=${limit}`, {
    schema: AppActivitySchema,
  });
}

/**
 * Opens a sign-in chain for 1–10 apps. The caller decides how to leave for
 * `firstUrl` (see `connectLaunchAction`); this only creates the queue.
 */
export function startAppConnections(toolkits: readonly string[], returnTo: string): Promise<StartedAppConnections> {
  return request<StartedAppConnections>(`${CONNECTIONS_PATH}/start`, {
    method: "POST",
    body: { toolkits: [...toolkits], returnTo },
    schema: StartConnectionsSchema,
    // A retried start would open a second chain; the person can press again.
    retry: false,
  });
}

/** Pause (`false`) or resume (`true`) a connection without signing out of the app. */
export function setAppConnectionEnabled(id: string, enabled: boolean): Promise<AppConnection> {
  return request<AppConnection>(`${CONNECTIONS_PATH}/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: { enabled },
    schema: AppConnectionSchema,
  });
}

const AppInterestSchema = v.object({ toolkit: v.string(), count: v.number(), asked: v.boolean() });
export type AppInterest = v.InferOutput<typeof AppInterestSchema>;

/** "Ask us to add it": records that this person wants an app (a slug, or the words they searched). */
export function askForApp(nameOrToolkit: string): Promise<AppInterest> {
  return request<AppInterest>(`${APPS_PATH}/interest`, {
    method: "POST",
    body: { toolkit: nameOrToolkit },
    schema: AppInterestSchema,
    retry: false,
  });
}

export async function disconnectApp(id: string): Promise<void> {
  await request(`${CONNECTIONS_PATH}/${encodeURIComponent(id)}`, { method: "DELETE" });
}

const START_ERROR_COPY: Record<string, string> = {
  too_many: "You can connect up to 10 apps at a time.",
  unknown_toolkit: "One of these apps is no longer available. Refresh the page and try again.",
  not_connectable: "One of these apps can't be connected right now.",
  bad_return_to: "Couldn't start sign-in from this page. Refresh and try again.",
  rate_limited: "Too many sign-ins in the last hour. Try again a bit later.",
};

/** The start route's error codes, in words a person can act on. */
export function describeStartAppsError(error: unknown): string {
  if (error instanceof ApiError && error.body && typeof error.body === "object") {
    const code = (error.body as { error?: unknown }).error;
    if (typeof code === "string" && START_ERROR_COPY[code]) return START_ERROR_COPY[code];
  }
  return error instanceof Error && error.message ? error.message : "Couldn't start sign-in. Try again.";
}
