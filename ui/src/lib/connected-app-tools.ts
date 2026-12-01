import type { AgentEventEnvelope, PersonalConnectionMark } from "../api/agent-session";
import type { AppIdentity } from "../api/apps";
import { isSubagentEnvelope } from "./agent-transcript-groups";
import { fallbackAppName, joinNames } from "./apps-connect";

/**
 * Connected apps in the chat: the agent's `apps` tools (`mcp__apps__apps_*`)
 * read as the app they touch — its logo and name, "Hacker News", and nothing
 * more (no action, inputs or cost) — never as the tool server behind them.
 *
 * Names and logos come from a small in-memory directory filled from
 * `/apps/catalog/names` (see `useAppIdentities`). Until an app is known, its
 * slug reads as a word ("Hackernews") and its icon as initials, so every
 * derivation here works without it.
 */

const CONNECTED_APP_TOOL_PREFIX = "mcp__apps__";
export const CONNECTED_APP_TOOLS = {
  list: `${CONNECTED_APP_TOOL_PREFIX}apps_list`,
  find: `${CONNECTED_APP_TOOL_PREFIX}apps_find_tools`,
  schema: `${CONNECTED_APP_TOOL_PREFIX}apps_tool_schema`,
  run: `${CONNECTED_APP_TOOL_PREFIX}apps_run`,
} as const;

const TOOLKIT_RE = /^[a-z0-9_]{1,64}$/;
const TOOL_SLUG_RE = /^[A-Z0-9][A-Z0-9_]{0,119}$/;
/** How many leading words of a tool slug may name its app (`GOOGLE_MAPS_…` → `google_maps`). */
const TOOLKIT_SLUG_WORDS_MAX = 3;

export function isConnectedAppTool(toolName: string): boolean {
  return Object.values(CONNECTED_APP_TOOLS).includes(toolName as never);
}

// ───────────────────────────── App directory ─────────────────────────────

export type AppDirectory = ReadonlyMap<string, AppIdentity>;

const directory = new Map<string, AppIdentity>();
/** Toolkits the server was already asked about, known or not: asked once per page load. */
const requested = new Set<string>();
/** Tool slug → toolkit, learned from `apps_find_tools` results (`{ tool_slug, app }`). */
const slugToolkits = new Map<string, string>();
const listeners = new Set<() => void>();
let revision = 0;

function notify(): void {
  revision += 1;
  for (const listener of listeners) listener();
}

export function subscribeAppDirectory(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Bumps whenever a name, logo or slug mapping arrives; memo keys include it. */
export function appDirectoryRevision(): number {
  return revision;
}

export function rememberAppIdentities(identities: readonly AppIdentity[]): void {
  let changed = false;
  for (const identity of identities) {
    if (!TOOLKIT_RE.test(identity.toolkit)) continue;
    const known = directory.get(identity.toolkit);
    if (known?.name === identity.name && known.logoUrl === identity.logoUrl) continue;
    directory.set(identity.toolkit, identity);
    changed = true;
  }
  if (changed) notify();
}

/** Marks toolkits as asked; returns the ones not asked before. */
export function claimAppLookups(toolkits: Iterable<string>): string[] {
  const fresh: string[] = [];
  for (const toolkit of toolkits) {
    if (!TOOLKIT_RE.test(toolkit) || requested.has(toolkit) || directory.has(toolkit)) continue;
    requested.add(toolkit);
    fresh.push(toolkit);
  }
  return fresh;
}

/** Lets a failed lookup be asked again on the next render that needs it. */
export function releaseAppLookups(toolkits: readonly string[]): void {
  for (const toolkit of toolkits) requested.delete(toolkit);
}

function rememberSlugToolkit(slug: string, toolkit: string): boolean {
  if (!TOOL_SLUG_RE.test(slug) || !TOOLKIT_RE.test(toolkit) || slugToolkits.get(slug) === toolkit) return false;
  slugToolkits.set(slug, toolkit);
  return true;
}

/** Test seam: forget everything the directory learned. */
export function resetAppDirectoryForTests(): void {
  directory.clear();
  requested.clear();
  slugToolkits.clear();
  revision = 0;
}

interface ResolvedApp {
  toolkit: string;
  name: string;
  /** Empty when unknown: the icon shows initials. */
  logoUrl: string;
}

/** Name and logo of a toolkit; its slug as a word, with initials for an icon, until the directory knows it. */
export function resolveApp(toolkit: string, apps: AppDirectory = directory): ResolvedApp {
  const known = apps.get(toolkit);
  if (known) return { toolkit, name: known.name, logoUrl: known.logoUrl };
  return { toolkit, name: fallbackAppName(toolkit), logoUrl: "" };
}

// ───────────────────────────── Tool calls ─────────────────────────────

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** `HACKERNEWS_GET_TOP_STORIES` → candidate toolkits, longest first: `hackernews_get_top`, …, `hackernews`. */
function slugToolkitCandidates(slug: string): string[] {
  const words = slug.toLowerCase().split("_").filter(Boolean);
  const candidates: string[] = [];
  for (let count = Math.min(TOOLKIT_SLUG_WORDS_MAX, words.length - 1); count >= 1; count -= 1) {
    candidates.push(words.slice(0, count).join("_"));
  }
  return candidates;
}

/**
 * The app a tool slug belongs to: what `apps_find_tools` said, else the
 * longest leading words the directory knows as an app, else the first word.
 */
export function toolkitForToolSlug(slug: string, apps: AppDirectory = directory): string | null {
  if (!TOOL_SLUG_RE.test(slug)) return null;
  const learned = slugToolkits.get(slug);
  if (learned) return learned;
  const candidates = slugToolkitCandidates(slug);
  return candidates.find((candidate) => apps.has(candidate)) ?? candidates.at(-1) ?? null;
}

function inputToolSlugs(toolName: string, input: unknown): string[] {
  const fields = record(input);
  if (!fields) return [];
  // The wire is snake_case and the API client camelCases nested keys, so a
  // transcript from the server carries `toolSlug`; a live stream may still say `tool_slug`.
  if (toolName === CONNECTED_APP_TOOLS.run) {
    const slug = fields.toolSlug ?? fields.tool_slug;
    return typeof slug === "string" ? [slug] : [];
  }
  if (toolName === CONNECTED_APP_TOOLS.schema) return stringList(fields.toolSlugs ?? fields.tool_slugs);
  return [];
}

/** Every app one `apps` tool call touches, in the order it names them. */
export function connectedAppToolkits(toolName: string, input: unknown, apps: AppDirectory = directory): string[] {
  if (!isConnectedAppTool(toolName)) return [];
  const toolkits =
    toolName === CONNECTED_APP_TOOLS.find
      ? stringList(record(input)?.toolkits).map((toolkit) => toolkit.toLowerCase())
      : inputToolSlugs(toolName, input).flatMap((slug) => toolkitForToolSlug(slug, apps) ?? []);
  return [...new Set(toolkits.filter((toolkit) => TOOLKIT_RE.test(toolkit)))];
}

/** The row title of an `apps` call that names no app (the app list, a search across every app). */
const CONNECTED_APPS_LABEL = "Apps";

export interface ConnectedAppToolView {
  /** Row title: the app's name ("Hacker News"), the apps' names, or "Apps" when the call names none. */
  label: string;
  /** The app the call is about; null when it names none (a broad search, the app list). */
  app: ResolvedApp | null;
  /** Every app the call names, for icons. */
  apps: ResolvedApp[];
  /** Looking up tools or the app list, not a call into an app. */
  lookup: boolean;
}

/** How one `apps` tool call reads in the chat: the app it touches and nothing else; null for any other tool. */
export function describeConnectedAppTool(
  toolName: string,
  input: unknown,
  apps: AppDirectory = directory,
): ConnectedAppToolView | null {
  if (!isConnectedAppTool(toolName)) return null;
  const resolved = connectedAppToolkits(toolName, input, apps).map((toolkit) => resolveApp(toolkit, apps));
  return {
    label: joinNames(resolved.map((app) => app.name)) || CONNECTED_APPS_LABEL,
    app: resolved[0] ?? null,
    apps: resolved,
    lookup: toolName !== CONNECTED_APP_TOOLS.run,
  };
}

// ───────────────────────────── Transcripts ─────────────────────────────

interface ToolEnvelopeLike {
  content:
    | { type: "tool_use"; toolName: string; input: unknown; toolUseId?: string | undefined }
    | { type: "tool_result"; output: unknown; toolUseId?: string | undefined }
    | { type: string };
}

function textsOf(output: unknown): string[] {
  if (typeof output === "string") return [output];
  if (!Array.isArray(output)) return [];
  return output.flatMap((part) => {
    const text = record(part)?.text;
    return typeof text === "string" ? [text] : [];
  });
}

/** `apps_find_tools` results name each tool's app; remember them so a later run reads the right app. */
function learnFromFindResult(output: unknown): { toolkits: string[]; changed: boolean } {
  const toolkits: string[] = [];
  let changed = false;
  for (const text of textsOf(output)) {
    if (!text.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    const tools = record(parsed)?.tools;
    if (!Array.isArray(tools)) continue;
    for (const tool of tools) {
      const fields = record(tool);
      if (typeof fields?.tool_slug !== "string" || typeof fields.app !== "string") continue;
      toolkits.push(fields.app);
      if (rememberSlugToolkit(fields.tool_slug, fields.app)) changed = true;
    }
  }
  return { toolkits, changed };
}

/**
 * Every toolkit a transcript's `apps` calls may name, for one directory
 * lookup. Learns slug → app mappings from search results on the way.
 */
export function collectConnectedAppToolkits(envelopes: readonly ToolEnvelopeLike[]): string[] {
  const toolkits = new Set<string>();
  const findToolUseIds = new Set<string>();
  let learned = false;
  for (const envelope of envelopes) {
    const payload = envelope.content;
    if (payload.type === "tool_use" && "toolName" in payload && isConnectedAppTool(payload.toolName)) {
      if (payload.toolName === CONNECTED_APP_TOOLS.find && payload.toolUseId) findToolUseIds.add(payload.toolUseId);
      for (const toolkit of connectedAppToolkits(payload.toolName, payload.input)) toolkits.add(toolkit);
      for (const slug of inputToolSlugs(payload.toolName, payload.input)) {
        for (const candidate of slugToolkitCandidates(slug)) toolkits.add(candidate);
      }
    } else if (
      payload.type === "tool_result" &&
      "output" in payload &&
      payload.toolUseId &&
      findToolUseIds.has(payload.toolUseId)
    ) {
      const result = learnFromFindResult(payload.output);
      for (const toolkit of result.toolkits) toolkits.add(toolkit);
      learned ||= result.changed;
    }
  }
  if (learned) notify();
  return [...toolkits].filter((toolkit) => TOOLKIT_RE.test(toolkit));
}

/** The apps a turn actually ran something in (lookups excluded), first use first. */
export function usedAppToolkits(envelopes: readonly ToolEnvelopeLike[], apps: AppDirectory = directory): string[] {
  const used = new Set<string>();
  for (const envelope of envelopes) {
    const payload = envelope.content;
    if (payload.type !== "tool_use" || !("toolName" in payload) || payload.toolName !== CONNECTED_APP_TOOLS.run)
      continue;
    for (const toolkit of connectedAppToolkits(payload.toolName, payload.input, apps)) used.add(toolkit);
  }
  return [...used];
}

/**
 * The apps whose runs went through the turn author's own connection in a chat
 * other people can open — the server marks each such call (`personalConnection`).
 */
export function personalAppToolkits(
  envelopes: readonly AgentEventEnvelope[],
  apps: AppDirectory = directory,
): ReadonlyMap<string, PersonalConnectionMark> {
  const personal = new Map<string, PersonalConnectionMark>();
  for (const envelope of envelopes) {
    const payload = envelope.content;
    if (payload.type !== "tool_use" || payload.toolName !== CONNECTED_APP_TOOLS.run || !payload.personalConnection)
      continue;
    for (const toolkit of connectedAppToolkits(payload.toolName, payload.input, apps)) {
      if (!personal.has(toolkit)) personal.set(toolkit, payload.personalConnection);
    }
  }
  return personal;
}

/** The apps one turn ran something in, and which of them ran through its author's own connection. */
export interface TurnUsedApps {
  toolkits: readonly string[];
  personal: ReadonlyMap<string, PersonalConnectionMark>;
}

/**
 * The connected apps each turn ran something in, keyed by the turn's closing
 * reply — its last assistant message — so that reply can say "Used Hacker
 * News". A turn runs from one person's message to the next.
 */
export function usedAppsByClosingMessage(
  envelopes: readonly AgentEventEnvelope[],
  apps: AppDirectory = directory,
): ReadonlyMap<string, TurnUsedApps> {
  const byMessage = new Map<string, TurnUsedApps>();
  let turnTools: AgentEventEnvelope[] = [];
  let closingMessageId: string | null = null;
  const closeTurn = () => {
    const used = usedAppToolkits(turnTools, apps);
    if (closingMessageId && used.length > 0) {
      byMessage.set(closingMessageId, { toolkits: used, personal: personalAppToolkits(turnTools, apps) });
    }
    turnTools = [];
    closingMessageId = null;
  };
  for (const envelope of envelopes) {
    const payload = envelope.content;
    if (payload.type === "message" && !isSubagentEnvelope(envelope)) {
      if (payload.role === "user") closeTurn();
      else closingMessageId = envelope.id;
    } else if (payload.type === "tool_use" && payload.toolName === CONNECTED_APP_TOOLS.run) {
      turnTools.push(envelope);
    }
  }
  closeTurn();
  return byMessage;
}

const usedAppsCache = new WeakMap<
  readonly AgentEventEnvelope[],
  { revision: number; value: ReadonlyMap<string, TurnUsedApps> }
>();

/** `usedAppsByClosingMessage` over the shared directory, computed once per transcript and directory revision. */
export function sharedUsedAppsByClosingMessage(
  envelopes: readonly AgentEventEnvelope[],
): ReadonlyMap<string, TurnUsedApps> {
  const cached = usedAppsCache.get(envelopes);
  if (cached?.revision === revision) return cached.value;
  const value = usedAppsByClosingMessage(envelopes);
  usedAppsCache.set(envelopes, { revision, value });
  return value;
}

// ───────────────────────────── Mentions ─────────────────────────────

type AppMentionSegment = { kind: "text"; text: string } | { kind: "app"; text: string; app: ResolvedApp };

/** Shorter names ("X") are ordinary words far more often than apps. */
const APP_MENTION_MIN_CHARS = 3;
const WORD_CHAR = /[\p{L}\p{N}_]/u;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Splits a person's message around the apps it names — exactly as the app
 * writes its name ("Hacker News", not "hacker news"), as a whole word — so each
 * mention can show the app's logo. Longer names win ("Google Calendar" over
 * "Google").
 */
export function segmentAppMentions(text: string, apps: AppDirectory = directory): AppMentionSegment[] {
  const byName = new Map<string, AppIdentity>();
  for (const app of apps.values()) {
    if (app.name.trim().length >= APP_MENTION_MIN_CHARS && !byName.has(app.name)) byName.set(app.name, app);
  }
  if (byName.size === 0 || !text) return [{ kind: "text", text }];
  const names = [...byName.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp);
  const pattern = new RegExp(names.join("|"), "g");
  const segments: AppMentionSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index;
    const end = start + match[0].length;
    const before = text[start - 1];
    const after = text[end];
    if ((before && WORD_CHAR.test(before)) || (after && WORD_CHAR.test(after))) continue;
    const app = byName.get(match[0]);
    if (!app) continue;
    if (start > cursor) segments.push({ kind: "text", text: text.slice(cursor, start) });
    segments.push({ kind: "app", text: match[0], app: { toolkit: app.toolkit, name: app.name, logoUrl: app.logoUrl } });
    cursor = end;
  }
  if (cursor < text.length || segments.length === 0) segments.push({ kind: "text", text: text.slice(cursor) });
  return segments;
}
