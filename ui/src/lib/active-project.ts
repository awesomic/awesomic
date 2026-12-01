/**
 * Derive the "active project" for the current route.
 *
 * Shell components (rail, breadcrumb) render on routes that don't all own a
 * URL param — `/projects/:id` does, `/tasks/:taskId` doesn't. This helper
 * centralises the derivation so both shell consumers stay in sync:
 *
 *   1. `/projects/:id`        → URL param wins
 *   2. `/tasks/:taskId`, `/`  → activeTask.projectId (PR 2 threads this in;
 *                                 until then, the task store returns null
 *                                 and the rail shows no highlight on task
 *                                 routes)
 *   3. Neither                → null
 *
 * Orphan legacy tasks (`task.projectId === null`) fall through to `null` here
 * and the breadcrumb resolves them to the auto-Inbox project separately (the
 * Inbox is a system container hidden from the rail per ProjectsPage §4.1.2,
 * so a rail highlight on it would be misleading).
 */

import { useParams } from "react-router-dom";
import { useActiveTaskStore, useTaskStore } from "../stores/task-store";

export interface ActiveProjectInputs {
  /** `useParams<{ id?: string }>()` — set on `/projects/:id`, undefined elsewhere. */
  routeProjectId: string | undefined;
  /** `task.projectId` for the currently active task. Null for orphan (pre-052) tasks. */
  activeTaskProjectId: string | null;
}

/**
 * Extract a project id from the current pathname when it's a `/projects/:id`
 * route. Shared between the rail-active resolver and the PromptBar's "bind
 * new task to active project" flow so both agree on what "inside a project"
 * means — divergent matchers would cause PromptBar to create a task
 * unbound while the rail shows the project as active.
 */
export function projectIdFromPath(pathname: string): string | null {
  const match = pathname.match(/^\/projects\/([a-f0-9-]{36})(?:\/|$)/);
  return match ? (match[1] ?? null) : null;
}

/**
 * Pure resolution rule — exported for unit tests. The React hook below is
 * the production consumer.
 */
export function resolveActiveProjectId({ routeProjectId, activeTaskProjectId }: ActiveProjectInputs): string | null {
  if (routeProjectId) return routeProjectId;
  return activeTaskProjectId ?? null;
}

export function useActiveProjectId(): string | null {
  const params = useParams<{ id?: string }>();
  const activeTaskId = useActiveTaskStore((s) => s.activeTaskId);
  const task = useTaskStore((s) => s.tasks.find((t) => t.id === activeTaskId));

  return resolveActiveProjectId({
    routeProjectId: params.id,
    activeTaskProjectId: task?.projectId ?? null,
  });
}
