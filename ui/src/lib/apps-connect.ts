/**
 * Pure rules behind connecting personal apps: how many can be picked, how the
 * sign-in chain is opened on each surface, and what the person is told when
 * they come back. No React, no fetch — the hook and components call these.
 */
import type { AppConnection, AppConnectsVia, AppEntry } from "../api/apps";
import type { GithubConnectionStatus } from "../api/github-connection";
import type { McpServer } from "../api/mcp";
import { instanceUiDefaults } from "./instance-ui-defaults";

/** The start route accepts 1–10 toolkits per chain. */
export const MAX_APPS_PER_CONNECT = 10;

export const APPS_RETURN_PATH = "/apps";

/** A preset ("Connect all 5") fills the selection with whatever is not connected yet, capped. */
export function presetSelection(toolkits: readonly string[], connected: ReadonlySet<string>): string[] {
  return toolkits.filter((toolkit) => !connected.has(toolkit)).slice(0, MAX_APPS_PER_CONNECT);
}

export type AppsShell = "browser" | "desktop" | "native";

/**
 * How to leave for the sign-in chain (contract "UI behavior"):
 * - browser: same tab, the chain lands back on `/apps/connected`. A hand-off to
 *   another origin instead asks for a confirmation code there, so this tab stays
 *   to show it and offers the hand-off as a link the person opens (`open_link`).
 * - desktop app: the system browser — Google refuses sign-in inside embedded views.
 * - phone app: navigate only when the server says the hand-off is on another origin,
 *   which the shell hands to the system browser; otherwise the phone app cannot connect yet.
 */
type ConnectLaunch = "navigate" | "open_link" | "system_browser" | "native_unavailable";

export function connectLaunchAction(shell: AppsShell, openExternally: boolean): ConnectLaunch {
  switch (shell) {
    case "browser":
      return openExternally ? "open_link" : "navigate";
    case "desktop":
      return "system_browser";
    case "native":
      return openExternally ? "navigate" : "native_unavailable";
  }
}

const STUDIO_WEB_HOST = instanceUiDefaults.studioOrigin ? new URL(instanceUiDefaults.studioOrigin).host : null;

export const NATIVE_CONNECT_UNAVAILABLE_COPY = `Connecting apps from the phone app is coming soon — use ${
  STUDIO_WEB_HOST ? `${STUDIO_WEB_HOST} in your browser` : "Studio in a web browser"
} or the desktop app.`;

/**
 * Whether this surface may start a chain at all. The phone app without a
 * system-browser hand-off shows "coming soon" instead of calling start, so it never
 * leaves pending rows behind for a flow that cannot finish.
 */
export function canStartConnect(shell: AppsShell, handoffAvailable: boolean): boolean {
  return shell !== "native" || handoffAvailable;
}

export interface ConnectResult {
  done: string[];
  failed: string[];
  reason: ConnectFailureReason | null;
}

const CONNECT_FAILURE_REASONS = ["expired", "mismatch"] as const;
export type ConnectFailureReason = (typeof CONNECT_FAILURE_REASONS)[number];

const TOOLKIT_SLUG = /^[a-z0-9_-]{1,64}$/;

function slugList(raw: string | null): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const slug = part.trim().toLowerCase();
    if (TOOLKIT_SLUG.test(slug)) seen.add(slug);
  }
  return [...seen];
}

/**
 * Reads the chain's outcome from `?done=gmail,slack&failed=discord&reason=expired`
 * (the callback's final redirect, forwarded by `/apps/connected`'s "Back to Awesomic").
 * Returns null when the URL carries no outcome. Slugs that are not toolkit-shaped
 * are dropped: the strip renders them, and the query string is attacker-writable.
 */
export function parseConnectResult(search: string | URLSearchParams): ConnectResult | null {
  const params = typeof search === "string" ? new URLSearchParams(search) : search;
  const done = slugList(params.get("done"));
  const failed = slugList(params.get("failed")).filter((slug) => !done.includes(slug));
  if (done.length === 0 && failed.length === 0) return null;
  const rawReason = params.get("reason");
  const reason = (CONNECT_FAILURE_REASONS as readonly string[]).includes(rawReason ?? "")
    ? (rawReason as ConnectFailureReason)
    : null;
  return { done, failed, reason };
}

/** `?done&failed&reason` for a result, so "Back to Awesomic" can carry it back. */
export function connectResultQuery(result: ConnectResult): string {
  const params = new URLSearchParams();
  if (result.done.length) params.set("done", result.done.join(","));
  if (result.failed.length) params.set("failed", result.failed.join(","));
  if (result.reason) params.set("reason", result.reason);
  return params.toString();
}

const FAILURE_REASON_COPY: Record<ConnectFailureReason, string> = {
  expired: "the sign-in took too long",
  mismatch: "a different account came back",
};

/**
 * A sign-in outcome that landed outside Explore's Apps tab (a chat, a project):
 * what to tell the person and the URL search left once it has been told.
 * Null when the URL carries no outcome, or on the Apps tab, whose result strip owns it.
 */
export function connectReturnNotice(
  pathname: string,
  search: string,
): { failed: string[]; failureText: string | null; search: string } | null {
  const params = new URLSearchParams(search);
  const onAppsTab = pathname.replace(/\/+$/, "") === "/explore" && params.get("type") === "apps";
  const result = parseConnectResult(params);
  if (!result || onAppsTab) return null;
  for (const name of ["done", "failed", "reason"]) params.delete(name);
  const rest = params.toString();
  const names = joinNames(result.failed.map(fallbackAppName));
  const why = result.reason ? FAILURE_REASON_COPY[result.reason] : "the sign-in didn't finish";
  return {
    failed: result.failed,
    failureText:
      result.failed.length > 0
        ? `${names} ${result.failed.length === 1 ? "wasn't" : "weren't"} connected — ${why}. Try again.`
        : null,
    search: rest ? `?${rest}` : "",
  };
}

/** Only a same-origin app path may be linked back to (`/apps`, never `//evil` or `https:`). */
export function safeReturnPath(raw: string | null): string {
  // Browsers strip tabs and newlines from URLs, so `/\t/evil.com` would become `//evil.com`.
  if (!raw || raw.includes("\\") || [...raw].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)) {
    return APPS_RETURN_PATH;
  }
  if (raw.startsWith("/") && !raw.startsWith("//")) return raw;
  return APPS_RETURN_PATH;
}

/**
 * The URL outcome checked against the connections the server lists. The query
 * string outlives the chain (reload, back, a later disconnect) and anyone can
 * write it, so an app is "ready" only while it has an active connection, and
 * "skipped" only while it has none. Null when nothing true is left to say.
 */
export function confirmConnectResult(
  result: ConnectResult,
  connections: readonly Pick<AppConnection, "toolkit" | "status">[],
  /** Custom apps: `done=<installation-id>` is backed only while the person's own sign-in is on record. */
  customApps: readonly Pick<McpServer, "installationId" | "userOauth">[] = [],
): ConnectResult | null {
  const active = new Set(connections.filter((c) => c.status === "active").map((c) => c.toolkit));
  for (const app of customApps) {
    if (app.installationId && app.userOauth?.state === "signed_in") active.add(app.installationId);
  }
  const done = result.done.filter((toolkit) => active.has(toolkit));
  const failed = result.failed.filter((toolkit) => !active.has(toolkit));
  if (done.length === 0 && failed.length === 0) return null;
  return { done, failed, reason: result.reason };
}

const INSTALLATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A custom app comes back from the chain as its installation id, not a toolkit slug. */
export function isCustomAppId(id: string): boolean {
  return INSTALLATION_ID.test(id);
}

/** What to call a custom app whose display name is not at hand (no session on the connected page). */
export const CUSTOM_APP_FALLBACK_NAME = "Your custom app";

/**
 * The name the connected page and the result strip show for one chain outcome:
 * the known display name, else a plain fallback — never a humanised UUID.
 */
export function connectResultAppName(id: string, names: ReadonlyMap<string, string>): string {
  return names.get(id) ?? (isCustomAppId(id) ? CUSTOM_APP_FALLBACK_NAME : fallbackAppName(id));
}

/** "Gmail", "Gmail and Slack", "Gmail, Slack and Notion". */
export function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** Display name for a slug with nothing better to go on: `google_drive` → `Google drive`. */
export function fallbackAppName(toolkit: string): string {
  const words = toolkit.split(/[_-]+/).filter(Boolean);
  if (words.length === 0) return toolkit;
  const text = words.join(" ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Toolkits that already have a card, so Verified does not offer them again. */
export function connectedToolkits(connections: readonly Pick<AppConnection, "toolkit" | "status">[]): Set<string> {
  return new Set(
    connections.filter((connection) => connection.status !== "revoked").map((connection) => connection.toolkit),
  );
}

/** What the person can do with a connection: use it, resume it, or sign in again. */
export type AppConnectionState = "connected" | "paused" | "reconnect";

/**
 * Names every status it admits so a new one stays hidden until it is placed here.
 * Pending (sign-in in progress), failed, revoked (disconnected) and unsupported rows have no state.
 */
export function appConnectionState(connection: Pick<AppConnection, "status" | "enabled">): AppConnectionState | null {
  switch (connection.status) {
    case "active":
      return connection.enabled ? "connected" : "paused";
    case "expired":
      return "reconnect";
    default:
      return null;
  }
}

const STATE_RANK: Record<AppConnectionState, number> = { connected: 0, paused: 1, reconnect: 2 };

/** The connection Explore shows for a toolkit: a usable one first, then paused, then one needing sign-in. */
export function pickAppConnection<T extends Pick<AppConnection, "toolkit" | "status" | "enabled">>(
  connections: readonly T[],
  toolkit: string,
): { connection: T; state: AppConnectionState } | null {
  let best: { connection: T; state: AppConnectionState } | null = null;
  for (const connection of connections) {
    if (connection.toolkit !== toolkit) continue;
    const state = appConnectionState(connection);
    if (!state) continue;
    if (!best || STATE_RANK[state] < STATE_RANK[best.state]) best = { connection, state };
  }
  return best;
}

/** The connections with one row's `enabled` set: the optimistic Pause / Resume and its revert. */
export function withConnectionEnabled<T extends Pick<AppConnection, "id" | "enabled">>(
  connections: readonly T[],
  id: string,
  enabled: boolean,
): T[] {
  return connections.map((connection) => (connection.id === id ? { ...connection, enabled } : connection));
}

/** A sign-in Awesomic runs itself instead of Composio (an MCP app is added in Studio, not signed in). */
export type FirstPartyConnectsVia = Extract<AppConnectsVia, "github_app">;

/** Awesomic's own GitHub connection as Explore shows it: in use, or its stored token needs a new sign-in. */
export function githubAppConnectionState(
  status: Pick<GithubConnectionStatus, "connection"> | null,
): AppConnectionState | null {
  switch (status?.connection?.status) {
    case "connected":
      return "connected";
    case "needs_reconnect":
      return "reconnect";
    default:
      return null;
  }
}

/**
 * The state of every catalog app that signs in through Awesomic, by toolkit, null while not connected.
 * Composio connections of those toolkits no longer decide what Explore shows for them.
 */
export function firstPartyAppStates(
  catalog: readonly Pick<AppEntry, "toolkit" | "connectsVia">[],
  states: Readonly<Record<FirstPartyConnectsVia, AppConnectionState | null>>,
): Map<string, AppConnectionState | null> {
  const byToolkit = new Map<string, AppConnectionState | null>();
  for (const entry of catalog) {
    // Names each first-party sign-in it admits, so a new one stays a Composio app until placed here.
    if (entry.connectsVia === "github_app") byToolkit.set(entry.toolkit, states[entry.connectsVia]);
  }
  return byToolkit;
}

/**
 * The state of each of Awesomic's own MCP apps by toolkit, from the team's apps: connected once
 * added and connected, else null. A system app the agent always has is never in Connected, as it
 * was never added.
 */
export function mcpAppStates(
  catalog: readonly Pick<AppEntry, "toolkit" | "connectsVia">[],
  servers: readonly Pick<McpServer, "slug" | "installed" | "connected" | "installationId">[],
): Map<string, AppConnectionState | null> {
  const bySlug = new Map(servers.map((server) => [server.slug, server]));
  const byToolkit = new Map<string, AppConnectionState | null>();
  for (const entry of catalog) {
    if (entry.connectsVia !== "mcp") continue;
    const server = bySlug.get(entry.toolkit);
    byToolkit.set(entry.toolkit, server?.installed && server.connected && server.installationId ? "connected" : null);
  }
  return byToolkit;
}

/**
 * Explore's Connected rows come from the connections, not the loaded catalog page: an app outside
 * the first page, the search or the category still shows. The catalog's entry is used when loaded,
 * else one is built from the connection. A search narrows them by name; a category does not.
 * An app Awesomic signs in itself (`firstParty`) shows from its own state, after the Composio rows.
 */
export function connectedAppEntries(
  connections: readonly AppConnection[],
  catalog: readonly AppEntry[],
  query: string,
  firstParty: ReadonlyMap<string, AppConnectionState | null> = new Map(),
): AppEntry[] {
  const byToolkit = new Map(catalog.map((entry) => [entry.toolkit, entry]));
  const needle = query.trim().toLowerCase();
  const entries: AppEntry[] = [];
  for (const toolkit of new Set(connections.map((connection) => connection.toolkit))) {
    if (firstParty.has(toolkit)) continue;
    const picked = pickAppConnection(connections, toolkit);
    if (!picked) continue;
    const { connection } = picked;
    const entry = byToolkit.get(toolkit) ?? {
      toolkit,
      name: connection.name,
      description: `Use ${connection.name} from your chats`,
      logoUrl: connection.logoUrl,
      categories: [],
      trust: connection.trust,
      // Unknown without the catalog entry; only the reconnect sheet's copy reads it.
      connectKind: "oauth",
      connectsVia: "partner",
      signInLabel: null,
      capabilities: [],
      spendsMoney: false,
      useCases: [],
    };
    if (!needle || entry.name.toLowerCase().includes(needle)) entries.push(entry);
  }
  for (const [toolkit, state] of firstParty) {
    const entry = byToolkit.get(toolkit);
    if (state && entry && (!needle || entry.name.toLowerCase().includes(needle))) entries.push(entry);
  }
  return entries;
}

/** Two-letter fallback when a logo fails to load: "Google Calendar" → "GC". */
export function appInitials(name: string): string {
  const letters = name
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word[0] ?? "")
    .join("");
  return letters.slice(0, 2).toUpperCase() || "?";
}

/** The Remove confirmation for a person's own app sign-in; Settings and the app's own page say the same thing. */
export function appConnectionRemoveDescription(name: string): string {
  return `Disconnect your ${name} account? It will stop working in your chats.`;
}
