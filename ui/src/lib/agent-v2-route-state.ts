// Relative import (not @/) so bun test resolves it — an unresolved @/ in a
// statically-imported module silently cascades test drops (AGENTS.md § Conditional gotchas).
import { VIDEO_NODE_TYPES, type VideoNodeType } from "../api/video-studio";
import { isVideoStudioEnabled } from "./video-studio-availability";

export type AgentV2RouteMode =
  | "chat"
  | "canvas"
  | "chats"
  | "files"
  | "preview"
  | "app"
  | "server"
  | "settings"
  | "skills"
  | "video";

export type AgentV2RouteLayout = "split" | "full";

export interface AgentV2RouteState {
  mode: AgentV2RouteMode;
  /** `full` drops the chat column and the rail so the panel owns the view. */
  layout: AgentV2RouteLayout;
  filePath: string | null;
  /** Files view only: the open folder as a project path (`Brand/Logos`), so a link reopens it. */
  folderPath: string | null;
  videoProjectId: string | null;
  videoShotId: string | null;
  /** Type of the selected node (drives the agent's selection-context prompt). */
  videoNodeType: VideoNodeType | null;
  videoAssetId: string | null;
}

/**
 * A route write: the state's fields to change, plus the Settings view's sub-tab (`?tab=`), which
 * the Settings page owns and a link (the header's Publish) may preselect.
 */
export type AgentV2RouteWrite = Partial<AgentV2RouteState> & { settingsTab?: string | null };

export type AgentV2VideoRouteTarget = Pick<
  AgentV2RouteState,
  "videoProjectId" | "videoShotId" | "videoNodeType" | "videoAssetId"
>;

const ROUTE_MODES = new Set<AgentV2RouteMode>([
  "chat",
  "canvas",
  "chats",
  "files",
  "preview",
  "app",
  "server",
  "settings",
  "skills",
  "video",
]);
const LAYOUT_PARAM = "layout";
/**
 * Panels that can be a tab of their own, opened beside the chat as a pane.
 * Chats is the project's chat list, a page of its own rather than a view of
 * this chat, and Canvas folded into Files, so neither is ever full.
 */
const FULL_LAYOUT_MODES: ReadonlySet<AgentV2RouteMode> = new Set([
  "preview",
  "files",
  "skills",
  "app",
  "server",
  "video",
  "settings",
]);

export function isExpandablePanelMode(mode: AgentV2RouteMode): boolean {
  return FULL_LAYOUT_MODES.has(mode);
}
const FOLDER_PARAM = "folder";
const SETTINGS_TAB_PARAM = "tab";
const VIDEO_PROJECT_PARAM = "video";
const VIDEO_SHOT_PARAM = "shot";
const VIDEO_NODE_TYPE_PARAM = "node_type";
const VIDEO_ASSET_PARAM = "asset";
export const AGENT_V2_SESSION_PARAM = "session";

const VIDEO_NODE_TYPE_SET = new Set<string>(VIDEO_NODE_TYPES);

/** Normalize a node-type token, dropping anything outside the canonical set —
 * the API is the authoritative validator, but keeping garbage out of the route
 * (e.g. a hand-edited URL) avoids emitting a selection context the send would
 * reject. */
function normalizeVideoNodeType(value: string | null): VideoNodeType | null {
  const token = normalizeRouteToken(value);
  return token && VIDEO_NODE_TYPE_SET.has(token) ? (token as VideoNodeType) : null;
}

function parseMode(value: string | null): AgentV2RouteMode | null {
  if (!value) return null;
  // The video view is hidden with the standalone pages, so a hand-typed `?view=video` falls back to the chat.
  if (value === "video" && !isVideoStudioEnabled()) return null;
  return ROUTE_MODES.has(value as AgentV2RouteMode) ? (value as AgentV2RouteMode) : null;
}

function normalizeFilePath(value: string | null): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeRouteToken(value: string | null): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

export function readAgentV2RouteState(searchParams: URLSearchParams): AgentV2RouteState {
  const filePath = normalizeFilePath(searchParams.get("file"));
  const mode = parseMode(searchParams.get("view")) ?? (filePath ? "preview" : "chat");
  return {
    mode,
    layout: isExpandablePanelMode(mode) && searchParams.get(LAYOUT_PARAM) === "full" ? "full" : "split",
    filePath,
    folderPath: mode === "files" ? normalizeFilePath(searchParams.get(FOLDER_PARAM)) : null,
    videoProjectId: mode === "video" ? normalizeRouteToken(searchParams.get(VIDEO_PROJECT_PARAM)) : null,
    videoShotId: mode === "video" ? normalizeRouteToken(searchParams.get(VIDEO_SHOT_PARAM)) : null,
    videoNodeType: mode === "video" ? normalizeVideoNodeType(searchParams.get(VIDEO_NODE_TYPE_PARAM)) : null,
    videoAssetId: mode === "video" ? normalizeRouteToken(searchParams.get(VIDEO_ASSET_PARAM)) : null,
  };
}

export function videoRouteTargetFromState(state: AgentV2RouteState): AgentV2VideoRouteTarget | null {
  if (!state.videoProjectId) return null;
  return {
    videoProjectId: state.videoProjectId,
    videoShotId: state.videoShotId,
    videoNodeType: state.videoNodeType,
    videoAssetId: state.videoAssetId,
  };
}

export function buildAgentV2RouteSearchParams(current: URLSearchParams, next: AgentV2RouteWrite): URLSearchParams {
  const params = new URLSearchParams(current);
  const currentState = readAgentV2RouteState(current);
  const filePath = "filePath" in next ? normalizeFilePath(next.filePath ?? null) : currentState.filePath;
  const mode = next.mode ?? (filePath ? "preview" : currentState.mode);
  const resolvedMode = filePath ? "preview" : mode;
  const videoProjectId =
    "videoProjectId" in next ? normalizeRouteToken(next.videoProjectId ?? null) : currentState.videoProjectId;
  const videoShotId = "videoShotId" in next ? normalizeRouteToken(next.videoShotId ?? null) : currentState.videoShotId;
  const videoNodeType =
    "videoNodeType" in next ? normalizeVideoNodeType(next.videoNodeType ?? null) : currentState.videoNodeType;
  const videoAssetId =
    "videoAssetId" in next ? normalizeRouteToken(next.videoAssetId ?? null) : currentState.videoAssetId;
  const layout = next.layout ?? currentState.layout;
  const folderPath = "folderPath" in next ? normalizeFilePath(next.folderPath ?? null) : currentState.folderPath;

  if (isExpandablePanelMode(resolvedMode) && layout === "full") params.set(LAYOUT_PARAM, "full");
  else params.delete(LAYOUT_PARAM);

  // Only the Settings view has a sub-tab; it is kept while Settings stays open and dropped everywhere else,
  // so a chat's own address never carries it.
  if (resolvedMode !== "settings") params.delete(SETTINGS_TAB_PARAM);
  else if ("settingsTab" in next) {
    const tab = normalizeRouteToken(next.settingsTab ?? null);
    if (tab) params.set(SETTINGS_TAB_PARAM, tab);
    else params.delete(SETTINGS_TAB_PARAM);
  }

  if (resolvedMode === "chat") {
    params.delete("view");
  } else {
    params.set("view", resolvedMode);
  }

  if (filePath) {
    params.set("file", filePath);
  } else {
    params.delete("file");
  }

  if (resolvedMode === "files" && folderPath) params.set(FOLDER_PARAM, folderPath);
  else params.delete(FOLDER_PARAM);

  if (resolvedMode === "video") {
    if (videoProjectId) params.set(VIDEO_PROJECT_PARAM, videoProjectId);
    else params.delete(VIDEO_PROJECT_PARAM);
    if (videoShotId) params.set(VIDEO_SHOT_PARAM, videoShotId);
    else params.delete(VIDEO_SHOT_PARAM);
    if (videoNodeType) params.set(VIDEO_NODE_TYPE_PARAM, videoNodeType);
    else params.delete(VIDEO_NODE_TYPE_PARAM);
    if (videoAssetId) params.set(VIDEO_ASSET_PARAM, videoAssetId);
    else params.delete(VIDEO_ASSET_PARAM);
  } else {
    params.delete(VIDEO_PROJECT_PARAM);
    params.delete(VIDEO_SHOT_PARAM);
    params.delete(VIDEO_NODE_TYPE_PARAM);
    params.delete(VIDEO_ASSET_PARAM);
  }

  return params;
}
