import type { PgPool } from "@/db/pool.ts";
import { owedProjectChatDeliverySql } from "@/projects/project-chat-delivery-input.ts";
import {
  mediaPolicyField,
  type ProjectChatsTurnQueue,
  reconcileQueuedProjectChatPosts,
} from "@/projects/project-chats.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("project-chats-delivery-reconciler");
const DEFAULT_INTERVAL_MS = 30_000;
const BATCH_SIZE = 50;

function isStopGeneration(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export interface ProjectChatsDeliveryReconciler {
  runOnce(): Promise<number>;
  start(): void;
  stop(): Promise<void>;
}

/**
 * Drains note-backed project-chat deliveries that committed before Redis was
 * reachable. The note carries a stable queue id, so every scan is safe to
 * repeat while the queue's own idempotency guard prevents duplicate jobs. It
 * also re-queues posts queued behind a busy chat's turn whose job was lost
 * before the worker wrote their note (`reconcileQueuedProjectChatPosts`).
 */
export function createProjectChatsDeliveryReconciler(input: {
  pool: PgPool;
  queue: ProjectChatsTurnQueue;
  intervalMs?: number;
}): ProjectChatsDeliveryReconciler {
  let timer: ReturnType<typeof setInterval> | null = null;
  let running: Promise<number> | null = null;

  const runOnce = async (): Promise<number> => {
    if (running) return running;
    running = (async () => {
      const result = await input.pool.query<{
        session_id: string;
        task_id: string;
        destination_turn_id: string;
        text: string;
        author_id: string | null;
        author_name: string | null;
        accepted_at_stop_generation: unknown;
        payer_team_id: string | null;
        studio_media_policy: unknown;
      }>(
        `SELECT am.session_id, s.task_id,
                am.content->'agentPost'->>'destinationTurnId' AS destination_turn_id,
                am.content->>'text' AS text,
                am.content->'agentPost'->'requestedBy'->>'id' AS author_id,
                am.content->'agentPost'->'requestedBy'->>'name' AS author_name,
                am.content->'agentPost'->'acceptedAtStopGeneration' AS accepted_at_stop_generation,
                am.content->'agentPost'->>'payerTeamId' AS payer_team_id,
                src.content->'executionContext'->'studioMediaPolicy' AS studio_media_policy
           FROM agent_sessions s JOIN agent_messages am ON am.session_id = s.id
           -- The source turn's own media fact, as the direct post would have carried it.
           LEFT JOIN agent_messages src
             ON src.id = CASE WHEN am.content->'agentPost'->>'sourceMessageId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                              THEN (am.content->'agentPost'->>'sourceMessageId')::uuid END
            AND src.role = 'user'
            AND src.content->'author'->>'id' = am.content->'agentPost'->'requestedBy'->>'id'
            AND EXISTS (SELECT 1 FROM agent_sessions ss
                         WHERE ss.id = src.session_id
                           AND ss.task_id::text = am.content->'agentPost'->>'sourceTaskId')
          WHERE ${owedProjectChatDeliverySql("am", "s")}
          ORDER BY am.created_at ASC, am.seq ASC
          LIMIT $1`,
        [BATCH_SIZE],
      );

      let enqueued = 0;
      for (const row of result.rows) {
        try {
          await input.queue.enqueueAgentTurn({
            sessionId: row.session_id,
            taskId: row.task_id,
            messageId: row.destination_turn_id,
            queuedUserMessage: row.text,
            queuedUserAuthor: {
              id: row.author_id ?? "",
              email: "",
              name: row.author_name?.trim() || "A teammate",
              avatarUrl: null,
            },
            // The person who asked sends the post's turn and pays for it, as when it was first queued.
            ...(row.author_id ? { actorUserId: row.author_id } : {}),
            ...(row.payer_team_id ? { payerTeamId: row.payer_team_id } : {}),
            projectChatDeliveryDepth: 1,
            // The Stop count the note was admitted at; a note without one keeps the old rule.
            ...(isStopGeneration(row.accepted_at_stop_generation)
              ? { acceptedAtStopGeneration: row.accepted_at_stop_generation }
              : {}),
            ...mediaPolicyField(row.studio_media_policy ?? undefined),
          });
          enqueued += 1;
        } catch (error) {
          log.warn("project chat delivery enqueue retry failed", {
            task_id: row.task_id,
            message_id: row.destination_turn_id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      try {
        enqueued += await reconcileQueuedProjectChatPosts(input.pool, { queue: input.queue });
      } catch (error) {
        log.warn("queued project chat posts were not reconciled", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return enqueued;
    })()
      .catch((error) => {
        log.warn("project chat delivery reconciliation failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        return 0;
      })
      .finally(() => {
        running = null;
      });
    return running;
  };

  return {
    runOnce,
    start() {
      if (timer) return;
      void runOnce();
      timer = setInterval(() => void runOnce(), input.intervalMs ?? DEFAULT_INTERVAL_MS);
      timer.unref?.();
    },
    async stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      await running;
    },
  };
}
