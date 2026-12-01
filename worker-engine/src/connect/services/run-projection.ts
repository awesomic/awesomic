import {
  STUDIO_PROVIDER_BILLING_EXHAUSTED_CAUSE,
  STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE,
} from "@/agent/provider-auth/studio-provider-billing.ts";
import { isWorkspacePlatformPath } from "@/agent/workspace-platform-files.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { legacyTaskKindSql } from "@/projects/chat-access.ts";
import { authorizeTaskAccess } from "@/projects/collaboration.ts";
import type { AgentSessionStatus } from "@/shared/types/events.ts";
import { connectFileKind, type ProjectFileRow, UNTRUSTED_CONTENT_PREAMBLE } from "../dto.ts";
import { connectNotFound } from "../errors.ts";
import type { ExternalPrincipal } from "../principal.ts";
import { scrubConnectTokens } from "../scrub.ts";
import { connectVisibleProjectPathSql } from "./project-files.ts";

export type ProjectionResult = {
  status: PublicAgentRunStatus;
  elapsed_seconds: number;
  latest_activity: string | null;
  final_message: string | null;
  changed_files?: ChangedFile[];
  outcome?: "completed" | "failed" | "cancelled";
  reason?: string;
  note?: string;
  studio_url: string;
  next_step: string;
  untrusted: true;
  preamble: typeof UNTRUSTED_CONTENT_PREAMBLE;
};
export type ChangedFile = {
  file_id: string;
  path: string;
  kind: ReturnType<typeof connectFileKind>;
  studio_url: string;
};
export type TargetRunRow = {
  message_id: string;
  task_id: string;
  session_id: string;
  seq: string;
  message_created_at: Date | string;
  // Kept as Postgres text: a JS Date drops microseconds and breaks the tuple comparisons below.
  session_created_at: string;
  session_updated_at: Date | string;
  session_status: string;
  created_by: string | null;
  team_id: string | null;
  project_id: string | null;
  access_project_id: string;
  project_kind: string;
  latest_message_id: string;
};
export type PublicAgentRunStatus =
  | "queued"
  | "running"
  | "needs_input"
  | "completed"
  | "failed"
  | "cancelled"
  | "superseded";

export class RunProjection {
  constructor(
    private readonly pool: PgPool,
    private readonly loadActor: (principal: ExternalPrincipal) => Promise<{ ctx: AuthContext }>,
    private readonly now: () => Date,
  ) {}
  async readMarker(principal: ExternalPrincipal, agentRunId: string): Promise<TargetRunRow> {
    const result = await this.pool.query<TargetRunRow>(
      `SELECT message.id::text AS message_id, session.task_id::text, session.id::text AS session_id,
              message.seq::text, message.created_at AS message_created_at, session.created_at::text AS session_created_at, session.updated_at AS session_updated_at,
              session.status AS session_status, task.created_by::text, task.team_id::text, task.project_id::text,
              resolved_project.id::text AS access_project_id, resolved_project.kind AS project_kind, latest_message.id::text AS latest_message_id
         FROM agent_messages message JOIN agent_sessions session ON session.id = message.session_id JOIN (SELECT * FROM tasks task WHERE ${legacyTaskKindSql("task")}) task ON task.id = session.task_id
         LEFT JOIN projects direct_project ON direct_project.id = task.project_id
         LEFT JOIN projects inbox_project ON task.project_id IS NULL AND inbox_project.team_id = task.team_id AND inbox_project.kind = 'inbox' AND inbox_project.status = 'active'
         JOIN projects resolved_project ON resolved_project.id = COALESCE(direct_project.id, inbox_project.id) AND resolved_project.status = 'active'
         JOIN LATERAL (SELECT candidate.id FROM agent_messages candidate JOIN agent_sessions candidate_session ON candidate_session.id = candidate.session_id
            WHERE candidate_session.task_id = task.id ORDER BY candidate_session.created_at DESC, candidate_session.id DESC, candidate.seq DESC, candidate.id DESC LIMIT 1) latest_message ON TRUE
        WHERE message.id = $1 AND message.role = 'user' AND message.message_type = 'message' AND task.archived_at IS NULL`,
      [agentRunId],
    );
    const target = result.rows[0];
    if (!target) throw connectNotFound();
    const actor = await this.loadActor(principal);
    if (
      target.project_kind === "inbox"
        ? target.created_by !== principal.userId
        : !(await authorizeTaskAccess(
            this.pool,
            {
              id: target.task_id,
              createdBy: target.created_by,
              teamId: target.team_id,
              projectId: target.access_project_id,
            },
            actor.ctx,
            "view",
          ))
    )
      throw connectNotFound();
    return target;
  }
  async read(target: TargetRunRow): Promise<ProjectionResult> {
    const boundary = await this.pool.query<{
      next_session_created_at: string | null;
      next_session_id: string | null;
      next_seq: string | null;
      next_id: string | null;
      next_message_created_at: Date | string | null;
    }>(
      `SELECT later.session_created_at::text AS next_session_created_at, later.session_id::text AS next_session_id, later.seq::text AS next_seq, later.id::text AS next_id, later.message_created_at AS next_message_created_at FROM (
           SELECT message.id, message.seq, message.created_at AS message_created_at, session.id AS session_id, session.created_at AS session_created_at FROM agent_messages message JOIN agent_sessions session ON session.id = message.session_id WHERE session.task_id = $1 AND message.role = 'user' AND message.message_type = 'message' AND (session.created_at, session.id, message.seq, message.id) > ($2::timestamptz, $3::uuid, $4::bigint, $5::uuid) ORDER BY session.created_at, session.id, message.seq, message.id LIMIT 1) later`,
      [target.task_id, target.session_created_at, target.session_id, target.seq, target.message_id],
    );
    const next = boundary.rows[0];
    const messages = await this.pool.query<{
      role: string;
      message_type: string;
      text: string | null;
      cause_code: string | null;
      created_at: Date | string;
    }>(
      `SELECT recent.role, recent.message_type, recent.text, recent.cause_code, recent.created_at FROM (SELECT message.role, message.message_type, CASE WHEN jsonb_typeof(message.content) = 'object' THEN COALESCE(message.content->>'text', message.content->>'message', message.content->>'error') WHEN jsonb_typeof(message.content) = 'string' THEN message.content #>> '{}' ELSE NULL END AS text, CASE WHEN jsonb_typeof(message.content) = 'object' THEN message.content->>'cause_code' ELSE NULL END AS cause_code, message.created_at, session.created_at AS session_created_at, session.id AS session_id, message.seq, message.id FROM agent_messages message JOIN agent_sessions session ON session.id = message.session_id WHERE session.task_id = $1 AND (session.created_at, session.id, message.seq, message.id) > ($2::timestamptz, $3::uuid, $4::bigint, $5::uuid) AND ($6::timestamptz IS NULL OR (session.created_at, session.id, message.seq, message.id) < ($6::timestamptz, $7::uuid, $8::bigint, $9::uuid)) AND (message.role IN ('assistant', 'system') OR message.message_type = 'error') ORDER BY session.created_at DESC, session.id DESC, message.seq DESC, message.id DESC LIMIT 64) recent ORDER BY recent.session_created_at, recent.session_id, recent.seq, recent.id`,
      [
        target.task_id,
        target.session_created_at,
        target.session_id,
        target.seq,
        target.message_id,
        next?.next_session_created_at ?? null,
        next?.next_session_id ?? null,
        next?.next_seq ?? null,
        next?.next_id ?? null,
      ],
    );
    const assistant = messages.rows.filter((row) => row.role === "assistant" && row.message_type === "message");
    const latest = assistant.at(-1);
    const reasonRow = [...messages.rows]
      .reverse()
      .find((row) => row.message_type === "error" && Boolean(row.text?.trim()));
    const mapped = mapAgentRunStatus({
      isLatest: !next,
      sessionStatus: target.session_status,
      hasAssistant: assistant.length > 0,
      hasError: reasonRow !== undefined,
    });
    const terminal = !["queued", "running"].includes(mapped.status);
    const end = terminal
      ? new Date(latest?.created_at ?? reasonRow?.created_at ?? target.session_updated_at)
      : this.now();
    const url = `/tasks/${target.task_id}`;
    const elapsed = Math.max(0, Math.floor((end.getTime() - new Date(target.message_created_at).getTime()) / 1000));
    const result: ProjectionResult = {
      status: mapped.status,
      elapsed_seconds: elapsed,
      latest_activity: lastLine(latest?.text ?? ""),
      final_message:
        bounded(
          assistant
            .map((row) => row.text ?? "")
            .filter(Boolean)
            .join("\n"),
          4000,
        ) || null,
      ...(mapped.outcome ? { outcome: mapped.outcome } : {}),
      ...(mapped.status === "failed"
        ? { reason: bounded(runFailureReason(reasonRow), 500) }
        : mapped.reason
          ? { reason: mapped.reason }
          : {}),
      ...(!next ? {} : { note: "A newer message followed this run." }),
      studio_url: url,
      next_step: nextStep(mapped.status, url, elapsed),
      untrusted: true,
      preamble: UNTRUSTED_CONTENT_PREAMBLE,
    };
    if (["completed", "failed", "cancelled", "superseded"].includes(mapped.status) && target.project_id)
      result.changed_files = await this.changedFiles(
        target.project_id,
        new Date(target.message_created_at),
        next?.next_message_created_at ? new Date(next.next_message_created_at) : null,
      );
    return result;
  }
  private async changedFiles(projectId: string, since: Date, before: Date | null): Promise<ChangedFile[]> {
    const path = "(CASE WHEN folder.path IS NULL THEN file.name ELSE folder.path || '/' || file.name END)";
    const result = await this.pool.query<ProjectFileRow>(
      `WITH RECURSIVE folders AS (SELECT id, parent_folder_id, name::text AS path FROM project_folders WHERE project_id = $1 AND parent_folder_id IS NULL AND deleted_at IS NULL UNION ALL SELECT child.id, child.parent_folder_id, (parent.path || '/' || child.name)::text FROM project_folders child JOIN folders parent ON parent.id = child.parent_folder_id WHERE child.project_id = $1 AND child.deleted_at IS NULL) SELECT file.id::text, file.project_id::text, file.kind AS persisted_kind, file.name, CASE WHEN folder.path IS NULL THEN file.name ELSE folder.path || '/' || file.name END AS path, file.mime_type, file.size_bytes, file.updated_at FROM project_files file LEFT JOIN folders folder ON folder.id = file.parent_folder_id WHERE file.project_id = $1 AND file.deleted_at IS NULL AND file.upload_status = 'active' AND (EXISTS (SELECT 1 FROM project_file_versions version WHERE version.file_id = file.id AND version.created_at >= $2 AND ($3::timestamptz IS NULL OR version.created_at < $3)) OR (NOT EXISTS (SELECT 1 FROM project_file_versions version WHERE version.file_id = file.id) AND file.updated_at >= $2 AND ($3::timestamptz IS NULL OR file.updated_at < $3))) AND ${connectVisibleProjectPathSql(path)} ORDER BY file.updated_at DESC, file.id DESC LIMIT 10`,
      [projectId, since, before],
    );
    return result.rows
      .filter((row) => !isWorkspacePlatformPath(row.path))
      .map((row) => ({
        file_id: row.id,
        path: row.path,
        kind: connectFileKind(row),
        studio_url: `/projects/${projectId}/files`,
      }));
  }
}

function bounded(value: string, max: number): string {
  return Array.from(scrubConnectTokens(value)).slice(0, max).join("");
}
function lastLine(value: string): string | null {
  const line = bounded(value, 20000)
    .split(/\r?\n/)
    .map((v) => v.trim())
    .filter(Boolean)
    .at(-1);
  return line ? Array.from(line).slice(0, 200).join("") : null;
}
function nextStep(status: PublicAgentRunStatus, url: string, elapsed: number): string {
  if (status === "queued" || status === "running")
    return elapsed >= 600
      ? `Call get_agent_run again with wait_seconds=25. If the user doesn't need to wait, share ${url} and stop polling.`
      : "Call get_agent_run again with wait_seconds=25.";
  if (status === "needs_input")
    return `Studio asked the user a question in the chat: ${url}. Ask the user, then answer with send_chat_message, or tell them to answer in Studio. Do not poll again.`;
  return "Do not poll again.";
}
/**
 * The reason an external client reads for a failed run. When Studio's own
 * provider account ran out, the stored row keeps the provider's "Credit balance
 * is too low" for admins; a client would pass that on as the person's own
 * billing problem, so it reads the chat's public copy instead.
 */
export function runFailureReason(row: { text: string | null; cause_code: string | null } | undefined): string {
  if (row?.cause_code === STUDIO_PROVIDER_BILLING_EXHAUSTED_CAUSE) return STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE;
  return row?.text ?? "The run was interrupted before it finished.";
}

export function mapAgentRunStatus(input: {
  isLatest: boolean;
  sessionStatus: string | null;
  hasAssistant: boolean;
  hasError?: boolean;
}): { status: PublicAgentRunStatus; outcome?: "completed" | "failed" | "cancelled"; reason?: string } {
  if (!input.isLatest) {
    if (input.hasError) return { status: "failed", outcome: "failed" };
    if (input.hasAssistant) return { status: "completed", outcome: "completed" };
    if (input.sessionStatus === "interrupted" || input.sessionStatus === "archived")
      return { status: "cancelled", outcome: "cancelled" };
    return { status: "superseded" };
  }
  if (!(AGENT_SESSION_STATUSES as readonly (string | null)[]).includes(input.sessionStatus))
    return { status: "failed", reason: input.sessionStatus ? "unknown state" : "no run recorded" };
  switch (input.sessionStatus) {
    case "queued":
      return { status: "queued" };
    case "running":
    case "compacting":
      return { status: "running", ...(input.sessionStatus === "compacting" ? { reason: "compacting context" } : {}) };
    case "awaiting_user":
      return { status: "needs_input" };
    case "idle":
      return input.hasAssistant ? { status: "completed" } : { status: "failed", reason: "no response recorded" };
    case "error":
      return { status: "failed" };
    case "interrupted":
      return { status: "cancelled" };
    case "archived":
      return { status: "cancelled", reason: "chat archived" };
    default:
      return { status: "failed", reason: "unknown state" };
  }
}

export function runMarkerKey(target: TargetRunRow): string {
  return [target.session_status, new Date(target.session_updated_at).toISOString(), target.latest_message_id].join(":");
}
const AGENT_SESSION_STATUSES = [
  "idle",
  "queued",
  "running",
  "awaiting_user",
  "compacting",
  "interrupted",
  "error",
  "archived",
] as const satisfies readonly AgentSessionStatus[];
