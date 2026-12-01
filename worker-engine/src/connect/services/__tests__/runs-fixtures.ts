// Shared fixtures of the run service tests (runs.test.ts and runs-billing-hold.test.ts).
import type { ExternalPrincipal } from "../../principal.ts";
import { RunsService } from "../runs.ts";

export const USER_ID = "10000000-0000-4000-8000-000000000001";
export const TEAM_ID = "20000000-0000-4000-8000-000000000002";
export const GRANT_ID = "30000000-0000-4000-8000-000000000003";
export const PROJECT_ID = "35000000-0000-4000-8000-000000000003";
export const TASK_ID = "40000000-0000-4000-8000-000000000004";
export const SESSION_ID = "50000000-0000-4000-8000-000000000005";
export const MESSAGE_ID = "60000000-0000-4000-8000-000000000006";
export const OTHER_USER_ID = "70000000-0000-4000-8000-000000000007";

export const principal: ExternalPrincipal = {
  grantId: GRANT_ID,
  kind: "oauth",
  userId: USER_ID,
  teamId: TEAM_ID,
  userRole: "user",
  scopes: new Set(["read", "chat"]),
  clientLabel: "dcr_client",
};

export function emptySubmitDeps() {
  return { store: {} as never, queue: {} as never, bus: {} as never };
}

export function actorRow() {
  return {
    email: "owner@example.test",
    name: "Owner",
    avatar_url: null,
    team_id: TEAM_ID,
    team_name: "Example",
    team_role: "owner",
    kind: "oauth",
    label: "dcr_client",
    client_id: "dcr_client",
    client_name: "Claude Code",
    redirect_uris: ["cursor://anysphere.cursor-mcp/callback"],
  };
}

export function readPool(input: {
  status: string;
  grantActive?: () => boolean;
  createdBy?: string;
  projectKind?: string;
  messages?: Array<{ role: string; message_type: string; text: string | null; created_at: Date }>;
  next?: boolean;
  projectFiles?: Array<ReturnType<typeof projectFile>>;
  onQuery?: (sql: string, params?: unknown[]) => void;
}) {
  return {
    async query(sql: string, params?: unknown[]) {
      input.onQuery?.(sql, params);
      if (sql.includes("SELECT 1 FROM connect_grants"))
        return { rows: input.grantActive?.() === false ? [] : [{ one: 1 }] };
      if (sql.includes("latest_message.id::text")) {
        return {
          rows: [
            {
              message_id: MESSAGE_ID,
              task_id: TASK_ID,
              session_id: SESSION_ID,
              seq: "1",
              message_created_at: new Date(0),
              session_created_at: new Date(0),
              session_updated_at: new Date(0),
              session_status: input.status,
              created_by: input.createdBy ?? USER_ID,
              team_id: TEAM_ID,
              project_id: input.projectKind === "inbox" ? null : PROJECT_ID,
              access_project_id: PROJECT_ID,
              project_kind: input.projectKind ?? "standard",
              latest_message_id: MESSAGE_ID,
            },
          ],
        };
      }
      if (sql.includes("SELECT u.email")) return { rows: [actorRow()] };
      if (sql.includes("team_id, status, visibility, default_access")) {
        return {
          rows: [
            {
              team_id: TEAM_ID,
              status: "active",
              visibility: "team",
              default_access: "edit",
              created_by: OTHER_USER_ID,
            },
          ],
        };
      }
      if (sql.includes("SELECT role FROM project_collaborators")) return { rows: [] };
      if (sql.includes("SELECT later.session_created_at"))
        return input.next
          ? {
              rows: [
                {
                  next_session_created_at: new Date(2).toISOString(),
                  next_session_id: "90000000-0000-4000-8000-000000000009",
                  next_seq: "2",
                  next_id: "91000000-0000-4000-8000-000000000009",
                  next_message_created_at: new Date(2),
                },
              ],
            }
          : { rows: [] };
      if (sql.includes("SELECT recent.role")) return { rows: input.messages ?? [] };
      if (sql.includes("FROM project_files file")) return { rows: input.projectFiles ?? [] };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
}

export function projectFile(path: string) {
  return {
    id: "92000000-0000-4000-8000-000000000009",
    project_id: PROJECT_ID,
    persisted_kind: "file",
    name: path.split("/").at(-1) ?? path,
    path,
    mime_type: "text/markdown",
    size_bytes: 10,
    updated_at: new Date(1),
  };
}

export function startPool(input: { replay: ReplayFixture | null; chatProjectKind?: "inbox" }) {
  const reads = readPool({ status: "running", createdBy: OTHER_USER_ID });
  return {
    async query(sql: string) {
      if (sql.includes("SELECT u.email")) return { rows: [actorRow()] };
      if (sql.includes("SELECT task.created_by::text, task.team_id::text")) {
        return input.chatProjectKind === "inbox"
          ? { rows: [{ created_by: OTHER_USER_ID, team_id: TEAM_ID, project_id: null, project_kind: null }] }
          : {
              rows: [{ created_by: OTHER_USER_ID, team_id: TEAM_ID, project_id: PROJECT_ID, project_kind: "standard" }],
            };
      }
      if (sql.includes("SELECT kind FROM projects")) return { rows: [{ kind: "standard" }] };
      if (sql.includes("team_id, status, visibility, default_access")) {
        return {
          rows: [
            {
              team_id: TEAM_ID,
              status: "active",
              visibility: "team",
              default_access: "edit",
              created_by: OTHER_USER_ID,
            },
          ],
        };
      }
      if (sql.includes("SELECT role FROM project_collaborators")) return { rows: [] };
      if (sql.includes("LEFT JOIN agent_messages message")) return { rows: input.replay ? [input.replay] : [] };
      if (sql.includes("FROM agent_sessions session") && sql.includes("JOIN LATERAL")) return { rows: [] };
      return reads.query(sql);
    },
    async connect() {
      return {
        async query(sql: string) {
          if (sql.includes("pg_try_advisory_xact_lock")) return { rows: [{ locked: true }] };
          return { rows: [] };
        },
        release() {},
      };
    },
  };
}

export type ReplayFixture = {
  task_id: string;
  created_by: string;
  project_id: string;
  message_id: string;
  message_text: string;
};

/**
 * A service whose submit core answers a teammate's chat send with `error` as a conflict: the
 * actor may edit the chat, so the send reaches the submit core.
 */
export function serviceAnsweringConflict(error: Error): RunsService {
  const base = startPool({ replay: null });
  const pool = {
    ...base,
    query: async (sql: string) => {
      if (sql.includes("SELECT created_by, team_id, project_id, kind, parent_task_id FROM tasks")) {
        return { rows: [{ created_by: OTHER_USER_ID, team_id: TEAM_ID, project_id: PROJECT_ID }] };
      }
      // No earlier send with this key.
      if (sql.includes("SELECT m.id::text")) return { rows: [] };
      return base.query(sql);
    },
  };
  return new RunsService(pool as never, emptySubmitDeps(), {
    submit: (async () => ({ kind: "conflict", error })) as never,
  });
}

export function sendHeldChat(service: RunsService) {
  return service.sendChatMessage(principal, { chat_id: TASK_ID, message: "Go", idempotency_key: "held-chat" });
}
