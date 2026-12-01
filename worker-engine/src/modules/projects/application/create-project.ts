/**
 * Create a project: the customer's POST /projects and Operations run this one use case. A new
 * project is workspace-native (its rollout row is seeded in the same transaction), gets the first
 * free slug of its name, and starts the team's activity feed with "Created project …".
 */

import type { PoolClient } from "pg";
import type { PgPool } from "@/db/pool.ts";
import { recordProjectActivity } from "@/projects/collaboration.ts";
import { PROJECT_RUNTIME_TARGET_CLOUD_RUNNER } from "@/projects/project-runtime-target.ts";
import { loadConfigSafe, provisionsCloudRunnerProjectRunners } from "@/shared/config.ts";
import { ConflictError } from "@/shared/errors.ts";
import { createNativeProjectWithWorkspaceRollout } from "@/workspace-rollout/workspace-project-rollout-state.ts";
import type { ProjectActivityActor, ProjectBlocker } from "../domain/lifecycle.ts";
import { normalizeProjectName, slugifyProjectName } from "../domain/project.ts";
import {
  findCreateFacts,
  insertProjectWithFreeSlug,
  lockMembership,
  type NewProjectRow,
} from "../infra/project-repository.ts";

export async function createProject(
  pool: PgPool,
  project: NewProjectRow,
  options: { actor: ProjectActivityActor; beforeInsert?: (client: PoolClient) => Promise<void> },
): Promise<string> {
  // A name with no slug is refused before a transaction opens.
  slugifyProjectName(project.name);
  const projectId = await createNativeProjectWithWorkspaceRollout(pool, async (client) => {
    await options.beforeInsert?.(client);
    const id = await insertProjectWithFreeSlug(client, project);
    await insertCloudRunnerProjectRuntimeTarget(client, id);
    // In the creating transaction: a project is never created without its "Created" entry.
    await recordProjectActivity(client, {
      projectId: id,
      actorUserId: options.actor.actorUserId,
      entityKind: "project",
      entityId: id,
      action: "created",
      summary: `Created project ${project.name}`,
      metadata: {
        visibility: project.visibility,
        default_access: project.defaultAccess,
        ...(options.actor.source ? { source: options.actor.source } : {}),
      },
    });
    return { projectId: id, value: id };
  });
  return projectId;
}

/** Seed only newly inserted projects; absence remains the compatibility marker for existing Vercel projects. */
export async function insertCloudRunnerProjectRuntimeTarget(
  client: Pick<PoolClient, "query">,
  projectId: string,
  config = loadConfigSafe(),
): Promise<boolean> {
  if (!provisionsCloudRunnerProjectRunners(config)) return false;
  await client.query(
    `INSERT INTO project_runtime_target (project_id, target) VALUES ($1, '${PROJECT_RUNTIME_TARGET_CLOUD_RUNNER}')`,
    [projectId],
  );
  return true;
}

interface CreateProjectPreview {
  team: { id: string; name: string | null };
  owner: { id: string; name: string | null; email: string | null };
  name: string;
  /** The slug the name asks for; a taken slug gets the next free suffix (`-2`, `-3`…). */
  slug: string;
  effects: string[];
  blockers: ProjectBlocker[];
}

const NOT_MEMBER = (teamName: string) =>
  `This person is not a member of ${teamName}. Add them to the team first, or choose a member as the owner.`;

export async function previewCreateProject(
  pool: PgPool,
  input: { teamId: string; ownerUserId: string; name: unknown },
): Promise<CreateProjectPreview> {
  const name = normalizeProjectName(input.name);
  const slug = slugifyProjectName(name);
  const facts = await findCreateFacts(pool, input.teamId, input.ownerUserId);
  const blockers: ProjectBlocker[] = [];
  if (facts.team_name === null) {
    blockers.push({ code: "team_not_found", message: "There is no team with this id. Pick an existing team." });
  }
  if (facts.owner_email === null) {
    blockers.push({ code: "owner_not_found", message: "There is no person with this id. Pick an existing member." });
  } else if (facts.team_name !== null && !facts.owner_is_member) {
    blockers.push({ code: "owner_not_member", message: NOT_MEMBER(facts.team_name) });
  }
  return {
    team: { id: input.teamId, name: facts.team_name },
    owner: { id: input.ownerUserId, name: facts.owner_name, email: facts.owner_email },
    name,
    slug,
    effects: [
      "The owner gets the project as its creator; the team sees it with edit access, like a project made in Studio.",
    ],
    blockers,
  };
}

/**
 * Creates a project in `teamId` owned by `ownerUserId`. The owner's membership is checked again
 * and held (`FOR SHARE`) inside the creating transaction, so a member removed after the preview
 * is refused and no project is left behind.
 */
export async function createProjectForOwner(
  pool: PgPool,
  input: { teamId: string; ownerUserId: string; name: unknown; actor: ProjectActivityActor },
): Promise<{ projectId: string; name: string }> {
  const name = normalizeProjectName(input.name);
  const projectId = await createProject(
    pool,
    {
      teamId: input.teamId,
      name,
      description: null,
      visibility: "team",
      defaultAccess: "edit",
      createdBy: input.ownerUserId,
    },
    {
      actor: input.actor,
      beforeInsert: async (client) => {
        if (!(await lockMembership(client, input.teamId, input.ownerUserId))) {
          throw new ConflictError(
            "The owner is not a member of this team (any more). Preview again and choose a member as the owner.",
          );
        }
      },
    },
  );
  return { projectId, name };
}
