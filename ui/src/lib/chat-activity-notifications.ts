import { displayPaths } from "./display-paths";
export interface ChatActivityTask {
  id: string;
  title: string | null;
  brief: string;
  createdAt: string;
  lastActivityAt?: string | null;
  notificationFollowing?: boolean;
}

export type ChatActivitySnapshot = Readonly<Record<string, string>>;

export interface ChatActivityNotification {
  taskId: string;
  title: string;
  activityAt: string;
}

interface ChatActivityReconciliation {
  snapshot: ChatActivitySnapshot;
  notifications: ChatActivityNotification[];
}

function validActivityAt(task: ChatActivityTask): string | null {
  const candidates = [task.lastActivityAt, task.createdAt];
  for (const candidate of candidates) {
    if (candidate && Number.isFinite(Date.parse(candidate))) return candidate;
  }
  return null;
}

function taskLabel(task: ChatActivityTask): string {
  return displayPaths(task.title?.trim() || task.brief.trim() || "Chat update");
}

/**
 * Reconcile the latest task-list projection with the last observed activity.
 * A null snapshot is initial hydration and never emits. Unknown tasks are also
 * baselined silently, so reloads and newly loaded pages cannot produce stale
 * notifications. Known tasks emit once when their activity moves forward.
 */
export function reconcileChatActivityNotifications(
  previous: ChatActivitySnapshot | null,
  tasks: ReadonlyArray<ChatActivityTask>,
  activeTaskId: string | null,
): ChatActivityReconciliation {
  const snapshot: Record<string, string> = {};
  const notifications: ChatActivityNotification[] = [];

  for (const task of tasks) {
    const current = validActivityAt(task);
    if (!current) continue;

    const previousActivity = previous?.[task.id];
    const previousMs = previousActivity ? Date.parse(previousActivity) : Number.NaN;
    const currentMs = Date.parse(current);
    const advanced = Number.isFinite(previousMs) && currentMs > previousMs;

    snapshot[task.id] = Number.isFinite(previousMs) && previousMs > currentMs ? (previousActivity as string) : current;

    if (previous !== null && advanced && task.id !== activeTaskId && task.notificationFollowing === true) {
      notifications.push({ taskId: task.id, title: taskLabel(task), activityAt: current });
    }
  }

  notifications.sort((a, b) => Date.parse(a.activityAt) - Date.parse(b.activityAt));
  return { snapshot, notifications };
}
