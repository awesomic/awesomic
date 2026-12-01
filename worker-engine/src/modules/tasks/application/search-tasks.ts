import { DEFAULT_TASK_SORT, type TaskSearchFilters, type TaskSort, type TaskSummary } from "../domain/task.ts";
import { encodeTaskCursor, type TaskCursor } from "../domain/task-cursor.ts";
import { countTasks, searchTasks, type TaskQueryable } from "../infra/task-repository.ts";

export const TASK_SEARCH_PAGE_SIZE = 50;

/**
 * One page of tasks matching the filters, last touched first unless `sort` says otherwise, with the
 * total for the filters (not for the page). `nextCursor` carries the last row's sort value and id for the
 * next page; it is opaque, and `cursor` is the previous page's.
 */
export async function searchTasksPage(
  db: TaskQueryable,
  filters: TaskSearchFilters,
  cursor: TaskCursor | null,
  sort: TaskSort = DEFAULT_TASK_SORT,
): Promise<{ tasks: TaskSummary[]; total: number; nextCursor: string | null }> {
  const [page, total] = await Promise.all([
    searchTasks(db, filters, { after: cursor, limit: TASK_SEARCH_PAGE_SIZE, sort }),
    countTasks(db, filters),
  ]);
  const last = page.tasks.at(-1);
  return {
    tasks: page.tasks,
    total,
    nextCursor:
      page.hasMore && last && page.lastValue !== null
        ? encodeTaskCursor({ sort: sort.key, value: page.lastValue, id: last.id })
        : null,
  };
}
