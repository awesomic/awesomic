import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import type { PgPool } from "@/db/pool.ts";
import { _resetTeamSecretKeyCacheForTests } from "@/secrets/team-secrets.ts";
import {
  markAwesomicDisconnected,
  markAwesomicHeartbeat,
  readAwesomicConnection,
  readAwesomicRefreshToken,
  saveAwesomicConnected,
  saveRotatedAwesomicRefreshToken,
} from "../connection-store.ts";

const DB_AVAILABLE = await isDbReachable();
const TEAM = "2d8e4f60-91ab-4c3d-b7e5-5f0a1c2d3e4f";
const KEY = "1".repeat(64);

describe.skipIf(!DB_AVAILABLE)("awesomic_connection store", () => {
  let pool: PgPool;
  let userId: string;
  const previousKey = process.env.SOMIC_SECRET_ENC_KEY;

  beforeEach(async () => {
    process.env.SOMIC_SECRET_ENC_KEY = KEY;
    _resetTeamSecretKeyCacheForTests();
    pool = await getTestPool();
    await pool.query("DELETE FROM awesomic_connection");
    userId = randomUUID();
    await pool.query("INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, 'Olena', 'x')", [
      userId,
      `olena-${userId}@example.test`,
    ]);
  });

  afterAll(async () => {
    await pool?.query("DELETE FROM awesomic_connection");
    process.env.SOMIC_SECRET_ENC_KEY = previousKey;
    _resetTeamSecretKeyCacheForTests();
  });

  test("the first read creates one pending row with a stable instance id", async () => {
    const first = await readAwesomicConnection(pool);
    const second = await readAwesomicConnection(pool);
    expect(first.status).toBe("pending");
    expect(second.instanceId).toBe(first.instanceId);
    expect((await pool.query("SELECT 1 FROM awesomic_connection")).rowCount).toBe(1);
  });

  test("a connected row stores the refresh token encrypted and reads it back", async () => {
    await readAwesomicConnection(pool);
    await saveAwesomicConnected(pool, {
      teamId: TEAM,
      oauthClientId: "dcr_client",
      refreshToken: "cr_refresh_secret",
      userId,
    });

    const raw = await pool.query<{ refresh_token_enc: string }>("SELECT refresh_token_enc FROM awesomic_connection");
    expect(raw.rows[0]?.refresh_token_enc).not.toContain("cr_refresh_secret");
    expect(await readAwesomicRefreshToken(pool)).toEqual({ clientId: "dcr_client", refreshToken: "cr_refresh_secret" });

    const connection = await readAwesomicConnection(pool);
    expect(connection).toMatchObject({ status: "connected", teamId: TEAM, oauthClientId: "dcr_client" });
    expect(connection.connectedBy?.name).toBe("Olena");

    await saveRotatedAwesomicRefreshToken(pool, "cr_refresh_next");
    expect((await readAwesomicRefreshToken(pool))?.refreshToken).toBe("cr_refresh_next");
    await markAwesomicHeartbeat(pool);
    expect((await readAwesomicConnection(pool)).lastHeartbeatAt).not.toBeNull();
  });

  test("disconnect drops the token and keeps the instance id", async () => {
    const { instanceId } = await readAwesomicConnection(pool);
    await saveAwesomicConnected(pool, {
      teamId: TEAM,
      oauthClientId: "dcr_client",
      refreshToken: "cr_refresh_secret",
      userId,
    });
    await markAwesomicDisconnected(pool);
    expect(await readAwesomicRefreshToken(pool)).toBeNull();
    expect(await readAwesomicConnection(pool)).toMatchObject({ status: "disconnected", instanceId, teamId: null });
  });

  test("a token the current key cannot read disconnects instead of failing every call", async () => {
    await readAwesomicConnection(pool);
    await saveAwesomicConnected(pool, {
      teamId: TEAM,
      oauthClientId: "dcr_client",
      refreshToken: "cr_refresh_secret",
      userId,
    });
    process.env.SOMIC_SECRET_ENC_KEY = "2".repeat(64);
    _resetTeamSecretKeyCacheForTests();
    expect(await readAwesomicRefreshToken(pool)).toBeNull();
    expect((await readAwesomicConnection(pool)).status).toBe("disconnected");
  });

  test("the table refuses a connected row without its token", async () => {
    await readAwesomicConnection(pool);
    await expect(pool.query("UPDATE awesomic_connection SET status = 'connected'")).rejects.toThrow();
  });
});
