export interface RailTaskLike {
  id: string;
  createdAt: string;
  lastActivityAt?: string | null;
  projectId?: string | null;
}

interface RailProjectLike {
  id: string;
}

export function sortRailTasksNewestFirst<T extends RailTaskLike>(tasks: readonly T[]): T[] {
  return [...tasks].sort((a, b) => {
    const aTime = Date.parse(a.lastActivityAt ?? a.createdAt);
    const bTime = Date.parse(b.lastActivityAt ?? b.createdAt);
    return bTime - aTime;
  });
}

export function getRecentRailTasks<T extends RailTaskLike>(tasks: readonly T[], limit: number): T[] {
  return sortRailTasksNewestFirst(tasks).slice(0, limit);
}

export function getProjectRailTasks<T extends RailTaskLike>(
  tasks: readonly T[],
  options: { inboxProjectId: string | null },
): Map<string, T[]> {
  const next = new Map<string, T[]>();

  for (const task of tasks) {
    const projectId = task.projectId ?? options.inboxProjectId;
    if (!projectId) continue;
    const projectTasks = next.get(projectId);
    if (projectTasks) {
      projectTasks.push(task);
    } else {
      next.set(projectId, [task]);
    }
  }

  return next;
}

export function getVisibleRailProjects<T extends RailProjectLike>(
  projects: readonly T[],
  options: {
    activeProjectId: string | null;
    expanded: boolean;
    isSearching: boolean;
    limit: number;
    pinnedProjectIds?: ReadonlySet<string>;
  },
): T[] {
  if (options.isSearching || options.expanded) return [...projects];
  if (options.limit <= 0) return [];

  const pinnedProjectIds = options.pinnedProjectIds ?? new Set<string>();
  const pinned = projects.filter((project) => pinnedProjectIds.has(project.id));
  const unpinned = projects.filter((project) => !pinnedProjectIds.has(project.id));
  const visible = [...pinned, ...unpinned.slice(0, Math.max(0, options.limit - pinned.length))];
  if (!options.activeProjectId || visible.some((project) => project.id === options.activeProjectId)) {
    return visible;
  }

  const activeProject = projects.find((project) => project.id === options.activeProjectId);
  if (!activeProject) return visible;

  if (visible.length < options.limit) {
    return [...visible, activeProject];
  }

  const replaceIndex = findLastUnpinnedIndex(visible, pinnedProjectIds);
  if (replaceIndex === -1) return [...visible, activeProject];

  return visible.map((project, index) => (index === replaceIndex ? activeProject : project));
}

function findLastUnpinnedIndex<T extends RailProjectLike>(
  projects: readonly T[],
  pinnedProjectIds: ReadonlySet<string>,
): number {
  for (let index = projects.length - 1; index >= 0; index -= 1) {
    if (!pinnedProjectIds.has(projects[index]?.id ?? "")) return index;
  }
  return -1;
}
