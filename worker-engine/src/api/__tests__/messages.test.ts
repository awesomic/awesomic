import { describe, expect, test } from "bun:test";
import type { AuthContext } from "../middleware/auth.ts";
import { createMessagesRoutes, encodeMessageCursor } from "../routes/messages.ts";

const PROJECT_ID = "00000000-0000-0000-0000-000000000001";
const TEAM_ID = "00000000-0000-0000-0000-000000000002";
const USER_ID = "00000000-0000-0000-0000-000000000003";
const MESSAGE_ID = "00000000-0000-0000-0000-000000000004";

const authCtx: AuthContext = {
  userId: USER_ID,
  email: "user@example.com",
  name: "User",
  userRole: "user",
  sessionToken: "token",
  teamId: TEAM_ID,
  teamName: "Team",
  teamRole: "member",
};

describe("project messages routes", () => {
  test("encodes pg Date cursors as ISO strings", () => {
    const createdAt = new Date("2026-04-25T11:00:00.000Z");

    expect(encodeMessageCursor({ created_at: createdAt, id: MESSAGE_ID })).toBe(
      `2026-04-25T11:00:00.000Z|${MESSAGE_ID}`,
    );
  });

  test("uses the parsed cursor timestamp as the SQL cursor param", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      async query(sql: string, params: unknown[]) {
        calls.push({ sql, params });
        if (sql.includes("FROM projects")) {
          return {
            rows: [
              {
                id: PROJECT_ID,
                team_id: TEAM_ID,
                status: "active",
                visibility: "private",
                default_access: "view",
                created_by: USER_ID,
              },
            ],
          };
        }
        if (sql.includes("FROM project_collaborators")) return { rows: [] };
        return { rows: [] };
      },
    };
    const routes = createMessagesRoutes(pool as never);

    const response = await routes.listMessages(
      new Request(
        `http://api.test/projects/${PROJECT_ID}/messages?before=2026-04-25T11%3A00%3A00.000Z%7C${MESSAGE_ID}`,
      ),
      authCtx,
    );

    expect(response.status).toBe(200);
    const messageQuery = calls.find((call) => call.sql.includes("FROM project_messages"));
    expect(messageQuery?.params[1]).toBe("2026-04-25T11:00:00.000Z");
    expect(messageQuery?.params[2]).toBe(MESSAGE_ID);
  });
});
