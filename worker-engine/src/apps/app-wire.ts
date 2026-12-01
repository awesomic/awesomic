/**
 * Wire vocabulary of the Apps connections HTTP contract (`/api/apps/*`), shared
 * by the overlay, the routes and the database CHECKs in migration 347. The
 * closed lists are named here once; the migration test pins them to the SQL.
 */

export const CONNECT_KINDS = ["oauth", "api_key", "none"] as const;
export type ConnectKind = (typeof CONNECT_KINDS)[number];

/**
 * Who an app's sign-in goes through: Composio, Awesomic's own GitHub App
 * (routes/user-github-connection.ts), which gives the agent git with full history
 * instead of API actions only, or one of Awesomic's own MCP apps (Browser, Video
 * Studio, …), added and connected through Studio's apps (routes/mcp.ts).
 * Code-defined (the curated list), never stored.
 * `partner` is Composio: the wire never names the connection partner.
 */
export const APP_CONNECTS_VIA = ["partner", "github_app", "mcp"] as const;
export type AppConnectsVia = (typeof APP_CONNECTS_VIA)[number];

export const CONNECTION_STATUSES = ["pending", "active", "expired", "revoked", "failed", "unsupported"] as const;
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number];

/** Statuses a person sees under "Your apps"; pending/failed/revoked rows are not apps they have. */
export const VISIBLE_CONNECTION_STATUSES = [
  "active",
  "expired",
  "unsupported",
] as const satisfies readonly ConnectionStatus[];

export const TRUST_LEVELS = ["verified", "beta"] as const;
export type Trust = (typeof TRUST_LEVELS)[number];

/**
 * Why a catalog app cannot be connected today (migration 349 pins the list).
 * `connectable` is false exactly when one of these is set.
 */
export const UNAVAILABLE_REASONS = [
  "deprecated",
  "removed",
  "coming_soon",
  "byo_oauth_only",
  "auth_config_fields",
  "unsupported_auth",
  "instant_tool",
] as const;
export type UnavailableReason = (typeof UNAVAILABLE_REASONS)[number];

/** Toolkit slug shape, as the `app_catalog` and `app_interest` CHECKs admit it. */
export const TOOLKIT_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface AppCapability {
  label: string;
}

export interface AppEntry {
  toolkit: string;
  name: string;
  description: string;
  logo_url: string;
  categories: string[];
  trust: Trust;
  connect_kind: ConnectKind;
  connects_via: AppConnectsVia;
  sign_in_label: string | null;
  capabilities: AppCapability[];
  spends_money: boolean;
  /** "Try asking" requests for a curated app; empty for the long tail. */
  use_cases: string[];
}

export interface AppPreset {
  id: "google_workspace";
  name: string;
  description: string;
  toolkits: string[];
}

export interface ComingSoonApp {
  toolkit: string;
  name: string;
  logo_url: string;
  reason: string;
}

export interface ConnectionWire {
  id: string;
  toolkit: string;
  name: string;
  logo_url: string;
  trust: Trust;
  account_label: string | null;
  status: ConnectionStatus;
  enabled: boolean;
  created_at: string;
  last_used_at: string | null;
}

/** Composio's per-person identity. Never an email: no address leaves Studio as an identifier. */
export function composioUserId(studioUserId: string): string {
  return `studio_user_${studioUserId}`;
}

/** Where Studio serves app logos, under the API base (`routes/apps-logos.ts`). */
export const APP_LOGOS_PATH = "/apps/logos";

/**
 * An app's logo as the wire carries it: an API-relative path Studio serves, so
 * the browser never loads anything from the connection partner. The UI
 * prefixes its API base.
 */
export function appLogoPath(toolkit: string): string {
  return `${APP_LOGOS_PATH}/${encodeURIComponent(toolkit)}`;
}

/** `appLogoPath` in SQL, for a query that reads a toolkit column (slugs need no encoding: `TOOLKIT_SLUG_PATTERN`). */
export function appLogoPathSql(toolkitColumn: string): string {
  return `('${APP_LOGOS_PATH}/' || ${toolkitColumn})`;
}

/** The upstream a logo is fetched from, by the host only; never sent on the wire. */
export function partnerLogoSourceUrl(toolkit: string): string {
  return `https://logos.composio.dev/api/${encodeURIComponent(toolkit)}`;
}
