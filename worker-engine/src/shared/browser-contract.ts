/**
 * The in-app browser's wire contract, shared by the three parties that speak it:
 * the browser host on the project VM (`browser-host/`), the worker that relays
 * and calls it (`browser/`), and the app (`ui/src/lib/browser-contract.ts`, a
 * mirror pinned by `__tests__/browser-contract.test.ts`).
 *
 * Import-free on purpose: the VM bundle and the UI mirror must not pull worker
 * modules. Everything that crosses a process boundary is named here once.
 */

/** The one TCP port the browser host listens on inside a project VM. */
export const BROWSER_HOST_PORT = 3907;

/** The project VM tag holding the browser host receipt; one host per VM, so it has no owner suffix. */
export const BROWSER_HOST_RECEIPT_TAG = "somic_browser_host";

/**
 * The worker ⇄ host protocol version, reported by the host's `/health` as
 * `protocol`. Raised only when a worker needs a host feature older hosts lack:
 * a worker replaces a running host only when that host's protocol is lower,
 * never downgrades a newer one, and reuses one of the same or a newer protocol
 * whatever its bundle hash (so workers of a rolling deploy do not thrash it).
 * Bump it with every host change that must reach hosts already running —
 * security fixes above all — or they keep the old code until the VM sleeps.
 */
export const BROWSER_HOST_PROTOCOL = 3;

/** Chrome for Testing and agent-browser live here in the sandbox image. */
export const BROWSER_IMAGE_ROOT = "/opt/awesomic-browser";

/** Per-user browser homes on the VM: outside the Drive, so never synced to Files. */
export const BROWSER_USER_ROOT = "/tmp/awesomic-browser";

/** Most user browsers one project VM runs at once. */
export const MAX_BROWSERS_PER_VM = 4;

/** A browser nobody watches or drives is saved and closed after this long. */
export const BROWSER_IDLE_CLOSE_MS = 15 * 60_000;

/** Viewer input keeps the agent off a tab for this long. */
export const USER_CONTROL_HOLD_MS = 20_000;

/** The agent counts as using a tab (badge, close confirm) for this long after its last action. */
export const BROWSER_AGENT_ACTIVE_WINDOW_MS = 20_000;

/** The worker pulls a browser's state this often while someone uses it. */
export const BROWSER_STATE_PULL_MS = 60_000;

/** A sleeping project VM stays up this long after the last browser activity. */
export const BROWSER_VM_HOLD_MS = 15 * 60_000;

/** The scheme an agent uses to link a tab in a reply: `[title](browser-tab:<id>)`. */
export const BROWSER_TAB_LINK_SCHEME = "browser-tab:";

/** Project event that tells a user's devices their tab list changed. */
export const BROWSER_TABS_CHANGED_EVENT = "browser_tabs_changed";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The one id check for every browser boundary (tab, user, and project ids are all UUIDs). */
export function isBrowserUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

export function isBrowserTabId(value: unknown): value is string {
  return isBrowserUuid(value);
}

/** The in-app route of one browser tab. */
export function browserTabPath(projectId: string, tabId: string): string {
  return `/projects/${encodeURIComponent(projectId)}/browser/${encodeURIComponent(tabId)}`;
}

const TAB_PATH_RE = /^\/projects\/([0-9a-f-]{36})\/browser\/([0-9a-f-]{36})$/i;

/** The project and tab an in-app path names, or null for anything else. */
export function parseBrowserTabPath(path: string): { projectId: string; tabId: string } | null {
  const match = TAB_PATH_RE.exec(path);
  if (!match?.[1] || !match[2] || !UUID_RE.test(match[1]) || !UUID_RE.test(match[2])) return null;
  return { projectId: match[1].toLowerCase(), tabId: match[2].toLowerCase() };
}

/** The tab id a `browser-tab:<id>` link names, or null. */
export function parseBrowserTabLink(href: string): string | null {
  if (!href.startsWith(BROWSER_TAB_LINK_SCHEME)) return null;
  const id = href.slice(BROWSER_TAB_LINK_SCHEME.length);
  return isBrowserTabId(id) ? id.toLowerCase() : null;
}

// ── Session and tab state (REST wire, snake_case) ──────────────────────────

/** `asleep`: nothing runs and nothing is starting (a read never wakes the computer; a start does). */
export const BROWSER_SESSION_STATES = ["ready", "starting", "asleep", "unavailable"] as const;
export type BrowserSessionState = (typeof BROWSER_SESSION_STATES)[number];

export const BROWSER_START_STAGES = ["waking_computer", "starting_browser", "restoring"] as const;
export type BrowserStartStage = (typeof BROWSER_START_STAGES)[number];

/** Why a browser cannot run; each has its own copy in the app. */
export const BROWSER_UNAVAILABLE_REASONS = [
  "runtime_unsupported",
  "image_missing",
  "capacity",
  "no_person",
  "start_failed",
] as const;
export type BrowserUnavailableReason = (typeof BROWSER_UNAVAILABLE_REASONS)[number];

export interface BrowserTabWire {
  tab_id: string;
  url: string;
  title: string;
  favicon_url: string | null;
  loading: boolean;
  can_go_back: boolean;
  can_go_forward: boolean;
  /** ISO time of the agent's last action on this tab while within `BROWSER_AGENT_ACTIVE_WINDOW_MS`, else null. */
  agent_active_at: string | null;
  /** ISO time until which the person has control, or null. */
  user_control_until: string | null;
}

export interface BrowserSessionWire {
  state: BrowserSessionState;
  stage?: BrowserStartStage;
  reason?: BrowserUnavailableReason;
  tabs: BrowserTabWire[];
}

// ── Agent operations (worker → host) ────────────────────────────────────────

/** The only operations the agent can ask the host for. Anything else is refused. */
export const BROWSER_AGENT_OPS = [
  "tabs",
  "open",
  "snapshot",
  "click",
  "fill",
  "type",
  "select",
  "hover",
  "scroll",
  "press",
  "wait",
  "read",
  "back",
  "forward",
  "reload",
  "screenshot",
  "close",
] as const;
export type BrowserAgentOp = (typeof BROWSER_AGENT_OPS)[number];

export function isBrowserAgentOp(value: unknown): value is BrowserAgentOp {
  return typeof value === "string" && (BROWSER_AGENT_OPS as readonly string[]).includes(value);
}

/** Schemes the agent may open. `javascript:`, `data:`, `file:` and `chrome:` are refused. */
export const BROWSER_ALLOWED_URL_SCHEMES = ["http:", "https:"] as const;

export function isAgentOpenableUrl(raw: string): boolean {
  if (raw === "about:blank") return true;
  try {
    const url = new URL(raw);
    return (BROWSER_ALLOWED_URL_SCHEMES as readonly string[]).includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** Typed failures every party maps to the same meaning. */
export const BROWSER_ERROR_CODES = [
  "browser_unavailable",
  "browser_not_started",
  "browser_capacity",
  "browser_tab_not_found",
  "browser_stale_ref",
  "browser_user_in_control",
  "browser_timeout",
  "browser_navigation_failed",
  /** The page refused an action (element covered, disabled, hidden); the message says why. */
  "browser_action_failed",
  "browser_op_not_allowed",
  "browser_url_not_allowed",
  /** Awesomic keeps this address out of the browser (an Awesomic address or a host holding a project key). */
  "browser_address_blocked",
  "browser_unauthorized",
] as const;
export type BrowserErrorCode = (typeof BROWSER_ERROR_CODES)[number];

// ── Stream (viewer ⇄ worker ⇄ host WebSocket) ───────────────────────────────

/** Close codes on the stream socket. */
export const BROWSER_STREAM_CLOSE = {
  serverRestart: 4001,
  unauthorized: 4003,
  tabNotFound: 4004,
  capacity: 4008,
  hostGone: 4010,
} as const;

/** Frame budgets per viewer kind; each viewer is paced to its own budget. */
export const BROWSER_STREAM_BUDGETS = {
  desktop: { maxFps: 72, quality: 50 },
  phone: { maxFps: 72, quality: 50 },
  /** Viewport pixel cap, after device scale. */
  maxPixels: 2_400_000,
} as const;

export type BrowserViewerKind = keyof Pick<typeof BROWSER_STREAM_BUDGETS, "desktop" | "phone">;

/** Text messages a viewer sends up the stream. */
export type BrowserViewerMessage =
  | { type: "viewport"; width: number; height: number; dpr: number; kind: BrowserViewerKind }
  | { type: "visible"; value: boolean }
  | {
      type: "mouse";
      event: "down" | "up" | "move";
      x: number;
      y: number;
      button: "left" | "middle" | "right" | "none";
      clicks: number;
      modifiers: number;
    }
  | { type: "wheel"; x: number; y: number; dx: number; dy: number; modifiers: number }
  | { type: "key"; event: "down" | "up"; key: string; code: string; modifiers: number; text?: string }
  | { type: "text"; text: string }
  | { type: "ime"; text: string; selection_start: number; selection_end: number }
  | { type: "touch"; event: "start" | "move" | "end" | "cancel"; points: Array<{ x: number; y: number; id: number }> }
  | { type: "navigate"; url: string }
  | { type: "history"; action: "back" | "forward" | "reload" | "stop" }
  | { type: "dialog_answer"; accept: boolean; prompt_text?: string }
  /** The files the person picked for the page's file chooser; an empty list cancels it. */
  | { type: "file_chooser_answer"; files: Array<{ name: string; mime: string; data_base64: string }> }
  /** The person takes the tab from the agent (the "Take over" button); `give_back` returns it. */
  | { type: "take_over" }
  | { type: "give_back" }
  | { type: "slow"; behind_ms: number };

/** Text messages the host sends down the stream (frames are binary). */
export type BrowserHostMessage =
  | { type: "tab"; tab: BrowserTabWire }
  | { type: "navigated"; tab_id: string; url: string; title: string }
  | { type: "dialog"; kind: "alert" | "confirm" | "prompt" | "beforeunload"; message: string; default_prompt?: string }
  | { type: "download_blocked"; file_name: string }
  | { type: "file_chooser"; multiple: boolean }
  | { type: "degraded"; value: boolean }
  | { type: "crashed" }
  /** The tab tried to load an address Awesomic keeps out of the browser. */
  | { type: "blocked"; host: string }
  | { type: "closed" };

/** Total bytes a viewer may hand one file chooser (before base64). */
export const BROWSER_FILE_CHOOSER_MAX_BYTES = 10_000_000;

/** Largest viewer text message the relay and host accept: a full file chooser answer in base64, plus room for names. */
export const BROWSER_VIEWER_MESSAGE_MAX_BYTES = Math.ceil(BROWSER_FILE_CHOOSER_MAX_BYTES / 3) * 4 + 64 * 1024;

/** Modifier bits on mouse/key/wheel messages, matching CDP `Input.*` modifiers. */
export const BROWSER_MODIFIER = { alt: 1, ctrl: 2, meta: 4, shift: 8 } as const;

/** Binary frame: 16-byte header + JPEG bytes. */
export const BROWSER_FRAME_HEADER_BYTES = 16;

export interface BrowserFrameHeader {
  seq: number;
  width: number;
  height: number;
  /** Capture time, ms since epoch. */
  ts: number;
}

export function encodeBrowserFrame(header: BrowserFrameHeader, jpeg: Uint8Array): Uint8Array {
  const out = new Uint8Array(BROWSER_FRAME_HEADER_BYTES + jpeg.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, header.seq >>> 0);
  view.setUint16(4, header.width);
  view.setUint16(6, header.height);
  view.setFloat64(8, header.ts);
  out.set(jpeg, BROWSER_FRAME_HEADER_BYTES);
  return out;
}

export function decodeBrowserFrame(
  data: ArrayBuffer | Uint8Array,
): { header: BrowserFrameHeader; jpeg: Uint8Array } | null {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.byteLength <= BROWSER_FRAME_HEADER_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    header: { seq: view.getUint32(0), width: view.getUint16(4), height: view.getUint16(6), ts: view.getFloat64(8) },
    jpeg: bytes.subarray(BROWSER_FRAME_HEADER_BYTES),
  };
}

// ── Saved browser logins (Keychain) ─────────────────────────────────────────

export const BROWSER_LOGIN_SCOPES = ["user", "project"] as const;
export type BrowserLoginScope = (typeof BROWSER_LOGIN_SCOPES)[number];

export const BROWSER_LOGIN_IMPORT_LIMITS = {
  maxBodyBytes: 1_000_000,
  maxCookies: 3_000,
  maxValueBytes: 4_096,
} as const;
