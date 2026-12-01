export interface ProjectPromptOption {
  id: string;
  name: string;
  kind: "standard" | "inbox";
  status: "active" | "archived";
  currentUserCanEdit: boolean;
}

export function resolveProjectPromptDefaultId({
  projects,
  favoriteProjectIds = [],
  lastProjectId,
  currentProjectId,
}: {
  projects: readonly ProjectPromptOption[];
  favoriteProjectIds?: readonly string[];
  lastProjectId: string | null;
  currentProjectId: string | null;
}): string | null {
  const editable = projects.filter((project) => project.status === "active" && project.currentUserCanEdit);
  if (editable.length === 0) return null;

  if (currentProjectId && editable.some((project) => project.id === currentProjectId)) return currentProjectId;
  for (const favoriteProjectId of favoriteProjectIds) {
    if (editable.some((project) => project.id === favoriteProjectId)) return favoriteProjectId;
  }
  if (lastProjectId && editable.some((project) => project.id === lastProjectId)) return lastProjectId;

  return editable.find((project) => project.kind === "inbox")?.id ?? editable[0]?.id ?? null;
}
