import type { PgPool } from "@/db/pool.ts";
import type { ProjectEventBus } from "@/events/project-event-bus.ts";
import { createLogger } from "@/shared/logger.ts";
import type { RunStatus } from "@/shared/types/chat-v1.ts";
import {
  AGENT_TURN_FAILURE_CAUSES,
  type AgentEventEnvelope,
  type AgentSessionStatus,
  isAgentInterruptReason,
} from "@/shared/types/events.ts";

const log = createLogger("chat-run-summary");
export function mapRunState(
  status: AgentSessionStatus,
  pending: readonly string[],
  errorCause: string | null,
  interruptReason: string | null,
): { status: RunStatus; cause: string | null } {
  if (pending.length) return { status: "needs_input", cause: null };
  switch (status) {
    case "queued":
    case "running":
    case "compacting":
      return { status: "working", cause: null };
    case "error":
      return {
        status: "failed",
        cause: AGENT_TURN_FAILURE_CAUSES.find((cause) => cause === errorCause) ?? "unclassified",
      };
    case "interrupted":
      // A Studio cut (a release, a project computer restart) is not the person's Stop; its reason is the cause.
      return isAgentInterruptReason(interruptReason)
        ? { status: "failed", cause: interruptReason }
        : { status: "done", cause: "user_stop" };
    case "idle":
    case "awaiting_user":
    case "archived":
      return { status: "done", cause: null };
  }
}
interface Snapshot {
  task_id: string;
  parent_task_id: string | null;
  project_id: string | null;
  session_id: string;
  provider: string;
  model: string | null;
  status: AgentSessionStatus;
  pending: string[];
  cause: string | null;
  interrupt_reason: string | null;
  steps: number;
  author_id: string | null;
  started_at: Date;
  settled_at: Date;
}
const snapshotSql = `SELECT t.id AS task_id,t.parent_task_id,t.project_id,s.id AS session_id,
  s.provider,LEFT(s.requested_model,80) AS model,s.status,
  COALESCE(ARRAY(SELECT q.id FROM pending_agent_questions q WHERE q.session_id=s.id AND q.status='pending' ORDER BY q.created_at,q.id LIMIT 8),'{}'::uuid[]) AS pending,
  (SELECT m.content->>'cause_code' FROM agent_messages m WHERE m.session_id=s.id AND m.message_type='error' AND m.seq>COALESCE(turn.seq,0) ORDER BY m.seq DESC LIMIT 1) AS cause,
  (SELECT m.content->>'interrupt_reason' FROM agent_messages m WHERE m.session_id=s.id AND m.message_type='lifecycle' AND m.seq>COALESCE(turn.seq,0) ORDER BY m.seq DESC LIMIT 1) AS interrupt_reason,
  (SELECT count(*)::int FROM agent_messages m WHERE m.session_id=s.id AND m.message_type='tool_use' AND m.seq>COALESCE(turn.seq,0)) AS steps,
  (SELECT u.id FROM users u WHERE u.id::text=turn.author_id) AS author_id,
  COALESCE(turn.created_at,s.created_at) AS started_at,s.updated_at AS settled_at
  FROM agent_sessions s JOIN tasks t ON t.id=s.task_id
  LEFT JOIN LATERAL (SELECT m.seq,m.created_at,m.content->'author'->>'id' AS author_id
    FROM agent_messages m WHERE m.session_id=s.id AND m.role='user' AND m.message_type IN ('message','agent_answer') AND m.subagent_id IS NULL ORDER BY m.seq DESC LIMIT 1) turn ON true
  WHERE s.id=$1 AND s.status<>'archived' AND t.kind IN ('agent','thread') AND t.archived_at IS NULL`;

/** Canonical persisted-state snapshot. Advisory lock serializes sibling workers before reading state. */
export function createRunSummaryWriter(
  pool: PgPool,
  projectBus: Pick<ProjectEventBus, "publish">,
  now: () => number = Date.now,
  onChanged?: (chatId: string) => Promise<void>,
) {
  const eligibleSessions = new Map<string, Promise<boolean>>();
  const lastStepSnapshot = new Map<string, number>();
  const trailing = new Map<string, ReturnType<typeof setTimeout>>();
  function eligible(sessionId: string): Promise<boolean> {
    let cached = eligibleSessions.get(sessionId);
    if (!cached) {
      cached = pool
        .query<{ eligible: boolean }>(
          "SELECT EXISTS(SELECT 1 FROM agent_sessions s JOIN tasks t ON t.id=s.task_id WHERE s.id=$1 AND t.kind IN ('agent','thread')) AS eligible",
          [sessionId],
        )
        .then((r) => r.rows[0]?.eligible === true)
        .catch((error) => {
          eligibleSessions.delete(sessionId);
          throw error;
        });
      eligibleSessions.set(sessionId, cached);
      if (eligibleSessions.size > 10000) {
        const oldest = eligibleSessions.keys().next().value;
        if (oldest) {
          eligibleSessions.delete(oldest);
          lastStepSnapshot.delete(oldest);
          const pending = trailing.get(oldest);
          if (pending) clearTimeout(pending);
          trailing.delete(oldest);
        }
      }
    }
    return cached;
  }
  async function refresh(sessionId: string, mode: "live" | "backfill" = "live"): Promise<boolean> {
    const pending = trailing.get(sessionId);
    if (pending) clearTimeout(pending);
    trailing.delete(sessionId);
    const client = await pool.connect();
    let written: { rev: string | number } | undefined;
    let row: Snapshot | undefined;
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 47383))", [sessionId]);
      row = (await client.query<Snapshot>(snapshotSql, [sessionId])).rows[0];
      if (row) {
        const state = mapRunState(row.status, row.pending, row.cause, row.interrupt_reason);
        const conflict =
          mode === "backfill"
            ? "DO NOTHING"
            : `DO UPDATE SET
          session_id=EXCLUDED.session_id,agent_provider=EXCLUDED.agent_provider,agent_model=EXCLUDED.agent_model,
          status=EXCLUDED.status,cause=EXCLUDED.cause,steps=EXCLUDED.steps,pending_question_ids=EXCLUDED.pending_question_ids,
          turn_author_id=EXCLUDED.turn_author_id,started_at=EXCLUDED.started_at,settled_at=EXCLUDED.settled_at,
          updated_at=clock_timestamp(),rev=chat_run_summaries.rev+1
          WHERE (chat_run_summaries.session_id,chat_run_summaries.status,chat_run_summaries.cause,chat_run_summaries.pending_question_ids,
            chat_run_summaries.turn_author_id,chat_run_summaries.started_at,chat_run_summaries.agent_provider,chat_run_summaries.agent_model)
            IS DISTINCT FROM (EXCLUDED.session_id,EXCLUDED.status,EXCLUDED.cause,EXCLUDED.pending_question_ids,
              EXCLUDED.turn_author_id,EXCLUDED.started_at,EXCLUDED.agent_provider,EXCLUDED.agent_model)
          OR (chat_run_summaries.steps<>EXCLUDED.steps AND chat_run_summaries.updated_at<=clock_timestamp()-interval '2 seconds')`;
        written = (
          await client.query<{ rev: string | number }>(
            `INSERT INTO chat_run_summaries
          (task_id,session_id,agent_provider,agent_model,status,cause,steps,pending_question_ids,turn_author_id,started_at,settled_at,updated_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,clock_timestamp()) ON CONFLICT(task_id) ${conflict} RETURNING rev`,
            [
              row.task_id,
              row.session_id,
              row.provider,
              row.model,
              state.status,
              state.cause,
              row.steps,
              row.pending,
              row.author_id,
              row.started_at,
              state.status === "done" || state.status === "failed" ? row.settled_at : null,
            ],
          )
        ).rows[0];
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    if (written && row?.project_id && mode === "live")
      await projectBus.publish(row.project_id, {
        type: "thread_summary",
        payload: {
          task_id: row.task_id,
          ...(row.parent_task_id ? { parent_task_id: row.parent_task_id } : {}),
          rev: Number(written.rev),
        },
      });
    if (written && row && mode === "live") await onChanged?.(row.task_id);
    return Boolean(written);
  }
  return {
    refresh,
    async onPublish(event: AgentEventEnvelope): Promise<void> {
      if (!["lifecycle", "tool_use", "agent_question", "agent_answer", "error", "message"].includes(event.message_type))
        return;
      if (event.message_type === "message" && event.role !== "user") return;
      try {
        if (!(await eligible(event.session_id))) return;
        const time = now();
        // Tools change steps only. Urgent persisted-state hints always bypass this read throttle.
        const elapsed = time - (lastStepSnapshot.get(event.session_id) ?? -Infinity);
        if (event.message_type === "tool_use" && elapsed < 2000) {
          if (!trailing.has(event.session_id)) {
            const timer = setTimeout(() => {
              trailing.delete(event.session_id);
              lastStepSnapshot.set(event.session_id, now());
              void refresh(event.session_id).catch((error) =>
                log.warn("trailing summary update failed", { error: String(error) }),
              );
            }, 2000 - elapsed);
            timer.unref?.();
            trailing.set(event.session_id, timer);
          }
          return;
        }
        const pending = trailing.get(event.session_id);
        if (pending) {
          clearTimeout(pending);
          trailing.delete(event.session_id);
        }
        lastStepSnapshot.set(event.session_id, time);
        const changed = await refresh(event.session_id);
        if (
          onChanged &&
          !changed &&
          (event.message_type === "agent_question" || event.message_type === "agent_answer")
        ) {
          const chat = await pool.query<{ task_id: string }>("SELECT task_id FROM agent_sessions WHERE id=$1", [
            event.session_id,
          ]);
          if (chat.rows[0]) await onChanged?.(chat.rows[0].task_id);
        }
      } catch (error) {
        log.warn("run summary update failed", { session_id: event.session_id, error: String(error) });
      }
    },
  };
}
