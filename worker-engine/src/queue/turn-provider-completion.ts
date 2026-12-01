/**
 * Commits the provider-complete boundary for one turn.
 *
 * Assistant text remains live on SSE while a provider is running, but it is
 * deliberately not durable until the adapter has reported `session.completed`.
 * This transaction then makes the final assistant reply and the existing
 * `settlement_pending` receipt one fact. A lost worker can therefore observe
 * either no durable reply (provider work was not authoritatively complete) or a
 * pending settlement (provider work is over); it cannot observe a reply with
 * neither truth.
 */

import { serializeJsonbContent } from "@/agent/transcript-media.ts";
import type { WorkspaceSettlementReceipt } from "@/agent/workspace-settlement-receipt.ts";
import type { PgPool } from "@/db/pool.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import { markTurnSettlementPending, saveTurnSettlementReceipt } from "./turn-settlement-store.ts";

export async function commitCompletedTurnProviderReply(input: {
  pool: PgPool;
  sessionId: string;
  turnId: string;
  messages: readonly AgentEventEnvelope[];
  receipt: WorkspaceSettlementReceipt;
  settlementHook?: (
    client: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
    assistantText: string,
  ) => Promise<string>;
}): Promise<void> {
  const client = await input.pool.connect();
  try {
    await client.query("BEGIN");
    let settledText: string | null = null;
    const last = input.messages.at(-1);
    const session = input.settlementHook
      ? await client.query<{ purpose: string }>("SELECT purpose FROM agent_sessions WHERE id = $1", [input.sessionId])
      : null;
    if (
      input.settlementHook &&
      session?.rows[0]?.purpose === "human_briefing" &&
      last?.role === "assistant" &&
      last.content &&
      typeof last.content === "object" &&
      "text" in last.content
    ) {
      const text = (last.content as { text?: unknown }).text;
      if (typeof text === "string") settledText = await input.settlementHook(client, text);
    }
    for (const message of input.messages) {
      await client.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, parent_id, subagent_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb,
                 (SELECT id FROM agent_messages WHERE id = $7::uuid), $8, $9)
         ON CONFLICT (session_id, seq) DO NOTHING`,
        [
          message.id,
          message.session_id,
          message.seq,
          message.role,
          message.message_type,
          serializeJsonbContent(
            message === last && settledText !== null && message.content && typeof message.content === "object"
              ? { ...message.content, text: settledText }
              : message.content,
          ),
          message.parent_id,
          message.subagent_id,
          message.created_at,
        ],
      );
    }
    const marked = await markTurnSettlementPending(client, { sessionId: input.sessionId, turnId: input.turnId });
    if (!marked) throw new Error("provider completion did not resolve a durable assistant reply");
    const persistedReceipt = await saveTurnSettlementReceipt(client, {
      sessionId: input.sessionId,
      turnId: input.turnId,
      receipt: input.receipt,
    });
    if (!persistedReceipt) throw new Error("provider completion did not persist a workspace receipt");
    const lastMessage = input.messages.at(-1);
    if (lastMessage) {
      await client.query(
        `UPDATE agent_sessions
            SET last_message_at = GREATEST(COALESCE(last_message_at, '-infinity'::timestamptz), $2::timestamptz),
                updated_at = NOW()
          WHERE id = $1`,
        [input.sessionId, lastMessage.created_at.toISOString()],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
