import { type AppDirectory, describeConnectedAppTool } from "./connected-app-tools";
import { redactToolPreviewSecrets } from "./tool-preview-sanitization";

export type ToolActivityCategory =
  | "read"
  | "search"
  | "fetch"
  | "glob"
  | "command"
  | "write"
  | "question"
  | "confirmation"
  | "asset"
  | "generic"
  | "unknown";

export interface NormalizedToolActivity {
  canonicalName: ToolActivityCategory;
  category: ToolActivityCategory;
  label: string;
  routine: boolean;
  known: boolean;
  /** Display name of the app the tool works in: an installed app (`mcp__tool_*`) or a connected one (`mcp__apps__*`). */
  appLabel?: string;
  /** A provider looking up an app's tools before calling one — attributed to the app, not a call. */
  appLookup?: true;
}

export interface NormalizeToolActivityOptions {
  isError?: boolean;
  /** Installed-app display names keyed by runtime server key (see `installedAppServerKey`). */
  appNames?: ReadonlyMap<string, string> | undefined;
  /** Tool input; read to find which app a provider's tool lookup or a connected-app call targets. */
  input?: unknown;
  /** Connected-app names and logos; the shared directory when omitted. */
  connectedApps?: AppDirectory;
}

/**
 * cursor-agent looks up an MCP server's tools before calling one. The worker's
 * Cursor event mapper persists it under its tool-kind key (`getMcpToolsToolCall`)
 * with the server key in its arguments, read here with the same field names the
 * mapper reads for `mcpToolCall`.
 */
const APP_TOOL_LOOKUP_NAMES = new Set(["getmcptoolstoolcall", "getmcptools"]);
const APP_TOOL_LOOKUP_SERVER_KEYS = ["serverIdentifier", "server_identifier", "server"] as const;

function appToolLookupLabel(
  toolName: string,
  input: unknown,
  appNames: ReadonlyMap<string, string> | undefined,
): string | null {
  if (!APP_TOOL_LOOKUP_NAMES.has(toolName.toLowerCase()) || !input || typeof input !== "object") return null;
  for (const key of APP_TOOL_LOOKUP_SERVER_KEYS) {
    const server = Object.hasOwn(input, key) ? (input as Record<string, unknown>)[key] : undefined;
    if (typeof server !== "string" || !/^tool_[a-z0-9_]+$/i.test(server)) continue;
    return appNames?.get(server) ?? titleCaseToolPart(server.slice("tool_".length));
  }
  return null;
}

const INSTALLED_APP_TOOL_PREFIX = "mcp__";
const INSTALLED_APP_TOOL_SEPARATOR = "__";

/**
 * Runtime MCP server key for an installed app slug. Mirrors the worker's
 * `mcpServerKeyForSlug` (worker-engine/src/agent/mcp-runtime-merge.ts), which
 * builds every `mcp__<serverKey>__<tool>` name the transcript carries.
 */
export function installedAppServerKey(slug: string): string {
  return `tool_${slug.replaceAll("-", "_")}`;
}

export const TOOL_ACTIVITY_LABEL_MAX_CHARS = 120;
const TOOL_ACTIVITY_ALIAS_LOOKUP_MAX_CHARS = 128;
const TOOL_ACTIVITY_LABEL_SCAN_MAX_CHARS = 512;
const TOOL_ACTIVITY_LABEL_TRUNCATION_MARKER = "… [truncated]";

const ALIASES = new Map<string, Omit<NormalizedToolActivity, "known">>();

function register(
  aliases: readonly string[],
  canonicalName: ToolActivityCategory,
  label: string,
  routine: boolean,
): void {
  for (const alias of aliases) {
    ALIASES.set(alias.toLowerCase(), { canonicalName, category: canonicalName, label, routine });
  }
}

register(["Read", "read", "read_file", "readToolCall"], "read", "Read file", true);
register(["mcp__quality__read_file"], "read", "Reviewing the draft", true);
register(["Grep", "grep", "grepToolCall"], "search", "Search project", true);
register(["WebSearch", "web_search", "searchToolCall"], "search", "Search web", true);
register(["Glob", "glob", "globToolCall"], "glob", "Scan files", true);
register(["WebFetch", "web_fetch", "fetchToolCall"], "fetch", "Read reference", true);
register(["browse_url", "mcp__browser__browse_url"], "fetch", "Browsing", true);
register(["screenshot_page", "mcp__browser__screenshot_page"], "fetch", "Reviewing the design", true);
register(
  ["Bash", "Shell", "bash", "shell", "command_execution", "exec_command", "run_command", "shellToolCall"],
  "command",
  "Run command",
  false,
);
register(
  [
    "Write",
    "Edit",
    "MultiEdit",
    "NotebookEdit",
    "write",
    "edit",
    "write_file",
    "edit_file",
    "writeToolCall",
    "editToolCall",
  ],
  "write",
  "Change file",
  false,
);
register(
  ["AskUserQuestion", "request_user_input", "ask_question", "questionToolCall"],
  "question",
  "Ask a question",
  false,
);
register(["confirm", "confirmation", "request_confirmation"], "confirmation", "Request confirmation", false);
register(["generate_image", "mcp__imagegen__generate_image"], "asset", "Creating an image", false);
register(["edit_image", "mcp__imagegen__edit_image"], "asset", "Refining an image", false);
register(["generate_video", "mcp__imagegen__generate_video"], "asset", "Creating a video", false);
register(["deploy_preview", "mcp__deploy__deploy_preview"], "asset", "Laying out the design", false);
register(["score_html", "mcp__quality__score_html"], "unknown", "Running quality checks", false);
register(["search_templates", "mcp__templates__search_templates"], "search", "Browsing templates", true);
register(["get_template", "mcp__templates__get_template"], "read", "Loading a template", true);
register(["list_templates", "mcp__templates__list_templates"], "read", "Browsing templates", true);
register(["mcp__project_files__list_available_projects"], "read", "Finding project assets", true);
register(["mcp__project_files__list_project_files"], "read", "Reviewing project files", true);
register(["mcp__project_files__copy_project_files"], "write", "Copying project files", false);
// The in-app browser (`browser_tabs`): the person's own tabs, driven by the agent.
register(["mcp__browser_tabs__list_tabs"], "read", "Checking your tabs", true);
register(["mcp__browser_tabs__open"], "fetch", "Opening a page", false);
register(["mcp__browser_tabs__snapshot", "mcp__browser_tabs__read"], "read", "Reading the page", true);
register(["mcp__browser_tabs__act"], "generic", "Clicking and typing", false);
register(["mcp__browser_tabs__wait"], "read", "Waiting for the page", true);
register(["mcp__browser_tabs__navigate"], "fetch", "Going to a page", false);
register(["mcp__browser_tabs__screenshot"], "read", "Looking at the page", true);
register(["mcp__browser_tabs__close_tab"], "generic", "Closing a tab", false);
register(["mcp__tool_ordinal__ordinal_get_workspace_context"], "read", "Reading Ordinal workspace", true);
register(["mcp__tool_ordinal__ordinal_get_analytics"], "read", "Reading Ordinal analytics", true);
register(["mcp__tool_ordinal__ordinal_search_content"], "search", "Searching Ordinal content", true);

function cleanLabelControls(value: string): string {
  let output = "";
  for (const character of value) {
    const code = character.charCodeAt(0);
    if ((code >= 0 && code <= 8) || code === 11 || code === 12 || (code >= 14 && code <= 31) || code === 127) {
      continue;
    }
    output += character;
  }
  return output;
}

function boundUnknownToolLabel(value: string, sourceTruncated: boolean): string {
  const base = value || "Unknown tool";
  if (!sourceTruncated && base.length <= TOOL_ACTIVITY_LABEL_MAX_CHARS) return base;
  const prefixChars = Math.max(0, TOOL_ACTIVITY_LABEL_MAX_CHARS - TOOL_ACTIVITY_LABEL_TRUNCATION_MARKER.length - 1);
  return `${base.slice(0, prefixChars).trimEnd()} ${TOOL_ACTIVITY_LABEL_TRUNCATION_MARKER}`;
}

function humanizeUnknownToolName(toolName: string): string {
  const sourceTruncated = toolName.length > TOOL_ACTIVITY_LABEL_SCAN_MAX_CHARS;
  const boundedSource = toolName.slice(0, TOOL_ACTIVITY_LABEL_SCAN_MAX_CHARS);
  const safeSource = redactToolPreviewSecrets(cleanLabelControls(boundedSource)).text;
  const normalized = safeSource
    .replace(/^mcp__/, "")
    .replace(/__+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[._-]+/g, " ")
    .replace(/\btool call\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  const humanized = normalized ? normalized[0]?.toUpperCase() + normalized.slice(1) : "Unknown tool";
  return boundUnknownToolLabel(humanized, sourceTruncated);
}

function titleCaseToolPart(value: string): string {
  return value
    .split("_")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}

/** `get_weather`, `getWeather`, and `get-weather` all read as "Get weather". */
function sentenceCaseToolName(value: string): string {
  const words = cleanLabelControls(value)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[\s._-]+/g, " ")
    .trim()
    .toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Tool";
}

/**
 * Split an installed-app tool name into its app and tool parts for display.
 * Server keys may themselves contain `__`, so the longest known key wins. The
 * worker's `parseInstalledConnectorToolName` instead refuses an ambiguous name
 * (returns null); a label has no authority to protect, so it picks the most
 * specific match. Without a known key, the first `__` after `tool_` ends the
 * server part.
 */
function parseInstalledAppToolName(
  toolName: string,
  appNames: ReadonlyMap<string, string> | undefined,
): { appLabel: string; toolPart: string } | null {
  let best: { serverKey: string; appLabel: string } | null = null;
  for (const [serverKey, appLabel] of appNames ?? []) {
    const prefix = `${INSTALLED_APP_TOOL_PREFIX}${serverKey}${INSTALLED_APP_TOOL_SEPARATOR}`;
    if (toolName.length <= prefix.length || !toolName.startsWith(prefix)) continue;
    if (!best || serverKey.length > best.serverKey.length) best = { serverKey, appLabel };
  }
  if (best) {
    const prefixLength = INSTALLED_APP_TOOL_PREFIX.length + best.serverKey.length + INSTALLED_APP_TOOL_SEPARATOR.length;
    return { appLabel: best.appLabel, toolPart: toolName.slice(prefixLength) };
  }
  const match = /^mcp__tool_([a-z0-9_]+?)__(.+)$/i.exec(toolName);
  if (!match) return null;
  return { appLabel: titleCaseToolPart(match[1] ?? ""), toolPart: match[2] ?? "" };
}

export function normalizeToolActivity(
  toolName: string,
  options: NormalizeToolActivityOptions = {},
): NormalizedToolActivity {
  const known =
    toolName.length <= TOOL_ACTIVITY_ALIAS_LOOKUP_MAX_CHARS ? ALIASES.get(toolName.toLowerCase()) : undefined;
  if (known) return { ...known, routine: known.routine && options.isError !== true, known: true };
  const connectedApp = describeConnectedAppTool(toolName, options.input, options.connectedApps);
  if (connectedApp) {
    return {
      canonicalName: "generic",
      category: "generic",
      label: connectedApp.label,
      routine: false,
      known: true,
      ...(connectedApp.app ? { appLabel: connectedApp.app.name } : {}),
      // Searching an app's tools names the app in the summary without counting as a use of it.
      ...(connectedApp.app && connectedApp.lookup ? { appLookup: true as const } : {}),
    };
  }
  const installedApp =
    toolName.length <= TOOL_ACTIVITY_ALIAS_LOOKUP_MAX_CHARS
      ? parseInstalledAppToolName(toolName, options.appNames)
      : null;
  const lookupApp =
    toolName.length <= TOOL_ACTIVITY_ALIAS_LOOKUP_MAX_CHARS
      ? appToolLookupLabel(toolName, options.input, options.appNames)
      : null;
  if (lookupApp) {
    return {
      canonicalName: "generic",
      category: "generic",
      label: `${lookupApp} · Looked up tools`,
      routine: false,
      known: true,
      appLabel: lookupApp,
      appLookup: true,
    };
  }
  if (installedApp) {
    return {
      canonicalName: "generic",
      category: "generic",
      label: `${installedApp.appLabel} · ${sentenceCaseToolName(installedApp.toolPart)}`,
      routine: false,
      known: true,
      appLabel: installedApp.appLabel,
    };
  }
  return {
    canonicalName: "unknown",
    category: "unknown",
    label: humanizeUnknownToolName(toolName),
    routine: false,
    known: false,
  };
}
