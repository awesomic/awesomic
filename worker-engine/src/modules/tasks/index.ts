/**
 * Tasks: the only import point of this module (see MODULE.md).
 */

export { archiveTask, previewArchiveTask, type TaskArchiveWrite } from "./application/archive-task.ts";
export { readTaskDetail, readTaskHealthFacts } from "./application/read-task-detail.ts";
export { previewRenameTask, renameTask } from "./application/rename-task.ts";
export { previewRestoreTask, restoreTask } from "./application/restore-task.ts";
export { searchTasksPage } from "./application/search-tasks.ts";
export { markTaskArchived, markTaskRestored } from "./application/task-lifecycle.ts";
export { readTaskMetrics, type TaskMetrics } from "./application/task-metrics.ts";
export { type ExpectedTaskState, normalizeTaskTitle, type TaskActionPreview } from "./domain/lifecycle.ts";
export {
  DEFAULT_TASK_SORT,
  isAggregateTaskSort,
  isNarrowedTaskSearch,
  isTaskKindFilter,
  isTaskLens,
  isTaskLifecycleFilter,
  isTaskSortDirection,
  isTaskSortKey,
  MAX_TASK_QUERY_LENGTH,
  parseTaskQuery,
  type TaskDetail,
  type TaskHealthFacts,
  type TaskRelative,
  type TaskSearchFilters,
  type TaskSort,
  type TaskSummary,
} from "./domain/task.ts";
export { decodeTaskCursor, type TaskCursor } from "./domain/task-cursor.ts";
export { readTaskFailureCount } from "./infra/task-repository.ts";
