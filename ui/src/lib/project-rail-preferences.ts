import { STORAGE_KEYS } from "./storage-keys";

export interface ProjectRailPreferences {
  orderedProjectIds: string[];
  favoriteProjectIds: string[];
  expandedProjectIds: string[];
  collapsedProjectIds: string[];
  railCollapsed: boolean;
}

export const PROJECT_RAIL_PREFERENCES_CHANGED_EVENT = "somic:project-rail-preferences-changed";

export const EMPTY_PROJECT_RAIL_PREFERENCES: ProjectRailPreferences = {
  orderedProjectIds: [],
  favoriteProjectIds: [],
  expandedProjectIds: [],
  collapsedProjectIds: [],
  railCollapsed: false,
};

function uniqueStrings(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string" || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

export function parseProjectRailPreferences(raw: string | null): ProjectRailPreferences {
  if (!raw) return EMPTY_PROJECT_RAIL_PREFERENCES;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      orderedProjectIds: uniqueStrings(parsed.orderedProjectIds),
      favoriteProjectIds: uniqueStrings(parsed.favoriteProjectIds),
      expandedProjectIds: uniqueStrings(parsed.expandedProjectIds),
      collapsedProjectIds: uniqueStrings(parsed.collapsedProjectIds),
      railCollapsed: parsed.railCollapsed === true,
    };
  } catch {
    return EMPTY_PROJECT_RAIL_PREFERENCES;
  }
}

export function serializeProjectRailPreferences(preferences: ProjectRailPreferences): string {
  return JSON.stringify({
    orderedProjectIds: uniqueStrings(preferences.orderedProjectIds),
    favoriteProjectIds: uniqueStrings(preferences.favoriteProjectIds),
    expandedProjectIds: uniqueStrings(preferences.expandedProjectIds),
    collapsedProjectIds: uniqueStrings(preferences.collapsedProjectIds),
    railCollapsed: preferences.railCollapsed === true,
  });
}

export function readStoredProjectRailPreferences(): ProjectRailPreferences {
  try {
    return parseProjectRailPreferences(localStorage.getItem(STORAGE_KEYS.projectRailPreferences));
  } catch {
    return parseProjectRailPreferences(null);
  }
}

export function persistStoredProjectRailPreferences(preferences: ProjectRailPreferences): void {
  try {
    localStorage.setItem(STORAGE_KEYS.projectRailPreferences, serializeProjectRailPreferences(preferences));
    if (typeof window !== "undefined") {
      queueMicrotask(() => window.dispatchEvent(new Event(PROJECT_RAIL_PREFERENCES_CHANGED_EVENT)));
    }
  } catch {
    // Private browsing or storage quota failures should not block navigation.
  }
}

/**
 * Retire only the legacy local favorite payload after the server confirms it
 * is canonical. Expansion, collapse, order, and whole-rail intent stay local.
 */
export function retireLegacyProjectFavoriteIds(): ProjectRailPreferences {
  const current = readStoredProjectRailPreferences();
  if (current.favoriteProjectIds.length === 0) return current;
  const next = { ...current, favoriteProjectIds: [] };
  persistStoredProjectRailPreferences(next);
  return next;
}

export function parseArchivedChatIds(raw: string | null): string[] {
  if (!raw) return [];
  try {
    return uniqueStrings(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function serializeArchivedChatIds(ids: readonly string[]): string {
  return JSON.stringify(uniqueStrings(ids));
}

export function orderProjectsByPreference<T extends { id: string }>(
  projects: readonly T[],
  orderedProjectIds: readonly string[],
): T[] {
  const byId = new Map(projects.map((project) => [project.id, project]));
  const used = new Set<string>();
  const ordered: T[] = [];

  for (const id of orderedProjectIds) {
    const project = byId.get(id);
    if (!project || used.has(id)) continue;
    used.add(id);
    ordered.push(project);
  }

  for (const project of projects) {
    if (used.has(project.id)) continue;
    ordered.push(project);
  }

  return ordered;
}

export function orderProjectsByFavorites<T extends { id: string }>(
  projects: readonly T[],
  favoriteProjectIds: ReadonlySet<string>,
): T[] {
  if (favoriteProjectIds.size === 0) return [...projects];
  const favorites: T[] = [];
  const rest: T[] = [];
  for (const project of projects) {
    if (favoriteProjectIds.has(project.id)) favorites.push(project);
    else rest.push(project);
  }
  return [...favorites, ...rest];
}

export function moveProjectId(
  orderedProjectIds: readonly string[],
  draggedProjectId: string,
  targetProjectId: string,
): string[] | null {
  if (draggedProjectId === targetProjectId) return null;
  const from = orderedProjectIds.indexOf(draggedProjectId);
  const to = orderedProjectIds.indexOf(targetProjectId);
  if (from === -1 || to === -1) return null;

  const next = [...orderedProjectIds];
  const [moved] = next.splice(from, 1);
  if (!moved) return null;
  const targetIndex = next.indexOf(targetProjectId);
  next.splice(targetIndex, 0, moved);
  return next;
}
