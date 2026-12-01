import type { Project } from "../api/projects";

/** The project slot of the chat breadcrumb, "Projects › <project> › Chat". */
export type ChatProjectCrumb =
  | { kind: "loading" }
  | { kind: "project"; id: string; name: string }
  /** The chat has a project the viewer can't read: deleted, no access, or the lookup failed. */
  | { kind: "unavailable" }
  /** The chat lives outside any project. */
  | { kind: "none" };

/**
 * "Not resolved yet" and "resolved to nothing" are different states: the placeholder stays up only
 * until the lookup for this project has settled, and a project that arrives later still wins.
 */
export function resolveChatProjectCrumb({
  taskMetadataResolved,
  projectId,
  project,
  lookupSettled,
}: {
  taskMetadataResolved: boolean;
  projectId: string | null;
  project: Pick<Project, "name" | "kind"> | null;
  /** The lookup for this project id has finished, success or failure. */
  lookupSettled: boolean;
}): ChatProjectCrumb {
  if (!taskMetadataResolved) return { kind: "loading" };
  if (projectId === null) return { kind: "none" };
  if (project)
    return { kind: "project", id: projectId, name: project.kind === "inbox" ? "Default project" : project.name };
  if (lookupSettled) return { kind: "unavailable" };
  return { kind: "loading" };
}
