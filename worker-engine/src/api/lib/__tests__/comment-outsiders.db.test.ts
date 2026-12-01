import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PgPool } from "@/db/pool.ts";
import type { TaskAccessSeed } from "@/projects/collaboration.ts";
import { getTestPool, isDbReachable } from "../../../__tests__/setup.ts";
import { type CommentAuthorship, findOutsiderCommentIds } from "../comment-outsiders.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("findOutsiderCommentIds", () => {
  let pool: PgPool;
  const team = randomUUID();
  const strangerTeam = randomUUID();
  const owner = randomUUID();
  const teammate = randomUUID();
  const collaborator = randomUUID();
  const stranger = randomUUID();
  const admin = randomUUID();
  const privateProject = randomUUID();

  beforeAll(async () => {
    pool = await getTestPool();
    for (const [id, slug] of [
      [team, "outsiders-team"],
      [strangerTeam, "outsiders-stranger"],
    ] as const) {
      await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, $2, $3)`, [id, slug, `${slug}-${id}`]);
    }
    for (const [id, home, role] of [
      [owner, team, "user"],
      [teammate, team, "user"],
      [collaborator, strangerTeam, "user"],
      [stranger, strangerTeam, "user"],
      [admin, strangerTeam, "admin"],
    ] as const) {
      await pool.query(
        `INSERT INTO users (id, email, password_hash, name, team_id, role) VALUES ($1, $2, 'x', 'n', $3, $4)`,
        [id, `${id}@test.local`, home, role],
      );
      await pool.query(`INSERT INTO memberships (team_id, user_id, role) VALUES ($1, $2, 'member')`, [home, id]);
    }
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by, status)
       VALUES ($1, $2, 'Private', $3, 'private', 'view', $4, 'active')`,
      [privateProject, team, `private-${privateProject}`, owner],
    );
    // A share is only granted to a member of the project's team, so the
    // collaborator also belongs to it while working from their own team.
    await pool.query(`INSERT INTO memberships (team_id, user_id, role) VALUES ($1, $2, 'member')`, [
      team,
      collaborator,
    ]);
    await pool.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'viewer')`, [
      privateProject,
      collaborator,
    ]);
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM memberships WHERE team_id = ANY($1::uuid[])`, [[team, strangerTeam]]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [privateProject]);
    await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [
      [owner, teammate, collaborator, stranger, admin],
    ]);
    await pool.query(`DELETE FROM teams WHERE id = ANY($1::uuid[])`, [[team, strangerTeam]]);
  });

  function by(id: string, author_id: string | null, guest_id: string | null = null): CommentAuthorship {
    return { id, author_id, guest_id };
  }

  test("in a private project, only guests and signed-in users without access are outside", async () => {
    const task: TaskAccessSeed = { id: null, createdBy: owner, teamId: team, projectId: privateProject };
    const outsiders = await findOutsiderCommentIds(pool, task, [
      by("legacy", null),
      by("owner", owner),
      by("collaborator", collaborator),
      by("admin", admin),
      by("uninvited-teammate", teammate),
      by("stranger", stranger),
      by("stranger-again", stranger),
      by("guest", null, "guest-1"),
    ]);
    expect([...outsiders].sort()).toEqual(["guest", "stranger", "stranger-again", "uninvited-teammate"]);
  });

  test("in the team inbox, every teammate is inside", async () => {
    const task: TaskAccessSeed = { id: null, createdBy: owner, teamId: team, projectId: null };
    const outsiders = await findOutsiderCommentIds(pool, task, [
      by("owner", owner),
      by("teammate", teammate),
      by("stranger", stranger),
    ]);
    expect([...outsiders]).toEqual(["stranger"]);
  });
});
