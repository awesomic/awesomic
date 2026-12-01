import { describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import { resolveAppsTurnAccess } from "../app-chat-access.ts";
import { addCollaborator, seedChat, seedConnection, seedUserMessage } from "./apps-fixtures.ts";

const DB_REACHABLE = await isDbReachable();

describe.skipIf(!DB_REACHABLE)("author-bound app scopes in shared chats", () => {
  test("project- and team-scoped apps remain available to the author", async () => {
    const pool = await getTestPool();
    const chat = await seedChat(pool);
    await addCollaborator(pool, chat);
    const notion = await seedConnection(pool, chat.ownerId, "notion");
    const gmail = await seedConnection(pool, chat.ownerId, "gmail");
    await pool.query(
      `INSERT INTO user_app_scopes (connection_id, user_id, toolkit, scope_type, scope_id)
       VALUES ($1, $3, 'notion', 'project', $4), ($2, $3, 'gmail', 'team', $5)`,
      [notion.id, gmail.id, chat.ownerId, chat.projectId, chat.teamId],
    );
    const messageId = await seedUserMessage(pool, chat.sessionId, chat.ownerId);
    expect(
      (await resolveAppsTurnAccess(pool, { sessionId: chat.sessionId, messageId }))?.connections.map((c) => c.toolkit),
    ).toEqual(["gmail", "notion"]);
  });

  test("apps stay bound to the turn author: a teammate's message never lends the owner's account", async () => {
    const pool = await getTestPool();
    const chat = await seedChat(pool);
    const teammate = await addCollaborator(pool, chat);
    await seedConnection(pool, chat.ownerId, "notion");
    const ownerMessage = await seedUserMessage(pool, chat.sessionId, chat.ownerId);
    expect((await resolveAppsTurnAccess(pool, { sessionId: chat.sessionId, messageId: ownerMessage }))?.authorId).toBe(
      chat.ownerId,
    );
    const teammateMessage = await seedUserMessage(pool, chat.sessionId, teammate);
    expect(await resolveAppsTurnAccess(pool, { sessionId: chat.sessionId, messageId: teammateMessage })).toBeNull();
  });
});
