/**
 * Rename a project from Operations. The customer's PATCH `{ name }` makes the same write through
 * `writeProjectUpdate`, with the same name rule (`normalizeProjectName`).
 */

import {
  assertNotBlocked,
  assertPreviewStillCurrent,
  type ExpectedProjectState,
  type ProjectActionPreview,
  type ProjectActivityActor,
  projectActionBlockers,
} from "../domain/lifecycle.ts";
import { normalizeProjectName } from "../domain/project.ts";
import {
  inProjectTransaction,
  lockLifecycleFacts,
  type ProjectLifecycle,
  readLifecycleFacts,
  recordLifecycleActivity,
  writeProjectUpdate,
} from "./project-lifecycle.ts";

export async function previewRenameProject(
  lifecycle: ProjectLifecycle,
  projectId: string,
  rawName: unknown,
): Promise<ProjectActionPreview | null> {
  const name = normalizeProjectName(rawName);
  const project = await readLifecycleFacts(lifecycle.pool, projectId, { forUpdate: false });
  if (!project) return null;
  return {
    project,
    changes: [{ field: "name", from: project.name, to: name }],
    effects: ["Only the name changes: the project's address, tasks, files and sites stay as they are."],
    blockers: projectActionBlockers(project, "rename", name),
    expected: { name: project.name, status: project.status },
  };
}

/** Renames the project; returns the stored name. */
export async function renameProject(
  lifecycle: ProjectLifecycle,
  input: { projectId: string; name: unknown; expected: ExpectedProjectState; actor: ProjectActivityActor },
): Promise<string> {
  const { projectId } = input;
  const name = normalizeProjectName(input.name);
  await inProjectTransaction(lifecycle, { projectId, lockFreeSubdomains: false }, async (client) => {
    const project = await lockLifecycleFacts(client, projectId);
    assertPreviewStillCurrent(project, input.expected);
    assertNotBlocked(projectActionBlockers(project, "rename", name));
    await writeProjectUpdate(client, lifecycle, projectId, { name });
    await recordLifecycleActivity(client, projectId, input.actor, {
      action: "renamed",
      summary: `Renamed project to ${name}`,
      metadata: { changed_fields: ["name"], from: { name: project.name }, to: { name } },
    });
  });
  return name;
}
