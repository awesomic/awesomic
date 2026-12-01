/**
 * The seams between the in-app browser's worker-side owners:
 *
 * - `BrowserService` (implemented in `browser/service.ts`) wakes the project VM,
 *   keeps the browser host running and calls it. REST routes, the stream relay
 *   and the agent's `browser_tabs` tool use only this interface.
 * - `BrowserStore` (implemented in `browser-store/`) owns the three browser
 *   tables. The service persists through it and never touches SQL itself.
 *
 * Both take `userId` from the caller's server-side identity (session auth or the
 * turn's resolved author); nothing here accepts an id from request input.
 */
import {
  BROWSER_IDLE_CLOSE_MS,
  type BrowserAgentOp,
  type BrowserErrorCode,
  type BrowserLoginScope,
  type BrowserSessionWire,
  type BrowserTabWire,
  MAX_BROWSERS_PER_VM,
} from "@/shared/browser-contract.ts";

export interface BrowserCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Seconds since epoch; -1 or absent for a session cookie. */
  expires?: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: "Strict" | "Lax" | "None";
  /** CHIPS partition, kept as CDP reports it. */
  partitionKey?: { topLevelSite: string; hasCrossSiteAncestor: boolean };
}

export interface BrowserOriginStorage {
  origin: string;
  items: Array<[string, string]>;
}

/** Everything a person's browser needs to come back after the VM sleeps. */
export interface BrowserState {
  cookies: BrowserCookie[];
  local_storage: BrowserOriginStorage[];
  tabs: Array<{ tab_id: string; url: string; title: string }>;
}

export interface BrowserLoginForStart {
  site: string;
  cookies: BrowserCookie[];
  /** Another member's project-shared login: applied last on its site and never saved as the person's own. */
  shared: boolean;
}

/** One browser login row as people see it — never with cookie values. */
export interface BrowserLoginSummary {
  id: string;
  site: string;
  scope: BrowserLoginScope;
  /** The project a `project` login is shared with; null for a `user` login. */
  project_id: string | null;
  owner_user_id: string;
  owner_name: string | null;
  cookie_count: number;
  updated_at: string;
  is_mine: boolean;
}

export interface BrowserHistoryEntry {
  url: string;
  title: string;
  visited_at: string;
}

export interface BrowserStore {
  loadState(projectId: string, userId: string): Promise<BrowserState | null>;
  saveState(projectId: string, userId: string, state: BrowserState): Promise<void>;
  /** Marks the person's browser in use; the VM hold rule reads the newest mark. */
  touchActive(projectId: string, userId: string): Promise<void>;
  /** Newest activity mark across the project's people, or null. */
  lastActiveAt(projectId: string): Promise<Date | null>;
  /** Other members' project-scope logins plus the person's own user-scope ones. */
  loginsForStart(projectId: string, userId: string): Promise<BrowserLoginForStart[]>;
  /** Of `userIds`, the people a project-shared login may reach (never a talent on the Marketplace grant alone). */
  sharedLoginRecipients(projectId: string, userIds: readonly string[]): Promise<string[]>;
  saveLogin(input: {
    projectId: string;
    ownerUserId: string;
    scope: BrowserLoginScope;
    site: string;
    cookies: BrowserCookie[];
  }): Promise<BrowserLoginSummary>;
  /**
   * Another member's project-scope login for `site` in this project, or null.
   * "Save login" refuses while one exists: the person may be signed in with it.
   */
  sharedLoginOwner(
    projectId: string,
    userId: string,
    site: string,
  ): Promise<{ owner_user_id: string; owner_name: string | null } | null>;
  /** Removes `site` from a saved state, used when a shared login goes away. */
  forgetSiteInState(projectId: string, userId: string, site: string): Promise<void>;
  recordVisit(projectId: string, userId: string, url: string, title: string): Promise<void>;
  searchHistory(projectId: string, userId: string, query: string, limit: number): Promise<BrowserHistoryEntry[]>;
  clearHistory(projectId: string, userId: string): Promise<void>;
}

export type BrowserNavigation = { url: string } | { action: "back" | "forward" | "reload" };

export interface BrowserAgentOpResult {
  tab: BrowserTabWire | null;
  /** Snapshot or read text, already redacted and capped. */
  text?: string;
  /** JPEG bytes for `screenshot`. */
  image?: Uint8Array;
  tabs?: BrowserTabWire[];
}

export interface BrowserService {
  /** Current state; `start` wakes the VM and the person's browser when needed. */
  session(input: { projectId: string; userId: string; start: boolean }): Promise<BrowserSessionWire>;
  openTab(input: { projectId: string; userId: string; url: string }): Promise<BrowserTabWire>;
  closeTab(input: { projectId: string; userId: string; tabId: string }): Promise<void>;
  navigate(input: { projectId: string; userId: string; tabId: string; to: BrowserNavigation }): Promise<BrowserTabWire>;
  /** One allowlisted agent operation; throws `BrowserError` with a typed code. */
  agentOp(input: {
    projectId: string;
    userId: string;
    tabId?: string;
    op: BrowserAgentOp;
    args: Record<string, unknown>;
  }): Promise<BrowserAgentOpResult>;
  /** Cookies of the tab's registrable domain (and its subdomains), for "Save login". */
  captureSiteCookies(input: { projectId: string; userId: string; tabId: string }): Promise<{
    site: string;
    cookies: BrowserCookie[];
  }>;
  /** Signs every running browser of the project except `keepUserId` out of `site`. */
  forgetSite(input: { projectId: string; site: string; keepUserId: string | null }): Promise<void>;
  /**
   * A login just shared with the project: injected into every running browser
   * of the project except its owner's (the start injection path; it wins on its site).
   */
  pushSharedLogin(input: { projectId: string; ownerUserId: string; login: BrowserLoginForStart }): Promise<void>;
  /** Saves and stops one person's browser (member removed, account deleted). */
  stopUserBrowser(input: { projectId: string; userId: string }): Promise<void>;
  /** Opens a stream to the host for one tab; the relay pipes it to the viewer. */
  openStream(input: { projectId: string; userId: string; tabId: string }): Promise<{ url: string; protocol: string }>;
}

/** The browser's capacity in words a person and the agent read: how many, and when one frees up. */
export const BROWSER_CAPACITY_TEXT = `This project's computer is already running the most browsers it can (${MAX_BROWSERS_PER_VM}). Idle browsers close after ${BROWSER_IDLE_CLOSE_MS / 60_000} minutes`;

/**
 * What a person is told for each code, in plain words with a next step. The
 * REST routes answer with these, never a `BrowserError`'s own message (which
 * may come from the host or the launcher and name internals).
 */
export const BROWSER_ERROR_MESSAGES: Record<BrowserErrorCode, string> = {
  browser_unavailable: "Couldn't reach your browser on the project's computer. Try again in a moment.",
  browser_not_started: "Your browser is still starting. Try again in a few seconds.",
  browser_capacity: `${BROWSER_CAPACITY_TEXT} — try again in a few minutes.`,
  browser_tab_not_found: "This tab isn't open in your browser.",
  browser_stale_ref: "The page changed before that could happen. Try again.",
  browser_user_in_control: "This tab is in use right now. Try again in a moment.",
  browser_timeout: "The page took too long to answer. Try again.",
  browser_navigation_failed: "That page couldn't load. Check the address and try again.",
  browser_action_failed: "That didn't work on this page. Try again.",
  browser_op_not_allowed: "That can't be done in the in-app browser.",
  browser_url_not_allowed: "Only http and https addresses can be opened.",
  browser_address_blocked:
    "Awesomic keeps this address out of the in-app browser. Open it in your own browser instead.",
  browser_unauthorized: "Couldn't reach your browser on the project's computer. Try again in a moment.",
};

/** A typed browser failure; `code` is what the tool, routes and app key off. */
export class BrowserError extends Error {
  constructor(
    readonly code: BrowserErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "BrowserError";
  }
}
