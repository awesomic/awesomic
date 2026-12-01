import {
  DEFAULT_PROJECT_SORT,
  PROJECT_OWNER_SUGGESTION_LIMIT,
  type ProjectOwnerCandidate,
  type ProjectSearchFilters,
  type ProjectSort,
  type ProjectSummary,
} from "../domain/project.ts";
import { encodeProjectCursor, type ProjectCursor } from "../domain/project-cursor.ts";
import {
  countProjects,
  type ProjectQueryable,
  searchProjects,
  searchTeamProjectOwners,
} from "../infra/project-repository.ts";

export const PROJECT_SEARCH_PAGE_SIZE = 50;

/**
 * One page of projects matching the filters, last updated first unless `sort` says otherwise, with the
 * total for the filters (not for the page). `nextCursor` carries the last row's sort value and id for the
 * next page; it is opaque, and `cursor` is the previous page's.
 */
export async function searchProjectsPage(
  db: ProjectQueryable,
  filters: ProjectSearchFilters,
  cursor: ProjectCursor | null,
  sort: ProjectSort = DEFAULT_PROJECT_SORT,
): Promise<{ projects: ProjectSummary[]; total: number; nextCursor: string | null }> {
  const [page, total] = await Promise.all([
    searchProjects(db, filters, { after: cursor, limit: PROJECT_SEARCH_PAGE_SIZE, sort }),
    countProjects(db, filters),
  ]);
  const last = page.projects.at(-1);
  return {
    projects: page.projects,
    total,
    nextCursor:
      page.hasMore && last && page.lastValue !== null
        ? encodeProjectCursor({ sort: sort.key, value: page.lastValue, id: last.id })
        : null,
  };
}

/**
 * The owner suggestions for a team: its projects' creators (members or not) and its current
 * members, matching `text` by name or email, at most `PROJECT_OWNER_SUGGESTION_LIMIT`.
 */
export function suggestTeamProjectOwners(
  db: ProjectQueryable,
  teamId: string,
  text: string | null,
): Promise<ProjectOwnerCandidate[]> {
  return searchTeamProjectOwners(db, { teamId, text: text?.trim() || null, limit: PROJECT_OWNER_SUGGESTION_LIMIT });
}
