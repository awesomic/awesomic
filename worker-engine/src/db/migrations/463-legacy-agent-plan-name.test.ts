import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/463-legacy-agent-plan-name.sql").text();
const down = await Bun.file("src/db/migrations/463-legacy-agent-plan-name.down.sql").text();
const available = await isDbReachable();

describe("legacy agent plan name migration", () => {
  test.skipIf(!available)("names only the old $20 tier Legacy, and rolls back", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `plans463_${randomUUID().replaceAll("-", "")}`;
    const names = async () =>
      (await client.query<{ id: string; name: string }>("SELECT id, name FROM subscription_plans ORDER BY id")).rows;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}`);
      await client.query("CREATE TABLE subscription_plans (id TEXT PRIMARY KEY, name TEXT NOT NULL)");
      await client.query(
        "INSERT INTO subscription_plans VALUES ('basic', 'Basic'), ('starter', 'Basic'), ('studio', 'Studio')",
      );
      await client.query(up);
      await client.query(up);
      expect(await names()).toEqual([
        { id: "basic", name: "Legacy" },
        { id: "starter", name: "Basic" },
        { id: "studio", name: "Studio" },
      ]);
      await client.query(down);
      expect(await names()).toEqual([
        { id: "basic", name: "Basic" },
        { id: "starter", name: "Basic" },
        { id: "studio", name: "Studio" },
      ]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
