import {
  BROWSER_AGENT_ACTIVE_WINDOW_MS,
  BROWSER_IDLE_CLOSE_MS,
  type BrowserStartStage,
  type BrowserUnavailableReason,
  MAX_BROWSERS_PER_VM,
} from "../../lib/browser-contract";

export const BROWSER_STAGE_COPY: Readonly<Record<BrowserStartStage, string>> = {
  waking_computer: "Waking the project's computer…",
  starting_browser: "Starting your browser…",
  restoring: "Restoring your logins…",
};

export const BROWSER_UNAVAILABLE_COPY: Readonly<Record<BrowserUnavailableReason | "timed_out", string>> = {
  runtime_unsupported: "The in-app browser isn't available on this project's computer yet.",
  image_missing: "The browser isn't installed on this project's computer yet.",
  capacity: `This project's computer is already running the most browsers it can (${MAX_BROWSERS_PER_VM}). Idle browsers close after ${BROWSER_IDLE_CLOSE_MS / 60_000} minutes — try again in a few minutes.`,
  no_person: "Scheduled runs don't have a personal browser yet.",
  start_failed: "Your browser couldn't start.",
  timed_out: "Your browser is taking too long to start.",
};

/** Reasons a retry can fix; the others need something to change first. */
const RETRYABLE: ReadonlySet<BrowserUnavailableReason | "timed_out"> = new Set([
  "capacity",
  "start_failed",
  "timed_out",
]);

export function canRetryUnavailable(reason: BrowserUnavailableReason | "timed_out"): boolean {
  return RETRYABLE.has(reason);
}

export const BROWSER_COPY = {
  takingLonger: "Taking longer than usual",
  crashed: "This page stopped.",
  closed: "This tab isn't open in your browser",
  closedBody: "It may have been closed, or it belongs to a teammate's browser.",
  disconnected: "Connection lost",
  reconnecting: "Reconnecting…",
  slow: "Slow connection — showing fewer frames",
  agentDriving: "Agent is using this tab",
  userInControl: "You're in control",
  agentNote: "What your agent reads here stays in this chat, which everyone in the project can open.",
  downloadBlocked: "Downloads aren't supported in the in-app browser yet — Open in your browser to download.",
  closeAgentTab: "Your agent is using this tab. Close it anyway?",
  keysGoToPage: "Keys go to the page. Press ⌘L (Ctrl+L) to leave.",
  addressShortcut: "⌘L (Ctrl+L)",
} as const;

/** What a tab says when Awesomic keeps its address out of the in-app browser. */
export function blockedHostCopy(host: string): { title: string; body: string } {
  return {
    title: `Awesomic keeps ${host || "this address"} out of the in-app browser`,
    body: "It's an Awesomic address or a service that holds one of this project's keys, so it opens only in your own browser.",
  };
}

/** The address to open outside for a blocked host; null when the host is not a plain host name. */
export function blockedHostUrl(host: string): string | null {
  if (!host) return null;
  try {
    const url = new URL(`https://${host}`);
    return url.host === host.toLowerCase() ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * The blocked host a tab still shows after it navigated to `url`: the panel
 * stays while the tab is on the blocked host (or on the browser's own error
 * page for it) and goes once a real page or a new tab loads.
 */
export function blockedAfterNavigation(blocked: string | null, url: string): string | null {
  if (!blocked) return null;
  let next: URL;
  try {
    next = new URL(url);
  } catch {
    return blocked;
  }
  if (next.protocol === "about:") return null;
  if (next.protocol !== "http:" && next.protocol !== "https:") return blocked;
  return next.host === blocked.toLowerCase() ? blocked : null;
}

/** Cmd/Ctrl+L leaves the page for the address field (`aria-keyshortcuts` form). */
export const ADDRESS_KEYSHORTCUTS = "Meta+L Control+L";

/** After this long the starting state admits it is slow. */
export const TAKING_LONGER_MS = 30_000;
/** The starting state keeps polling the session this long before giving up. */
export const START_TIMEOUT_MS = 5 * 60_000;
/** How often a starting session is asked again. */
export const START_POLL_MS = 1_500;

/** Automatic reconnect delays after the stream drops; then the person reconnects by hand. */
export const RECONNECT_BACKOFF_MS = [500, 1_000, 2_000, 4_000, 8_000] as const;

/** The delay before reconnect attempt `attempt` (0-based), or null once the automatic tries are spent. */
export function reconnectDelay(attempt: number): number | null {
  return RECONNECT_BACKOFF_MS[attempt] ?? null;
}

export function stageLine(stage: BrowserStartStage, elapsedMs: number): { text: string; slow: boolean } {
  return { text: BROWSER_STAGE_COPY[stage], slow: elapsedMs >= TAKING_LONGER_MS };
}

/** "12 s", "1 min 5 s" — how long the start has taken so far. */
export function elapsedLabel(elapsedMs: number): string {
  const seconds = Math.max(0, Math.floor(elapsedMs / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes} min ${rest} s` : `${minutes} min`;
}

export type BrowserControl = "agent" | "user" | "none";

/** Who drives the tab right now: the person's lock wins over the agent's recent activity. */
export function browserControl(
  tab: { agentActiveAt: string | null; userControlUntil: string | null } | null | undefined,
  now: number,
): BrowserControl {
  if (!tab) return "none";
  const userUntil = tab.userControlUntil ? Date.parse(tab.userControlUntil) : Number.NaN;
  const agentAt = tab.agentActiveAt ? Date.parse(tab.agentActiveAt) : Number.NaN;
  const agentRecent = Number.isFinite(agentAt) && now - agentAt < BROWSER_AGENT_ACTIVE_WINDOW_MS;
  if (Number.isFinite(userUntil) && userUntil > now) return agentRecent ? "user" : "none";
  return agentRecent ? "agent" : "none";
}

/**
 * A tab the page this window watches just opened (a popup or `target=_blank`):
 * the stream reported a tab that is neither this one nor one the window knew.
 */
export function isPageOpenedTab(ownTabId: string, reportedTabId: string, knownTabIds: readonly string[]): boolean {
  return reportedTabId !== ownTabId && !knownTabIds.includes(reportedTabId);
}

/** Closing this tab needs a confirm: the agent acted on it within `BROWSER_AGENT_ACTIVE_WINDOW_MS`. */
export function closeNeedsConfirm(tab: { agentActiveAt: string | null } | null | undefined, now: number): boolean {
  if (!tab?.agentActiveAt) return false;
  const at = Date.parse(tab.agentActiveAt);
  return Number.isFinite(at) && now - at < BROWSER_AGENT_ACTIVE_WINDOW_MS;
}
