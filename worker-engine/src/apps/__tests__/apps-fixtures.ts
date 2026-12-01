/**
 * Shared seeds for the connected-apps agent tests: a team, a project with a
 * chosen audience, a chat, turn messages of each kind, and active Composio
 * connections mirrored into the fake Composio.
 */
import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import type { PgPool } from "@/db/pool.ts";
import { createBrokeredMediaLedger } from "@/monitoring/brokered-media-ledger.ts";
import { type RateLimitConfig, SlidingWindowRateLimiter } from "@/sandbox/proxy/rate-limit.ts";
import { findVerifiedApp } from "../app-catalog-overlay.ts";
import { composioUserId } from "../app-wire.ts";
import { APPS_RATE_LIMITS, type AppsRuntime } from "../apps-service.ts";
import { createComposioToolRouter } from "../composio-tool-router.ts";
import type { FakeComposio } from "../testing/fake-composio.ts";

export const FAKE_COMPOSIO_KEY = "fake-composio-key";

export interface AppsChat {
  teamId: string;
  projectId: string;
  taskId: string;
  sessionId: string;
  ownerId: string;
}

export async function seedUser(pool: PgPool, teamId: string, name = "Roman"): Promise<string> {
  const userId = randomUUID();
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', $3, $4)`, [
    userId,
    `apps-${userId}@test.local`,
    name,
    teamId,
  ]);
  await pool.query(`INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'member')`, [userId, teamId]);
  return userId;
}

/** A private project of one person (its creator), with one chat. */
export async function seedChat(pool: PgPool, opts: { visibility?: "private" | "team" } = {}): Promise<AppsChat> {
  const teamId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'apps', $2)`, [teamId, `apps-${teamId}`]);
  const ownerId = await seedUser(pool, teamId);
  const projectId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  await pool.query(
    `INSERT INTO projects (id, team_id, name, slug, created_by, visibility, default_access)
     VALUES ($1, $2, 'Apps', $3, $4, $5, 'edit')`,
    [projectId, teamId, `apps-${projectId}`, ownerId, opts.visibility ?? "private"],
  );
  await pool.query(`INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'apps', $2, $3, $4)`, [
    taskId,
    teamId,
    ownerId,
    projectId,
  ]);
  await pool.query(`INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'claude', '/tmp')`, [
    sessionId,
    taskId,
  ]);
  return { teamId, projectId, taskId, sessionId, ownerId };
}

/**
 * Give the chat owner a real balance: their team caps each member at `capUsd`
 * a month, so the billing service's verdict is "allowed" until the owner's
 * spend in the team reaches it. `spendInChat` uses it up.
 */
export async function fundChatOwner(pool: PgPool, chat: AppsChat, capUsd: number): Promise<void> {
  await pool.query(`UPDATE teams SET unlimited_budget = true, max_usage_per_user_monthly_usd = $2 WHERE id = $1`, [
    chat.teamId,
    capUsd,
  ]);
}

/** Spend the chat owner already made this month in the chat's team. */
export async function spendInChat(pool: PgPool, chat: AppsChat, costUsd: number): Promise<void> {
  await pool.query(
    `INSERT INTO usage_records (session_id, user_id, team_id, type, model, cost_usd)
     VALUES ($1, $2, $3, 'token', 'm', $4)`,
    [chat.sessionId, chat.ownerId, chat.teamId, costUsd],
  );
}

/** Make the project shared: another person as a direct collaborator. */
export async function addCollaborator(pool: PgPool, chat: AppsChat, name = "Ana"): Promise<string> {
  const userId = await seedUser(pool, chat.teamId, name);
  await pool.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'editor')`, [
    chat.projectId,
    userId,
  ]);
  return userId;
}

let seq = 1;

async function insertMessage(
  pool: PgPool,
  sessionId: string,
  messageType: string,
  content: Record<string, unknown>,
  role = "user",
): Promise<string> {
  const id = randomUUID();
  await pool.query(
    // After every message already in the chat (cards take MAX(seq) + 1), so a later turn reads as later.
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
     VALUES ($1, $2, GREATEST($3, (SELECT COALESCE(MAX(seq), 0) + 1 FROM agent_messages WHERE session_id = $2)),
             $4, $5, $6::jsonb, NOW())`,
    [id, sessionId, seq++, role, messageType, JSON.stringify(content)],
  );
  return id;
}

function author(userId: string) {
  return { id: userId, email: `apps-${userId}@test.local`, name: "Roman", avatarUrl: null };
}

export function seedUserMessage(pool: PgPool, sessionId: string, userId: string): Promise<string> {
  return insertMessage(pool, sessionId, "message", {
    type: "message",
    role: "user",
    text: "Summarize my unread email",
    author: author(userId),
  });
}

export function seedAnswerMessage(pool: PgPool, sessionId: string, userId: string): Promise<string> {
  return insertMessage(pool, sessionId, "agent_answer", {
    type: "agent_answer",
    questionId: randomUUID(),
    selectedOptionIds: [],
    selectedOptions: [],
    text: "Yes",
    author: author(userId),
  });
}

export function seedSystemMessage(pool: PgPool, sessionId: string): Promise<string> {
  return insertMessage(pool, sessionId, "message", { type: "message", role: "user", text: "Continue" });
}

/** A scheduled fire: the schedule, its execution row and the fire's message (authored as the scheduler writes it). */
export async function seedScheduledMessage(
  pool: PgPool,
  chat: AppsChat,
  scheduleOwnerId: string,
  opts: { appsEnabled?: boolean } = {},
): Promise<string> {
  const scheduleId = randomUUID();
  await pool.query(
    `INSERT INTO scheduled_runs (id, team_id, project_id, created_by, title, prompt, recurrence)
     VALUES ($1, $2, $3, $4, 'Digest', 'Summarize my email', '{"kind":"cron","expression":"0 9 * * *"}'::jsonb)`,
    [scheduleId, chat.teamId, chat.projectId, scheduleOwnerId],
  );
  const messageId = await insertMessage(pool, chat.sessionId, "message", {
    type: "message",
    role: "user",
    text: "Summarize my email",
    author: { id: scheduleOwnerId, email: "", name: "Scheduled run", avatarUrl: null },
    ...(opts.appsEnabled === undefined ? {} : { scheduledFire: { appsEnabled: opts.appsEnabled } }),
  });
  await pool.query(
    `INSERT INTO scheduled_run_executions (scheduled_run_id, scheduled_for, status, task_id, message_id, agent_session_id)
     VALUES ($1, NOW(), 'enqueued', $2, $3, $4)`,
    [scheduleId, chat.taskId, messageId, chat.sessionId],
  );
  return messageId;
}

/** An active connection, in our table and (when a fake is given) at the fake Composio. */
export async function seedConnection(
  pool: PgPool,
  userId: string,
  toolkit: string,
  opts: { fake?: FakeComposio; enabled?: boolean; connectKind?: "oauth" | "api_key" | "none" } = {},
): Promise<{ id: string; accountId: string }> {
  const app = findVerifiedApp(toolkit);
  await pool.query(
    `INSERT INTO app_catalog (toolkit, name, logo_url, connect_kind) VALUES ($1, $2, $3, $4)
     ON CONFLICT (toolkit) DO NOTHING`,
    [toolkit, app?.name ?? toolkit, `https://logos.composio.dev/api/${toolkit}`, opts.connectKind ?? "oauth"],
  );
  const accountId = `ca_${randomUUID().slice(0, 12)}`;
  const result = await pool.query<{ id: string }>(
    `INSERT INTO user_app_connections (user_id, toolkit, external_account_id, account_label, status, enabled)
     VALUES ($1, $2, $3, $4, 'active', $5) RETURNING id`,
    [userId, toolkit, accountId, `roman+${toolkit}@example.test`, opts.enabled ?? true],
  );
  opts.fake?.addActiveAccount({ id: accountId, userId: composioUserId(userId), toolkit });
  return { id: result.rows[0]?.id ?? "", accountId };
}

export function inMemoryLimiters(overrides: Partial<Record<"chat" | "user" | "team", RateLimitConfig>> = {}) {
  return {
    chat: new SlidingWindowRateLimiter(overrides.chat ?? APPS_RATE_LIMITS.chat),
    user: new SlidingWindowRateLimiter(overrides.user ?? APPS_RATE_LIMITS.user),
    team: new SlidingWindowRateLimiter(overrides.team ?? APPS_RATE_LIMITS.team),
  };
}

/** The runtime production builds, pointed at the fake Composio, with in-memory limiters and no real sleeps. */
export function testAppsRuntime(
  pool: PgPool,
  redis: Redis,
  fake: FakeComposio,
  overrides: Partial<AppsRuntime> = {},
): AppsRuntime {
  return {
    pool,
    redis,
    router: createComposioToolRouter({ apiKey: FAKE_COMPOSIO_KEY, baseUrl: fake.url, sleep: async () => {} }),
    ledger: createBrokeredMediaLedger(redis),
    readQuotaVerdict: async () => ({ allowed: true }),
    limiters: inMemoryLimiters(),
    surchargeUsd: 0,
    appsPageUrl: "https://studio.example.test/apps",
    sleep: async () => {},
    quotaCache: new Map(),
    ...overrides,
  };
}
