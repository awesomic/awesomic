import { BookOpen, Clapperboard, Eye, FolderClosed, type LucideIcon, Server, Settings, UserRound } from "lucide-react";
import type { AgentV2RouteMode } from "@/lib/agent-v2-route-state";

export type AgentViewPanelMode = Exclude<AgentV2RouteMode, "chat" | "canvas">;

export interface AgentViewPanelItem {
  mode: AgentViewPanelMode;
  label: string;
  icon: LucideIcon;
}

export interface AgentViewPanelVisibility {
  showApp: boolean;
  /** The project's own server: only a chat inside a project that has one may open it. */
  showServer: boolean;
  showVideo: boolean;
  showSettings: boolean;
}

export type HumanTaskPanelMode = "talent" | "files";
export type HumanTaskPanelItem = Omit<AgentViewPanelItem, "mode"> & { mode: HumanTaskPanelMode };

const HUMAN_TASK_PANEL_ITEMS: readonly HumanTaskPanelItem[] = [
  { mode: "talent", label: "Talent", icon: UserRound },
  { mode: "files", label: "Files", icon: FolderClosed },
];

/** The only panels available in a Talent task, shared by its desktop rail and phone row. */
export function resolveHumanTaskViewPanelItems(): HumanTaskPanelItem[] {
  return [...HUMAN_TASK_PANEL_ITEMS];
}

const PANEL_ITEMS: readonly AgentViewPanelItem[] = [
  { mode: "files", label: "Files", icon: FolderClosed },
  { mode: "preview", label: "Preview", icon: Eye },
  { mode: "app", label: "App", icon: Server },
  { mode: "server", label: "Server", icon: Server },
  { mode: "video", label: "Video Studio", icon: Clapperboard },
  { mode: "settings", label: "Settings", icon: Settings },
  { mode: "skills", label: "Skills", icon: BookOpen },
];

/** The panel launchers the desktop rail and the mobile row share, in rail order. */
export function resolveAgentViewPanelItems({
  showApp,
  showServer,
  showVideo,
  showSettings,
}: AgentViewPanelVisibility): AgentViewPanelItem[] {
  return PANEL_ITEMS.filter((item) => {
    if (item.mode === "app") return showApp;
    if (item.mode === "server") return showServer;
    if (item.mode === "video") return showVideo;
    if (item.mode === "settings") return showSettings;
    return true;
  });
}

const PANEL_TITLES: Partial<Record<AgentV2RouteMode, string>> = {
  chats: "Chats",
  files: "Files",
  app: "App",
  server: "Server",
  settings: "Settings",
  skills: "Skills",
  video: "Agent Canvas",
};

/** Desktop title of the right split panel; any unmapped mode shows the preview. */
export function agentPanelTitle(mode: AgentV2RouteMode): string {
  return PANEL_TITLES[mode] ?? "Preview";
}
