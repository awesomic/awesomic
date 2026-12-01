import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { RUNTIME_TOKEN_AUDIENCES } from "@/runtime/runtime-wire.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const audiencesIn = (sql: string): string[] =>
  [...(/CHECK \(audience IN \(([^)]*)\)\)/.exec(sql)?.[1] ?? "").matchAll(/'([^']+)'/g)].map((m) => m[1] as string);

const DB_REACHABLE = await isDbReachable();
const up = readFileSync(new URL("./492-runtime-tokens-browse-audience.sql", import.meta.url), "utf8");
const down = readFileSync(new URL("./492-runtime-tokens-browse-audience.down.sql", import.meta.url), "utf8");

describe("492 runtime browse audience migration", () => {
  test("admits exactly the runtime audiences the worker issues", () => {
    expect(audiencesIn(up).sort()).toEqual([...RUNTIME_TOKEN_AUDIENCES].sort());
    expect(audiencesIn(up)).toContain("browser.browse");
  });

  test("down migration deletes browse tokens before restoring the narrower constraint", () => {
    expect(down.indexOf("DELETE FROM runtime_tokens WHERE audience = 'browser.browse'")).toBeLessThan(
      down.indexOf("ADD CONSTRAINT"),
    );
    expect(audiencesIn(down)).not.toContain("browser.browse");
    expect(audiencesIn(down)).toHaveLength(RUNTIME_TOKEN_AUDIENCES.length - 1);
  });

  test.skipIf(!DB_REACHABLE)("applies and makes browser.browse an accepted CHECK value", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `runtime_browse_492_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}, public`);
      await client.query(
        "CREATE TABLE runtime_tokens (audience TEXT NOT NULL CONSTRAINT runtime_tokens_audience_check CHECK (audience IN ('llm.openai')))",
      );
      await client.query(up);
      await client.query("INSERT INTO runtime_tokens (audience) VALUES ('browser.browse')");
      await client.query(down);
      expect((await client.query("SELECT 1 FROM runtime_tokens")).rowCount).toBe(0);
      await client.query("SAVEPOINT rejected");
      await expect(client.query("INSERT INTO runtime_tokens (audience) VALUES ('browser.browse')")).rejects.toThrow(
        /runtime_tokens_audience_check/,
      );
      await client.query("ROLLBACK TO SAVEPOINT rejected");
      await client.query(up);
      await client.query("INSERT INTO runtime_tokens (audience) VALUES ('browser.browse')");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
