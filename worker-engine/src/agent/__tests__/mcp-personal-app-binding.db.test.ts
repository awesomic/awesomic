import { describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable, type PgClient, withTx } from "@/__tests__/setup.ts";
import { resolvePromptApps } from "@/api/routes/agent-message-apps.ts";
import type { PgPool } from "@/db/pool.ts";
import { resolveAgentTurnContext } from "@/queue/agent-turn-author.ts";
import { resolveTaskRuntimeAgentToolState } from "../mcp-bindings.ts";

const DB_REACHABLE = await isDbReachable();

function requiredId(result: { rows: Array<{ id: string }> }): string {
  const id = result.rows[0]?.id;
  if (!id) throw new Error("Test fixture insert did not return an id");
  return id;
}

/** A personal (private) app its creator bound to one shared chat. */
async function seedPersonalAppInChat(client: PgClient) {
  const nonce = crypto.randomUUID();
  const teamId = requiredId(
    await client.query<{ id: string }>("INSERT INTO teams (name, slug) VALUES ('Personal app chat', $1) RETURNING id", [
      `personal-app-chat-${nonce}`,
    ]),
  );
  const user = async (name: string) => {
    const id = requiredId(
      await client.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, name, email_verified)
         VALUES ($1, 'test-only-password-hash', $2, TRUE) RETURNING id`,
        [`${name}-${nonce}@example.test`, name],
      ),
    );
    await client.query("INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'member')", [id, teamId]);
    return id;
  };
  const creatorId = await user("creator");
  const collaboratorId = await user("collaborator");
  const projectId = requiredId(
    await client.query<{ id: string }>(
      "INSERT INTO projects (team_id, name, slug, created_by) VALUES ($1, 'Shared', $2, $3) RETURNING id",
      [teamId, `shared-${nonce}`, creatorId],
    ),
  );
  const taskId = requiredId(
    await client.query<{ id: string }>(
      "INSERT INTO tasks (title, team_id, created_by, project_id) VALUES ('Shared chat', $1, $2, $3) RETURNING id",
      [teamId, creatorId, projectId],
    ),
  );
  const serverId = requiredId(
    await client.query<{ id: string }>(
      `INSERT INTO mcp_servers
         (slug, display_name, description, category, visibility, source_kind, owner_team_id, created_by, status)
       VALUES ($1, 'Mine', 'Personal app', 'custom', 'private', 'team_private', $2, $3, 'active') RETURNING id`,
      [`mine-${nonce}`, teamId, creatorId],
    ),
  );
  const versionId = requiredId(
    await client.query<{ id: string }>(
      `INSERT INTO mcp_server_versions
         (server_id, version_label, protocol_version, transport_kind, endpoint_url, content_digest,
          validation_status, tool_manifest)
       VALUES ($1, 'v1', '2025-03-26', 'streamable_http', 'https://mine.example.test/mcp', $2, 'passed',
               '[{"name":"search","label":"Search","capability_class":"search","default_policy":"always_allow"}]'::jsonb)
       RETURNING id`,
      [serverId, `mine-${nonce}`],
    ),
  );
  await client.query("UPDATE mcp_servers SET latest_version_id = $2 WHERE id = $1", [serverId, versionId]);
  const installationId = requiredId(
    await client.query<{ id: string }>(
      `INSERT INTO mcp_installations (team_id, server_id, version_id, installed_by, status)
       VALUES ($1, $2, $3, $4, 'configured') RETURNING id`,
      [teamId, serverId, versionId, creatorId],
    ),
  );
  await client.query(
    `INSERT INTO mcp_bindings (team_id, installation_id, server_id, version_id, scope_type, scope_id, created_by)
     VALUES ($1, $2, $3, $4, 'task', $5, $6)`,
    [teamId, installationId, serverId, versionId, taskId, creatorId],
  );
  return { teamId, taskId, installationId, creatorId, collaboratorId };
}

describe.skipIf(!DB_REACHABLE)("personal app bound to a shared chat", () => {
  test("a personal app bound to a chat is not mounted for a collaborator's turn in that chat", async () => {
    await withTx(await getTestPool(), async (client) => {
      const seed = await seedPersonalAppInChat(client);
      const pool = client as unknown as PgPool;

      const creatorTurn = await resolveTaskRuntimeAgentToolState(pool, seed.taskId, undefined, {
        actingUserId: seed.creatorId,
        personalAuthorId: seed.creatorId,
      });
      expect(creatorTurn.connectedTools.map((tool) => tool.slug)).toHaveLength(1);

      const collaboratorTurn = await resolveTaskRuntimeAgentToolState(pool, seed.taskId, undefined, {
        actingUserId: seed.collaboratorId,
        personalAuthorId: seed.collaboratorId,
      });
      expect(collaboratorTurn.connectedTools).toEqual([]);
      expect(collaboratorTurn.descriptors).toEqual([]);

      const noAuthorTurn = await resolveTaskRuntimeAgentToolState(pool, seed.taskId);
      expect(noAuthorTurn.connectedTools).toEqual([]);
    });
  });

  test("a collaborator cannot pick a creator's personal app with / in that chat", async () => {
    await withTx(await getTestPool(), async (client) => {
      const seed = await seedPersonalAppInChat(client);
      const pool = client as unknown as PgPool;
      const pick = (userId: string) =>
        resolvePromptApps(pool, { appIds: [seed.installationId], taskId: seed.taskId, teamId: seed.teamId, userId });

      await expect(pick(seed.creatorId)).resolves.toHaveLength(1);
      await expect(pick(seed.collaboratorId)).rejects.toThrow("App no longer available");
    });
  });

  test("via turns from create_chat and send_chat_message never mount the user's private app", async () => {
    await withTx(await getTestPool(), async (client) => {
      const seed = await seedPersonalAppInChat(client);
      const pool = client as unknown as PgPool;
      const sessionId = crypto.randomUUID();
      await client.query(
        "INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status) VALUES ($1, $2, 'claude', '/tmp/via', 'queued')",
        [sessionId, seed.taskId],
      );
      const messageIds = [crypto.randomUUID(), crypto.randomUUID()];
      for (const [index, messageId] of messageIds.entries()) {
        await client.query(
          `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
           VALUES ($1, $2, $3, 'user', 'message', $4::jsonb)`,
          [
            messageId,
            sessionId,
            index + 1,
            JSON.stringify({
              type: "message",
              role: "user",
              text: index === 0 ? "create_chat fixture" : "send_chat_message fixture",
              author: {
                id: seed.creatorId,
                email: "creator@example.test",
                name: "Creator",
                avatarUrl: null,
                via: {
                  grantId: "30000000-0000-4000-8000-000000000003",
                  clientLabel: "External agent (localhost)",
                },
              },
            }),
          ],
        );
      }

      for (const messageId of messageIds) {
        const turn = await resolveAgentTurnContext(pool, { taskId: seed.taskId, messageId });
        expect(turn.authorId).toBeNull();
        const state = await resolveTaskRuntimeAgentToolState(pool, seed.taskId, messageId, {
          actingUserId: turn.authorId,
          personalAuthorId: turn.authorId,
        });
        expect(state.connectedTools).toEqual([]);
        expect(state.descriptors).toEqual([]);
      }
    });
  });
});
