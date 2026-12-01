/**
 * Projects: the only import point of this module (see MODULE.md).
 */

export { archiveProject, previewArchiveProject } from "./application/archive-project.ts";
export {
  createProject,
  createProjectForOwner,
  insertCloudRunnerProjectRuntimeTarget,
  previewCreateProject,
} from "./application/create-project.ts";
export {
  createProjectLifecycle,
  inProjectTransaction,
  type ProjectFreeSubdomains,
  type ProjectLifecycle,
  writeProjectUpdate,
} from "./application/project-lifecycle.ts";
export { type ProjectMetrics, readProjectMetrics } from "./application/project-metrics.ts";
export { readProjectDetail } from "./application/read-project-detail.ts";
export { previewRenameProject, renameProject } from "./application/rename-project.ts";
export { previewRestoreProject, restoreProject } from "./application/restore-project.ts";
export { searchProjectsPage, suggestTeamProjectOwners } from "./application/search-projects.ts";
export type { ExpectedProjectState, ProjectActionPreview } from "./domain/lifecycle.ts";
export {
  DEFAULT_PROJECT_SORT,
  isAggregateProjectSort,
  isNarrowedProjectSearch,
  isProjectLens,
  isProjectSortDirection,
  isProjectSortKey,
  isProjectStatusFilter,
  isUuid,
  MAX_PROJECT_QUERY_LENGTH,
  normalizeProjectName,
  PROJECT_COST_WINDOW_DAYS,
  PROJECT_FAILING_WINDOW_HOURS,
  PROJECT_HIGH_COST_USD,
  PROJECT_NO_ACTIVITY_DAYS,
  PROJECT_STATUSES,
  type ProjectDetail,
  type ProjectSearchFilters,
  type ProjectSort,
  type ProjectSummary,
  parseProjectQuery,
} from "./domain/project.ts";
export { decodeProjectCursor, type ProjectCursor } from "./domain/project-cursor.ts";
export { type ProjectRowPatch, readProjectLensFlags } from "./infra/project-repository.ts";
