import { useCallback, useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { useProjectChats } from "@/hooks/use-project-chats";
import type { AgentV2RouteMode } from "@/lib/agent-v2-route-state";
import { rememberLastProject } from "@/lib/last-project";
import { useProjectStore } from "@/stores/project-store";
import { type Task, useTaskStore } from "@/stores/task-store";

/** Where a chats-panel gesture sends the user. The hook executes the decision;
 * the deciders below stay pure so the routing rules are testable on their own. */
export type ProjectChatsNavigation =
  | { kind: "none" }
  | { kind: "hide-split" }
  | { kind: "project-page"; path: string }
  | { kind: "open-panel" };

function projectPagePath(projectId: string): string {
  return `/projects/${encodeURIComponent(projectId)}`;
}

/**
 * Phones have no chats panel — the project page IS that surface there, with
 * its own mobile list and composer. Without this, a cold `?view=chats` deep
 * link (or a desktop → phone resize) pushes the desktop table onto 390px.
 * Callers pass `mobileViewport` rather than `isMobile`: the latter is
 * undefined on the first render, which is exactly the frame this has to catch.
 */
export function decideChatsModeRedirect(
  mobileViewport: boolean,
  mode: AgentV2RouteMode,
  projectId: string | null,
): ProjectChatsNavigation {
  if (!mobileViewport || mode !== "chats") return { kind: "none" };
  if (!projectId) return { kind: "hide-split" };
  return { kind: "project-page", path: projectPagePath(projectId) };
}

/**
 * The rail's Chats entry behaves like every other rail entry — it toggles the
 * split panel next to the chat you are reading. Phones have no split view, so
 * there it still opens the project page, which owns the new-chat composer.
 */
export function decideChatsToggle(
  mobileViewport: boolean,
  mode: AgentV2RouteMode,
  projectId: string | null,
): ProjectChatsNavigation {
  if (!projectId) return { kind: "none" };
  if (mobileViewport) return { kind: "project-page", path: projectPagePath(projectId) };
  if (mode === "chats") return { kind: "hide-split" };
  return { kind: "open-panel" };
}

export interface ProjectChatsPanelState {
  /** Spread onto `<ProjectChatsPanel>`: this project's chats (newest activity
   * first), the store's loading flag for the skeleton, and row navigation.
   * The page adds only `activeTaskId`. */
  panelProps: { tasks: Task[]; loading: boolean; onOpen: (taskId: string) => void };
  /** The rail / mobile-nav Chats entry: toggle the panel, or leave for the project page. */
  openProjectChats: () => void;
}

/**
 * The chat page's project-chats panel orchestration: the chat list it shows,
 * the Chats rail toggle, the phone redirect away from the desktop-only panel,
 * and row navigation. `AgentV2Page` only wires the results in.
 */
export function useProjectChatsPanel({
  projectId,
  mode,
  mobileViewport,
  hideSplit,
  changeMode,
}: {
  projectId: string | null;
  mode: AgentV2RouteMode;
  mobileViewport: boolean;
  hideSplit: () => Promise<void>;
  changeMode: (mode: AgentV2RouteMode) => Promise<void>;
}): ProjectChatsPanelState {
  const navigate = useNavigate();
  const projectChatsLoading = useTaskStore((s) => s.loading);
  const fetchProjectTasks = useTaskStore((s) => s.fetchProjectTasks);
  const setActiveProjectId = useProjectStore((s) => s.setActiveProjectId);
  // Only the desktop Chats panel shows this list, so opening a chat must not
  // read the project's whole chat list. Reopening the panel shows the last
  // answer while it revalidates.
  const { tasks: projectChats, settled: projectChatsSettled } = useProjectChats(
    !mobileViewport && mode === "chats" ? projectId : null,
  );

  useEffect(() => {
    // The legacy direct `/agent-v2/:taskId` route does not mount
    // AuthenticatedStudioShell, so entering its desktop chats panel must own
    // its own stale-while-revalidate read of this project's chats.
    if (mobileViewport || mode !== "chats" || !projectId) return;
    void fetchProjectTasks(projectId).catch(() => {
      /* transient — the cached rows stay; the next open retries */
    });
  }, [fetchProjectTasks, mobileViewport, mode, projectId]);

  useEffect(() => {
    const target = decideChatsModeRedirect(mobileViewport, mode, projectId);
    if (target.kind === "hide-split") void hideSplit();
    else if (target.kind === "project-page") navigate(target.path, { replace: true });
  }, [hideSplit, mobileViewport, mode, navigate, projectId]);

  const openProjectChats = useCallback(() => {
    if (!projectId) return;
    setActiveProjectId(projectId);
    rememberLastProject(projectId);
    const target = decideChatsToggle(mobileViewport, mode, projectId);
    if (target.kind === "project-page") {
      navigate(target.path, { viewTransition: true });
      return;
    }
    if (target.kind === "hide-split") {
      void hideSplit();
      return;
    }
    void changeMode("chats");
  }, [changeMode, hideSplit, mobileViewport, mode, navigate, projectId, setActiveProjectId]);

  const openProjectChat = useCallback(
    (nextTaskId: string) => navigate(`/tasks/${encodeURIComponent(nextTaskId)}`, { viewTransition: true }),
    [navigate],
  );

  return {
    panelProps: { tasks: projectChats, loading: projectChatsLoading || !projectChatsSettled, onOpen: openProjectChat },
    openProjectChats,
  };
}
