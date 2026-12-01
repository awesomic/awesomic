import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";

const available = await isDbReachable();
const up = await Bun.file("src/db/migrations/454-trial-confirmations.sql").text();
const followup = await Bun.file("src/db/migrations/455-trial-confirmation-replay.sql").text();

test.skipIf(!available)("upgrades the original table idempotently and removes sensitive replay fields", async () => {
  const client = await (await getTestPool()).connect();
  const schema = `trial454_${randomUUID().replaceAll("-", "")}`;
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}`);
    await client.query(
      "CREATE TABLE talent_trial_used_confirmations (token_hash TEXT PRIMARY KEY, expires_at TIMESTAMPTZ NOT NULL)",
    );
    await client.query(up);
    await client.query(up);
    await client.query(
      "INSERT INTO talent_trial_used_confirmations (token_hash, expires_at, result) VALUES ('hash', NOW(), $1::jsonb)",
      [JSON.stringify({ state: "requires_action", attempt: 1, client_secret: "secret", url: "https://checkout.test" })],
    );
    await client.query(followup);
    const row = await client.query("SELECT result FROM talent_trial_used_confirmations WHERE token_hash = 'hash'");
    expect(row.rows[0].result).toEqual({ state: "requires_action", attempt: 1 });
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});
