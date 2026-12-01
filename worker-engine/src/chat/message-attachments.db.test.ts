import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import type { AgentMessageFullInput, SubmitAgentTurnDeps } from "@/api/lib/agent-turn-submit.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { getChatTimeline } from "@/chat-agent/timeline.ts";
import { type SubmitChatTurn, startChatTurn } from "@/chat-agent/turns.ts";
import { parseChatMessageAttachments } from "./message-attachments.ts";
import { deleteChatMessage, editChatMessage, listChatMessages, sendChatMessage } from "./messages.ts";
import { listChatSidebar } from "./sidebar-feed.ts";

const available = await isDbReachable();
const team = randomUUID(),
  project = randomUUID(),
  otherProject = randomUUID(),
  owner = randomUUID(),
  viewer = randomUUID(),
  peer = randomUUID(),
  group = randomUUID(),
  dm = randomUUID();
const users = [owner, viewer, peer];
const ctx = (userId: string): AuthContext => ({
  userId,
  email: `${userId}@test.local`,
  name: "Person",
  userRole: "user",
  sessionToken: "test",
  teamId: team,
  teamName: "Attachments",
  teamRole: userId === owner ? "owner" : "member",
});

describe.skipIf(!available)("people message attachments", () => {
  let pool: PgPool;
  async function file(
    projectId: string,
    input: { status?: "active" | "pending"; purpose?: string | null; by?: string; mime?: string; name?: string } = {},
  ): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,purpose,uploaded_by)
       VALUES($1,$2,'file',$3,$4,12,$5,$6,$7,$8)`,
      [
        id,
        projectId,
        input.name ?? `${id}.pdf`,
        input.mime ?? "application/pdf",
        `test/${id}`,
        input.status ?? "active",
        input.purpose ?? null,
        input.by ?? owner,
      ],
    );
    return id;
  }
  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query("INSERT INTO teams(id,name,slug) VALUES($1::uuid,'Attachments',$1::text)", [team]);
    for (const id of users) {
      await pool.query("INSERT INTO users(id,email,name,team_id) VALUES($1,$2,'Person',$3)", [
        id,
        `${id}@test.local`,
        team,
      ]);
      await pool.query("INSERT INTO memberships(team_id,user_id,role) VALUES($1,$2,$3)", [
        team,
        id,
        id === owner ? "owner" : "member",
      ]);
    }
    for (const id of [project, otherProject])
      await pool.query(
        "INSERT INTO projects(id,team_id,name,slug,created_by,visibility) VALUES($1::uuid,$2,'Project',$1::text,$3,'private')",
        [id, team, owner],
      );
    await pool.query("INSERT INTO project_collaborators(project_id,user_id,role) VALUES($1,$2,'viewer')", [
      project,
      viewer,
    ]);
    await pool.query(
      "INSERT INTO tasks(id,team_id,project_id,kind,title,created_by) VALUES($1,$2,$3,'group_chat','Group',$4)",
      [group, team, project, owner],
    );
    for (const id of [owner, viewer])
      await pool.query("INSERT INTO task_members(task_id,user_id,role) VALUES($1,$2,$3)", [
        group,
        id,
        id === owner ? "owner" : "member",
      ]);
    await pool.query("INSERT INTO tasks(id,team_id,kind,dm_key,created_by) VALUES($1,$2,'dm',$3,$4)", [
      dm,
      team,
      [owner, peer].sort().join(":"),
      owner,
    ]);
    for (const id of [owner, peer])
      await pool.query("INSERT INTO task_members(task_id,user_id) VALUES($1,$2)", [dm, id]);
  });
  afterAll(async () => {
    await pool.query("DELETE FROM tasks WHERE team_id=$1", [team]);
    await pool.query("DELETE FROM project_files WHERE project_id=ANY($1::uuid[])", [[project, otherProject]]);
    await pool.query("DELETE FROM projects WHERE id=ANY($1::uuid[])", [[project, otherProject]]);
    await pool.query("DELETE FROM users WHERE id=ANY($1::uuid[])", [users]);
    await pool.query("DELETE FROM teams WHERE id=$1", [team]);
  });
  const send = (user: string, chat: string, fileIds: string[], body = "See files", id = randomUUID()) =>
    sendChatMessage(pool, ctx(user), chat, { id, body, attachments: fileIds.map((file_id) => ({ file_id })) });

  test("parses the wire field once and caps it at 40", () => {
    const id = randomUUID();
    expect(parseChatMessageAttachments([{ file_id: id }, { file_id: id.toUpperCase() }])).toEqual([id]);
    expect(() => parseChatMessageAttachments([{ file_id: "x" }])).toThrow();
    expect(() => parseChatMessageAttachments({ file_id: id })).toThrow();
    expect(() => parseChatMessageAttachments(Array.from({ length: 41 }, () => ({ file_id: randomUUID() })))).toThrow(
      "at most 40",
    );
  });

  test("rejects files outside the project, staged or pending files, project files in DMs and view-only senders", async () => {
    await expect(send(owner, group, [await file(otherProject)])).rejects.toMatchObject({
      code: "INVALID_ATTACHMENT",
      statusCode: 422,
    });
    const staged = await file(project, { status: "pending", purpose: "chat_attachment", by: viewer });
    await expect(send(owner, group, [staged])).rejects.toMatchObject({ code: "INVALID_ATTACHMENT", statusCode: 422 });
    const ownStaged = await file(project, { status: "pending", purpose: "chat_attachment", by: owner });
    await expect(send(owner, group, [ownStaged])).rejects.toMatchObject({ statusCode: 422 });
    // A DM carries only files uploaded privately into it, never a project file.
    await expect(send(owner, dm, [await file(project)])).rejects.toMatchObject({
      code: "INVALID_ATTACHMENT",
      statusCode: 422,
    });
    await expect(send(viewer, group, [await file(project)])).rejects.toMatchObject({
      code: "VIEW_ONLY",
      statusCode: 403,
    });
    // The viewer can still post plain text: only attaching needs edit access.
    await expect(send(viewer, group, [])).resolves.toMatchObject({ created: true });
  });

  test("files-only send stores ids with their project and the list resolves names from project_files", async () => {
    const a = await file(project, { name: "brief.pdf" }),
      b = await file(project, { name: "logo.png", mime: "image/png" });
    const { message } = await send(owner, group, [a, b], "");
    expect(message.body).toBe("");
    expect(message.attachments?.map((row) => row.name)).toEqual(["brief.pdf", "logo.png"]);
    const stored = (await pool.query("SELECT metadata FROM chat_messages WHERE id=$1", [message.id])).rows[0].metadata;
    expect(stored).toEqual({
      attachments: [
        { file_id: a, project_id: project },
        { file_id: b, project_id: project },
      ],
    });
    await pool.query("UPDATE project_files SET name='renamed.pdf' WHERE id=$1", [a]);
    await pool.query("UPDATE project_files SET deleted_at=now() WHERE id=$1", [b]);
    const listed = (await listChatMessages(pool, ctx(owner), group)).messages.find((row) => row.id === message.id);
    expect(listed?.attachments).toEqual([{ id: a, name: "renamed.pdf", mime_type: "application/pdf", size_bytes: 12 }]);
    await expect(send(owner, group, [], "  ")).rejects.toMatchObject({ statusCode: 400 });
  });

  test("a replay with other attachment ids conflicts; the same ids replay", async () => {
    const a = await file(project),
      b = await file(project),
      id = randomUUID();
    await expect(send(owner, group, [a], "Hi", id)).resolves.toMatchObject({ created: true });
    await expect(send(owner, group, [a], "Hi", id)).resolves.toMatchObject({ created: false });
    await expect(send(owner, group, [b], "Hi", id)).rejects.toMatchObject({ statusCode: 409 });
    await expect(send(owner, group, [], "Hi", id)).rejects.toMatchObject({ statusCode: 409 });
  });

  test("a retry after its file was deleted replays the stored message instead of failing validation", async () => {
    const a = await file(project),
      b = await file(project),
      id = randomUUID();
    await expect(send(owner, group, [a], "Hi", id)).resolves.toMatchObject({ created: true });
    await pool.query("UPDATE project_files SET deleted_at=now() WHERE id=$1", [a]);
    const replay = await send(owner, group, [a], "Hi", id);
    expect(replay).toMatchObject({ created: false, message: { id, body: "Hi" } });
    await expect(send(owner, group, [b], "Hi", id)).rejects.toMatchObject({ statusCode: 409 });
    // A fresh send still validates: the deleted file cannot ride on a new message.
    await expect(send(owner, group, [a], "Hi")).rejects.toMatchObject({ code: "INVALID_ATTACHMENT" });
  });

  test("delete strips stored attachments", async () => {
    const { message } = await send(owner, group, [await file(project)]);
    await deleteChatMessage(pool, ctx(owner), group, message.id);
    const stored = (await pool.query("SELECT metadata FROM chat_messages WHERE id=$1", [message.id])).rows[0].metadata;
    expect(stored).toEqual({});
    const listed = (await listChatMessages(pool, ctx(owner), group)).messages.find((row) => row.id === message.id);
    expect(listed?.attachments).toBeUndefined();
  });

  test("an agent turn takes attachments from the stored root message and needs text", async () => {
    const pdf = await file(project),
      png = await file(project, { mime: "image/png", name: "shot.png" });
    const deps = { pool, store: {}, queue: {}, bus: {} } as unknown as SubmitAgentTurnDeps;
    const inputs: AgentMessageFullInput[] = [];
    const sessions = new Map<string, string>();
    const submit: SubmitChatTurn = async (_deps, input) => {
      inputs.push(input);
      let sessionId = sessions.get(input.taskId);
      if (!sessionId) {
        sessionId = randomUUID();
        sessions.set(input.taskId, sessionId);
        await pool.query(
          "INSERT INTO agent_sessions(id,task_id,provider,cwd_path) VALUES($1,$2,'claude','/tmp/test')",
          [sessionId, input.taskId],
        );
      }
      return { kind: "accepted", replay: false, sessionId, messageId: randomUUID(), queued: true } as Awaited<
        ReturnType<SubmitChatTurn>
      >;
    };
    const { message } = await send(owner, group, [pdf, png], "@agent review these");
    const result = await startChatTurn(deps, ctx(owner), group, { message_id: message.id }, submit);
    expect(inputs[0]?.attachments).toEqual([
      { type: "file", fileId: pdf },
      { type: "image", fileId: png },
    ]);
    // A thread reply carries its own stored files to the thread's agent.
    const reply = await send(owner, result.thread_id, [pdf], "and this one");
    await startChatTurn(deps, ctx(owner), result.thread_id, { message_id: reply.message.id }, submit);
    expect(inputs[1]?.attachments).toEqual([{ type: "file", fileId: pdf }]);
    // Reloading the thread keeps the files on its root and on the reply; a deleted file drops out.
    const names = (msg: { attachments?: { name: string }[] } | null | undefined) =>
      msg?.attachments?.map((row) => row.name);
    let timeline = await getChatTimeline(pool, ctx(owner), result.thread_id);
    expect(names(timeline.root)).toEqual([`${pdf}.pdf`, "shot.png"]);
    expect(names(timeline.items.find((row) => row.id === reply.message.id))).toEqual([`${pdf}.pdf`]);
    await pool.query("UPDATE project_files SET deleted_at=now() WHERE id=$1", [png]);
    timeline = await getChatTimeline(pool, ctx(owner), result.thread_id);
    expect(names(timeline.root)).toEqual([`${pdf}.pdf`]);
    const filesOnly = await send(owner, group, [pdf], "");
    await expect(
      startChatTurn(deps, ctx(owner), group, { message_id: filesOnly.message.id }, submit),
    ).rejects.toMatchObject({ code: "EMPTY_AGENT_PROMPT", statusCode: 422 });
  });

  test("an agent turn applies the send rule to stored files: a link-kind id drops out", async () => {
    const pdf = await file(project);
    const link = randomUUID();
    await pool.query(
      `INSERT INTO project_files(id,project_id,kind,name,external_url,upload_status,uploaded_by)
       VALUES($1,$2,'link','Site','https://example.test','active',$3)`,
      [link, project, owner],
    );
    const { message } = await send(owner, group, [pdf], "@agent look");
    // Stored metadata is the only source a turn reads; plant the link id there.
    await pool.query("UPDATE chat_messages SET metadata=$2 WHERE id=$1", [
      message.id,
      { attachments: [{ file_id: link }, { file_id: pdf }] },
    ]);
    const inputs: AgentMessageFullInput[] = [];
    const submit: SubmitChatTurn = async (_deps, input) => {
      inputs.push(input);
      const sessionId = randomUUID();
      await pool.query("INSERT INTO agent_sessions(id,task_id,provider,cwd_path) VALUES($1,$2,'claude','/tmp/test')", [
        sessionId,
        input.taskId,
      ]);
      return { kind: "accepted", replay: false, sessionId, messageId: randomUUID(), queued: true } as Awaited<
        ReturnType<SubmitChatTurn>
      >;
    };
    const deps = { pool, store: {}, queue: {}, bus: {} } as unknown as SubmitAgentTurnDeps;
    await startChatTurn(deps, ctx(owner), group, { message_id: message.id }, submit);
    expect(inputs[0]?.attachments).toEqual([{ type: "file", fileId: pdf }]);
  });

  test("an agent call on files sent under the group's previous project fails instead of dropping them", async () => {
    const pdf = await file(project);
    const { message } = await send(owner, group, [pdf], "@agent read this");
    // The group has since moved to another project; the stored item still names the old one.
    await pool.query("UPDATE tasks SET project_id=$2 WHERE id=$1", [group, otherProject]);
    try {
      const submit: SubmitChatTurn = async () => {
        throw new Error("the turn must not start");
      };
      const deps = { pool, store: {}, queue: {}, bus: {} } as unknown as SubmitAgentTurnDeps;
      await expect(startChatTurn(deps, ctx(owner), group, { message_id: message.id }, submit)).rejects.toMatchObject({
        code: "INVALID_ATTACHMENT",
      });
    } finally {
      await pool.query("UPDATE tasks SET project_id=$2 WHERE id=$1", [group, project]);
    }
  });

  test("an edit may clear the text of a message with files, not of a text-only one", async () => {
    const withFiles = (await send(owner, group, [await file(project)], "Caption")).message;
    await expect(editChatMessage(pool, ctx(owner), group, withFiles.id, "")).resolves.toMatchObject({ body: "" });
    const textOnly = (await send(owner, group, [], "Words")).message;
    await expect(editChatMessage(pool, ctx(owner), group, textOnly.id, "  ")).rejects.toMatchObject({
      statusCode: 400,
    });
    await expect(editChatMessage(pool, ctx(owner), group, randomUUID(), "")).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  test("a files-only message previews in the sidebar as a file count, never names", async () => {
    await send(owner, group, [await file(project, { name: "secret.pdf" }), await file(project)], "");
    const row = (await listChatSidebar(pool, ctx(owner))).groups.find((item) => item.id === group);
    expect(row?.preview).toEqual({ author_name: "Person", text: "sent 2 files" });
    await send(owner, group, [await file(project)], "");
    const single = (await listChatSidebar(pool, ctx(owner))).groups.find((item) => item.id === group);
    expect(single?.preview.text).toBe("sent 1 file");
    await send(owner, group, [await file(project)], "With words");
    const worded = (await listChatSidebar(pool, ctx(owner))).groups.find((item) => item.id === group);
    expect(worded?.preview.text).toBe("With words");
  });
});
