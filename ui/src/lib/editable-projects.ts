import type { Project } from "../api/projects";

/**
 * Projects a new chat can be started in: the team list's active, editable
 * projects, plus the project in view when it is shared from another team and
 * the viewer may edit it (the team list never carries it).
 */
export function editableProjects(teamProjects: readonly Project[], projectInView: Project | null): Project[] {
  const editable = teamProjects.filter((project) => project.status === "active" && project.currentUserCanEdit);
  if (
    !projectInView ||
    projectInView.status !== "active" ||
    !projectInView.currentUserCanEdit ||
    editable.some((project) => project.id === projectInView.id)
  ) {
    return editable;
  }
  return [...editable, projectInView];
}
