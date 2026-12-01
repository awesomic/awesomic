import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createRouteDispatcher } from "@/api/route-registry.ts";
import { createChatAgentRouteEntries } from "./chat-agent-routes.ts";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const team = randomUUID(),
  project = randomUUID(),
  owner = randomUUID(),
  peer = randomUUID(),
  outsider = randomUUID();
const group = randomUUID(),
  privateGroup = randomUUID(),
  thread = randomUUID(),
  privateThread = randomUUID();
const root = randomUUID(),
  privateRoot = randomUUID(),
  session = randomUUID(),
  question = randomUUID(),
  answer = randomUUID(),
  reply = randomUUID();
const tokens = new Map<string, string>([owner, peer, outsider].map((id) => [id, randomUUID()]));
const entries = createChatAgentRouteEntries({ pool });
const dispatcher = createRouteDispatcher({
  entries,
  requireAuth: true,
  hasAuthCredential: (r) => r.headers.has("Authorization"),
  unauthorizedResponse: () => new Response(null, { status: 401 }),
});
async function request(path: string, user: string = owner, method = "GET", body?: unknown) {
  const response = await dispatcher.handle(
    new Request(`http://test${path}`, {
      method,
      headers: { Authorization: `Bearer ${tokens.get(user)}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  if (!response) throw new Error(`Route missing: ${method} ${path}`);
  return response;
}
beforeAll(async () => {
  await pool.query(
    "INSERT INTO teams(id,name,slug,feature_flags)VALUES($1::uuid,'Agent routes',$1::text,'{\"chat_v1\":true}')",
    [team],
  );
  for (const id of [owner, peer, outsider]) {
    await pool.query("INSERT INTO users(id,email,name,team_id)VALUES($1,$2,'Person',$3)", [
      id,
      `${id}@test.local`,
      team,
    ]);
    await pool.query("INSERT INTO memberships(team_id,user_id,role)VALUES($1,$2,$3)", [
      team,
      id,
      id === owner ? "owner" : "member",
    ]);
    await pool.query("INSERT INTO sessions(user_id,token)VALUES($1,$2)", [id, tokens.get(id)]);
  }
  await pool.query(
    "INSERT INTO projects(id,team_id,name,slug,created_by,visibility)VALUES($1::uuid,$2,'Project',$1::text,$3,'team')",
    [project, team, owner],
  );
  for (const id of [group, privateGroup])
    await pool.query(
      "INSERT INTO tasks(id,team_id,project_id,created_by,title,kind)VALUES($1,$2,$3,$4,'Group','group_chat')",
      [id, team, project, owner],
    );
  await pool.query(
    "INSERT INTO task_members(task_id,user_id,role)VALUES($1,$2,'owner'),($1,$3,'member'),($4,$2,'owner')",
    [group, owner, peer, privateGroup],
  );
  await pool.query(
    "INSERT INTO chat_messages(id,task_id,author_user_id,body)VALUES($1,$2,$3,'Compare this'),($4,$5,$3,'Private request')",
    [root, group, owner, privateRoot, privateGroup],
  );
  for (const [id, parent, message] of [
    [thread, group, root],
    [privateThread, privateGroup, privateRoot],
  ])
    await pool.query(
      "INSERT INTO tasks(id,team_id,project_id,created_by,title,kind,parent_task_id,root_message_id)VALUES($1,$2,$3,$4,'Agent thread','thread',$5,$6)",
      [id, team, project, owner, parent, message],
    );
  await pool.query(
    "INSERT INTO agent_sessions(id,task_id,cwd_path,status)VALUES($1,$2,'/tmp/agent-routes','awaiting_user')",
    [session, thread],
  );
  await pool.query(
    "INSERT INTO agent_messages(id,session_id,seq,role,message_type,content)VALUES($1,$2,1,'assistant','message',$3)",
    [answer, session, JSON.stringify({ type: "message", role: "assistant", text: "Here is the comparison" })],
  );
  await pool.query("INSERT INTO chat_messages(id,task_id,author_user_id,body)VALUES($1,$2,$3,'A human follow-up')", [
    reply,
    thread,
    peer,
  ]);
  await pool.query(
    "INSERT INTO pending_agent_questions(id,session_id,task_id,header,question,options)VALUES($1,$2,$3,'Pick one','Which option?', $4)",
    [question, session, thread, JSON.stringify([{ id: "first", label: "First", description: "First option" }])],
  );
  await pool.query(
    "INSERT INTO chat_run_summaries(task_id,session_id,agent_provider,status,pending_question_ids,turn_author_id,started_at)VALUES($1,$2,'claude','needs_input',ARRAY[$3::uuid],$4,now())",
    [thread, session, question, owner],
  );
  await pool.query(
    "INSERT INTO chat_run_summaries(task_id,agent_provider,status,started_at)VALUES($1,'codex','done',now())",
    [privateThread],
  );
});
afterAll(async () => {
  await pool.query("DELETE FROM tasks WHERE team_id=$1", [team]);
  await pool.query("DELETE FROM projects WHERE id=$1", [project]);
  await pool.query("DELETE FROM users WHERE id=ANY($1::uuid[])", [[owner, peer, outsider]]);
  await pool.query("DELETE FROM teams WHERE id=$1", [team]);
  await pool.end();
});

test("summary routes use parent membership and batch reads omit inaccessible threads", async () => {
  const response = await request(`/chats/${thread}/run-summary`, peer);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    task_id: thread,
    status: "needs_input",
    pending_questions: 1,
    for_you: false,
    rev: 1,
  });
  const mine = await request(`/chats/${thread}/run-summary`);
  expect((await mine.json()).for_you).toBe(true);
  const denied = await request(`/chats/${thread}/run-summary`, outsider);
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({ code: "NOT_A_MEMBER" });
  const batch = await request(`/projects/${project}/run-summaries?ids=${thread},${privateThread}`, peer);
  expect(batch.status).toBe(200);
  expect((await batch.json()).map((item: { task_id: string }) => item.task_id)).toEqual([thread]);
  const all = await request(`/projects/${project}/run-summaries?ids=${thread},${privateThread}`);
  expect((await all.json()).length).toBe(2);
  expect(
    (await request(`/projects/${project}/run-summaries?ids=${Array.from({ length: 101 }, () => thread).join(",")}`))
      .status,
  ).toBe(400);
});

test("timeline route returns root separately and stable chat and agent item identities", async () => {
  const response = await request(`/chats/${thread}/timeline`, peer);
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(Object.keys(body).sort()).toEqual(["root", "items", "next_cursor"].sort());
  expect(body.root).toMatchObject({
    id: root,
    source: "person",
    origin: "chat",
    key: `chat:${root}`,
    body: "Compare this",
  });
  expect(body.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: answer, key: `agent:${answer}`, source: "agent", body: "Here is the comparison" }),
      expect.objectContaining({ id: reply, key: `chat:${reply}`, source: "person", body: "A human follow-up" }),
    ]),
  );
  expect(body.items.some((item: { id: string }) => item.id === root)).toBe(false);
  expect(body.next_cursor).toBeNull();
  expect((await request(`/chats/${thread}/timeline`, outsider)).status).toBe(403);
});

test("pending question route returns carousel positions and answer attribution shape", async () => {
  const response = await request(`/chats/${thread}/questions?status=pending`, peer);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual([
    {
      id: question,
      session_id: session,
      allow_free_text: true,
      header: "Pick one",
      question: "Which option?",
      options: [{ id: "first", label: "First", description: "First option" }],
      multi_select: false,
      n: 1,
      of: 1,
      answered_by: null,
    },
  ]);
  expect((await request(`/chats/${thread}/questions`, outsider)).status).toBe(403);
});

test("enabled turns fail clearly when injected agent dependencies are unavailable", async () => {
  const response = await request(`/chats/${group}/turns`, owner, "POST", { message_id: root });
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ code: "AGENT_UNAVAILABLE" });
});

test("every registered agent route returns 404 when the owning team's flag is off", async () => {
  await pool.query("UPDATE teams SET feature_flags='{}' WHERE id=$1", [team]);
  try {
    expect(entries).toHaveLength(5);
    for (const entry of entries) {
      if (!entry.path) throw new Error("Missing route template");
      const path = entry.path.replace(":chatId(uuid)", thread).replace(":projectId(uuid)", project);
      const method = entry.method as string;
      expect((await request(path, owner, method, method === "POST" ? {} : undefined)).status).toBe(404);
    }
  } finally {
    await pool.query("UPDATE teams SET feature_flags='{\"chat_v1\":true}' WHERE id=$1", [team]);
  }
});
