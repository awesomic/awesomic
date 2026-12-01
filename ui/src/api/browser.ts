import * as v from "valibot";
import {
  BROWSER_ERROR_CODES,
  BROWSER_LOGIN_SCOPES,
  BROWSER_SESSION_STATES,
  BROWSER_START_STAGES,
  BROWSER_UNAVAILABLE_REASONS,
  type BrowserErrorCode,
  type BrowserLoginScope,
  type BrowserSessionState,
  type BrowserStartStage,
  type BrowserUnavailableReason,
} from "../lib/browser-contract";
import { snakeToCamel } from "./case";
import { ApiError, request } from "./client";

/**
 * The in-app browser's REST surface (`/api/projects/:id/browser/*` and
 * `/api/keychain/browser-logins*`). The wire is snake_case; `request` converts
 * it once, so everything here is camelCase. The stream itself is a WebSocket
 * (see `components/browser/browser-stream.ts`).
 */

export interface BrowserTab {
  tabId: string;
  url: string;
  title: string;
  faviconUrl: string | null;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** ISO time of the agent's last action on this tab, or null. */
  agentActiveAt: string | null;
  /** ISO time until which the person has control, or null. */
  userControlUntil: string | null;
}

export interface BrowserSession {
  state: BrowserSessionState;
  stage: BrowserStartStage | null;
  reason: BrowserUnavailableReason | null;
  tabs: BrowserTab[];
}

export interface BrowserHistoryEntry {
  url: string;
  title: string;
  visitedAt: string;
}

export interface BrowserLogin {
  id: string;
  site: string;
  scope: BrowserLoginScope;
  /** The project a `project` login is shared with; null for `user` logins. */
  projectId: string | null;
  ownerUserId: string;
  ownerName: string | null;
  cookieCount: number;
  updatedAt: string;
  isMine: boolean;
}

export interface BrowserLoginImportResult {
  /** One login per site the file had cookies for. */
  logins: BrowserLogin[];
  importedCookies: number;
  googleSkipped: number;
  expiredSkipped: number;
}

const BrowserTabSchema = v.object({
  tabId: v.string(),
  url: v.string(),
  title: v.string(),
  faviconUrl: v.nullable(v.string()),
  loading: v.boolean(),
  canGoBack: v.boolean(),
  canGoForward: v.boolean(),
  agentActiveAt: v.nullable(v.string()),
  userControlUntil: v.nullable(v.string()),
});

const BrowserSessionSchema = v.object({
  state: v.picklist(BROWSER_SESSION_STATES),
  stage: v.optional(v.nullable(v.picklist(BROWSER_START_STAGES)), null),
  reason: v.optional(v.nullable(v.picklist(BROWSER_UNAVAILABLE_REASONS)), null),
  tabs: v.array(BrowserTabSchema),
});

const TabResponseSchema = v.object({ tab: BrowserTabSchema });

/** A tab the stream reported (snake_case wire), read through the same boundary as REST; null if malformed. */
export function browserTabFromWire(wire: unknown): BrowserTab | null {
  const parsed = v.safeParse(BrowserTabSchema, snakeToCamel<unknown>(wire));
  return parsed.success ? parsed.output : null;
}

const HistorySchema = v.object({
  entries: v.array(v.object({ url: v.string(), title: v.string(), visitedAt: v.string() })),
});

const BrowserLoginSchema = v.object({
  id: v.string(),
  site: v.string(),
  scope: v.picklist(BROWSER_LOGIN_SCOPES),
  projectId: v.nullable(v.string()),
  ownerUserId: v.string(),
  ownerName: v.nullable(v.string()),
  cookieCount: v.number(),
  updatedAt: v.string(),
  isMine: v.boolean(),
});

const LoginListSchema = v.object({ logins: v.array(BrowserLoginSchema) });
const LoginResponseSchema = v.object({ login: BrowserLoginSchema });
const ImportSchema = v.object({
  logins: v.array(BrowserLoginSchema),
  importedCookies: v.number(),
  googleSkipped: v.number(),
  expiredSkipped: v.number(),
});

const projectBase = (projectId: string) => `/projects/${encodeURIComponent(projectId)}/browser`;
const tabBase = (projectId: string, tabId: string) => `${projectBase(projectId)}/tabs/${encodeURIComponent(tabId)}`;

/** The person's browser in this project; `start` wakes the project's computer when needed. */
export function getBrowserSession(projectId: string, start: boolean, signal?: AbortSignal): Promise<BrowserSession> {
  return request<BrowserSession>(`${projectBase(projectId)}/session`, {
    method: start ? "POST" : "GET",
    retry: false,
    // Waking the computer can take a while; the session answers `starting` long before that.
    timeout: 60_000,
    schema: BrowserSessionSchema,
    ...(signal ? { signal } : {}),
  });
}

export async function openBrowserTab(projectId: string, url: string): Promise<BrowserTab> {
  const result = await request<{ tab: BrowserTab }>(`${projectBase(projectId)}/tabs`, {
    method: "POST",
    body: { url },
    retry: false,
    timeout: 60_000,
    schema: TabResponseSchema,
  });
  return result.tab;
}

export async function closeBrowserTab(projectId: string, tabId: string): Promise<void> {
  await request<unknown>(tabBase(projectId, tabId), { method: "DELETE", retry: false });
}

type BrowserNavigateTo = { url: string } | { action: "back" | "forward" | "reload" };

export async function navigateBrowserTab(projectId: string, tabId: string, to: BrowserNavigateTo): Promise<BrowserTab> {
  const result = await request<{ tab: BrowserTab }>(`${tabBase(projectId, tabId)}/navigate`, {
    method: "POST",
    body: { ...to },
    retry: false,
    schema: TabResponseSchema,
  });
  return result.tab;
}

export async function searchBrowserHistory(
  projectId: string,
  query: string,
  limit = 8,
  signal?: AbortSignal,
): Promise<BrowserHistoryEntry[]> {
  const params = new URLSearchParams({ q: query, limit: String(limit) });
  const result = await request<{ entries: BrowserHistoryEntry[] }>(`${projectBase(projectId)}/history?${params}`, {
    schema: HistorySchema,
    retry: false,
    ...(signal ? { signal } : {}),
  });
  return result.entries;
}

export async function clearBrowserHistory(projectId: string): Promise<void> {
  await request<unknown>(`${projectBase(projectId)}/history`, { method: "DELETE", retry: false });
}

export async function saveBrowserLogin(
  projectId: string,
  tabId: string,
  scope: BrowserLoginScope,
): Promise<BrowserLogin> {
  const result = await request<{ login: BrowserLogin }>(`${tabBase(projectId, tabId)}/save-login`, {
    method: "POST",
    body: { scope },
    retry: false,
    schema: LoginResponseSchema,
  });
  return result.login;
}

/** The person's own logins; with a project, also every login teammates shared with it. */
export async function listBrowserLogins(projectId: string | null): Promise<BrowserLogin[]> {
  const query = projectId ? `?${new URLSearchParams({ project_id: projectId })}` : "";
  const result = await request<{ logins: BrowserLogin[] }>(`/keychain/browser-logins${query}`, {
    schema: LoginListSchema,
  });
  return result.logins;
}

/**
 * Uploads a cookie file's text (Cookie-Editor / EditThisCookie JSON, or Netscape
 * cookies.txt) as the person's own logins (`user` scope).
 */
export function importBrowserLogins(content: string): Promise<BrowserLoginImportResult> {
  return request<BrowserLoginImportResult>("/keychain/browser-logins/import", {
    method: "POST",
    body: { content, scope: "user" },
    retry: false,
    schema: ImportSchema,
  });
}

/** Shares a login with a project (`project` + its id) or makes it yours alone again (`user`). */
export async function updateBrowserLoginScope(
  id: string,
  scope: BrowserLoginScope,
  projectId: string | null,
): Promise<BrowserLogin> {
  const result = await request<{ login: BrowserLogin }>(`/keychain/browser-logins/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: scope === "project" ? { scope, projectId } : { scope },
    retry: false,
    schema: LoginResponseSchema,
  });
  return result.login;
}

export async function deleteBrowserLogin(id: string): Promise<void> {
  await request<unknown>(`/keychain/browser-logins/${encodeURIComponent(id)}`, { method: "DELETE", retry: false });
}

/** The typed browser failure a response carries, read once here. Error bodies keep their snake_case keys. */
export function browserErrorCode(error: unknown): BrowserErrorCode | null {
  if (!(error instanceof ApiError)) return null;
  const body = error.body && typeof error.body === "object" ? (error.body as Record<string, unknown>) : {};
  return (
    BROWSER_ERROR_CODES.find((code) => code === body.code) ?? (error.status === 404 ? "browser_tab_not_found" : null)
  );
}

/**
 * Login refusals the server words for people (and never with cookie values):
 * an unclear site, another member's shared login, a site another member
 * already shares with the project, nothing to save, a role that cannot share,
 * or too many saved sites. Every other code carries the server's
 * internal wording and gets the caller's plain fallback.
 */
export const BROWSER_LOGIN_HUMAN_CODES = [
  "browser_site_unclear",
  "browser_shared_login_in_use",
  "browser_site_already_shared",
  "browser_no_login_to_save",
  "browser_login_limit",
  "forbidden",
] as const;

/**
 * Keychain row changes (stop sharing, delete) also word one more for people:
 * teammates could not be signed out yet (503 `browser_unavailable`), so the row stays.
 */
export const BROWSER_KEYCHAIN_HUMAN_CODES = [...BROWSER_LOGIN_HUMAN_CODES, "browser_unavailable"] as const;

export type BrowserLoginHumanCode = (typeof BROWSER_KEYCHAIN_HUMAN_CODES)[number];

/** The human-worded refusal a response carries (code and message) when its code is in `codes`, or null. */
export function browserLoginRefusal(
  error: unknown,
  codes: readonly BrowserLoginHumanCode[] = BROWSER_LOGIN_HUMAN_CODES,
): { code: BrowserLoginHumanCode; message: string } | null {
  if (!(error instanceof ApiError)) return null;
  const body = error.body && typeof error.body === "object" ? (error.body as Record<string, unknown>) : {};
  const code = codes.find((known) => known === body.code);
  return code && typeof body.message === "string" && body.message.trim() ? { code, message: body.message } : null;
}

/** What to show for a failed login save, share or delete: the server's words for a code in `codes`, else `fallback`. */
export function browserLoginErrorMessage(
  error: unknown,
  fallback: string,
  codes: readonly BrowserLoginHumanCode[] = BROWSER_LOGIN_HUMAN_CODES,
): string {
  return browserLoginRefusal(error, codes)?.message ?? fallback;
}

/**
 * Why an import was refused, as the server worded it ("Row 3: the cookie name
 * isn't valid."); cookie values are never echoed. Null when the body has no reason.
 */
export function browserImportError(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.status !== 400) return null;
  const body = error.body && typeof error.body === "object" ? (error.body as Record<string, unknown>) : {};
  return typeof body.code === "string" && typeof body.message === "string" && body.message ? body.message : null;
}
