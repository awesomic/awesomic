import { isExplorePath } from "../lib/new-task-path";

export const NO_PROJECT_KEY = "none";

export const DRAFT_KEY = "draft";

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function projectKeyForPath(
  path: string,
  projectOfTask: (taskId: string) => string | null | undefined,
): string | undefined {
  const pathname = path.split("?")[0] ?? path;
  if (isExplorePath(pathname)) return DRAFT_KEY;
  const project = pathname.match(/^\/projects\/([^/]+)/)?.[1];
  if (project) return decodeSegment(project);
  const taskId = pathname.match(/^\/(?:tasks|agent-v2|inbox)\/([^/]+)$/)?.[1];
  if (!taskId) return NO_PROJECT_KEY;
  const projectId = projectOfTask(decodeSegment(taskId));
  if (projectId === undefined) return undefined;
  return projectId ?? NO_PROJECT_KEY;
}

export function projectFilterIsStale(filter: string | null, chipKeys: ReadonlyArray<string | undefined>): boolean {
  if (!filter || chipKeys.some((key) => key === undefined)) return false;
  return !chipKeys.includes(filter);
}

export function chipsShownUnderFilter({
  chipIds,
  keys,
  filter,
  activeChip,
}: {
  chipIds: readonly string[];
  keys: ReadonlyMap<string, string>;
  filter: string | null;
  activeChip: string | null;
}): Set<string> {
  if (!filter) return new Set(chipIds);
  return new Set(chipIds.filter((id) => keys.get(id) === filter || id === activeChip));
}
