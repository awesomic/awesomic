/**
 * Which loaded conversations the store may forget. A chat on screen, or held by
 * an open tab, is retained; the rest stay only while they are among the most
 * recently used, so going back to a chat from a moment ago is instant, but a
 * long session no longer keeps every chat it ever opened.
 */
export const RECENT_RELEASED_TASK_LIMIT = 6;

export interface TaskConversationRetention {
  /** Marks a task as just used. */
  touch: (taskId: string) => void;
  /** One more consumer holds the task; it is never evicted while held. */
  retain: (taskId: string) => void;
  /** One consumer let go; the task counts as just used. */
  release: (taskId: string) => void;
  /** Forgets a task the store dropped. Holds stay: their consumers release them later. */
  forget: (taskId: string) => void;
  /** Unheld tasks past the recent limit, least recently used first. */
  evictable: (loadedTaskIds: Iterable<string>) => string[];
  /** Forgets every recency mark; holds stay with their consumers. */
  clearRecency: () => void;
}

export function createTaskConversationRetention(limit = RECENT_RELEASED_TASK_LIMIT): TaskConversationRetention {
  const holds = new Map<string, number>();
  // Insertion order is recency: least recently used first.
  const recency = new Set<string>();

  const touch = (taskId: string) => {
    recency.delete(taskId);
    recency.add(taskId);
  };

  return {
    touch,
    retain(taskId) {
      holds.set(taskId, (holds.get(taskId) ?? 0) + 1);
      touch(taskId);
    },
    release(taskId) {
      const count = (holds.get(taskId) ?? 0) - 1;
      if (count > 0) holds.set(taskId, count);
      else holds.delete(taskId);
      touch(taskId);
    },
    forget(taskId) {
      recency.delete(taskId);
    },
    evictable(loadedTaskIds) {
      const loaded = new Set(loadedTaskIds);
      // A loaded task with no recency mark is older than every marked one.
      const ordered = [...[...loaded].filter((id) => !recency.has(id)), ...[...recency].filter((id) => loaded.has(id))];
      const unheld = ordered.filter((id) => !holds.has(id));
      return unheld.slice(0, Math.max(0, unheld.length - limit));
    },
    clearRecency() {
      recency.clear();
    },
  };
}
