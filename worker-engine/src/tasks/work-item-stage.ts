import type { PgPool } from "@/db/pool.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import { withWorkItemTransaction } from "./work-item-dual-write.ts";

/** Most recently hinted items kept per worker; older ones just get one more hint. */
const HINTED_VERSIONS_LIMIT = 5000;
/**
 * Persisted session state is authoritative; reordered hints cannot revive a settled turn.
 *
 * Every lifecycle event is published after its turn's write committed, and the
 * write that starts or settles a turn moves the chat's work item stage in that
 * same commit (#5115). `onWorkItemChanged` tells open task headers and boards to
 * re-read the item; without it they keep the stage they loaded.
 *
 * A turn emits several lifecycle events and most change nothing, while each hint
 * reaches every member who can see the item and reloads their board. So the hint
 * goes out only when the item's version moved since this worker last hinted it.
 * The memo is per process: a restart or a second worker costs at most one extra
 * hint, never a missed one.
 */
export function createWorkItemStageObserver(pool: PgPool, onWorkItemChanged?: (workItemId: string) => Promise<void>) {
  const hintedVersions = new Map<string, number>();
  const sending = new Map<string, { version: number; delivery: Promise<void> }>();
  return async (event: AgentEventEnvelope): Promise<void> => {
    if (event.message_type === "message" && event.role === "user" && event.subagent_id === null) {
      await pool.query(
        `WITH filled AS (UPDATE work_items w SET description=left(btrim(m.content->>'text'),20000),version=version+1
      FROM work_item_chats l JOIN agent_sessions s ON s.task_id=l.chat_id
      JOIN agent_messages m ON m.session_id=s.id WHERE l.work_item_id=w.id AND l.role='primary'
      AND l.unlinked_at IS NULL AND w.description IS NULL AND w.archived_at IS NULL
      AND NULLIF(btrim(m.content->>'text'),'') IS NOT NULL
      AND m.id=$1 AND m.role='user' AND m.message_type='message' AND m.subagent_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM agent_messages older JOIN agent_sessions os ON os.id=older.session_id
        WHERE os.task_id=s.task_id AND older.role='user' AND older.message_type='message' AND older.subagent_id IS NULL
        AND (older.created_at,older.id)<(m.created_at,m.id))
      RETURNING w.id,w.version,w.description)
      INSERT INTO work_item_events(work_item_id,type,version_after,after)
      SELECT id,'commented',version,jsonb_build_object('description',description) FROM filled`,
        [event.id],
      );
      return;
    }
    if (event.message_type !== "lifecycle") return;
    const workItem = await withWorkItemTransaction(pool, async (db) => {
      const locked = await db.query<{ id: string }>(
        `SELECT w.id FROM work_items w JOIN work_item_chats l ON l.work_item_id=w.id
        JOIN agent_sessions s ON s.task_id=l.chat_id WHERE s.id=$1 AND l.role='primary'
        AND l.unlinked_at IS NULL FOR UPDATE OF w`,
        [event.session_id],
      );
      await db.query(
        `WITH target AS (
 SELECT w.id,CASE WHEN s.status IN ('queued','running','compacting') THEN 'in_progress' ELSE 'needs_review' END AS stage
 FROM agent_sessions s JOIN tasks chat ON chat.id=s.task_id JOIN work_item_chats l ON l.chat_id=s.task_id AND l.role='primary' AND l.unlinked_at IS NULL
 JOIN work_items w ON w.id=l.work_item_id WHERE s.id=$1 AND w.archived_at IS NULL AND w.stage NOT IN ('done','on_hold') AND chat.status NOT IN ('completed','on_hold')
 AND NOT EXISTS(SELECT 1 FROM work_item_events e WHERE e.work_item_id=w.id AND e.source_chat_id IS NULL
   AND (e.after->'manual_fields' ? 'stage' OR (e.before ? 'stage' AND e.before->'stage' IS DISTINCT FROM e.after->'stage')))
 AND s.status IN ('queued','running','compacting','idle','awaiting_user','error','interrupted')
 AND NOT EXISTS(SELECT 1 FROM agent_sessions newer WHERE newer.task_id=s.task_id AND newer.created_at>s.created_at)
 ), changed AS (UPDATE work_items w SET stage=t.stage,completed_at=NULL,version=version+1 FROM target t
 WHERE w.id=t.id AND w.stage<>t.stage AND w.stage NOT IN ('done','on_hold') RETURNING w.id,w.version,w.stage)
 INSERT INTO work_item_events(work_item_id,type,version_after,after)
 SELECT id,'stage_changed',version,jsonb_build_object('stage',stage) FROM changed`,
        [event.session_id],
      );
      const id = locked.rows[0]?.id;
      if (!id) return null;
      const current = await db.query<{ version: number }>(
        "SELECT version FROM work_items WHERE id=$1 AND archived_at IS NULL",
        [id],
      );
      return current.rows[0] ? { id, version: current.rows[0].version } : null;
    });
    if (!workItem || !onWorkItemChanged) return;
    const { id, version } = workItem;
    // An overlapping event for the same change waits for that hint instead of repeating it;
    // if it failed, the first waiter to resume resends it and the others wait for that resend.
    for (let inFlight = sending.get(id); inFlight?.version === version; inFlight = sending.get(id)) {
      try {
        await inFlight.delivery;
        return;
      } catch {
        // That hint failed; look again for a resend already under way before sending one.
      }
    }
    if ((hintedVersions.get(id) ?? -1) >= version) return;
    const delivery = onWorkItemChanged(id);
    sending.set(id, { version, delivery });
    try {
      await delivery;
      // Remembered only once delivered, so a failed hint is retried by the next event.
      // Versions only grow, so a late older hint never hides a newer one.
      const remembered = Math.max(version, hintedVersions.get(id) ?? -1);
      hintedVersions.delete(id);
      hintedVersions.set(id, remembered);
      if (hintedVersions.size > HINTED_VERSIONS_LIMIT)
        hintedVersions.delete(hintedVersions.keys().next().value as string);
    } finally {
      if (sending.get(id)?.delivery === delivery) sending.delete(id);
    }
  };
}
