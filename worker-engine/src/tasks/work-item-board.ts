import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { type AgentTaskProjection, projectAgentTaskToHomeCard } from "@/marketplace/home-projection.ts";
import type { HomeTaskCard } from "@/marketplace/types.ts";
import { chatVisibleToUserSql } from "@/projects/chat-access.ts";
import { HUMAN_ASSIGNEE_KINDS_SQL } from "./work-item-assignee-sql.ts";
import { workItemVisibleToUserSql } from "./work-item-visibility.ts";

type BoardRow = { card: HomeTaskCard; total: number; column: string };

/**
 * Union legacy Marketplace/held cards with canonical tasks before bounded per-column paging.
 * A task linked to the Marketplace is shown only by its Marketplace card, as with the flag off:
 * matched by Studio id or, for a task the Marketplace created, by its hash; an unlisted one (archived) is hidden.
 * Paging runs on sort keys alone (`keys`), and the full card is built for page rows only.
 */
export async function readWorkItemBoard(
  pool: Pick<PgPool, "connect">,
  ctx: AuthContext,
  external: HomeTaskCard[],
  selected: string | null,
  offset: number,
  size: number,
  source: string | null,
  /** Flag-off agent/assigned cards: a migrated task nobody re-staged reads exactly as it did with the flag off. */
  legacy: HomeTaskCard[] = [],
) {
  // JIT off: the plan's cost estimate crosses `jit_above_cost`, and Production spent ~6 s compiling a
  // query that runs in ~100 ms. `SET LOCAL` ends with this transaction, so the pool keeps its default.
  const client = await pool.connect();
  let result: { rows: BoardRow[] };
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL jit = off");
    result = await client.query<BoardRow>(
      `WITH legacy AS MATERIALIZED (
 SELECT DISTINCT ON (l.value->>'id') l.value->>'id' AS id,l.value AS card
 FROM jsonb_array_elements($8::jsonb) WITH ORDINALITY AS l(value,ord) ORDER BY l.value->>'id',l.ord
 ), visible AS MATERIALIZED (
 SELECT wi.id,wi.stage,wi.updated_at,wi.assignee_kind,wi.title,p.name AS project_name,links.n,links.activity,links.primary_id,links.unread,
 (SELECT mt.hash FROM marketplace_tasks mt WHERE mt.task_id=links.primary_id) AS marketplace_hash
 FROM work_items wi JOIN projects p ON p.id=wi.project_id
 LEFT JOIN LATERAL (SELECT COUNT(*) AS n,MAX(t.last_activity_at) AS activity,
 (array_agg(wic.chat_id) FILTER(WHERE wic.role='primary'))[1] AS primary_id,
 BOOL_OR(t.last_activity_at>COALESCE(rr.last_read_activity_at,'epoch'::timestamptz)) AS unread
 FROM work_item_chats wic JOIN tasks t ON t.id=wic.chat_id
 LEFT JOIN chat_read_receipts rr ON rr.task_id=t.id AND rr.user_id=$1
 WHERE wic.work_item_id=wi.id AND wic.unlinked_at IS NULL AND t.archived_at IS NULL AND ${chatVisibleToUserSql("t", "$1")} ) links ON true
 WHERE wi.team_id=$2 AND wi.archived_at IS NULL AND ${workItemVisibleToUserSql("wi", "$1")}
 ), keys AS MATERIALIZED (
 SELECT wi.id::text AS id,wi.id AS wi_id,wi.project_name,COALESCE(wi.n,0) AS n,wi.primary_id,wi.marketplace_hash,lc.card AS lc_card,
 manual.stage AS manual_stage,manual.assignee AS manual_assignee,COALESCE(wi.unread,false) AS unread,
 CASE WHEN lc.card IS NOT NULL AND NOT manual.stage THEN lc.card->>'column' ELSE CASE wi.stage WHEN 'done' THEN 'done' WHEN 'blocked' THEN 'on_hold' WHEN 'on_hold' THEN 'on_hold' ELSE 'active' END END AS col,
 CASE WHEN lc.card IS NOT NULL AND NOT manual.stage THEN COALESCE((lc.card->>'needs_you')::boolean,false) ELSE wi.stage='needs_review' END AS needs_you,
 COALESCE(lc.card->'last_activity_at',to_jsonb(COALESCE(wi.activity,wi.updated_at))) AS last_activity_at,
 CASE WHEN lc.card IS NOT NULL AND NOT manual.assignee THEN lc.card->>'source' WHEN wi.assignee_kind IN ${HUMAN_ASSIGNEE_KINDS_SQL} THEN 'human' ELSE 'agent' END AS source,
 CASE WHEN wi.title='Untitled task' AND lc.card IS NOT NULL THEN lc.card->>'title' ELSE wi.title END AS title
 FROM visible wi LEFT JOIN legacy lc ON lc.id=wi.primary_id::text
 -- Manual flags change only a card with a legacy twin, so the rest skip the event read.
 LEFT JOIN LATERAL (SELECT COALESCE(BOOL_OR(e.after->'manual_fields' ? 'stage'),false) AS stage,
 COALESCE(BOOL_OR(e.after->'manual_fields' ? 'assignee'),false) AS assignee
 FROM work_item_events e WHERE lc.card IS NOT NULL AND e.work_item_id=wi.id AND e.source_chat_id IS NULL) manual ON true
 ), external_raw AS (SELECT value->>'id' AS id,value->>'column' AS col,value AS card FROM jsonb_array_elements($3::jsonb)),
 -- Chat-id or hash match as two equality joins; unique indexes keep one match per card.
 matched AS (
 SELECT e.id AS ext_id,c.id,c.title FROM external_raw e JOIN keys c ON c.primary_id::text=e.id
 UNION ALL SELECT e.id,c.id,c.title FROM external_raw e JOIN keys c ON c.marketplace_hash=e.id AND c.primary_id::text IS DISTINCT FROM e.id
 ), external AS (
 SELECT m.id,e.col,e.card || jsonb_build_object('title',m.title) AS card FROM external_raw e JOIN matched m ON m.ext_id=e.id
 UNION ALL SELECT e.id,e.col,e.card FROM external_raw e WHERE NOT EXISTS(SELECT 1 FROM matched m WHERE m.ext_id=e.id)
 ), combined AS (
 SELECT c.id,c.col,NULL::jsonb AS card,c.needs_you,c.unread,c.last_activity_at,c.source,c.wi_id,c.title,c.project_name,c.lc_card,c.manual_stage,c.manual_assignee,c.n,c.primary_id FROM keys c
 WHERE c.marketplace_hash IS NULL AND NOT EXISTS(SELECT 1 FROM external e WHERE e.id=c.id)
 -- Done ranks a Marketplace card by its own unread (the badge still shows Studio's too): the Marketplace
 -- sends Done one ranked slice at a time, so both sides must rank it on the same key.
 UNION ALL SELECT x.id,x.col,x.card,(x.card->>'needs_you')::boolean,CASE WHEN x.col='done' THEN x.own_unread ELSE (x.card->>'unread')::boolean END,x.card->'last_activity_at',x.card->>'source',
 NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL FROM (
 SELECT e.id,e.col,COALESCE((e.card->>'unread')::boolean,false) AS own_unread,e.card || CASE WHEN c.id IS NOT NULL THEN jsonb_build_object('chat_count',c.n,'primary_chat_id',c.primary_id,'project_name',COALESCE(e.card->'project_name',to_jsonb(c.project_name)),'unread',COALESCE((e.card->>'unread')::boolean,false) OR c.unread) ELSE '{}'::jsonb END AS card
 FROM external e LEFT JOIN keys c ON c.id=e.id) x
 ), ranked AS (SELECT *,COUNT(*) OVER(PARTITION BY col)::int AS total,
 ROW_NUMBER() OVER(PARTITION BY col ORDER BY CASE WHEN needs_you THEN 0 WHEN unread THEN 1 ELSE 2 END,(last_activity_at#>>'{}')::timestamptz DESC,id DESC) AS rn
 FROM combined WHERE ($7::text IS NULL OR source=$7)),
 page AS MATERIALIZED (SELECT * FROM ranked WHERE rn>CASE WHEN col=$4 THEN $5::int ELSE 0 END AND rn<=CASE WHEN col=$4 THEN $5::int ELSE 0 END+$6::int)
 SELECT card,col AS column,total FROM (
 SELECT pg.card,pg.col,pg.total,pg.rn FROM page pg WHERE pg.card IS NOT NULL
 UNION ALL SELECT jsonb_build_object('id',wi.id,'title',k.title,'project_id',wi.project_id,'project_name',k.project_name,
 'source',k.source,'column',k.col,'source_status',wi.stage,'attention_reason',NULL,'needs_you',k.needs_you,'last_activity_at',k.last_activity_at,
 'legacy_card',k.lc_card,'manual_stage',k.manual_stage,'manual_assignee',k.manual_assignee,
 'excerpt',COALESCE(wi.description,''),'unread',k.unread,'participants','[]'::jsonb,'canonical_assignee',jsonb_build_object('kind',wi.assignee_kind,'id',wi.assignee_user_id,'provider',wi.agent_provider,'talent_id',wi.preferred_talent_id,'name',(SELECT u.name FROM users u WHERE u.id=wi.assignee_user_id),'avatar_url',(SELECT u.avatar_url FROM users u WHERE u.id=wi.assignee_user_id)),'legacy_primary',primary_chat.task,'children','[]'::jsonb,'hold',NULL,
 'chat_count',k.n,'primary_chat_id',k.primary_id),k.col,k.total,k.rn
 FROM page k JOIN work_items wi ON wi.id=k.wi_id
 LEFT JOIN LATERAL (SELECT to_jsonb(t) || jsonb_build_object('brief',COALESCE(wi.description,''), 'read_activity_at',rr.last_read_activity_at,
 'agent_session',(SELECT jsonb_build_object('provider',s.provider,'status',s.status) FROM agent_sessions s WHERE s.task_id=t.id AND s.status<>'archived' ORDER BY s.created_at DESC LIMIT 1),
 'assignee',(SELECT jsonb_build_object('id',u.id,'name',u.name,'avatar_url',u.avatar_url) FROM users u WHERE u.id=t.assigned_to),
 'created_by_user',(SELECT jsonb_build_object('id',u.id,'name',u.name,'avatar_url',u.avatar_url) FROM users u WHERE u.id=t.created_by),
 'viewer_is_creator',t.created_by=$1,'viewer_is_assignee',t.assigned_to=$1) AS task
 FROM tasks t LEFT JOIN chat_read_receipts rr ON rr.task_id=t.id AND rr.user_id=$1 WHERE t.id=k.primary_id AND ${chatVisibleToUserSql("t", "$1")}
 -- LIMIT keeps this per page row: flattened, Postgres may build the chat JSON for every task first.
 LIMIT 1) primary_chat ON true
 WHERE k.card IS NULL
 ) board ORDER BY col,rn`,
      [
        ctx.userId,
        ctx.teamId,
        JSON.stringify([...new Map(external.map((c) => [c.id, c])).values()]),
        selected,
        offset,
        size,
        source,
        JSON.stringify(legacy),
      ],
    );
    await client.query("COMMIT");
  } catch (error) {
    // A connection that cannot roll back is broken: release it with the error so the pool drops it.
    const rollbackError = await client.query("ROLLBACK").then(
      () => undefined,
      (failure: unknown) => (failure instanceof Error ? failure : new Error(String(failure))),
    );
    client.release(rollbackError);
    throw error;
  }
  client.release();
  return result.rows.map((row) => {
    const {
      legacy_primary: primary,
      canonical_assignee: assignee,
      legacy_card: legacyCard,
      manual_stage: manualStage,
      manual_assignee: manualAssignee,
      ...card
    } = row.card as HomeTaskCard & {
      legacy_card?: HomeTaskCard | null;
      manual_stage?: boolean;
      manual_assignee?: boolean;
      legacy_primary?: AgentTaskProjection;
      canonical_assignee?: {
        kind: string | null;
        id: string | null;
        provider: string | null;
        talent_id: string | null;
        name: string | null;
        avatar_url: string | null;
      };
    };
    if (legacyCard && !manualStage) {
      card.source_status = legacyCard.source_status;
      card.attention_reason = legacyCard.attention_reason;
      if (legacyCard.hold) card.hold = legacyCard.hold;
      // The column above came from the same card, so its planning badge comes with it (AWE-246).
      if (legacyCard.planning) card.planning = legacyCard.planning;
    }
    if (legacyCard && !manualAssignee) {
      card.participants = legacyCard.participants;
    } else if (assignee?.kind === "person" || (assignee?.kind === "talent" && assignee.id)) {
      card.participants = [
        {
          kind: "teammate",
          id: assignee.id ?? "unassigned",
          name: assignee.name ?? "Teammate",
          avatar_url: assignee.avatar_url,
          state: "assigned",
        },
      ];
      if (primary && assignee.id)
        card.participants = projectAgentTaskToHomeCard({
          ...primary,
          assigned_to: assignee.id,
          assignee: { id: assignee.id, name: assignee.name, avatar_url: assignee.avatar_url },
          viewer_is_assignee: assignee.id === ctx.userId,
        }).participants;
    } else if (assignee?.kind === "talent" || assignee?.kind === "match") {
      // Only a task nothing has sent to the Marketplace lands here: a briefing, held or Marketplace task
      // comes as its own external card and replaces this row. Nobody is on it or searching for it yet, so
      // the card says "No talent yet" rather than claiming a search, or keeping a teammate it moved off.
      card.participants = [];
    } else if (primary) {
      const legacy = projectAgentTaskToHomeCard(
        assignee?.kind === "agent" && assignee.provider
          ? {
              ...primary,
              assigned_to: null,
              assignee: null,
              agent_session: { provider: assignee.provider, status: primary.agent_session?.status ?? primary.status },
            }
          : primary,
      );
      card.participants = legacy.participants;
    }
    return { ...row, card };
  });
}
