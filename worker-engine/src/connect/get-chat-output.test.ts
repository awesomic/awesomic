/**
 * Connect `get chat` must not change when the Studio history page learns new
 * item kinds: it reads the same raw loader and row serializer, and keeps only
 * messages. This pins its exact JSON for a transcript that mixes every row type
 * the Studio page now groups or counts.
 */
import { expect, test } from "bun:test";
import type { TaskConversationRow } from "@/agent/task-conversation-query.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ConnectCursor } from "./cursor.ts";
import { externalPrincipal } from "./principal.ts";
import { ChatsService } from "./services/chats.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const TEAM = "22222222-2222-4222-8222-222222222222";
const PROJECT = "33333333-3333-4333-8333-333333333333";
const CHAT = "66666666-6666-4666-8666-666666666666";
const SESSION = "88888888-8888-4888-8888-888888888888";

const principal = externalPrincipal({
  grantId: "55555555-5555-4555-8555-555555555555",
  kind: "personal_key",
  userId: USER,
  teamId: TEAM,
  scopes: new Set(["read"]),
  clientLabel: "Test",
});

const pool = {
  query: async (sql: string) => {
    if (sql.includes("SELECT t.created_by::text")) {
      return { rows: [{ created_by: USER, team_id: TEAM, project_id: PROJECT, project_kind: "project" }] };
    }
    if (sql.includes("FROM project_collaborators")) return { rows: [] };
    if (sql.includes("FROM memberships")) return { rows: [{ role: "owner" }] };
    if (sql.includes("FROM projects")) {
      return { rows: [{ team_id: TEAM, visibility: "private", default_access: "view", created_by: USER }] };
    }
    if (sql.includes("SELECT t.id::text")) {
      return {
        rows: [
          {
            id: CHAT,
            project_id: PROJECT,
            project_name: "Project",
            title: "Chat",
            status: "draft",
            latest_run_id: null,
            latest_run_status: null,
            created_at: new Date(0),
            updated_at: new Date(0),
          },
        ],
      };
    }
    throw new Error(`unexpected SQL: ${sql}`);
  },
} as unknown as PgPool;

function row(seq: number, role: TaskConversationRow["role"], content: Record<string, unknown>): TaskConversationRow {
  return {
    id: `77777777-7777-4777-8777-${String(seq).padStart(12, "0")}`,
    sessionId: SESSION,
    sessionCreatedAt: new Date(0),
    epochIndex: 1,
    seq,
    role,
    messageType: String(content.type),
    content,
    parentId: null,
    subagentId: null,
    createdAt: new Date(seq * 1_000),
    pairedToolResultContent: null,
    settlement: null,
  };
}

const rows: TaskConversationRow[] = [
  row(1, "user", { type: "message", role: "user", text: "Build the page" }),
  row(2, "assistant", { type: "thinking", text: "Planning the layout" }),
  row(3, "assistant", { type: "tool_use", toolName: "Bash", toolUseId: "t1", input: { command: "ls" } }),
  row(4, "tool", { type: "tool_result", toolUseId: "t1", output: "index.html" }),
  row(5, "assistant", { type: "sub_agent", kind: "started", agentName: "researcher", subagentId: "s1" }),
  row(6, "system", { type: "lifecycle", status: "running" }),
  row(7, "assistant", { type: "file_write", path: "index.html", size: 10, mimeType: "text/html" }),
  row(8, "system", { type: "error", message: "transient", recoverable: true }),
  row(9, "assistant", { type: "message", role: "assistant", text: "Done — the page is ready." }),
];

test("get chat returns the same messages-only JSON for a mixed transcript", async () => {
  const cursors = { encode: () => "cursor", decode: () => ({}) } as unknown as ConnectCursor;
  const service = new ChatsService(pool, cursors, (async () => ({ rows, hasMore: false, nextCursor: null })) as never);

  const page = await service.getChat(principal, { chat_id: CHAT, limit: 50 });

  expect(JSON.stringify(page)).toMatchSnapshot();
});
