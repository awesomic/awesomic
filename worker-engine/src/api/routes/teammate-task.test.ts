import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/shared/errors.ts";
import {
  createTeammateTask,
  parseTeammateTaskBody,
  TEAMMATE_TASK_BODY_MAX_LENGTH,
  TEAMMATE_TASK_STATUS,
} from "./teammate-task.ts";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const ASSIGNEE = "22222222-2222-4222-8222-222222222222";

function fieldsOf(raw: unknown): Record<string, string> {
  try {
    parseTeammateTaskBody(raw);
  } catch (error) {
    if (error instanceof ValidationError) return error.fields;
    throw error;
  }
  throw new Error("expected a ValidationError");
}

describe("parseTeammateTaskBody", () => {
  test("reads the snake_case wire body and trims the request", () => {
    expect(parseTeammateTaskBody({ project_id: PROJECT, assignee_id: ASSIGNEE, body: "  Draw the logo  " })).toEqual({
      projectId: PROJECT,
      assigneeId: ASSIGNEE,
      body: "Draw the logo",
      addToProject: false,
    });
    expect(
      parseTeammateTaskBody({ project_id: PROJECT, assignee_id: ASSIGNEE, body: "x", add_to_project: true })
        .addToProject,
    ).toBe(true);
  });

  test("add_to_project must be a boolean when sent", () => {
    expect(fieldsOf({ project_id: PROJECT, assignee_id: ASSIGNEE, body: "x", add_to_project: "yes" })).toEqual({
      add_to_project: "must be a boolean",
    });
  });

  test("names every bad field", () => {
    expect(fieldsOf({ project_id: "nope", assignee_id: 7, body: "   " })).toEqual({
      project_id: "must be a valid UUID",
      assignee_id: "must be a valid UUID",
      body: "is required",
    });
    expect(fieldsOf({ projectId: PROJECT, assigneeId: ASSIGNEE, body: "x" })).toHaveProperty("project_id");
  });

  test("refuses a request longer than a chat message", () => {
    const body = "x".repeat(TEAMMATE_TASK_BODY_MAX_LENGTH + 1);
    expect(fieldsOf({ project_id: PROJECT, assignee_id: ASSIGNEE, body })).toHaveProperty("body");
  });

  test("reads attached project files, and refuses a malformed list", () => {
    const FILE = "33333333-3333-4333-8333-333333333333";
    expect(
      parseTeammateTaskBody({
        project_id: PROJECT,
        assignee_id: ASSIGNEE,
        body: "x",
        attachments: [{ type: "image", file_id: FILE }],
      }).attachments,
    ).toEqual([{ type: "image", fileId: FILE }]);
    expect(fieldsOf({ project_id: PROJECT, assignee_id: ASSIGNEE, body: "x", attachments: "nope" })).toEqual({
      attachments: "must be an array",
    });
    expect(
      fieldsOf({
        project_id: PROJECT,
        assignee_id: ASSIGNEE,
        body: "x",
        attachments: [{ type: "video", file_id: FILE }],
      }),
    ).toHaveProperty("attachments");
    expect(
      fieldsOf({
        project_id: PROJECT,
        assignee_id: ASSIGNEE,
        body: "x",
        attachments: [{ type: "file", file_id: "nope" }],
      }),
    ).toHaveProperty("attachments");
  });

  test("refuses a non-object body", () => {
    expect(() => parseTeammateTaskBody([])).toThrow(ValidationError);
    expect(() => parseTeammateTaskBody(null)).toThrow(ValidationError);
  });

  test("a teammate task starts in a person's Active column", () => {
    expect(TEAMMATE_TASK_STATUS).toBe("review");
  });
});

const TEAM = "33333333-3333-4333-8333-333333333333";
const CREATOR = "44444444-4444-4444-8444-444444444444";
const OUTSIDER = "55555555-5555-4555-8555-555555555555";

const ctx = (overrides: Partial<AuthContext> = {}): AuthContext => ({
  userId: CREATOR,
  email: "owner@x.test",
  name: "Olivia Owner",
  avatarUrl: null,
  userRole: "user",
  sessionToken: "t",
  teamId: TEAM,
  teamName: "Team",
  teamRole: "member",
  ...overrides,
});

/**
 * A pool whose one client answers the queries the route makes, by shape: a project in TEAM,
 * its members, and the tasks written so far. Records every statement so a test can read what
 * was written and whether it committed.
 */
function fakePool(opts: {
  projectExists?: boolean;
  defaultAccess?: "edit" | "view";
  members?: Record<string, { name: string; team_role: string }>;
  /** Direct project shares by user id (`project_collaborators.role`). */
  collaborators?: Record<string, "editor" | "viewer">;
  /** This project's files by id, as `project_files` rows. */
  files?: Record<string, { name: string; mime_type: string; upload_status: "active" | "pending" }>;
}) {
  const statements: { sql: string; params: unknown[] }[] = [];
  const tasks = new Map<string, { id: string; created_by: string; project_id: string; assigned_to: string }>();
  const seeds = new Map<string, { session_id: string; first_text: string }>();
  let pendingTask: { id: string; created_by: string; project_id: string; assigned_to: string } | null = null;
  let pendingSeed: { session_id: string; text: string } | null = null;
  const members = opts.members ?? { [ASSIGNEE]: { name: "Dana", team_role: "member" } };
  const client = {
    async query(sql: string, params: unknown[] = []) {
      statements.push({ sql, params });
      if (sql === "BEGIN") {
        pendingTask = null;
        pendingSeed = null;
        return { rows: [] };
      }
      if (sql === "COMMIT") {
        if (pendingTask) tasks.set(pendingTask.id, pendingTask);
        if (pendingTask && pendingSeed)
          seeds.set(pendingTask.id, { session_id: pendingSeed.session_id, first_text: pendingSeed.text });
        return { rows: [] };
      }
      if (sql === "ROLLBACK") return { rows: [] };
      if (sql.includes("workspace_model_enabled"))
        return { rows: [{ project_id: PROJECT, workspace_model_enabled: false }] };
      if (sql.includes("FROM projects"))
        return {
          rows:
            opts.projectExists === false
              ? []
              : [
                  {
                    id: PROJECT,
                    team_id: TEAM,
                    status: "active",
                    visibility: "team",
                    default_access: opts.defaultAccess ?? "edit",
                    created_by: OUTSIDER,
                  },
                ],
        };
      if (sql.includes("FROM project_collaborators")) {
        const role = opts.collaborators?.[params[1] as string];
        return { rows: role ? [{ role }] : [] };
      }
      if (sql.includes("FROM memberships m")) {
        const member = members[params[1] as string];
        return {
          rows: member ? [{ id: params[1], name: member.name, user_role: "user", team_role: member.team_role }] : [],
        };
      }
      if (sql.includes("INSERT INTO tasks")) {
        const id = params[0] as string;
        if (tasks.has(id)) return { rows: [] };
        pendingTask = {
          id,
          created_by: params[4] as string,
          project_id: params[5] as string,
          assigned_to: params[6] as string,
        };
        return { rows: [{ id }] };
      }
      if (sql.includes("INSERT INTO agent_sessions")) {
        pendingSeed = { session_id: params[0] as string, text: "" };
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO agent_messages")) {
        if (pendingSeed) pendingSeed.text = JSON.parse(params[2] as string).text;
        return { rows: [] };
      }
      if (sql.includes("FROM project_files")) {
        const ids = params[0] as string[];
        const rows = ids.flatMap((id) => {
          const file = opts.files?.[id];
          return file ? [{ id, kind: "upload", uploaded_by: CREATOR, purpose: null, ...file }] : [];
        });
        if (sql.includes("upload_status <> 'active'"))
          return { rows: rows.filter((row) => row.upload_status !== "active").map(() => ({ "?column?": 1 })) };
        return {
          rows: sql.includes("upload_status = 'active'") ? rows.filter((r) => r.upload_status === "active") : rows,
        };
      }
      if (sql.includes("SELECT t.created_by")) {
        const task = tasks.get(params[0] as string);
        const seed = seeds.get(params[0] as string);
        return {
          rows: task ? [{ ...task, session_id: seed?.session_id ?? null, first_text: seed?.first_text ?? null }] : [],
        };
      }
      return { rows: [] };
    },
    release() {},
  };
  return {
    pool: { connect: async () => client } as unknown as Parameters<typeof createTeammateTask>[0],
    statements,
    tasks,
  };
}

const input = { projectId: PROJECT, assigneeId: ASSIGNEE, body: "Review the homepage copy" };

describe("createTeammateTask", () => {
  test("writes the task assigned to the teammate, its seed message and the creator's receipt, then commits", async () => {
    const { pool, statements, tasks } = fakePool({});
    const created = await createTeammateTask(pool, ctx(), input, "key-1");
    expect(created.status).toBe(201);
    expect(tasks.get(created.task_id)).toEqual({
      id: created.task_id,
      created_by: CREATOR,
      project_id: PROJECT,
      assigned_to: ASSIGNEE,
    });
    const sql = statements.map((statement) => statement.sql);
    expect(sql.some((s) => s.includes("INSERT INTO agent_sessions"))).toBe(true);
    const receipt = statements.find((statement) => statement.sql.includes("INSERT INTO chat_read_receipts"));
    expect(receipt?.params).toEqual([CREATOR, created.task_id]);
    expect(sql.at(-1)).toBe("COMMIT");
  });

  test("a replay of the same request answers 200 with the same task; another body on that key is refused", async () => {
    const { pool } = fakePool({});
    const first = await createTeammateTask(pool, ctx(), input, "key-1");
    const replay = await createTeammateTask(pool, ctx(), input, "key-1");
    expect(replay).toEqual({
      status: 200,
      task_id: first.task_id,
      session_id: first.session_id,
      added_to_project: false,
      notify: null,
      seed_message_id: null,
    });
    await expect(createTeammateTask(pool, ctx(), { ...input, body: "Something else" }, "key-1")).rejects.toThrow(
      ConflictError,
    );
  });

  test("refuses a missing project, a view-only creator, a non-member and a view-only teammate", async () => {
    await expect(createTeammateTask(fakePool({ projectExists: false }).pool, ctx(), input, null)).rejects.toThrow(
      NotFoundError,
    );
    await expect(createTeammateTask(fakePool({ defaultAccess: "view" }).pool, ctx(), input, null)).rejects.toThrow(
      ForbiddenError,
    );
    await expect(createTeammateTask(fakePool({ members: {} }).pool, ctx(), input, null)).rejects.toThrow(NotFoundError);
    // The creator is a team admin, so only the plain-member teammate is left with view access.
    await expect(
      createTeammateTask(fakePool({ defaultAccess: "view" }).pool, ctx({ teamRole: "admin" }), input, null),
    ).rejects.toThrow(ConflictError);
  });

  test("the creator follows as a participant inside the transaction, never overriding an Unfollow", async () => {
    const { pool, statements } = fakePool({});
    const created = await createTeammateTask(pool, ctx(), input, null);
    const follow = statements.find(
      (statement) =>
        statement.sql.includes("INSERT INTO task_notification_followers") && statement.sql.includes("'participation'"),
    );
    expect(follow?.sql).toContain("ON CONFLICT (user_id, task_id) DO NOTHING");
    expect(follow?.params).toEqual([CREATOR, created.task_id]);
  });

  test("carries attached project files on the seed message, as a chat message does", async () => {
    const FILE = "33333333-3333-4333-8333-333333333333";
    const { pool, statements } = fakePool({
      files: { [FILE]: { name: "brief.png", mime_type: "image/png", upload_status: "active" } },
    });
    await createTeammateTask(pool, ctx(), { ...input, attachments: [{ type: "image", fileId: FILE }] }, null);
    const seed = statements.find((statement) => statement.sql.includes("INSERT INTO agent_messages"));
    const content = JSON.parse(seed?.params[2] as string);
    expect(content.text).toBe(input.body);
    expect(content.attachments).toEqual([
      expect.objectContaining({ type: "image", fileId: FILE, name: "brief.png", mimeType: "image/png" }),
    ]);
  });

  test("refuses a file still staged for a chat turn, and a file from outside the project, before writing", async () => {
    const FILE = "33333333-3333-4333-8333-333333333333";
    const staged = fakePool({ files: { [FILE]: { name: "a.png", mime_type: "image/png", upload_status: "pending" } } });
    await expect(
      createTeammateTask(staged.pool, ctx(), { ...input, attachments: [{ type: "image", fileId: FILE }] }, null),
    ).rejects.toThrow(ValidationError);
    expect(staged.statements.some((statement) => statement.sql.includes("INSERT INTO tasks"))).toBe(false);
    const foreign = fakePool({});
    await expect(
      createTeammateTask(foreign.pool, ctx(), { ...input, attachments: [{ type: "file", fileId: FILE }] }, null),
    ).rejects.toThrow(ValidationError);
  });

  test("a refused request writes nothing", async () => {
    const { pool, statements } = fakePool({ members: {} });
    await expect(createTeammateTask(pool, ctx(), input, null)).rejects.toThrow(NotFoundError);
    expect(statements.some((statement) => statement.sql.includes("INSERT"))).toBe(false);
    expect(statements.at(-1)?.sql).toBe("ROLLBACK");
  });
});

describe("createTeammateTask sharing and notification", () => {
  test("asks to notify the assignee, but not a person who assigned the task to themself", async () => {
    const created = await createTeammateTask(fakePool({}).pool, ctx(), input, null);
    expect(created.notify).toEqual({ assignee_id: ASSIGNEE, task_title: "Review the homepage copy" });
    expect(created.added_to_project).toBe(false);

    const own = await createTeammateTask(
      fakePool({ members: { [CREATOR]: { name: "Olivia", team_role: "member" } } }).pool,
      ctx(),
      { ...input, assigneeId: CREATOR },
      null,
    );
    expect(own.status).toBe(201);
    expect(own.notify).toBeNull();
  });

  test("the project's owner adds a view-only assignee as an editor in the same transaction", async () => {
    const { pool, statements } = fakePool({ defaultAccess: "view" });
    const created = await createTeammateTask(pool, ctx({ teamRole: "admin" }), { ...input, addToProject: true }, null);
    expect(created.added_to_project).toBe(true);
    const grant = statements.find((statement) => statement.sql.includes("INSERT INTO project_collaborators"));
    expect(grant?.params).toEqual([PROJECT, ASSIGNEE, CREATOR]);
    expect(grant?.sql).toContain("'editor'");
    const activity = statements.find((statement) => statement.sql.includes("INSERT INTO project_activity_events"));
    expect(activity?.params.slice(2, 5)).toEqual(["share", PROJECT, "permission_changed"]);
    const order = statements.map((statement) => statement.sql);
    expect(order.indexOf(grant?.sql ?? "")).toBeLessThan(order.lastIndexOf("COMMIT"));
  });

  test("someone who does not own the project cannot add the assignee: the share-first 409 stands", async () => {
    // The creator edits through a share, so they are an editor, not the project's owner.
    const { pool, statements } = fakePool({ defaultAccess: "view", collaborators: { [CREATOR]: "editor" } });
    await expect(
      createTeammateTask(pool, ctx({ teamRole: "member" }), { ...input, addToProject: true }, null),
    ).rejects.toThrow(ConflictError);
    expect(statements.some((statement) => statement.sql.includes("INSERT INTO project_collaborators"))).toBe(false);
  });
});
