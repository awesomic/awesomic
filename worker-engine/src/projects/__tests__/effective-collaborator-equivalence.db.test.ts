/**
 * `effectiveCollaboratorSql` was rewritten for speed: it reads the person's own Human task projects
 * (once per statement when the caller passes the person as a parameter) instead of running the
 * Marketplace grant per collaborator row. This proves the rewrite changes no answer: the previous
 * definition, kept only here, and the live helper run over one seeded matrix of collaborator rows and
 * must agree on every row, in both the parameter form and the per-row column form.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomInt, randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import type { PgPool } from "@/db/pool.ts";
import { effectiveCollaboratorSql } from "@/projects/collaboration.ts";

/** The definition before the rewrite: a manual share, or the Marketplace grant run on the row. */
function previousEffectiveCollaboratorSql(alias: string): string {
  return `(${alias}.source = 'manual' OR EXISTS (
    SELECT 1
      FROM project_collaborators mpc
      JOIN marketplace_tasks mmt ON mmt.primary_talent_user_id = mpc.user_id
      JOIN tasks mht ON mht.id = mmt.task_id AND mht.project_id = mpc.project_id
     WHERE mpc.project_id = ${alias}.project_id
       AND mpc.user_id = ${alias}.user_id
       AND mpc.source = 'marketplace_assignment'
  ))`;
}

const DB_AVAILABLE = await isDbReachable();
const tag = randomUUID().slice(0, 8);
let pool: PgPool;

const people: Record<string, string> = {};
const projects: Record<string, string> = {};
const tasks: string[] = [];
const teams: string[] = [];
let connectionId = "";

/** The value under `key`; a seeding slip fails here, not as a confusing mismatch later. */
function at(map: Record<string, string>, key: string): string {
  const value = map[key];
  if (value === undefined) throw new Error(`nothing seeded as ${key}`);
  return value;
}

function nameOf(map: Record<string, string>, value: string): string {
  const name = Object.keys(map).find((key) => map[key] === value);
  if (name === undefined) throw new Error(`${value} was not seeded here`);
  return name;
}

async function id(sql: string, params: unknown[]): Promise<string> {
  const row = (await pool.query<{ id: string }>(sql, params)).rows[0];
  if (!row) throw new Error("the insert returned no row");
  return row.id;
}

async function team(name: string): Promise<string> {
  const teamId = await id("INSERT INTO teams (name, slug) VALUES ($1, $2) RETURNING id", [name, `${name}-${tag}`]);
  teams.push(teamId);
  return teamId;
}

async function person(name: string, teamId: string): Promise<void> {
  people[name] = await id(
    "INSERT INTO users (email, name, email_verified, team_id) VALUES ($1, $1, TRUE, $2) RETURNING id",
    [`${name}-${tag}@effective-collaborator.test`, teamId],
  );
  await pool.query("INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'member')", [
    people[name],
    teamId,
  ]);
}

/** A Human task (in `projectId`, or in none) whose Marketplace task's primary talent is `primary`. */
async function humanTask(teamId: string, by: string, projectId: string | null, primary: string): Promise<void> {
  const taskId = await id(
    `INSERT INTO tasks (title, status, team_id, created_by, project_id, source)
     VALUES ('Human task', 'running', $1, $2, $3, 'human') RETURNING id`,
    [teamId, by, projectId],
  );
  tasks.push(taskId);
  const marketplaceTaskId = randomInt(1_000_000_000, 2 ** 46);
  await pool.query(
    `INSERT INTO marketplace_tasks (task_id, marketplace_task_id, connection_id, hash, status_id, status_title,
                                    type_title, source_updated_at, primary_talent_user_id)
     VALUES ($1, $2, $3, $4, 1, 'In progress', 'Design', NOW(), $5)`,
    [taskId, marketplaceTaskId, connectionId, `ec-${tag}-${marketplaceTaskId}`, primary],
  );
}

async function share(projectId: string, userId: string, source: "manual" | "marketplace_assignment"): Promise<void> {
  await pool.query(
    "INSERT INTO project_collaborators (project_id, user_id, role, source) VALUES ($1, $2, 'editor', $3)",
    [projectId, userId, source],
  );
}

beforeAll(async () => {
  if (!DB_AVAILABLE) return;
  pool = await getTestPool();
  const client = await team("client");
  const talents = await team("talents");
  // owner: creates the client's work. shared: a manual share. talent: a live grant.
  // ended: a grant row whose assignment moved to another project. orphan: primary of a Human task
  // with no project. member / idle-member: the client's members holding a Marketplace row, one of
  // them the primary talent there.
  for (const name of ["owner", "member", "idle-member"]) await person(name, client);
  for (const name of ["shared", "talent", "ended", "orphan"]) await person(name, talents);
  connectionId = await id(
    "INSERT INTO marketplace_connections (team_id, marketplace_company_id, connected_by) VALUES ($1, $2, $3) RETURNING id",
    [client, randomInt(1_000_000_000, 2 ** 46), at(people, "owner")],
  );
  for (const name of ["main", "second", "third"]) {
    projects[name] = await id(
      "INSERT INTO projects (team_id, name, slug, created_by) VALUES ($1, $2, $3, $4) RETURNING id",
      [client, name, `${name}-${tag}`, at(people, "owner")],
    );
  }
  const owner = at(people, "owner");
  const main = at(projects, "main");
  const second = at(projects, "second");
  const third = at(projects, "third");
  await humanTask(client, owner, main, at(people, "talent"));
  await humanTask(client, owner, second, at(people, "ended"));
  await humanTask(client, owner, null, at(people, "orphan"));
  await humanTask(client, owner, main, at(people, "member"));

  await share(main, at(people, "shared"), "manual");
  await share(main, at(people, "talent"), "marketplace_assignment");
  await share(third, at(people, "talent"), "manual");
  await share(main, at(people, "ended"), "marketplace_assignment");
  await share(second, at(people, "ended"), "marketplace_assignment");
  await share(third, at(people, "ended"), "marketplace_assignment");
  await share(main, at(people, "orphan"), "marketplace_assignment");
  await share(main, at(people, "member"), "marketplace_assignment");
  await share(main, at(people, "idle-member"), "marketplace_assignment");
});

afterAll(async () => {
  if (!DB_AVAILABLE) return;
  await pool.query("DELETE FROM marketplace_tasks WHERE connection_id = $1", [connectionId]).catch(() => undefined);
  await pool.query("DELETE FROM tasks WHERE id = ANY($1::uuid[])", [tasks]).catch(() => undefined);
  await pool.query("DELETE FROM projects WHERE id = ANY($1::uuid[])", [Object.values(projects)]).catch(() => undefined);
  await pool.query("DELETE FROM marketplace_connections WHERE id = $1", [connectionId]).catch(() => undefined);
  await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [Object.values(people)]).catch(() => undefined);
  await pool.query("DELETE FROM teams WHERE id = ANY($1::uuid[])", [teams]).catch(() => undefined);
});

/** The rows that grant, as `person@project`, plus every row the old and the new definition disagree on. */
function verdicts(rows: { project_id: string; user_id: string; previous: boolean | null; current: boolean | null }[]) {
  const label = (row: { project_id: string; user_id: string }) =>
    `${nameOf(people, row.user_id)}@${nameOf(projects, row.project_id)}`;
  return {
    granted: rows
      .filter((row) => row.current === true)
      .map(label)
      .sort(),
    disagreements: rows.filter((row) => row.current !== row.previous).map(label),
  };
}

const EXPECTED_GRANTS = ["ended@second", "member@main", "shared@main", "talent@main", "talent@third"];

describe.skipIf(!DB_AVAILABLE)("the rewritten effective collaborator rule answers as before", () => {
  test("with the person as the row's own column, every collaborator row gets the same answer", async () => {
    const { rows } = await pool.query<{
      project_id: string;
      user_id: string;
      previous: boolean | null;
      current: boolean | null;
    }>(
      `SELECT pc.project_id, pc.user_id,
              ${previousEffectiveCollaboratorSql("pc")} AS previous,
              ${effectiveCollaboratorSql("pc")} AS current
         FROM project_collaborators pc
        WHERE pc.project_id = ANY($1::uuid[])`,
      [Object.values(projects)],
    );
    expect(rows).toHaveLength(9);
    expect(verdicts(rows)).toEqual({ granted: EXPECTED_GRANTS, disagreements: [] });
  });

  test("with the person passed as a parameter, every collaborator row gets the same answer", async () => {
    const rows: { project_id: string; user_id: string; previous: boolean | null; current: boolean | null }[] = [];
    for (const userId of Object.values(people)) {
      const result = await pool.query<{
        project_id: string;
        user_id: string;
        previous: boolean | null;
        current: boolean | null;
      }>(
        `SELECT pc.project_id, pc.user_id,
                ${previousEffectiveCollaboratorSql("pc")} AS previous,
                ${effectiveCollaboratorSql("pc", "$2::uuid")} AS current
           FROM project_collaborators pc
          WHERE pc.project_id = ANY($1::uuid[]) AND pc.user_id = $2::uuid`,
        [Object.values(projects), userId],
      );
      rows.push(...result.rows);
    }
    expect(rows).toHaveLength(9);
    expect(verdicts(rows)).toEqual({ granted: EXPECTED_GRANTS, disagreements: [] });
  });
});
