/**
 * Archive a project: the customer's DELETE and Operations run this one use case. Archiving is the
 * product's only "delete"; nothing is removed (see `project-lifecycle.ts` for what it touches).
 */

import { ValidationError } from "@/shared/errors.ts";
import {
  assertNotBlocked,
  assertPreviewStillCurrent,
  type ExpectedProjectState,
  isProtectedProject,
  type ProjectActionPreview,
  type ProjectActivityActor,
  type ProjectLifecycleFacts,
  projectActionBlockers,
} from "../domain/lifecycle.ts";
import { countLiveFreeSubdomains } from "../infra/project-repository.ts";
import {
  inProjectTransaction,
  lockLifecycleFacts,
  type ProjectLifecycle,
  readLifecycleFacts,
  recordLifecycleActivity,
  writeProjectUpdate,
} from "./project-lifecycle.ts";

export async function previewArchiveProject(
  lifecycle: ProjectLifecycle,
  projectId: string,
): Promise<ProjectActionPreview | null> {
  const project = await readLifecycleFacts(lifecycle.pool, projectId, { forUpdate: false });
  if (!project) return null;
  const freeSubdomains = await countLiveFreeSubdomains(lifecycle.pool, projectId);
  return {
    project,
    changes: [{ field: "status", from: project.status, to: "archived" }],
    effects: [
      "Tasks, chats, collaborators, sites, custom domains and the Marketplace link stay as they are.",
      ...(freeSubdomains > 0
        ? [
            `${freeSubdomains} free subdomain${freeSubdomains === 1 ? "" : "s"} stop serving the site; restoring the project does not turn them back on.`,
          ]
        : []),
      "The project's shared workspace machine is shut down if no task is using it.",
    ],
    blockers: projectActionBlockers(project, "archive"),
    expected: { name: project.name, status: project.status },
  };
}

/**
 * Archives the project and returns its state before. With `expected` (a previewed Operations
 * action) the project must still match the preview and every blocker applies, a no-op included.
 * Without it (the customer's DELETE) only the product's own rule applies: the Inbox is refused,
 * and re-archiving an archived project stays allowed, as it always was.
 */
export async function archiveProject(
  lifecycle: ProjectLifecycle,
  input: { projectId: string; expected?: ExpectedProjectState; actor: ProjectActivityActor },
): Promise<ProjectLifecycleFacts> {
  const { projectId } = input;
  const before = await inProjectTransaction(lifecycle, { projectId, lockFreeSubdomains: true }, async (client) => {
    const project = await lockLifecycleFacts(client, projectId);
    if (input.expected) {
      assertPreviewStillCurrent(project, input.expected);
      assertNotBlocked(projectActionBlockers(project, "archive"));
    } else if (isProtectedProject(project)) {
      throw new ValidationError("the Inbox project cannot be deleted");
    }
    await writeProjectUpdate(client, lifecycle, projectId, { status: "archived" });
    await recordLifecycleActivity(client, projectId, input.actor, {
      action: "deleted",
      summary: `Archived project ${project.name}`,
      metadata: { status: "archived" },
    });
    return project;
  });
  if (before.status !== "archived") void lifecycle.retireProjectVm(projectId);
  return before;
}
