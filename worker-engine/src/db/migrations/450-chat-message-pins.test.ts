/**
 * Migration 450 — chat_messages.pinned_at / pinned_by and the pinned-list index.
 *
 * Both columns are nullable with no foreign key, the up script is replay-safe, the previous
 * release's metadata-only pin writes reach the columns, and the manual rollback drops only the
 * pin columns, their index, and the sync trigger.
 */

import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";
import { getColumnsByName } from "./migration-test-helpers.ts";

const dir = "src/db/migrations";
const UP = await Bun.file(`${dir}/450-chat-message-pins.sql`).text();
const DOWN = await Bun.file(`${dir}/450-chat-message-pins.down.sql`).text();
const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("migration 450 — chat message pins", () => {
  test("adds nullable pin columns and a partial index, replay-safe", async () => {
    const pool = await getTestPool();
    await pool.query(UP);
    await pool.query(UP);
    const columns = await getColumnsByName(pool, "chat_messages");
    expect(columns.get("pinned_at")).toEqual({ data_type: "timestamp with time zone", is_nullable: "YES" });
    expect(columns.get("pinned_by")).toEqual({ data_type: "uuid", is_nullable: "YES" });
    const index = await pool.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE tablename='chat_messages' AND indexname='chat_messages_pinned_idx'",
    );
    expect(index.rows[0]?.indexdef).toContain("WHERE (pinned_at IS NOT NULL)");
  });

  test("metadata pins are copied to the columns, kept for the previous release, and restored by the rollback", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(UP);
      const team = randomUUID(),
        chat = randomUUID(),
        by = randomUUID();
      await client.query("INSERT INTO teams(id,name,slug) VALUES($1::uuid,'Pins',$1::text)", [team]);
      await client.query("INSERT INTO users(id,email,name,team_id) VALUES($1,$2,'Pinner',$3)", [
        by,
        `${by}@test.local`,
        team,
      ]);
      await client.query("INSERT INTO tasks(id,team_id,kind,dm_key) VALUES($1,$2,'dm',$3)", [
        chat,
        team,
        `${randomUUID()}:${randomUUID()}`,
      ]);
      const pin = (byValue: string, at = "2026-11-04T10:00:00.000Z") => ({ pinned: { by: byValue, at } });
      const rows = [
        { id: randomUUID(), kind: "message", deleted: false, metadata: pin(by) },
        { id: randomUUID(), kind: "message", deleted: false, metadata: pin("not-a-uuid") },
        { id: randomUUID(), kind: "message", deleted: true, metadata: pin(by) },
        { id: randomUUID(), kind: "message", deleted: false, metadata: pin(by, "yesterday") },
        { id: randomUUID(), kind: "message", deleted: false, metadata: { other: 1 } },
      ];
      for (const row of rows)
        await client.query(
          `INSERT INTO chat_messages(id,task_id,kind,author_user_id,body,metadata,deleted_at) VALUES($1,$2,$3,$5,'x',$4,${row.deleted ? "now()" : "NULL"})`,
          [row.id, chat, row.kind, JSON.stringify(row.metadata), by],
        );
      await client.query(UP);
      const read = async (id: string) =>
        (
          await client.query<{ pinned_at: Date | null; pinned_by: string | null; metadata: Record<string, unknown> }>(
            "SELECT pinned_at,pinned_by,metadata FROM chat_messages WHERE id=$1",
            [id],
          )
        ).rows[0];
      const [kept, formerMember, deleted, badTime, untouched] = await Promise.all(rows.map((row) => read(row.id)));
      expect(kept?.pinned_at?.toISOString()).toBe("2026-11-04T10:00:00.000Z");
      expect(kept?.pinned_by).toBe(by);
      expect(formerMember?.pinned_at).not.toBeNull();
      expect(formerMember?.pinned_by).toBeNull();
      for (const row of [deleted, badTime]) expect(row?.pinned_at).toBeNull();
      // The previous release still reads the metadata pin, so the migration leaves it in place.
      expect(kept?.metadata).toEqual(rows[0]?.metadata);
      expect(untouched?.metadata).toEqual({ other: 1 });
      // Unpinned since (the writer clears both), then rolled back: every live pin returns to the metadata shape.
      // The rollback puts every live pin back into the metadata shape and loses none.
      await client.query(
        "UPDATE chat_messages SET pinned_at=NULL,pinned_by=NULL,metadata=metadata-'pinned' WHERE id=$1",
        [rows[1]?.id],
      );
      const fresh = randomUUID();
      await client.query(
        "INSERT INTO chat_messages(id,task_id,kind,author_user_id,body,pinned_at,pinned_by) VALUES($1,$2,'message',$3,'x','2026-11-05T09:30:00.123Z',$3)",
        [fresh, chat, by],
      );
      await client.query(DOWN);
      const after = async (id: string) =>
        (
          await client.query<{ pinned: unknown }>(
            "SELECT metadata->'pinned' AS pinned FROM chat_messages WHERE id=$1",
            [id],
          )
        ).rows[0]?.pinned ?? null;
      expect(await after(fresh)).toEqual({ by, at: "2026-11-05T09:30:00.123Z" });
      expect(await after(rows[0]?.id as string)).toEqual({ by, at: "2026-11-04T10:00:00.000Z" });
      expect(await after(rows[1]?.id as string)).toBeNull();
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  test("previous-release pins and unpins after the migration survive a redeploy", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(UP);
      const team = randomUUID(),
        chat = randomUUID(),
        by = randomUUID();
      await client.query("INSERT INTO teams(id,name,slug) VALUES($1::uuid,'Pins',$1::text)", [team]);
      await client.query("INSERT INTO users(id,email,name,team_id) VALUES($1,$2,'Pinner',$3)", [
        by,
        `${by}@test.local`,
        team,
      ]);
      await client.query("INSERT INTO tasks(id,team_id,kind,dm_key) VALUES($1,$2,'dm',$3)", [
        chat,
        team,
        `${randomUUID()}:${randomUUID()}`,
      ]);
      const [legacyPin, pinnedBefore, ownPin, deletedPin] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      for (const id of [legacyPin, ownPin, deletedPin])
        await client.query(
          "INSERT INTO chat_messages(id,task_id,kind,author_user_id,body) VALUES($1,$2,'message',$3,'x')",
          [id, chat, by],
        );
      await client.query(
        "INSERT INTO chat_messages(id,task_id,kind,author_user_id,body,pinned_at,pinned_by,metadata) VALUES($1,$2,'message',$3,'x','2026-11-04T10:00:00.000Z',$3,$4)",
        [pinnedBefore, chat, by, JSON.stringify({ pinned: { by, at: "2026-11-04T10:00:00.000Z" } })],
      );
      // The current writer pins with both columns and metadata; the trigger must keep its own time.
      await client.query(
        "UPDATE chat_messages SET pinned_at='2026-11-06T08:00:00.123456Z',pinned_by=$2::uuid,metadata=metadata||jsonb_build_object('pinned',jsonb_build_object('by',$2::text,'at','2026-11-06T08:00:00.123Z')) WHERE id=$1",
        [ownPin, by],
      );
      await client.query(
        "UPDATE chat_messages SET pinned_at='2026-11-04T11:00:00.000Z',pinned_by=$2::uuid,metadata=metadata||jsonb_build_object('pinned',jsonb_build_object('by',$2::text,'at','2026-11-04T11:00:00.000Z')) WHERE id=$1",
        [deletedPin, by],
      );
      // The previous release's exact writes (origin/main chat/messages.ts): pin, unpin, delete.
      await client.query(
        `UPDATE chat_messages SET metadata=metadata||jsonb_build_object('pinned',jsonb_build_object('by',$3::text,'at',to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))) WHERE id=$1 AND task_id=$2 AND kind='message' AND deleted_at IS NULL AND NOT (metadata ? 'pinned')`,
        [legacyPin, chat, by],
      );
      await client.query(
        "UPDATE chat_messages SET metadata=metadata-'pinned' WHERE id=$1 AND task_id=$2 AND kind='message'",
        [pinnedBefore, chat],
      );
      await client.query(
        "UPDATE chat_messages SET deleted_at=COALESCE(deleted_at,NOW()),body='',mentioned_user_ids='{}',metadata=metadata-'attachments'-'pinned' WHERE id=$1 AND task_id=$2",
        [deletedPin, chat],
      );
      // Redeploy: the runner skips the recorded migration; replaying it must not undo anything either.
      await client.query(UP);
      const read = async (id: string) =>
        (
          await client.query<{ pinned_at: Date | null; pinned_by: string | null; legacy_at: string | null }>(
            "SELECT pinned_at,pinned_by,metadata->'pinned'->>'at' AS legacy_at FROM chat_messages WHERE id=$1",
            [id],
          )
        ).rows[0];
      const legacy = await read(legacyPin);
      expect(legacy?.pinned_at?.toISOString()).toBe(legacy?.legacy_at ?? "missing");
      expect(legacy?.pinned_by).toBe(by);
      expect(await read(pinnedBefore)).toEqual({ pinned_at: null, pinned_by: null, legacy_at: null });
      expect(await read(deletedPin)).toEqual({ pinned_at: null, pinned_by: null, legacy_at: null });
      const own = (
        await client.query<{ at: string }>(
          "SELECT to_char(pinned_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US') AS at FROM chat_messages WHERE id=$1",
          [ownPin],
        )
      ).rows[0];
      expect(own?.at).toBe("2026-11-06T08:00:00.123456");
      // Edits that leave the metadata pin alone never touch the columns.
      await client.query("UPDATE chat_messages SET metadata=metadata||'{\"other\":1}'::jsonb WHERE id=$1", [ownPin]);
      expect((await read(ownPin))?.pinned_at?.toISOString()).toBe("2026-11-06T08:00:00.123Z");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  test("the rollback drops only the pin columns, index, and sync trigger", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(DOWN);
      const columns = await client.query<{ column_name: string }>(
        "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='chat_messages'",
      );
      const names = columns.rows.map((row) => row.column_name);
      expect(names).not.toContain("pinned_at");
      expect(names).not.toContain("pinned_by");
      expect(names).toEqual(expect.arrayContaining(["id", "task_id", "body", "reply_to_message_id", "deleted_at"]));
      const index = await client.query("SELECT 1 FROM pg_indexes WHERE indexname='chat_messages_pinned_idx'");
      expect(index.rows).toHaveLength(0);
      const trigger = await client.query(
        "SELECT 1 FROM pg_trigger WHERE tgname='trg_sync_chat_message_legacy_pin' UNION ALL SELECT 1 FROM pg_proc WHERE proname='sync_chat_message_legacy_pin'",
      );
      expect(trigger.rows).toHaveLength(0);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
