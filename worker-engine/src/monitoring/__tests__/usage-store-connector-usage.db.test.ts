/**
 * DB-backed proof that connected-app usage bills like image/video usage:
 * idempotent on its own index, billed to the payer the call names (the turn
 * author and the chat's team the balance check read, never the chat owner or
 * whoever settles the chat next), kept after its chat is gone, and reported as
 * its own "Apps" bucket in every per-kind aggregate so the buckets still add
 * up to the total. Skipped when no test DB is reachable.
 */

import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PgPool } from "@/db/pool.ts";
import { getTestPool, isDbReachable, type PgClient, withTx } from "../../__tests__/setup.ts";
import {
  type ConnectorUsageCharge,
  connectorUsageIdempotencyKey,
  insertConnectorUsage,
} from "../connector-usage-store.ts";
import { createUsageStore, type InsertUsageParams } from "../usage-store.ts";

const DB_AVAILABLE = await isDbReachable();

interface Seed {
  teamId: string;
  ownerId: string;
  actorId: string;
  sessionId: string;
}

async function seed(client: PgClient): Promise<Seed> {
  const teamId = randomUUID();
  const ownerId = randomUUID();
  const actorId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'apps-usage', $2)`, [teamId, `apps-${teamId}`]);
  for (const userId of [ownerId, actorId]) {
    await client.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'apps', $3)`, [
      userId,
      `apps-${userId}@test.local`,
      teamId,
    ]);
  }
  await client.query(`INSERT INTO tasks (id, team_id, created_by, title) VALUES ($1, $2, $3, 'apps')`, [
    taskId,
    teamId,
    ownerId,
  ]);
  await client.query(`INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'claude', '/tmp')`, [
    sessionId,
    taskId,
  ]);
  return { teamId, ownerId, actorId, sessionId };
}

function appUsage(seeded: Seed, overrides: Partial<ConnectorUsageCharge> = {}): ConnectorUsageCharge {
  return {
    sessionId: seeded.sessionId,
    userId: seeded.actorId,
    teamId: seeded.teamId,
    model: "composio:call:gmail:GMAIL_FETCH_EMAILS",
    costUsd: 0.0005,
    idempotencyKey: connectorUsageIdempotencyKey(`composio:${randomUUID()}`),
    ...overrides,
  };
}

async function rows(client: PgClient, sessionId: string) {
  const { rows } = await client.query<{
    type: string;
    user_id: string;
    team_id: string | null;
    model: string;
    cost_usd: string;
    idempotency_key: string | null;
  }>(
    `SELECT type, user_id, team_id, model, cost_usd::text, idempotency_key
       FROM usage_records WHERE session_id = $1 ORDER BY recorded_at, type`,
    [sessionId],
  );
  return rows;
}

const asPool = (client: PgClient) => client as unknown as PgPool;

describe.skipIf(!DB_AVAILABLE)("usage store: connector_usage (db)", () => {
  test("bills one app charge once however often it is recorded", async () => {
    await withTx(await getTestPool(), async (client) => {
      const seeded = await seed(client);
      const usage = appUsage(seeded);

      expect(await insertConnectorUsage(client, usage)).toBe(true);
      expect(await insertConnectorUsage(client, usage)).toBe(false);
      // A second write naming another payer for the same call changes nothing.
      expect(await insertConnectorUsage(client, { ...usage, userId: seeded.ownerId })).toBe(false);

      const recorded = await rows(client, seeded.sessionId);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({
        type: "connector_usage",
        user_id: seeded.actorId,
        model: "composio:call:gmail:GMAIL_FETCH_EMAILS",
        idempotency_key: usage.idempotencyKey,
      });
    });
  });

  test("bills the payer the call names, never the chat's owner; a team-less payer is personal", async () => {
    await withTx(await getTestPool(), async (client) => {
      const seeded = await seed(client);

      await insertConnectorUsage(client, appUsage(seeded));
      await insertConnectorUsage(client, appUsage(seeded, { teamId: null, model: "composio:connect:gmail" }));

      const recorded = await rows(client, seeded.sessionId);
      expect(recorded.map((row) => [row.model, row.user_id, row.team_id])).toEqual([
        ["composio:call:gmail:GMAIL_FETCH_EMAILS", seeded.actorId, seeded.teamId],
        ["composio:connect:gmail", seeded.actorId, null],
      ]);
    });
  });

  test("a charge for a chat that is gone keeps its payer, with no chat link", async () => {
    await withTx(await getTestPool(), async (client) => {
      const seeded = await seed(client);
      const usage = appUsage(seeded, { sessionId: randomUUID() });

      expect(await insertConnectorUsage(client, usage)).toBe(true);
      const { rows: stored } = await client.query(
        `SELECT session_id, user_id, team_id FROM usage_records WHERE type = 'connector_usage' AND idempotency_key = $1`,
        [usage.idempotencyKey],
      );
      expect(stored).toEqual([{ session_id: null, user_id: seeded.actorId, team_id: seeded.teamId }]);
    });
  });

  test("refuses an app charge without its key, and the session-attributed writer refuses app charges", async () => {
    await withTx(await getTestPool(), async (client) => {
      const seeded = await seed(client);
      const store = createUsageStore(asPool(client));

      await expect(insertConnectorUsage(client, appUsage(seeded, { idempotencyKey: "composio:x" }))).rejects.toThrow(
        "connector_usage requires",
      );
      await expect(
        store.insert({
          sessionId: seeded.sessionId,
          type: "connector_usage",
          model: "composio:call:gmail:GMAIL_FETCH_EMAILS",
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0.0005,
          idempotencyKey: connectorUsageIdempotencyKey(`composio:${randomUUID()}`),
        }),
      ).rejects.toThrow("insertConnectorUsage");
      expect(await rows(client, seeded.sessionId)).toEqual([]);
    });
  });

  test("image and video idempotency is unchanged and never collides with an app key", async () => {
    await withTx(await getTestPool(), async (client) => {
      const seeded = await seed(client);
      const store = createUsageStore(asPool(client));
      const sharedKey = connectorUsageIdempotencyKey(`composio:${randomUUID()}`);
      const image: InsertUsageParams = {
        sessionId: seeded.sessionId,
        type: "image_gen",
        model: "google/gemini-3-pro-image",
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0.04,
        costUsdSource: "provider",
        idempotencyKey: sharedKey,
      };

      await store.insert(image);
      await store.insert(image);
      await store.insert({ ...image, type: "video_gen" });
      await insertConnectorUsage(client, appUsage(seeded, { idempotencyKey: sharedKey }));
      await insertConnectorUsage(client, appUsage(seeded, { idempotencyKey: sharedKey }));

      const recorded = await rows(client, seeded.sessionId);
      expect(recorded.map((row) => row.type).sort()).toEqual(["connector_usage", "image_gen"]);
    });
  });

  test("every per-kind aggregate reports apps as its own bucket and the buckets add up", async () => {
    await withTx(await getTestPool(), async (client) => {
      const seeded = await seed(client);
      const store = createUsageStore(asPool(client), { costBasis: "studio_billable" });
      const base = { sessionId: seeded.sessionId, inputTokens: 0, outputTokens: 0, actorUserId: seeded.actorId };
      await store.insert({ ...base, type: "token", model: "claude-sonnet-4-6", costUsd: 1 });
      await store.insert({ ...base, type: "image_gen", model: "img", costUsd: 0.25, idempotencyKey: randomUUID() });
      await store.insert({ ...base, type: "video_gen", model: "vid", costUsd: 0.5, idempotencyKey: randomUUID() });
      await store.insert({ ...base, type: "sandbox_compute", model: "vercel_sandbox", costUsd: 0.125 });
      await insertConnectorUsage(client, appUsage(seeded, { costUsd: 0.0625 }));
      await insertConnectorUsage(client, appUsage(seeded, { model: "composio:connect:gmail", costUsd: 0.1 }));
      const filters = { teamId: seeded.teamId };
      const apps = 0.1625;
      const total = 1 + 0.25 + 0.5 + 0.125 + apps;

      const summary = await store.getSummary(filters);
      expect(summary.connector_usage_cost_usd).toBeCloseTo(apps);
      expect(summary.other_cost_usd).toBeCloseTo(0.125);
      expect(
        summary.token_cost_usd +
          summary.image_gen_cost_usd +
          summary.video_gen_cost_usd +
          summary.connector_usage_cost_usd +
          summary.other_cost_usd,
      ).toBeCloseTo(summary.total_cost_usd);
      expect(summary.total_cost_usd).toBeCloseTo(total);

      const [day] = await store.getDaily(filters);
      expect(day?.connector_usage_cost_usd).toBeCloseTo(apps);
      expect(day?.other_cost_usd).toBeCloseTo(0.125);

      const users = await store.getByUser(filters);
      expect(users.map((user) => [user.user_id, user.connector_usage_cost_usd])).toEqual([[seeded.actorId, apps]]);

      const models = await store.getByModel(filters);
      expect(
        models
          .filter((model) => model.type === "connector_usage")
          .map((model) => model.model)
          .sort(),
      ).toEqual(["composio:call:gmail:GMAIL_FETCH_EMAILS", "composio:connect:gmail"]);

      const detail = await store.getUserUsageDetail(seeded.actorId, {});
      expect(detail?.connector_usage_cost_usd).toBeCloseTo(apps);
      expect(detail?.tasks[0]?.connector_usage_cost_usd).toBeCloseTo(apps);
      expect(detail?.other_cost_usd).toBeCloseTo(0.125);
      expect(detail?.unattributed_cost_usd).toBe(0);
    });
  });
});
