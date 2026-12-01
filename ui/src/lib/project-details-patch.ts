import type { Project, UpdateProjectInput } from "@/api/projects";

type ProjectDetails = Pick<Project, "name" | "description" | "visibility" | "defaultAccess">;

/**
 * The project-settings save sends only the fields the person changed. Visibility
 * and default access are owner-only on the server, so resending them unchanged
 * made an editor's name or description save fail with "only project owners can
 * manage sharing".
 */
export function projectDetailsPatch(saved: ProjectDetails, form: ProjectDetails): UpdateProjectInput {
  const patch: UpdateProjectInput = {};
  if (form.name !== saved.name) patch.name = form.name;
  if (form.description !== saved.description) patch.description = form.description;
  if (form.visibility !== saved.visibility) patch.visibility = form.visibility;
  if (form.defaultAccess !== saved.defaultAccess) patch.defaultAccess = form.defaultAccess;
  return patch;
}
