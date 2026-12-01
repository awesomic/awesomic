import type { HomeTask } from "@/api/home";

/**
 * The phone's "All" tab across a query change: a new search opens on it, clearing the search leaves
 * it (so the person is back on the column they were on), and typing within a search keeps whatever
 * tab they picked.
 */
export function allResultsTabAfterQuery(previous: string, next: string, current: boolean): boolean {
  if (next.trim() === "") return false;
  if (previous.trim() === "") return true;
  return current;
}

/** Search results in one list, the most recent activity first. */
export function newestFirst(tasks: readonly HomeTask[]): HomeTask[] {
  return [...tasks].sort((a, b) => new Date(b.lastActivityAt).getTime() - new Date(a.lastActivityAt).getTime());
}
