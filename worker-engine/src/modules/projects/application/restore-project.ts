/**
 * Restore an archived project from Operations. The customer's PATCH `{ status: "active" }` makes
 * the same write through `writeProjectUpdate`.
 */

import {
  assertNotBlocked,
  assertPreviewStillCurrent,
  type ExpectedProjectState,
  type ProjectActionPreview,
  type ProjectActivityActor,
  projectActionBlockers,
} from "../domain/lifecycle.ts";
import {
  inProjectTransaction,
  lockLifecycleFacts,
  type ProjectLifecycle,
  readLifecycleFacts,
  recordLifecycleActivity,
  writeProjectUpdate,
} from "./project-lifecycle.ts";

export async function previewRestoreProject(
  lifecycle: ProjectLifecycle,
  projectId: string,
): Promise<ProjectActionPreview | null> {
  const project = await readLifecycleFacts(lifecycle.pool, projectId, { forUpdate: false });
  if (!project) return null;
  return {
    project,
    changes: [{ field: "status", from: project.status, to: "active" }],
    effects: [
      "Tasks, chats, collaborators, sites, custom domains and the Marketplace link come back as they were.",
      "Free subdomains the archive turned off are not turned back on.",
    ],
    blockers: projectActionBlockers(project, "restore"),
    expected: { name: project.name, status: project.status },
  };
}

export async function restoreProject(
  lifecycle: ProjectLifecycle,
  input: { projectId: string; expected: ExpectedProjectState; actor: ProjectActivityActor },
): Promise<void> {
  const { projectId } = input;
  await inProjectTransaction(lifecycle, { projectId, lockFreeSubdomains: false }, async (client) => {
    const locked = await lockLifecycleFacts(client, projectId);
    assertPreviewStillCurrent(locked, input.expected);
    assertNotBlocked(projectActionBlockers(locked, "restore"));
    await writeProjectUpdate(client, lifecycle, projectId, { status: "active" });
    await recordLifecycleActivity(client, projectId, input.actor, {
      action: "updated",
      summary: `Restored project ${locked.name}`,
      metadata: { status: "active" },
    });
  });
}
