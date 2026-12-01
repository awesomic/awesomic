/**
 * Keeps an open project Files page live: when any chat's turn or a Files write
 * lands in the project, the worker publishes `project_file_ready` on the
 * project channel, and this page refetches its files and folder tree without
 * a reload or a focus change, so a teammate's work shows up as it lands.
 *
 * Events arrive in bursts (one per landed batch, from several chats), so the
 * refetch is debounced on the trailing edge: one refetch per quiet window.
 *
 * The event is only a hint; the authorized REST refetch stays the source of
 * truth, and the page's focus/visibility refresh stays as the fallback for a
 * dropped connection.
 */

import { useEffect, useRef } from "react";
import { useFoldersStore } from "../stores/folders-store";
import { recordProjectComputerEvent } from "../stores/project-computer-store";
import { useTaskStore } from "../stores/task-store";
import { PROJECT_CHATS_CHANGED_EVENT_TYPE, parseProjectFileReadyEvent, useProjectEvents } from "./useProjectEvents";

/** Trailing quiet window before a burst of file-ready events becomes one refetch. */
export const PROJECT_FILES_LIVE_REFRESH_DEBOUNCE_MS = 500;

export function useProjectFilesLiveRefresh(
  projectId: string | null | undefined,
  refreshFiles: () => Promise<void>,
): void {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshRef = useRef(refreshFiles);
  refreshRef.current = refreshFiles;

  // A project switch or unmount drops a refetch still waiting for its window.
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    },
    [projectId],
  );

  useProjectEvents(
    projectId,
    (envelope) => {
      recordProjectComputerEvent(projectId, envelope);
      // The project page lists this project's chats too; an agent may have just changed them.
      if (projectId && envelope.type === PROJECT_CHATS_CHANGED_EVENT_TYPE) {
        void useTaskStore
          .getState()
          .fetchProjectTasks(projectId)
          .catch(() => {
            /* transient — the next event or a focus refresh reconciles */
          });
        return;
      }
      // No chat is open on this page, so every chat's valid file-ready event counts.
      if (!projectId || !parseProjectFileReadyEvent(envelope)) return;
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        timer.current = null;
        void refreshRef.current();
        // The same refresh can tombstone folder rows, so the tree reconciles with the files.
        void useFoldersStore
          .getState()
          .fetchFolders(projectId)
          .catch(() => {
            /* transient — the next event or a focus refresh reconciles */
          });
      }, PROJECT_FILES_LIVE_REFRESH_DEBOUNCE_MS);
    },
    Boolean(projectId),
  );
}
