/**
 * AgentV2Page's project-event subscription, extracted per the >2000 LOC
 * hot-page rule: comment events refetch the task's comments; a chats-changed
 * hint refetches the chat list; file-ready
 * events reconcile BOTH the project files and the cached folder tree
 * (the same sync pass can tombstone folder rows via an agent `rmdir`),
 * then surface the matching-chat readiness signal to the caller. When this
 * chat's turn has ended but its task-list row still reads as working, the
 * project's chats are read again.
 *
 */

import { useEffect } from "react";
import type { AgentSessionStatus } from "../api/agent-session";
import { isChatRunning } from "../components/project/sidebar-navigation-helpers";
import { reconcileProjectFileReadyHint } from "../lib/agent-v2-project-file-ready";
import { clearProjectPathCache } from "../lib/project-path-resolver";
import { SETTLED_RUN_STATUSES } from "../stores/chat-session-store";
import { useFoldersStore } from "../stores/folders-store";
import { recordProjectComputerEvent } from "../stores/project-computer-store";
import { type Task, useTaskStore } from "../stores/task-store";
import {
  PROJECT_CHATS_CHANGED_EVENT_TYPE,
  type ProjectEventEnvelope,
  type ProjectFileReadyEvent,
  useProjectEvents,
} from "./useProjectEvents";

export interface AgentV2ProjectEventsInput {
  projectId: string | null;
  taskId: string | null;
  sessionId: string | null;
  fetchComments: (taskId: string) => Promise<unknown>;
  catalogLoaded: boolean;
  reconcileProjectFiles: () => void;
  onProjectFileReady: (ready: ProjectFileReadyEvent) => void;
}

export function handleAgentV2ProjectEvent(input: AgentV2ProjectEventsInput, envelope: ProjectEventEnvelope): void {
  recordProjectComputerEvent(input.projectId, envelope);
  if (envelope.type === "project_file_ready" && input.projectId) clearProjectPathCache(input.projectId);
  if (envelope.type === "comment") {
    if (envelope.payload?.task_id !== input.taskId || !input.taskId) return;
    void input.fetchComments(input.taskId).catch(() => {
      /* transient — the next event or a reload reconciles */
    });
    return;
  }
  if (envelope.type === PROJECT_CHATS_CHANGED_EVENT_TYPE) {
    // An agent created, archived or posted into a chat of this project; that
    // project's chats catch up, not the whole list.
    if (!input.projectId) return;
    void useTaskStore
      .getState()
      .fetchProjectTasks(input.projectId)
      .catch(() => {
        /* transient — the next event or a focus refresh reconciles */
      });
    return;
  }

  const ready = reconcileProjectFileReadyHint({
    envelope,
    taskId: input.taskId,
    sessionId: input.sessionId,
    reconcileProjectFiles: input.reconcileProjectFiles,
    reconcileProjectFolders: () => {
      if (!input.projectId || !input.catalogLoaded) return;
      void useFoldersStore
        .getState()
        .fetchFolders(input.projectId)
        .catch(() => {
          /* transient — the next event or a reload reconciles */
        });
    },
  });
  if (ready) input.onProjectFileReady(ready);
}

export function useAgentV2ProjectEvents(input: AgentV2ProjectEventsInput): void {
  useProjectEvents(
    input.projectId,
    (envelope) => handleAgentV2ProjectEvent(input, envelope),
    Boolean(input.projectId && input.taskId),
  );
}

/**
 * Whether the chat's row in the task list still shows it working although its
 * live session has settled (`SETTLED_RUN_STATUSES`: finished, failed or
 * stopped). The tab and the Recents row then spin for a turn that is over.
 * While the session is still loading (`null`), working, compacting or waiting
 * on a question, the row is left as it is.
 */
export function chatRowOutlivedTurn(rowRunning: boolean, liveStatus: AgentSessionStatus | null): boolean {
  return rowRunning && liveStatus !== null && SETTLED_RUN_STATUSES.includes(liveStatus);
}

/**
 * Re-reads the project's chats so this chat's row shows its turn has ended.
 *
 * `fetchProjectTasks` joins a refresh that is already in flight. If that refresh
 * left before the turn ended (the chats-changed hint for a new chat's title
 * arrives mid-turn), it still reads the chat as working, so the row is read once
 * more after it.
 */
export async function refreshSettledChatRow(projectId: string, taskId: string): Promise<void> {
  await useTaskStore.getState().fetchProjectTasks(projectId);
  const row = useTaskStore.getState().tasks.find((task) => task.id === taskId);
  if (row && isTaskRowRunning(row)) await useTaskStore.getState().fetchProjectTasks(projectId);
}

function isTaskRowRunning(task: Pick<Task, "sessionStatus" | "status">): boolean {
  return isChatRunning({ sessionStatus: task.sessionStatus ?? null, status: task.status });
}

/**
 * Keeps the open chat's task-list row in step with its live session.
 *
 * The chat's tab and its Recents row show the working spinner from that row
 * (`isChatRunning`). In the browser nothing else reads it again when a turn
 * ends: the activity poll runs only in the desktop app, and the last
 * chats-changed hint can arrive while the turn is still running. This page's
 * session stream is the authority on whether the turn is over, and the worker
 * commits the settled session and task before it publishes that, so when the
 * two disagree the row is read again. That covers a turn ending on screen and a
 * hidden tab coming back after its turn ended out of sight.
 */
export function useSettledChatRowRefresh(
  projectId: string | null,
  taskId: string | null,
  liveStatus: AgentSessionStatus | null,
): void {
  const rowRunning = useTaskStore((state) => {
    const task = taskId ? state.tasks.find((item) => item.id === taskId) : undefined;
    return task ? isTaskRowRunning(task) : false;
  });
  useEffect(() => {
    if (!projectId || !taskId || !chatRowOutlivedTurn(rowRunning, liveStatus)) return;
    void refreshSettledChatRow(projectId, taskId).catch(() => {
      /* transient — the next chats-changed event or focus refresh reconciles */
    });
  }, [liveStatus, projectId, rowRunning, taskId]);
}
