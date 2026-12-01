import { useEffect, useMemo, useState } from "react";
import { listProjectTasks } from "../api/projects";
import { mergeProjectChats, orderPinnedFirst } from "../lib/project-chats";
import { serverTaskToTask } from "../lib/server-task-to-task";
import { useChatPinsStore } from "../stores/chat-pins-store";
import { type Task, useTaskStore } from "../stores/task-store";

/**
 * A project's chats, the ones the viewer starred first and each group newest
 * activity first: the task store's live list plus the project's own list, which
 * also carries chats filed under another team (a shared project's collaborators).
 * `settled` turns true once the project list answered or failed.
 */
export function useProjectChats(projectId: string | null): { tasks: Task[]; settled: boolean } {
  const storeTasks = useTaskStore((s) => s.tasks);
  const [state, setState] = useState<{ projectId: string; tasks: Task[]; requestedAt: number } | null>(null);

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    const requestedAt = Date.now();
    listProjectTasks(projectId).then(
      (tasks) => {
        if (!cancelled) setState({ projectId, tasks: tasks.map(serverTaskToTask), requestedAt });
      },
      () => {
        if (!cancelled) setState({ projectId, tasks: [], requestedAt });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const current = state && state.projectId === projectId ? state : null;
  const pinOverrides = useChatPinsStore((s) => s.overrides);
  const tasks = useMemo(() => {
    // The project list is the one answer about stars for this project; the
    // store copy of a chat wins for everything else but may not carry it.
    const projectPinned = new Map((current?.tasks ?? []).map((task) => [task.id, task.pinned]));
    const listRequestedAt = current?.requestedAt ?? Number.NEGATIVE_INFINITY;
    return orderPinnedFirst(mergeProjectChats(storeTasks, current?.tasks ?? [], projectId), (task) => {
      const listed = projectPinned.get(task.id);
      const override = pinOverrides[task.id];
      // A star toggled here wins until a list requested after it settled says
      // otherwise, so a change made on another device shows on the next load.
      if (override && (listed === undefined || override.settledAt > listRequestedAt)) return override.pinned;
      return listed ?? task.pinned ?? false;
    });
  }, [current, pinOverrides, projectId, storeTasks]);
  return { tasks, settled: current !== null };
}
