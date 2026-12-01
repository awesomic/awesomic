import { createHash, randomUUID } from "node:crypto";
import type { PgPool } from "@/db/pool.ts";
import { insertCloudRunnerProjectRuntimeTarget } from "@/modules/projects/index.ts";
import { WorkerError } from "@/shared/index.ts";
import { createNativeProjectWithWorkspaceRollout } from "@/workspace-rollout/workspace-project-rollout-state.ts";

export const TRANSFER_MAX_PROJECTS = 10;
export const TRANSFER_MAX_MEMORY_SAVES = 20;
export const TRANSFER_MAX_EXTERNAL_BYTES = 200_000;
const MAX_NAME_CHARACTERS = 120;
const MAX_PURPOSE_CHARACTERS = 1_000;

/** Server-owned public transfer failures; proxy code may safely expose these codes. */
export class TransferPublicError extends WorkerError {
  readonly transferPublicError = true;
  readonly publicCode: string;

  constructor(publicCode: string) {
    super(publicCode, publicCode, 400);
    this.name = "TransferPublicError";
    this.publicCode = publicCode;
  }
}

export interface TransferProjectInput {
  name: unknown;
  purpose?: unknown;
  sourceKey: unknown;
}

export interface TransferMemoryProvenance {
  actionId: string;
  teamId: string;
  sourceMessageId: string;
  sourceMessageKey: string;
}

export type TransferProjectResult = {
  project: { id: string; name: string; description: string | null };
  created: boolean;
};

type TransferActionRow = {
  id: string;
  user_id: string;
  team_id: string;
  source_message_id: string | null;
  source_message_key: string;
  source_digest: string;
  projects_authorized: boolean;
  created_at: string;
};

export interface TransferJobResult {
  actionId: string;
  taskId: string;
  sessionId: string;
  messageId: string;
  reused: boolean;
  queued: boolean;
}

function boundedText(value: unknown, field: "name" | "purpose", max: number): string | null {
  if (value == null && field === "purpose") return null;
  if (typeof value !== "string") throw new Error(`transfer_project_${field}_invalid`);
  const normalized = Array.from(value.normalize("NFKC"), (character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127 ? " " : character;
  })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) {
    if (field === "purpose") return null;
    throw new Error("transfer_project_name_invalid");
  }
  if (Array.from(normalized).length > max) throw new Error(`transfer_project_${field}_too_large`);
  return normalized;
}

function normalizeSourceKey(value: unknown): string {
  if (typeof value !== "string") throw new Error("transfer_project_source_key_invalid");
  const normalized = value
    .normalize("NFKC")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 128)
    .replace(/-+$/g, "");
  if (!normalized) throw new Error("transfer_project_source_key_invalid");
  return normalized;
}

export function normalizeTransferProjectInput(input: TransferProjectInput) {
  const name = boundedText(input.name, "name", MAX_NAME_CHARACTERS);
  if (name === null) throw new Error("transfer_project_name_invalid");
  return {
    name,
    purpose: boundedText(input.purpose, "purpose", MAX_PURPOSE_CHARACTERS),
    sourceKey: normalizeSourceKey(input.sourceKey),
  };
}

function normalizeExternalContent(value: unknown): string {
  if (typeof value !== "string") throw new Error("transfer_source_invalid");
  const normalized = value.replace(/\r\n?/g, "\n").trim();
  const bytes = new TextEncoder().encode(normalized).byteLength;
  if (bytes < 1 || bytes > TRANSFER_MAX_EXTERNAL_BYTES) throw new Error("transfer_source_invalid");
  return normalized;
}

function slugify(name: string): string {
  const value = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 52)
    .replace(/-+$/g, "");
  return value || "imported-project";
}

export function transferMemorySourceKey(actionId: string, content: string): string {
  return createHash("sha256").update(actionId).update("\0").update(content).digest("hex").slice(0, 32);
}

export function createProjectTransferService(pool: PgPool) {
  async function createTransferJob(input: {
    userId: string;
    teamId: string;
    externalContent: unknown;
    includeProjects: boolean;
    executionContext: Readonly<Record<string, unknown>>;
  }): Promise<Omit<TransferJobResult, "queued">> {
    const externalContent = normalizeExternalContent(input.externalContent);
    const sourceDigest = createHash("sha256").update(externalContent).digest("hex");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const member = await client.query("SELECT 1 FROM memberships WHERE user_id = $1 AND team_id = $2 FOR UPDATE", [
        input.userId,
        input.teamId,
      ]);
      if (!member.rows[0]) throw new Error("transfer_action_unauthorized");

      const taskId = randomUUID();
      const sessionId = randomUUID();
      const messageId = randomUUID();
      const inserted = await client.query<{
        id: string;
        task_id: string | null;
        session_id: string | null;
        source_message_id: string | null;
        inserted: boolean;
      }>(
        `INSERT INTO memory_transfer_actions (
           user_id, team_id, source_message_id, source_message_key, source_digest,
           external_content, projects_authorized, project_id, task_id, session_id, include_projects
         ) VALUES ($1, $2, NULL, $5, $3, $4, $6, NULL, NULL, NULL, $6)
         ON CONFLICT (user_id, team_id, source_digest, include_projects)
         DO UPDATE SET user_id = EXCLUDED.user_id
         RETURNING id, task_id, session_id, source_message_id, (xmax = 0) AS inserted`,
        [input.userId, input.teamId, sourceDigest, externalContent, messageId, input.includeProjects],
      );
      const action = inserted.rows[0];
      if (!action) throw new Error("transfer_action_create_failed");
      if (!action.inserted) {
        await client.query("COMMIT");
        if (!action.task_id || !action.session_id || !action.source_message_id)
          throw new Error("transfer_action_incomplete");
        return {
          actionId: action.id,
          taskId: action.task_id,
          sessionId: action.session_id,
          messageId: action.source_message_id,
          reused: true,
        };
      }

      await client.query(
        "INSERT INTO tasks (id, title, team_id, created_by, project_id, agent_provider) VALUES ($1, 'AI transfer', NULL, $2, NULL, 'cursor')",
        [taskId, input.userId],
      );
      await client.query(
        "INSERT INTO agent_sessions (id, task_id, provider, status, cwd_path) VALUES ($1, $2, 'cursor', 'idle', $3)",
        // Projectless transfer turns still use the task workspace contract:
        // resolveClaimedWorkspaceMode keys the private root by task id.
        [sessionId, taskId, `/tmp/${taskId}`],
      );
      await client.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, 1, 'user', 'message', $3)`,
        [
          messageId,
          sessionId,
          JSON.stringify({
            type: "message",
            role: "user",
            text: input.includeProjects ? "Transfer my Memory and projects." : "Transfer my Memory.",
            author: { id: input.userId },
            source_kind: "transfer_action",
            executionContext: input.executionContext,
          }),
        ],
      );
      await client.query(
        `UPDATE memory_transfer_actions
            SET source_message_id = $2, source_message_key = $2, project_id = NULL, task_id = $3, session_id = $4
          WHERE id = $1`,
        [action.id, messageId, taskId, sessionId],
      );
      await client.query(
        "INSERT INTO memory_transfer_outbox (action_id, task_id, session_id, message_id) VALUES ($1, $2, $3, $4)",
        [action.id, taskId, sessionId, messageId],
      );
      await client.query("COMMIT");
      return { actionId: action.id, taskId, sessionId, messageId, reused: false };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async function dispatchTransferJob(
    actionId: string,
    enqueue: (input: { sessionId: string; taskId: string; messageId: string }) => Promise<unknown>,
  ): Promise<boolean> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const row = await client.query<{ task_id: string; session_id: string; message_id: string }>(
        `SELECT task_id, session_id, message_id
           FROM memory_transfer_outbox
          WHERE action_id = $1 AND queued_at IS NULL
          FOR UPDATE`,
        [actionId],
      );
      const pending = row.rows[0];
      if (!pending) {
        await client.query("COMMIT");
        return false;
      }

      // Serialize concurrent dispatchers on the durable outbox row. Redis
      // enqueue is independently idempotent by message id, covering a process
      // loss after enqueue but before this transaction commits.
      await enqueue({ sessionId: pending.session_id, taskId: pending.task_id, messageId: pending.message_id });
      await client.query(
        "UPDATE memory_transfer_outbox SET queued_at = NOW() WHERE action_id = $1 AND queued_at IS NULL",
        [actionId],
      );
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async function createProject(input: {
    transferActionId: string;
    userId: string;
    teamId: string;
    sourceMessageKey: string;
    name: unknown;
    purpose?: unknown;
    sourceKey: unknown;
  }) {
    const normalized = normalizeTransferProjectInput({
      name: input.name,
      purpose: input.purpose,
      sourceKey: input.sourceKey,
    });
    return createNativeProjectWithWorkspaceRollout<TransferProjectResult>(pool, async (client) => {
      const action = await client.query<TransferActionRow>(
        `SELECT a.id, a.user_id, a.team_id, a.source_message_id, a.source_message_key,
                a.source_digest, a.projects_authorized, a.created_at
           FROM memory_transfer_actions a
           JOIN memberships member ON member.user_id = a.user_id AND member.team_id = a.team_id
           JOIN agent_messages msg ON msg.id = a.source_message_id
           JOIN agent_sessions session ON session.id = msg.session_id
           JOIN tasks task ON task.id = session.task_id
          WHERE a.id = $1 AND a.user_id = $2 AND a.team_id = $3
            AND a.source_message_key = $4 AND a.projects_authorized = TRUE
            AND a.session_id = session.id AND a.task_id = task.id AND task.project_id IS NULL
            AND task.created_by = a.user_id AND task.team_id IS NULL
            AND msg.role = 'user' AND msg.message_type = 'message'
            AND msg.content->>'type' = 'message' AND msg.content->>'role' = 'user'
            AND msg.content->'author'->>'id' = a.user_id::text
          FOR UPDATE OF a`,
        [input.transferActionId, input.userId, input.teamId, input.sourceMessageKey],
      );
      const authority = action.rows[0];
      if (!authority) throw new Error("transfer_action_unauthorized");
      const existing = await client.query<{ id: string; name: string; description: string | null }>(
        `SELECT p.id, p.name, p.description
           FROM project_creation_provenance provenance
           JOIN projects p ON p.id = provenance.project_id
          WHERE provenance.transfer_action_id = $1 AND provenance.source_key = $2`,
        [authority.id, normalized.sourceKey],
      );
      const prior = existing.rows[0];
      if (prior) return { created: false as const, value: { project: prior, created: false } };

      const count = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
           FROM project_creation_provenance
          WHERE transfer_action_id = $1`,
        [authority.id],
      );
      if (Number.parseInt(count.rows[0]?.count ?? "0", 10) >= TRANSFER_MAX_PROJECTS) {
        throw new TransferPublicError("transfer_project_limit_exceeded");
      }

      const baseSlug = slugify(normalized.name);
      for (let index = 0; index < 50; index++) {
        const suffix = index === 0 ? "" : `-${index + 1}`;
        const candidate = `${baseSlug.slice(0, 60 - suffix.length)}${suffix}`;
        await client.query("SAVEPOINT transfer_project_slug");
        try {
          const inserted = await client.query<{ id: string; name: string; description: string | null }>(
            `INSERT INTO projects (
               team_id, name, slug, description, visibility, default_access,
               workspace_model_enabled, created_by
             ) VALUES ($1, $2, $3, $4, 'private', 'view', TRUE, $5)
             RETURNING id, name, description`,
            [input.teamId, normalized.name, candidate, normalized.purpose, input.userId],
          );
          const project = inserted.rows[0];
          if (!project) throw new Error("transfer_project_create_failed");
          await insertCloudRunnerProjectRuntimeTarget(client, project.id);
          await client.query(
            `INSERT INTO project_creation_provenance (
               project_id, transfer_action_id, user_id, team_id,
               source_message_id, source_message_key, source_key
             ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [
              project.id,
              authority.id,
              authority.user_id,
              authority.team_id,
              authority.source_message_id,
              authority.source_message_key,
              normalized.sourceKey,
            ],
          );
          await client.query("RELEASE SAVEPOINT transfer_project_slug");
          return { projectId: project.id, created: true as const, value: { project, created: true } };
        } catch (error) {
          await client.query("ROLLBACK TO SAVEPOINT transfer_project_slug");
          if (error && typeof error === "object" && "code" in error && error.code === "23505") continue;
          throw error;
        }
      }
      throw new Error("transfer_project_slug_unavailable");
    });
  }

  return {
    createTransferJob,
    dispatchTransferJob,
    createProject,
  };
}
