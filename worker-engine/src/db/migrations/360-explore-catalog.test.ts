import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/360-explore-catalog.sql").text();
const down = await Bun.file("src/db/migrations/360-explore-catalog.down.sql").text();
const DB_REACHABLE = await isDbReachable();

async function rejects(client: PgClient, sql: string, values: unknown[] = []): Promise<boolean> {
  await client.query("SAVEPOINT attempt");
  try {
    await client.query(sql, values);
    await client.query("RELEASE SAVEPOINT attempt");
    return false;
  } catch {
    await client.query("ROLLBACK TO SAVEPOINT attempt");
    return true;
  }
}

async function exists(client: PgClient, relation: string): Promise<boolean> {
  return (await client.query(`SELECT to_regclass($1) AS name`, [relation])).rows[0]?.name !== null;
}

async function skillColumns(client: PgClient): Promise<number> {
  const result = await client.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_name = 'skills' AND column_name IN ('kind', 'cover_url', 'cover_poster_url')`,
  );
  return result.rowCount ?? 0;
}

describe("360 explore catalog migration", () => {
  test("keeps activity metadata-only and removes dependent rows before restoring each constraint", () => {
    expect(up).not.toMatch(/arguments|payload|message_content|response/);
    expect(down.indexOf("DELETE FROM gallery_media_optimize_jobs WHERE skill_id")).toBeLessThan(
      down.indexOf("SET NOT NULL"),
    );
    expect(down.indexOf("DROP TABLE IF EXISTS app_call_log")).toBeLessThan(down.indexOf("user_app_scopes"));
    expect(down.indexOf("DELETE FROM content_reports")).toBeLessThan(
      down.indexOf("ADD CONSTRAINT content_reports_target_type_check"),
    );
    expect(down.indexOf("DELETE FROM skill_bindings")).toBeLessThan(
      down.indexOf("ADD CONSTRAINT skill_bindings_scope_type_check"),
    );
  });

  test.skipIf(!DB_REACHABLE)("rolls back fully, then re-applies with every shape enforced", async () => {
    const client = await (await getTestPool()).connect();
    try {
      await client.query("BEGIN");
      await client.query(down);
      for (const table of ["explore_featured", "user_app_scopes", "app_call_log"]) {
        expect(await exists(client, table)).toBe(false);
      }
      expect(await skillColumns(client)).toBe(0);
      await client.query(up);
      await client.query(up);
      expect(await skillColumns(client)).toBe(3);

      const featured = "INSERT INTO explore_featured (item_type, item_ref, position) VALUES ($1, $2, 0)";
      expect(await rejects(client, featured, ["agent", "claude"])).toBe(false);
      expect(await rejects(client, featured, ["template", "x"])).toBe(true);

      const skillId = randomUUID();
      const insertSkill = `INSERT INTO skills (id, slug, name, description, category, source_kind, kind)
                           VALUES ($1, $2, 'Cover', 'Cover test', 'Brand Kit', 'manual', $3)`;
      expect(await rejects(client, insertSkill, [randomUUID(), `t-${skillId}`, "template"])).toBe(true);
      expect(await rejects(client, insertSkill, [skillId, `cover-${skillId}`, "prompt"])).toBe(false);

      // One owner per job, one job per skill cover, gone with the skill.
      const itemId = randomUUID();
      await client.query(`INSERT INTO gallery_items (id, title) VALUES ($1, 'Media')`, [itemId]);
      const cover = `/skills/${skillId}/cover/${randomUUID()}.mp4`;
      const insertJob = `INSERT INTO gallery_media_optimize_jobs (gallery_item_id, skill_id, media_column, source_url)
                         VALUES ($1, $2, $3, $4)`;
      expect(await rejects(client, insertJob, [itemId, skillId, "cover_url", cover])).toBe(true);
      expect(await rejects(client, insertJob, [null, null, "cover_url", cover])).toBe(true);
      expect(await rejects(client, insertJob, [null, skillId, "poster_url", cover])).toBe(true);
      expect(await rejects(client, insertJob, [null, skillId, "cover_url", cover])).toBe(false);
      expect(await rejects(client, insertJob, [null, skillId, "cover_url", cover])).toBe(true);
      expect(await rejects(client, insertJob, [itemId, null, "submitted_url", "/trends/x"])).toBe(false);
      await client.query(`DELETE FROM skills WHERE id = $1`, [skillId]);
      expect(
        (await client.query(`SELECT 1 FROM gallery_media_optimize_jobs WHERE source_url = $1`, [cover])).rowCount,
      ).toBe(0);

      // One author-bound scope per connection; scopes and activity go with the connection.
      const user = (
        await client.query<{ id: string }>("INSERT INTO users (email) VALUES ($1) RETURNING id", [`${skillId}@t.local`])
      ).rows[0]?.id;
      const toolkit = `t${skillId.slice(0, 8)}`;
      await client.query(
        `INSERT INTO app_catalog (toolkit, name, logo_url, connect_kind) VALUES ($1, 'T', '', 'oauth')`,
        [toolkit],
      );
      const connection = (
        await client.query<{ id: string }>(
          "INSERT INTO user_app_connections (user_id, toolkit, status) VALUES ($1, $2, 'active') RETURNING id",
          [user, toolkit],
        )
      ).rows[0]?.id;
      const insertScope = `INSERT INTO user_app_scopes (connection_id, user_id, toolkit, scope_type, scope_id)
                           VALUES ($1, $2, $3, $4, $5)`;
      expect(await rejects(client, insertScope, [connection, user, toolkit, "project", randomUUID()])).toBe(false);
      expect(await rejects(client, insertScope, [connection, user, toolkit, "team", randomUUID()])).toBe(true);
      const insertLog = `INSERT INTO app_call_log (connection_id, user_id, toolkit, tool_slug, status, duration_ms)
                         VALUES ($1, $2, $3, 'search', $4, $5)`;
      expect(await rejects(client, insertLog, [connection, user, toolkit, "ok", 25])).toBe(false);
      expect(await rejects(client, insertLog, [connection, user, toolkit, "pending", -1])).toBe(true);
      const report = `INSERT INTO content_reports (reporter_id, target_type, target_id, reason) VALUES ($1, $2, $3, 'spam')`;
      expect(await rejects(client, report, [user, "skill", randomUUID()])).toBe(false);
      expect(await rejects(client, report, [user, "template", randomUUID()])).toBe(true);
      await client.query("DELETE FROM user_app_connections WHERE id = $1", [connection]);
      expect((await client.query("SELECT 1 FROM user_app_scopes WHERE user_id = $1", [user])).rowCount).toBe(0);
      expect((await client.query("SELECT 1 FROM app_call_log WHERE user_id = $1", [user])).rowCount).toBe(0);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });
});
