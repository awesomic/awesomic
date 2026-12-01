/**
 * skill-bindings — runtime resolution integration tests (real Postgres).
 *
 * These lock the exact host-side path that every runtime (host, Vercel
 * Sandbox, DigitalOcean droplet) consumes: `resolveTaskRuntimeSkillState`
 * runs on the worker host, and its `skills[]` output becomes the
 * `configWithSkills` handed to the runtime (agent-worker.ts). So proving a
 * skill "installed to this chat" (a task-scope binding) actually surfaces in
 * that list — against a real DB, exercising the real WHERE clause — is what
 * gives us pre-deploy confidence without spinning up a VM.
 *
 * Each case runs inside a BEGIN…ROLLBACK transaction (withTx), so nothing is
 * persisted and the dev DB is left untouched.
 */

import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgClient } from "../../__tests__/setup.ts";
import { updateManualSkill } from "../../skills/manual-skills.ts";
import { createSkillHandlers } from "../capabilities/skill-tool.ts";
import { bindPromptSkillSnapshots } from "../prompt-skill-bindings.ts";
import {
  materializeAvailableRuntimeManualSkills,
  materializeRuntimeManualSkills,
} from "../runtime-manual-skill-materialization.ts";
import type { AgentSession } from "../session.ts";
import { resolveTaskRuntimeSkillState } from "../skill-bindings.ts";
import { writeWorkspaceSkillFiles } from "../workspace.ts";

const DB_AVAILABLE = await isDbReachable();

const BASE_SKILLS = ["artifact-planning", "workspace-safety"];

interface Seed {
  teamId: string;
  userId: string;
  taskId: string;
}

async function seedTeamUserTask(client: PgClient): Promise<Seed> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'skill-rt', $2)`, [teamId, `skill-rt-${teamId}`]);
  await client.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'rt', $3)`, [
    userId,
    `skill-rt-${userId}@test.local`,
    teamId,
  ]);
  await client.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'skill runtime test', $2, $3)`, [
    taskId,
    teamId,
    userId,
  ]);
  return { teamId, userId, taskId };
}

/**
 * Upsert an active system skill by handbook slug so the test is portable
 * whether or not the seed already contains it. Rolled back with the tx.
 */
async function ensureSystemSkill(client: PgClient, slug: string): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO skills (slug, name, description, category, source_kind, status)
     VALUES ($1, $1, 'runtime test skill', 'writing', 'system', 'active')
     ON CONFLICT (slug) DO UPDATE SET status = 'active', source_kind = 'system'
     RETURNING id::text`,
    [slug],
  );
  const skillId = rows[0]?.id;
  if (!skillId) throw new Error("failed to upsert system skill");
  return skillId;
}

async function insertManualSkill(
  client: PgClient,
  teamId: string,
  userId: string,
  slug: string,
  visibility: "private" | "team" | "public" = "private",
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO skills (slug, name, description, category, source_kind, status, owner_team_id, created_by, visibility)
     VALUES ($1, $1, 'runtime test manual skill', 'writing', 'manual', 'active', $2, $3, $4)
     RETURNING id::text`,
    [slug, teamId, userId, visibility],
  );
  const skillId = rows[0]?.id;
  if (!skillId) throw new Error("failed to insert manual skill");
  return skillId;
}

async function bindTask(
  client: PgClient,
  input: { teamId: string; taskId: string; skillId: string; userId: string; enabled?: boolean },
): Promise<void> {
  await client.query(
    `INSERT INTO skill_bindings (skill_id, team_id, scope_type, scope_id, enabled, created_by)
     VALUES ($1, $2, 'task', $3, $4, $5)`,
    [input.skillId, input.teamId, input.taskId, input.enabled ?? true, input.userId],
  );
}

async function withTx<T>(fn: (client: PgClient) => Promise<T>): Promise<T> {
  const pool = await getTestPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    return await fn(client);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}

const AVAILABLE_SETTINGS = { mode: "available", slash_enabled: true } as const;

async function insertSkillVersion(
  client: PgClient,
  input: { skillId: string; userId: string; label: string; content: string },
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO skill_versions (
       skill_id, version_label, content_digest, manifest, file_count, size_bytes, validation_status, risk_level, created_by
     ) VALUES ($1, $2, $3, $4::jsonb, 1, $5, 'pending', 'low', $6)
     RETURNING id::text`,
    [
      input.skillId,
      input.label,
      `digest-${input.label}-${randomUUID()}`,
      JSON.stringify({
        entrypoint: "SKILL.md",
        files: [{ path: "SKILL.md", size_bytes: Buffer.byteLength(input.content), content: input.content }],
      }),
      Buffer.byteLength(input.content),
      input.userId,
    ],
  );
  const versionId = rows[0]?.id;
  if (!versionId) throw new Error("failed to insert skill_versions row");
  return versionId;
}

async function bindAvailable(
  client: PgClient,
  input: {
    teamId: string;
    skillId: string;
    userId: string;
    scopeType: "team" | "project";
    scopeId: string | null;
    versionId?: string | null;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO skill_bindings (skill_id, version_id, team_id, scope_type, scope_id, enabled, created_by, settings)
     VALUES ($1, $2, $3, $4, $5, TRUE, $6, $7::jsonb)`,
    [
      input.skillId,
      input.versionId ?? null,
      input.teamId,
      input.scopeType,
      input.scopeId,
      input.userId,
      JSON.stringify(AVAILABLE_SETTINGS),
    ],
  );
}

async function seedTwoProjectChats(
  client: PgClient,
): Promise<Seed & { projectAId: string; projectBId: string; taskBId: string }> {
  const seed = await seedTeamUserTask(client);
  const projectAId = randomUUID();
  const projectBId = randomUUID();
  const taskBId = randomUUID();
  await client.query(
    `INSERT INTO projects (id, team_id, name, slug, created_by) VALUES ($1, $2, 'proj-a', $3, $4), ($5, $2, 'proj-b', $6, $4)`,
    [projectAId, seed.teamId, `proj-a-${projectAId}`, seed.userId, projectBId, `proj-b-${projectBId}`],
  );
  await client.query(`UPDATE tasks SET project_id = $1 WHERE id = $2`, [projectAId, seed.taskId]);
  await client.query(
    `INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'other project chat', $2, $3, $4)`,
    [taskBId, seed.teamId, seed.userId, projectBId],
  );
  return { ...seed, projectAId, projectBId, taskBId };
}

function asTxPool(client: PgClient) {
  const query = (sql: string, params?: unknown[]) => {
    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return Promise.resolve({ rows: [] });
    return client.query(sql, params);
  };
  return {
    query,
    connect: async () => ({
      query,
      release: () => undefined,
    }),
  };
}

async function promptBindingVersionId(client: PgClient, messageId: string, skillId: string): Promise<string | null> {
  const { rows } = await client.query<{ version_id: string | null }>(
    `SELECT version_id::text AS version_id
       FROM skill_bindings
      WHERE scope_type = 'prompt' AND scope_id = $1 AND skill_id = $2`,
    [messageId, skillId],
  );
  return rows[0]?.version_id ?? null;
}

describe.skipIf(!DB_AVAILABLE)("resolveTaskRuntimeSkillState — install to this chat reaches the runtime", () => {
  test("a task-scope system binding surfaces in the runtime skills[] with base safety skills", async () => {
    await withTx(async (client) => {
      const { teamId, userId, taskId } = await seedTeamUserTask(client);
      const skillId = await ensureSystemSkill(client, "humanizer");
      await bindTask(client, { teamId, taskId, skillId, userId });

      const state = await resolveTaskRuntimeSkillState(client as never, taskId);

      expect(state.skills).toContain("humanizer");
      for (const base of BASE_SKILLS) expect(state.skills).toContain(base);
      expect(state.bindings).toEqual([
        expect.objectContaining({ skillId, slug: "humanizer", sourceScope: "task_pinned", teamId }),
      ]);
    });
  });

  test("a task-scope manual binding flows through to the runtime skills[]", async () => {
    await withTx(async (client) => {
      const { teamId, userId, taskId } = await seedTeamUserTask(client);
      const slug = `rt-manual-${randomUUID().slice(0, 8)}`;
      const skillId = await insertManualSkill(client, teamId, userId, slug);
      await bindTask(client, { teamId, taskId, skillId, userId });

      const state = await resolveTaskRuntimeSkillState(client as never, taskId);

      expect(state.skills).toContain(slug);
      expect(state.bindings).toEqual([expect.objectContaining({ skillId, slug, sourceScope: "task_pinned" })]);
    });
  });

  test("a disabled task binding does not reach the runtime", async () => {
    await withTx(async (client) => {
      const { teamId, userId, taskId } = await seedTeamUserTask(client);
      const skillId = await ensureSystemSkill(client, "humanizer");
      await bindTask(client, { teamId, taskId, skillId, userId, enabled: false });

      const state = await resolveTaskRuntimeSkillState(client as never, taskId);

      expect(state.skills).toEqual([]);
      expect(state.bindings).toEqual([]);
    });
  });

  test("a resumed session skips a disabled newer binding and reuses its latest enabled selection", async () => {
    await withTx(async (client) => {
      const { teamId, userId, taskId } = await seedTeamUserTask(client);
      const presentationSkillId = await ensureSystemSkill(client, "presentation-design");
      const disabledSkillId = await ensureSystemSkill(client, "humanizer");
      const sessionId = randomUUID();
      const priorId = randomUUID();
      const disabledId = randomUUID();
      const currentId = randomUUID();
      await client.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'cursor', '/tmp')`,
        [sessionId, taskId],
      );
      await client.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, 1, 'user', 'message', $5::jsonb),
                ($3, $2, 2, 'user', 'message', $5::jsonb),
                ($4, $2, 3, 'user', 'message', $5::jsonb)`,
        [priorId, sessionId, disabledId, currentId, JSON.stringify({ author: { id: userId } })],
      );
      await client.query(
        `INSERT INTO skill_bindings (skill_id, team_id, scope_type, scope_id, enabled, created_by) VALUES ($1, $2, 'prompt', $3, TRUE, $5), ($4, $2, 'prompt', $6, FALSE, $5)`,
        [presentationSkillId, teamId, priorId, disabledSkillId, userId, disabledId],
      );
      const state = await resolveTaskRuntimeSkillState(client as never, taskId, currentId, sessionId);
      expect(state.skills).toContain("presentation-design");
      expect(state.skills).not.toContain("humanizer");
    });
  });

  test("a different actor inherits zero private, team, public, or system prompt selections", async () => {
    await withTx(async (client) => {
      const { teamId, userId, taskId } = await seedTeamUserTask(client);
      const otherUserId = randomUUID();
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'other', $3)`,
        [otherUserId, `skill-rt-${otherUserId}@test.local`, teamId],
      );
      const privateSlug = `private-resume-${randomUUID().slice(0, 8)}`;
      const teamSlug = `team-resume-${randomUUID().slice(0, 8)}`;
      const publicSlug = `public-resume-${randomUUID().slice(0, 8)}`;
      const privateSkillId = await insertManualSkill(client, teamId, userId, privateSlug, "private");
      const teamSkillId = await insertManualSkill(client, teamId, userId, teamSlug, "team");
      const publicSkillId = await insertManualSkill(client, teamId, userId, publicSlug, "public");
      const systemSkillId = await ensureSystemSkill(client, "humanizer");
      const privateVersionId = await insertSkillVersion(client, {
        skillId: privateSkillId,
        userId,
        label: "private-v1",
        content: "# Private resume",
      });
      const teamVersionId = await insertSkillVersion(client, {
        skillId: teamSkillId,
        userId,
        label: "team-v1",
        content: "# Team resume",
      });
      const publicVersionId = await insertSkillVersion(client, {
        skillId: publicSkillId,
        userId,
        label: "public-v1",
        content: "# Public resume",
      });
      const sessionId = randomUUID();
      const priorId = randomUUID();
      const otherActorMessageId = randomUUID();
      const ownerMessageId = randomUUID();
      await client.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'cursor', '/tmp')`,
        [sessionId, taskId],
      );
      await client.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, 1, 'user', 'message', $5::jsonb),
                ($3, $2, 2, 'user', 'message', $6::jsonb),
                ($4, $2, 3, 'user', 'message', $5::jsonb)`,
        [
          priorId,
          sessionId,
          otherActorMessageId,
          ownerMessageId,
          JSON.stringify({ author: { id: userId } }),
          JSON.stringify({ author: { id: otherUserId } }),
        ],
      );
      await bindPromptSkillSnapshots(client as never, priorId, [
        { skillId: privateSkillId, versionId: privateVersionId, teamId, userId },
        { skillId: teamSkillId, versionId: teamVersionId, teamId, userId },
        { skillId: publicSkillId, versionId: publicVersionId, teamId, userId },
        { skillId: systemSkillId, versionId: null, teamId, userId },
      ]);
      // Current-actor readability remains independent for non-prompt scopes:
      // a separate private task binding is also unavailable to the other actor
      // without making the prompt selection above semantically redundant.
      const privateTaskSlug = `private-task-${randomUUID().slice(0, 8)}`;
      const privateTaskSkillId = await insertManualSkill(client, teamId, userId, privateTaskSlug);
      const privateTaskVersionId = await insertSkillVersion(client, {
        skillId: privateTaskSkillId,
        userId,
        label: "private-task-v1",
        content: "# Private task binding",
      });
      await client.query(`UPDATE skills SET latest_version_id = $1 WHERE id = $2`, [
        privateTaskVersionId,
        privateTaskSkillId,
      ]);
      await bindTask(client, { teamId, taskId, skillId: privateTaskSkillId, userId });
      const teamTaskSlug = `team-task-${randomUUID().slice(0, 8)}`;
      const teamTaskSkillId = await insertManualSkill(client, teamId, userId, teamTaskSlug, "team");
      const teamTaskVersionId = await insertSkillVersion(client, {
        skillId: teamTaskSkillId,
        userId,
        label: "team-task-v1",
        content: "# Team-readable task binding",
      });
      await client.query(`UPDATE skills SET latest_version_id = $1 WHERE id = $2`, [
        teamTaskVersionId,
        teamTaskSkillId,
      ]);
      await bindTask(client, { teamId, taskId, skillId: teamTaskSkillId, userId });

      const otherActorState = await resolveTaskRuntimeSkillState(
        client as never,
        taskId,
        otherActorMessageId,
        sessionId,
      );
      expect(otherActorState).toMatchObject({ userId: otherUserId });
      expect(otherActorState.skills).toContain(teamTaskSlug);
      for (const promptSlug of [privateSlug, teamSlug, publicSlug, "humanizer"]) {
        expect(otherActorState.skills).not.toContain(promptSlug);
      }
      expect(otherActorState.bindings).toEqual([
        expect.objectContaining({
          skillId: teamTaskSkillId,
          versionId: teamTaskVersionId,
          sourceScope: "task_pinned",
          userId: otherUserId,
        }),
      ]);

      const ownerState = await resolveTaskRuntimeSkillState(client as never, taskId, ownerMessageId, sessionId);
      expect(ownerState.bindings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            skillId: privateSkillId,
            versionId: privateVersionId,
            sourceScopeId: priorId,
            userId,
          }),
          expect.objectContaining({
            skillId: teamSkillId,
            versionId: teamVersionId,
            sourceScopeId: priorId,
            userId,
          }),
          expect.objectContaining({
            skillId: publicSkillId,
            versionId: publicVersionId,
            sourceScopeId: priorId,
            userId,
          }),
          expect.objectContaining({
            skillId: systemSkillId,
            sourceScopeId: priorId,
            userId,
          }),
        ]),
      );

      const cwdPath = await mkdtemp(join(tmpdir(), "same-author-prompt-skills-pg-"));
      try {
        await materializeRuntimeManualSkills({
          pool: asTxPool(client) as never,
          cwdPath,
          taskId,
          messageId: ownerMessageId,
          bindings: ownerState.bindings,
          chatContextRoot: null,
        });
        expect(await readFile(join(cwdPath, ".codex", "skills", privateSlug, "SKILL.md"), "utf8")).toBe(
          "# Private resume",
        );
        expect(await readFile(join(cwdPath, ".codex", "skills", teamSlug, "SKILL.md"), "utf8")).toBe("# Team resume");
        expect(await readFile(join(cwdPath, ".codex", "skills", publicSlug, "SKILL.md"), "utf8")).toBe(
          "# Public resume",
        );
        expect(await readFile(join(cwdPath, ".codex", "skills", privateTaskSlug, "SKILL.md"), "utf8")).toBe(
          "# Private task binding",
        );
        expect(await readFile(join(cwdPath, ".codex", "skills", teamTaskSlug, "SKILL.md"), "utf8")).toBe(
          "# Team-readable task binding",
        );

        await materializeRuntimeManualSkills({
          pool: asTxPool(client) as never,
          cwdPath,
          taskId,
          messageId: otherActorMessageId,
          bindings: otherActorState.bindings,
          chatContextRoot: null,
        });
        for (const providerDir of [".claude", ".codex", ".opencode"]) {
          for (const slug of [privateSlug, teamSlug, publicSlug, privateTaskSlug]) {
            expect(await Bun.file(join(cwdPath, providerDir, "skills", slug, "SKILL.md")).exists()).toBe(false);
          }
          expect(await readFile(join(cwdPath, providerDir, "skills", teamTaskSlug, "SKILL.md"), "utf8")).toBe(
            "# Team-readable task binding",
          );
        }

        await materializeRuntimeManualSkills({
          pool: asTxPool(client) as never,
          cwdPath,
          taskId,
          messageId: ownerMessageId,
          bindings: ownerState.bindings,
          chatContextRoot: null,
        });
        const actorlessMessageId = randomUUID();
        await client.query(
          `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
           VALUES ($1, $2, 4, 'user', 'message', '{}'::jsonb)`,
          [actorlessMessageId, sessionId],
        );
        const actorlessState = await resolveTaskRuntimeSkillState(
          client as never,
          taskId,
          actorlessMessageId,
          sessionId,
        );
        expect(actorlessState).toMatchObject({ skills: [], bindings: [], userId: null });
        await materializeRuntimeManualSkills({
          pool: asTxPool(client) as never,
          cwdPath,
          taskId,
          messageId: actorlessMessageId,
          bindings: actorlessState.bindings,
          chatContextRoot: null,
        });
        for (const providerDir of [".claude", ".codex", ".opencode"]) {
          for (const slug of [privateSlug, teamSlug, publicSlug, privateTaskSlug, teamTaskSlug]) {
            expect(await Bun.file(join(cwdPath, providerDir, "skills", slug, "SKILL.md")).exists()).toBe(false);
          }
        }
      } finally {
        await rm(cwdPath, { recursive: true, force: true });
      }
    });
  });

  test("an older redelivered message cannot inherit a later same-author prompt binding", async () => {
    await withTx(async (client) => {
      const { teamId, userId, taskId } = await seedTeamUserTask(client);
      const skillId = await ensureSystemSkill(client, "humanizer");
      const sessionId = randomUUID();
      const currentId = randomUUID();
      const laterId = randomUUID();
      await client.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'cursor', '/tmp')`,
        [sessionId, taskId],
      );
      await client.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, 1, 'user', 'message', $3::jsonb),
                ($4, $2, 2, 'user', 'message', $3::jsonb)`,
        [currentId, sessionId, JSON.stringify({ author: { id: userId } }), laterId],
      );
      await bindPromptSkillSnapshots(client as never, laterId, [{ skillId, versionId: null, teamId, userId }]);

      const state = await resolveTaskRuntimeSkillState(client as never, taskId, currentId, sessionId);
      expect(state).toMatchObject({ skills: [], bindings: [], userId });
    });
  });

  test("task-scoped projection ownership survives source deletion and cleans bytes before another actor runs", async () => {
    await withTx(async (client) => {
      const { teamId, userId, taskId } = await seedTeamUserTask(client);
      const otherUserId = randomUUID();
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'other', $3)`,
        [otherUserId, `skill-rt-${otherUserId}@test.local`, teamId],
      );
      const slug = `deleted-source-${randomUUID().slice(0, 8)}`;
      const skillId = await insertManualSkill(client, teamId, userId, slug);
      const versionId = await insertSkillVersion(client, {
        skillId,
        userId,
        label: "v1",
        content: "# Private deleted source",
      });
      await client.query(`UPDATE skills SET latest_version_id = $1 WHERE id = $2`, [versionId, skillId]);

      const sessionId = randomUUID();
      const ownerMessageId = randomUUID();
      const otherActorMessageId = randomUUID();
      await client.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'cursor', '/tmp')`,
        [sessionId, taskId],
      );
      await client.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, 1, 'user', 'message', $4::jsonb),
                ($3, $2, 2, 'user', 'message', $5::jsonb)`,
        [
          ownerMessageId,
          sessionId,
          otherActorMessageId,
          JSON.stringify({ author: { id: userId } }),
          JSON.stringify({ author: { id: otherUserId } }),
        ],
      );
      await bindPromptSkillSnapshots(client as never, ownerMessageId, [{ skillId, versionId, teamId, userId }]);

      const ownerState = await resolveTaskRuntimeSkillState(client as never, taskId, ownerMessageId, sessionId);
      const cwdPath = await mkdtemp(join(tmpdir(), "deleted-source-prompt-skill-pg-"));
      try {
        await materializeRuntimeManualSkills({
          pool: asTxPool(client) as never,
          cwdPath,
          taskId,
          messageId: ownerMessageId,
          bindings: ownerState.bindings,
          chatContextRoot: null,
        });
        expect(await readFile(join(cwdPath, ".codex", "skills", slug, "SKILL.md"), "utf8")).toBe(
          "# Private deleted source",
        );

        await client.query(`DELETE FROM skills WHERE id = $1`, [skillId]);
        await client.query(`DELETE FROM agent_messages WHERE id = $1`, [ownerMessageId]);
        const cascades = await client.query<{ skills: string; versions: string; bindings: string }>(
          `SELECT
             (SELECT COUNT(*)::text FROM skills WHERE id = $1) AS skills,
             (SELECT COUNT(*)::text FROM skill_versions WHERE id = $2) AS versions,
             (SELECT COUNT(*)::text FROM skill_bindings WHERE skill_id = $1) AS bindings`,
          [skillId, versionId],
        );
        expect(cascades.rows).toEqual([{ skills: "0", versions: "0", bindings: "0" }]);

        const otherActorState = await resolveTaskRuntimeSkillState(
          client as never,
          taskId,
          otherActorMessageId,
          sessionId,
        );
        expect(otherActorState).toMatchObject({ skills: [], bindings: [], userId: otherUserId });
        await materializeRuntimeManualSkills({
          pool: asTxPool(client) as never,
          cwdPath,
          taskId,
          messageId: otherActorMessageId,
          bindings: otherActorState.bindings,
          chatContextRoot: null,
        });

        for (const providerDir of [".claude", ".codex", ".opencode"]) {
          expect(await Bun.file(join(cwdPath, providerDir, "skills", slug, "SKILL.md")).exists()).toBe(false);
        }
      } finally {
        await rm(cwdPath, { recursive: true, force: true });
      }
    });
  });

  test("a queued question-answer turn resolves, projects, and lists its answerer's skills", async () => {
    await withTx(async (client) => {
      const { teamId, userId, taskId } = await seedTeamUserTask(client);
      const slug = `answer-turn-${randomUUID().slice(0, 8)}`;
      const skillId = await insertManualSkill(client, teamId, userId, slug);
      const versionId = await insertSkillVersion(client, { skillId, userId, label: "v1", content: "# Answer turn" });
      await client.query(`UPDATE skills SET latest_version_id = $1 WHERE id = $2`, [versionId, skillId]);
      await bindTask(client, { teamId, taskId, skillId, userId });
      await bindAvailable(client, { teamId, skillId, userId, scopeType: "team", scopeId: null, versionId });

      const sessionId = randomUUID();
      const askedTurnId = randomUUID();
      const questionMessageId = randomUUID();
      const answerMessageId = randomUUID();
      await client.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'claude', '/tmp')`,
        [sessionId, taskId],
      );
      // The answered question queues its own turn keyed by the agent_answer
      // row, so every pre-provider read must accept that row as the turn.
      await client.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, 1, 'user', 'message', $5::jsonb),
                ($3, $2, 2, 'assistant', 'agent_question', $6::jsonb),
                ($4, $2, 3, 'user', 'agent_answer', $7::jsonb)`,
        [
          askedTurnId,
          sessionId,
          questionMessageId,
          answerMessageId,
          JSON.stringify({ type: "message", role: "user", text: "Sort it", author: { id: userId } }),
          JSON.stringify({ type: "agent_question", questionId: randomUUID() }),
          JSON.stringify({
            type: "agent_answer",
            questionId: randomUUID(),
            selectedOptionIds: [],
            selectedOptions: [],
            freeText: "trends",
            text: "trends",
            author: { id: userId },
          }),
        ],
      );

      const answerState = await resolveTaskRuntimeSkillState(client as never, taskId, answerMessageId, sessionId);
      expect(answerState.userId).toBe(userId);
      expect(answerState.bindings.map((binding) => binding.slug)).toContain(slug);

      const cwdPath = await mkdtemp(join(tmpdir(), "answer-turn-skill-pg-"));
      try {
        await materializeRuntimeManualSkills({
          pool: asTxPool(client) as never,
          cwdPath,
          taskId,
          messageId: answerMessageId,
          bindings: answerState.bindings,
          chatContextRoot: null,
        });
        expect(await readFile(join(cwdPath, ".claude", "skills", slug, "SKILL.md"), "utf8")).toBe("# Answer turn");
        expect(
          await materializeAvailableRuntimeManualSkills({
            pool: asTxPool(client) as never,
            cwdPath,
            taskId,
            sessionId,
            messageId: answerMessageId,
            chatContextRoot: null,
          }),
        ).toEqual({ status: "ready", entryCount: 1, truncated: false });

        const skillTools = createSkillHandlers({ pool: asTxPool(client) as never, currentMessageId: answerMessageId }, {
          id: sessionId,
          task_id: taskId,
        } as AgentSession);
        const listed = await skillTools.list({});
        expect(listed.isError).toBeFalsy();
        const listedSlugs = (
          JSON.parse(listed.content[0]?.text ?? "{}") as { skills: Array<{ slug: string }> }
        ).skills.map((skill) => skill.slug);
        expect(listedSlugs).toContain(slug);
      } finally {
        await rm(cwdPath, { recursive: true, force: true });
      }
    });
  });

  test("a frozen prompt v1 overrides task-pinned v2 and the following non-prompt turn restores v2", async () => {
    await withTx(async (client) => {
      const { teamId, userId, taskId } = await seedTeamUserTask(client);
      const slug = `version-restore-${randomUUID().slice(0, 8)}`;
      const skillId = await insertManualSkill(client, teamId, userId, slug);
      const versionV1 = await insertSkillVersion(client, {
        skillId,
        userId,
        label: "v1",
        content: "# Frozen prompt copy",
      });
      const versionV2 = await insertSkillVersion(client, {
        skillId,
        userId,
        label: "v2",
        content: "# Task-pinned v2",
      });
      await client.query(`UPDATE skills SET latest_version_id = $1 WHERE id = $2`, [versionV2, skillId]);
      await bindTask(client, { teamId, taskId, skillId, userId });

      const sessionId = randomUUID();
      const promptMessageId = randomUUID();
      const taskOnlyMessageId = randomUUID();
      await client.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'cursor', '/tmp')`,
        [sessionId, taskId],
      );
      await client.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, 1, 'user', 'message', $4::jsonb),
                ($3, $2, 2, 'user', 'message', $4::jsonb)`,
        [promptMessageId, sessionId, taskOnlyMessageId, JSON.stringify({ author: { id: userId } })],
      );
      await bindPromptSkillSnapshots(client as never, promptMessageId, [
        { skillId, versionId: versionV1, teamId, userId },
      ]);

      const cwdPath = await mkdtemp(join(tmpdir(), "version-restore-prompt-skill-pg-"));
      try {
        const promptState = await resolveTaskRuntimeSkillState(client as never, taskId, promptMessageId, sessionId);
        expect(promptState.bindings).toEqual([
          expect.objectContaining({ skillId, slug, sourceScope: "prompt_slash", versionId: versionV1 }),
        ]);
        await materializeRuntimeManualSkills({
          pool: asTxPool(client) as never,
          cwdPath,
          taskId,
          messageId: promptMessageId,
          bindings: promptState.bindings,
          chatContextRoot: null,
        });
        for (const providerDir of [".claude", ".codex", ".opencode"]) {
          expect(await readFile(join(cwdPath, providerDir, "skills", slug, "SKILL.md"), "utf8")).toBe(
            "# Frozen prompt copy",
          );
        }

        await client.query(
          `UPDATE skill_bindings SET enabled = FALSE WHERE scope_type = 'prompt' AND scope_id = $1 AND skill_id = $2`,
          [promptMessageId, skillId],
        );
        const taskOnlyState = await resolveTaskRuntimeSkillState(client as never, taskId, taskOnlyMessageId, sessionId);
        expect(taskOnlyState.bindings).toEqual([
          expect.objectContaining({ skillId, slug, sourceScope: "task_pinned", versionId: versionV2 }),
        ]);
        await materializeRuntimeManualSkills({
          pool: asTxPool(client) as never,
          cwdPath,
          taskId,
          messageId: taskOnlyMessageId,
          bindings: taskOnlyState.bindings,
          chatContextRoot: null,
        });

        for (const providerDir of [".claude", ".codex", ".opencode"]) {
          expect(await readFile(join(cwdPath, providerDir, "skills", slug, "SKILL.md"), "utf8")).toBe(
            "# Task-pinned v2",
          );
        }
      } finally {
        await rm(cwdPath, { recursive: true, force: true });
      }
    });
  });

  test("the PostgreSQL advisory lease serializes host projection through the final state commit", async () => {
    const pool = await getTestPool();
    const setupClient = await pool.connect();
    const cwdPath = await mkdtemp(join(tmpdir(), "prompt-skill-advisory-lease-pg-"));
    const firstMayFinish = Promise.withResolvers<void>();
    let firstTurn: Promise<void> | null = null;
    let secondTurn: Promise<void> | null = null;
    let teamId: string | null = null;
    let userId: string | null = null;
    let taskId: string | null = null;
    let skillId: string | null = null;
    try {
      const seed = await seedTeamUserTask(setupClient);
      ({ teamId, userId, taskId } = seed);
      const slug = `advisory-lease-${randomUUID().slice(0, 8)}`;
      skillId = await insertManualSkill(setupClient, teamId, userId, slug);
      const versionId = await insertSkillVersion(setupClient, {
        skillId,
        userId,
        label: "v1",
        content: "# First turn private bytes",
      });
      await setupClient.query(`UPDATE skills SET latest_version_id = $1 WHERE id = $2`, [versionId, skillId]);
      const sessionId = randomUUID();
      const firstMessageId = randomUUID();
      const secondMessageId = randomUUID();
      await setupClient.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'cursor', $3)`,
        [sessionId, taskId, cwdPath],
      );
      await setupClient.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, 1, 'user', 'message', $4::jsonb),
                ($3, $2, 2, 'user', 'message', $4::jsonb)`,
        [firstMessageId, sessionId, secondMessageId, JSON.stringify({ author: { id: userId } })],
      );
      await bindPromptSkillSnapshots(setupClient as never, firstMessageId, [{ skillId, versionId, teamId, userId }]);
      const firstState = await resolveTaskRuntimeSkillState(pool as never, taskId, firstMessageId, sessionId);
      const firstWrite = Promise.withResolvers<void>();
      const pausingWriter: typeof writeWorkspaceSkillFiles = async (input) => {
        const result = await writeWorkspaceSkillFiles(input);
        if (input.files.length > 0) {
          firstWrite.resolve();
          await firstMayFinish.promise;
        }
        return result;
      };

      firstTurn = materializeRuntimeManualSkills(
        {
          pool,
          cwdPath,
          taskId,
          messageId: firstMessageId,
          bindings: firstState.bindings,
          chatContextRoot: null,
        },
        { writeSkillFiles: pausingWriter },
      );
      await firstWrite.promise;

      const secondBusyAttempt = Promise.withResolvers<void>();
      const secondPool = {
        query: (sql: string, params?: unknown[]) => pool.query(sql, params),
        connect: async () => {
          const client = await pool.connect();
          return {
            query: async (sql: string, params?: unknown[]) => {
              const result = await client.query(sql, params);
              if (sql.includes("acquire prompt manual skill projection lock") && result.rows[0]?.acquired === false) {
                secondBusyAttempt.resolve();
              }
              return result;
            },
            release: (destroy?: boolean) => client.release(destroy),
          };
        },
      };
      secondTurn = materializeRuntimeManualSkills({
        pool: secondPool as never,
        cwdPath,
        taskId,
        messageId: secondMessageId,
        bindings: [],
        chatContextRoot: null,
      });
      await Promise.race([
        secondBusyAttempt.promise,
        Bun.sleep(2_000).then(() => {
          throw new Error("second projection connection did not observe the held PostgreSQL advisory lease");
        }),
      ]);
      expect(await readFile(join(cwdPath, ".codex", "skills", slug, "SKILL.md"), "utf8")).toBe(
        "# First turn private bytes",
      );

      firstMayFinish.resolve();
      await firstTurn;
      await secondTurn;
      for (const providerDir of [".claude", ".codex", ".opencode"]) {
        expect(await Bun.file(join(cwdPath, providerDir, "skills", slug, "SKILL.md")).exists()).toBe(false);
      }
    } finally {
      firstMayFinish.resolve();
      await Promise.allSettled([firstTurn, secondTurn].filter((turn): turn is Promise<void> => turn !== null));
      if (taskId) await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]).catch(() => undefined);
      if (skillId) await pool.query(`DELETE FROM skills WHERE id = $1`, [skillId]).catch(() => undefined);
      if (userId) await pool.query(`DELETE FROM users WHERE id = $1`, [userId]).catch(() => undefined);
      if (teamId) await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]).catch(() => undefined);
      setupClient.release();
      await rm(cwdPath, { recursive: true, force: true });
    }
  });

  test("a binding installed to another chat does not leak across tasks (scope isolation)", async () => {
    await withTx(async (client) => {
      const { teamId, userId, taskId } = await seedTeamUserTask(client);
      const otherTaskId = randomUUID();
      await client.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'other chat', $2, $3)`, [
        otherTaskId,
        teamId,
        userId,
      ]);
      const skillId = await ensureSystemSkill(client, "humanizer");
      // Installed to the OTHER chat only.
      await bindTask(client, { teamId, taskId: otherTaskId, skillId, userId });

      const state = await resolveTaskRuntimeSkillState(client as never, taskId);

      expect(state.skills).toEqual([]);
      expect(state.bindings).toEqual([]);
    });
  });
});

describe.skipIf(!DB_AVAILABLE)("available saved Skill catalog — current actor authorization", () => {
  test("materializes the actor's private and team-readable skills but excludes another private skill", async () => {
    await withTx(async (client) => {
      const { teamId, userId, taskId } = await seedTeamUserTask(client);
      const otherUserId = randomUUID();
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'other', $3)`,
        [otherUserId, `skill-rt-${otherUserId}@test.local`, teamId],
      );
      const sessionId = randomUUID();
      const messageId = randomUUID();
      await client.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'cursor', '/tmp')`,
        [sessionId, taskId],
      );
      await client.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, 1, 'user', 'message', $3::jsonb)`,
        [messageId, sessionId, JSON.stringify({ author: { id: userId } })],
      );

      const seeds = [
        {
          slug: `mine-${randomUUID().slice(0, 8)}`,
          owner: userId,
          visibility: "private" as const,
        },
        {
          slug: `team-${randomUUID().slice(0, 8)}`,
          owner: otherUserId,
          visibility: "team" as const,
        },
        {
          slug: `hidden-${randomUUID().slice(0, 8)}`,
          owner: otherUserId,
          visibility: "private" as const,
        },
      ];
      for (const seed of seeds) {
        const skillId = await insertManualSkill(client, teamId, seed.owner, seed.slug, seed.visibility);
        const versionId = await insertSkillVersion(client, {
          skillId,
          userId: seed.owner,
          label: "v1",
          content: `# ${seed.slug}`,
        });
        await client.query(`UPDATE skills SET latest_version_id = $1 WHERE id = $2`, [versionId, skillId]);
        await bindAvailable(client, {
          teamId,
          skillId,
          userId: seed.owner,
          scopeType: "team",
          scopeId: null,
          versionId,
        });
      }

      const cwdPath = await mkdtemp(join(tmpdir(), "available-skills-pg-"));
      try {
        const result = await materializeAvailableRuntimeManualSkills({
          pool: client as never,
          cwdPath,
          taskId,
          sessionId,
          messageId,
          chatContextRoot: null,
        });
        expect(result).toEqual({
          status: "ready",
          entryCount: 2,
          truncated: false,
        });
        const catalog = JSON.parse(
          await readFile(join(cwdPath, ".codex", "skills", "studio-saved-skill-catalog", "catalog.json"), "utf8"),
        );
        expect(catalog.skills.map((skill: { slug: string }) => skill.slug).sort()).toEqual(
          seeds
            .slice(0, 2)
            .map((seed) => seed.slug)
            .sort(),
        );
      } finally {
        await rm(cwdPath, { recursive: true, force: true });
      }
    });
  });
});

describe.skipIf(!DB_AVAILABLE)(
  "skill-binding product contracts — All-projects, freeze, upsert, project isolation",
  () => {
    test("a team All-projects available binding does not auto-inject without prompt selection", async () => {
      await withTx(async (client) => {
        const { teamId, userId, taskId } = await seedTeamUserTask(client);
        const slug = `all-proj-${randomUUID().slice(0, 8)}`;
        const skillId = await insertManualSkill(client, teamId, userId, slug);
        await bindAvailable(client, { teamId, skillId, userId, scopeType: "team", scopeId: null });

        const state = await resolveTaskRuntimeSkillState(client as never, taskId);

        expect(state.skills).toEqual([]);
        expect(state.bindings).toEqual([]);
        expect(state.skills).not.toContain(slug);
      });
    });

    test("an accepted prompt v1 remains v1 after a manual skill update to v2", async () => {
      await withTx(async (client) => {
        const { teamId, userId, taskId } = await seedTeamUserTask(client);
        const slug = `freeze-${randomUUID().slice(0, 8)}`;
        const skillId = await insertManualSkill(client, teamId, userId, slug);
        const versionV1 = await insertSkillVersion(client, {
          skillId,
          userId,
          label: "v1",
          content: "# Skill v1",
        });
        await client.query(`UPDATE skills SET latest_version_id = $1 WHERE id = $2`, [versionV1, skillId]);
        const sessionId = randomUUID();
        const messageId = randomUUID();
        await client.query(
          `INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'cursor', '/tmp')`,
          [sessionId, taskId],
        );
        await client.query(
          `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
           VALUES ($1, $2, 1, 'user', 'message', $3::jsonb)`,
          [messageId, sessionId, JSON.stringify({ author: { id: userId } })],
        );
        await bindPromptSkillSnapshots(client as never, messageId, [{ skillId, versionId: versionV1, teamId, userId }]);

        const updated = await updateManualSkill(asTxPool(client) as never, {
          skillId,
          name: slug,
          description: "runtime test manual skill",
          content: "# Skill v2 after edit",
          visibility: "team",
          category: "writing",
          tags: [],
          teamId,
          userId,
        });
        expect(updated.versionId).not.toBe(versionV1);

        const storedVersionId = await promptBindingVersionId(client, messageId, skillId);
        const state = await resolveTaskRuntimeSkillState(client as never, taskId, messageId, sessionId);
        const latest = await client.query<{ latest_version_id: string }>(
          `SELECT latest_version_id::text AS latest_version_id FROM skills WHERE id = $1`,
          [skillId],
        );

        expect(storedVersionId).toBe(versionV1);
        expect(latest.rows[0]?.latest_version_id).toBe(updated.versionId);
        expect(state.bindings).toEqual([
          expect.objectContaining({ skillId, slug, sourceScope: "prompt_slash", versionId: versionV1 }),
        ]);
      });
    });

    test("retry upsert keeps the first non-null prompt version_id", async () => {
      await withTx(async (client) => {
        const { teamId, userId } = await seedTeamUserTask(client);
        const slug = `upsert-${randomUUID().slice(0, 8)}`;
        const skillId = await insertManualSkill(client, teamId, userId, slug);
        const versionV1 = await insertSkillVersion(client, {
          skillId,
          userId,
          label: "v1",
          content: "# upsert v1",
        });
        const versionV2 = await insertSkillVersion(client, {
          skillId,
          userId,
          label: "v2",
          content: "# upsert v2",
        });
        const messageId = randomUUID();

        await bindPromptSkillSnapshots(client as never, messageId, [{ skillId, versionId: versionV1, teamId, userId }]);
        await bindPromptSkillSnapshots(client as never, messageId, [{ skillId, versionId: versionV2, teamId, userId }]);

        expect(await promptBindingVersionId(client, messageId, skillId)).toBe(versionV1);
      });
    });

    test("a project-only available binding does not leak to another project", async () => {
      await withTx(async (client) => {
        const { teamId, userId, taskId, projectAId, taskBId } = await seedTwoProjectChats(client);
        const slug = `proj-only-${randomUUID().slice(0, 8)}`;
        const skillId = await insertManualSkill(client, teamId, userId, slug);
        await bindAvailable(client, {
          teamId,
          skillId,
          userId,
          scopeType: "project",
          scopeId: projectAId,
        });

        const projectAState = await resolveTaskRuntimeSkillState(client as never, taskId);
        const projectBState = await resolveTaskRuntimeSkillState(client as never, taskBId);

        expect(projectAState.skills).toEqual([]);
        expect(projectAState.bindings).toEqual([]);
        expect(projectBState.skills).toEqual([]);
        expect(projectBState.bindings).toEqual([]);
        expect(projectBState.skills).not.toContain(slug);
      });
    });
  },
);
