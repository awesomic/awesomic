import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/433-video-studio-settings.sql").text();
const down = await Bun.file("src/db/migrations/433-video-studio-settings.down.sql").text();
const available = await isDbReachable();

describe("video studio settings migration", () => {
  test.skipIf(!available)(
    "seeds one row that is off, allows only that row, records the admin without losing the row when they go, and rolls back",
    async () => {
      const pool = await getTestPool();
      const client = await pool.connect();
      const schema = `vidstudio430_${randomUUID().replaceAll("-", "")}`;
      try {
        await client.query("BEGIN");
        await client.query(`CREATE SCHEMA ${schema}`);
        await client.query(`SET LOCAL search_path TO ${schema}`);
        await client.query("CREATE TABLE users (id UUID PRIMARY KEY)");
        await client.query(up);
        // Re-running keeps the seed and any later change.
        await client.query(up);

        const seeded = await client.query(
          "SELECT id, video_studio_enabled, updated_by, updated_at IS NOT NULL AS has_updated_at FROM video_studio_settings",
        );
        expect(seeded.rows).toEqual([
          { id: true, video_studio_enabled: false, updated_by: null, has_updated_at: true },
        ]);

        // A single row: a second one, or one with id false, is refused.
        await client.query("SAVEPOINT second");
        await expect(client.query("INSERT INTO video_studio_settings (id) VALUES (true)")).rejects.toThrow(
          /video_studio_settings_pkey/,
        );
        await client.query("ROLLBACK TO SAVEPOINT second");
        await client.query("SAVEPOINT not_the_row");
        await expect(client.query("INSERT INTO video_studio_settings (id) VALUES (false)")).rejects.toThrow(
          /video_studio_settings_id_check/,
        );
        await client.query("ROLLBACK TO SAVEPOINT not_the_row");

        // The switch is never null.
        await client.query("SAVEPOINT null_switch");
        await expect(
          client.query("UPDATE video_studio_settings SET video_studio_enabled = NULL WHERE id"),
        ).rejects.toThrow(/video_studio_enabled/);
        await client.query("ROLLBACK TO SAVEPOINT null_switch");

        // Deleting the admin who flipped it keeps the row, and its state.
        const admin = randomUUID();
        await client.query("INSERT INTO users (id) VALUES ($1)", [admin]);
        await client.query("UPDATE video_studio_settings SET video_studio_enabled = true, updated_by = $1 WHERE id", [
          admin,
        ]);
        await client.query("DELETE FROM users WHERE id = $1", [admin]);
        const afterDelete = await client.query("SELECT video_studio_enabled, updated_by FROM video_studio_settings");
        expect(afterDelete.rows).toEqual([{ video_studio_enabled: true, updated_by: null }]);
        await client.query(up);
        expect((await client.query("SELECT video_studio_enabled FROM video_studio_settings")).rows).toEqual([
          { video_studio_enabled: true },
        ]);

        await client.query(down);
        await client.query(down);
        expect((await client.query("SELECT to_regclass('video_studio_settings') AS t")).rows).toEqual([{ t: null }]);
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    },
  );
});
