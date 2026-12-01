import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/453-talent-pack-direct-clock.sql").text();
const down = await Bun.file("src/db/migrations/453-talent-pack-direct-clock.down.sql").text();
const available = await isDbReachable();

describe("talent pack direct snapshot clock migration", () => {
  test.skipIf(!available)("gives a clock only to a row no event wrote, and rolls back", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `packs453_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}`);
      await client.query(
        "CREATE TABLE talent_pack_chats (buyer_user_id uuid, updated_at timestamptz NOT NULL, last_event_at timestamptz)",
      );
      // A row no event ever wrote: a direct answer wrote it, so its clock is that answer's.
      await client.query(
        "INSERT INTO talent_pack_chats VALUES (NULL, '2026-01-02T00:00:00Z', NULL), (NULL, '2026-01-02T00:00:00Z', '2026-01-01T00:00:00Z'), ($1, '2026-01-02T00:00:00Z', NULL)",
        [randomUUID()],
      );
      await client.query(up);
      await client.query(up);
      const result = await client.query(
        `SELECT buyer_user_id IS NULL AS no_buyer, last_direct_at IS NOT NULL AS has_clock,
                last_direct_at = updated_at AS protected, last_event_at IS NOT NULL AS had_event
           FROM talent_pack_chats ORDER BY had_event DESC, no_buyer DESC`,
      );
      // The row an event wrote keeps no clock: its updated_at is the event's arrival time, and a
      // clock made of it would reject every later event as older than an answer that never happened.
      expect(result.rows[0]).toMatchObject({ no_buyer: true, has_clock: false, had_event: true });
      // The row a direct answer wrote keeps it, so a delayed event cannot roll it back.
      expect(result.rows[1]).toMatchObject({ no_buyer: true, has_clock: true, protected: true, had_event: false });
      // A row with a buyer is ordered by the buyer's own reads.
      expect(result.rows[2]).toMatchObject({ no_buyer: false, has_clock: false, had_event: false });
      await client.query(down);
      const columns = await client.query(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'talent_pack_chats' AND column_name = 'last_direct_at'",
        [schema],
      );
      expect(columns.rowCount).toBe(0);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
