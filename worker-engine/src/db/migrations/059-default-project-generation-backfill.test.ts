/**
 * Migration 059 — release cutover for legacy task generations.
 *
 * The migration must be safe to run after Projects is already live: attach
 * any newly-discovered legacy tasks to the per-team Default Project, add chat
 * rows, and expose completed run artifacts as project_files.
 */

import { beforeAll, describe, expect, test } from "bun:test";

import { getTestPool, isDbReachable, type PgPool, withTx } from "../../__tests__/setup.ts";

const DB_AVAILABLE = await isDbReachable();
const MIGRATION_SQL = await Bun.file("src/db/migrations/059-default-project-generation-backfill.sql").text();

describe.skipIf(!DB_AVAILABLE)("migration 059 — default project generation backfill", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("idempotently attaches a legacy completed generation to Default Project files and chat", async () => {
    const teamId = crypto.randomUUID();
    const taskId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const stepId = crypto.randomUUID();
    const missingInboxTeamId = crypto.randomUUID();
    const missingInboxTaskId = crypto.randomUUID();
    const missingInboxRunId = crypto.randomUUID();
    const missingInboxStepId = crypto.randomUUID();
    const preAuthUserId = crypto.randomUUID();
    const preAuthTaskId = crypto.randomUUID();
    const preAuthRunId = crypto.randomUUID();
    const preAuthStepId = crypto.randomUUID();
    const revisionTaskId = crypto.randomUUID();
    const revisionRunId = crypto.randomUUID();
    const revisionStepId = crypto.randomUUID();
    const legacyHtml = "<html>Legacy landing page</html>";
    const preAuthHtml = "<html>Pre-auth generated page</html>";
    const missingInboxHtml = "<html>Missing inbox task</html>";
    const revisionHtml = "<html>Revised landing page</html>";

    await withTx(pool, async (client) => {
      await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'Migration 059 Team', $2)`, [
        teamId,
        `migration-059-${teamId}`,
      ]);
      await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'Migration 059 Missing Inbox Team', $2)`, [
        missingInboxTeamId,
        `migration-059-missing-${missingInboxTeamId}`,
      ]);
      const triggerProject = await client.query<{ id: string }>(
        `SELECT id FROM projects WHERE team_id = $1 AND kind = 'inbox'`,
        [teamId],
      );
      const projectId = triggerProject.rows[0]?.id;
      if (!projectId) throw new Error("Expected trigger-created inbox project for migration 059 test team");
      await client.query(`DELETE FROM projects WHERE team_id = $1 AND kind = 'inbox'`, [missingInboxTeamId]);
      await client.query(
        `INSERT INTO users (id, email, password_hash, team_id)
         VALUES ($1, $2, 'hash', $3)`,
        [preAuthUserId, `migration-059-${preAuthUserId}@example.test`, missingInboxTeamId],
      );
      await client.query(
        `INSERT INTO tasks (id, title, status, team_id, project_id)
         VALUES ($1, NULL, 'completed', $2, NULL)`,
        [taskId, teamId],
      );
      await client.query(`INSERT INTO task_messages (task_id, role, content) VALUES ($1, 'user', $2)`, [
        taskId,
        "Legacy landing page for migration test",
      ]);
      await client.query(
        `INSERT INTO runs (id, task_id, status, role, idempotency_key, started_at, ended_at)
         VALUES ($1, $2, 'completed', 'agentic', $3, NOW(), NOW())`,
        [runId, taskId, `migration-059-${runId}`],
      );
      await client.query(
        `INSERT INTO steps (id, run_id, phase, role, status, output, started_at, ended_at)
         VALUES ($1, $2, 'ui_design', 'ui_designer', 'completed', $3::jsonb, NOW(), NOW())`,
        [
          stepId,
          runId,
          JSON.stringify({
            artifact_path: `/tmp/somic/artifacts/${runId}/ui_design/index.html`,
            artifacts: [{ artifact_type: "html", meta: { html_content: legacyHtml } }],
          }),
        ],
      );
      await client.query(
        `INSERT INTO tasks (id, title, status, team_id, project_id)
         VALUES ($1, 'Revised legacy page', 'completed', $2, NULL)`,
        [revisionTaskId, teamId],
      );
      await client.query(
        `INSERT INTO runs (id, task_id, status, role, idempotency_key, started_at, ended_at)
         VALUES ($1, $2, 'completed', 'agentic', $3, NOW(), NOW())`,
        [revisionRunId, revisionTaskId, `migration-059-revision-${revisionRunId}`],
      );
      await client.query(
        `INSERT INTO steps (id, run_id, phase, role, status, output, started_at, ended_at)
         VALUES ($1, $2, 'revision_edit', 'revision_editor', 'completed', $3::jsonb, NOW(), NOW())`,
        [
          revisionStepId,
          revisionRunId,
          JSON.stringify({
            artifact_path: `/tmp/somic/artifacts/${revisionRunId}/revision_edit/index.html`,
            artifacts: [{ artifact_type: "html", meta: { html_content: revisionHtml } }],
          }),
        ],
      );
      await client.query(
        `INSERT INTO tasks (id, title, status, team_id, created_by, project_id)
         VALUES ($1, 'Pre-auth generated page', 'completed', NULL, $2, NULL)`,
        [preAuthTaskId, preAuthUserId],
      );
      await client.query(
        `INSERT INTO runs (id, task_id, status, role, idempotency_key, started_at, ended_at)
         VALUES ($1, $2, 'completed', 'agentic', $3, NOW(), NOW())`,
        [preAuthRunId, preAuthTaskId, `migration-059-preauth-${preAuthRunId}`],
      );
      await client.query(
        `INSERT INTO steps (id, run_id, phase, role, status, output, started_at, ended_at)
         VALUES ($1, $2, 'ui_design', 'ui_designer', 'completed', $3::jsonb, NOW(), NOW())`,
        [
          preAuthStepId,
          preAuthRunId,
          JSON.stringify({
            artifact_path: `/tmp/somic/artifacts/${preAuthRunId}/ui_design/index.html`,
            artifacts: [{ artifact_type: "html", meta: { html_content: preAuthHtml } }],
          }),
        ],
      );
      await client.query(
        `INSERT INTO tasks (id, title, status, team_id, project_id)
         VALUES ($1, 'Missing inbox task', 'completed', $2, NULL)`,
        [missingInboxTaskId, missingInboxTeamId],
      );
      await client.query(
        `INSERT INTO runs (id, task_id, status, role, idempotency_key, started_at, ended_at)
         VALUES ($1, $2, 'completed', 'agentic', $3, NOW(), NOW())`,
        [missingInboxRunId, missingInboxTaskId, `migration-059-missing-${missingInboxRunId}`],
      );
      await client.query(
        `INSERT INTO steps (id, run_id, phase, role, status, output, started_at, ended_at)
         VALUES ($1, $2, 'ui_design', 'ui_designer', 'completed', $3::jsonb, NOW(), NOW())`,
        [
          missingInboxStepId,
          missingInboxRunId,
          JSON.stringify({
            artifact_path: `/tmp/somic/artifacts/${missingInboxRunId}/ui_design/index.html`,
            artifacts: [{ artifact_type: "html", meta: { html_content: missingInboxHtml } }],
          }),
        ],
      );

      // The migration binds every team task to its inbox; DMs must keep project_id NULL.
      await client.query(`DELETE FROM tasks WHERE kind = 'dm'`);
      await client.query(MIGRATION_SQL);
      await client.query(MIGRATION_SQL);

      const task = await client.query<{ project_id: string | null }>(`SELECT project_id FROM tasks WHERE id = $1`, [
        taskId,
      ]);
      expect(task.rows[0]?.project_id).toBe(projectId);

      const project = await client.query<{ name: string; description: string | null }>(
        `SELECT name, description FROM projects WHERE id = $1`,
        [projectId],
      );
      expect(project.rows[0]?.name).toBe("Default Project");
      expect(project.rows[0]?.description).toContain("Imported tasks");

      const scopes = await client.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM chat_scopes WHERE task_id = $1 AND scope_kind = 'project'`,
        [taskId],
      );
      expect(scopes.rows[0]?.n).toBe("1");

      const messages = await client.query<{ n: string; body: string; marker: string | null }>(
        `SELECT COUNT(*)::text AS n, MAX(body) AS body, MAX(metadata->>'migration059Backfill') AS marker
         FROM project_messages WHERE task_id = $1`,
        [taskId],
      );
      expect(messages.rows[0]?.n).toBe("1");
      expect(messages.rows[0]?.body).toBe("Legacy landing page for migration test");
      expect(messages.rows[0]?.marker).toBe("true");

      const files = await client.query<{
        n: string;
        storage_path: string;
        size_bytes: string | null;
        artifact_phase: string | null;
        marker: string | null;
      }>(
        `SELECT COUNT(*)::text AS n,
                MAX(storage_path) AS storage_path,
                MAX(size_bytes)::text AS size_bytes,
                MAX(metadata->>'artifactPhase') AS artifact_phase,
                MAX(metadata->>'migration059Backfill') AS marker
         FROM project_files
         WHERE source_run_id = $1 AND kind = 'generated_artifact' AND deleted_at IS NULL`,
        [runId],
      );
      expect(files.rows[0]?.n).toBe("1");
      expect(files.rows[0]?.storage_path).toBe(`${runId}/ui_design/index.html`);
      expect(files.rows[0]?.size_bytes).toBe(String(new TextEncoder().encode(legacyHtml).byteLength));
      expect(files.rows[0]?.artifact_phase).toBe("ui_design");
      expect(files.rows[0]?.marker).toBe("true");

      const revisionFiles = await client.query<{
        n: string;
        storage_path: string;
        size_bytes: string | null;
        artifact_phase: string | null;
      }>(
        `SELECT COUNT(*)::text AS n,
                MAX(storage_path) AS storage_path,
                MAX(size_bytes)::text AS size_bytes,
                MAX(metadata->>'artifactPhase') AS artifact_phase
         FROM project_files
         WHERE source_run_id = $1 AND kind = 'generated_artifact' AND deleted_at IS NULL`,
        [revisionRunId],
      );
      expect(revisionFiles.rows[0]?.n).toBe("1");
      expect(revisionFiles.rows[0]?.storage_path).toBe(`${revisionRunId}/revision_edit/index.html`);
      expect(revisionFiles.rows[0]?.size_bytes).toBe(String(new TextEncoder().encode(revisionHtml).byteLength));
      expect(revisionFiles.rows[0]?.artifact_phase).toBe("revision_edit");

      const createdDefault = await client.query<{ id: string; name: string; slug: string }>(
        `SELECT id, name, slug FROM projects WHERE team_id = $1 AND kind = 'inbox'`,
        [missingInboxTeamId],
      );
      expect(createdDefault.rows).toHaveLength(1);
      expect(createdDefault.rows[0]?.name).toBe("Default Project");
      expect(createdDefault.rows[0]?.slug).toStartWith("default-project-");

      const missingTask = await client.query<{ project_id: string | null }>(
        `SELECT project_id FROM tasks WHERE id = $1`,
        [missingInboxTaskId],
      );
      expect(missingTask.rows[0]?.project_id).toBe(createdDefault.rows[0]?.id);

      const missingFiles = await client.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n
         FROM project_files
         WHERE source_run_id = $1 AND project_id = $2 AND kind = 'generated_artifact' AND deleted_at IS NULL`,
        [missingInboxRunId, createdDefault.rows[0]?.id],
      );
      expect(missingFiles.rows[0]?.n).toBe("1");

      const preAuthTask = await client.query<{ team_id: string | null; project_id: string | null }>(
        `SELECT team_id, project_id FROM tasks WHERE id = $1`,
        [preAuthTaskId],
      );
      expect(preAuthTask.rows[0]?.team_id).toBe(missingInboxTeamId);
      expect(preAuthTask.rows[0]?.project_id).toBe(createdDefault.rows[0]?.id);

      const preAuthFiles = await client.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n
         FROM project_files
         WHERE source_run_id = $1 AND project_id = $2 AND kind = 'generated_artifact' AND deleted_at IS NULL`,
        [preAuthRunId, createdDefault.rows[0]?.id],
      );
      expect(preAuthFiles.rows[0]?.n).toBe("1");
    });
  });
});
