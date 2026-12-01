// Relative import (AGENTS.md § Conditional gotchas): bun test's `@/*` alias resolution is unreliable.
import { isUuid } from "./uuid";

/** Routes whose first segment after the prefix is a task id. */
const ACTIVE_TASK_ROUTE = /^\/(?:tasks|agent-v2|inbox)\/([^/]+)/;

/**
 * The active task id for the shell, or `null` when the URL does not name a real one.
 *
 * The path segment is untrusted — anything can be typed into the address bar — and the
 * shell hands this value to the sidebar, which forwards it to `sidebar-navigation` and
 * `conversation`. Observed in production on 2026-08-07 at `/tasks/not-a-uuid`: the task
 * view itself correctly rendered "Chat not found", but the malformed id reached those
 * two endpoints and returned 400 and 404, so the entire sidebar collapsed to "Couldn't
 * load your sidebar" and Projects stopped loading until the user navigated away.
 *
 * Parsing here — at the boundary that owns the URL — keeps one bad segment contained:
 * the shell behaves as if no task is selected, and the task view still shows its own
 * terminal state.
 */
export function resolveActiveTaskIdFromPath(pathname: string): string | null {
  const segment = pathname.match(ACTIVE_TASK_ROUTE)?.[1] ?? null;
  return isUuid(segment) ? segment : null;
}
