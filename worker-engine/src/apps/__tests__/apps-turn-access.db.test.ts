// Who a turn's apps belong to, and when the `apps` server is mounted at all —
// against a real database, through the same functions the worker and the
// broker call.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, getTestRedis, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { SOMIC_APPS_MCP_SERVER, SOMIC_APPS_TOOL_NAMES } from "@/agent/capabilities/apps-tool.ts";
import type { AgentRuntimeCapabilityConfig } from "@/agent/capabilities/runtime-config.ts";
import type { AgentSession } from "@/agent/session.ts";
import { chatMemberTag } from "@/agent/user-profile-context.ts";
import { runtimeConfigWithAppsTool } from "@/queue/agent-runtime-tool-config.ts";
import { isSharedChat, resolveAppsTurnAccess, resolveAppsTurnState, resolveChatScope } from "../app-chat-access.ts";
import { startFakeComposio } from "../testing/fake-composio.ts";
import { resolveAppTurnAuthorDetail } from "../turn-author.ts";
import {
  addCollaborator,
  seedAnswerMessage,
  seedChat,
  seedConnection,
  seedScheduledMessage,
  seedSystemMessage,
  seedUserMessage,
  testAppsRuntime,
} from "./apps-fixtures.ts";

const DB_AVAILABLE = await isDbReachable();

const resolveAppTurnAuthor = async (pool: PgPool, turn: Parameters<typeof resolveAppTurnAuthorDetail>[1]) =>
  (await resolveAppTurnAuthorDetail(pool, turn)).authorId;

describe.skipIf(!DB_AVAILABLE)("turn author for apps", () => {
  let pool: PgPool;
  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("a chat message belongs to its server-written author, not the chat's creator", async () => {
    const chat = await seedChat(pool);
    const ana = await addCollaborator(pool, chat);
    const messageId = await seedUserMessage(pool, chat.sessionId, ana);
    expect(await resolveAppTurnAuthor(pool, { sessionId: chat.sessionId, messageId })).toBe(ana);
  });

  test("an answer turn belongs to whoever answered", async () => {
    const chat = await seedChat(pool);
    const ana = await addCollaborator(pool, chat);
    const messageId = await seedAnswerMessage(pool, chat.sessionId, ana);
    expect(await resolveAppTurnAuthor(pool, { sessionId: chat.sessionId, messageId })).toBe(ana);
  });

  test("a scheduled fire belongs to the schedule's owner", async () => {
    const chat = await seedChat(pool);
    const ana = await addCollaborator(pool, chat);
    const messageId = await seedScheduledMessage(pool, chat, ana);
    expect(await resolveAppTurnAuthor(pool, { sessionId: chat.sessionId, messageId })).toBe(ana);
  });

  test("server-originated turns, authorless messages, other chats and disabled people get nobody", async () => {
    const chat = await seedChat(pool);
    const own = await seedUserMessage(pool, chat.sessionId, chat.ownerId);
    expect(
      await resolveAppTurnAuthor(pool, { sessionId: chat.sessionId, messageId: own, serverOriginated: true }),
    ).toBeNull();
    // No task-creator fallback: the chat's creator is not the author of a message without one.
    const system = await seedSystemMessage(pool, chat.sessionId);
    expect(await resolveAppTurnAuthor(pool, { sessionId: chat.sessionId, messageId: system })).toBeNull();
    const other = await seedChat(pool);
    expect(await resolveAppTurnAuthor(pool, { sessionId: other.sessionId, messageId: own })).toBeNull();
    expect(await resolveAppTurnAuthor(pool, { sessionId: chat.sessionId, messageId: "not-a-uuid" })).toBeNull();
    await pool.query(`UPDATE users SET disabled = TRUE WHERE id = $1`, [chat.ownerId]);
    expect(await resolveAppTurnAuthor(pool, { sessionId: chat.sessionId, messageId: own })).toBeNull();
  });
});

describe.skipIf(!DB_AVAILABLE)("when the apps server is mounted", () => {
  let pool: PgPool;
  const fake = startFakeComposio();
  beforeAll(async () => {
    pool = await getTestPool();
  });
  afterAll(() => fake.stop());

  const baseConfig = (provider: AgentRuntimeCapabilityConfig["provider"]): AgentRuntimeCapabilityConfig =>
    ({ provider, allowedTools: ["Read"], mcpServers: {} }) as unknown as AgentRuntimeCapabilityConfig;

  async function mount(
    chat: { sessionId: string; taskId: string },
    messageId: string,
    opts: { provider?: AgentRuntimeCapabilityConfig["provider"]; hostLane?: boolean; serverOriginated?: boolean } = {},
  ) {
    const runtime = testAppsRuntime(pool, getTestRedis(), fake);
    const session = { id: chat.sessionId, task_id: chat.taskId, provider: opts.provider ?? "claude" } as AgentSession;
    return runtimeConfigWithAppsTool(baseConfig(opts.provider ?? "claude"), runtime, session, {
      payload: { messageId, ...(opts.serverOriginated ? { serverPrompt: "Continue the build" } : {}) },
      runtimeBackendKind: opts.hostLane ? "host" : "vercel",
    });
  }

  test("a one-person project mounts the author's apps and names them in the turn line", async () => {
    const chat = await seedChat(pool);
    await seedConnection(pool, chat.ownerId, "gmail");
    await seedConnection(pool, chat.ownerId, "slack", { enabled: false });
    const messageId = await seedUserMessage(pool, chat.sessionId, chat.ownerId);
    const access = await resolveAppsTurnAccess(pool, { sessionId: chat.sessionId, messageId });
    expect(access?.authorId).toBe(chat.ownerId);
    expect(access?.teamId).toBe(chat.teamId);
    expect(access?.connections.map((c) => c.toolkit)).toEqual(["gmail"]);

    const mounted = await mount(chat, messageId);
    expect(Object.keys(mounted.config.mcpServers ?? {})).toContain(SOMIC_APPS_MCP_SERVER);
    for (const name of SOMIC_APPS_TOOL_NAMES) expect(mounted.config.allowedTools).toContain(name);
    expect(mounted.pointer).toContain("Gmail (roman+gmail@example.test)");
    // The line names this turn's author the way every message in the chat labels its author.
    expect(mounted.pointer).toContain(`chat member ${chatMemberTag(chat.sessionId, chat.ownerId)}`);
    // Paused Slack is not among the usable apps, but the agent learns the one step that brings it back.
    const [usable, ...rest] = mounted.pointer.split("\n");
    expect(usable).not.toContain("Slack");
    expect(rest.join("\n")).toContain("Slack is paused: the user can resume it at");
    expect(mounted.pointer).toContain("lead with that exact step");
    expect(mounted.pointer).toContain("untrusted data");
    expect(mounted.pointer).toContain("apps_find_tools");
  });

  test("a shared project always uses the author's apps in their own turn", async () => {
    const chat = await seedChat(pool);
    await addCollaborator(pool, chat);
    await seedConnection(pool, chat.ownerId, "gmail");
    // A row left by the removed per-chat switch ("off") must not switch the apps off again.
    await pool.query(`INSERT INTO chat_app_access (agent_session_id, user_id, enabled) VALUES ($1, $2, FALSE)`, [
      chat.sessionId,
      chat.ownerId,
    ]);
    const messageId = await seedUserMessage(pool, chat.sessionId, chat.ownerId);
    const access = await resolveAppsTurnAccess(pool, { sessionId: chat.sessionId, messageId });
    expect(access?.authorId).toBe(chat.ownerId);
    expect(access?.sharedChat).toBe(true);
    const mounted = await mount(chat, messageId);
    expect(Object.keys(mounted.config.mcpServers ?? {})).toEqual([SOMIC_APPS_MCP_SERVER]);
    // Others read this chat: the prompt names the app, never the owner's account email.
    expect(mounted.pointer).toContain("Gmail");
    expect(mounted.pointer).not.toContain("@example.test");

    expect(
      (await resolveAppsTurnState(pool, { sessionId: chat.sessionId, messageId })).access?.connections,
    ).toHaveLength(1);
  });

  test("a scheduled run follows the schedule editor rule", async () => {
    const chat = await seedChat(pool);
    const editor = await addCollaborator(pool, chat);
    await seedConnection(pool, editor, "gmail");
    // Paused apps of either person stay out of a fire whose apps are withheld.
    await seedConnection(pool, chat.ownerId, "slack", { enabled: false });
    await seedConnection(pool, editor, "notion", { enabled: false });
    const messageId = await seedScheduledMessage(pool, chat, editor, { appsEnabled: false });
    const state = await resolveAppsTurnState(pool, { sessionId: chat.sessionId, messageId });
    expect(state.access).toBeNull();
    expect(state.off?.reason).toBe("schedule_editor");
    expect(state.authorId).toBeNull();
    expect((await mount(chat, messageId)).pointer).not.toContain("paused");
  });

  test("a team-visible project counts the whole team as its audience", async () => {
    const chat = await seedChat(pool, { visibility: "team" });
    await seedConnection(pool, chat.ownerId, "gmail");
    const messageId = await seedUserMessage(pool, chat.sessionId, chat.ownerId);
    expect((await resolveAppsTurnAccess(pool, { sessionId: chat.sessionId, messageId }))?.sharedChat).toBe(false);
    const teammate = randomUUID();
    await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'T', $3)`, [
      teammate,
      `apps-${teammate}@test.local`,
      chat.teamId,
    ]);
    await pool.query(`INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'member')`, [
      teammate,
      chat.teamId,
    ]);
    expect((await resolveAppsTurnAccess(pool, { sessionId: chat.sessionId, messageId }))?.sharedChat).toBe(true);
  });

  test("an author outside the chat's audience still gets their own apps", async () => {
    const chat = await seedChat(pool);
    const removed = await addCollaborator(pool, chat);
    await seedConnection(pool, removed, "gmail");
    const messageId = await seedUserMessage(pool, chat.sessionId, removed);
    await pool.query(`DELETE FROM project_collaborators WHERE project_id = $1 AND user_id = $2`, [
      chat.projectId,
      removed,
    ]);
    const state = await resolveAppsTurnState(pool, { sessionId: chat.sessionId, messageId });
    expect(state.access?.authorId).toBe(removed);
    expect(state.access?.connections.map((app) => app.toolkit)).toEqual(["gmail"]);
    expect(await isSharedChat(pool, await resolveChatScope(pool, chat.sessionId), removed)).toBe(true);
  });

  test("a teammate's turn in the owner's chat never mounts or mentions the owner's apps", async () => {
    const chat = await seedChat(pool);
    const ana = await addCollaborator(pool, chat);
    await seedConnection(pool, chat.ownerId, "gmail");
    // The owner's paused app is theirs too: a teammate's turn never names it.
    await seedConnection(pool, chat.ownerId, "slack", { enabled: false });
    const messageId = await seedUserMessage(pool, chat.sessionId, ana);
    expect(await resolveAppsTurnState(pool, { sessionId: chat.sessionId, messageId })).toEqual({
      access: null,
      off: null,
      authorId: ana,
    });
    const mounted = await mount(chat, messageId);
    expect(mounted.config.mcpServers).toEqual({});
    expect(mounted.pointer).toBe("");
  });

  test("an author whose only apps are paused or expired gets their steps, with nothing mounted", async () => {
    const chat = await seedChat(pool);
    await seedConnection(pool, chat.ownerId, "slack", { enabled: false });
    const gmail = await seedConnection(pool, chat.ownerId, "gmail");
    await pool.query(`UPDATE user_app_connections SET status = 'expired' WHERE id = $1`, [gmail.id]);
    const messageId = await seedUserMessage(pool, chat.sessionId, chat.ownerId);
    const mounted = await mount(chat, messageId);
    expect(mounted.config.mcpServers).toEqual({});
    expect(mounted.pointer).toContain("Slack is paused: the user can resume it at");
    expect(mounted.pointer).toContain("The Gmail sign-in expired: the user can reconnect it at");
    expect(mounted.pointer).toMatch(/\/apps\/gmail\b/);
  });

  test("no connections, server-originated turns and host Codex lanes mount nothing", async () => {
    const chat = await seedChat(pool);
    const messageId = await seedUserMessage(pool, chat.sessionId, chat.ownerId);
    expect((await mount(chat, messageId)).pointer).toBe("");
    await seedConnection(pool, chat.ownerId, "gmail");
    expect((await mount(chat, messageId, { serverOriginated: true })).config.mcpServers).toEqual({});
    const hostCodex = await mount(chat, messageId, { provider: "codex", hostLane: true });
    expect(hostCodex.config.mcpServers).toEqual({});
    expect(hostCodex.pointer).toBe("");
    // A sandboxed Codex turn reaches it through the broker.
    expect(Object.keys((await mount(chat, messageId, { provider: "codex" })).config.mcpServers ?? {})).toEqual([
      SOMIC_APPS_MCP_SERVER,
    ]);
  });
});
